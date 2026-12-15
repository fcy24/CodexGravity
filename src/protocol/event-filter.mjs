// Phase 2: Whitelist Event Filter, Thread-Sharded LRU+TTL Deduplicator, and Dual-Threshold Ring Buffer
// Security rule: NEVER mirror raw protocol traffic; only forward explicitly whitelisted business events.
import crypto from 'node:crypto';

export const ALLOWED_NOTIFICATION_METHODS = new Set([
  'thread/started',
  'thread/status/changed',
  'thread/name/updated',
  'thread/tokenUsage/updated',
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/commandExecution/outputDelta',
  'serverRequest/resolved',
  'account/rateLimits/updated',
]);

export const ALLOWED_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

function sanitizeParams(method, params) {
  if (!params || typeof params !== 'object') return {};
  switch (method) {
    case 'thread/started': {
      const t = params.thread || {};
      return {
        thread: {
          id: t.id || params.threadId || null,
          name: t.name || null,
          preview: t.preview || '',
          cwd: t.cwd || null,
          model: t.model || null,
          reasoningEffort: t.reasoningEffort || null,
          status: t.status || { type: 'idle' },
          createdAt: t.createdAt || null,
          updatedAt: t.updatedAt || null,
          ephemeral: Boolean(t.ephemeral),
          threadSource: t.threadSource || null,
        },
      };
    }
    case 'thread/status/changed':
      return { threadId: params.threadId, status: params.status };
    case 'thread/name/updated':
      return { threadId: params.threadId, name: params.name };
    case 'thread/tokenUsage/updated':
      return { threadId: params.threadId, tokenUsage: params.tokenUsage || params.usage || null };
    case 'turn/started':
    case 'turn/completed':
      return {
        threadId: params.threadId,
        turn: params.turn
          ? { id: params.turn.id, status: params.turn.status, error: params.turn.error || null }
          : null,
      };
    case 'item/started':
    case 'item/completed': {
      const it = params.item || {};
      const safeChanges = Array.isArray(it.changes)
        ? it.changes.slice(0, 30).map((ch) => ({
            path: typeof ch?.path === 'string' ? ch.path.slice(0, 512) : null,
            kind: typeof ch?.kind === 'string' ? ch.kind.slice(0, 32) : 'modified',
            diff: typeof ch?.diff === 'string' ? ch.diff.slice(0, 12288) : null,
          }))
        : null;
      return {
        threadId: params.threadId,
        turnId: params.turnId,
        item: {
          id: it.id || null,
          type: it.type || null,
          status: it.status || null,
          text: it.text ?? null,
          content: it.content ?? null,
          summary: it.summary ?? null,
          command: it.command ?? null,
          cwd: it.cwd ?? null,
          path: typeof it.path === 'string' ? it.path.slice(0, 512) : null,
          kind: typeof it.kind === 'string' ? it.kind.slice(0, 32) : null,
          diff: typeof it.diff === 'string' ? it.diff.slice(0, 12288) : null,
          changes: safeChanges,
          tool: typeof it.tool === 'string' ? it.tool.slice(0, 128) : null,
          name: typeof it.name === 'string' ? it.name.slice(0, 128) : null,
          server: typeof it.server === 'string' ? it.server.slice(0, 128) : null,
          query: typeof it.query === 'string' ? it.query.slice(0, 512) : null,
          exitCode: it.exitCode ?? null,
          durationMs: it.durationMs ?? null,
          aggregatedOutput: typeof it.aggregatedOutput === 'string'
            ? it.aggregatedOutput.slice(0, 16384)
            : null,
        },
      };
    }
    case 'item/agentMessage/delta':
    case 'item/commandExecution/outputDelta':
      return {
        threadId: params.threadId,
        turnId: params.turnId,
        itemId: params.itemId || null,
        delta: typeof params.delta === 'string' ? params.delta : '',
      };
    case 'serverRequest/resolved':
      return { requestId: params.requestId, threadId: params.threadId || null };
    case 'account/rateLimits/updated':
      return { rateLimits: params.rateLimits || params };
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'item/permissions/requestApproval':
      return {
        threadId: params.threadId || null,
        turnId: params.turnId || null,
        itemId: params.itemId || null,
        kind: params.kind || method,
        command: params.command || null,
        cwd: params.cwd || null,
        reason: params.reason || null,
        availableDecisions: Array.isArray(params.availableDecisions)
          ? params.availableDecisions
          : ['accept', 'decline', 'cancel'],
      };
    default:
      return {};
  }
}

export class EventRingBuffer {
  constructor({
    maxSize = 4096,
    maxBytes = 16 * 1024 * 1024,
    dedupePerThreadMax = 1024,
    dedupeTtlMs = 10 * 60 * 1000,
    epochId = crypto.randomBytes(8).toString('hex'),
  } = {}) {
    this.maxSize = maxSize;
    this.maxBytes = maxBytes;
    this.dedupePerThreadMax = dedupePerThreadMax;
    this.dedupeTtlMs = dedupeTtlMs;
    this.epochId = epochId;

    this.seq = 0;
    this.minSeq = 1;
    this.totalBytes = 0;
    this.events = [];
    this._entryBytes = [];
    // Per-thread LRU+TTL dedupe shard: threadKey -> Map(dedupeKey -> expireAtMs)
    this._dedupeShards = new Map();
  }

  _buildDedupeKey(method, sanitized, requestId) {
    if (method === 'item/agentMessage/delta' || method === 'item/commandExecution/outputDelta') {
      // Deltas are distinct streaming chunks; never hash or collapse consecutive identical characters
      return null;
    }
    if (requestId !== undefined) {
      return `req:${method}:${requestId}`;
    }
    if (method === 'serverRequest/resolved') {
      return `resolved:${sanitized.requestId}`;
    }
    if (method === 'item/started' || method === 'item/completed') {
      return `${method}:${sanitized.threadId}:${sanitized.turnId}:${sanitized.item?.id}:${sanitized.item?.status}`;
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      return `${method}:${sanitized.threadId}:${sanitized.turn?.id}:${sanitized.turn?.status}`;
    }
    if (method === 'thread/started') {
      return `${method}:${sanitized.thread?.id}`;
    }
    return null;
  }

  _threadShardKey(sanitized) {
    return sanitized.threadId || sanitized.thread?.id || '__global__';
  }

  _isDuplicate(shardKey, dedupeKey, nowMs) {
    if (!dedupeKey) return false;
    const shard = this._dedupeShards.get(shardKey);
    if (!shard) return false;
    const expireAt = shard.get(dedupeKey);
    if (expireAt === undefined) return false;
    if (nowMs > expireAt) {
      shard.delete(dedupeKey);
      return false;
    }
    return true;
  }

  _recordDedupe(shardKey, dedupeKey, nowMs) {
    if (!dedupeKey) return;
    let shard = this._dedupeShards.get(shardKey);
    if (!shard) {
      shard = new Map();
      this._dedupeShards.set(shardKey, shard);
    }
    if (shard.has(dedupeKey)) shard.delete(dedupeKey);
    shard.set(dedupeKey, nowMs + this.dedupeTtlMs);
    while (shard.size > this.dedupePerThreadMax) {
      const oldestKey = shard.keys().next().value;
      shard.delete(oldestKey);
    }
    if (this._dedupeShards.size > 256) {
      const oldestShard = this._dedupeShards.keys().next().value;
      this._dedupeShards.delete(oldestShard);
    }
  }

  pruneTurnDedupe(threadId, turnId) {
    if (!threadId || !turnId) return;
    const shard = this._dedupeShards.get(threadId);
    if (!shard) return;
    const needle = `:${threadId}:${turnId}:`;
    for (const k of shard.keys()) {
      if (k.includes(needle) && !k.startsWith('turn/completed:')) {
        shard.delete(k);
      }
    }
  }

  pushNotification(method, rawParams, nowMs = Date.now()) {
    if (!ALLOWED_NOTIFICATION_METHODS.has(method)) return null;
    // Skip internal ephemeral title-generator threads from polluting mobile UI
    if (method === 'thread/started' && rawParams?.thread?.ephemeral) return null;

    const params = sanitizeParams(method, rawParams);
    const shardKey = this._threadShardKey(params);
    const dedupeKey = this._buildDedupeKey(method, params, undefined);
    if (this._isDuplicate(shardKey, dedupeKey, nowMs)) return null;
    this._recordDedupe(shardKey, dedupeKey, nowMs);

    if (method === 'turn/completed' && params.threadId && params.turn?.id) {
      this.pruneTurnDedupe(params.threadId, params.turn.id);
    }

    const envelope = {
      seq: ++this.seq,
      ts: new Date(nowMs).toISOString(),
      kind: 'notification',
      method,
      params,
    };
    this._append(envelope);
    return envelope;
  }

  pushApprovalRequest(requestId, method, rawParams, nowMs = Date.now()) {
    if (!ALLOWED_APPROVAL_METHODS.has(method)) return null;
    const params = sanitizeParams(method, rawParams);
    const shardKey = this._threadShardKey(params);
    const dedupeKey = this._buildDedupeKey(method, params, requestId);
    if (this._isDuplicate(shardKey, dedupeKey, nowMs)) return null;
    this._recordDedupe(shardKey, dedupeKey, nowMs);

    const envelope = {
      seq: ++this.seq,
      ts: new Date(nowMs).toISOString(),
      kind: 'approval_request',
      requestId,
      method,
      params,
    };
    this._append(envelope);
    return envelope;
  }

  since(lastSeq = 0, clientEpochId = null) {
    const epochMismatch = Boolean(clientEpochId && clientEpochId !== this.epochId);
    const currentMin = this.events.length > 0 ? this.events[0].seq : this.seq + 1;
    const bufferWrapped = lastSeq > 0 && lastSeq < currentMin - 1;
    const syncReset = epochMismatch || bufferWrapped;

    if (syncReset) {
      return {
        epochId: this.epochId,
        latestSeq: this.seq,
        headSeq: this.seq,
        minSeq: currentMin,
        truncated: true,
        syncReset: true,
        resetReason: epochMismatch ? 'epoch_changed' : 'buffer_wrapped',
        events: [],
      };
    }

    const items = this.events.filter((e) => e.seq > lastSeq);
    return {
      epochId: this.epochId,
      latestSeq: this.seq,
      headSeq: this.seq,
      minSeq: currentMin,
      truncated: false,
      syncReset: false,
      events: items,
    };
  }

  _append(envelope) {
    const approxBytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    this.events.push(envelope);
    this._entryBytes.push(approxBytes);
    this.totalBytes += approxBytes;

    // Dual-threshold eviction: cap both entry count and heap byte usage
    while (
      this.events.length > this.maxSize ||
      (this.events.length > 1 && this.totalBytes > this.maxBytes)
    ) {
      this.events.shift();
      this.totalBytes -= this._entryBytes.shift() || 0;
    }
    this.minSeq = this.events.length > 0 ? this.events[0].seq : this.seq + 1;
  }
}
