import test from 'node:test';
import assert from 'node:assert/strict';
import { MockCodexAppServer } from './mock-app-server.mjs';
import { CodexProtocolHub } from '../src/protocol/codex-hub.mjs';
import { EventRingBuffer } from '../src/protocol/event-filter.mjs';

test('Phase 2.1: Whitelist filter blocks non-whitelisted methods and ephemeral threads', () => {
  const buf = new EventRingBuffer({ maxSize: 10 });
  assert.equal(buf.pushNotification('internal/debugSecret', { foo: 'bar' }), null);
  assert.equal(buf.pushNotification('thread/started', { thread: { id: 'ep1', ephemeral: true } }), null);

  const e1 = buf.pushNotification('thread/started', { thread: { id: 't1', name: 'Normal', ephemeral: false } });
  assert.equal(e1.seq, 1);
  // Duplicate thread/started deduped
  assert.equal(buf.pushNotification('thread/started', { thread: { id: 't1', name: 'Normal', ephemeral: false } }), null);

  // Repeated identical delta chunks must NOT be deduped
  const d1 = buf.pushNotification('item/agentMessage/delta', { threadId: 't1', turnId: 'u1', itemId: 'i1', delta: ' ' });
  const d2 = buf.pushNotification('item/agentMessage/delta', { threadId: 't1', turnId: 'u1', itemId: 'i1', delta: ' ' });
  assert.equal(d1.seq, 2);
  assert.equal(d2.seq, 3);

  const replay = buf.since(1);
  assert.equal(replay.events.length, 2);
  assert.equal(replay.truncated, false);
  assert.equal(replay.syncReset, false);

  // Epoch mismatch must force syncReset
  const resetByEpoch = buf.since(2, 'old-dead-epoch');
  assert.equal(resetByEpoch.syncReset, true);
  assert.equal(resetByEpoch.resetReason, 'epoch_changed');
  assert.equal(resetByEpoch.events.length, 0);

  // Byte-budget eviction caps heap usage and triggers syncReset for stale cursors
  const tinyBuf = new EventRingBuffer({ maxSize: 100, maxBytes: 400 });
  for (let i = 0; i < 10; i++) {
    tinyBuf.pushNotification('item/agentMessage/delta', {
      threadId: 't1',
      turnId: 'u1',
      itemId: 'i1',
      delta: 'X'.repeat(120),
    });
  }
  assert.ok(tinyBuf.events.length < 10);
  const resetByWrap = tinyBuf.since(1, tinyBuf.epochId);
  assert.equal(resetByWrap.syncReset, true);
  assert.equal(resetByWrap.resetReason, 'buffer_wrapped');
});

test('Phase 2.2: CodexProtocolHub handles subscription race, streaming, pagination, meta sanitization, and approval arbitration', async () => {
  const mock = new MockCodexAppServer();
  await mock.start();
  mock.seedThread({
    id: 'hist-1',
    name: '历史测试会话',
    status: { type: 'idle' },
    turns: [{ id: 'turn-h1', status: 'completed', items: [{ id: 'it-1', type: 'userMessage', text: 'hi' }] }],
  });

  const hub = new CodexProtocolHub({ upstreamUrl: mock.wsUrl, upstreamToken: mock.token, approvalTtlMs: 5000 });
  await hub.connect();

  try {
    // 1. Meta strips any non-whitelisted account fields
    const meta = await hub.getMeta();
    assert.equal(meta.account.authMode, 'chatgpt');
    assert.equal(meta.account.planType, 'plus');
    assert.equal('secretTokenLeakTest' in meta.account, false);
    assert.equal(meta.models.length, 1);

    // 2. Paginated history loading
    const hist = await hub.getThreadHistory('hist-1');
    assert.equal(hist.turns.length, 1);
    assert.equal(hist.itemsByTurn['turn-h1'].length, 1);

    // 3. Simulate desktop creating thread without rollout yet, then starting turn -> hub auto-subscribes on active
    const receivedDeltas = [];
    hub.on('event', (ev) => {
      if (ev.method === 'item/agentMessage/delta') receivedDeltas.push(ev.params.delta);
    });

    mock.simulateDesktopNewThread('desk-1');
    mock.simulateDesktopTurnStart('desk-1', 'turn-d1', 'ping');

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(receivedDeltas.join(''), '测试成功');

    // 4. Approval flow: receive -> submit cancel -> duplicate rejected (409) -> unknown rejected (404)
    const approvalId = mock.triggerApproval('desk-1', 'turn-d1', 'Remove-Item dummy.txt');
    await new Promise((r) => setTimeout(r, 50));

    const pending = hub.approvals.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].requestId, approvalId);

    // Invalid decision not in availableDecisions
    const badDec = hub.submitApproval(approvalId, 'decline', 'mobile');
    assert.equal(badDec.ok, false);
    assert.equal(badDec.httpStatus, 400);

    // Valid cancel decision
    const okDec = hub.submitApproval(approvalId, 'cancel', 'mobile');
    assert.equal(okDec.ok, true);
    assert.equal(okDec.httpStatus, 200);

    // Duplicate decision rejected with 409
    const dupDec = hub.submitApproval(approvalId, 'accept', 'mobile');
    assert.equal(dupDec.ok, false);
    assert.equal(dupDec.httpStatus, 409);

    // Unknown ID rejected with 404
    const unkDec = hub.submitApproval(99999, 'cancel', 'mobile');
    assert.equal(unkDec.ok, false);
    assert.equal(unkDec.httpStatus, 404);

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.receivedApprovals.length, 1);
    assert.equal(mock.receivedApprovals[0].result.decision, 'cancel');

    // 5. Desktop bypass lock closes millisecond desktop-vs-mobile approval race
    const approvalId2 = mock.triggerApproval('desk-1', 'turn-d1', 'Remove-Item other.txt');
    await new Promise((r) => setTimeout(r, 40));
    hub.markDesktopApprovalSubmitted(approvalId2);
    const raceDec = hub.submitApproval(approvalId2, 'accept', 'mobile');
    assert.equal(raceDec.ok, false);
    assert.equal(raceDec.httpStatus, 409);

    // 6. Interrupt turn
    const intRes = await hub.interruptTurn('desk-1', 'turn-d1');
    assert.equal(intRes.interrupted, true);
  } finally {
    await hub.stop();
    await mock.stop();
  }
});

test('Phase 2.5: history strips image/video/base64 media, truncates huge outputs, and paginates turns', () => {
  const hub = new CodexProtocolHub({ wsUrl: 'ws://127.0.0.1:1' });
  const compactedUser = hub._compactHistoryItem({
    id: 'u1',
    type: 'userMessage',
    content: [
      { type: 'text', text: '看这张图 data:image/png;base64,AAAAABBBBBCCCCC' },
      { type: 'localImage', path: 'C:/tmp/a.png' },
      { type: 'input_video', mimeType: 'video/mp4', data: 'huge' },
    ],
  });
  assert.equal(compactedUser.content[0].text.includes('[图片已省略，节省流量]'), true);
  assert.equal(compactedUser.content[0].text.includes('AAAAABBBBB'), false);
  assert.equal(compactedUser.content[1].text.includes('[图片已省略，节省流量]'), true);
  assert.equal(compactedUser.content[2].text.includes('[视频已省略，节省流量]'), true);

  const compactedCmd = hub._compactHistoryItem({
    id: 'c1',
    type: 'commandExecution',
    command: 'dir',
    aggregatedOutput: 'x'.repeat(6000),
  });
  assert.equal(compactedCmd.aggregatedOutput.length < 4100, true);
  assert.equal(compactedCmd.aggregatedOutput.includes('已省略'), true);
});
