// Phase 2: Codex Protocol Hub
// Connects to official codex app-server with Authorization: Bearer <token>.
// Features:
// - Request ID namespace isolation (cg:<slot>:<seq>) + pending timeout & orphan cleanup
// - Proven subscription-race fix (subscribe on thread/status/changed: active + bounded backoff retry)
// - Streaming delta micro-batch coalescing (30ms or 4KB window) before ring-buffer insertion
// - Paginated thread history (thread/read + thread/turns/list + thread/items/list)
// - Send message, interrupt turn, model/effort/rate-limits/account queries
// - Approval arbitration with submitting intermediate state, desktop bypass lock, and confirm timeout
// - Whitelisted incremental event stream + auto-reconnect
import { EventEmitter } from 'node:events';
import { EventRingBuffer, ALLOWED_APPROVAL_METHODS } from './event-filter.mjs';
import { ApprovalArbitrator } from './approval-arbitrator.mjs';

const DELTA_METHODS = new Set([
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
]);

export class CodexProtocolHub extends EventEmitter {
  constructor({
    upstreamUrl,
    upstreamToken,
    clientName = 'codexgravity-gateway',
    clientVersion = '0.2.0',
    approvalTtlMs = 5 * 60 * 1000,
    approvalConfirmTimeoutMs = 5000,
    rpcTimeoutMs = 15000,
    deltaCoalesceMs = 30,
    deltaCoalesceBytes = 4096,
  }) {
    super();
    this.upstreamUrl = upstreamUrl;
    this.upstreamToken = upstreamToken;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.approvalConfirmTimeoutMs = approvalConfirmTimeoutMs;
    this.deltaCoalesceMs = deltaCoalesceMs;
    this.deltaCoalesceBytes = deltaCoalesceBytes;

    this.eventBuffer = new EventRingBuffer({ maxSize: 4096, maxBytes: 16 * 1024 * 1024 });
    this.approvals = new ApprovalArbitrator({ ttlMs: approvalTtlMs });

    this.ws = null;
    this.connected = false;
    this.initialized = false;
    this.stopping = false;
    this._reqSeq = 0;
    this._pendingRpc = new Map(); // id -> { resolve, reject, timer, method, clientSlot, orphaned }
    this._approvalConfirmTimers = new Map(); // String(requestId) -> Timeout
    this._subscribedThreads = new Set();
    this._subscribingThreads = new Set();
    this._ephemeralThreads = new Set();
    this._activeTurns = new Map(); // threadId -> turnId
    this._historyCache = new Map(); // threadId -> { thread, turns, ts }
    this._reconnectTimer = null;
    this._reconnectAttempt = 0;
    this._deltaBatch = null; // { key, method, params, timer }
    this.userAgent = null;
  }

  updateUpstream(upstreamUrl, upstreamToken) {
    this.upstreamUrl = upstreamUrl;
    this.upstreamToken = upstreamToken;
  }

  async connect() {
    this.stopping = false;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.upstreamUrl, {
        headers: { Authorization: `Bearer ${this.upstreamToken}` },
      });
      this.ws = ws;
      let settled = false;

      ws.addEventListener('open', async () => {
        this.connected = true;
        this._reconnectAttempt = 0;
        try {
          const initRes = await this.rpc('initialize', {
            clientInfo: { name: this.clientName, version: this.clientVersion },
            capabilities: { experimentalApi: true },
          });
          this.userAgent = initRes?.userAgent || null;
          this._sendRaw({ jsonrpc: '2.0', method: 'initialized', params: {} });
          this.initialized = true;
          this.emit('ready', { userAgent: this.userAgent });
          if (!settled) { settled = true; resolve(); }
        } catch (err) {
          if (!settled) { settled = true; reject(err); }
          ws.close();
        }
      });

      ws.addEventListener('message', (ev) => {
        const raw = typeof ev.data === 'string' ? ev.data : ev.data.toString();
        this._handleMessage(raw);
      });

      ws.addEventListener('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Upstream WebSocket error: ${err?.message || 'connect_failed'}`));
        }
      });

      ws.addEventListener('close', (ev) => {
        this._flushDeltaBatch();
        this.connected = false;
        this.initialized = false;
        this._subscribedThreads.clear();
        this._subscribingThreads.clear();
        for (const [id, entry] of this._pendingRpc.entries()) {
          clearTimeout(entry.timer);
          if (!entry.orphaned) {
            entry.reject(new Error(`Upstream connection closed (${ev.code}) during ${entry.method}`));
          }
          this._pendingRpc.delete(id);
        }
        this.emit('disconnected', { code: ev.code });
        if (!this.stopping) {
          this._scheduleReconnect();
        }
      });
    });
  }

  async stop() {
    this.stopping = true;
    this._flushDeltaBatch();
    for (const t of this._approvalConfirmTimers.values()) clearTimeout(t);
    this._approvalConfirmTimers.clear();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(1000, 'hub_stopping'); } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.initialized = false;
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this.stopping) return;
    this._reconnectAttempt++;
    const delayMs = Math.min(500 * Math.pow(2, this._reconnectAttempt - 1), 10000);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this.stopping) return;
      this.connect().catch((err) => {
        this.emit('reconnect:error', err);
        this._scheduleReconnect();
      });
    }, delayMs);
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Codex app-server is not connected');
    }
    this.ws.send(JSON.stringify(obj));
  }

  rpc(method, params = {}, { clientSlot = 'hub', timeoutMs = this.rpcTimeoutMs } = {}) {
    const id = `cg:${clientSlot}:${++this._reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pendingRpc.get(id);
        this._pendingRpc.delete(id);
        if (pending && !pending.orphaned) {
          reject(new Error(`RPC timeout (${timeoutMs}ms): ${method}`));
        }
      }, timeoutMs);

      this._pendingRpc.set(id, { resolve, reject, timer, method, clientSlot, orphaned: false });
      try {
        this._sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  orphanClientRequests(clientSlot) {
    for (const entry of this._pendingRpc.values()) {
      if (entry.clientSlot === clientSlot) {
        entry.orphaned = true;
        entry.resolve = null;
        entry.reject = null;
      }
    }
  }

  _flushDeltaBatch() {
    if (!this._deltaBatch) return;
    const batch = this._deltaBatch;
    this._deltaBatch = null;
    if (batch.timer) clearTimeout(batch.timer);
    const env = this.eventBuffer.pushNotification(batch.method, batch.params);
    if (env) this.emit('event', env);
  }

  _enqueueDelta(method, params) {
    const deltaStr = typeof params?.delta === 'string' ? params.delta : '';
    if (this.deltaCoalesceMs <= 0) {
      const env = this.eventBuffer.pushNotification(method, params);
      if (env) this.emit('event', env);
      return;
    }

    const key = `${method}:${params?.threadId || ''}:${params?.turnId || ''}:${params?.itemId || ''}`;
    if (this._deltaBatch && this._deltaBatch.key === key) {
      this._deltaBatch.params.delta += deltaStr;
      if (Buffer.byteLength(this._deltaBatch.params.delta, 'utf8') >= this.deltaCoalesceBytes) {
        this._flushDeltaBatch();
      }
      return;
    }

    this._flushDeltaBatch();
    this._deltaBatch = {
      key,
      method,
      params: {
        threadId: params?.threadId,
        turnId: params?.turnId,
        itemId: params?.itemId || null,
        delta: deltaStr,
      },
      timer: setTimeout(() => this._flushDeltaBatch(), this.deltaCoalesceMs),
    };
    if (Buffer.byteLength(deltaStr, 'utf8') >= this.deltaCoalesceBytes) {
      this._flushDeltaBatch();
    }
  }

  _clearApprovalTimer(requestId) {
    const k = String(requestId);
    const t = this._approvalConfirmTimers.get(k);
    if (t) {
      clearTimeout(t);
      this._approvalConfirmTimers.delete(k);
    }
  }

  _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // 1. Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = this._pendingRpc.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this._pendingRpc.delete(msg.id);
        if (pending.orphaned) return;
        if (msg.error) {
          const err = new Error(msg.error.message || `RPC error ${msg.error.code}`);
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server Request (Approval!)
    if (msg.method && msg.id !== undefined) {
      if (ALLOWED_APPROVAL_METHODS.has(msg.method)) {
        this._flushDeltaBatch();
        this.approvals.register(msg.id, msg.method, msg.params || {});
        const env = this.eventBuffer.pushApprovalRequest(msg.id, msg.method, msg.params || {});
        if (env) this.emit('event', env);
      }
      return;
    }

    // 3. Server Notification
    if (msg.method) {
      if (msg.method === 'thread/started' && msg.params?.thread?.ephemeral) {
        if (msg.params.thread.id) this._ephemeralThreads.add(msg.params.thread.id);
        return;
      }

      const tid = msg.params?.threadId || msg.params?.thread?.id;
      if (tid && this._ephemeralThreads.has(tid)) return;

      if (DELTA_METHODS.has(msg.method)) {
        this._enqueueDelta(msg.method, msg.params || {});
        return;
      }

      // Flush any buffered deltas before state-changing notifications so ordering stays strict
      this._flushDeltaBatch();

      // Proven subscription-race fix (Phase 0.4 R2b): subscribe on active status with bounded retry
      if (msg.method === 'thread/status/changed' && msg.params?.status?.type === 'active' && tid) {
        this.ensureSubscribed(tid);
      }

      if (msg.method === 'turn/started' && tid && msg.params?.turn?.id) {
        this._activeTurns.set(tid, msg.params.turn.id);
      } else if (msg.method === 'turn/completed' && tid) {
        this._activeTurns.delete(tid);
      } else if (msg.method === 'serverRequest/resolved' && msg.params?.requestId !== undefined) {
        this._clearApprovalTimer(msg.params.requestId);
        this.approvals.markResolvedByUpstream(msg.params.requestId, 'desktop_or_server');
      }

      if (tid) this._historyCache.delete(tid);

      const env = this.eventBuffer.pushNotification(msg.method, msg.params || {});
      if (env) this.emit('event', env);
    }
  }

  // Zero-latency bypass from LocalDesktopProxy when desktop user clicks an approval button
  markDesktopApprovalSubmitted(requestId) {
    this._clearApprovalTimer(requestId);
    const changed = this.approvals.markResolvedByUpstream(requestId, 'desktop');
    if (changed) {
      const env = this.eventBuffer.pushNotification('serverRequest/resolved', { requestId });
      if (env) this.emit('event', env);
    }
  }

  ensureSubscribed(threadId, attempt = 0) {
    if (!threadId || this._subscribedThreads.has(threadId) || this._subscribingThreads.has(threadId)) return;
    if (!this.initialized) return;

    this._subscribingThreads.add(threadId);
    this.rpc('thread/resume', { threadId }, { clientSlot: 'sub' })
      .then(() => {
        this._subscribingThreads.delete(threadId);
        this._subscribedThreads.add(threadId);
        this.emit('thread:subscribed', { threadId });
      })
      .catch((err) => {
        this._subscribingThreads.delete(threadId);
        if (attempt < 4 && String(err?.message || '').includes('no rollout found')) {
          setTimeout(() => this.ensureSubscribed(threadId, attempt + 1), 250 * (attempt + 1));
        }
      });
  }

  // --- High-level Business APIs (used by Mobile Bridge) ---

  async getMeta() {
    const [account, models, rateLimits, projects] = await Promise.allSettled([
      this.rpc('account/read', {}),
      this.rpc('model/list', {}),
      this.rpc('account/rateLimits/read', {}),
      this.rpc('project/list', {}),
    ]);
    const acc = account.status === 'fulfilled' ? account.value : null;
    const safeAccount = acc
      ? {
          authMode: acc.authMode || acc.account?.authMode || null,
          planType: acc.planType || acc.account?.planType || null,
          requiresOpenaiAuth: Boolean(acc.requiresOpenaiAuth),
        }
      : null;

    return {
      account: safeAccount,
      models: models.status === 'fulfilled' ? (models.value?.data || models.value?.models || []) : [],
      rateLimits: rateLimits.status === 'fulfilled' ? rateLimits.value : null,
      projects: projects.status === 'fulfilled' ? (projects.value?.data || projects.value?.projects || []) : [],
    };
  }

  async listThreads({ limit = 30, cursor = null } = {}) {
    const params = { limit };
    if (cursor) params.cursor = cursor;
    return this.rpc('thread/list', params);
  }

  _truncateText(str, maxLen = 4000) {
    if (typeof str !== 'string' || str.length <= maxLen) return str;
    const omitted = str.length - maxLen;
    return `${str.slice(0, maxLen)}\n…（已省略 ${omitted} 字符以节省流量）`;
  }

  _stripInlineMedia(str) {
    if (typeof str !== 'string') return str;
    if (!str.includes('data:image/') && !str.includes('data:video/') && !str.includes('data:audio/')) {
      return str;
    }
    return str
      .replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/g, '[图片已省略，节省流量]')
      .replace(/data:video\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/g, '[视频已省略，节省流量]')
      .replace(/data:audio\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/g, '[音频已省略，节省流量]');
  }

  _compactHistoryItem(input) {
    const it = (input && typeof input === 'object' && input.item && typeof input.item === 'object' && !input.type)
      ? input.item
      : input;
    if (!it || typeof it !== 'object') return it;
    const base = { id: it.id, type: it.type };
    if (it.status !== undefined) base.status = it.status;

    if (it.type === 'userMessage' || it.type === 'agentMessage') {
      if (typeof it.text === 'string') base.text = this._stripInlineMedia(it.text);
      if (Array.isArray(it.content)) {
        base.content = it.content.map((c) => {
          if (!c || typeof c !== 'object') return c;
          const t = String(c.type || '').toLowerCase();
          if (t.includes('image') || c.image_url || c.imageUrl || (typeof c.mimeType === 'string' && c.mimeType.startsWith('image/'))) {
            return { type: 'text', text: '\n[图片已省略，节省流量]\n' };
          }
          if (t.includes('video') || c.video_url || c.videoUrl || (typeof c.mimeType === 'string' && c.mimeType.startsWith('video/'))) {
            return { type: 'text', text: '\n[视频已省略，节省流量]\n' };
          }
          if (t.includes('audio') || (typeof c.mimeType === 'string' && c.mimeType.startsWith('audio/'))) {
            return { type: 'text', text: '\n[音频已省略，节省流量]\n' };
          }
          return {
            type: c.type || 'text',
            text: typeof c.text === 'string' ? this._stripInlineMedia(c.text) : '',
          };
        });
      }
      return base;
    }

    if (it.type === 'commandExecution') {
      base.command = it.command;
      if (it.exitCode !== undefined) base.exitCode = it.exitCode;
      const out = it.aggregatedOutput ?? it.stdout ?? it.output ?? '';
      if (out) base.aggregatedOutput = this._truncateText(String(out), 4000);
      return base;
    }

    if (it.type === 'fileChange') {
      if (Array.isArray(it.changes)) {
        base.changes = it.changes.slice(0, 30).map((ch) => ({
          path: ch?.path || ch?.filePath || '',
          kind: ch?.kind || ch?.type || 'edit',
          diff: typeof ch?.diff === 'string' ? this._truncateText(ch.diff, 4000) : undefined,
        }));
      }
      return base;
    }

    if (it.name) base.name = it.name;
    if (it.tool) base.tool = it.tool;
    if (typeof it.summary === 'string') base.summary = this._truncateText(it.summary, 2000);
    if (typeof it.text === 'string') base.text = this._truncateText(it.text, 2000);
    if (Array.isArray(it.content)) {
      base.text = this._truncateText(it.content.map((c) => c?.text || '').join(''), 2000);
    }
    return base;
  }

  async getThreadHistory(threadId, { turnsLimit = 8, cursor = null } = {}) {
    this.ensureSubscribed(threadId);
    const limit = Math.min(Math.max(Number(turnsLimit) || 8, 1), 50);

    let cached = this._historyCache.get(threadId);
    if (!cached || Date.now() - cached.ts > 20000) {
      let fullRes = null;
      try {
        fullRes = await this.rpc('thread/read', { threadId, includeTurns: true }, { timeoutMs: 25000 });
      } catch (err) {
        const msg = String(err?.message || '');
        if (msg.includes('no rollout found') || msg.includes('not found')) {
          return {
            thread: { id: threadId },
            turns: [],
            itemsByTurn: {},
            nextCursor: null,
            totalTurns: 0,
            snapshotSeq: this.eventBuffer.seq,
            epochId: this.eventBuffer.epochId,
          };
        }
        throw err;
      }

      const threadObj = fullRes?.thread || fullRes || { id: threadId };
      const allTurns = Array.isArray(threadObj.turns)
        ? threadObj.turns
        : (Array.isArray(fullRes?.turns) ? fullRes.turns : []);
      const { turns: _omitTurns, ...threadMeta } = threadObj;
      cached = { thread: threadMeta, turns: allTurns, ts: Date.now() };
      this._historyCache.set(threadId, cached);
      if (this._historyCache.size > 16) {
        const oldestKey = this._historyCache.keys().next().value;
        this._historyCache.delete(oldestKey);
      }
    }

    const totalTurns = cached.turns.length;
    let endIdx = totalTurns;
    if (cursor && typeof cursor === 'string' && cursor.startsWith('end:')) {
      const parsed = Number(cursor.slice(4));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= totalTurns) {
        endIdx = parsed;
      }
    }
    const startIdx = Math.max(0, endIdx - limit);
    const pageTurns = cached.turns.slice(startIdx, endIdx);
    const itemsByTurn = {};
    const slimTurns = pageTurns.map((t, idx) => {
      const tid = t.id || `turn_${startIdx + idx}`;
      const rawItems = Array.isArray(t.items) ? t.items : [];
      itemsByTurn[tid] = rawItems.map((it) => this._compactHistoryItem(it));
      return { id: tid, status: t.status || null };
    });

    return {
      thread: cached.thread,
      turns: slimTurns,
      itemsByTurn,
      nextCursor: startIdx > 0 ? `end:${startIdx}` : null,
      totalTurns,
      snapshotSeq: this.eventBuffer.seq,
      epochId: this.eventBuffer.epochId,
    };
  }

  async ensureSubscribedAsync(threadId) {
    if (!threadId || this._subscribedThreads.has(threadId) || !this.initialized) return;
    if (this._subscribingThreads.has(threadId)) return;
    this._subscribingThreads.add(threadId);
    try {
      await this.rpc('thread/resume', { threadId }, { clientSlot: 'sub' });
      this._subscribedThreads.add(threadId);
      this.emit('thread:subscribed', { threadId });
    } catch (err) {
      // If thread is brand new with no rollout yet, turn/start will still work; ignore non-fatal resume errors
      if (!String(err?.message || '').includes('no rollout found')) {
        this.emit('thread:subscribeError', { threadId, message: err?.message });
      }
    } finally {
      this._subscribingThreads.delete(threadId);
    }
  }

  async createThread({ cwd = null, model = null, effort = null } = {}) {
    const params = {};
    if (typeof cwd === 'string' && cwd.trim()) params.cwd = cwd.trim();
    if (typeof model === 'string' && model.trim()) params.model = model.trim();
    if (typeof effort === 'string' && effort.trim() && effort !== '[object Object]') params.reasoningEffort = effort.trim();
    const res = await this.rpc('thread/start', params);
    const tid = res?.thread?.id || res?.threadId;
    if (tid) this._subscribedThreads.add(tid);
    return res;
  }

  async sendMessage(threadId, { text, model = null, effort = null }) {
    if (!text || typeof text !== 'string' || !text.trim()) {
      throw new Error('消息内容不能为空');
    }
    await this.ensureSubscribedAsync(threadId);
    const params = {
      threadId,
      input: [{ type: 'text', text }],
    };
    if (typeof model === 'string' && model.trim()) params.model = model.trim();
    if (typeof effort === 'string' && effort.trim() && effort !== '[object Object]') params.effort = effort.trim();
    return this.rpc('turn/start', params);
  }

  async interruptTurn(threadId, turnId = null) {
    const targetTurnId = turnId || this._activeTurns.get(threadId) || null;
    const params = { threadId };
    if (targetTurnId) params.turnId = targetTurnId;
    return this.rpc('turn/interrupt', params);
  }

  submitApproval(requestId, decision, actor = 'mobile') {
    const verdict = this.approvals.submitDecision(requestId, decision, actor);
    if (!verdict.ok) return verdict;

    try {
      this._sendRaw({
        jsonrpc: '2.0',
        id: verdict.requestId,
        result: { decision: verdict.decision },
      });

      // Guard against upstream silently dropping a stale approval: rollback if unconfirmed within timeout
      const key = String(requestId);
      this._clearApprovalTimer(requestId);
      const timer = setTimeout(() => {
        this._approvalConfirmTimers.delete(key);
        if (this.approvals.rollbackPending(requestId)) {
          this.emit('approval:unconfirmedTimeout', { requestId });
        }
      }, this.approvalConfirmTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._approvalConfirmTimers.set(key, timer);

      return verdict;
    } catch (err) {
      this.approvals.rollbackPending(requestId);
      return { ok: false, httpStatus: 503, code: 'UPSTREAM_UNAVAILABLE', message: err.message };
    }
  }

  hasActiveWork() {
    return this._activeTurns.size > 0 || this.approvals.listPending().length > 0;
  }
}
