// Phase 3: Agent Work Process Cards (Command/Git, FileChange/Diff, Tool/Reasoning) & Safe Approval Cards
import { icon } from './icons.js';
import { escapeHtml, renderDiffLines, countDiffStats } from './markdown.js';

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function shortPath(p) {
  if (!p) return '';
  const parts = String(p).replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return '…/' + parts.slice(-2).join('/');
}

function statusMeta(status, exitCode) {
  if (status === 'inProgress' || status === 'running' || status === 'started') {
    return { cls: 'running', label: '执行中' };
  }
  if (status === 'failed' || status === 'error' || (typeof exitCode === 'number' && exitCode !== 0)) {
    return { cls: 'error', label: typeof exitCode === 'number' ? `退出 ${exitCode}` : '异常' };
  }
  if (status === 'declined' || status === 'cancelled' || status === 'interrupted') {
    return { cls: 'warn', label: '已中断' };
  }
  return { cls: 'ok', label: '已完成' };
}

export function isHighRiskCommand(cmd) {
  const s = String(cmd || '');
  return /\b(rm\s+-rf|remove-item|del\s+\/|format\b|git\s+push\s+.*--force|git\s+reset\s+--hard|drop\s+table|shutdown|reg\s+delete)\b/i.test(s);
}

export function renderCommandCardHtml(it) {
  const cmd = String(it.command || '').trim();
  const isGit = /^\s*git\b/i.test(cmd);
  const st = statusMeta(it.status, it.exitCode);
  const dur = formatDuration(it.durationMs);
  const output = String(it.aggregatedOutput || '');
  const outLines = output ? output.split('\n').length : 0;
  const hasOutput = output.trim().length > 0;
  // Complex or completed output defaults collapsed; actively running short output stays visible
  const defaultOpen = st.cls === 'running' && outLines > 0 && outLines <= 8;
  const titleText = cmd || (isGit ? 'Git 操作' : '终端命令');

  return `
    <div class="agent-card ${st.cls}" data-item-type="command">
      <button type="button" class="agent-card-head" data-action="toggle-card" aria-expanded="${defaultOpen ? 'true' : 'false'}">
        <span class="agent-card-icon">${icon(isGit ? 'gitBranch' : 'terminal', 16)}</span>
        <span class="agent-card-main">
          <span class="agent-card-title mono">${escapeHtml(titleText)}</span>
          <span class="agent-card-sub">
            ${isGit ? 'Git 操作' : '命令执行'}${it.cwd ? ` · ${escapeHtml(shortPath(it.cwd))}` : ''}${dur ? ` · ${dur}` : ''}${hasOutput ? ` · ${outLines} 行输出` : ''}
          </span>
        </span>
        <span class="agent-pill ${st.cls}">${escapeHtml(st.label)}</span>
        <span class="agent-chev">${icon('chevronRight', 15)}</span>
      </button>
      <div class="agent-card-body ${defaultOpen ? '' : 'hidden'}">
        <div class="agent-cmd-bar">
          <code class="mono">$ ${escapeHtml(cmd)}</code>
          ${cmd ? `<button type="button" class="code-action-btn" data-action="copy-code" data-code="${encodeURIComponent(cmd)}">${icon('copy', 13)}<span>复制</span></button>` : ''}
        </div>
        ${hasOutput ? `<div class="agent-output-scroll"><pre class="mono">${escapeHtml(output)}</pre></div>` : '<div class="agent-empty-out">无标准输出</div>'}
      </div>
    </div>`;
}

export function renderFileChangeCardHtml(it) {
  const changes = Array.isArray(it.changes) && it.changes.length > 0
    ? it.changes
    : (it.path ? [{ path: it.path, kind: it.kind || 'modified', diff: it.diff || '' }] : []);
  const st = statusMeta(it.status, null);

  let totalAdd = 0;
  let totalDel = 0;
  const filesHtml = changes.map((ch) => {
    const stats = countDiffStats(ch.diff || '');
    totalAdd += stats.added;
    totalDel += stats.removed;
    const kindLabel = ch.kind === 'added' || ch.kind === 'create' ? '新增'
      : ch.kind === 'deleted' || ch.kind === 'delete' ? '删除' : '修改';
    return `
      <div class="diff-file">
        <div class="diff-file-head">
          <span class="diff-file-path mono">${escapeHtml(shortPath(ch.path || '未命名文件'))}</span>
          <span class="diff-file-badges">
            <span class="diff-kind">${kindLabel}</span>
            ${stats.added ? `<span class="diff-stat-add">+${stats.added}</span>` : ''}
            ${stats.removed ? `<span class="diff-stat-del">-${stats.removed}</span>` : ''}
          </span>
        </div>
        ${ch.diff ? `<div class="agent-output-scroll"><pre class="mono diff-pre">${renderDiffLines(ch.diff)}</pre></div>` : ''}
      </div>`;
  }).join('');

  const headline = changes.length === 1
    ? shortPath(changes[0].path)
    : `修改了 ${changes.length} 个文件`;

  return `
    <div class="agent-card ${st.cls}" data-item-type="fileChange">
      <button type="button" class="agent-card-head" data-action="toggle-card" aria-expanded="false">
        <span class="agent-card-icon">${icon('fileCode', 16)}</span>
        <span class="agent-card-main">
          <span class="agent-card-title mono">${escapeHtml(headline)}</span>
          <span class="agent-card-sub">
            文件变更${totalAdd || totalDel ? ` · <span class="diff-stat-add">+${totalAdd}</span> <span class="diff-stat-del">-${totalDel}</span>` : ''}
          </span>
        </span>
        <span class="agent-pill ${st.cls}">${escapeHtml(st.label)}</span>
        <span class="agent-chev">${icon('chevronRight', 15)}</span>
      </button>
      <div class="agent-card-body hidden">
        ${filesHtml || '<div class="agent-empty-out">协议未附带 Diff 明细</div>'}
      </div>
    </div>`;
}

export function renderGenericToolCardHtml(it) {
  const type = String(it.type || 'tool');
  const st = statusMeta(it.status, null);
  const isReasoning = type === 'reasoning';
  const label = isReasoning
    ? '推理摘要'
    : (it.tool || it.name || (type === 'webSearch' ? '网页检索' : type));
  const detailText = typeof it.summary === 'string' ? it.summary
    : Array.isArray(it.summary) ? it.summary.map((s) => s?.text || s).join('\n')
    : typeof it.text === 'string' ? it.text
    : typeof it.query === 'string' ? it.query
    : (it.arguments ? JSON.stringify(it.arguments, null, 2) : '');
  const resultText = typeof it.result === 'string' ? it.result
    : (it.result ? JSON.stringify(it.result, null, 2) : '');
  const dur = formatDuration(it.durationMs);

  return `
    <div class="agent-card ${st.cls}" data-item-type="${escapeHtml(type)}">
      <button type="button" class="agent-card-head" data-action="toggle-card" aria-expanded="false">
        <span class="agent-card-icon">${icon(isReasoning ? 'cpu' : 'wrench', 16)}</span>
        <span class="agent-card-main">
          <span class="agent-card-title">${escapeHtml(label)}</span>
          <span class="agent-card-sub">${isReasoning ? '模型思考记录' : (it.server ? `MCP · ${escapeHtml(it.server)}` : '工具调用')}${dur ? ` · ${dur}` : ''}</span>
        </span>
        <span class="agent-pill ${st.cls}">${escapeHtml(st.label)}</span>
        <span class="agent-chev">${icon('chevronRight', 15)}</span>
      </button>
      <div class="agent-card-body hidden">
        ${detailText ? `<div class="agent-output-scroll"><pre class="mono">${escapeHtml(detailText)}</pre></div>` : ''}
        ${resultText ? `<div class="agent-output-scroll"><pre class="mono">${escapeHtml(resultText)}</pre></div>` : ''}
        ${!detailText && !resultText ? '<div class="agent-empty-out">无更多协议详情</div>' : ''}
      </div>
    </div>`;
}

export function renderApprovalCardEl(app, onDecision) {
  const card = document.createElement('div');
  const params = app.params || {};
  const isFile = app.method === 'item/fileChange/requestApproval';
  const isPerm = app.method === 'item/permissions/requestApproval';
  const cmdText = params.command || params.reason || (isFile ? '请求修改工作区文件' : isPerm ? '请求提升执行权限' : app.method);
  const highRisk = isHighRiskCommand(cmdText) || isPerm;
  const decisions = Array.isArray(params.availableDecisions) ? params.availableDecisions : ['accept', 'decline', 'cancel'];
  const rejectChoice = decisions.includes('cancel') ? 'cancel' : 'decline';

  card.className = `approval-card ${highRisk ? 'high-risk' : ''}`;
  card.innerHTML = `
    <div class="approval-head">
      <span class="approval-icon">${icon('shieldAlert', 18)}</span>
      <div class="approval-titles">
        <div class="approval-title">${isFile ? '文件修改审批' : isPerm ? '权限提升审批' : '命令执行审批'} · #${escapeHtml(app.requestId)}</div>
        <div class="approval-sub">${highRisk ? '高风险操作 · 需二次点击确认批准' : '请核对实际内容后亲自决定（绝不自动批准）'}</div>
      </div>
    </div>
    <div class="approval-detail mono"></div>
    ${params.cwd ? `<div class="approval-meta">目录：${escapeHtml(shortPath(params.cwd))}</div>` : ''}
    ${params.reason && params.command ? `<div class="approval-meta">原因：${escapeHtml(params.reason)}</div>` : ''}
    <div class="approval-actions">
      <button type="button" class="btn btn-reject" data-dec="${rejectChoice}">拒绝</button>
      <button type="button" class="btn btn-approve" data-dec="accept">${highRisk ? '批准（需二次确认）' : '批准执行'}</button>
    </div>
  `;
  card.querySelector('.approval-detail').textContent = cmdText;

  let armedHighRisk = false;
  const rejectBtn = card.querySelector('.btn-reject');
  const approveBtn = card.querySelector('.btn-approve');

  rejectBtn.onclick = async () => {
    rejectBtn.disabled = true;
    approveBtn.disabled = true;
    await onDecision(app.requestId, rejectChoice, card);
  };

  approveBtn.onclick = async () => {
    if (highRisk && !armedHighRisk) {
      armedHighRisk = true;
      approveBtn.textContent = '再次点击确认批准';
      approveBtn.classList.add('is-armed');
      return;
    }
    rejectBtn.disabled = true;
    approveBtn.disabled = true;
    await onDecision(app.requestId, 'accept', card);
  };

  return card;
}
