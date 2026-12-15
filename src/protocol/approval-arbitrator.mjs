// Phase 2: Approval Arbitrator with Submitting Lock, Duplicate (409), Expiration (410), and Unknown-ID (404) Guards
// Security rule: NEVER auto-approve any request. Upstream state (SSOT) or desktop bypass always wins cleanly.

const VALID_DECISIONS = new Set(['accept', 'decline', 'cancel']);

export class ApprovalArbitrator {
  constructor({ ttlMs = 5 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.records = new Map(); // String(requestId) -> record
  }

  register(requestId, method, params, nowMs = Date.now()) {
    const key = String(requestId);
    const existing = this.records.get(key);
    if (existing) return existing;

    const record = {
      requestId,
      key,
      method,
      params,
      status: 'pending', // pending | submitting | resolved | expired
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs,
      submittingAtMs: null,
      resolvedAtMs: null,
      resolvedBy: null,
      decision: null,
    };
    this.records.set(key, record);
    return record;
  }

  listPending(nowMs = Date.now()) {
    const list = [];
    for (const rec of this.records.values()) {
      if (rec.status === 'pending' || rec.status === 'submitting') {
        if (nowMs > rec.expiresAtMs) {
          rec.status = 'expired';
          continue;
        }
        list.push({
          requestId: rec.requestId,
          method: rec.method,
          params: rec.params,
          status: rec.status,
          createdAtMs: rec.createdAtMs,
          expiresAtMs: rec.expiresAtMs,
        });
      }
    }
    return list;
  }

  markResolvedByUpstream(requestId, actor = 'desktop_or_server', nowMs = Date.now()) {
    const rec = this.records.get(String(requestId));
    if (!rec) return false;
    if (rec.status === 'pending' || rec.status === 'submitting') {
      rec.status = 'resolved';
      if (!rec.resolvedBy) rec.resolvedBy = actor;
      rec.resolvedAtMs = nowMs;
      return true;
    }
    return false;
  }

  submitDecision(requestId, decision, actor = 'mobile', nowMs = Date.now()) {
    const key = String(requestId);
    const rec = this.records.get(key);
    if (!rec) {
      return { ok: false, httpStatus: 404, code: 'APPROVAL_NOT_FOUND', message: '未找到该审批请求或已失效' };
    }
    if (rec.status === 'submitting') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'APPROVAL_IN_FLIGHT',
        resolvedBy: rec.resolvedBy,
        message: '该审批正在提交中，请勿重复点击',
      };
    }
    if (rec.status === 'resolved') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'APPROVAL_ALREADY_RESOLVED',
        resolvedBy: rec.resolvedBy,
        message: '该审批请求已被处理，禁止重复提交',
      };
    }
    if (rec.status === 'expired' || nowMs > rec.expiresAtMs) {
      rec.status = 'expired';
      return { ok: false, httpStatus: 410, code: 'APPROVAL_EXPIRED', message: '该审批请求已超时过期' };
    }
    if (!VALID_DECISIONS.has(decision)) {
      return { ok: false, httpStatus: 400, code: 'INVALID_DECISION', message: '无效的审批动作' };
    }

    const available = rec.params?.availableDecisions;
    if (Array.isArray(available) && available.length > 0 && !available.includes(decision)) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'DECISION_NOT_AVAILABLE',
        availableDecisions: available,
        message: `该审批仅支持: ${available.join(', ')}`,
      };
    }

    // Atomically lock into submitting state to eliminate concurrent double-tap / cross-device races
    rec.status = 'submitting';
    rec.resolvedBy = actor;
    rec.decision = decision;
    rec.submittingAtMs = nowMs;
    return {
      ok: true,
      httpStatus: 200,
      code: 'SUBMITTING',
      requestId: rec.requestId,
      decision,
    };
  }

  rollbackPending(requestId) {
    const rec = this.records.get(String(requestId));
    if (rec && rec.status === 'submitting') {
      rec.status = 'pending';
      rec.resolvedBy = null;
      rec.decision = null;
      rec.submittingAtMs = null;
      return true;
    }
    return false;
  }

  pruneOld(nowMs = Date.now(), keepMs = 30 * 60 * 1000) {
    for (const [key, rec] of this.records.entries()) {
      if (rec.status !== 'pending' && rec.status !== 'submitting' && nowMs - (rec.resolvedAtMs || rec.createdAtMs) > keepMs) {
        this.records.delete(key);
      }
    }
  }
}
