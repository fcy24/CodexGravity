// CodexGravity V0.2 Mobile Client Core
// Architecture: Incremental DOM patching (zero full-list rebuilds on streaming), LRU local cache,
// 6-category connection diagnostics, single-flight reconnect, real-protocol Agent cards, safe approvals, Android native bridge.
import { icon } from './js/icons.js';
import { renderMarkdown, escapeHtml } from './js/markdown.js';
import {
  loadPrefs, savePrefs, getThreadAliases, setThreadAlias,
  getDraft, saveDraft, getScrollPos, saveScrollPos,
  getLastThreadId, setLastThreadId,
  getCachedThread, putCachedThread, clearThreadCache, addDiagLog,
} from './js/cache.js';
import {
  renderCommandCardHtml, renderFileChangeCardHtml,
  renderGenericToolCardHtml, renderApprovalCardEl,
} from './js/agent-cards.js';
import { renderSettingsView } from './js/settings-view.js';

const $ = (id) => document.getElementById(id);

const nativeBridge = {
  get available() { return Boolean(window.CodexGravityNative); },
  getInfo() {
    try {
      const raw = window.CodexGravityNative?.getNativeInfo?.();
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  },
  openKeepAliveGuide() { try { window.CodexGravityNative?.openKeepAliveGuide?.(); } catch {} },
  openUrlConfig() { try { window.CodexGravityNative?.openUrlConfig?.(); } catch {} },
  setSystemBarStyle(isDark, bgHex) { try { window.CodexGravityNative?.setSystemBarStyle?.(Boolean(isDark), bgHex); } catch {} },
  haptic(kind = 'light') {
    if (!state.prefs.haptics) return;
    try {
      if (window.CodexGravityNative?.hapticFeedback) {
        window.CodexGravityNative.hapticFeedback(kind);
      } else if (navigator.vibrate) {
        navigator.vibrate(kind === 'medium' ? 18 : 10);
      }
    } catch {}
  },
  notify(title, body) {
    if (!state.prefs.notifications) return;
    try {
      if (window.CodexGravityNative?.sendLocalNotification) {
        window.CodexGravityNative.sendLocalNotification(String(title), String(body));
        return;
      }
    } catch {}
    if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
      try { new Notification(title, { body }); } catch {}
    }
  },
};

const state = {
  token: '',
  deviceId: '',
  epochId: '',
  ws: null,
  connEpoch: 0,
  lastSeq: 0,
  reconnectAttempt: 0,
  reconnectTimer: null,
  debounceTimer: null,
  hbTimer: null,
  creatingThreadPromise: null,
  readTimeoutTimer: null,
  resyncing: false,

  prefs: loadPrefs(),
  aliases: getThreadAliases(),
  meta: null,
  statusRes: null,
  selectedModel: '',
  selectedEffort: '',
  selectedCwd: '',

  threads: [],
  threadSearch: '',
  workspaceFilter: '__all__',
  activeThreadId: null,
  nextHistoryCursor: null,

  // Incremental message DOM store
  itemsById: new Map(),
  itemOrder: [],
  itemElements: new Map(), // itemId -> HTMLElement
  dirtyItemIds: new Set(),
  renderRafId: null,
  userPinnedBottom: true,

  // Real protocol agent state (never fabricated)
  activeRunning: false,
  agentPhase: 'idle', // 'idle' | 'waiting' | 'streaming' | 'tool' | 'approval' | 'error'
  agentPhaseDetail: '',
  turnStartedAt: null,
  elapsedTimer: null,
  sending: false,

  pendingApprovals: new Map(),
  connState: { kind: 'warn', category: '连接中', label: '连接中', detail: '' },
};

// --- Initialization of Static Icons ---
function mountStaticIcons() {
  $('menuBtn').innerHTML = icon('menu', 20);
  $('quickNewBtn').innerHTML = icon('plus', 20);
  $('settingsBtn').innerHTML = icon('settings', 19);
  $('newThreadBtn').innerHTML = `${icon('plus', 16)}<span>新建会话</span>`;
  $('refreshThreadsBtn').innerHTML = icon('refresh', 18);
  $('searchIconSlot').innerHTML = icon('search', 15);
  $('sidebarSettingsBtn').innerHTML = `${icon('settings', 17)}<span>设置与连接管理</span>`;
  $('sendBtn').innerHTML = icon('send', 19);
  $('interruptBtn').innerHTML = icon('stop', 18);
  $('jumpBottomBtn').innerHTML = `${icon('arrowDown', 15)}<span>最新消息</span>`;
  $('closeModelSheetBtn').innerHTML = icon('close', 20);
  $('closeSettingsBtn').innerHTML = icon('close', 20);
  if (nativeBridge.available) {
    $('authNativeUrlBtn').classList.remove('hidden');
  }
}

// --- Theme & Typography ---
const systemDarkMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function applyAppearance() {
  const mode = state.prefs.theme || 'dark';
  const effectiveDark = mode === 'system'
    ? (systemDarkMq ? systemDarkMq.matches : true)
    : mode !== 'light';
  document.documentElement.dataset.theme = effectiveDark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--font-scale', String(state.prefs.fontScale || 1));
  const bgHex = effectiveDark ? '#0E1116' : '#F6F7F9';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', bgHex);
  nativeBridge.setSystemBarStyle(effectiveDark, bgHex);
}
if (systemDarkMq?.addEventListener) {
  systemDarkMq.addEventListener('change', () => {
    if (state.prefs.theme === 'system') applyAppearance();
  });
}

// --- Toast & Dialog Helpers ---
let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

function openDialog({ title, message = '', inputValue = null, confirmText = '确定', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = $('dialogBackdrop');
    const input = $('dialogInput');
    const confirmBtn = $('dialogConfirmBtn');
    const cancelBtn = $('dialogCancelBtn');

    $('dialogTitle').textContent = title;
    $('dialogMessage').textContent = message;
    $('dialogMessage').classList.toggle('hidden', !message);

    if (inputValue !== null) {
      input.value = inputValue;
      input.classList.remove('hidden');
    } else {
      input.classList.add('hidden');
    }

    confirmBtn.textContent = confirmText;
    confirmBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    backdrop.classList.remove('hidden');
    if (inputValue !== null) setTimeout(() => input.focus(), 50);

    const finish = (val) => {
      backdrop.classList.add('hidden');
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      backdrop.onclick = null;
      resolve(val);
    };
    confirmBtn.onclick = () => finish(inputValue !== null ? input.value : true);
    cancelBtn.onclick = () => finish(null);
    backdrop.onclick = (e) => { if (e.target === backdrop) finish(null); };
  });
}

// --- Device ID & Token ---
function getOrCreateDeviceId() {
  let id = localStorage.getItem('cg_device_id');
  if (!id) {
    id = 'mob-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36);
    localStorage.setItem('cg_device_id', id);
  }
  return id;
}

function getInitialToken() {
  const params = new URLSearchParams(location.search);
  const q = params.get('token');
  if (q) {
    localStorage.setItem('cg_pair_token', q);
    history.replaceState({}, '', location.pathname);
    return q;
  }
  return localStorage.getItem('cg_pair_token') || '';
}

// --- 6-Category Connection Diagnostics ---
function classifyFailure(err, statusRes = null) {
  if (!navigator.onLine) {
    return { kind: 'err', category: '手机网络异常', label: '无网络', detail: '请检查手机 Wi-Fi 或移动数据连接' };
  }
  if (err?.status === 401) {
    return { kind: 'err', category: '设备认证失效', label: '需重配对', detail: '配对令牌已失效或已更换，请重新扫码配对' };
  }
  if (err?.status === 502 || err?.status === 503 || err?.status === 504) {
    return { kind: 'err', category: '公网隧道异常', label: '隧道异常', detail: `隧道返回 HTTP ${err.status}，请检查电脑端 ngrok / 隧道状态` };
  }
  if (err?.status === 500) {
    return { kind: 'warn', category: 'Codex 后端报错', label: '执行报错', detail: err.message || '电脑端 Codex 返回内部错误' };
  }
  if (err?.status >= 400 && err?.status < 500) {
    return { kind: 'warn', category: '请求参数异常', label: '请求异常', detail: err.message || `HTTP ${err.status}` };
  }
  if (statusRes && (!statusRes.hubConnected || !statusRes.hubInitialized)) {
    return { kind: 'warn', category: 'Codex 后端异常', label: '后端异常', detail: '网关在线，但电脑端 Codex app-server 未就绪' };
  }
  if (err?.name === 'AbortError') {
    return { kind: 'err', category: '电脑离线', label: '电脑离线', detail: '连接超时，电脑可能已休眠或离线' };
  }
  const host = location.hostname;
  const isTunnel = /ngrok|trycloudflare|tailscale|ts\.net/i.test(host);
  if (isTunnel) {
    return { kind: 'err', category: '公网隧道异常', label: '隧道断开', detail: '无法连通公网隧道，请确认电脑端网关与隧道正在运行' };
  }
  return { kind: 'err', category: '网关未启动', label: '网关离线', detail: '无法访问电脑端网关端口，请确认已启动 CodexGravity' };
}

function setConnStatus(kind, label, { category = label, detail = '', showBanner = false } = {}) {
  state.connState = { kind, category, label, detail };
  const pill = $('connPill');
  pill.className = `conn-pill is-${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : 'warn'}`;
  $('connLabel').textContent = label;

  const banner = $('connBanner');
  if (showBanner && kind !== 'ok') {
    banner.classList.remove('hidden');
    banner.classList.toggle('is-err', kind === 'err');
    $('connBannerTitle').textContent = category;
    $('connBannerDetail').textContent = detail || '正在尝试自动恢复连接...';
  } else {
    banner.classList.add('hidden');
  }
}

async function api(path, opts = {}, { timeoutMs = 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(path, {
      ...opts,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${state.token}`,
        'ngrok-skip-browser-warning': '1',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function runConnectionDiagnostics() {
  if (!navigator.onLine) {
    return classifyFailure(null, null);
  }
  const t0 = performance.now();
  try {
    const st = await api('/api/status', {}, { timeoutMs: 8000 });
    state.statusRes = st;
    const ms = Math.round(performance.now() - t0);
    if (!st.hubConnected || !st.hubInitialized) {
      return classifyFailure(null, st);
    }
    const wsOk = state.ws && state.ws.readyState === WebSocket.OPEN;
    const res = {
      kind: wsOk ? 'ok' : 'warn',
      category: wsOk ? '连接健康' : '实时通道恢复中',
      detail: `网关响应 ${ms}ms · Codex 后端在线 · WS ${wsOk ? '已连接' : '重连中'}`,
    };
    addDiagLog('diag', res.detail, { rttMs: ms, wsOk });
    return res;
  } catch (err) {
    const classified = classifyFailure(err, null);
    addDiagLog('diag', classified.category, { status: err?.status || null });
    return classified;
  }
}

// --- Thread Title, Date Grouping, Workspace Filtering ---
function isUuidLike(s) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || '').trim());
}

function getThreadDisplayTitle(t) {
  if (!t) return 'CodexGravity';
  if (state.aliases[t.id]) return state.aliases[t.id];
  if (t.name && !isUuidLike(t.name)) return t.name;
  if (t.preview && t.preview.trim()) {
    return t.preview.trim().replace(/\s+/g, ' ').slice(0, 32);
  }
  return '未命名会话';
}

function getWorkspaceLabel(cwd) {
  if (!cwd) return '默认工作区';
  const parts = String(cwd).split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function getDateBucket(iso) {
  if (!iso) return '更早';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '更早';
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ts = d.getTime();
  if (ts >= startToday) return '今天';
  if (ts >= startToday - 86400000) return '昨天';
  if (ts >= startToday - 7 * 86400000) return '近 7 天';
  return '更早';
}

const EFFORT_LABELS = {
  '': '默认',
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
};

function extractEffortValue(item) {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object') {
    const v = item.reasoningEffort ?? item.effort ?? item.value ?? item.id ?? item.name ?? '';
    return typeof v === 'string' ? v.trim() : '';
  }
  return '';
}

function getNormalizedEfforts(modelObj) {
  const raw = modelObj?.supportedReasoningEfforts;
  if (!Array.isArray(raw) || raw.length === 0) return ['low', 'medium', 'high'];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const val = extractEffortValue(item);
    if (val && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out.length > 0 ? out : ['low', 'medium', 'high'];
}

function formatEffortLabel(val, { withSuffix = false } = {}) {
  const key = extractEffortValue(val);
  if (!key) return withSuffix ? '默认档位' : '默认';
  const base = EFFORT_LABELS[key] || key;
  return withSuffix && EFFORT_LABELS[key] ? `${base}推理` : base;
}

function updateTopTitleBar() {
  const active = state.threads.find((t) => t.id === state.activeThreadId);
  $('activeTitle').textContent = active ? getThreadDisplayTitle(active) : 'CodexGravity';

  const modelObj = (state.meta?.models || []).find((m) => (m.id || m.model) === state.selectedModel);
  const modelName = modelObj ? (modelObj.displayName || modelObj.id) : (state.selectedModel || '默认模型');
  const effortStr = formatEffortLabel(state.selectedEffort, { withSuffix: true });
  $('activeSubMeta').textContent = `${modelName} · ${effortStr}`;
}

function renderWorkspaceChips() {
  const wrap = $('workspaceChips');
  const seen = new Set();
  for (const t of state.threads) seen.add(getWorkspaceLabel(t.cwd));
  const labels = ['__all__', ...Array.from(seen)];
  wrap.innerHTML = '';
  for (const lbl of labels) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `ws-chip ${state.workspaceFilter === lbl ? 'active' : ''}`;
    btn.textContent = lbl === '__all__' ? '全部' : lbl;
    btn.onclick = () => {
      state.workspaceFilter = lbl;
      renderWorkspaceChips();
      renderThreads();
    };
    wrap.appendChild(btn);
  }
}

function renderThreads() {
  const list = $('threadList');
  list.innerHTML = '';
  const q = state.threadSearch.trim().toLowerCase();

  const pendingThreadIds = new Set();
  for (const app of state.pendingApprovals.values()) {
    if (app.params?.threadId) pendingThreadIds.add(app.params.threadId);
  }

  const filtered = state.threads.filter((t) => {
    const ws = getWorkspaceLabel(t.cwd);
    if (state.workspaceFilter !== '__all__' && ws !== state.workspaceFilter) return false;
    if (!q) return true;
    const title = getThreadDisplayTitle(t).toLowerCase();
    return title.includes(q) || ws.toLowerCase().includes(q) || (t.preview || '').toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    list.innerHTML = '<div style="padding:20px 12px; text-align:center; font-size:13px; color:var(--text-tertiary);">未找到匹配的会话</div>';
    return;
  }

  const groups = new Map([['今天', []], ['昨天', []], ['近 7 天', []], ['更早', []]]);
  for (const t of filtered) {
    const b = getDateBucket(t.updatedAt || t.createdAt);
    groups.get(b).push(t);
  }

  for (const [label, items] of groups.entries()) {
    if (items.length === 0) continue;
    const hdr = document.createElement('div');
    hdr.className = 'thread-group-label';
    hdr.textContent = label;
    list.appendChild(hdr);

    for (const t of items) {
      const el = document.createElement('div');
      el.className = `thread-item ${t.id === state.activeThreadId ? 'active' : ''}`;
      el.setAttribute('role', 'listitem');
      const isRunning = t.status?.type === 'active';
      const hasApproval = pendingThreadIds.has(t.id);
      const wsLabel = getWorkspaceLabel(t.cwd);
      const modelShort = t.model ? String(t.model).replace(/^gpt-/i, 'GPT-') : '';

      el.innerHTML = `
        <div class="thread-item-main">
          <div class="thread-item-row">
            <span class="thread-name"></span>
            ${hasApproval ? '<span class="thread-badge approval">待审批</span>' : ''}
            ${isRunning ? '<span class="thread-badge running">运行中</span>' : ''}
          </div>
          <div class="thread-meta">
            <span class="thread-meta-cwd"></span>
            ${modelShort ? `<span>· ${escapeHtml(modelShort)}</span>` : ''}
          </div>
        </div>
        <button type="button" class="thread-rename-btn" aria-label="重命名会话">${icon('edit', 14)}</button>
      `;
      el.querySelector('.thread-name').textContent = getThreadDisplayTitle(t);
      el.querySelector('.thread-meta-cwd').textContent = wsLabel;

      el.querySelector('.thread-rename-btn').onclick = async (ev) => {
        ev.stopPropagation();
        const nextName = await openDialog({
          title: '重命名会话（本地显示名）',
          message: '仅修改本机显示标题，不影响电脑端原始会话数据。',
          inputValue: getThreadDisplayTitle(t),
          confirmText: '保存',
        });
        if (nextName !== null) {
          state.aliases = setThreadAlias(t.id, nextName);
          renderThreads();
          updateTopTitleBar();
          showToast('会话名称已更新');
        }
      };

      el.onclick = () => {
        closeSidebar();
        openThread(t.id);
      };
      list.appendChild(el);
    }
  }
}

// --- Incremental Message DOM Rendering (Zero Full-List Rebuild on Streaming) ---
function extractText(it) {
  if (typeof it.text === 'string' && it.text.length > 0) return it.text;
  if (Array.isArray(it.content)) return it.content.map((c) => c.text || '').join('');
  return '';
}

function buildItemElement(it) {
  const row = document.createElement('div');
  row.dataset.itemId = it.id;
  updateItemElement(row, it);
  return row;
}

function updateItemElement(row, it) {
  if (it.type === 'userMessage') {
    row.className = 'msg-row is-user';
    let bubble = row.querySelector('.msg-bubble-user');
    if (!bubble) {
      row.innerHTML = '<div class="msg-bubble-user"></div>';
      bubble = row.querySelector('.msg-bubble-user');
    }
    bubble.textContent = extractText(it);
    return;
  }

  if (it.type === 'agentMessage') {
    row.className = 'msg-row is-agent';
    let body = row.querySelector('.md-body');
    const rawText = extractText(it);
    if (!body) {
      row.innerHTML = `
        <div class="msg-agent-wrap">
          <div class="msg-agent-head">
            <span class="msg-agent-label">Codex</span>
            <div class="msg-actions">
              <button type="button" class="msg-mini-btn" data-action="copy-msg">${icon('copy', 13)}<span>复制</span></button>
            </div>
          </div>
          <div class="md-body"></div>
        </div>`;
      body = row.querySelector('.md-body');
    }
    body.innerHTML = renderMarkdown(rawText);
    row.dataset.rawText = rawText;
    return;
  }

  if (it.type === 'commandExecution') {
    row.className = 'msg-row is-agent';
    const wasOpen = row.querySelector('.agent-card-head')?.getAttribute('aria-expanded') === 'true';
    row.innerHTML = renderCommandCardHtml(it);
    if (wasOpen) {
      const head = row.querySelector('.agent-card-head');
      const cardBody = row.querySelector('.agent-card-body');
      if (head && cardBody) {
        head.setAttribute('aria-expanded', 'true');
        cardBody.classList.remove('hidden');
      }
    }
    return;
  }

  if (it.type === 'fileChange') {
    row.className = 'msg-row is-agent';
    const wasOpen = row.querySelector('.agent-card-head')?.getAttribute('aria-expanded') === 'true';
    row.innerHTML = renderFileChangeCardHtml(it);
    if (wasOpen) {
      row.querySelector('.agent-card-head')?.setAttribute('aria-expanded', 'true');
      row.querySelector('.agent-card-body')?.classList.remove('hidden');
    }
    return;
  }

  if (it.type === 'reasoning' || it.type === 'toolCall' || it.type === 'mcpToolCall' || it.type === 'webSearch') {
    row.className = 'msg-row is-agent';
    row.innerHTML = renderGenericToolCardHtml(it);
    return;
  }

  row.className = 'msg-row hidden';
}

function resetMessagesDom() {
  const box = $('messages');
  box.innerHTML = '';
  state.itemElements.clear();
  state.dirtyItemIds.clear();
  const frag = document.createDocumentFragment();
  for (const id of state.itemOrder) {
    const it = state.itemsById.get(id);
    if (!it) continue;
    const el = buildItemElement(it);
    state.itemElements.set(id, el);
    frag.appendChild(el);
  }
  box.appendChild(frag);
  $('emptyState').classList.toggle('hidden', state.itemOrder.length > 0);
  syncComposerControls();
}

function flushDirtyItems() {
  state.renderRafId = null;
  if (state.dirtyItemIds.size === 0) return;

  const box = $('messages');
  const wrap = $('messagesWrap');
  const shouldFollow = state.userPinnedBottom;

  for (const id of state.dirtyItemIds) {
    const it = state.itemsById.get(id);
    if (!it) continue;
    const existing = state.itemElements.get(id);
    if (existing) {
      updateItemElement(existing, it);
    } else {
      const el = buildItemElement(it);
      state.itemElements.set(id, el);
      box.appendChild(el);
    }
  }
  state.dirtyItemIds.clear();
  $('emptyState').classList.toggle('hidden', state.itemOrder.length > 0);
  syncComposerControls();

  if (shouldFollow) {
    wrap.scrollTop = wrap.scrollHeight;
  } else {
    $('jumpBottomBtn').classList.remove('hidden');
  }
}

function schedulePatchItem(itemId) {
  state.dirtyItemIds.add(itemId);
  if (state.renderRafId !== null) return;
  const raf = window.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
  state.renderRafId = raf(flushDirtyItems);
}

function upsertItem(item, { markDirty = true } = {}) {
  if (!item || !item.id) return;
  if (!state.itemsById.has(item.id)) {
    state.itemOrder.push(item.id);
    state.itemsById.set(item.id, { ...item });
  } else {
    const prev = state.itemsById.get(item.id);
    state.itemsById.set(item.id, {
      ...prev,
      ...item,
      text: item.text ?? prev.text ?? '',
      aggregatedOutput: item.aggregatedOutput ?? prev.aggregatedOutput ?? '',
    });
  }
  if (markDirty) schedulePatchItem(item.id);
}

function updateAgentStatusStrip() {
  const strip = $('agentStatusStrip');
  const hasApproval = state.pendingApprovals.size > 0;
  if (!state.activeRunning && !hasApproval && state.agentPhase !== 'error') {
    strip.classList.add('hidden');
    if (state.elapsedTimer) { clearInterval(state.elapsedTimer); state.elapsedTimer = null; }
    return;
  }

  strip.classList.remove('hidden');
  const label = hasApproval
    ? `等待你审批（${state.pendingApprovals.size} 项）`
    : state.agentPhase === 'tool'
      ? (state.agentPhaseDetail || '正在执行工具/命令...')
      : state.agentPhase === 'streaming'
        ? '正在接收回复...'
        : state.agentPhase === 'error'
          ? (state.agentPhaseDetail || '任务异常结束')
          : '等待模型响应...';
  $('agentStatusText').textContent = label;

  const updateElapsed = () => {
    if (!state.turnStartedAt || !state.activeRunning) {
      $('agentStatusElapsed').textContent = '';
      return;
    }
    const sec = Math.max(0, Math.floor((Date.now() - state.turnStartedAt) / 1000));
    $('agentStatusElapsed').textContent = `${sec}s`;
  };
  updateElapsed();
  if (state.activeRunning && !state.elapsedTimer) {
    state.elapsedTimer = setInterval(updateElapsed, 1000);
  }
}

function syncComposerControls() {
  const hasText = $('promptInput').value.trim().length > 0;
  $('interruptBtn').classList.toggle('hidden', !state.activeRunning);
  $('sendBtn').classList.toggle('hidden', state.activeRunning && !hasText);
  $('sendBtn').disabled = state.sending || !hasText;
  updateAgentStatusStrip();
}

// --- Approvals (Zero Auto-Approve) ---
function renderApprovals() {
  const bar = $('approvalBar');
  const list = Array.from(state.pendingApprovals.values());
  if (list.length === 0) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    updateAgentStatusStrip();
    renderThreads();
    return;
  }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  for (const app of list) {
    const card = renderApprovalCardEl(app, async (requestId, decision) => {
      nativeBridge.haptic('medium');
      try {
        await api(`/api/approvals/${encodeURIComponent(requestId)}/decision`, {
          method: 'POST',
          body: JSON.stringify({ decision }),
        });
        state.pendingApprovals.delete(String(requestId));
        renderApprovals();
        showToast(decision === 'accept' ? '已批准执行' : '已拒绝请求');
      } catch (err) {
        showToast(`审批提交失败：${err.message}`);
        state.pendingApprovals.delete(String(requestId));
        renderApprovals();
      }
    });
    bar.appendChild(card);
  }
  updateAgentStatusStrip();
  renderThreads();
}

// --- Threads & Instant Cached Switching ---
async function loadThreads() {
  const res = await api('/api/threads?limit=50');
  state.threads = res.data || res.threads || [];
  renderWorkspaceChips();
  renderThreads();
  updateTopTitleBar();
}

function persistCurrentThreadCache() {
  if (!state.activeThreadId) return;
  const thread = state.threads.find((t) => t.id === state.activeThreadId) || null;
  const items = state.itemOrder.map((id) => state.itemsById.get(id)).filter(Boolean);
  putCachedThread(state.activeThreadId, {
    thread,
    items,
    nextCursor: state.nextHistoryCursor,
  });
}

async function openThread(threadId, { appendOlder = false, silentRefresh = false } = {}) {
  const wrap = $('messagesWrap');
  if (state.activeThreadId && state.activeThreadId !== threadId && !appendOlder) {
    saveScrollPos(state.activeThreadId, wrap.scrollTop);
    persistCurrentThreadCache();
  }

  const switching = state.activeThreadId !== threadId;
  state.activeThreadId = threadId;
  setLastThreadId(threadId);
  renderThreads();
  updateTopTitleBar();

  // Restore saved draft for this thread
  if (switching && !appendOlder) {
    const draft = getDraft(threadId);
    $('promptInput').value = draft;
    autoResizeComposer();
    syncComposerControls();

    // Instant render from local LRU cache (Telegram-style zero wait)
    const cached = getCachedThread(threadId);
    if (cached && cached.items.length > 0) {
      state.itemsById.clear();
      state.itemOrder = [];
      for (const it of cached.items) upsertItem(it, { markDirty: false });
      state.nextHistoryCursor = cached.nextCursor || null;
      $('loadMoreWrap').classList.toggle('hidden', !state.nextHistoryCursor);
      resetMessagesDom();
      const savedTop = getScrollPos(threadId);
      if (savedTop !== null) {
        wrap.scrollTop = savedTop;
        state.userPinnedBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 90;
      } else {
        wrap.scrollTop = wrap.scrollHeight;
        state.userPinnedBottom = true;
      }
      $('jumpBottomBtn').classList.toggle('hidden', state.userPinnedBottom);
    } else {
      // Clear stale messages from previous thread immediately and show lightweight loading state
      state.itemsById.clear();
      state.itemOrder = [];
      state.nextHistoryCursor = null;
      $('loadMoreWrap').classList.add('hidden');
      resetMessagesDom();
      $('emptyState').classList.remove('hidden');
      const titleEl = $('emptyState').querySelector('h2');
      const descEl = $('emptyState').querySelector('p');
      if (titleEl) titleEl.textContent = '正在加载历史对话...';
      if (descEl) descEl.textContent = '已开启压缩并自动省略图片/视频，仅拉取最近 8 轮以节省流量';
    }
  }

  // Fetch authoritative snapshot (silently updates if cache already painted)
  const prevScrollHeight = appendOlder ? wrap.scrollHeight : 0;
  const prevScrollTop = appendOlder ? wrap.scrollTop : 0;
  const q = appendOlder && state.nextHistoryCursor
    ? `?turnsLimit=8&cursor=${encodeURIComponent(state.nextHistoryCursor)}`
    : '?turnsLimit=8';

  try {
    const hist = await api(`/api/threads/${encodeURIComponent(threadId)}/history${q}`, {}, { timeoutMs: 22000 });
    if (state.activeThreadId !== threadId) return; // User already switched away
    const titleEl = $('emptyState').querySelector('h2');
    const descEl = $('emptyState').querySelector('p');
    if (titleEl) titleEl.textContent = '准备好开始协作了';
    if (descEl) descEl.textContent = '发送指令后，电脑端原生 Codex Desktop 将同步执行并实时回传结果。';

    if (hist.thread) {
      const idx = state.threads.findIndex((t) => t.id === threadId);
      if (idx >= 0) state.threads[idx] = { ...state.threads[idx], ...hist.thread };
      state.activeRunning = hist.thread.status?.type === 'active';
      if (state.activeRunning && !state.turnStartedAt) state.turnStartedAt = Date.now();
    }
    state.nextHistoryCursor = hist.nextCursor || null;
    $('loadMoreWrap').classList.toggle('hidden', !state.nextHistoryCursor);

    if (appendOlder) {
      const olderItems = [];
      for (const turn of hist.turns || []) {
        for (const it of hist.itemsByTurn?.[turn.id] || []) olderItems.push(it);
      }
      const existingSet = new Set(state.itemOrder);
      const prependIds = [];
      for (const it of olderItems) {
        if (!it?.id || existingSet.has(it.id)) continue;
        state.itemsById.set(it.id, { ...it });
        prependIds.push(it.id);
      }
      state.itemOrder = [...prependIds, ...state.itemOrder];
      resetMessagesDom();
      wrap.scrollTop = prevScrollTop + (wrap.scrollHeight - prevScrollHeight);
    } else {
      const freshItems = [];
      for (const turn of hist.turns || []) {
        for (const it of hist.itemsByTurn?.[turn.id] || []) freshItems.push(it);
      }
      // Only full-reset if item list changed compared to cached render
      const sameLen = freshItems.length === state.itemOrder.length &&
        freshItems.every((it, idx) => it.id === state.itemOrder[idx] && extractText(it) === extractText(state.itemsById.get(it.id) || {}));
      if (!sameLen || !silentRefresh) {
        const keepAtBottom = state.userPinnedBottom;
        state.itemsById.clear();
        state.itemOrder = [];
        for (const it of freshItems) upsertItem(it, { markDirty: false });
        resetMessagesDom();
        if (keepAtBottom) wrap.scrollTop = wrap.scrollHeight;
      }
    }

    if (typeof hist.snapshotSeq === 'number' && hist.snapshotSeq > state.lastSeq) {
      state.lastSeq = hist.snapshotSeq;
    }
    if (hist.epochId) state.epochId = hist.epochId;
    persistCurrentThreadCache();
    updateTopTitleBar();
  } catch (err) {
    addDiagLog('history', `加载会话失败: ${err.message}`);
    const titleEl = $('emptyState').querySelector('h2');
    const descEl = $('emptyState').querySelector('p');
    if (titleEl) titleEl.textContent = '历史对话暂未加载成功';
    if (descEl) descEl.textContent = `原因：${err.message || '网络超时'}。你可以重新点击该会话重试。`;
    if (!getCachedThread(threadId)) {
      showToast(`加载历史失败：${err.message}`);
    }
  }
}

// --- Real-Time Event Handling ---
function handleEvent(ev) {
  if (!ev || typeof ev.seq !== 'number') return;
  if (ev.seq <= state.lastSeq) return;

  if (state.lastSeq > 0 && ev.seq > state.lastSeq + 1) {
    state.lastSeq = ev.seq;
    if (state.activeThreadId && !state.resyncing) {
      state.resyncing = true;
      openThread(state.activeThreadId, { silentRefresh: true }).finally(() => { state.resyncing = false; });
    }
    return;
  }
  state.lastSeq = ev.seq;

  if (ev.kind === 'approval_request') {
    state.pendingApprovals.set(String(ev.requestId), {
      requestId: ev.requestId,
      method: ev.method,
      params: ev.params,
    });
    renderApprovals();
    nativeBridge.notify('CodexGravity 待审批请求', ev.params?.command || '电脑端有一条操作等待你亲自确认');
    return;
  }

  const { method, params } = ev;
  if (method === 'serverRequest/resolved') {
    state.pendingApprovals.delete(String(params?.requestId));
    renderApprovals();
    return;
  }

  if (method === 'thread/started' && params?.thread?.id) {
    if (!state.threads.some((t) => t.id === params.thread.id)) {
      state.threads.unshift(params.thread);
      renderWorkspaceChips();
      renderThreads();
    }
    return;
  }

  if (method === 'thread/name/updated' && params?.threadId) {
    const t = state.threads.find((x) => x.id === params.threadId);
    if (t && params.name) t.name = params.name;
    renderThreads();
    if (params.threadId === state.activeThreadId) updateTopTitleBar();
    return;
  }

  if (method === 'thread/status/changed' && params?.threadId) {
    const t = state.threads.find((x) => x.id === params.threadId);
    if (t) t.status = params.status;
    if (params.threadId === state.activeThreadId) {
      state.activeRunning = params.status?.type === 'active';
      if (state.activeRunning && !state.turnStartedAt) state.turnStartedAt = Date.now();
      if (!state.activeRunning) {
        state.turnStartedAt = null;
        state.agentPhase = 'idle';
      }
      syncComposerControls();
    }
    renderThreads();
    return;
  }

  if (method === 'account/rateLimits/updated') {
    if (state.meta) state.meta.rateLimits = params.rateLimits;
    return;
  }

  if (params?.threadId !== state.activeThreadId) return;

  if (method === 'turn/started') {
    state.activeRunning = true;
    state.turnStartedAt = Date.now();
    state.agentPhase = 'waiting';
    state.agentPhaseDetail = '等待模型响应...';
    syncComposerControls();
  } else if (method === 'turn/completed') {
    state.activeRunning = false;
    state.turnStartedAt = null;
    const failed = params?.turn?.status === 'failed' || Boolean(params?.turn?.error);
    state.agentPhase = failed ? 'error' : 'idle';
    state.agentPhaseDetail = failed ? (params?.turn?.error?.message || '任务执行出错') : '';
    syncComposerControls();
    persistCurrentThreadCache();
    nativeBridge.notify('Codex 任务完成', failed ? '任务执行异常，请查看详情' : '电脑端任务已完成');
  } else if (method === 'item/started' || method === 'item/completed') {
    const it = params.item;
    if (it) {
      if (method === 'item/started' && it.type === 'commandExecution') {
        state.agentPhase = 'tool';
        state.agentPhaseDetail = it.command ? `执行命令：${it.command.slice(0, 36)}` : '正在执行命令...';
      } else if (method === 'item/started' && it.type === 'fileChange') {
        state.agentPhase = 'tool';
        state.agentPhaseDetail = '正在修改文件...';
      }
      upsertItem(it, { markDirty: true });
      updateAgentStatusStrip();
      if (method === 'item/completed') persistCurrentThreadCache();
    }
  } else if (method === 'item/agentMessage/delta') {
    const id = params.itemId || 'live-agent';
    const prev = state.itemsById.get(id) || { id, type: 'agentMessage', text: '' };
    prev.text = (prev.text || '') + (params.delta || '');
    state.agentPhase = 'streaming';
    upsertItem(prev, { markDirty: true });
  } else if (method === 'item/commandExecution/outputDelta') {
    const id = params.itemId || 'live-cmd';
    const prev = state.itemsById.get(id) || { id, type: 'commandExecution', status: 'inProgress', aggregatedOutput: '' };
    prev.aggregatedOutput = (prev.aggregatedOutput || '') + (params.delta || '');
    state.agentPhase = 'tool';
    upsertItem(prev, { markDirty: true });
  }
}

// --- WebSocket Connection & Single-Flight Reconnect ---
function clearSocketTimers() {
  if (state.hbTimer) { clearInterval(state.hbTimer); state.hbTimer = null; }
  if (state.readTimeoutTimer) { clearTimeout(state.readTimeoutTimer); state.readTimeoutTimer = null; }
}

function detachAndCloseCurrentWs() {
  clearSocketTimers();
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try { old.close(); } catch {}
  }
}

function armReadTimeout(epoch) {
  if (state.readTimeoutTimer) clearTimeout(state.readTimeoutTimer);
  state.readTimeoutTimer = setTimeout(() => {
    if (epoch !== state.connEpoch) return;
    addDiagLog('ws', 'read_timeout_25s');
    detachAndCloseCurrentWs();
    setConnStatus('warn', '重连中', {
      category: '连接超时',
      detail: '长时间未收到心跳回包，正在重建连接...',
      showBanner: true,
    });
    scheduleReconnect('read_timeout');
  }, 25000);
}

function connectWs() {
  if (!state.token) return;
  if (!navigator.onLine) {
    const f = classifyFailure(null, null);
    setConnStatus(f.kind, f.label, { category: f.category, detail: f.detail, showBanner: true });
    return;
  }
  detachAndCloseCurrentWs();

  const myEpoch = ++state.connEpoch;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = new URLSearchParams({
    token: state.token,
    since: String(state.lastSeq),
    deviceId: state.deviceId,
  });
  if (state.epochId) qs.set('epoch', state.epochId);
  const url = `${proto}//${location.host}/ws/mobile?${qs.toString()}`;
  setConnStatus('warn', '连接中', { category: '正在连接', detail: '正在建立实时同步通道...' });

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.onopen = () => {
    if (myEpoch !== state.connEpoch) { try { ws.close(); } catch {} return; }
    state.reconnectAttempt = 0;
    addDiagLog('ws', 'connected', { since: state.lastSeq });
    setConnStatus('ok', '已连接', { category: '已连接', detail: location.host, showBanner: false });
    armReadTimeout(myEpoch);
    state.hbTimer = setInterval(() => {
      if (myEpoch !== state.connEpoch) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 15000);
  };

  ws.onmessage = (msgEv) => {
    if (myEpoch !== state.connEpoch) return;
    armReadTimeout(myEpoch);
    let msg;
    try { msg = JSON.parse(msgEv.data); } catch { return; }

    if (msg.type === 'pong') return;

    if (msg.type === 'hello') {
      if (msg.epochId) state.epochId = msg.epochId;
      state.pendingApprovals.clear();
      for (const app of msg.pendingApprovals || []) {
        state.pendingApprovals.set(String(app.requestId), app);
      }
      renderApprovals();
      if ((msg.syncReset || msg.truncated) && state.activeThreadId) {
        state.lastSeq = typeof msg.headSeq === 'number' ? msg.headSeq : (msg.latestSeq || 0);
        openThread(state.activeThreadId, { silentRefresh: true });
      }
    } else if (msg.type === 'sync_reset') {
      if (msg.epochId) state.epochId = msg.epochId;
      if (typeof msg.headSeq === 'number') state.lastSeq = msg.headSeq;
      if (state.activeThreadId) openThread(state.activeThreadId, { silentRefresh: true });
    } else if (msg.type === 'event') {
      handleEvent(msg.data);
    }
  };

  ws.onclose = async (ev) => {
    if (myEpoch !== state.connEpoch) return;
    clearSocketTimers();
    state.ws = null;
    addDiagLog('ws', 'closed', { code: ev.code });
    // Probe real failure category if consecutive failures >= 2
    if (state.reconnectAttempt >= 1) {
      const diag = await runConnectionDiagnostics();
      if (diag.category === '设备认证失效') {
        setConnStatus('err', diag.label, { category: diag.category, detail: diag.detail, showBanner: true });
        return; // Stop retrying on 401
      }
      setConnStatus(diag.kind === 'ok' ? 'warn' : diag.kind, diag.kind === 'ok' ? '重连中' : diag.label, {
        category: diag.category,
        detail: diag.detail,
        showBanner: true,
      });
    } else {
      setConnStatus('warn', '重连中', { category: '连接中断', detail: '正在自动重连并同步增量消息...', showBanner: true });
    }
    scheduleReconnect('ws_close');
  };

  ws.onerror = () => {
    if (myEpoch !== state.connEpoch) return;
    try { ws.close(); } catch {}
  };
}

function scheduleReconnect(reason, { resetAttempt = false } = {}) {
  if (!state.token) return;
  if (resetAttempt) state.reconnectAttempt = 0;
  if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
  if (state.debounceTimer) { clearTimeout(state.debounceTimer); state.debounceTimer = null; }

  state.debounceTimer = setTimeout(() => {
    state.debounceTimer = null;
    if (!state.token) return;
    if (resetAttempt) { connectWs(); return; }
    state.reconnectAttempt++;
    const cap = Math.min(20000, 600 * Math.pow(2, state.reconnectAttempt - 1));
    const jitterDelay = Math.floor(Math.random() * cap);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connectWs();
    }, Math.max(300, jitterDelay));
  }, 350);
}

// --- Model & Effort Bottom Sheet ---
function openModelSheet() {
  renderModelSheet();
  $('modelSheetBackdrop').classList.remove('hidden');
  $('modelSheet').classList.remove('hidden');
}

function closeModelSheet() {
  $('modelSheetBackdrop').classList.add('hidden');
  $('modelSheet').classList.add('hidden');
}

function renderModelSheet() {
  const models = state.meta?.models || [];
  const currentModelObj = models.find((m) => (m.id || m.model) === state.selectedModel) || models[0] || null;
  const supported = getNormalizedEfforts(currentModelObj);

  const effortOpts = ['', ...supported];
  const seg = $('effortSegmented');
  seg.innerHTML = '';
  for (const val of effortOpts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `seg-btn ${state.selectedEffort === val ? 'active' : ''}`;
    btn.textContent = formatEffortLabel(val);
    btn.onclick = () => {
      nativeBridge.haptic('light');
      state.selectedEffort = val;
      state.prefs = savePrefs({ defaultEffort: val });
      renderModelSheet();
      updateTopTitleBar();
    };
    seg.appendChild(btn);
  }

  const mList = $('modelList');
  mList.innerHTML = '';
  const allModels = [{ id: '', displayName: '默认模型（跟随电脑端）' }, ...models];
  for (const m of allModels) {
    const id = m.id || m.model || '';
    const effortSummary = Array.isArray(m.supportedReasoningEfforts) && m.supportedReasoningEfforts.length > 0
      ? getNormalizedEfforts(m).map((e) => formatEffortLabel(e)).join(' / ')
      : '';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `option-row ${state.selectedModel === id ? 'active' : ''}`;
    row.innerHTML = `
      <div>
        <span>${escapeHtml(m.displayName || id)}</span>
        ${effortSummary ? `<span class="option-row-sub">支持档位：${escapeHtml(effortSummary)}</span>` : ''}
      </div>
      ${state.selectedModel === id ? icon('check', 17) : ''}
    `;
    row.onclick = () => {
      nativeBridge.haptic('light');
      state.selectedModel = id;
      state.prefs = savePrefs({ defaultModel: id });
      updateTopTitleBar();
      closeModelSheet();
    };
    mList.appendChild(row);
  }

  const projects = state.meta?.projects || [];
  const pSec = $('projectSection');
  if (projects.length > 0) {
    pSec.classList.remove('hidden');
    const pList = $('projectList');
    pList.innerHTML = '';
    for (const p of [{ cwd: '', name: '跟随电脑端默认工作区' }, ...projects]) {
      const cwd = p.cwd || '';
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `option-row ${state.selectedCwd === cwd ? 'active' : ''}`;
      row.innerHTML = `
        <div>
          <span>${escapeHtml(p.name || getWorkspaceLabel(cwd))}</span>
          ${cwd ? `<span class="option-row-sub mono">${escapeHtml(cwd)}</span>` : ''}
        </div>
        ${state.selectedCwd === cwd ? icon('check', 17) : ''}
      `;
      row.onclick = () => {
        state.selectedCwd = cwd;
        renderModelSheet();
      };
      pList.appendChild(row);
    }
  } else {
    pSec.classList.add('hidden');
  }
}

// --- Settings Modal ---
async function refreshGatewayStatus(showFeedback = false) {
  try {
    const st = await api('/api/status', {}, { timeoutMs: 8000 });
    state.statusRes = st;
    if (!$('settingsModal').classList.contains('hidden')) {
      renderSettings();
    }
    if (showFeedback) showToast('流量与网关状态已更新');
  } catch (err) {
    if (showFeedback) showToast(`刷新失败：${err.message}`);
  }
}

function openSettings() {
  $('settingsModal').classList.remove('hidden');
  renderSettings();
  refreshGatewayStatus(false);
}

function closeSettings() {
  $('settingsModal').classList.add('hidden');
}

function renderSettings() {
  renderSettingsView($('settingsBody'), {
    prefs: state.prefs,
    meta: state.meta,
    statusRes: state.statusRes,
    connState: state.connState,
    nativeBridge,
    onUpdatePrefs: (partial) => {
      state.prefs = savePrefs(partial);
      applyAppearance();
      renderSettings();
      showToast('设置已保存');
    },
    onRunDiagnostics: () => runConnectionDiagnostics(),
    onRefreshStatus: (feedback) => refreshGatewayStatus(feedback),
    onReconnect: () => {
      scheduleReconnect('manual_reconnect', { resetAttempt: true });
      showToast('正在重新连接...');
    },
    onClearCache: async () => {
      const ok = await openDialog({
        title: '清理本地缓存？',
        message: '将清除手机端缓存的历史消息，电脑端原始会话不受影响。',
        confirmText: '确认清理',
        danger: true,
      });
      if (ok) {
        clearThreadCache();
        showToast('本地会话缓存已清理');
      }
    },
    onDisconnect: async () => {
      const ok = await openDialog({
        title: '退出当前配对设备？',
        message: '将清除本机保存的配对令牌，电脑端正在运行的 Codex 任务不会被终止。',
        confirmText: '确认退出',
        danger: true,
      });
      if (ok) {
        detachAndCloseCurrentWs();
        localStorage.removeItem('cg_pair_token');
        state.token = '';
        closeSettings();
        $('mainApp').classList.add('hidden');
        $('authGate').classList.remove('hidden');
      }
    },
    onShowToast: showToast,
  });
}

// --- Sidebar Drawer ---
function openSidebar() {
  $('sidebar').classList.add('open');
  $('sidebarBackdrop').classList.remove('hidden');
}
function closeSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebarBackdrop').classList.add('hidden');
}

// --- System Back Gesture Hook (called by Android MainActivity & browser popstate) ---
window.__cgHandleBack = () => {
  if (!$('dialogBackdrop').classList.contains('hidden')) {
    $('dialogCancelBtn').click();
    return true;
  }
  if (!$('settingsModal').classList.contains('hidden')) {
    closeSettings();
    return true;
  }
  if (!$('modelSheet').classList.contains('hidden')) {
    closeModelSheet();
    return true;
  }
  if ($('sidebar').classList.contains('open')) {
    closeSidebar();
    return true;
  }
  return false;
};

// --- Composer Ergonomics ---
function autoResizeComposer() {
  const el = $('promptInput');
  el.style.height = 'auto';
  el.style.height = Math.min(150, Math.max(32, el.scrollHeight)) + 'px';
}

async function createNewThread() {
  if (state.creatingThreadPromise) return state.creatingThreadPromise;
  nativeBridge.haptic('light');

  // Instant UI feedback: switch to blank composer in 0ms without waiting for 3 serial roundtrips
  closeSidebar();
  const prevThreadId = state.activeThreadId;
  if (prevThreadId) {
    saveScrollPos(prevThreadId, $('messagesWrap').scrollTop);
    persistCurrentThreadCache();
  }
  state.itemsById.clear();
  state.itemOrder = [];
  state.nextHistoryCursor = null;
  state.activeRunning = false;
  $('loadMoreWrap').classList.add('hidden');
  const titleEl = $('emptyState').querySelector('h2');
  const descEl = $('emptyState').querySelector('p');
  if (titleEl) titleEl.textContent = '准备好开始协作了';
  if (descEl) descEl.textContent = '发送指令后，电脑端原生 Codex Desktop 将同步执行并实时回传结果。';
  resetMessagesDom();
  $('promptInput').value = '';
  autoResizeComposer();
  $('promptInput').focus();

  const run = (async () => {
    try {
      const res = await api('/api/threads', {
        method: 'POST',
        body: JSON.stringify({
          cwd: state.selectedCwd || null,
          model: state.selectedModel || null,
          effort: state.selectedEffort || null,
        }),
      });
      const tid = res.thread?.id || res.threadId;
      if (!tid) throw new Error('后端未返回新会话 ID');

      const newThreadObj = {
        id: tid,
        title: res.thread?.title || '新会话',
        cwd: res.thread?.cwd || state.selectedCwd || '',
        model: res.thread?.model || state.selectedModel || '',
        createdAt: res.thread?.createdAt || Date.now(),
        updatedAt: res.thread?.updatedAt || Date.now(),
        status: res.thread?.status || { type: 'idle' },
        ...(res.thread || {}),
      };
      state.threads = [newThreadObj, ...state.threads.filter((t) => t.id !== tid)];
      state.activeThreadId = tid;
      setLastThreadId(tid);
      renderWorkspaceChips();
      renderThreads();
      updateTopTitleBar();
      syncComposerControls();
      return tid;
    } catch (err) {
      showToast(`新建会话失败：${err.message}`);
      return null;
    } finally {
      state.creatingThreadPromise = null;
    }
  })();

  state.creatingThreadPromise = run;
  return run;
}

async function sendCurrentMessage() {
  if (state.sending) return;
  const input = $('promptInput');
  const text = input.value.trim();
  if (!text) return;
  if (state.creatingThreadPromise) {
    await state.creatingThreadPromise;
  }
  if (!state.activeThreadId) {
    await createNewThread();
    if (!state.activeThreadId) return;
  }
  if (!navigator.onLine) {
    showToast('当前无网络连接，消息已保留，请联网后手动重发');
    return;
  }

  state.sending = true;
  nativeBridge.haptic('light');
  syncComposerControls();

  const savedText = input.value;
  input.value = '';
  autoResizeComposer();
  saveDraft(state.activeThreadId, '');

  try {
    await api(`/api/threads/${encodeURIComponent(state.activeThreadId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        text,
        model: state.selectedModel || null,
        effort: state.selectedEffort || null,
      }),
    });
    state.userPinnedBottom = true;
    const wrap = $('messagesWrap');
    wrap.scrollTop = wrap.scrollHeight;
  } catch (err) {
    input.value = savedText;
    autoResizeComposer();
    saveDraft(state.activeThreadId, savedText);
    const diag = classifyFailure(err, null);
    addDiagLog('send', `${diag.category}: ${err?.message || ''}`, { status: err?.status || null });
    const detail = err?.status && err?.message ? err.message : diag.category;
    showToast(`发送失败（${detail}）：原消息已保留`);
  } finally {
    state.sending = false;
    syncComposerControls();
  }
}

// --- Boot Sequence ---
async function bootApp(token) {
  state.token = token;
  state.selectedModel = typeof state.prefs.defaultModel === 'string' ? state.prefs.defaultModel : '';
  const rawEff = extractEffortValue(state.prefs.defaultEffort);
  state.selectedEffort = rawEff && rawEff !== '[object Object]' ? rawEff : '';

  try {
    const statusRes = await api('/api/status');
    state.statusRes = statusRes;
    localStorage.setItem('cg_pair_token', token);
    $('authGate').classList.add('hidden');
    $('mainApp').classList.remove('hidden');

    if (!statusRes.hubConnected || !statusRes.hubInitialized) {
      const f = classifyFailure(null, statusRes);
      setConnStatus(f.kind, f.label, { category: f.category, detail: f.detail, showBanner: true });
    }

    const [metaRes] = await Promise.all([
      api('/api/meta').catch(() => null),
      loadThreads(),
    ]);
    state.meta = metaRes;
    updateTopTitleBar();

    const lastId = getLastThreadId();
    const initialTid = (lastId && state.threads.some((t) => t.id === lastId))
      ? lastId
      : (state.threads[0]?.id || null);

    if (initialTid) {
      await openThread(initialTid);
    } else {
      $('emptyState').classList.remove('hidden');
    }
    connectWs();
  } catch (err) {
    const f = classifyFailure(err, null);
    $('mainApp').classList.add('hidden');
    $('authGate').classList.remove('hidden');
    $('authErr').textContent = `${f.category}：${f.detail || err.message}`;
  }
}

// --- Event Delegations & Bindings ---
mountStaticIcons();
applyAppearance();

$('connectBtn').onclick = () => {
  const t = $('tokenInput').value.trim();
  if (!t) { $('authErr').textContent = '请输入配对令牌'; return; }
  bootApp(t);
};
$('authNativeUrlBtn').onclick = () => nativeBridge.openUrlConfig();
$('menuBtn').onclick = () => ($('sidebar').classList.contains('open') ? closeSidebar() : openSidebar());
$('sidebarBackdrop').onclick = closeSidebar;
$('quickNewBtn').onclick = createNewThread;
$('newThreadBtn').onclick = createNewThread;
$('refreshThreadsBtn').onclick = async () => {
  nativeBridge.haptic('light');
  await loadThreads();
  showToast('会话列表已刷新');
};
$('threadSearchInput').oninput = (e) => {
  state.threadSearch = e.target.value;
  renderThreads();
};
$('modelSheetTrigger').onclick = openModelSheet;
$('closeModelSheetBtn').onclick = closeModelSheet;
$('modelSheetBackdrop').onclick = closeModelSheet;
$('settingsBtn').onclick = openSettings;
$('sidebarSettingsBtn').onclick = () => { closeSidebar(); openSettings(); };
$('connPill').onclick = openSettings;
$('closeSettingsBtn').onclick = closeSettings;
$('connBannerRetry').onclick = () => scheduleReconnect('manual_banner_retry', { resetAttempt: true });

$('loadMoreBtn').onclick = () => state.activeThreadId && openThread(state.activeThreadId, { appendOlder: true });

$('jumpBottomBtn').onclick = () => {
  const wrap = $('messagesWrap');
  wrap.scrollTop = wrap.scrollHeight;
  state.userPinnedBottom = true;
  $('jumpBottomBtn').classList.add('hidden');
};

$('messagesWrap').addEventListener('scroll', () => {
  const wrap = $('messagesWrap');
  const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 90;
  state.userPinnedBottom = nearBottom;
  $('jumpBottomBtn').classList.toggle('hidden', nearBottom);
}, { passive: true });

// Delegated interactions inside messages (copy code, expand/collapse code, toggle agent card, copy message)
$('messages').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;

  if (action === 'copy-code') {
    const code = decodeURIComponent(btn.dataset.code || '');
    try {
      await navigator.clipboard.writeText(code);
      nativeBridge.haptic('light');
      const span = btn.querySelector('span');
      if (span) { span.textContent = '已复制'; setTimeout(() => { span.textContent = '复制'; }, 1400); }
    } catch { showToast('复制失败'); }
    return;
  }

  if (action === 'toggle-code') {
    const block = btn.closest('.md-code-block');
    if (!block) return;
    const collapsed = block.classList.toggle('is-collapsed');
    btn.textContent = collapsed ? '展开全部' : '收起代码';
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    return;
  }

  if (action === 'toggle-card') {
    const card = btn.closest('.agent-card');
    const body = card?.querySelector('.agent-card-body');
    if (!body) return;
    const nextOpen = body.classList.toggle('hidden') === false;
    btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    return;
  }

  if (action === 'copy-msg') {
    const row = btn.closest('.msg-row');
    const raw = row?.dataset.rawText || row?.textContent || '';
    try {
      await navigator.clipboard.writeText(raw);
      nativeBridge.haptic('light');
      showToast('已复制整条回复');
    } catch { showToast('复制失败'); }
  }
});

// Composer input listeners
$('promptInput').addEventListener('input', () => {
  autoResizeComposer();
  if (state.activeThreadId) saveDraft(state.activeThreadId, $('promptInput').value);
  syncComposerControls();
});
$('promptInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    // Desktop convenience; mobile soft keyboard uses send button or Enter
    if (window.innerWidth > 820) {
      e.preventDefault();
      sendCurrentMessage();
    }
  }
});
$('sendBtn').onclick = sendCurrentMessage;
$('interruptBtn').onclick = async () => {
  if (!state.activeThreadId) return;
  nativeBridge.haptic('medium');
  try {
    await api(`/api/threads/${encodeURIComponent(state.activeThreadId)}/interrupt`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    showToast('已发送中断指令');
  } catch (err) {
    showToast(`中断失败：${err.message}`);
  }
};

// Keep composer visible when mobile soft keyboard opens
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => {
    const app = $('mainApp');
    if (!app.classList.contains('hidden')) {
      app.style.height = `${window.visualViewport.height}px`;
      if (state.userPinnedBottom) {
        const wrap = $('messagesWrap');
        wrap.scrollTop = wrap.scrollHeight;
      }
    }
  });
}

// Network & foreground recovery triggers
window.addEventListener('online', () => {
  addDiagLog('net', 'online');
  if (state.token) scheduleReconnect('network_online', { resetAttempt: true });
});
window.addEventListener('offline', () => {
  addDiagLog('net', 'offline');
  const f = classifyFailure(null, null);
  setConnStatus(f.kind, f.label, { category: f.category, detail: f.detail, showBanner: true });
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.token) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      scheduleReconnect('visibility_resume', { resetAttempt: true });
    } else if (state.activeThreadId) {
      // Gentle heartbeat check on foreground return
      try { state.ws.send(JSON.stringify({ type: 'ping' })); } catch {}
    }
  }
});

// Boot
state.deviceId = getOrCreateDeviceId();
const initialToken = getInitialToken();
if (initialToken) {
  bootApp(initialToken);
} else {
  $('authGate').classList.remove('hidden');
}
