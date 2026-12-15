// V0.2 Automated Tests: EventFilter agent fields, Markdown XSS/Diff/Fold, High-Risk Approval guard, Modular static assets
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventRingBuffer } from '../src/protocol/event-filter.mjs';
import { renderMarkdown, countDiffStats } from '../src/web/js/markdown.js';
import { isHighRiskCommand } from '../src/web/js/agent-cards.js';
import { MockCodexAppServer } from './mock-app-server.mjs';
import { CodexProtocolHub } from '../src/protocol/codex-hub.mjs';
import { MobileBridge } from '../src/network/mobile-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../src/web');

test('V0.2.1: EventRingBuffer preserves bounded fileChange diff & tool metadata while blocking non-whitelisted methods', () => {
  const buf = new EventRingBuffer();
  assert.equal(buf.pushNotification('internal/secretMethod', { token: 'leak' }), null);

  const env = buf.pushNotification('item/completed', {
    threadId: 't1',
    turnId: 'turn1',
    item: {
      id: 'fc-1',
      type: 'fileChange',
      status: 'completed',
      changes: [{ path: 'src/a.js', kind: 'modified', diff: '+const a = 1;\n-const a = 0;' }],
      tool: 'apply_patch',
    },
  });
  assert.ok(env);
  assert.equal(env.params.item.changes.length, 1);
  assert.equal(env.params.item.changes[0].path, 'src/a.js');
  assert.match(env.params.item.changes[0].diff, /\+const a = 1;/);
  assert.equal(env.params.item.tool, 'apply_patch');
});

test('V0.2.2: Markdown renderer escapes XSS, blocks javascript: links, folds >18-line code blocks, and counts diff stats', () => {
  const xss = renderMarkdown('<script>alert(1)</script> [click](javascript:alert(1)) [ok](https://example.com)');
  assert.ok(!xss.includes('<script>'));
  assert.ok(xss.includes('&lt;script&gt;'));
  assert.ok(!xss.includes('href="javascript:'));
  assert.ok(xss.includes('href="https://example.com"'));

  const longCode = '```js\n' + Array.from({ length: 22 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n```';
  const html = renderMarkdown(longCode);
  assert.ok(html.includes('is-collapsed'));
  assert.ok(html.includes('展开全部'));

  const stats = countDiffStats('--- a.js\n+++ b.js\n@@ -1,2 +1,2 @@\n-old\n+new1\n+new2');
  assert.deepEqual(stats, { added: 2, removed: 1 });
});

test('V0.2.3: High-risk approval detector flags destructive commands accurately', () => {
  assert.equal(isHighRiskCommand('git push origin main --force'), true);
  assert.equal(isHighRiskCommand('rm -rf /tmp/foo'), true);
  assert.equal(isHighRiskCommand('Remove-Item foo.txt'), true);
  assert.equal(isHighRiskCommand('git status'), false);
  assert.equal(isHighRiskCommand('npm test'), false);
});

test('V0.2.4: MobileBridge serves all V0.2 modular assets and enriched /api/status', async () => {
  const mock = new MockCodexAppServer({ token: 'v02-test-token' });
  const mockInfo = await mock.start();
  const hub = new CodexProtocolHub({ upstreamUrl: mockInfo.url, upstreamToken: mockInfo.token });
  await hub.connect();
  const bridge = new MobileBridge({ hub, pairToken: 'pair-v02-token', webRoot: WEB_ROOT });
  const info = await bridge.start({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${info.port}`;

  try {
    for (const asset of ['/css/tokens.css', '/js/icons.js', '/js/markdown.js', '/js/cache.js', '/js/agent-cards.js', '/js/settings-view.js']) {
      const r = await fetch(`${base}${asset}`);
      assert.equal(r.status, 200, `Expected 200 for ${asset}`);
    }
    const stRes = await fetch(`${base}/api/status`, { headers: { Authorization: 'Bearer pair-v02-token' } });
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.version, '0.2.0');
    assert.equal(typeof st.uptimeSec, 'number');
    assert.ok(st.accessSummary);
  } finally {
    await bridge.stop();
    await hub.stop();
    await mock.stop();
  }
});
