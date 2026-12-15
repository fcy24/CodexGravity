// Client-side LRU Thread Cache, Drafts, Preferences, Scroll Memory, and Desensitized Diagnostic Log
// Security rule: NEVER persist or export pairToken, credentials, or private message content in logs.

const PREFS_KEY = 'cg_v2_prefs';
const CACHE_KEY = 'cg_v2_thread_cache';
const ALIAS_KEY = 'cg_v2_thread_aliases';
const SCROLL_KEY = 'cg_v2_scroll_pos';
const LAST_THREAD_KEY = 'cg_v2_last_thread';
const MAX_CACHED_THREADS = 12;
const MAX_CACHED_ITEMS_PER_THREAD = 120;
const MAX_DIAG_LOGS = 200;

const DEFAULT_PREFS = {
  theme: 'dark', // 'dark' | 'light' | 'system'
  fontScale: 1,
  haptics: true,
  notifications: true,
  defaultModel: '',
  defaultEffort: '',
  savedAddresses: [],
};

const memThreadCache = new Map(); // threadId -> { thread, items, nextCursor, updatedAt }
const diagLogs = [];

function safeJsonParse(raw, fallback) {
  try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}

export function loadPrefs() {
  const saved = safeJsonParse(localStorage.getItem(PREFS_KEY), {});
  return { ...DEFAULT_PREFS, ...saved };
}

export function savePrefs(partial) {
  const next = { ...loadPrefs(), ...partial };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch {}
  return next;
}

export function getThreadAliases() {
  return safeJsonParse(localStorage.getItem(ALIAS_KEY), {});
}

export function setThreadAlias(threadId, alias) {
  const map = getThreadAliases();
  const clean = String(alias || '').trim();
  if (clean) map[threadId] = clean;
  else delete map[threadId];
  try { localStorage.setItem(ALIAS_KEY, JSON.stringify(map)); } catch {}
  return map;
}

export function getDraft(threadId) {
  if (!threadId) return '';
  try { return localStorage.getItem(`cg_v2_draft_${threadId}`) || ''; } catch { return ''; }
}

export function saveDraft(threadId, text) {
  if (!threadId) return;
  try {
    if (text) localStorage.setItem(`cg_v2_draft_${threadId}`, text);
    else localStorage.removeItem(`cg_v2_draft_${threadId}`);
  } catch {}
}

export function getScrollPos(threadId) {
  const map = safeJsonParse(localStorage.getItem(SCROLL_KEY), {});
  return typeof map[threadId] === 'number' ? map[threadId] : null;
}

export function saveScrollPos(threadId, scrollTop) {
  if (!threadId || typeof scrollTop !== 'number') return;
  const map = safeJsonParse(localStorage.getItem(SCROLL_KEY), {});
  map[threadId] = Math.round(scrollTop);
  const keys = Object.keys(map);
  if (keys.length > 30) delete map[keys[0]];
  try { localStorage.setItem(SCROLL_KEY, JSON.stringify(map)); } catch {}
}

export function getLastThreadId() {
  try { return localStorage.getItem(LAST_THREAD_KEY) || null; } catch { return null; }
}

export function setLastThreadId(threadId) {
  try {
    if (threadId) localStorage.setItem(LAST_THREAD_KEY, threadId);
    else localStorage.removeItem(LAST_THREAD_KEY);
  } catch {}
}

function hydrateMemCache() {
  if (memThreadCache.size > 0) return;
  const stored = safeJsonParse(localStorage.getItem(CACHE_KEY), {});
  for (const [tid, entry] of Object.entries(stored)) {
    if (entry && Array.isArray(entry.items)) {
      memThreadCache.set(tid, entry);
    }
  }
}

function persistMemCache() {
  const obj = {};
  for (const [tid, entry] of memThreadCache.entries()) {
    obj[tid] = {
      thread: entry.thread,
      items: entry.items.slice(-MAX_CACHED_ITEMS_PER_THREAD),
      nextCursor: entry.nextCursor || null,
      updatedAt: entry.updatedAt,
    };
  }
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(obj));
  } catch {
    // Storage quota exceeded: keep only the 4 most recent threads
    const keys = Array.from(memThreadCache.keys()).slice(-4);
    const small = {};
    for (const k of keys) small[k] = obj[k];
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(small)); } catch {}
  }
}

export function getCachedThread(threadId) {
  hydrateMemCache();
  const entry = memThreadCache.get(threadId);
  if (!entry) return null;
  // Touch LRU
  memThreadCache.delete(threadId);
  memThreadCache.set(threadId, entry);
  return entry;
}

export function putCachedThread(threadId, { thread, items, nextCursor }) {
  if (!threadId) return;
  hydrateMemCache();
  memThreadCache.delete(threadId);
  memThreadCache.set(threadId, {
    thread: thread || null,
    items: Array.isArray(items) ? items.slice(-MAX_CACHED_ITEMS_PER_THREAD) : [],
    nextCursor: nextCursor || null,
    updatedAt: Date.now(),
  });
  while (memThreadCache.size > MAX_CACHED_THREADS) {
    const oldest = memThreadCache.keys().next().value;
    memThreadCache.delete(oldest);
  }
  persistMemCache();
}

export function clearThreadCache() {
  memThreadCache.clear();
  try { localStorage.removeItem(CACHE_KEY); } catch {}
}

export function addDiagLog(category, message, meta = null) {
  const entry = {
    ts: new Date().toISOString(),
    cat: String(category || 'sys'),
    msg: sanitizeLogText(message),
    ...(meta ? { meta: sanitizeMeta(meta) } : {}),
  };
  diagLogs.push(entry);
  if (diagLogs.length > MAX_DIAG_LOGS) diagLogs.shift();
}

function sanitizeLogText(text) {
  return String(text || '')
    .replace(/token=[A-Za-z0-9._-]+/gi, 'token=[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

function sanitizeMeta(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (/token|secret|auth|key|password|cookie|text|body|prompt/i.test(k)) continue;
    out[k] = typeof v === 'string' ? sanitizeLogText(v) : v;
  }
  return out;
}

export function exportDesensitizedLogs(extraSummary = {}) {
  return JSON.stringify({
    app: 'CodexGravity Mobile',
    version: '0.2.0',
    exportedAt: new Date().toISOString(),
    summary: sanitizeMeta(extraSummary),
    logs: diagLogs,
  }, null, 2);
}
