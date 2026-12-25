import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

// 6 人专属固定身份色板（零绿方案 B 定制版：蔚蓝 / 紫罗兰 / 活力橙 / 冰青 / 玫瑰粉 / 明柠檬黄，与系统翠绿电量条 100% 零同色系且橙黄明度大幅拉开）
const MEMBER_COLORS = [
  '#3B82F6', // 席位 1 (管理员): 蔚蓝 (217°)
  '#A855F7', // 席位 2: 紫罗兰 (271°)
  '#F97316', // 席位 3: 活力橙 (25°)
  '#22D3EE', // 席位 4: 冰青色 (188°)
  '#EC4899', // 席位 5: 玫瑰粉 (330°)
  '#FDE047'  // 席位 6: 明柠檬黄 (50°)
];
const MEMBER_COLOR_NAMES = ['蔚蓝', '紫罗兰', '活力橙', '冰青', '玫瑰粉', '明柠檬黄'];

let state = null;
let uiState = {
  fiveHourOffset: 0,
  weeklyOffset: 0,
  poolView: 'gemini',       // 'gemini' | '3p'
  displayMetric: 'usd',     // 'usd' | 'tokens'
  activeDrawer: '',         // '' | 'roster' | 'trends' | 'audit' | 'guard' | 'deploy'
  trendMemberFilter: 'all',
  expandedMembers: {},
  showPayloadAudit: false,
  showScriptCode: false,
  showAdminUnlock: false,
  showAdminKeyPlain: false,
  showRestoreAdmin: false,
  showExportRecoveryModal: false,
  showAdminLeaveModal: false,
  showBindModal: false,
  bindModalDismissed: false,
  confirmModal: null,
  busy: false,
  updatingUpstream: false,
  bgSyncing: false,
  toast: null
};

const app = new App({ name: 'AgyFamilyHub', version: '5.2.3' }, {});

function cmpVer(vA, vB) {
  const a = String(vA || '0.0.0').split('.').map((x) => parseInt(x, 10) || 0);
  const b = String(vB || '0.0.0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = a[i] || 0;
    const db = b[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function showToast(msg, type = 'info') {
  uiState.toast = { msg, type };
  render();
  setTimeout(() => {
    if (uiState.toast && uiState.toast.msg === msg) {
      uiState.toast = null;
      render();
    }
  }, 4500);
}

function askAppConfirm({ title = '操作确认', message = '', confirmText = '确认', cancelText = '取消', danger = false }) {
  if (uiState.confirmModal && typeof uiState.confirmModal.resolve === 'function') {
    const prevResolve = uiState.confirmModal.resolve;
    uiState.confirmModal = null;
    prevResolve(false);
  }
  return new Promise((resolve) => {
    uiState.confirmModal = {
      title,
      message,
      confirmText,
      cancelText,
      danger,
      resolve
    };
    render();
    setTimeout(() => {
      document.querySelector('[data-action="confirm-app-modal"]')?.focus();
    }, 20);
  });
}

function closeAppConfirm(accepted) {
  if (!uiState.confirmModal) return;
  const modal = uiState.confirmModal;
  uiState.confirmModal = null;
  render();
  if (typeof modal.resolve === 'function') {
    modal.resolve(Boolean(accepted));
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
  if (v >= 1_000) return (v / 1_000).toFixed(1) + 'K';
  return String(v);
}

function fmtUsdVal(v) {
  const n = Number(v || 0);
  if (n === 0) return '$0';
  if (n < 0.01) return '$' + n.toFixed(3);
  if (n >= 100) return '$' + n.toFixed(1);
  return '$' + n.toFixed(2);
}

function fmtLocalTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveNickname(memberIdOrName) {
  const raw = String(memberIdOrName || '');
  const key = raw.toLowerCase();
  if (state && state.rosterMap && state.rosterMap[key] && state.rosterMap[key].displayName) {
    return state.rosterMap[key].displayName;
  }
  const parenIdx = raw.indexOf(' (');
  if (parenIdx > 0) return raw.slice(0, parenIdx);
  const atIdx = raw.indexOf('@');
  if (atIdx > 0) return raw.slice(0, atIdx);
  return raw || '成员';
}

function copyTextSafe(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast('✅ 已复制到剪贴板', 'success'),
      () => fallbackCopy(text)
    );
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    const ok = document.execCommand('copy');
    showToast(ok ? '✅ 已复制到剪贴板' : '请手动复制文本', ok ? 'success' : 'info');
  } catch (_) {
    showToast('请手动复制文本', 'info');
  }
  document.body.removeChild(ta);
}

function getOrderedMemberLegend() {
  const roster = (state && state.roster) || [];
  const orderedKeys = [];
  const seen = new Set();

  // 1) 优先按花名册固定入组席位顺序（管理员永远固定第 1 色，其余按入组时间 createdAt + 邮箱升序固定）
  const sortedRoster = roster
    .filter((r) => r && r.active !== false)
    .slice()
    .sort((a, b) => {
      const aAdm = a.role === 'admin';
      const bAdm = b.role === 'admin';
      if (aAdm !== bAdm) return aAdm ? -1 : 1;
      const aMs = (a.createdAt && Date.parse(a.createdAt)) || Number.MAX_SAFE_INTEGER;
      const bMs = (b.createdAt && Date.parse(b.createdAt)) || Number.MAX_SAFE_INTEGER;
      if (aMs !== bMs) return aMs - bMs;
      return String(a.email || '').localeCompare(String(b.email || ''));
    });

  for (const r of sortedRoster) {
    const k = String(r.email || '').toLowerCase();
    if (k && !seen.has(k)) {
      seen.add(k);
      orderedKeys.push(k);
    }
  }

  // 2) 未入花名册的已观测成员按固定 ID 字母序追加，绝不按波动用量排序
  const extraSet = new Set();
  for (const m of (state && state.analytics && state.analytics.memberPalette) || []) {
    const k = String(m.memberId || '').toLowerCase();
    if (k && !seen.has(k)) extraSet.add(k);
  }
  const bks = (state && state.buckets) || {};
  for (const bk of [bks.gemini5h, bks.geminiWeekly, bks.p35h, bks.p3Weekly]) {
    for (const m of (bk && bk.members) || []) {
      const k = String(m.memberId || m.memberEmail || '').toLowerCase();
      if (k && !seen.has(k)) extraSet.add(k);
    }
  }
  for (const k of Array.from(extraSet).sort()) {
    seen.add(k);
    orderedKeys.push(k);
  }

  // 3) 兼容已停用但仍在查看的花名册历史记录
  for (const r of roster) {
    const k = String((r && r.email) || '').toLowerCase();
    if (k && !seen.has(k)) {
      seen.add(k);
      orderedKeys.push(k);
    }
  }

  return orderedKeys.map((k, idx) => ({
    key: k,
    nickname: resolveNickname(k),
    color: MEMBER_COLORS[idx % MEMBER_COLORS.length],
    colorName: MEMBER_COLOR_NAMES[idx % MEMBER_COLOR_NAMES.length],
    active: !roster.some((r) => String(r.email || '').toLowerCase() === k && r.active === false)
  }));
}

function getMemberColorMap() {
  const map = {};
  for (const item of getOrderedMemberLegend()) {
    map[item.key] = item.color;
  }
  return map;
}

function renderMemberLegendStrip() {
  const items = getOrderedMemberLegend().filter((x) => x.active);
  if (items.length === 0) return '';
  return `<div class="member-legend-strip">${items
    .map(
      (item) =>
        `<span class="legend-item" title="${escapeHtml(item.key)}"><span class="legend-dot" style="background:${item.color};box-shadow:0 0 0 2px ${item.color}2e"></span><b class="legend-nick">${escapeHtml(
          item.nickname
        )}</b></span>`
    )
    .join('')}</div>`;
}

async function callTool(name, args = {}, opts = {}) {
  const silent = Boolean(opts.silent);
  if (!silent) {
    uiState.busy = true;
    render();
  }
  try {
    const res = await app.callServerTool({ name, arguments: args });
    const sc = res && res.structuredContent;
    if (sc && sc.state) {
      const activeTag = document.activeElement && document.activeElement.tagName;
      const isUserTyping =
        silent && (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT');
      if (!isUserTyping) {
        applyIncomingState(sc.state, { preserveMetric: silent });
      }
      if (sc.openDrawer !== undefined) uiState.activeDrawer = sc.openDrawer;
      if (sc.message && !silent) showToast(sc.message, sc.isError ? 'error' : 'success');
    } else if (sc && sc.buckets) {
      applyIncomingState(sc, { preserveMetric: silent });
    }
    return sc;
  } catch (err) {
    if (!silent) {
      showToast('操作失败: ' + (err && err.message ? err.message : String(err)), 'error');
    }
    return null;
  } finally {
    if (!silent) {
      uiState.busy = false;
      render();
    }
  }
}

async function silentRevalidateInBackground() {
  if (uiState.bgSyncing || uiState.busy) return;
  uiState.bgSyncing = true;
  render();
  try {
    await callTool(
      'app_silent_revalidate',
      {
        fiveHourOffset: uiState.fiveHourOffset,
        weeklyOffset: uiState.weeklyOffset,
        displayMetric: uiState.displayMetric
      },
      { silent: true }
    );
  } finally {
    uiState.bgSyncing = false;
    const activeTag = document.activeElement && document.activeElement.tagName;
    if (activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && activeTag !== 'SELECT') {
      render();
    }
  }
}

function applyIncomingState(nextState, opts = {}) {
  if (!nextState) return;
  const firstLoad = !state;
  state = nextState;
  const g5 = nextState.buckets ? nextState.buckets.gemini5h : nextState.fiveHour;
  const gw = nextState.buckets ? nextState.buckets.geminiWeekly : nextState.weekly;
  uiState.fiveHourOffset = g5 ? g5.periodOffset : 0;
  uiState.weeklyOffset = gw ? gw.periodOffset : 0;
  if (!opts.preserveMetric && nextState.displayMetric) {
    uiState.displayMetric = nextState.displayMetric;
  }

  const needsOnboarding = Boolean(nextState.self && nextState.self.needsOnboarding);
  const isOwnerMode = Boolean(nextState.self && nextState.self.isAdmin);
  if (needsOnboarding) {
    uiState.showBindModal = false;
    if (uiState.activeDrawer === 'deploy') uiState.activeDrawer = '';
  } else if (nextState.self && nextState.self.emailConfirmed) {
    uiState.showBindModal = false;
  } else if (isOwnerMode) {
    // 管理员是创建方，无需配对码；管理员邮箱直接在部署页填写，不弹出成员配对框
    uiState.showBindModal = false;
  } else if (nextState.self && !nextState.self.emailConfirmed && !uiState.bindModalDismissed) {
    uiState.showBindModal = true;
  }

  if (
    firstLoad &&
    nextState.sync &&
    !nextState.sync.configured &&
    !needsOnboarding &&
    nextState.self &&
    nextState.self.isAdmin
  ) {
    uiState.activeDrawer = 'deploy';
  }
}

function getRowPct(m) {
  if (uiState.displayMetric === 'tokens') {
    return {
      pct: m.tokenPercentage ?? m.percentage ?? 0,
      text: m.tokenPercentageText ?? m.percentageText ?? '0.0%'
    };
  }
  return {
    pct: m.usdPercentage ?? m.percentage ?? 0,
    text: m.usdPercentageText ?? m.percentageText ?? '0.0%'
  };
}

function sortMembersByFixedSeat(members) {
  const seatIdxMap = {};
  getOrderedMemberLegend().forEach((item, idx) => {
    seatIdxMap[item.key] = idx;
  });
  return (members || []).slice().sort((a, b) => {
    const kA = String(a.memberId || a.memberEmail || '').toLowerCase();
    const kB = String(b.memberId || b.memberEmail || '').toLowerCase();
    const iA = seatIdxMap[kA] !== undefined ? seatIdxMap[kA] : 9999;
    const iB = seatIdxMap[kB] !== undefined ? seatIdxMap[kB] : 9999;
    if (iA !== iB) return iA - iB;
    return kA.localeCompare(kB);
  });
}

function toggleDrawer(name) {
  uiState.activeDrawer = uiState.activeDrawer === name ? '' : name;
  render();
}

function renderPoolGaugeAndAudit(win) {
  const audit = win && win.poolAudit;
  if (!audit) return '';
  const isAdmin = Boolean(state && state.self && state.self.isAdmin);
  const safeUsd = audit.safeCalibrateUsd;
  const canSafeCalib = Boolean(isAdmin && safeUsd && safeUsd >= 5);

  if (audit.officialUsedPct !== null && audit.officialUsedPct !== undefined) {
    const remPct = Number(audit.officialRemainingPct ?? 100);
    const usedPct = Number(audit.officialUsedPct ?? 0);
    const gaugeColor =
      remPct <= 15 ? 'var(--red)' : remPct <= 35 ? 'var(--amber)' : win.poolName === '3p' ? '#a855f7' : 'var(--green)';

    let statusPill = `<span class="mini-tag tag-ok" title="在线设备 ${audit.syncedUpToObsDevices}/${audit.totalCycleActiveDevices} 台已对齐 · 满池基准 $${audit.pool100Usd}">✅ 对账正常</span>`;
    if (audit.hasGhostAlert) {
      statusPill = `<span class="mini-tag tag-err">🚨 未上报缺口 ~${audit.ghostPoolPct}%</span>`;
    } else if (audit.hasPendingSyncGap) {
      statusPill = `<span class="mini-tag tag-warn">🔄 设备同步追平中 (~${audit.ghostPoolPct}%)</span>`;
    } else if (audit.isOfflineEstimated) {
      statusPill = `<span class="mini-tag tag-neutral" title="装有 agy CLI 的电脑尚未在本周期刷新官方读数，当前按本地模型与 >200K 长上下文权重实时推算">📡 CLI离线推算中</span>`;
    } else if (!audit.isBaselineCalibrated) {
      statusPill = `<span class="mini-tag tag-neutral">📐 待首次校准</span>`;
    }

    const showCalibBtn = canSafeCalib && (!audit.isBaselineCalibrated || !audit.isBaselineLocked);
    const calibBtnHtml = showCalibBtn
      ? `<button class="btn btn-xs btn-primary" data-action="calib-pool-baseline" data-bucket="${escapeHtml(
          win.bucketId
        )}" ${uiState.busy ? 'disabled' : ''}>🔒 锁定基准 ($${safeUsd})</button>`
      : '';

    let extraAlertHtml = '';
    if (audit.hasGhostAlert) {
      const incHtml = (audit.ghostIncidents || [])
        .map((inc) => {
          const sp = [
            ...(inc.uninstalledMembers || []).map((x) => `未装:${resolveNickname(x)}`),
            ...(inc.mismatchMembers || []).map((x) => `切号:${resolveNickname(x)}`)
          ].join(' · ');
          return `<div class="ghost-inc">• ${escapeHtml(fmtLocalTime(inc.fromIso))}→${escapeHtml(
            fmtLocalTime(inc.toIso)
          )} 官方掉电 +${inc.officialDropPct}%，上报仅 ${escapeHtml(inc.pluginUsdText)}${
            sp ? ` (${escapeHtml(sp)})` : ''
          }</div>`;
        })
        .join('');
      extraAlertHtml = `
        <div class="inline-alert inline-alert-err">
          <div><b>检测到约 ${audit.ghostPoolPct}% (~$${audit.ghostEstimatedUsd}) 未上报消耗缺口</b>（超过 ${state.policy.ghostAlertThresholdPct}% 阈值，可能存在未装插件的第二台设备）</div>
          ${incHtml}
        </div>
      `;
    } else if (audit.hasPendingSyncGap && (audit.pendingSyncReasons || []).length > 0) {
      extraAlertHtml = `
        <div class="inline-alert inline-alert-warn">
          🔄 ${escapeHtml(audit.pendingSyncReasons.join('；'))}（暂差 ~${audit.ghostPoolPct}%）
        </div>
      `;
    }

    return `
      <div class="quota-hero">
        <div class="quota-hero-top">
          <div class="quota-rem-wrap">
            <span class="quota-rem-label">${audit.isOfflineEstimated ? '推算剩余' : '官方剩余'}</span>
            <span class="quota-rem-num" style="color:${gaugeColor}">${remPct.toFixed(1)}%</span>
            ${statusPill}
          </div>
          <div class="quota-meta-right">
            <span>已耗 <b>${usedPct.toFixed(1)}%</b> · 插件折算 <b>${audit.monitoredPoolPct}%</b> (${escapeHtml(
      win.totals.usdText
    )} / 满池 $${audit.pool100Usd})</span>
            ${calibBtnHtml}
          </div>
        </div>
        <div class="battery-track">
          <div class="battery-fill" style="width:${Math.max(0, Math.min(100, remPct))}%;background:${gaugeColor}"></div>
        </div>
        ${extraAlertHtml}
      </div>
    `;
  }

  return `
    <div class="quota-hero">
      <div class="quota-hero-top">
        <span class="muted">全组本周期累计 <b>${escapeHtml(win.totals.usdText)}</b>（约占满池 $${audit.pool100Usd} 的 <b>${
    audit.monitoredPoolPct
  }%</b>）</span>
      </div>
    </div>
  `;
}

function renderWindowCard(win, isFiveHour, colorMap) {
  if (!win) return '';
  const is3p = win.poolName === '3p';
  const offset = Number(win.periodOffset || 0);
  const winType = isFiveHour ? 'fiveHour' : 'weekly';
  const isTok = uiState.displayMetric === 'tokens';
  const br = win.poolAudit && win.poolAudit.burnRate;

  const burnPillHtml = br
    ? `<span class="burn-pill ${br.willExhaustEarly ? 'burn-warn' : 'burn-safe'}">${escapeHtml(br.label)}</span>`
    : '';

  const sortedMembers = sortMembersByFixedSeat(win.members || []);
  const nonZeroMembers = sortedMembers.filter((m) => getRowPct(m).pct > 0);
  const stackedBarHtml =
    nonZeroMembers.length > 0
      ? `<div class="stack-bar" title="全组成员消耗比例分布">${nonZeroMembers
          .map((m, idx) => {
            const color = colorMap[String(m.memberId || m.memberEmail || '').toLowerCase()] || MEMBER_COLORS[idx % MEMBER_COLORS.length];
            const rp = getRowPct(m);
            return `<div class="stack-seg" style="width:${Math.max(rp.pct, 1.5)}%;background:${color}"></div>`;
          })
          .join('')}</div>`
      : '';

  const rowsHtml = sortedMembers
    .map((m, idx) => {
      const colorKey = String(m.memberId || m.memberEmail || '').toLowerCase();
      const color = colorMap[colorKey] || MEMBER_COLORS[idx % MEMBER_COLORS.length];
      const rp = getRowPct(m);
      const expKey = `${win.bucketId}_${m.memberId}`;
      const isExpanded = Boolean(uiState.expandedMembers[expKey]);
      const nick = resolveNickname(m.memberId || m.memberName);

      // 仅保留 1 颗专属身份色圆点，设备在线态用无撞色微标签呈现，彻底消除“双圆点撞色”
      const devBadge =
        m.deviceCount === 0
          ? '<span class="mini-tag tag-warn" title="尚未在任何电脑绑定安装插件">未装</span>'
          : m.onlineDeviceCount > 0
          ? `<span class="mini-tag tag-neutral" title="${m.onlineDeviceCount}/${m.deviceCount} 台设备在线">在线</span>`
          : `<span class="mini-tag tag-neutral" style="opacity:0.55" title="${m.deviceCount} 台设备当前离线">离线</span>`;

      const stateTags = [];
      if (m.isCurrentUser) stateTags.push('<span class="mini-tag tag-me">我</span>');
      if (m.mismatchDeviceCount > 0) stateTags.push('<span class="mini-tag tag-neutral" title="已切非家庭账号，新对话免计中">⏸️切号免计</span>');
      if (m.isExempt) stateTags.push('<span class="mini-tag tag-ok">免限</span>');
      if (m.isManuallyLocked) stateTags.push('<span class="mini-tag tag-err">🔒已锁定</span>');
      else if (m.isOverPoolCap) stateTags.push('<span class="mini-tag tag-err">⛔已熔断</span>');
      else if (m.isOverCapRaw) stateTags.push('<span class="mini-tag tag-warn">⚠️超参考线</span>');
      if (!m.emailConfirmed && m.isCurrentUser && !(state && state.self && state.self.needsOnboarding)) {
        if (state && state.self && state.self.isAdmin) {
          stateTags.push('<button class="btn btn-xs btn-warn-outline" data-action="focus-owner-setup">填写管理员邮箱</button>');
        } else {
          stateTags.push('<button class="btn btn-xs btn-warn-outline" data-action="open-bind-modal">输入配对码</button>');
        }
      }

      const mainValueHtml = isTok
        ? `<b>${fmtCompact(m.effectiveTokens)}</b> <span class="muted">Tok</span>`
        : `<b>${escapeHtml(m.usdText)}</b>`;

      const capHint = m.poolCapPct < 100 && !m.isExempt ? ` / ${m.poolCapPct}%` : '';
      const poolShareHtml = `<span class="pool-chip ${m.isOverCapRaw && !m.isExempt ? 'pool-chip-warn' : ''}">占池 <b>${escapeHtml(
        m.poolShareText
      )}</b>${capHint}</span>`;

      const modelEntries = Object.entries(m.byModel || {}).sort((a, b) => b[1].microUsd - a[1].microUsd);
      const rawIdent = String(m.memberEmail || m.memberId || '');
      const isAnonSeat = rawIdent.startsWith('member_seat_');
      const identMetaHtml = isAnonSeat
        ? `<span>成员: <b>${escapeHtml(nick)}</b> <span class="muted">(邮箱已隐私保护)</span></span>`
        : `<span>邮箱: <code>${escapeHtml(rawIdent)}</code></span>`;
      const expandBoxHtml = isExpanded
        ? `
          <div class="member-expand">
            <div class="expand-meta">
              ${identMetaHtml}
              <span>有效 Token: <b>${fmtCompact(m.effectiveTokens)}</b> (入 ${fmtCompact(m.inputTokens)} · 出 ${fmtCompact(
            m.outputTokens
          )} · 缓读 ${fmtCompact(m.cacheReadTokens)})</span>
              <span>调用 <b>${m.invocations}</b> 次 · 最近活跃 ${escapeHtml(fmtLocalTime(m.lastActiveAt))}</span>
            </div>
            ${
              modelEntries.length > 0
                ? `<div class="expand-models">${modelEntries
                    .map(
                      ([mod, info]) =>
                        `<div class="model-line"><code>${escapeHtml(mod)}</code><span><b>$${(
                          info.microUsd / 1_000_000
                        ).toFixed(2)}</b> · ${fmtCompact(info.effectiveTokens)} Tok · ${info.invocations} 次</span></div>`
                    )
                    .join('')}</div>`
                : '<div class="muted" style="font-size:11px;">本周期暂无模型调用</div>'
            }
          </div>
        `
        : '';

      const cardBorderStyle =
        m.isOverPoolCap || m.isManuallyLocked
          ? ''
          : m.isCurrentUser
          ? `style="border-color:${color}66"`
          : '';

      return `
        <div class="m-card ${m.isOverPoolCap || m.isManuallyLocked ? 'm-card-locked' : ''}" ${cardBorderStyle}>
          <div class="m-head" data-action="toggle-member-detail" data-exp="${escapeHtml(expKey)}">
            <div class="m-left">
              <span class="m-color" style="background:${color};box-shadow:0 0 0 2px ${color}28"></span>
              <span class="m-rank" title="固定席位 #${idx + 1}">#${idx + 1}</span>
              <span class="m-nick" title="${escapeHtml(m.memberEmail || m.memberName)}">${escapeHtml(nick)}</span>
              ${devBadge}
              ${stateTags.join('')}
            </div>
            <div class="m-right">
              ${poolShareHtml}
              <span class="m-val">${mainValueHtml}</span>
              <span class="m-pct" style="color:${color}">${escapeHtml(rp.text)}</span>
              <span class="m-chev">${isExpanded ? '▴' : '▾'}</span>
            </div>
          </div>
          <div class="m-bar-track">
            <div class="m-bar-fill" style="width:${Math.min(100, rp.pct)}%;background:${color}"></div>
          </div>
          ${expandBoxHtml}
        </div>
      `;
    })
    .join('');

  return `
    <section class="pool-card">
      <div class="pool-card-top">
        <div>
          <div class="pool-title-line">
            <span class="pool-dot ${is3p ? 'pool-dot-3p' : 'pool-dot-gem'}"></span>
            <span class="pool-title">${escapeHtml(win.label)}</span>
            ${burnPillHtml}
          </div>
          <div class="pool-sub">
            ${
              win.isIdleFull
                ? '当前满血空闲（首次调用该池模型时自动起算新周期）'
                : `${escapeHtml(fmtLocalTime(win.startIso))} → ${escapeHtml(fmtLocalTime(win.endIso))}`
            }
          </div>
        </div>
        <div class="reset-chip">
          <span class="reset-lbl">${win.isIdleFull ? '当前状态' : win.mode === 'rolling' ? '首笔释放' : '重置倒计时'}</span>
          <span class="reset-val">${escapeHtml(win.isIdleFull ? '满血 100%' : win.remainingText)}</span>
        </div>
      </div>

      ${renderMemberLegendStrip()}

      ${renderPoolGaugeAndAudit(win)}
      ${stackedBarHtml}

      <div class="m-list">
        ${rowsHtml || '<div class="empty-tip">暂无成员消耗记录</div>'}
      </div>

      <div class="pool-footer">
        <span class="muted">全组 <b>${escapeHtml(win.totals.usdText)}</b> · ${fmtCompact(
    win.totals.effectiveTokens
  )} Tok · ${win.totals.invocations} 次 (${win.totals.activeMembers}/${win.totals.totalMembers}人活跃)</span>
        <div class="period-mini-nav">
          <button class="btn-icon" data-action="shift-period" data-win="${winType}" data-delta="-1" title="查看上一周期" ${
    uiState.busy ? 'disabled' : ''
  }>◀</button>
          <span>${offset === 0 ? '当前周期' : `前 ${Math.abs(offset)} 期`}</span>
          <button class="btn-icon" data-action="shift-period" data-win="${winType}" data-delta="1" title="下一周期" ${
    offset >= 0 || uiState.busy ? 'disabled' : ''
  }>▶</button>
          ${
            offset !== 0
              ? `<button class="btn btn-xs btn-ghost" data-action="reset-period" data-win="${winType}">回当前</button>`
              : ''
          }
        </div>
      </div>
    </section>
  `;
}

function renderTrendsDrawer() {
  if (uiState.activeDrawer !== 'trends' || !state || !state.analytics) return '';
  const { daily7d, hourly24, memberPalette } = state.analytics;
  const colorMap = getMemberColorMap();
  const isTok = uiState.displayMetric === 'tokens';
  const filterId = uiState.trendMemberFilter || 'all';

  const filterPills = [
    `<button class="btn btn-xs ${filterId === 'all' ? 'btn-primary' : ''}" data-action="set-trend-member" data-member="all">全组汇总</button>`,
    ...(memberPalette || []).map((m, idx) => {
      const col = colorMap[m.memberId] || MEMBER_COLORS[idx % MEMBER_COLORS.length];
      const active = filterId === m.memberId;
      const valTxt = isTok ? fmtCompact(m.total7dTokens) : fmtUsdVal(m.total7dUsd);
      return `<button class="btn btn-xs ${active ? 'btn-active' : ''}" data-action="set-trend-member" data-member="${escapeHtml(
        m.memberId
      )}"><span class="m-color" style="display:inline-block;margin-right:5px;background:${col}"></span>${escapeHtml(
        resolveNickname(m.memberId)
      )} (${escapeHtml(valTxt)})</button>`;
    })
  ].join('');

  const dayVals = (daily7d || []).map((d) => {
    if (filterId === 'all') return isTok ? d.totalTokens : d.totalUsd;
    const bm = d.byMember && d.byMember[filterId];
    return bm ? (isTok ? bm.tokens : bm.usd) : 0;
  });
  const maxDayVal = Math.max(0.0001, ...dayVals);

  const dailyBarsHtml = (daily7d || [])
    .map((d, idx) => {
      const totalV = dayVals[idx];
      const heightPct = totalV > 0 ? Math.max(5, Math.round((totalV / maxDayVal) * 100)) : 0;
      const valLabel = totalV > 0 ? (isTok ? fmtCompact(totalV) : fmtUsdVal(totalV)) : '';
      let segsHtml = '';
      if (totalV > 0) {
        if (filterId !== 'all') {
          segsHtml = `<div class="vbar-seg" style="height:100%;background:${colorMap[filterId] || 'var(--accent)'}"></div>`;
        } else {
          segsHtml = (memberPalette || [])
            .map((mp, mIdx) => {
              const bm = d.byMember && d.byMember[mp.memberId];
              const mv = bm ? (isTok ? bm.tokens : bm.usd) : 0;
              if (mv <= 0) return '';
              const segPct = (mv / totalV) * 100;
              const col = colorMap[mp.memberId] || MEMBER_COLORS[mIdx % MEMBER_COLORS.length];
              return `<div class="vbar-seg" style="height:${segPct}%;background:${col}"></div>`;
            })
            .join('');
        }
      }
      return `
        <div class="vbar-col">
          <div class="vbar-val">${escapeHtml(valLabel)}</div>
          <div class="vbar-track"><div class="vbar-stack" style="height:${heightPct}%">${segsHtml}</div></div>
          <div class="vbar-lbl">${escapeHtml(d.label)}<br/><span class="muted">${escapeHtml(d.weekdayZh)}</span></div>
        </div>
      `;
    })
    .join('');

  const hourVals = (hourly24 || []).map((h) => {
    if (filterId === 'all') return isTok ? h.totalTokens : h.totalUsd;
    const bm = h.byMember && h.byMember[filterId];
    return bm ? (isTok ? bm.tokens : bm.usd) : 0;
  });
  const maxHourVal = Math.max(0.0001, ...hourVals);
  let peakHour = -1;
  let peakVal = 0;
  hourVals.forEach((v, h) => {
    if (v > peakVal) {
      peakVal = v;
      peakHour = h;
    }
  });

  const hourlyBarsHtml = (hourly24 || [])
    .map((h, idx) => {
      const v = hourVals[idx];
      const hPct = v > 0 ? Math.max(6, Math.round((v / maxHourVal) * 100)) : 0;
      const col = filterId !== 'all' ? colorMap[filterId] || 'var(--accent)' : idx === peakHour ? 'var(--green)' : 'var(--accent)';
      return `
        <div class="vbar-col" title="${escapeHtml(`${h.label}:00 · ${isTok ? fmtCompact(v) + ' Tok' : fmtUsdVal(v)}`)}">
          <div class="vbar-track vbar-track-sm"><div class="vbar-stack" style="height:${hPct}%"><div class="vbar-seg" style="height:100%;background:${col}"></div></div></div>
          <div class="vbar-lbl">${idx % 3 === 0 ? escapeHtml(h.label) : ''}</div>
        </div>
      `;
    })
    .join('');

  return `
    <section class="drawer">
      <div class="drawer-header">
        <b>📈 近 7 天消耗趋势与 24 小时活跃分布</b>
        <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
      </div>
      <div class="filter-bar">${filterPills}</div>
      <div class="two-col-grid">
        <div class="sub-card">
          <div class="sub-title">近 7 天每日消耗</div>
          <div class="vbar-chart">${dailyBarsHtml}</div>
        </div>
        <div class="sub-card">
          <div class="sub-title" style="display:flex;justify-content:space-between;">
            <span>24 小时活跃时段</span>
            ${peakHour >= 0 ? `<span class="mini-tag tag-ok">高峰 ${String(peakHour).padStart(2, '0')}:00</span>` : ''}
          </div>
          <div class="vbar-chart vbar-chart-24">${hourlyBarsHtml}</div>
        </div>
      </div>
    </section>
  `;
}

function renderAuditDrawer() {
  if (uiState.activeDrawer !== 'audit' || !state) return '';
  const isAdmin = Boolean(state.self && state.self.isAdmin);
  const ac = state.antiCheat || { auditLogs: [], soloRates: { rows: [] }, suspectRanking: [] };
  const logs = ac.auditLogs || [];
  const soloRows = (ac.soloRates && ac.soloRates.rows) || [];
  const suspects = ac.suspectRanking || [];
  const sample = ac.lastUploadedPayloadSample;

  const logsHtml =
    logs.length === 0
      ? `<div class="clean-ok-line">✅ <b>全组记录正常：</b>未发现代码签名异常或限额锁绕过记录。</div>`
      : logs
          .map(
            (l) => `
          <div class="inline-alert ${l.severity === 'warn' ? 'inline-alert-warn' : 'inline-alert-err'}" style="margin-bottom:6px;">
            <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <b>${l.severity === 'warn' ? 'ℹ️' : '🚨'} ${escapeHtml(l.title)}</b>
              <span class="muted">${escapeHtml(fmtLocalTime(l.tsIso))}</span>
            </div>
            <div style="margin-top:3px;">${escapeHtml(l.detail)}</div>
          </div>
        `
          )
          .join('');

  const soloTableHtml =
    soloRows.length === 0
      ? `<div class="muted" style="font-size:12px;">系统会在只有单人独立使用的时段自动抓拍核对，满 3 次样本后即可判断成员上报是否诚实。</div>`
      : `
        <div style="overflow-x:auto;">
          <table class="clean-table">
            <thead>
              <tr>
                <th>池子</th>
                <th>成员</th>
                <th>单独抓拍次数</th>
                <th>官方掉电</th>
                <th>每掉 1% 上报账单</th>
                <th>核查结论</th>
              </tr>
            </thead>
            <tbody>
              ${soloRows
                .map((r) => {
                  const statusBadge = r.flagged
                    ? '<span class="mini-tag tag-err">🚨 疑似少报/隐瞒设备</span>'
                    : r.sampleCount < 3 || r.peerSampleCount < 3
                    ? `<span class="mini-tag tag-neutral">⏳ 样本收集中 (${r.sampleCount}/3)</span>`
                    : '<span class="mini-tag tag-ok">✅ 诚实正常</span>';
                  return `
                    <tr>
                      <td><code>${escapeHtml(r.bucketId)}</code></td>
                      <td><b>${escapeHtml(resolveNickname(r.memberId))}</b></td>
                      <td>${r.sampleCount} 次</td>
                      <td>${r.totalDropPct}%</td>
                      <td><b>$${r.memberMedianUsd1Pct}</b> / 1%</td>
                      <td>${statusBadge}</td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;

  const suspectHtml =
    suspects.length === 0
      ? `<div class="clean-ok-line">✅ <b>暂无隐形掉电嫌疑记录</b>（若出现未装插件偷跑缺口，系统将自动按历次缺口期间的在线交集在此锁定嫌疑成员）。</div>`
      : suspects
          .slice(0, 4)
          .map(
            (s, i) => `
          <div class="dev-line">
            <span><b>#${i + 1} ${escapeHtml(s.displayName)}</b> <span class="muted">(${escapeHtml(s.summaryReason)})</span></span>
            <span class="mini-tag tag-warn">重叠 ${s.hitIncidents}/${s.totalIncidents} 次缺口</span>
          </div>`
          )
          .join('');

  const payloadPreviewHtml = uiState.showPayloadAudit
    ? `<div class="sub-card" style="margin-top:10px;">
        <div class="sub-title">🔒 本机上传报文隐私透明自查（仅 Token 计数与模型标识）</div>
        <textarea class="code-box" readonly rows="8">${escapeHtml(
          sample ? JSON.stringify(sample, null, 2) : '同步一次后即可查看本机实际发送至家庭组云端的脱敏 JSON 报文样本。'
        )}</textarea>
      </div>`
    : '';

  return `
    <section class="drawer">
      <div class="drawer-header">
        <b>🔍 用量对账与完整性核查中心（全绿代表全组对账一致）</b>
        <div style="display:flex;gap:6px;align-items:center;">
          <button class="btn btn-xs" data-action="toggle-payload-audit">${
            uiState.showPayloadAudit ? '隐藏报文自查' : '🔒 隐私报文自查'
          }</button>
          ${
            isAdmin && logs.length > 0
              ? `<button class="btn btn-xs btn-warn-outline" data-action="clear-audit-logs" ${
                  uiState.busy ? 'disabled' : ''
                }>🧹 清空历史记录</button>`
              : ''
          }
          <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
        </div>
      </div>
      <div class="stack-grid">
        <div class="sub-card">
          <div class="sub-title">1. 防删日志、锁后硬刷、冒充栽赃与代码篡改监控</div>
          ${logsHtml}
        </div>
        <div class="sub-card">
          <div class="sub-title">2. 单人独处时段掉电诚实度核对</div>
          ${soloTableHtml}
        </div>
        <div class="sub-card">
          <div class="sub-title">3. 隐形掉电多次交集排查</div>
          ${suspectHtml}
        </div>
      </div>
      ${payloadPreviewHtml}
    </section>
  `;
}

function renderRosterDrawer() {
  if (uiState.activeDrawer !== 'roster' || !state) return '';
  const isAdmin = Boolean(state.self && state.self.isAdmin);
  const roster = state.roster || [];
  const activeCount = roster.filter((r) => r.active).length;
  const cloudOtaVer = (state.ota && state.ota.cloudLatest && state.ota.cloudLatest.version) || '';

  const colorMap = getMemberColorMap();
  const rosterCardsHtml =
    roster.length === 0
      ? `<div class="empty-tip">${
          isAdmin
            ? '尚未添加成员，在上方输入昵称与 Google 邮箱即可生成一次性配对码。'
            : state.self && state.self.needsOnboarding
            ? '请先在上方引导区选择「🔗 我是成员 · 加入家庭组」或「🔑 我是管理员 · 创建家庭组」。'
            : '当前暂无花名册记录，请点击右上角「🔄 同步」刷新。'
        }</div>`
      : roster
          .map((r, rIdx) => {
            const mCol = colorMap[String(r.email || '').toLowerCase()] || MEMBER_COLORS[rIdx % MEMBER_COLORS.length];
            const isAnonPeer = String(r.email || '').startsWith('member_seat_');
            const safeId = r.email.replace(/[^a-z0-9]/gi, '_');
            const devListHtml =
              r.devices && r.devices.length > 0
                ? r.devices
                    .map((d) => {
                      const stDot = d.revoked
                        ? '<span class="mini-tag tag-err">🚫已吊销</span>'
                        : d.online
                        ? '<span class="mini-tag tag-ok">🟢在线</span>'
                        : `<span class="mini-tag tag-neutral">⚪离线 ${escapeHtml(fmtLocalTime(d.lastSeenAt))}</span>`;
                      const acctTag =
                        !d.revoked && d.accountStatus === 'verified'
                          ? '<span class="mini-tag tag-ok" title="登录邮箱哈希与家庭绑定邮箱一致">✅家庭号</span>'
                          : !d.revoked && d.accountStatus === 'mismatch'
                          ? '<span class="mini-tag tag-warn">⏸️非家庭号免计</span>'
                          : !d.revoked && d.accountStatus === 'api_key'
                          ? '<span class="mini-tag tag-neutral">🔑自费Key</span>'
                          : '';
                      const otaTag = !d.revoked
                        ? !d.clientVersion || cmpVer(d.clientVersion, '4.4.0') < 0
                          ? '<span class="mini-tag tag-warn">⚠️需装v4.4+底座</span>'
                          : cloudOtaVer && cmpVer(d.clientVersion, cloudOtaVer) < 0
                          ? `<span class="mini-tag tag-neutral">↻ 待心跳升v${escapeHtml(cloudOtaVer)}</span>`
                          : '<span class="mini-tag tag-blue">⚡官方签名就绪</span>'
                        : '';
                      const hookTag =
                        !d.revoked && d.codeTampered
                          ? '<span class="mini-tag tag-err" title="该设备本地代码指纹与项目官方发布签名不一致">🚨签名不符</span>'
                          : !d.revoked && d.hookReady
                          ? '<span class="mini-tag tag-neutral" title="拦截钩子与代码签名校验正常">🛡️钩子就绪</span>'
                          : '';
                      const credTag =
                        !d.revoked && d.hasDeviceCredential
                          ? '<span class="mini-tag tag-ok" title="已启用每设备独立访问凭证 (SHA-256)，不依赖共享密钥，可单独即时吊销">🔐独立凭证</span>'
                          : '';

                      return `
                        <div class="dev-line">
                          <div class="dev-line-left">
                            <span>💻 <b>${escapeHtml(isAnonPeer ? '已接入设备' : d.hostname)}</b> <span class="muted">(${escapeHtml(d.platform || 'PC')}${
                        d.clientVersion ? ' · v' + escapeHtml(d.clientVersion) : ''
                      })</span></span>
                            ${stDot}
                            ${acctTag}
                            ${otaTag}
                            ${hookTag}
                            ${credTag}
                            ${d.weekUsd > 0 ? `<span class="muted">近7天 ${escapeHtml(d.weekUsdText)}</span>` : ''}
                          </div>
                          ${
                            isAdmin
                              ? `<div style="display:flex;gap:5px;">
                                  <button class="btn btn-xs btn-ghost" data-action="toggle-revoke-device" data-member="${escapeHtml(
                                    r.email
                                  )}" data-dev="${escapeHtml(d.deviceSlug)}" data-rev="${d.revoked ? '0' : '1'}">${
                                  d.revoked ? '恢复' : '吊销'
                                }</button>
                                  <button class="btn btn-xs btn-ghost txt-danger" data-action="purge-device" data-member="${escapeHtml(
                                    r.email
                                  )}" data-dev="${escapeHtml(d.deviceSlug)}" data-untagged="${
                                  r.untaggedEventCount > 0 ? '1' : '0'
                                }">移除设备</button>
                                </div>`
                              : ''
                          }
                        </div>
                      `;
                    })
                    .join('')
                : isAnonPeer
                ? `<div class="dev-line"><span class="muted">设备明细仅家庭组管理员可见</span></div>`
                : `<div class="dev-line"><span style="color:var(--amber)">⚠️ 尚未绑定任何电脑（点击右上「📋 复制配对码」发给该成员，对方在插件页粘贴即可加入家庭组）</span></div>`;

            const customCapVal =
              r.customQuotaPct !== null && r.customQuotaPct !== undefined ? String(r.customQuotaPct) : '';

            const isPrivRow = Boolean(r.isPrivacySeat || /^seat_[a-f0-9]{8,32}@privacy\.local$/i.test(String(r.email || '')));
            return `
              <div class="sub-card" style="${!r.active ? 'opacity:0.6;' : ''}">
                <div class="roster-head">
                  <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                    <span class="m-color" style="background:${mCol};box-shadow:0 0 0 2px ${mCol}28" title="该成员全站固定专属主题色"></span>
                    <b style="font-size:13.5px;">${escapeHtml(r.displayName)}</b>
                    ${
                      isAnonPeer
                        ? '<span class="muted" style="font-size:11.5px;">(邮箱已脱敏保护)</span>'
                        : isPrivRow
                        ? `<span class="mini-tag tag-blue" title="零明文隐私哈希席位：云端仅存不可逆 SHA-256 哈希，不保存成员真实邮箱与电脑主机名">🔒隐私席位${
                            r.boundEmailHashPrefix ? ' · ' + escapeHtml(r.boundEmailHashPrefix.slice(0, 8)) : ' · 待首绑'
                          }</span>`
                        : `<code class="muted">${escapeHtml(r.email)}</code>`
                    }
                    ${r.role === 'admin' ? '<span class="admin-tag">管理员</span>' : ''}
                    ${r.manuallyLocked ? '<span class="mini-tag tag-err">🔒已手动锁定</span>' : ''}
                    ${!r.active ? '<span class="mini-tag tag-err">已暂停</span>' : ''}
                  </div>
                  ${
                    isAdmin
                      ? `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                          <span class="muted" style="font-size:11.5px;">专属限额%</span>
                          <input type="number" id="rcap-${safeId}" min="0" max="100" placeholder="默认" value="${escapeHtml(
                            customCapVal
                          )}" class="inp inp-num" style="width:56px;" />
                          <button class="btn btn-xs" data-action="save-member-cap" data-email="${escapeHtml(
                            r.email
                          )}" data-inp="rcap-${safeId}">保存</button>
                          <button class="btn btn-xs ${
                            r.manuallyLocked ? 'btn-accent' : 'btn-warn-outline'
                          }" data-action="toggle-member-lock" data-email="${escapeHtml(r.email)}" data-locked="${
                            r.manuallyLocked ? '0' : '1'
                          }">${r.manuallyLocked ? '🔓 解锁' : '🔒 锁定'}</button>
                          <code class="code-pill" title="成员席位短码">${escapeHtml(r.enrollCode || '---')}</code>
                          <button class="btn btn-xs btn-primary" data-action="copy-text" data-text="${escapeHtml(
                            r.pairingToken || r.enrollCode
                          )}" title="${
                            r.pairingMode === 'one_time_v2'
                              ? '一次性邀请配对码 (AGYCAR-...)：首次配对即换发每设备独立凭证并自动作废，不含家庭组共享密钥'
                              : r.pairingToken
                              ? '当前云端尚未升级至 v5.2，复制的是兼容配对码；建议先在「⚙️ 部署」更新云端脚本至 v5.2'
                              : '请先在「⚙️ 部署」保存云同步网址以生成完整配对码'
                          }">${r.pairingToken ? '📋 复制配对码' : '复制席位码'}</button>
                          <button class="btn btn-xs btn-ghost" data-action="regen-code" data-email="${escapeHtml(
                            r.email
                          )}" title="重置未使用的配对码（旧配对码立即作废；如需撤销已绑定设备请点下方设备吊销或移除成员）">🔄</button>
                          ${
                            isPrivRow && r.boundEmailHashPrefix
                              ? `<button class="btn btn-xs btn-ghost" data-action="reset-seat-hash" data-email="${escapeHtml(
                                  r.email
                                )}" title="清除该席位已锁定的账号 SHA-256 指纹（用于将该席位重新分配给另一位新成员）">解绑指纹</button>`
                              : ''
                          }
                          ${
                            r.role !== 'admin'
                              ? `<button class="btn btn-xs btn-ghost txt-danger" data-action="remove-roster" data-email="${escapeHtml(
                                  r.email
                                )}" data-name="${escapeHtml(r.displayName)}">移除</button>`
                              : ''
                          }
                        </div>`
                      : ''
                  }
                </div>
                <div class="dev-stack">${devListHtml}</div>
              </div>
            `;
          })
          .join('');

  return `
    <section class="drawer">
      <div class="drawer-header">
        <b>👥 家庭组 6 人花名册与设备管理（活跃 ${activeCount}/6 席）</b>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          ${
            state.sync && state.sync.configured
              ? `<button class="btn btn-xs ${state.self && state.self.hideHostname ? 'btn-accent' : ''}" data-action="toggle-hide-hostname" title="开启后本机不再向云端上报真实电脑名，仅显示匿名设备号 PC-xxxx" ${
                  uiState.busy ? 'disabled' : ''
                }>🕵️ ${state.self && state.self.hideHostname ? '匿名主机名已开' : '隐藏本机电脑名'}</button>`
              : ''
          }
          ${
            !isAdmin && state.sync && state.sync.configured
              ? `<button class="btn btn-xs btn-warn-outline" data-action="leave-family-group" ${
                  uiState.busy ? 'disabled' : ''
                }>🚪 退出家庭组</button>`
              : ''
          }
          <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
        </div>
      </div>
      ${
        isAdmin
          ? `<div class="add-member-bar">
              <input type="text" id="r-name" class="inp" placeholder="昵称 (如 2号席位)" style="width:128px;" />
              <input type="email" id="r-email" class="inp" placeholder="Google 邮箱 (留空=创建🔒零明文隐私席位)" style="width:255px;" />
              <input type="number" id="r-cap" min="0" max="100" class="inp inp-num" placeholder="专属%" style="width:68px;" />
              <button class="btn btn-sm btn-primary" data-action="add-roster" ${
                uiState.busy ? 'disabled' : ''
              }>➕ 添加成员</button>
              <label class="chk-pill" style="margin-left:auto;">
                <input type="checkbox" id="r-strict" ${state.policy.strictRosterOnly ? 'checked' : ''} />
                <span>仅凭绑定码接入</span>
              </label>
            </div>`
          : ''
      }
      <div class="stack-grid">${rosterCardsHtml}</div>
    </section>
  `;
}

function renderGuardDrawer() {
  if (uiState.activeDrawer !== 'guard' || !state) return '';
  const p = state.policy || {};
  const isAdmin = Boolean(state.self && state.self.isAdmin);
  const modeLabels = {
    notify_only: '🔔 仅提醒模式（不打断对话）',
    manual_lock: '🔒 手动锁定模式（仅拦手动锁定成员）',
    auto_lock: '🛡️ 超额自动熔断（达上限自动暂停该池，重置自愈）'
  };

  if (!isAdmin) {
    return `
      <section class="drawer">
        <div class="drawer-header">
          <b>🛡️ 家庭组配额规则（成员只读）</b>
          <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
        </div>
        <div class="sub-card">
          <div>• 当前处置模式：<b>${modeLabels[p.guardMode] || modeLabels.notify_only}</b></div>
          <div style="margin-top:4px;">• Gemini 单人参考上限：5h <b>${p.maxGemini5hPoolPct}%</b> · 周 <b>${p.maxGeminiWeeklyPoolPct}%</b></div>
          <div style="margin-top:4px;">• Claude 单人参考上限：5h <b>${p.max3p5hPoolPct}%</b> · 周 <b>${p.max3pWeeklyPoolPct}%</b></div>
        </div>
        <div style="margin-top:8px;">
          ${
            uiState.showAdminUnlock
              ? `<div style="display:flex;gap:6px;">
                  <input type="password" id="inp-unlock-admin-key" class="inp" placeholder="输入管理员口令 (adm_...)" style="width:220px;" />
                  <button class="btn btn-xs btn-primary" data-action="submit-admin-unlock">解锁</button>
                </div>`
              : `<button class="btn btn-xs btn-ghost" data-action="toggle-admin-unlock">🔑 我是管理员（输入口令解锁此电脑）</button>`
          }
        </div>
      </section>
    `;
  }

  const gm = p.guardMode || 'notify_only';
  const defaultNotifyEmail = p.notifyEmailTo || state.self.memberEmail || '';
  const knownEmails = Array.from(
    new Set([
      ...(state.roster || []).map((r) => r.email && r.email.toLowerCase()).filter(Boolean),
      ...(p.exemptEmails || []).map((e) => String(e).toLowerCase()).filter(Boolean)
    ])
  );
  const exemptSet = new Set((p.exemptEmails || []).map((e) => String(e).toLowerCase()));

  return `
    <section class="drawer">
      <div class="drawer-header">
        <b>🛡️ 配额规则、满池校准与 Telegram 机器人推送（管理员）</b>
        <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
      </div>
      <div class="two-col-grid">
        <div class="sub-card">
          <div class="sub-title">1. 超额处置模式 &amp; 单人默认上限</div>
          <div class="mode-radio-group">
            <label class="mode-card ${gm === 'notify_only' ? 'mode-active' : ''}">
              <input type="radio" name="g-mode" value="notify_only" ${gm === 'notify_only' ? 'checked' : ''} />
              <div><b>🔔 仅提醒告警</b> <span class="muted">— 超额贴黄标提醒，不打断对话</span></div>
            </label>
            <label class="mode-card ${gm === 'manual_lock' ? 'mode-active' : ''}">
              <input type="radio" name="g-mode" value="manual_lock" ${gm === 'manual_lock' ? 'checked' : ''} />
              <div><b>🔒 仅手动锁定</b> <span class="muted">— 仅拦花名册点「锁定」的人</span></div>
            </label>
            <label class="mode-card ${gm === 'auto_lock' ? 'mode-active' : ''}">
              <input type="radio" name="g-mode" value="auto_lock" ${gm === 'auto_lock' ? 'checked' : ''} />
              <div><b>🛡️ 超额自动熔断</b> <span class="muted">— 允许当前轮改完代码，下一问暂停</span></div>
            </label>
          </div>
          <div class="field-row" style="margin-top:10px;">
            <span>🟦 Gemini 上限: 5h</span>
            <input type="number" id="g-max-g5" min="0" max="100" value="${p.maxGemini5hPoolPct}" class="inp inp-num" />%
            <span>周</span>
            <input type="number" id="g-max-gw" min="0" max="100" value="${p.maxGeminiWeeklyPoolPct}" class="inp inp-num" />%
          </div>
          <div class="field-row">
            <span>🟪 Claude 上限: 5h</span>
            <input type="number" id="g-max-p5" min="0" max="100" value="${p.max3p5hPoolPct}" class="inp inp-num" />%
            <span>周</span>
            <input type="number" id="g-max-pw" min="0" max="100" value="${p.max3pWeeklyPoolPct}" class="inp inp-num" />%
          </div>
          <div class="field-row">
            <span>总池保底剩余线: 低于</span>
            <input type="number" id="g-reserve" min="0" max="90" value="${p.reservePoolRemainingPct}" class="inp inp-num" />% 触发并发预警/保底
          </div>
        </div>

        <div class="sub-card">
          <div class="sub-title" style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span>2. Telegram 机器人简报 &amp; 告警推送</span>
            <button class="btn btn-xs btn-accent" style="white-space:nowrap;flex-shrink:0;" data-action="push-briefing" ${uiState.busy ? 'disabled' : ''}>✈️ 立即测试推简报</button>
          </div>
          <label class="switch-row">
            <input type="checkbox" id="g-wh-en" ${p.webhookEnabled ? 'checked' : ''} />
            <span><b>启用 Telegram / 群机器人主动告警</b>（超额、低余量、隐形缺口时推送）</span>
          </label>
          <div class="field-row">
            <input type="text" id="g-wh-url" class="inp" placeholder="直接粘贴 Telegram Bot Token (如 123456:AAH...) 或 Webhook URL" value="${escapeHtml(
              p.webhookUrl === '***' ? '' : p.webhookUrl || ''
            )}" style="width:100%;" />
          </div>
          <div class="field-row">
            <input type="text" id="g-wh-tg" class="inp" placeholder="Telegram 群组或个人 chat_id (例如 -100123456789)" value="${escapeHtml(
              p.webhookTelegramChatId || ''
            )}" style="width:100%;" />
          </div>
          <label class="switch-row">
            <input type="checkbox" id="g-reset-notify" ${p.notifyOnQuotaReset !== false ? 'checked' : ''} />
            <span><b>🎉 配额重置自动推送更新</b>（每当共享池到期重置满血时，自动往 TG 推送最新余量简报）</span>
          </label>
          <div class="switch-row" style="flex-wrap:wrap;gap:6px;">
            ${(() => {
              const totalMins = Math.max(15, Number(p.autoBriefingIntervalMinutes || 180));
              const isExactHours = totalMins >= 60 && totalMins % 60 === 0;
              const dispVal = isExactHours ? totalMins / 60 : totalMins;
              const dispUnit = isExactHours ? 'hours' : 'minutes';
              return `
                <label style="display:inline-flex;align-items:center;gap:7px;cursor:pointer;">
                  <input type="checkbox" id="g-auto-brief" ${p.autoBriefingEnabled ? 'checked' : ''} />
                  <span><b>⏰ 定时自动群简报</b>：每隔</span>
                </label>
                <input type="number" id="g-auto-brief-val" min="${dispUnit === 'minutes' ? 15 : 1}" max="10080" step="1" value="${dispVal}" class="inp inp-num" style="width:56px;padding:2px 6px;" />
                <select id="g-auto-brief-unit" class="inp" style="padding:2px 6px;width:66px;">
                  <option value="hours" ${dispUnit === 'hours' ? 'selected' : ''}>小时</option>
                  <option value="minutes" ${dispUnit === 'minutes' ? 'selected' : ''}>分钟</option>
                </select>
                <span class="muted">自动推送一次（最少 15 分钟）</span>
              `;
            })()}
          </div>
          <label class="switch-row" style="margin-bottom:4px;">
            <input type="checkbox" id="g-mail-en" ${p.notifyEmailEnabled ? 'checked' : ''} />
            <span>同时启用 Google 免费邮件告警：</span>
          </label>
          <input type="email" id="g-mail-to" class="inp" placeholder="接收告警邮箱" value="${escapeHtml(
            defaultNotifyEmail === '***' ? '' : defaultNotifyEmail
          )}" style="width:100%;" />
        </div>

        <div class="sub-card">
          <div class="sub-title" style="display:flex;justify-content:space-between;align-items:center;">
            <span>3. 100% 满池基准 ($) 与防漂移锁定</span>
            <button class="btn btn-xs btn-primary" data-action="calib-pool-baseline" data-bucket="all" ${
              uiState.busy ? 'disabled' : ''
            }>🔒 一键精准校准</button>
          </div>
          <label class="switch-row">
            <input type="checkbox" id="g-lock-base" ${
              p.lockedBaselines && (p.lockedBaselines['gemini-5h'] || p.lockedBaselines['gemini-weekly'])
                ? 'checked'
                : ''
            } />
            <span>锁定已校准的满池基准（未消耗过的池会自动保持待校准）</span>
          </label>
          <input type="checkbox" id="g-auto-base" ${p.autoCalibrateBaseline ? 'checked' : ''} style="display:none;" />
          <div class="field-row">
            <span>Gemini 5h $</span>
            <input type="number" id="g-b-g5" min="10" value="${p.gemini5hPool100Usd}" class="inp" style="width:76px;" />
            <span>周 $</span>
            <input type="number" id="g-b-gw" min="20" value="${p.geminiWeeklyPool100Usd}" class="inp" style="width:76px;" />
          </div>
          <div class="field-row">
            <span>Claude 5h $</span>
            <input type="number" id="g-b-p5" min="5" value="${p.p35hPool100Usd}" class="inp" style="width:76px;" />
            <span>周 $</span>
            <input type="number" id="g-b-pw" min="10" value="${p.p3WeeklyPool100Usd}" class="inp" style="width:76px;" />
          </div>
          <div class="field-row">
            <span>隐形缺口红线: 超</span>
            <input type="number" id="g-ghost-th" min="1" max="90" value="${p.ghostAlertThresholdPct}" class="inp inp-num" />% 且 ≥ $
            <input type="number" id="g-ghost-usd" min="0.5" step="0.5" value="${p.ghostAlertMinUsd}" class="inp inp-num" />
          </div>
        </div>

        <div class="sub-card">
          <div class="sub-title">4. 免熔断白名单 &amp; 版本门禁</div>
          <div class="chk-list">${
            knownEmails.length > 0
              ? knownEmails
                  .map(
                    (em) => `<label class="chk-pill"><input type="checkbox" class="chk-exempt-email" value="${escapeHtml(
                      em
                    )}" ${exemptSet.has(em) ? 'checked' : ''} /><span>${escapeHtml(resolveNickname(em))}</span></label>`
                  )
                  .join('')
              : '<span class="muted">暂无成员</span>'
          }</div>
          <input type="hidden" id="g-extra-exempt" value="" />
          <div class="field-row" style="margin-top:10px;">
            <span>最低客户端版本:</span>
            <input type="text" id="g-min-ver" class="inp" placeholder="如 4.4.3" value="${escapeHtml(
              p.minClientVersion || ''
            )}" style="width:95px;" />
            <button class="btn btn-xs" data-action="fill-cur-ver" data-ver="${escapeHtml(
              state.clientVersion || '5.2.0'
            )}">填 v${escapeHtml(state.clientVersion || '5.2.0')}</button>
          </div>
          <input type="hidden" id="g-interval" value="${p.collectionIntervalMinutes || 5}" />
          <input type="checkbox" id="g-paused" ${p.collectionPaused ? 'checked' : ''} style="display:none;" />
          <input type="checkbox" id="g-req-email" ${p.requireEmailBinding ? 'checked' : ''} style="display:none;" />
          <input type="hidden" id="g-unbound-usd" value="${p.unboundBufferUsd ?? 1.5}" />
          <div class="admin-key-box">
            <span class="muted">管理员口令:</span>
            <code>${uiState.showAdminKeyPlain ? escapeHtml(state.self.adminKeyPreview) : 'adm_••••••••'}</code>
            <button class="btn btn-xs btn-ghost" data-action="toggle-admin-key-plain">${
              uiState.showAdminKeyPlain ? '隐藏' : '显示'
            }</button>
            <button class="btn btn-xs btn-ghost" data-action="copy-admin-key">复制</button>
          </div>
        </div>
      </div>
      <div style="margin-top:12px;display:flex;gap:10px;align-items:center;">
        <button class="btn btn-primary btn-sm" data-action="save-policy" ${uiState.busy ? 'disabled' : ''}>💾 保存并同步全组策略</button>
        ${p.updatedAt ? `<span class="muted">上次保存: ${escapeHtml(fmtLocalTime(p.updatedAt))}</span>` : ''}
      </div>
    </section>
  `;
}

function renderDeployDrawer() {
  if (uiState.activeDrawer !== 'deploy' || !state) return '';
  const sync = state.sync || {};
  const p = state.policy || {};
  const isAdmin = Boolean(state.self && state.self.isAdmin);
  // 已接入家庭组的普通成员不展示部署设置页（仅管理员可见）
  if (!isAdmin && sync.configured) return '';
  const latestCloudOta = (state.ota && state.ota.cloudLatest) || null;
  const otaNeedsPush = Boolean(
    isAdmin && sync.configured && (!latestCloudOta || cmpVer(state.clientVersion || '5.2.0', latestCloudOta.version) > 0)
  );
  const ownerEmailPrefill = state.self.memberEmail || state.self.emailCandidate || '';

  const cloudSetupCardHtml = `
    <div class="sub-card">
      <div class="sub-title">${
        !sync.configured ? '1. 部署您的免费 Google Drive 云端并创建家庭组' : '2. Google Drive 云同步与管理员备份'
      }</div>
      ${
        !sync.configured
          ? `<div class="muted" style="margin-bottom:8px;font-size:12px;line-height:1.55;">
              ① 点击下方 <b>「📋 复制云端脚本」</b>，打开 <b>script.google.com</b> 新建项目粘贴代码，右上角点 <b>「部署 → 新建部署 → 类型选 Web 应用」</b>（执行身份选<b>“我”</b>，谁可以访问选<b>“所有人”</b>）；<br/>
              ② 将部署生成的 Web 应用网址粘贴到下方，并确认您的管理员 Google 邮箱（须与部署该脚本的 Google 账号一致）：
            </div>`
          : ''
      }
      <div class="form-grid">
        <input type="text" id="inp-endpoint" class="inp" placeholder="粘贴 Google Apps Script Web 应用网址 (https://script.google.com/macros/s/.../exec)" value="${escapeHtml(
          sync.endpointUrl || ''
        )}" />
        ${
          !sync.configured || !state.self.emailConfirmed
            ? `<input type="email" id="inp-owner-email" class="inp" placeholder="家庭组管理员 Google 邮箱 (如 xxx@gmail.com，自动设为 #1 席位)" value="${escapeHtml(
                ownerEmailPrefill
              )}" />`
            : ''
        }
        <input type="text" id="inp-key" class="inp" placeholder="家庭组管理通道密钥 (familyKey，已自动随机生成)" value="${escapeHtml(
          sync.familyKey || ''
        )}" />
        <input type="text" id="inp-cli-path" class="inp" placeholder="可选：本机 agy CLI 路径（留空自动搜索）" value="${escapeHtml(
          state.quotaCliPath || ''
        )}" />
        ${
          !sync.configured
            ? `<input type="text" id="inp-bootstrap-secret" class="inp" placeholder="可选：仅手动复制 GitHub 原始脚本时填入 setupAdmin() 生成的 SETUP-... 口令（点下方按钮复制则免填）" style="grid-column:1 / -1;" />`
            : ''
        }
      </div>
      ${
        isAdmin
          ? `<label class="switch-row" style="margin-top:8px;">
              <input type="checkbox" id="inp-allow-member-cli" ${p.allowMemberCliQuotaFallback ? 'checked' : ''} />
              <span><b>允许已核验家庭号成员的 <code>agy</code> CLI 辅助补采官方余量</b> <span class="muted">（仅当管理员电脑超 15 分钟无 CLI 读数时生效）</span></span>
            </label>
            <label class="switch-row" style="margin-top:6px;">
              <input type="checkbox" id="inp-privacy-hash-mode" ${p.privacyHashMode ? 'checked' : ''} />
              <span><b>🔒 零明文隐私模式（适配陌生人共享组）</b> <span class="muted">（成员不向云端上传真实邮箱与电脑名，花名册邮箱留空即可创建哈希席位）</span></span>
            </label>
            <label class="switch-row" style="margin-top:6px;">
              <input type="checkbox" id="inp-hosted-verified-only" ${p.hostedClientMode === 'verified_only' ? 'checked' : ''} />
              <span><b>第三方套壳（Orca / T3 Code / ACP）仅计入已核验同号槽位</b> <span class="muted">（默认不勾 = 全部计入防换壳漏算）</span></span>
            </label>`
          : ''
      }
      ${
        isAdmin && (!state.self || !state.self.agyCliStatus || !state.self.agyCliStatus.available)
          ? `<div class="muted" style="margin-top:6px;padding:7px 9px;border-radius:8px;background:rgba(59,130,246,0.07);border:1px solid rgba(59,130,246,0.2);font-size:11.5px;line-height:1.55;">
              💡 <b>建议管理员安装一次官方 <code>agy</code> CLI（普通成员无需安装）：</b>桌面版 App 默认不含命令行（不装也可正常统计每人 Token 与金额）。在管理员任一电脑终端执行下方官方命令并运行一次 <code>agy</code> 登录同账号，即可后台自动同步官方精确剩余 <code>%</code> 与重置倒计时：<br/>
              · Windows PowerShell：<code>irm https://antigravity.google/cli/install.ps1 | iex</code><br/>
              · macOS / Linux：<code>curl -fsSL https://antigravity.google/cli/install.sh | bash</code>
            </div>`
          : ''
      }
      <div style="margin-top:9px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary btn-xs" data-action="save-sync" ${uiState.busy ? 'disabled' : ''}>${
          !sync.configured ? '💾 保存并创建家庭组' : '💾 保存配置'
        }</button>
        <button class="btn btn-xs ${
          sync.configured && Number(sync.serverVersion || 0) > 0 && Number(sync.serverVersion || 0) < 5.3
            ? 'btn-warn-outline'
            : ''
        }" data-action="copy-gas">📋 复制云端脚本 (v5.3 隐私席位加固版)</button>
        <button class="btn btn-xs btn-link" data-action="open-gas-site">script.google.com ↗</button>
        ${
          sync.configured && Number(sync.serverVersion || 0) > 0 && Number(sync.serverVersion || 0) < 5.3
            ? `<span class="mini-tag tag-warn">云端当前 v${escapeHtml(
                sync.serverVersion
              )} · 建议粘贴更新至 v5.3 启用零明文隐私席位与预绑定平滑接管</span>`
            : sync.configured && Number(sync.serverVersion || 0) >= 5.3
            ? '<span class="mini-tag tag-ok">✓ 云端 v5.3 已生效</span>'
            : ''
        }
        ${
          isAdmin && state.self && state.self.agyCliStatus && state.self.agyCliStatus.available
            ? '<span class="mini-tag tag-ok">✓ 本机 agy CLI 已就绪</span>'
            : ''
        }
      </div>
      ${
        isAdmin && sync.configured
          ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--bd-1);display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              <button class="btn btn-xs" data-action="open-export-recovery-modal" title="设置加密口令并使用 AES-256-GCM 导出管理员恢复码 (AGYADM2-...)" ${
                uiState.busy ? 'disabled' : ''
              }>🔑 导出加密恢复码</button>
              <button class="btn btn-xs btn-ghost txt-danger" data-action="leave-family-group-admin" ${
                uiState.busy ? 'disabled' : ''
              }>🚪 断开/重置本机家庭组</button>
            </div>`
          : ''
      }
    </div>
  `;

  const up = state.upstream || null;
  const upstreamConfigRowHtml =
    isAdmin && (!up || !up.locked)
      ? `<div style="margin-top:10px;padding-top:9px;border-top:1px dashed var(--bd-1);">
          <div class="muted" style="font-size:11.5px;margin-bottom:5px;">GitHub 官方版本检查源（自动读取最新 Release 标签并校验项目官方离线 Ed25519 发布签名）：</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <input type="text" id="inp-upstream-repo" class="inp" placeholder="填写 GitHub 仓库 (如 owner/repo)" value="${escapeHtml(
              (up && up.rawInput) || ''
            )}" style="flex:1;min-width:170px;" />
            <button class="btn btn-xs" data-action="save-upstream" ${uiState.busy ? 'disabled' : ''}>保存源</button>
            <button class="btn btn-xs" data-action="check-upstream" ${uiState.busy ? 'disabled' : ''}>检查更新</button>
          </div>
        </div>`
      : '';

  const otaAndBundleCardHtml = isAdmin
    ? `<div class="sub-card" style="${!sync.configured ? 'opacity:0.75;' : ''}">
        <div class="sub-title">${
          !sync.configured ? '2. 创建完成后：发配对码邀请成员 &amp; 官方签名同步' : '1. 官方签名版本同步 &amp; 通用安装包'
        }</div>
        <div class="muted" style="margin-bottom:8px;">${
          !sync.configured
            ? '完成左侧 Google Drive 网址保存后，即可前往「👥 成员」添加家庭成员并复制一次性 AGYCAR-... 配对码发给对方。'
            : '新成员直接安装通用版并在「👥 成员」复制一次性 <code>AGYCAR-...</code> 配对码即可接入；点击下方按钮可将经项目官方发布密钥签名的版本同步至本组云端（任何本地非官方改动均无法下发）。'
        }</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-sm ${
            !sync.configured ? '' : otaNeedsPush ? 'btn-primary' : 'btn-accent'
          }" data-action="publish-ota" ${!sync.configured || uiState.busy ? 'disabled' : ''}>${
            !sync.configured
              ? '⏳ 待完成左侧云端创建后激活'
              : otaNeedsPush
              ? `🚀 同步官方签名更新 (v${escapeHtml(state.clientVersion)})`
              : `⚡ 本组云端已最新 (v${escapeHtml(latestCloudOta ? latestCloudOta.version : state.clientVersion)})`
          }</button>
        </div>
        ${upstreamConfigRowHtml}
      </div>`
    : '';

  return `
    <section class="drawer">
      <div class="drawer-header">
        <b>${!sync.configured ? '🔑 创建家庭组向导（部署您自己的 Google Drive 云端）' : '⚙️ 部署设置（官方签名更新与云端同步）'}</b>
        <div style="display:flex;gap:10px;align-items:center;">
          ${
            isAdmin && !sync.configured
              ? `<button class="btn btn-back-prominent" data-action="reset-onboarding-role" ${
                  uiState.busy ? 'disabled' : ''
                }>⬅ 点错了？返回改用成员配对码加入</button>`
              : ''
          }
          <button class="btn btn-xs btn-ghost" data-action="close-drawer">收起 ✕</button>
        </div>
      </div>
      <div class="two-col-grid">
        ${!sync.configured ? cloudSetupCardHtml + otaAndBundleCardHtml : otaAndBundleCardHtml + cloudSetupCardHtml}
      </div>
    </section>
  `;
}

function renderOnboardingHero() {
  if (!state || !state.self || !state.self.needsOnboarding) return '';
  return `
    <section class="onboard-hero">
      <div class="onboard-head">
        <div>
          <div class="onboard-title">✨ 欢迎使用 AGY 家庭用量面板 — 请选择您的使用身份</div>
          <div class="muted" style="font-size:12px;">家庭组管理员与成员安装同一份开源通用插件包，首次打开只需选择一次角色，各家庭组数据独立保存在各自的 Google Drive 中。</div>
        </div>
      </div>
      <div class="onboard-grid">
        <div class="onboard-card onboard-card-member">
          <div class="onboard-card-head">
            <span class="onboard-role-title">🔗 我是成员 · 加入家庭组</span>
            <span class="mini-tag tag-blue">成员一键接入</span>
          </div>
          <div class="onboard-desc">粘贴家庭组管理员发给您的 <code>AGYCAR-...</code> 一次性配对码即可接入。<br/><span class="muted" style="font-size:11.5px;">隐私与更新说明：仅统计配对入组起新产生的模型 Token 计数（不回传本机历史旧日志），并上报绑定邮箱、主机名、系统平台与匿名设备标识（不含对话正文或 OAuth 令牌），自动接收经项目官方发布公钥 (<code>Ed25519</code>) 验签的版本更新，加入后可随时在「👥 成员」断开退出。</span></div>
          <div class="onboard-input-row">
            <input type="text" id="inp-onboard-token" class="inp" placeholder="在此粘贴 AGYCAR-... 一次性配对码" style="flex:1;min-width:190px;font-family:ui-monospace,Consolas,monospace;" />
            <button class="btn btn-sm btn-primary" data-action="submit-pair-token" ${
              uiState.busy ? 'disabled' : ''
            }>🔗 加入家庭组</button>
          </div>
        </div>

        <div class="onboard-card onboard-card-owner">
          <div class="onboard-card-head">
            <span class="onboard-role-title">🔑 我是管理员 · 创建家庭组</span>
            <span class="admin-tag">家庭组管理员</span>
          </div>
          <div class="onboard-desc">我是 Google One 家庭组管理员，准备在自己的免费 Google Drive 部署独立云端存储，并为最多 6 名家庭组成员生成一次性配对码。</div>
          <div class="onboard-input-row" style="margin-top:auto;">
            <button class="btn btn-sm" data-action="init-owner-role" ${
              uiState.busy ? 'disabled' : ''
            }>🛠️ 创建家庭组并配置 Google Drive →</button>
            <button class="btn btn-xs btn-ghost" data-action="toggle-restore-admin">📥 恢复已有管理员密钥</button>
          </div>
          ${
            uiState.showRestoreAdmin
              ? `<div class="onboard-input-row" style="margin-top:4px;">
                  <input type="text" id="inp-restore-recovery" class="inp" placeholder="粘贴恢复码 (AGYADM2-... 或旧版 AGYADM-...)" style="flex:1;min-width:170px;font-family:ui-monospace,Consolas,monospace;" />
                  <input type="password" id="inp-restore-passphrase" class="inp" placeholder="加密口令 (AGYADM2 必填 >=8位)" style="width:175px;" />
                  <button class="btn btn-xs btn-primary" data-action="submit-restore-admin" ${
                    uiState.busy ? 'disabled' : ''
                  }>解密并恢复</button>
                </div>`
              : ''
          }
        </div>
      </div>
    </section>
  `;
}

function renderRecoveryPassModal() {
  if (!uiState.showExportRecoveryModal || !state) return '';
  return `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-title">🔑 导出口令加密的管理员恢复码</div>
        <div class="modal-hint">请设置至少 <b>8 位</b> 加密口令。插件将使用 <code>AES-256-GCM + scrypt</code> 加密您的管理员口令与家庭组中转签名私钥（恢复时必须输入同一口令）：</div>
        <input type="password" id="inp-export-rec-pass1" class="inp modal-inp" placeholder="设置恢复码加密口令 (至少 8 位)" />
        <input type="password" id="inp-export-rec-pass2" class="inp modal-inp" placeholder="再次输入加密口令确认" />
        <div class="modal-actions">
          <button class="btn btn-sm btn-ghost" data-action="close-export-recovery-modal">取消</button>
          <button class="btn btn-sm btn-primary" data-action="confirm-export-recovery" ${uiState.busy ? 'disabled' : ''}>加密并复制恢复码</button>
        </div>
      </div>
    </div>
  `;
}

function renderAdminLeaveModal() {
  if (!uiState.showAdminLeaveModal || !state) return '';
  return `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-title">🚪 断开/重置管理员设备（零明文加密备份）</div>
        <div class="modal-hint">为防止管理员密钥明文落盘，请设置至少 <b>8 位</b> 加密口令以生成 <code>AES-256-GCM</code> 本地加密备份（保存在 <code>.gemini/family-usage-admin-backup/*.enc.json</code>，自动保留最近 5 份 / 90 天）；若您已自行保存 <code>AGYADM2-...</code> 恢复码，也可勾选下方跳过本地备份：</div>
        <input type="password" id="inp-leave-bak-pass1" class="inp modal-inp" placeholder="设置本地备份加密口令 (至少 8 位)" />
        <input type="password" id="inp-leave-bak-pass2" class="inp modal-inp" placeholder="再次输入加密口令确认" />
        <label style="display:flex;align-items:center;gap:6px;margin-top:6px;font-size:12px;cursor:pointer;" class="muted">
          <input type="checkbox" id="chk-leave-skip-backup" />
          <span>我已导出并妥善保存 <code>AGYADM2-...</code> 加密恢复码，无需生成本机备份</span>
        </label>
        <div class="modal-actions">
          <button class="btn btn-sm btn-ghost" data-action="close-admin-leave-modal">取消</button>
          <button class="btn btn-sm btn-primary" data-action="confirm-admin-leave" ${uiState.busy ? 'disabled' : ''}>确认断开并清空本机历史</button>
        </div>
      </div>
    </div>
  `;
}

function renderConfirmModal() {
  if (!uiState.confirmModal) return '';
  const m = uiState.confirmModal;
  return `
    <div class="modal-backdrop">
      <div class="modal-card" style="max-width:440px;">
        <div class="modal-title">${escapeHtml(m.title)}</div>
        <div class="modal-hint" style="white-space:pre-line;line-height:1.6;">${escapeHtml(m.message)}</div>
        <div class="modal-actions">
          <button class="btn btn-sm btn-ghost" data-action="cancel-app-modal">${escapeHtml(m.cancelText || '取消')}</button>
          <button class="btn btn-sm ${m.danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-app-modal">${escapeHtml(
            m.confirmText || '确认'
          )}</button>
        </div>
      </div>
    </div>
  `;
}

function renderBindModal() {
  if (!uiState.showBindModal || !state) return '';
  const isOwner = Boolean(state.self && state.self.isAdmin);
  const isPrivMember = Boolean(!isOwner && state.self && state.self.isPrivacySeat);
  const prefill = isOwner
    ? state.self.memberEmail || state.self.emailCandidate || ''
    : isPrivMember
    ? ''
    : state.self.enrollCode || state.self.memberEmail || state.self.emailCandidate || '';
  return `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-title">${
          isOwner
            ? '🔑 绑定家庭组管理员 Google 邮箱'
            : isPrivMember
            ? '🔒 本机核验家庭号（零明文哈希 · 不上传邮箱）'
            : '🔑 加入家庭组 / 绑定成员身份'
        }</div>
        <div class="modal-hint">${
          isOwner
            ? '请输入您本人作为本家庭组管理员的 Google 邮箱（将设为花名册 #1 管理员席位）：'
            : isPrivMember
            ? `当前为<b>零明文隐私席位</b>${
                state.self.hasLocalEmailHash
                  ? `（本机已锁定指纹 <code>${escapeHtml(state.self.localEmailHashPrefix)}...</code>）`
                  : ''
              }。输入您的共享组 Google 邮箱仅在本机计算 <code>SHA-256</code> 用于切个人号自动免计，<b>邮箱明文绝不落盘到云端</b>（如需切换其他席位也可直接粘贴新的 <code>AGYCAR-...</code> 配对码）：`
            : '请粘贴管理员发给您的一次性配对码（<code>AGYCAR-...</code>）以加入家庭组：'
        }</div>
        <input type="text" id="inp-modal-bind" class="inp modal-inp" placeholder="${
          isOwner ? 'yourname@gmail.com' : isPrivMember ? '输入家庭号邮箱本地算哈希，或粘贴新 AGYCAR-...' : 'AGYCAR-...'
        }" value="${escapeHtml(prefill)}" />
        <div class="modal-actions">
          <button class="btn btn-sm btn-ghost" data-action="close-bind-modal">${
            state.self.emailConfirmed ? '取消' : '稍后'
          }</button>
          <button class="btn btn-sm btn-primary" data-action="confirm-bind" ${uiState.busy ? 'disabled' : ''}>${
            isOwner ? '确认绑定邮箱' : isPrivMember ? '本地计算哈希并锁定' : '确认绑定'
          }</button>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  if (!state) {
    root.innerHTML = `<div class="loading-box"><div class="spinner"></div><div>正在加载 AGY 家庭用量面板...</div></div>`;
    return;
  }

  const sync = state.sync || {};
  const p = state.policy || {};
  const b = state.buckets;
  const colorMap = getMemberColorMap();
  const activeRosterCount = (state.roster || []).filter((r) => r.active).length;
  const alertCount = (state.antiCheat && state.antiCheat.totalAlertCount) || 0;
  const asw = (state.self && state.self.accountSwitch) || null;

  const selfNick = state.self.emailConfirmed ? resolveNickname(state.self.memberEmail) : '未绑定身份';
  const identBtnHtml = state.self.emailConfirmed
    ? `<button class="ident-pill" data-action="open-bind-modal" title="${escapeHtml(state.self.memberEmail)}">
        <span>${escapeHtml(selfNick)}</span>
        ${state.self.isAdmin ? '<span class="admin-tag">管理员</span>' : ''}
        ${
          asw && asw.isNonFamilyExempt
            ? '<span class="mini-tag tag-warn">⏸️切号免计</span>'
            : asw && asw.status === 'verified'
            ? '<span class="mini-tag tag-ok">✓已核验</span>'
            : ''
        }
      </button>`
    : state.self.needsOnboarding
    ? `<button class="ident-pill ident-unlinked" data-action="focus-onboard-token">👋 请在下方选择身份</button>`
    : state.self.isAdmin
    ? `<button class="ident-pill ident-unlinked" data-action="focus-owner-setup">🔑 家庭组创建配置中</button>`
    : `<button class="ident-pill ident-unlinked" data-action="open-bind-modal">⚠️ 点击输入配对码</button>`;

  const modeShort =
    p.guardMode === 'auto_lock' ? '🛡️自动熔断' : p.guardMode === 'manual_lock' ? '🔒手动锁' : '🔔仅提醒';
  const syncDotHtml = sync.configured
    ? `<span class="sync-indicator">${uiState.bgSyncing ? '↻ 同步中' : '● 云端就绪'} · ${modeShort}</span>`
    : `<span class="sync-indicator">○ 本机模式</span>`;

  const nonFamilyBannerHtml =
    asw && asw.isNonFamilyExempt
      ? `<div class="alert alert-ok">⏸️ <b>当前处于非家庭账号 (${escapeHtml(
          asw.localMaskedAccount || '外部账号'
        )})</b>：新对话已自动免计入家庭账单且免受限额拦截（近7天已隔离 ${asw.excluded7dSteps} 步）。</div>`
      : '';
  const selfBlockedBanner =
    state.guardStatus && state.guardStatus.blocked
      ? `<div class="alert alert-err"><b>${escapeHtml(state.guardStatus.userMessage)}</b></div>`
      : '';
  const syncErrHtml = sync.lastSyncError
    ? `<div class="alert alert-err">⚠️ 同步提示：${escapeHtml(sync.lastSyncError)}</div>`
    : '';
  const legacyPlainCount = Number((state.self && state.self.isAdmin && state.adminInfo && state.adminInfo.legacyPlainBackupCount) || 0);
  const legacyPlainBannerHtml =
    legacyPlainCount > 0
      ? `<div class="alert alert-warn" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span>🔑 检测到本机 <code>~/.gemini/family-usage-admin-backup</code> 中存有 <b>${legacyPlainCount}</b> 份旧版明文备份 (<code>*.backup.json</code>)。建议先在「⚙️ 部署 → 🔑 导出加密恢复码」确认已保存新版加密恢复码后，自行转存或清理旧明文文件。</span>
          <button class="btn btn-xs" data-action="purge-legacy-plain-backups" ${uiState.busy ? 'disabled' : ''}>🧹 清理旧明文备份</button>
        </div>`
      : '';
  const hasGhUpdate = Boolean(state.self.isAdmin && state.upstream && state.upstream.hasUpdate);
  const saasUpdateBtnHtml = hasGhUpdate
    ? `<button class="saas-update-pill" data-action="pull-upstream-relay" title="检测到 GitHub 官方签名新版本 v${escapeHtml(
        state.upstream.remoteVersion
      )}，点击校验项目官方 Ed25519 发布签名后更新本机并同步给本组成员" ${uiState.busy ? 'disabled' : ''}>
        <span class="${uiState.updatingUpstream ? 'saas-spin-ring' : 'saas-red-dot'}"></span>
        <span>${
          uiState.updatingUpstream
            ? `更新 v${escapeHtml(state.upstream.remoteVersion)} 中...`
            : `v${escapeHtml(state.upstream.remoteVersion)} 待更新`
        }</span>
      </button>`
    : '';

  const fmtTabRem = (w) =>
    w && w.poolAudit && w.poolAudit.officialRemainingPct !== null
      ? `${Number(w.poolAudit.officialRemainingPct).toFixed(0)}%`
      : w.totals.usdText;

  let cardsHtml = '';
  if (uiState.poolView === '3p') {
    cardsHtml = renderWindowCard(b.p35h, true, colorMap) + renderWindowCard(b.p3Weekly, false, colorMap);
  } else {
    cardsHtml = renderWindowCard(b.gemini5h, true, colorMap) + renderWindowCard(b.geminiWeekly, false, colorMap);
  }

  const toastHtml = uiState.toast
    ? `<div class="toast toast-${uiState.toast.type}">${escapeHtml(uiState.toast.msg)}</div>`
    : '';

  root.innerHTML = `
    ${toastHtml}
    ${renderConfirmModal()}
    ${renderBindModal()}
    ${renderRecoveryPassModal()}
    ${renderAdminLeaveModal()}
    <header class="topbar">
      <div class="topbar-left">
        <div class="brand">AGY 家庭用量面板 <span class="ver">v${escapeHtml(state.clientVersion || '5.3.0')}</span></div>
        ${saasUpdateBtnHtml}
        ${identBtnHtml}
        ${syncDotHtml}
      </div>
      <div class="topbar-right">
        <nav class="nav-pills">
          <button class="nav-btn ${uiState.activeDrawer === 'roster' ? 'nav-active' : ''}" data-action="nav-drawer" data-drawer="roster">👥 成员 (${activeRosterCount}/6)</button>
          <button class="nav-btn ${uiState.activeDrawer === 'trends' ? 'nav-active' : ''}" data-action="nav-drawer" data-drawer="trends">📈 趋势</button>
          <button class="nav-btn ${uiState.activeDrawer === 'audit' ? 'nav-active' : ''}" data-action="nav-drawer" data-drawer="audit">🔍 审计${
    alertCount > 0 ? `<span class="alert-dot">${alertCount}</span>` : ''
  }</button>
          <button class="nav-btn ${uiState.activeDrawer === 'guard' ? 'nav-active' : ''}" data-action="nav-drawer" data-drawer="guard">🛡️ ${
    state.self.isAdmin ? '规则与推送' : '配额规则'
  }</button>
          ${
            state.self.isAdmin || (!sync.configured && !state.self.needsOnboarding)
              ? `<button class="nav-btn ${uiState.activeDrawer === 'deploy' ? 'nav-active' : ''}" data-action="nav-drawer" data-drawer="deploy">⚙️ 部署</button>`
              : ''
          }
        </nav>
        <button class="btn btn-sm btn-primary" data-action="refresh" ${uiState.busy ? 'disabled' : ''}>${
    uiState.busy ? '同步中...' : '🔄 同步'
  }</button>
      </div>
    </header>

    ${nonFamilyBannerHtml}
    ${selfBlockedBanner}
    ${syncErrHtml}
    ${legacyPlainBannerHtml}
    ${renderOnboardingHero()}
    ${renderRosterDrawer()}
    ${renderTrendsDrawer()}
    ${renderAuditDrawer()}
    ${renderGuardDrawer()}
    ${renderDeployDrawer()}

    <div class="toolbar-row">
      <div class="pool-tabs">
        <button class="pool-tab ${uiState.poolView === 'gemini' ? 'pool-tab-active' : ''}" data-action="set-pool" data-pool="gemini">
          <span class="pool-dot pool-dot-gem"></span>
          <span>Gemini 池</span>
          <span class="tab-rem">5h 剩 ${escapeHtml(fmtTabRem(b.gemini5h))} · 周 剩 ${escapeHtml(fmtTabRem(b.geminiWeekly))}</span>
        </button>
        <button class="pool-tab ${uiState.poolView === '3p' ? 'pool-tab-active' : ''}" data-action="set-pool" data-pool="3p">
          <span class="pool-dot pool-dot-3p"></span>
          <span>Claude 池</span>
          <span class="tab-rem">5h 剩 ${escapeHtml(fmtTabRem(b.p35h))} · 周 剩 ${escapeHtml(fmtTabRem(b.p3Weekly))}</span>
        </button>
      </div>

      <div class="metric-switch">
        <button class="seg-btn ${uiState.displayMetric === 'usd' ? 'seg-active' : ''}" data-action="set-metric" data-metric="usd">$ 等效金额</button>
        <button class="seg-btn ${uiState.displayMetric === 'tokens' ? 'seg-active' : ''}" data-action="set-metric" data-metric="tokens">Token量</button>
      </div>
    </div>

    <main class="cards-grid">
      ${cardsHtml}
    </main>
  `;
}

document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.getAttribute('data-action');

  if (action === 'confirm-app-modal') {
    closeAppConfirm(true);
    return;
  } else if (action === 'cancel-app-modal') {
    closeAppConfirm(false);
    return;
  }

  if (action === 'nav-drawer') {
    toggleDrawer(btn.getAttribute('data-drawer') || '');
  } else if (action === 'close-drawer') {
    uiState.activeDrawer = '';
    render();
  } else if (action === 'refresh') {
    await callTool('app_refresh_state', {
      fiveHourOffset: uiState.fiveHourOffset,
      weeklyOffset: uiState.weeklyOffset,
      displayMetric: uiState.displayMetric
    });
  } else if (action === 'push-briefing') {
    const inpUrl = document.getElementById('g-wh-url');
    const inpTg = document.getElementById('g-wh-tg');
    const liveUrl = inpUrl ? inpUrl.value.trim() : '';
    const liveTg = inpTg ? inpTg.value.trim() : '';
    const savedUrl = state?.policy?.webhookUrl || '';
    if (!liveUrl && (!savedUrl || savedUrl === '***') && !state?.policy?.webhookTelegramChatId) {
      uiState.activeDrawer = 'guard';
      render();
      setTimeout(() => document.getElementById('g-wh-url')?.focus(), 40);
      showToast('请先填写 Telegram Bot Token 和 chat_id，即可一键推送群简报', 'info');
      return;
    }
    const payload = {};
    if (liveUrl) payload.webhookUrl = liveUrl;
    if (inpTg) payload.webhookTelegramChatId = liveTg;
    await callTool('app_dispatch_action', { actionName: 'push_briefing', payload });
  } else if (action === 'set-pool') {
    uiState.poolView = btn.getAttribute('data-pool') || 'gemini';
    render();
  } else if (action === 'set-metric') {
    const nextMetric = btn.getAttribute('data-metric') === 'tokens' ? 'tokens' : 'usd';
    uiState.displayMetric = nextMetric;
    render();
    if (state && state.self && state.self.isAdmin) {
      callTool('app_update_policy', { displayMetric: nextMetric }, { silent: true });
    }
  } else if (action === 'set-trend-member') {
    uiState.trendMemberFilter = btn.getAttribute('data-member') || 'all';
    render();
  } else if (action === 'toggle-payload-audit') {
    uiState.showPayloadAudit = !uiState.showPayloadAudit;
    render();
  } else if (action === 'clear-audit-logs') {
    await callTool('app_clear_audit_logs', {});
  } else if (action === 'toggle-member-detail') {
    if (ev.target.closest('button')) return;
    const key = btn.getAttribute('data-exp');
    if (key) {
      uiState.expandedMembers[key] = !uiState.expandedMembers[key];
      render();
    }
  } else if (action === 'toggle-admin-unlock') {
    uiState.showAdminUnlock = !uiState.showAdminUnlock;
    render();
  } else if (action === 'toggle-admin-key-plain') {
    uiState.showAdminKeyPlain = !uiState.showAdminKeyPlain;
    render();
  } else if (action === 'copy-admin-key') {
    if (state?.self?.adminKeyPreview) copyTextSafe(state.self.adminKeyPreview);
  } else if (action === 'fill-cur-ver') {
    const inp = document.getElementById('g-min-ver');
    if (inp) inp.value = btn.getAttribute('data-ver') || '5.3.0';
  } else if (action === 'calib-pool-baseline') {
    const bucketId = btn.getAttribute('data-bucket') || 'all';
    await callTool('app_calibrate_pool_baselines', { bucketId });
  } else if (action === 'submit-admin-unlock') {
    const key = (document.getElementById('inp-unlock-admin-key')?.value || '').trim();
    if (!key) return showToast('请输入管理员口令', 'error');
    uiState.showAdminUnlock = false;
    await callTool('app_unlock_admin', { adminKey: key });
  } else if (action === 'add-roster') {
    const targetEmail = (document.getElementById('r-email')?.value || '').trim().toLowerCase();
    const targetDisplayName = (document.getElementById('r-name')?.value || '').trim();
    const capRaw = (document.getElementById('r-cap')?.value || '').trim();
    if (!targetEmail && !targetDisplayName) {
      document.getElementById('r-name')?.focus();
      return showToast('创建零明文隐私席位时请先填写席位昵称（如 2号席位）', 'error');
    }
    const customQuotaPct = capRaw === '' ? null : Math.min(100, Math.max(0, Number(capRaw)));
    await callTool('app_roster_upsert', {
      targetEmail,
      targetDisplayName,
      createPrivacySeat: !targetEmail,
      targetActive: true,
      customQuotaPct
    });
  } else if (action === 'reset-seat-hash') {
    await callTool('app_roster_upsert', {
      targetEmail: btn.getAttribute('data-email'),
      resetEmailHash: true,
      regenerateCode: true
    });
  } else if (action === 'toggle-hide-hostname') {
    await callTool('app_dispatch_action', {
      actionName: 'toggle_hide_hostname',
      payload: {}
    });
  } else if (action === 'save-member-cap') {
    const targetEmail = btn.getAttribute('data-email');
    const inpId = btn.getAttribute('data-inp');
    const rawVal = (document.getElementById(inpId)?.value || '').trim();
    const customQuotaPct = rawVal === '' ? null : Math.min(100, Math.max(0, Number(rawVal)));
    await callTool('app_roster_upsert', { targetEmail, customQuotaPct });
  } else if (action === 'toggle-member-lock') {
    await callTool('app_set_member_lock', {
      targetEmail: btn.getAttribute('data-email'),
      locked: btn.getAttribute('data-locked') === '1'
    });
  } else if (action === 'regen-code') {
    await callTool('app_roster_upsert', {
      targetEmail: btn.getAttribute('data-email'),
      regenerateCode: true
    });
  } else if (action === 'remove-roster') {
    const em = btn.getAttribute('data-email');
    const nm = btn.getAttribute('data-name') || em;
    const cdTip =
      '\n\n💡 Google 家庭组规则提醒：若您同时在 Google One 官方家庭组中移除成员，对方可能触发 Google 官方的 12 个月跨家庭组冷却期限制。';
    const ok = await askAppConfirm({
      title: '🗑️ 移除家庭组花名册成员',
      message: `确认从插件花名册移除「${nm}」吗？${cdTip}`,
      confirmText: '确认移除',
      danger: true
    });
    if (ok) {
      await callTool('app_roster_remove', { targetEmail: em });
    }
  } else if (action === 'toggle-revoke-device') {
    await callTool('app_set_device_revoked', {
      targetMemberId: btn.getAttribute('data-member'),
      targetDeviceSlug: btn.getAttribute('data-dev'),
      revoked: btn.getAttribute('data-rev') === '1'
    });
  } else if (action === 'purge-device') {
    await callTool('app_purge_device', {
      targetMemberId: btn.getAttribute('data-member'),
      targetDeviceSlug: btn.getAttribute('data-dev'),
      alsoClearUntagged: false
    });
  } else if (action === 'save-policy') {
    const checkedExempt = Array.from(document.querySelectorAll('.chk-exempt-email:checked')).map((el) =>
      el.value.trim().toLowerCase()
    );
    const selectedMode = document.querySelector('input[name="g-mode"]:checked')?.value || 'notify_only';
    const mailToVal = (document.getElementById('g-mail-to')?.value || '').trim();
    const whUrlVal = (document.getElementById('g-wh-url')?.value || '').trim();

    await callTool('app_dispatch_action', {
      actionName: 'update_policy_v45',
      payload: {
        guardMode: selectedMode,
        enableQuotaGuard: selectedMode === 'auto_lock',
        displayMetric: uiState.displayMetric,
        maxGemini5hPoolPct: Number(document.getElementById('g-max-g5')?.value ?? 25),
        maxGeminiWeeklyPoolPct: Number(document.getElementById('g-max-gw')?.value ?? 25),
        max3p5hPoolPct: Number(document.getElementById('g-max-p5')?.value ?? 25),
        max3pWeeklyPoolPct: Number(document.getElementById('g-max-pw')?.value ?? 25),
        reservePoolRemainingPct: Number(document.getElementById('g-reserve')?.value ?? 0),
        exemptEmails: checkedExempt,
        minClientVersion: (document.getElementById('g-min-ver')?.value || '').trim(),
        collectionIntervalMinutes: Number(document.getElementById('g-interval')?.value || 5),
        collectionPaused: Boolean(document.getElementById('g-paused')?.checked),
        requireEmailBinding: Boolean(document.getElementById('g-req-email')?.checked),
        unboundBufferUsd: Number(document.getElementById('g-unbound-usd')?.value ?? 1.5),
        lockAllBaselines: Boolean(document.getElementById('g-lock-base')?.checked),
        autoCalibrateBaseline: Boolean(document.getElementById('g-auto-base')?.checked),
        gemini5hPool100Usd: Number(document.getElementById('g-b-g5')?.value || 200),
        geminiWeeklyPool100Usd: Number(document.getElementById('g-b-gw')?.value || 800),
        p35hPool100Usd: Number(document.getElementById('g-b-p5')?.value || 50),
        p3WeeklyPool100Usd: Number(document.getElementById('g-b-pw')?.value || 100),
        ghostAlertThresholdPct: Number(document.getElementById('g-ghost-th')?.value || 8),
        ghostAlertMinUsd: Number(document.getElementById('g-ghost-usd')?.value || 4.0),
        notifyEmailEnabled: Boolean(document.getElementById('g-mail-en')?.checked),
        notifyEmailTo: mailToVal || undefined,
        webhookEnabled: Boolean(document.getElementById('g-wh-en')?.checked),
        webhookUrl: whUrlVal || undefined,
        webhookTelegramChatId: (document.getElementById('g-wh-tg')?.value || '').trim(),
        notifyOnQuotaReset: Boolean(document.getElementById('g-reset-notify')?.checked),
        autoBriefingEnabled: Boolean(document.getElementById('g-auto-brief')?.checked),
        autoBriefingIntervalMinutes: (() => {
          const v = Math.max(1, Number(document.getElementById('g-auto-brief-val')?.value || 3));
          const u = document.getElementById('g-auto-brief-unit')?.value || 'hours';
          return Math.max(15, Math.min(10080, Math.round(u === 'minutes' ? v : v * 60)));
        })()
      }
    });
  } else if (action === 'copy-gas') {
    if (state?.appsScriptCode) copyTextSafe(state.appsScriptCode);
  } else if (action === 'copy-text') {
    copyTextSafe(btn.getAttribute('data-text') || '');
  } else if (action === 'save-upstream') {
    const upstreamRepo = (document.getElementById('inp-upstream-repo')?.value || '').trim();
    await callTool('app_dispatch_action', {
      actionName: 'save_upstream_config',
      payload: { upstreamRepo }
    });
  } else if (action === 'check-upstream') {
    const upstreamRepo = document.getElementById('inp-upstream-repo')?.value;
    await callTool('app_dispatch_action', {
      actionName: 'check_upstream_ota',
      payload: upstreamRepo !== undefined ? { upstreamRepo: upstreamRepo.trim() } : {}
    });
  } else if (action === 'pull-upstream-local' || action === 'pull-upstream-relay') {
    const remoteVer = (state && state.upstream && state.upstream.remoteVersion) || '';
    const repoLabel = (state && state.upstream && state.upstream.displayLabel) || 'GitHub';
    if (action === 'pull-upstream-relay') {
      const ok = await askAppConfirm({
        title: `🔄 拉取 GitHub 官方签名版本 v${remoteVer}`,
        message: `即将从 ${repoLabel} 拉取 v${remoteVer} 并校验项目官方离线 Ed25519 发布签名，通过后更新本机并同步给本组所有成员。\n\n建议先在 GitHub 查看该版本的更新说明再继续。确认更新？`,
        confirmText: '确认更新并同步全组'
      });
      if (!ok) return;
    }
    const upstreamRepoEl = document.getElementById('inp-upstream-repo');
    const payload = { relayToFamily: action === 'pull-upstream-relay' };
    if (upstreamRepoEl && upstreamRepoEl.value.trim()) {
      payload.upstreamRepo = upstreamRepoEl.value.trim();
    }
    uiState.updatingUpstream = true;
    try {
      await callTool('app_dispatch_action', {
        actionName: 'pull_upstream_ota',
        payload
      });
    } finally {
      uiState.updatingUpstream = false;
      render();
    }
  } else if (action === 'open-gas-site') {
    try {
      const caps = app.getHostCapabilities();
      if (caps && caps.openLinks) await app.openLink({ url: 'https://script.google.com/' });
      else copyTextSafe('https://script.google.com/');
    } catch (_) {
      copyTextSafe('https://script.google.com/');
    }
  } else if (action === 'focus-onboard-token') {
    document.getElementById('inp-onboard-token')?.focus();
  } else if (action === 'focus-owner-setup') {
    if (!state?.sync?.configured) {
      uiState.activeDrawer = 'deploy';
      render();
      setTimeout(() => {
        const epEl = document.getElementById('inp-endpoint');
        const emEl = document.getElementById('inp-owner-email');
        if (epEl && !epEl.value.trim()) epEl.focus();
        else if (emEl) emEl.focus();
      }, 30);
    } else {
      uiState.showBindModal = true;
      render();
      setTimeout(() => document.getElementById('inp-modal-bind')?.focus(), 30);
    }
  } else if (action === 'submit-pair-token') {
    const tokenVal = (document.getElementById('inp-onboard-token')?.value || '').trim();
    if (!tokenVal) {
      document.getElementById('inp-onboard-token')?.focus();
      return showToast('请先粘贴管理员发给您的 AGYCAR-... 一次性配对码', 'error');
    }
    if (/^AGY-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(tokenVal) && !(state?.sync?.configured)) {
      return showToast('您粘贴的是短席位码，请让管理员在「👥 成员」点「📋 复制配对码」发给您以 AGYCAR- 开头的完整配对码', 'error');
    }
    if (!/AGYCAR-/i.test(tokenVal) && !(state?.sync?.configured)) {
      return showToast('配对码格式不正确，请粘贴以 AGYCAR- 开头的一次性配对码', 'error');
    }
    await callTool('app_dispatch_action', {
      actionName: 'pair_carpool_token',
      payload: { pairingToken: tokenVal }
    });
  } else if (action === 'leave-family-group') {
    const ok = await askAppConfirm({
      title: '🚪 退出当前家庭组',
      message:
        '确认退出当前家庭组并断开云端同步吗？\n\n退出后本机将停止向该家庭组上报数据，并清空本地保存的设备凭证、原绑定邮箱及旧组本地历史记录（防止加入其他家庭组时串入旧数据）。',
      confirmText: '确认退出并清理本机',
      danger: true
    });
    if (ok) {
      await callTool('app_dispatch_action', {
        actionName: 'leave_family_group',
        payload: { confirmAdminReset: false }
      });
    }
  } else if (action === 'leave-family-group-admin') {
    uiState.showAdminLeaveModal = true;
    render();
    setTimeout(() => document.getElementById('inp-leave-bak-pass1')?.focus(), 30);
  } else if (action === 'purge-legacy-plain-backups') {
    const plainFiles = Array.isArray(state?.adminInfo?.legacyPlainBackupFiles)
      ? state.adminInfo.legacyPlainBackupFiles
      : [];
    const plainCnt = plainFiles.length || Number(state?.adminInfo?.legacyPlainBackupCount || 0);
    const filesDetail = plainFiles.length
      ? `\n\n将安全擦除以下 ${plainFiles.length} 个旧版明文备份文件（涵盖本机备份目录内所有家庭组的旧明文 *.backup.json，现有的 *.enc.json 加密备份不受影响）：\n• ${plainFiles.join('\n• ')}`
      : `\n\n将安全擦除备份目录内的 ${plainCnt} 个旧版明文 *.backup.json 文件（现有的 *.enc.json 加密备份不受影响）。`;
    const ok = await askAppConfirm({
      title: '🧹 清理旧版明文备份文件',
      message: `确认已导出并妥善保存新版 AGYADM2-... 口令加密恢复码吗？${filesDetail}`,
      confirmText: '确认安全擦除',
      danger: true
    });
    if (ok) {
      await callTool('app_dispatch_action', {
        actionName: 'purge_legacy_plain_backups',
        payload: { confirmPurge: true, confirmedFiles: plainFiles }
      });
    }
  } else if (action === 'close-admin-leave-modal') {
    uiState.showAdminLeaveModal = false;
    render();
  } else if (action === 'confirm-admin-leave') {
    const skipBak = Boolean(document.getElementById('chk-leave-skip-backup')?.checked);
    const p1 = document.getElementById('inp-leave-bak-pass1')?.value || '';
    const p2 = document.getElementById('inp-leave-bak-pass2')?.value || '';
    if (!skipBak) {
      if (p1.length < 8) {
        document.getElementById('inp-leave-bak-pass1')?.focus();
        return showToast('请设置至少 8 位的本地备份加密口令，或勾选已自行保存恢复码', 'error');
      }
      if (p1 !== p2) {
        document.getElementById('inp-leave-bak-pass2')?.focus();
        return showToast('两次输入的备份加密口令不一致，请重新确认', 'error');
      }
    }
    uiState.showAdminLeaveModal = false;
    await callTool('app_dispatch_action', {
      actionName: 'leave_family_group',
      payload: {
        confirmAdminReset: true,
        backupPassphrase: skipBak ? '' : p1,
        skipAutoBackup: skipBak
      }
    });
  } else if (action === 'open-export-recovery-modal') {
    uiState.showExportRecoveryModal = true;
    render();
    setTimeout(() => document.getElementById('inp-export-rec-pass1')?.focus(), 30);
  } else if (action === 'close-export-recovery-modal') {
    uiState.showExportRecoveryModal = false;
    render();
  } else if (action === 'confirm-export-recovery') {
    const p1 = document.getElementById('inp-export-rec-pass1')?.value || '';
    const p2 = document.getElementById('inp-export-rec-pass2')?.value || '';
    if (p1.length < 8) {
      document.getElementById('inp-export-rec-pass1')?.focus();
      return showToast('请设置至少 8 位的恢复码加密口令', 'error');
    }
    if (p1 !== p2) {
      document.getElementById('inp-export-rec-pass2')?.focus();
      return showToast('两次输入的加密口令不一致，请重新确认', 'error');
    }
    uiState.showExportRecoveryModal = false;
    const res = await callTool('app_dispatch_action', {
      actionName: 'export_admin_recovery',
      payload: { passphrase: p1 }
    });
    if (res && res.recoveryCode) {
      copyTextSafe(res.recoveryCode);
      showToast('🔑 已生成并复制 AES-256-GCM 口令加密恢复码 (AGYADM2-...)，请与口令妥善保存！', 'success');
    }
  } else if (action === 'toggle-restore-admin') {
    uiState.showRestoreAdmin = !uiState.showRestoreAdmin;
    render();
    if (uiState.showRestoreAdmin) {
      setTimeout(() => document.getElementById('inp-restore-recovery')?.focus(), 30);
    }
  } else if (action === 'submit-restore-admin') {
    const recVal = (document.getElementById('inp-restore-recovery')?.value || '').trim();
    const passVal = document.getElementById('inp-restore-passphrase')?.value || '';
    if (!recVal) return showToast('请粘贴 AGYADM2-...（或旧版 AGYADM-...）恢复码', 'error');
    const isLegacyUnencrypted = /^AGYADM-[A-Za-z0-9_-]{16,}$/.test(recVal);
    if (!isLegacyUnencrypted && passVal.length < 8) {
      document.getElementById('inp-restore-passphrase')?.focus();
      return showToast('请输入至少 8 位的恢复码加密口令', 'error');
    }
    await callTool('app_dispatch_action', {
      actionName: 'restore_admin_recovery',
      payload: { recoveryCode: recVal, passphrase: passVal }
    });
  } else if (action === 'init-owner-role') {
    await callTool('app_dispatch_action', {
      actionName: 'init_owner_role',
      payload: {}
    });
  } else if (action === 'reset-onboarding-role') {
    await callTool('app_dispatch_action', {
      actionName: 'reset_onboarding_role',
      payload: {}
    });
  } else if (action === 'open-bind-modal') {
    uiState.showBindModal = true;
    render();
    setTimeout(() => document.getElementById('inp-modal-bind')?.focus(), 30);
  } else if (action === 'close-bind-modal') {
    uiState.showBindModal = false;
    uiState.bindModalDismissed = true;
    render();
  } else if (action === 'confirm-bind') {
    const val = (document.getElementById('inp-modal-bind')?.value || '').trim();
    if (!val) return showToast('请输入配对码或邮箱', 'error');
    uiState.showBindModal = false;
    if (
      state &&
      state.self &&
      !state.self.isAdmin &&
      state.self.isPrivacySeat &&
      !/^AGYCAR-/i.test(val) &&
      val.includes('@')
    ) {
      await callTool('app_dispatch_action', {
        actionName: 'bind_local_privacy_email',
        payload: { email: val }
      });
    } else {
      await callTool('app_bind_identity', { codeOrEmail: val });
    }
  } else if (action === 'save-sync') {
    const endpointUrl = (document.getElementById('inp-endpoint')?.value || '').trim();
    const familyKey = (document.getElementById('inp-key')?.value || '').trim();
    const quotaCliPath = (document.getElementById('inp-cli-path')?.value || '').trim();
    const ownerEmailEl = document.getElementById('inp-owner-email');
    const upstreamEl = document.getElementById('inp-upstream-repo');
    const bootSecretEl = document.getElementById('inp-bootstrap-secret');
    const allowMemberCliEl = document.getElementById('inp-allow-member-cli');
    const privHashModeEl = document.getElementById('inp-privacy-hash-mode');
    const hostedVerOnlyEl = document.getElementById('inp-hosted-verified-only');
    if (state?.self?.isAdmin && !state?.sync?.configured && !endpointUrl) {
      document.getElementById('inp-endpoint')?.focus();
      return showToast('请先粘贴部署好的 Google Apps Script Web 应用网址', 'error');
    }
    if (ownerEmailEl && state?.self?.isAdmin && !state?.self?.emailConfirmed && !ownerEmailEl.value.trim()) {
      ownerEmailEl.focus();
      return showToast('请填写您本人的家庭组管理员 Google 邮箱（用于创建 #1 管理员席位）', 'error');
    }
    const payload = {
      endpointUrl,
      familyKey,
      quotaCliPath
    };
    if (ownerEmailEl && ownerEmailEl.value.trim()) {
      payload.ownerEmail = ownerEmailEl.value.trim();
    }
    if (upstreamEl) {
      payload.upstreamRepo = upstreamEl.value.trim();
    }
    if (bootSecretEl && bootSecretEl.value.trim()) {
      payload.bootstrapSecret = bootSecretEl.value.trim();
    }
    if (allowMemberCliEl) {
      payload.allowMemberCliQuotaFallback = Boolean(allowMemberCliEl.checked);
    }
    if (privHashModeEl) {
      payload.privacyHashMode = Boolean(privHashModeEl.checked);
    }
    if (hostedVerOnlyEl) {
      payload.hostedClientMode = hostedVerOnlyEl.checked ? 'verified_only' : 'trust_count';
    }
    await callTool('app_dispatch_action', {
      actionName: 'save_deploy_settings',
      payload
    });
  } else if (action === 'publish-ota') {
    await callTool('app_publish_ota', {});
  } else if (action === 'shift-period') {
    const win = btn.getAttribute('data-win');
    const delta = Number(btn.getAttribute('data-delta') || 0);
    if (win === 'fiveHour') uiState.fiveHourOffset = Math.min(0, uiState.fiveHourOffset + delta);
    else uiState.weeklyOffset = Math.min(0, uiState.weeklyOffset + delta);
    await callTool('app_fast_query', {
      fiveHourOffset: uiState.fiveHourOffset,
      weeklyOffset: uiState.weeklyOffset,
      displayMetric: uiState.displayMetric
    });
  } else if (action === 'reset-period') {
    const win = btn.getAttribute('data-win');
    if (win === 'fiveHour') uiState.fiveHourOffset = 0;
    else uiState.weeklyOffset = 0;
    await callTool('app_fast_query', {
      fiveHourOffset: uiState.fiveHourOffset,
      weeklyOffset: uiState.weeklyOffset,
      displayMetric: uiState.displayMetric
    });
  }
});

document.addEventListener('change', async (ev) => {
  if (ev.target && ev.target.id === 'r-strict') {
    await callTool('app_update_policy', { strictRosterOnly: Boolean(ev.target.checked) });
  } else if (ev.target && ev.target.name === 'g-mode') {
    document.querySelectorAll('.mode-card').forEach((el) => el.classList.remove('mode-active'));
    ev.target.closest('.mode-card')?.classList.add('mode-active');
  }
});

document.addEventListener('keydown', async (ev) => {
  if (ev.key === 'Escape' && uiState.confirmModal) {
    ev.preventDefault();
    closeAppConfirm(false);
  } else if (ev.key === 'Enter' && ev.target && ev.target.id === 'inp-modal-bind') {
    ev.preventDefault();
    document.querySelector('[data-action="confirm-bind"]')?.click();
  } else if (ev.key === 'Enter' && ev.target && ev.target.id === 'inp-onboard-token') {
    ev.preventDefault();
    document.querySelector('[data-action="submit-pair-token"]')?.click();
  }
});

app.ontoolinput = () => render();
app.ontoolresult = (result) => {
  const sc = result && result.structuredContent;
  if (sc && sc.state) {
    applyIncomingState(sc.state);
    render();
    if (sc.needsAppHydrate) {
      // open_family_usage 返回的是供大模型隔离脱敏后的视图，立即通过 app-only 通道毫秒级拉取完整 UI 状态
      callTool(
        'app_fast_query',
        {
          fiveHourOffset: uiState.fiveHourOffset,
          weeklyOffset: uiState.weeklyOffset,
          displayMetric: uiState.displayMetric
        },
        { silent: true }
      ).then(() => {
        render();
        if (
          sc.fromHotCache &&
          state &&
          state.sync &&
          state.sync.configured &&
          Date.now() - (state.sync.lastCloudSyncMs || 0) > 15000
        ) {
          silentRevalidateInBackground();
        }
      });
    } else if (
      sc.fromHotCache &&
      sc.state.sync &&
      sc.state.sync.configured &&
      Date.now() - (sc.state.sync.lastCloudSyncMs || 0) > 15000
    ) {
      silentRevalidateInBackground();
    }
  } else if (sc && sc.buckets) {
    applyIncomingState(sc);
    render();
  } else {
    render();
  }
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

(async () => {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
})();
