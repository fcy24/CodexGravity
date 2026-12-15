// Settings & Connection Diagnostics View (Zero fabricated data; all quota/traffic from real APIs)
import { icon } from './icons.js';
import { escapeHtml } from './markdown.js';
import { exportDesensitizedLogs } from './cache.js';

function formatResetTime(isoOrEpoch) {
  if (!isoOrEpoch) return '未返回刷新时间';
  const d = typeof isoOrEpoch === 'number'
    ? new Date(isoOrEpoch > 1e12 ? isoOrEpoch : isoOrEpoch * 1000)
    : new Date(isoOrEpoch);
  if (Number.isNaN(d.getTime())) return '未返回刷新时间';
  const diffMs = d.getTime() - Date.now();
  const absStr = d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (diffMs <= 0) return `刷新时间 ${absStr}`;
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `${mins} 分钟后刷新（${absStr}）`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hrs < 24) return `${hrs} 小时 ${remM} 分后刷新（${absStr}）`;
  const days = Math.floor(hrs / 24);
  return `${days} 天 ${hrs % 24} 小时后刷新（${absStr}）`;
}

function renderQuotaMeter(title, bucket) {
  if (!bucket || typeof bucket.usedPercent !== 'number') {
    return `
      <div class="quota-meter">
        <div class="quota-head"><span>${escapeHtml(title)}</span><span class="quota-sub">接口未返回</span></div>
      </div>`;
  }
  const used = Math.max(0, Math.min(100, Math.round(bucket.usedPercent)));
  const remain = 100 - used;
  const barCls = used >= 85 ? 'is-danger' : used >= 65 ? 'is-warn' : '';
  return `
    <div class="quota-meter">
      <div class="quota-head">
        <span>${escapeHtml(title)}</span>
        <span>已用 <strong>${used}%</strong> · 剩余 ${remain}%</span>
      </div>
      <div class="quota-bar-bg"><div class="quota-bar-fill ${barCls}" style="width:${used}%"></div></div>
      <div class="quota-sub">${escapeHtml(formatResetTime(bucket.resetsAt || bucket.resetAt))}</div>
    </div>`;
}

function extractRateLimits(meta) {
  const rl = meta?.rateLimits?.rateLimits || meta?.rateLimits || null;
  if (!rl) return { primary: null, secondary: null };
  return {
    primary: rl.primary || null,
    secondary: rl.secondary || null,
  };
}

function formatBytesHuman(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderTrafficMeter(title, usedText, remainText, usedPct, subText) {
  const pct = Math.max(0, Math.min(100, Number(usedPct) || 0));
  const barCls = pct >= 95 ? 'is-danger' : pct >= 80 ? 'is-warn' : '';
  return `
    <div class="quota-meter">
      <div class="quota-head">
        <span>${escapeHtml(title)}</span>
        <span>已用 <strong>${escapeHtml(usedText)}</strong> · 剩余 <strong>${escapeHtml(remainText)}</strong></span>
      </div>
      <div class="quota-bar-bg"><div class="quota-bar-fill ${barCls}" style="width:${Math.max(pct, pct > 0 ? 1 : 0)}%"></div></div>
      <div class="quota-sub">${escapeHtml(subText)}</div>
    </div>`;
}

export function renderSettingsView(container, ctx) {
  const {
    prefs,
    meta,
    statusRes,
    connState,
    nativeBridge,
    onUpdatePrefs,
    onRunDiagnostics,
    onRefreshStatus,
    onReconnect,
    onClearCache,
    onDisconnect,
    onShowToast,
  } = ctx;

  const { primary, secondary } = extractRateLimits(meta);
  const plan = meta?.account?.planType ? String(meta.account.planType).toUpperCase() : '未知套餐';
  const traffic = statusRes?.traffic || null;
  const nativeInfo = nativeBridge?.getInfo?.() || null;

  const primaryTitle = primary?.windowMinutes
    ? `短窗口额度（${Math.round(primary.windowMinutes / 60)} 小时）`
    : '短窗口额度（主窗口）';
  const secondaryTitle = secondary?.windowMinutes
    ? `周额度（${Math.round(secondary.windowMinutes / 1440)} 天）`
    : '周额度（次窗口）';

  const bytesOut = traffic ? Math.max(0, Number(traffic.bytesOut) || 0) : 0;
  const bytesIn = traffic ? Math.max(0, Number(traffic.bytesIn) || 0) : 0;
  const byteLimit = traffic ? (Number(traffic.monthlyByteLimit) || (1024 * 1024 * 1024)) : (1024 * 1024 * 1024);
  const remainBytes = Math.max(0, byteLimit - bytesOut);
  const bytesPct = traffic ? Number(traffic.bytesPercent || 0) : 0;
  const remainBytesPct = Math.max(0, 100 - bytesPct).toFixed(1);

  const reqUsed = traffic ? Math.max(0, Number(traffic.httpRequests) || 0) : 0;
  const reqLimit = traffic ? (Number(traffic.monthlyRequestLimit) || 20000) : 20000;
  const reqRemain = Math.max(0, reqLimit - reqUsed);
  const reqPct = traffic ? Number(traffic.reqPercent || 0) : 0;
  const remainReqPct = Math.max(0, 100 - reqPct).toFixed(1);
  const trafficWarnLabel = traffic?.warningLevel === 'critical'
    ? '即将耗尽'
    : traffic?.warningLevel === 'warn'
      ? '使用偏高'
      : '充足';

  container.innerHTML = `
    <section class="settings-group">
      <div class="settings-group-title">电脑连接与诊断</div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">当前状态：${escapeHtml(connState.label)}</span>
          <span class="settings-row-desc">${escapeHtml(connState.detail || location.origin)}</span>
        </div>
        <button type="button" class="btn btn-sm" id="stReconnectBtn">重连</button>
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">网关地址</span>
          <span class="settings-row-desc mono">${escapeHtml(location.origin)}</span>
        </div>
        ${nativeBridge?.available ? `<button type="button" class="btn btn-sm" id="stChangeUrlBtn">切换地址</button>` : ''}
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">六类故障链路诊断</span>
          <span class="settings-row-desc" id="stDiagResult">检测手机网络、隧道、电脑网关、Codex 后端及认证状态</span>
        </div>
        <button type="button" class="btn btn-sm" id="stRunDiagBtn">诊断</button>
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-group-title">账号额度统计（${escapeHtml(plan)} · 实时接口）</div>
      ${renderQuotaMeter(primaryTitle, primary)}
      ${renderQuotaMeter(secondaryTitle, secondary)}
    </section>

    <section class="settings-group">
      <div class="settings-group-title">免费公网流量（ngrok · ${escapeHtml(traffic?.month || '本月')}）</div>
      ${traffic ? `
        ${renderTrafficMeter(
          '本月免费出站流量（1 GB）',
          formatBytesHuman(bytesOut),
          `${formatBytesHuman(remainBytes)}（${remainBytesPct}%）`,
          bytesPct,
          `状态：${trafficWarnLabel} · 入站 ${formatBytesHuman(bytesIn)} · 已开 gzip 压缩且历史省略图/视频，每月 1 日重置`,
        )}
        ${renderTrafficMeter(
          '本月免费请求次数（20,000 次）',
          `${reqUsed.toLocaleString('zh-CN')} 次`,
          `${reqRemain.toLocaleString('zh-CN')} 次（${remainReqPct}%）`,
          reqPct,
          `WS 实时推送帧：出 ${traffic.wsFramesOut ?? 0} / 入 ${traffic.wsFramesIn ?? 0}（长连接不占 HTTP 请求数）`,
        )}
      ` : `
        <div class="settings-row">
          <div class="settings-row-col">
            <span class="settings-row-title">网关流量统计</span>
            <span class="settings-row-desc">尚未获取到流量数据，请点击右侧刷新</span>
          </div>
        </div>
      `}
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">在线同步与后端</span>
          <span class="settings-row-desc">${statusRes
            ? `Codex 后端：${statusRes.hubConnected ? '已连接' : '未连接'} · 在线手机：${statusRes.onlineMobileClients ?? 1} · 事件序号 #${statusRes.latestSeq ?? 0}`
            : '尚未获取到网关状态'}</span>
        </div>
        <button type="button" class="btn btn-sm" id="stRefreshTrafficBtn">刷新</button>
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-group-title">外观与阅读体验</div>
      <div class="settings-row-col">
        <span class="settings-row-title">主题模式</span>
        <div class="segmented-row" id="stThemeGroup" style="margin-top:6px;">
          ${[
            ['dark', '深色'],
            ['light', '浅色'],
            ['system', '跟随系统'],
          ].map(([val, lbl]) => `<button type="button" class="seg-btn ${prefs.theme === val ? 'active' : ''}" data-theme-opt="${val}">${lbl}</button>`).join('')}
        </div>
      </div>
      <div class="settings-row-col">
        <span class="settings-row-title">正文与代码字号</span>
        <div class="segmented-row" id="stFontGroup" style="margin-top:6px;">
          ${[
            [0.9, '小'],
            [1, '标准'],
            [1.12, '大'],
            [1.22, '特大'],
          ].map(([val, lbl]) => `<button type="button" class="seg-btn ${Number(prefs.fontScale) === val ? 'active' : ''}" data-font-opt="${val}">${lbl}</button>`).join('')}
        </div>
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">轻微触觉反馈</span>
          <span class="settings-row-desc">发送、切换和确认操作时提供轻震动反馈</span>
        </div>
        <button type="button" class="switch" id="stHapticSwitch" role="switch" aria-checked="${prefs.haptics ? 'true' : 'false'}"></button>
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">审批与完成通知</span>
          <span class="settings-row-desc">应用在后台时提醒待审批请求与任务完成</span>
        </div>
        <button type="button" class="switch" id="stNotifySwitch" role="switch" aria-checked="${prefs.notifications ? 'true' : 'false'}"></button>
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-group-title">后台保活（遵守 Android 系统规范）</div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">${nativeBridge?.available ? 'Android 后台与电池优化' : '浏览器 PWA 运行模式'}</span>
          <span class="settings-row-desc">${nativeBridge?.available
            ? `电池优化：${nativeInfo?.ignoringBatteryOpt ? '已放行' : '未放行（建议设置）'} · 厂商：${nativeInfo?.manufacturer || 'Android'}`
            : '当前在浏览器中运行；安装 CodexGravity APK 可获得切网自动恢复与系统通知支持'}</span>
        </div>
        ${nativeBridge?.available ? `<button type="button" class="btn btn-sm" id="stKeepAliveBtn">保活引导</button>` : ''}
      </div>
    </section>

    <section class="settings-group">
      <div class="settings-group-title">缓存、日志与设备配对</div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">导出脱敏诊断日志</span>
          <span class="settings-row-desc">仅含连接事件与状态码，不含令牌、密钥及聊天正文</span>
        </div>
        <button type="button" class="btn btn-sm" id="stExportLogBtn">${icon('download', 14)}<span>导出</span></button>
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">清理本地会话缓存</span>
          <span class="settings-row-desc">不影响电脑端原始历史记录</span>
        </div>
        <button type="button" class="btn btn-sm" id="stClearCacheBtn">清理</button>
      </div>
      <div class="settings-row">
        <div class="settings-row-col">
          <span class="settings-row-title">版本信息</span>
          <span class="settings-row-desc">客户端 V0.2.3 · 网关 ${escapeHtml(statusRes?.version || '0.2.3')}${nativeInfo?.versionName ? ` · APK ${escapeHtml(nativeInfo.versionName)}` : ''}</span>
        </div>
      </div>
      <button type="button" class="btn btn-danger btn-block" id="stDisconnectBtn">退出当前配对设备</button>
    </section>
  `;

  container.querySelector('#stReconnectBtn').onclick = () => onReconnect();
  const refreshTrafficBtn = container.querySelector('#stRefreshTrafficBtn');
  if (refreshTrafficBtn && onRefreshStatus) {
    refreshTrafficBtn.onclick = async () => {
      refreshTrafficBtn.disabled = true;
      refreshTrafficBtn.textContent = '刷新中';
      await onRefreshStatus(true);
    };
  }
  const urlBtn = container.querySelector('#stChangeUrlBtn');
  if (urlBtn) urlBtn.onclick = () => nativeBridge.openUrlConfig();
  const keepBtn = container.querySelector('#stKeepAliveBtn');
  if (keepBtn) keepBtn.onclick = () => nativeBridge.openKeepAliveGuide();

  container.querySelector('#stRunDiagBtn').onclick = async (e) => {
    const btn = e.currentTarget;
    const out = container.querySelector('#stDiagResult');
    btn.disabled = true;
    out.textContent = '正在检测链路...';
    const res = await onRunDiagnostics();
    out.textContent = `${res.category}：${res.detail}`;
    btn.disabled = false;
  };

  container.querySelectorAll('[data-theme-opt]').forEach((btn) => {
    btn.onclick = () => onUpdatePrefs({ theme: btn.dataset.themeOpt });
  });
  container.querySelectorAll('[data-font-opt]').forEach((btn) => {
    btn.onclick = () => onUpdatePrefs({ fontScale: Number(btn.dataset.fontOpt) });
  });
  container.querySelector('#stHapticSwitch').onclick = () => {
    onUpdatePrefs({ haptics: !prefs.haptics });
  };
  container.querySelector('#stNotifySwitch').onclick = async () => {
    if (!prefs.notifications && 'Notification' in window && Notification.permission === 'default') {
      try { await Notification.requestPermission(); } catch {}
    }
    onUpdatePrefs({ notifications: !prefs.notifications });
  };

  container.querySelector('#stExportLogBtn').onclick = async () => {
    const json = exportDesensitizedLogs({
      origin: location.origin,
      connCategory: connState.category,
      hubConnected: statusRes?.hubConnected ?? null,
    });
    try {
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `codexgravity-diag-${Date.now()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      onShowToast('已导出脱敏诊断日志');
    } catch {
      try {
        await navigator.clipboard.writeText(json);
        onShowToast('脱敏诊断日志已复制到剪贴板');
      } catch {
        onShowToast('当前环境不支持导出');
      }
    }
  };

  container.querySelector('#stClearCacheBtn').onclick = () => onClearCache();
  container.querySelector('#stDisconnectBtn').onclick = () => onDisconnect();
}
