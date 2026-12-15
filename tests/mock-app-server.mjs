// Mock Official codex app-server for zero-token automated tests (Phase 2-4)
import http from 'node:http';
import { upgradeToWebSocket } from '../src/gateway/ws-server.mjs';

export class MockCodexAppServer {
  constructor({ token = 'mock-app-server-token' } = {}) {
    this.token = token;
    this.server = null;
    this.port = null;
    this.clients = new Set();
    this.threads = new Map();
    this.rolloutReady = new Set();
    this.pendingApprovals = new Map(); // id -> { threadId, turnId, resolve }
    this.nextServerReqId = 1;
    this.receivedApprovals = [];
    this.interruptedTurns = [];
  }

  get wsUrl() {
    return `ws://127.0.0.1:${this.port}`;
  }

  seedThread(thread) {
    this.threads.set(thread.id, thread);
    this.rolloutReady.add(thread.id);
  }

  async start() {
    this.server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    this.server.on('upgrade', (req, socket) => {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const ws = upgradeToWebSocket(req, socket);
      if (!ws) return;
      ws._subscribed = new Set();
      this.clients.add(ws);
      ws.on('message', (raw) => this._onMessage(ws, raw));
      ws.on('close', () => this.clients.delete(ws));
    });
    await new Promise((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = this.server.address().port;
    return { port: this.port, url: this.wsUrl, token: this.token };
  }

  async stop() {
    for (const c of this.clients) { try { c.close(); } catch {} }
    this.clients.clear();
    if (this.server) {
      await new Promise((r) => this.server.close(r));
      this.server = null;
    }
  }

  broadcastAll(obj) {
    const raw = JSON.stringify(obj);
    for (const c of this.clients) c.send(raw);
  }

  broadcastSubscribed(threadId, obj) {
    const raw = JSON.stringify(obj);
    for (const c of this.clients) {
      if (c._subscribed.has(threadId)) c.send(raw);
    }
  }

  // Simulate desktop creating a thread (rollout not yet on disk until active)
  simulateDesktopNewThread(threadId, { ephemeral = false } = {}) {
    const thread = {
      id: threadId,
      name: ephemeral ? null : 'Desktop Test Thread',
      preview: '',
      cwd: 'C:\\demo',
      model: 'gpt-5.6-luna',
      reasoningEffort: 'medium',
      status: { type: 'idle' },
      ephemeral,
      turns: [],
    };
    this.threads.set(threadId, thread);
    this.broadcastAll({ jsonrpc: '2.0', method: 'thread/started', params: { thread } });
  }

  simulateDesktopTurnStart(threadId, turnId, text = 'hello') {
    this.rolloutReady.add(threadId);
    this.broadcastAll({
      jsonrpc: '2.0',
      method: 'thread/status/changed',
      params: { threadId, status: { type: 'active' } },
    });
    setTimeout(() => {
      this.broadcastSubscribed(threadId, {
        jsonrpc: '2.0',
        method: 'turn/started',
        params: { threadId, turn: { id: turnId, status: 'inProgress' } },
      });
      this.broadcastSubscribed(threadId, {
        jsonrpc: '2.0',
        method: 'item/started',
        params: { threadId, turnId, item: { id: 'msg-1', type: 'agentMessage', status: 'inProgress' } },
      });
      for (const ch of ['测', '试', '成', '功']) {
        this.broadcastSubscribed(threadId, {
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: 'msg-1', delta: ch },
        });
      }
      this.broadcastSubscribed(threadId, {
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId, turnId, item: { id: 'msg-1', type: 'agentMessage', status: 'completed', text: '测试成功' } },
      });
    }, 60);
  }

  triggerApproval(threadId, turnId, command = 'Remove-Item dummy.txt') {
    const id = this.nextServerReqId++;
    const req = {
      jsonrpc: '2.0',
      id,
      method: 'item/commandExecution/requestApproval',
      params: {
        kind: 'command',
        threadId,
        turnId,
        itemId: `exec-${id}`,
        command,
        cwd: 'C:\\demo',
        availableDecisions: ['accept', 'cancel'],
      },
    };
    this.pendingApprovals.set(id, { threadId, turnId });
    this.broadcastSubscribed(threadId, req);
    return id;
  }

  _onMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // Approval response from any client
    if (!msg.method && msg.id !== undefined) {
      if (this.pendingApprovals.has(msg.id)) {
        const info = this.pendingApprovals.get(msg.id);
        this.pendingApprovals.delete(msg.id);
        this.receivedApprovals.push({ id: msg.id, result: msg.result });
        this.broadcastAll({
          jsonrpc: '2.0',
          method: 'serverRequest/resolved',
          params: { requestId: msg.id, threadId: info.threadId },
        });
      }
      return;
    }

    const reply = (result) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    const fail = (code, message) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }));

    switch (msg.method) {
      case 'initialize':
        return reply({ userAgent: 'mock-codex-app-server/0.178.0' });
      case 'initialized':
        return;
      case 'account/read':
        return reply({ authMode: 'chatgpt', planType: 'plus', requiresOpenaiAuth: false, secretTokenLeakTest: 'SHOULD_BE_STRIPPED' });
      case 'account/rateLimits/read':
        return reply({ primary: { usedPercent: 12, windowMinutes: 300 } });
      case 'model/list':
        return reply({ data: [{ id: 'gpt-5.6-luna', displayName: 'GPT-5.6 Luna', supportedReasoningEfforts: ['low', 'medium', 'high'] }] });
      case 'project/list':
        return reply({ data: [{ id: 'proj-1', name: 'CodexGravity', cwd: 'C:\\demo' }] });
      case 'thread/list':
        return reply({ data: Array.from(this.threads.values()).filter((t) => !t.ephemeral), nextCursor: null });
      case 'thread/start': {
        const id = `thread-${this.threads.size + 1}`;
        const t = { id, name: 'New Mobile Thread', cwd: msg.params?.cwd || 'C:\\demo', status: { type: 'idle' }, turns: [] };
        this.threads.set(id, t);
        this.rolloutReady.add(id);
        ws._subscribed.add(id);
        this.broadcastAll({ jsonrpc: '2.0', method: 'thread/started', params: { thread: t } });
        return reply({ thread: t });
      }
      case 'thread/resume': {
        const tid = msg.params?.threadId;
        if (!this.rolloutReady.has(tid)) {
          return fail(-32600, `no rollout found for thread id ${tid}`);
        }
        ws._subscribed.add(tid);
        return reply({ thread: this.threads.get(tid) });
      }
      case 'thread/read': {
        const t = this.threads.get(msg.params?.threadId);
        if (!t) return fail(-32600, 'thread not found');
        return reply({ thread: t });
      }
      case 'thread/turns/list': {
        const t = this.threads.get(msg.params?.threadId);
        return reply({ data: t?.turns || [], nextCursor: null });
      }
      case 'thread/items/list': {
        const t = this.threads.get(msg.params?.threadId);
        const turn = (t?.turns || []).find((x) => x.id === msg.params?.turnId);
        return reply({ data: turn?.items || [] });
      }
      case 'turn/start': {
        const tid = msg.params?.threadId;
        const turnId = `turn-${Date.now()}`;
        ws._subscribed.add(tid);
        reply({ turn: { id: turnId, status: 'inProgress' } });
        this.simulateDesktopTurnStart(tid, turnId, msg.params?.input?.[0]?.text || '');
        return;
      }
      case 'turn/interrupt': {
        this.interruptedTurns.push(msg.params);
        return reply({ interrupted: true });
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }
}
