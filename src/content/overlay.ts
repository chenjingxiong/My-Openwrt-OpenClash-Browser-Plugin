// 内容脚本：在网页右上角以 Shadow DOM 展示当前页面的主连接与活动连接路由路径。
// - 挂载在 document.documentElement 并带 MutationObserver 守护，刷新/滚动不消失
// - 仅当用户右键选择「在此站点隐藏」或「全局隐藏」时隐藏（偏好持久化）
// - 浏览页面（滚动或点击页面内容）时，展开的列表自动收起为圆形图标
// - 点击某一条目时在悬浮窗旁弹出网页内 DIV 快捷规则窗（自适应内容大小，不开新窗口）
// - 所有网络请求均在后台 Service Worker 完成，初始化走 requestIdleCallback，不影响网页加载
import { buildRule, suggestRule, type SuggestType } from '../lib/clash/rules';
import type { PageRouteEntry, PageRouteSnapshot } from '../lib/clash/pageRoutes';
import { isValidRule } from '../lib/openclash/customRules';
import {
  overlayIconLabel,
  overlayIconSvg,
  type ApplyQuickRuleResponse,
  type OverlayRequest,
  type OverlayRoutesResponse,
  type OverlaySettingsBroadcast,
  type QuickDataResponse,
} from '../lib/overlayProtocol';
import type { OverlayPrefs, RuleMode } from '../lib/settings';
import { hostSuffixes } from '../lib/util';

const HOST_TAG = 'owp-route-overlay';
const RULE_TYPES: readonly { value: SuggestType; label: string }[] = [
  { value: 'DOMAIN-SUFFIX', label: '域名后缀 (DOMAIN-SUFFIX)' },
  { value: 'DOMAIN', label: '精确域名 (DOMAIN)' },
  { value: 'DOMAIN-KEYWORD', label: '关键字 (DOMAIN-KEYWORD)' },
  { value: 'IP-CIDR', label: 'IPv4 (IP-CIDR)' },
  { value: 'IP-CIDR6', label: 'IPv6 (IP-CIDR6)' },
];

if (window.top === window.self && (location.protocol === 'http:' || location.protocol === 'https:') && !document.documentElement.querySelector(HOST_TAG)) {
  initOverlay();
}

const STYLES = `
  :host {
    all: initial !important;
    position: fixed !important;
    top: 12px !important;
    right: 12px !important;
    z-index: 2147483647 !important;
    display: block !important;
    visibility: visible !important;
    opacity: 1 !important;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', Roboto, sans-serif !important;
    font-size: 12px !important;
    line-height: 1.4 !important;
    color: #0f172a !important;
    pointer-events: none !important;
    transform: none !important;
  }
  .wrap {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    pointer-events: none;
  }
  .orb {
    pointer-events: auto;
    width: 30px;
    height: 30px;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    color: #fff;
    background: var(--owp-color, #3b82f6);
    opacity: var(--owp-opacity, 0.45);
    box-shadow: 0 2px 10px rgba(15, 23, 42, 0.25);
    transition: opacity 0.18s ease, transform 0.18s ease, box-shadow 0.18s ease;
    padding: 0;
    margin: 0;
    font-weight: 700;
    font-size: 11px;
    user-select: none;
    outline: none;
    backdrop-filter: blur(4px);
  }
  .orb:hover {
    opacity: 0.96;
    transform: scale(1.08);
    box-shadow: 0 4px 16px rgba(15, 23, 42, 0.32);
  }
  .orb svg { width: 16px; height: 16px; display: block; }

  .panel, .popover, .ctx-menu {
    pointer-events: auto;
    background: rgba(255, 255, 255, 0.96);
    color: #0f172a;
    border: 1px solid rgba(15, 23, 42, 0.12);
    border-radius: 12px;
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.18), 0 2px 6px rgba(15, 23, 42, 0.08);
    backdrop-filter: blur(12px);
    overflow: hidden;
  }
  .panel {
    width: 320px;
    max-width: calc(100vw - 24px);
    max-height: min(65vh, 460px);
    display: flex;
    flex-direction: column;
    animation: owp-in 0.16s ease-out;
  }
  .ctx-menu {
    position: fixed;
    top: 46px;
    right: 12px;
    min-width: 170px;
    padding: 4px;
    border-radius: 10px;
    z-index: 2147483647;
    animation: owp-in 0.12s ease-out;
  }
  .ctx-item {
    display: block;
    width: 100%;
    text-align: left;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 12px;
    padding: 7px 10px;
    border-radius: 7px;
    cursor: pointer;
    white-space: nowrap;
  }
  .ctx-item:hover { background: rgba(59, 130, 246, 0.12); color: #2563eb; }
  .ctx-item.danger:hover { background: rgba(220, 38, 38, 0.12); color: #dc2626; }
  .ctx-sep { height: 1px; background: rgba(15, 23, 42, 0.08); margin: 4px 6px; }

  .popover {
    position: fixed;
    width: 344px;
    max-width: calc(100vw - 24px);
    max-height: calc(100vh - 24px);
    display: flex;
    flex-direction: column;
    z-index: 2147483647;
    animation: owp-in 0.14s ease-out;
  }
  .pop-body {
    padding: 10px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
    max-height: calc(100vh - 76px);
  }
  .field { display: flex; flex-direction: column; gap: 3px; }
  .field-label { font-size: 11px; color: #64748b; font-weight: 500; }
  .row { display: flex; align-items: center; gap: 6px; }
  .row.between { justify-content: space-between; }
  .grow { flex: 1; min-width: 0; }
  select, input[type='text'] {
    width: 100%;
    box-sizing: border-box;
    font: inherit;
    font-size: 12px;
    color: inherit;
    background: rgba(255, 255, 255, 0.9);
    border: 1px solid rgba(15, 23, 42, 0.16);
    border-radius: 7px;
    padding: 5px 8px;
    outline: none;
  }
  select:focus, input[type='text']:focus {
    border-color: #2563eb;
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.2);
  }
  .mono { font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 11.5px; }
  .target-list {
    max-height: 168px;
    overflow-y: auto;
    border: 1px solid rgba(15, 23, 42, 0.12);
    border-radius: 7px;
    background: rgba(248, 250, 252, 0.7);
  }
  .target-btn {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    width: 100%;
    border: 0;
    border-bottom: 1px solid rgba(15, 23, 42, 0.06);
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 11.5px;
    padding: 5px 8px;
    cursor: pointer;
    text-align: left;
  }
  .target-btn:last-child { border-bottom: 0; }
  .target-btn:hover { background: rgba(59, 130, 246, 0.08); }
  .target-btn.active { background: rgba(59, 130, 246, 0.16); color: #1d4ed8; font-weight: 600; }
  .target-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .target-meta { font-size: 10.5px; color: #64748b; white-space: nowrap; flex-shrink: 0; max-width: 140px; overflow: hidden; text-overflow: ellipsis; }
  .seg { display: inline-flex; border: 1px solid rgba(15, 23, 42, 0.14); border-radius: 7px; overflow: hidden; }
  .seg button { border: 0; background: transparent; color: #64748b; font: inherit; font-size: 11px; font-weight: 600; padding: 4px 8px; cursor: pointer; white-space: nowrap; }
  .seg button.active { background: rgba(59, 130, 246, 0.16); color: #1d4ed8; }
  .seg button:disabled { opacity: 0.45; cursor: not-allowed; }
  .primary-btn {
    border: 0;
    background: #2563eb;
    color: #fff;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    padding: 6px 12px;
    border-radius: 7px;
    cursor: pointer;
    white-space: nowrap;
  }
  .primary-btn:hover { background: #1d4ed8; }
  .primary-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .preview-line { font-size: 11px; color: #64748b; word-break: break-all; }
  .msg { font-size: 11.5px; padding: 6px 8px; border-radius: 7px; }
  .msg-ok { background: rgba(22, 163, 74, 0.14); color: #15803d; }
  .msg-err { background: rgba(220, 38, 38, 0.14); color: #b91c1c; }
  .hit-box {
    font-size: 11.5px;
    padding: 6px 8px;
    border-radius: 7px;
    background: rgba(15, 23, 42, 0.04);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  @media (prefers-color-scheme: dark) {
    .panel, .popover, .ctx-menu {
      background: rgba(15, 23, 42, 0.94);
      color: #e2e8f0;
      border-color: rgba(148, 163, 184, 0.22);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }
    .meta, .sub, .src, .field-label, .target-meta, .preview-line { color: #94a3b8; }
    .head, .ctx-sep { border-bottom-color: rgba(148, 163, 184, 0.16); background-color: transparent; }
    .ctx-sep { background: rgba(148, 163, 184, 0.16); }
    .item { border-bottom-color: rgba(148, 163, 184, 0.1); }
    .item:hover { background: rgba(148, 163, 184, 0.1); }
    .icon-btn { color: #cbd5e1; }
    .icon-btn:hover { background: rgba(148, 163, 184, 0.18); color: #fff; }
    .pill-unknown { background: rgba(148, 163, 184, 0.18); color: #cbd5e1; }
    .bar-bg { background: rgba(148, 163, 184, 0.18); }
    select, input[type='text'] { background: rgba(30, 41, 59, 0.9); border-color: rgba(148, 163, 184, 0.24); color: #e2e8f0; }
    .target-list { background: rgba(30, 41, 59, 0.6); border-color: rgba(148, 163, 184, 0.18); }
    .target-btn { border-bottom-color: rgba(148, 163, 184, 0.1); }
    .target-btn.active { background: rgba(96, 165, 250, 0.22); color: #93c5fd; }
    .seg { border-color: rgba(148, 163, 184, 0.22); }
    .seg button.active { background: rgba(96, 165, 250, 0.22); color: #93c5fd; }
    .hit-box { background: rgba(148, 163, 184, 0.1); }
    .msg-ok { background: rgba(74, 222, 128, 0.16); color: #4ade80; }
    .msg-err { background: rgba(248, 113, 113, 0.16); color: #fca5a5; }
  }
  @keyframes owp-in {
    from { opacity: 0; transform: translateY(-4px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px 7px;
    border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  }
  .head-left { display: flex; flex-direction: column; min-width: 0; }
  .title-row { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 12px; }
  .title-dot { width: 7px; height: 7px; border-radius: 999px; background: var(--owp-color, #3b82f6); flex-shrink: 0; }
  .meta { font-size: 11px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .head-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
  .icon-btn {
    border: 0;
    background: transparent;
    color: #475569;
    cursor: pointer;
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    line-height: 1;
    padding: 0;
  }
  .icon-btn:hover { background: rgba(15, 23, 42, 0.07); color: #0f172a; }
  .bar-bg { height: 2px; background: rgba(15, 23, 42, 0.06); width: 100%; overflow: hidden; }
  .bar-fill { height: 100%; background: var(--owp-color, #3b82f6); transform-origin: left center; transition: transform 0.25s linear; }
  .list { overflow-y: auto; max-height: calc(min(65vh, 460px) - 54px); padding: 2px 0; }
  .item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 10px;
    border-bottom: 1px solid rgba(15, 23, 42, 0.05);
    cursor: pointer;
    transition: background 0.12s ease;
  }
  .item:last-child { border-bottom: 0; }
  .item:hover { background: rgba(15, 23, 42, 0.04); }
  .item-main { border-left: 2px solid var(--owp-color, #3b82f6); padding-left: 8px; }
  .item-selected { background: rgba(59, 130, 246, 0.1) !important; }
  .left { display: flex; flex-direction: column; min-width: 0; flex: 1; }
  .host-row { display: flex; align-items: center; gap: 5px; min-width: 0; }
  .host { font-family: ui-monospace, 'Cascadia Code', Consolas, monospace; font-size: 11.5px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tag-main { font-size: 9.5px; font-weight: 700; padding: 0 4px; border-radius: 4px; background: rgba(59, 130, 246, 0.15); color: #2563eb; flex-shrink: 0; }
  .sub { font-size: 10.5px; color: #64748b; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .right { display: flex; align-items: center; gap: 4px; flex-shrink: 0; max-width: 146px; }
  .pill { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 118px; }
  .pill-direct { background: rgba(22, 163, 74, 0.15); color: #15803d; }
  .pill-proxy { background: rgba(37, 99, 235, 0.14); color: #1d4ed8; }
  .pill-reject { background: rgba(220, 38, 38, 0.15); color: #b91c1c; }
  .pill-unknown { background: rgba(100, 116, 139, 0.15); color: #475569; }
  @media (prefers-color-scheme: dark) {
    .tag-main { background: rgba(96, 165, 250, 0.22); color: #93c5fd; }
    .pill-direct { background: rgba(74, 222, 128, 0.18); color: #4ade80; }
    .pill-proxy { background: rgba(96, 165, 250, 0.2); color: #93c5fd; }
    .pill-reject { background: rgba(248, 113, 113, 0.2); color: #fca5a5; }
  }
  .src { font-size: 9.5px; color: #94a3b8; flex-shrink: 0; }
  .empty { padding: 12px 10px; text-align: center; color: #64748b; font-size: 11.5px; }
  .hidden { display: none !important; }
`;

function collectResourceHosts(): string[] {
  const out = new Set<string>();
  try {
    const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    for (const e of entries) {
      if (!e.name) continue;
      try {
        const u = new URL(e.name);
        if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) out.add(u.hostname);
      } catch {
        // 忽略非法 URL
      }
    }
  } catch {
    // 忽略 performance API 不可用情况
  }
  return [...out].slice(0, 160);
}

function sendMsg<T>(msg: OverlayRequest): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp: T | undefined) => {
        if (chrome.runtime.lastError || !resp) return resolve(null);
        resolve(resp);
      });
    } catch {
      resolve(null);
    }
  });
}

function scheduleIdle(fn: () => void): void {
  const w = window as Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number };
  if (typeof w.requestIdleCallback === 'function') w.requestIdleCallback(fn, { timeout: 1200 });
  else window.setTimeout(fn, 250);
}

function sourceText(src: PageRouteEntry['source']): string {
  if (src === 'live') return '实时';
  if (src === 'recent') return '实测';
  if (src === 'rule') return '规则';
  return '';
}

function initOverlay(): void {
  let hostEl: HTMLElement | null = null;
  let shadow: ShadowRoot | null = null;
  let wrapEl: HTMLDivElement | null = null;
  let orbEl: HTMLButtonElement | null = null;
  let panelEl: HTMLDivElement | null = null;
  let barFillEl: HTMLDivElement | null = null;
  let ctxMenuEl: HTMLDivElement | null = null;
  let popoverEl: HTMLDivElement | null = null;

  let overlayPrefs: OverlayPrefs | null = null;
  let hidden = false;
  let routerName = '';
  let lastError = '';
  let snapshot: PageRouteSnapshot | null = null;
  let expanded = false;
  let hovered = false;
  let tickTimer: number | null = null;
  let remainingMs = 0;
  let totalMs = 0;
  let lastTickAt = 0;
  let lastScrollY = window.scrollY;
  let popoverHost: string | null = null;
  let popoverTop = 12;
  let observerBound = false;

  function ensureMounted(): void {
    if (!overlayPrefs?.enabled || hidden) return;
    if (!hostEl) {
      hostEl = document.createElement(HOST_TAG);
      shadow = hostEl.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = STYLES;
      wrapEl = document.createElement('div');
      wrapEl.className = 'wrap';
      shadow.append(style, wrapEl);
    }
    // 挂在 documentElement（而非 body）上，降低 SPA 框架重渲染移除的风险
    if (!hostEl.isConnected) {
      document.documentElement.appendChild(hostEl);
    }
    if (!observerBound) {
      observerBound = true;
      const mo = new MutationObserver(() => {
        if (overlayPrefs?.enabled && !hidden && hostEl && !hostEl.isConnected) {
          document.documentElement.appendChild(hostEl);
        }
      });
      mo.observe(document.documentElement, { childList: true });
    }
  }

  function unmount(): void {
    stopCountdown();
    closeCtxMenu();
    closePopover();
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      shadow = null;
      wrapEl = null;
      orbEl = null;
      panelEl = null;
      barFillEl = null;
    }
  }

  function closeCtxMenu(): void {
    if (ctxMenuEl) {
      ctxMenuEl.remove();
      ctxMenuEl = null;
    }
  }

  function closePopover(): void {
    popoverHost = null;
    if (popoverEl) {
      popoverEl.remove();
      popoverEl = null;
    }
  }

  function collapseToOrb(): void {
    if (!expanded && !popoverEl && !ctxMenuEl) return;
    stopCountdown();
    closeCtxMenu();
    closePopover();
    expanded = false;
    render();
  }

  function applyOrbVisuals(): void {
    if (!hostEl || !overlayPrefs) return;
    hostEl.style.setProperty('--owp-color', overlayPrefs.color);
    hostEl.style.setProperty('--owp-opacity', String(overlayPrefs.opacity));
    if (!orbEl) return;
    const svg = overlayIconSvg(overlayPrefs.icon);
    if (svg) {
      orbEl.innerHTML = svg;
    } else {
      const s = snapshot?.summary;
      orbEl.textContent = overlayIconLabel(overlayPrefs.icon, overlayPrefs.customIcon, s?.proxy, Boolean(s && s.proxy === 0 && s.direct > 0));
    }
    const s = snapshot?.summary;
    orbEl.title = s
      ? `网络路由（${routerName || '默认路由器'}）· 代理 ${s.proxy} / 直连 ${s.direct}${s.reject ? ` / 拦截 ${s.reject}` : ''} — 点击展开，右键隐藏`
      : lastError
        ? `网络路由：${lastError}（点击重试，右键隐藏）`
        : '网络路由 — 点击展开，右键隐藏';
  }

  function stopCountdown(): void {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function updateProgressBar(): void {
    if (!barFillEl) return;
    const ratio = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
    barFillEl.style.transform = `scaleX(${ratio})`;
  }

  function startCountdown(seconds: number): void {
    stopCountdown();
    if (seconds <= 0) {
      totalMs = 0;
      remainingMs = 0;
      expanded = false;
      render();
      return;
    }
    totalMs = seconds * 1000;
    remainingMs = totalMs;
    lastTickAt = Date.now();
    updateProgressBar();
    tickTimer = window.setInterval(() => {
      if (!expanded || popoverEl || ctxMenuEl) return;
      const now = Date.now();
      const delta = now - lastTickAt;
      lastTickAt = now;
      if (hovered) return;
      remainingMs -= delta;
      updateProgressBar();
      if (remainingMs <= 0) {
        stopCountdown();
        expanded = false;
        render();
      }
    }, 100);
  }

  function openCtxMenu(): void {
    closeCtxMenu();
    if (!shadow) return;
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';

    const addItem = (text: string, onClick: () => void, danger = false) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = danger ? 'ctx-item danger' : 'ctx-item';
      btn.textContent = text;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeCtxMenu();
        onClick();
      });
      menu.appendChild(btn);
    };
    const addSep = () => {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      menu.appendChild(sep);
    };

    addItem(expanded ? '收起为圆形图标' : '展开路由列表', () => {
      if (expanded) collapseToOrb();
      else {
        expanded = true;
        stopCountdown();
        render();
        void refresh(true, false);
      }
    });
    addSep();
    addItem('在此站点隐藏浮窗', () => {
      hidden = true;
      unmount();
      void sendMsg({ type: 'HIDE_OVERLAY', scope: 'site', host: location.hostname });
    }, true);
    addItem('全局隐藏浮窗', () => {
      if (overlayPrefs) overlayPrefs = { ...overlayPrefs, enabled: false };
      unmount();
      void sendMsg({ type: 'HIDE_OVERLAY', scope: 'global', host: location.hostname });
    }, true);
    addSep();
    addItem('浮窗设置', () => {
      void sendMsg({ type: 'OPEN_SETTINGS', hash: '#settings' });
    });

    shadow.appendChild(menu);
    ctxMenuEl = menu;
  }

  function positionPopover(): void {
    if (!popoverEl) return;
    const panelRect = panelEl?.getBoundingClientRect();
    const popW = 344;
    const rightGap = panelRect ? window.innerWidth - panelRect.left + 8 : 340;
    const clampedRight = rightGap + popW <= window.innerWidth - 12 ? rightGap : 12;
    popoverEl.style.right = `${Math.max(12, Math.round(clampedRight))}px`;
    const estH = popoverEl.getBoundingClientRect().height || 360;
    const maxTop = Math.max(12, window.innerHeight - estH - 12);
    popoverEl.style.top = `${Math.min(maxTop, Math.max(12, Math.round(popoverTop)))}px`;
  }

  async function openRulePopover(entry: PageRouteEntry, rowEl: HTMLElement): Promise<void> {
    if (!shadow) return;
    closeCtxMenu();
    closePopover();
    stopCountdown();
    popoverHost = entry.host;
    popoverTop = rowEl.getBoundingClientRect().top - 8;

    const pop = document.createElement('div');
    pop.className = 'popover';
    popoverEl = pop;

    const head = document.createElement('div');
    head.className = 'head';
    const headLeft = document.createElement('div');
    headLeft.className = 'head-left';
    const title = document.createElement('div');
    title.className = 'title-row';
    title.textContent = '快捷规则';
    const sub = document.createElement('div');
    sub.className = 'meta mono';
    sub.textContent = entry.host;
    headLeft.append(title, sub);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopover();
      render();
    });
    head.append(headLeft, closeBtn);

    const body = document.createElement('div');
    body.className = 'pop-body';
    const loading = document.createElement('div');
    loading.className = 'empty';
    loading.textContent = '正在读取默认路由器的真实连接与策略组…';
    body.appendChild(loading);
    pop.append(head, body);
    shadow.appendChild(pop);
    positionPopover();

    const data = await sendMsg<QuickDataResponse>({ type: 'GET_QUICK_DATA', host: entry.host });
    if (popoverEl !== pop || popoverHost !== entry.host) return;
    body.textContent = '';

    if (!data || !data.ok) {
      const err = document.createElement('div');
      err.className = 'msg msg-err';
      err.textContent = data?.error || '无法读取默认路由器的 Clash 数据';
      body.appendChild(err);
      positionPopover();
      return;
    }

    const validSet = new Set(data.validTargets);
    const rt = data.runtimeRoute ?? entry;
    const hitBox = document.createElement('div');
    hitBox.className = 'hit-box';
    const hitLine1 = document.createElement('div');
    hitLine1.className = 'row between';
    const hitLabel = document.createElement('span');
    hitLabel.textContent = rt.source === 'live' ? '实际执行（实时连接）' : rt.source === 'recent' ? '实际执行（刚才实测）' : rt.source === 'rule' ? '显式规则匹配' : '运行时状态';
    const pill = document.createElement('span');
    pill.className = `pill pill-${rt.kind}`;
    pill.textContent = rt.kind === 'unknown' ? '未捕获' : rt.exitNode;
    hitLine1.append(hitLabel, pill);
    hitBox.appendChild(hitLine1);
    if (rt.chain.length > 0 || rt.rule || rt.ip) {
      const hitLine2 = document.createElement('div');
      hitLine2.className = 'sub';
      const bits: string[] = [];
      if (rt.chain.length > 0) bits.push(rt.chain.join(' › '));
      if (rt.rule) bits.push(rt.rule);
      if (rt.ip && rt.ip !== rt.host) bits.push(rt.ip);
      hitLine2.textContent = bits.join(' · ');
      hitBox.appendChild(hitLine2);
    }
    body.appendChild(hitBox);

    const s = suggestRule(entry.host);
    let selType: SuggestType = s.type;
    let selPayload = s.payload;
    let selTarget = rt.chain[0] && validSet.has(rt.chain[0]) ? rt.chain[0] : data.targets.find((t) => !t.builtin)?.name ?? 'DIRECT';
    let selMode: RuleMode = data.defaultMode === 'local' && data.localAllowed ? 'local' : data.miaoAllowed ? 'miao' : 'local';
    let filterText = '';

    // 规则类型 + 匹配内容
    const row1 = document.createElement('div');
    row1.className = 'row';
    const typeField = document.createElement('div');
    typeField.className = 'field grow';
    const typeLbl = document.createElement('span');
    typeLbl.className = 'field-label';
    typeLbl.textContent = '规则类型';
    const typeSel = document.createElement('select');
    for (const opt of RULE_TYPES) {
      const o = document.createElement('option');
      o.value = opt.value;
      o.textContent = opt.label;
      if (opt.value === selType) o.selected = true;
      typeSel.appendChild(o);
    }
    typeField.append(typeLbl, typeSel);

    const payField = document.createElement('div');
    payField.className = 'field grow';
    const payLbl = document.createElement('span');
    payLbl.className = 'field-label';
    payLbl.textContent = '匹配内容';
    const suffixes = hostSuffixes(entry.host);
    let payControl: HTMLSelectElement | HTMLInputElement;
    if (suffixes.length > 1) {
      const ps = document.createElement('select');
      ps.className = 'mono';
      for (const c of suffixes) {
        const o = document.createElement('option');
        o.value = c;
        o.textContent = selType === 'DOMAIN-SUFFIX' ? `*.${c}` : c;
        if (c === selPayload) o.selected = true;
        ps.appendChild(o);
      }
      ps.addEventListener('change', () => {
        selPayload = ps.value;
        updatePreview();
      });
      payControl = ps;
    } else {
      const pi = document.createElement('input');
      pi.type = 'text';
      pi.className = 'mono';
      pi.value = selPayload;
      pi.addEventListener('input', () => {
        selPayload = pi.value.trim();
        updatePreview();
      });
      payControl = pi;
    }
    payField.append(payLbl, payControl);
    typeSel.addEventListener('change', () => {
      selType = typeSel.value as SuggestType;
      if (payControl instanceof HTMLSelectElement) {
        for (const o of payControl.options) {
          o.textContent = selType === 'DOMAIN-SUFFIX' ? `*.${o.value}` : o.value;
        }
      }
      updatePreview();
    });
    row1.append(typeField, payField);
    body.appendChild(row1);

    // 搜索 + 目标列表
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.placeholder = '搜索策略组 / 节点…';
    const targetList = document.createElement('div');
    targetList.className = 'target-list';
    const renderTargets = () => {
      targetList.textContent = '';
      const f = filterText.trim().toLowerCase();
      const matched = data.targets.filter((t) => !f || t.name.toLowerCase().includes(f) || t.type.toLowerCase().includes(f));
      const shown = f ? matched : matched.slice(0, 40);
      for (const t of shown) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = t.name === selTarget ? 'target-btn active' : 'target-btn';
        const nm = document.createElement('span');
        nm.className = 'target-name';
        nm.textContent = t.name;
        const meta = document.createElement('span');
        meta.className = 'target-meta';
        meta.textContent = t.now ? `${t.type} → ${t.now}` : t.type;
        b.append(nm, meta);
        b.addEventListener('click', () => {
          selTarget = t.name;
          renderTargets();
          updatePreview();
        });
        targetList.appendChild(b);
      }
    };
    searchInput.addEventListener('input', () => {
      filterText = searchInput.value;
      renderTargets();
    });
    renderTargets();
    body.append(searchInput, targetList);

    // 模式切换 + 提交
    const actionRow = document.createElement('div');
    actionRow.className = 'row between';
    const seg = document.createElement('div');
    seg.className = 'seg';
    const localBtn = document.createElement('button');
    localBtn.type = 'button';
    localBtn.textContent = '本地规则';
    localBtn.disabled = !data.localAllowed;
    const miaoBtn = document.createElement('button');
    miaoBtn.type = 'button';
    miaoBtn.textContent = 'miaomiaowuX';
    miaoBtn.disabled = !data.miaoAllowed;
    const syncSeg = () => {
      localBtn.className = selMode === 'local' ? 'active' : '';
      miaoBtn.className = selMode === 'miao' ? 'active' : '';
    };
    localBtn.addEventListener('click', () => { selMode = 'local'; syncSeg(); });
    miaoBtn.addEventListener('click', () => { selMode = 'miao'; syncSeg(); });
    syncSeg();
    seg.append(localBtn, miaoBtn);

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'primary-btn';
    submitBtn.textContent = '添加并应用';
    actionRow.append(seg, submitBtn);
    body.appendChild(actionRow);

    const preview = document.createElement('div');
    preview.className = 'preview-line mono';
    const resultBox = document.createElement('div');
    resultBox.className = 'msg hidden';

    const updatePreview = () => {
      const rule = buildRule(selType, selPayload, selTarget);
      preview.textContent = `预览：${rule}`;
      submitBtn.disabled = !isValidRule(rule) || !validSet.has(selTarget) || (selMode === 'local' ? !data.localAllowed : !data.miaoAllowed);
    };
    updatePreview();

    submitBtn.addEventListener('click', async () => {
      const rule = buildRule(selType, selPayload, selTarget);
      submitBtn.disabled = true;
      submitBtn.textContent = '应用中…';
      resultBox.className = 'msg hidden';
      const resp = await sendMsg<ApplyQuickRuleResponse>({ type: 'APPLY_QUICK_RULE', host: entry.host, rule, mode: selMode });
      submitBtn.textContent = '添加并应用';
      updatePreview();
      if (resp?.ok) {
        resultBox.className = 'msg msg-ok';
        resultBox.textContent = resp.message;
        void refresh(true, false);
      } else {
        resultBox.className = 'msg msg-err';
        resultBox.textContent = resp?.error || '应用失败';
      }
      positionPopover();
    });

    body.append(preview, resultBox);
    positionPopover();
  }

  function render(): void {
    if (!overlayPrefs || !overlayPrefs.enabled || hidden) {
      unmount();
      return;
    }
    ensureMounted();
    if (!wrapEl) return;

    if (!orbEl) {
      orbEl = document.createElement('button');
      orbEl.type = 'button';
      orbEl.className = 'orb';
      orbEl.addEventListener('click', (e) => {
        e.stopPropagation();
        closeCtxMenu();
        expanded = true;
        stopCountdown();
        render();
        void refresh(true, false);
      });
      orbEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCtxMenu();
      });
      wrapEl.appendChild(orbEl);
    }
    applyOrbVisuals();

    if (!expanded) {
      if (panelEl) {
        panelEl.remove();
        panelEl = null;
        barFillEl = null;
      }
      orbEl.classList.remove('hidden');
      return;
    }

    orbEl.classList.add('hidden');
    if (panelEl) panelEl.remove();

    panelEl = document.createElement('div');
    panelEl.className = 'panel';
    panelEl.addEventListener('mouseenter', () => {
      hovered = true;
      lastTickAt = Date.now();
    });
    panelEl.addEventListener('mouseleave', () => {
      hovered = false;
      lastTickAt = Date.now();
    });

    const head = document.createElement('div');
    head.className = 'head';
    const headLeft = document.createElement('div');
    headLeft.className = 'head-left';
    const titleRow = document.createElement('div');
    titleRow.className = 'title-row';
    const dot = document.createElement('span');
    dot.className = 'title-dot';
    const titleText = document.createElement('span');
    titleText.textContent = routerName ? `路由路径 · ${routerName}` : '路由路径';
    titleRow.append(dot, titleText);

    const meta = document.createElement('div');
    meta.className = 'meta';
    if (snapshot) {
      const s = snapshot.summary;
      const parts = [`共 ${s.total}`, `代理 ${s.proxy}`, `直连 ${s.direct}`];
      if (s.reject > 0) parts.push(`拦截 ${s.reject}`);
      if (s.unknown > 0) parts.push(`未捕获 ${s.unknown}`);
      meta.textContent = parts.join(' · ');
    } else {
      meta.textContent = lastError || '正在获取默认路由器实时连接…';
    }
    headLeft.append(titleRow, meta);

    const actions = document.createElement('div');
    actions.className = 'head-actions';
    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'icon-btn';
    refreshBtn.title = '刷新连接路径';
    refreshBtn.textContent = '↻';
    refreshBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void refresh(true, false);
    });
    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'icon-btn';
    settingsBtn.title = '浮窗设置';
    settingsBtn.textContent = '⚙';
    settingsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void sendMsg({ type: 'OPEN_SETTINGS', hash: '#settings' });
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn';
    closeBtn.title = '收起为圆形图标';
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      collapseToOrb();
    });
    actions.append(refreshBtn, settingsBtn, closeBtn);
    head.append(headLeft, actions);

    const barBg = document.createElement('div');
    barBg.className = 'bar-bg';
    barFillEl = document.createElement('div');
    barFillEl.className = 'bar-fill';
    barBg.appendChild(barFillEl);
    if (tickTimer === null) barFillEl.style.transform = 'scaleX(0)';
    else updateProgressBar();

    const list = document.createElement('div');
    list.className = 'list';

    if (!snapshot) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = lastError ? `暂不可用：${lastError}` : '正在读取运行时连接…';
      list.appendChild(empty);
    } else if (snapshot.entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂未捕获到连接';
      list.appendChild(empty);
    } else {
      for (const entry of snapshot.entries) {
        const row = document.createElement('div');
        row.className = [entry.isMain ? 'item item-main' : 'item', popoverHost === entry.host ? 'item-selected' : ''].filter(Boolean).join(' ');
        const chainText = entry.chain.length > 0 ? entry.chain.join(' › ') : entry.exitNode;
        row.title = `${entry.host}\n路径：${chainText}${entry.rule ? `\n规则：${entry.rule}` : ''}\n点击在旁边弹出快捷规则窗口`;
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          void openRulePopover(entry, row);
        });

        const left = document.createElement('div');
        left.className = 'left';
        const hostRow = document.createElement('div');
        hostRow.className = 'host-row';
        if (entry.isMain) {
          const mainTag = document.createElement('span');
          mainTag.className = 'tag-main';
          mainTag.textContent = '主';
          hostRow.appendChild(mainTag);
        }
        const hostText = document.createElement('span');
        hostText.className = 'host';
        hostText.textContent = entry.host;
        hostRow.appendChild(hostText);

        const sub = document.createElement('div');
        sub.className = 'sub';
        const subParts: string[] = [];
        if (entry.ip && entry.ip !== entry.host) subParts.push(entry.ip);
        if (entry.chain.length > 1) subParts.push(entry.chain.slice(0, -1).join(' › '));
        else if (entry.rule) subParts.push(entry.rule);
        if (entry.activeCount > 1) subParts.push(`${entry.activeCount} 连接`);
        sub.textContent = subParts.join(' · ');

        left.append(hostRow);
        if (sub.textContent) left.appendChild(sub);

        const right = document.createElement('div');
        right.className = 'right';
        const srcLbl = sourceText(entry.source);
        if (srcLbl) {
          const src = document.createElement('span');
          src.className = 'src';
          src.textContent = srcLbl;
          right.appendChild(src);
        }
        const pill = document.createElement('span');
        pill.className = `pill pill-${entry.kind}`;
        pill.textContent = entry.kind === 'unknown' ? '未捕获' : entry.exitNode;
        pill.title = entry.kind === 'unknown' ? '未在默认路由器的运行时连接中捕获（可能命中浏览器缓存）' : chainText;
        right.appendChild(pill);

        row.append(left, right);
        list.appendChild(row);
      }
    }

    panelEl.append(head, barBg, list);
    wrapEl.appendChild(panelEl);
  }

  async function refresh(force = false, isInitial = false): Promise<void> {
    const resp = await sendMsg<OverlayRoutesResponse>({
      type: 'GET_PAGE_ROUTES',
      mainHost: location.hostname,
      resourceHosts: collectResourceHosts(),
      force,
    });
    if (!resp || !resp.ok) return;
    overlayPrefs = resp.overlay;
    hidden = resp.hidden;
    routerName = resp.routerName;

    if (!resp.enabled || hidden) {
      unmount();
      return;
    }

    if (resp.clashOk && resp.snapshot) {
      snapshot = resp.snapshot;
      lastError = '';
    } else {
      lastError = resp.error || 'Clash API 暂不可达';
    }

    // 始终保持圆形图标挂载，绝不因刷新/暂时超时消失
    if (isInitial) {
      if (snapshot && overlayPrefs.displaySeconds > 0) {
        expanded = true;
        render();
        startCountdown(overlayPrefs.displaySeconds);
      } else {
        expanded = false;
        render();
      }
    } else {
      render();
    }
  }

  // 用户滚动页面时自动将列表收起为圆形图标（保留图标本身！）
  window.addEventListener(
    'scroll',
    () => {
      const y = window.scrollY;
      if (Math.abs(y - lastScrollY) < 8) return;
      lastScrollY = y;
      if (expanded || popoverEl || ctxMenuEl) collapseToOrb();
    },
    { passive: true },
  );

  // 点击页面其他位置时自动收起列表/弹层为圆形图标
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!hostEl) return;
      if (e.composedPath().includes(hostEl)) return;
      if (expanded || popoverEl || ctxMenuEl) collapseToOrb();
    },
    true,
  );

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (ctxMenuEl) closeCtxMenu();
    else if (popoverEl) {
      closePopover();
      render();
    } else if (expanded) collapseToOrb();
  });

  chrome.runtime.onMessage.addListener((msg: OverlaySettingsBroadcast) => {
    if (!msg || msg.type !== 'OVERLAY_SETTINGS_UPDATED') return;
    overlayPrefs = msg.overlay;
    hidden = overlayPrefs.hiddenHosts.includes(location.hostname.trim().toLowerCase());
    if (!overlayPrefs.enabled || hidden) {
      unmount();
      return;
    }
    applyOrbVisuals();
    render();
    if (!snapshot) void refresh(false, false);
  });

  // 延迟到浏览器空闲时段再向后台请求，避免影响网页加载速度
  scheduleIdle(() => {
    void refresh(false, true);
    window.setTimeout(() => {
      if (overlayPrefs?.enabled && !hidden) void refresh(false, false);
    }, 2200);
  });
}
