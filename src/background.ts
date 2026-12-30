// Service Worker：
//   1. 右键菜单「为此站点添加 OpenClash 规则」→ 打开快捷规则窗口
//   2. 持续在后台订阅默认路由器 Clash /connections（WebSocket + 防抖轮询），记录真实执行节点
//   3. 监听标签页网络活动（webRequest，纯观察不阻塞）记录每个页面访问的域名 / IP
//   4. 为网页内浮窗与弹出 DIV 提供数据与规则写入服务（不拖慢网页加载）
import { ClashClient, type ClashConnection, type ClashProxy, type ClashRule } from './lib/clash/client';
import { isFakeIp, normalizeHostKey, resolvePageRoutes, type RuntimeConnectionRecord } from './lib/clash/pageRoutes';
import { BUILTIN_TARGETS, validTargets } from './lib/clash/rules';
import { decryptText } from './lib/crypto';
import { addLocalRule, miaoClient, syncSubscription, updateManagedRule } from './lib/flows';
import { addManagedLine } from './lib/miao/managedRule';
import { isValidRule } from './lib/openclash/customRules';
import type {
  ApplyQuickRuleResponse,
  OverlayRequest,
  OverlayRoutesResponse,
  OverlaySettingsBroadcast,
  PopupAnchor,
  QuickDataResponse,
  QuickTarget,
} from './lib/overlayProtocol';
import { connectRouter } from './lib/router';
import { activeRouter, loadSettings, routerDisplayName, saveSettings, type RuleMode, type Settings } from './lib/settings';
import { errMsg, hostFromUrl } from './lib/util';

const MENU_ID = 'openclash-rule-for-site';
const MAX_HOSTS_PER_TAB = 200;
const MAX_SEEN_CONNS = 2500;
const SEEN_TTL_MS = 30 * 60_000;
const RULES_TTL_MS = 30_000;
const CONNS_TTL_MS = 1_500;
const ROUTER_OK_TTL_MS = 60_000;
const ROUTER_ERR_TTL_MS = 15_000;
const WS_RECONNECT_MS = 5_000;

interface TabTracker {
  mainHost: string;
  hosts: Set<string>;
  updatedAt: number;
}

interface RouterCache {
  routerId: string;
  routerName: string;
  clash: ClashClient | null;
  error?: string;
  expiresAt: number;
}

interface ClashDataCache {
  routerId: string;
  connections: ClashConnection[];
  connsAt: number;
  rules: ClashRule[];
  proxies: Record<string, ClashProxy>;
  rulesAt: number;
}

const tabHosts = new Map<number, TabTracker>();
let seenRouterId = '';
const seenConns = new Map<string, RuntimeConnectionRecord>();
let routerCache: RouterCache | null = null;
let dataCache: ClashDataCache | null = null;
let inflightRouter: Promise<RouterCache> | null = null;
let inflightBgRefresh: Promise<void> | null = null;
let ws: WebSocket | null = null;
let wsRouterId = '';
let wsUrl = '';
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pollDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function isHostHidden(hiddenHosts: string[], host: string): boolean {
  const h = normalizeHostKey(host);
  return Boolean(h && hiddenHosts.includes(h));
}

function openQuickWindow(host: string, anchor?: PopupAnchor): void {
  const url = chrome.runtime.getURL('quick.html') + (host ? `?host=${encodeURIComponent(host)}` : '');
  const width = 440;
  const height = 460;
  const opts: chrome.windows.CreateData = { type: 'popup', url, width, height };
  if (anchor && Number.isFinite(anchor.left) && Number.isFinite(anchor.top) && anchor.availWidth > 0 && anchor.availHeight > 0) {
    const gap = 12;
    const minLeft = anchor.availLeft + 8;
    const maxLeft = anchor.availLeft + Math.max(0, anchor.availWidth - width - 8);
    const preferLeft = anchor.left - width - gap;
    const preferRight = anchor.right + gap;
    let left = preferLeft >= minLeft ? preferLeft : preferRight <= maxLeft ? preferRight : anchor.left - width / 2;
    left = Math.min(maxLeft, Math.max(minLeft, Math.round(left)));

    const minTop = anchor.availTop + 8;
    const maxTop = anchor.availTop + Math.max(0, anchor.availHeight - height - 8);
    const top = Math.min(maxTop, Math.max(minTop, Math.round(anchor.top - 12)));
    opts.left = left;
    opts.top = top;
  }
  void chrome.windows.create(opts);
}

function recordConnectionsSnapshot(routerId: string, conns: ClashConnection[]): void {
  if (seenRouterId !== routerId) {
    seenConns.clear();
    seenRouterId = routerId;
  }
  const now = Date.now();
  for (const rec of seenConns.values()) {
    rec.active = false;
    rec.activeCount = 0;
  }
  const counts = new Map<string, number>();
  for (const c of conns) {
    const hostKey = c.metadata.host ? normalizeHostKey(c.metadata.host) : '';
    const ipKey = c.metadata.destinationIP ? normalizeHostKey(c.metadata.destinationIP) : '';
    const realIp = c.metadata.destinationIP && !isFakeIp(c.metadata.destinationIP) ? c.metadata.destinationIP : undefined;
    const updateKey = (k: string) => {
      if (!k) return;
      const cnt = (counts.get(k) ?? 0) + 1;
      counts.set(k, cnt);
      seenConns.set(k, {
        host: k,
        ip: realIp,
        chains: c.chains,
        rule: c.rule,
        rulePayload: c.rulePayload,
        lastSeenAt: now,
        active: true,
        activeCount: cnt,
      });
    };
    if (hostKey) updateKey(hostKey);
    if (ipKey && ipKey !== hostKey) updateKey(ipKey);
  }
  for (const [k, rec] of seenConns) {
    if (!rec.active && now - rec.lastSeenAt > SEEN_TTL_MS) seenConns.delete(k);
  }
  if (seenConns.size > MAX_SEEN_CONNS) {
    const sorted = [...seenConns.entries()].filter(([, r]) => !r.active).sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
    const excess = seenConns.size - MAX_SEEN_CONNS;
    for (let i = 0; i < excess && i < sorted.length; i++) {
      const entry = sorted[i];
      if (entry) seenConns.delete(entry[0]);
    }
  }
}

function stopConnectionsStream(): void {
  if (wsReconnectTimer !== null) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close();
    } catch {
      // 忽略关闭异常
    }
    ws = null;
  }
  wsRouterId = '';
  wsUrl = '';
}

function ensureConnectionsStream(routerId: string, clash: ClashClient): void {
  if (typeof WebSocket === 'undefined') return;
  const httpBase = clash.baseUrl.replace(/^http/i, 'ws');
  const nextUrl = `${httpBase}/connections${clash.secret ? `?token=${encodeURIComponent(clash.secret)}` : ''}`;
  if (ws && wsRouterId === routerId && wsUrl === nextUrl && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  stopConnectionsStream();
  wsRouterId = routerId;
  wsUrl = nextUrl;
  try {
    const socket = new WebSocket(nextUrl);
    ws = socket;
    socket.addEventListener('message', (evt) => {
      if (ws !== socket) return;
      try {
        const j = JSON.parse(String(evt.data)) as { connections?: ClashConnection[] | null };
        const conns = Array.isArray(j.connections) ? j.connections : [];
        if (dataCache && dataCache.routerId === routerId) {
          dataCache.connections = conns;
          dataCache.connsAt = Date.now();
        }
        recordConnectionsSnapshot(routerId, conns);
      } catch {
        // 忽略非法帧
      }
    });
    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      ws = null;
      if (wsRouterId === routerId && wsReconnectTimer === null) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          if (routerCache?.routerId === routerId && routerCache.clash) {
            ensureConnectionsStream(routerId, routerCache.clash);
          }
        }, WS_RECONNECT_MS);
      }
    });
    socket.addEventListener('error', () => {
      // 交给 close 处理重连
    });
  } catch {
    ws = null;
  }
}

function isWsOpen(routerId: string): boolean {
  return Boolean(ws && wsRouterId === routerId && ws.readyState === WebSocket.OPEN);
}

function scheduleQuickPoll(): void {
  const rc = routerCache;
  // WebSocket 已处于打开状态时每 ~1 秒自动推送全量连接，无需额外 HTTP 轮询
  if (!rc?.clash || isWsOpen(rc.routerId) || pollDebounceTimer !== null) return;
  pollDebounceTimer = setTimeout(() => {
    pollDebounceTimer = null;
    const cur = routerCache;
    if (!cur?.clash || isWsOpen(cur.routerId)) return;
    const routerId = cur.routerId;
    cur.clash
      .connections()
      .then((res) => {
        const conns = Array.isArray(res.connections) ? res.connections : [];
        if (dataCache && dataCache.routerId === routerId) {
          dataCache.connections = conns;
          dataCache.connsAt = Date.now();
        }
        recordConnectionsSnapshot(routerId, conns);
      })
      .catch(() => undefined);
  }, 600);
}

function recordTabHost(tabId: number, url: string, isMainFrame: boolean): void {
  if (tabId < 0) return;
  const raw = hostFromUrl(url);
  if (!raw) return;
  const host = normalizeHostKey(raw);
  if (!host) return;
  const now = Date.now();
  if (isMainFrame) {
    tabHosts.set(tabId, { mainHost: host, hosts: new Set([host]), updatedAt: now });
  } else {
    const cur = tabHosts.get(tabId);
    if (!cur) {
      tabHosts.set(tabId, { mainHost: '', hosts: new Set([host]), updatedAt: now });
    } else if (cur.hosts.size < MAX_HOSTS_PER_TAB || cur.hosts.has(host)) {
      cur.hosts.add(host);
      cur.updatedAt = now;
    }
  }
  scheduleQuickPoll();
}

function invalidateCaches(): void {
  stopConnectionsStream();
  routerCache = null;
  dataCache = null;
  inflightRouter = null;
  inflightBgRefresh = null;
  seenConns.clear();
  seenRouterId = '';
}

async function resolveDefaultClash(settings: Settings, force = false): Promise<RouterCache> {
  const profile = activeRouter(settings);
  if (!profile) {
    return { routerId: '', routerName: '', clash: null, error: '未配置默认路由器', expiresAt: Date.now() + ROUTER_ERR_TTL_MS };
  }
  const label = routerDisplayName(profile);
  const now = Date.now();
  if (!force && routerCache && routerCache.routerId === profile.id && routerCache.expiresAt > now) {
    return { ...routerCache, routerName: label };
  }
  if (!force && inflightRouter) return inflightRouter;

  const task = (async (): Promise<RouterCache> => {
    try {
      if (profile.clashPort && profile.clashSecretEnc) {
        const host = hostFromUrl(profile.baseUrl);
        if (host) {
          const secret = await decryptText(profile.clashSecretEnc, settings.key);
          const client = new ClashClient(`http://${host}:${profile.clashPort}`, secret);
          await client.version();
          const rc: RouterCache = { routerId: profile.id, routerName: label, clash: client, expiresAt: Date.now() + ROUTER_OK_TTL_MS };
          routerCache = rc;
          ensureConnectionsStream(profile.id, client);
          return rc;
        }
      }
      const ctx = await connectRouter(profile, settings);
      if (ctx.clash && ctx.clashStatus === 'ok') {
        const rc: RouterCache = { routerId: profile.id, routerName: label, clash: ctx.clash, expiresAt: Date.now() + ROUTER_OK_TTL_MS };
        routerCache = rc;
        ensureConnectionsStream(profile.id, ctx.clash);
        return rc;
      }
      const rc: RouterCache = {
        routerId: profile.id,
        routerName: label,
        clash: null,
        error: ctx.clashStatus === 'auth' ? 'Clash API 密钥错误' : ctx.clashMessage || 'Clash API 不可达',
        expiresAt: Date.now() + ROUTER_ERR_TTL_MS,
      };
      routerCache = rc;
      return rc;
    } catch (e) {
      const rc: RouterCache = {
        routerId: profile.id,
        routerName: label,
        clash: null,
        error: errMsg(e),
        expiresAt: Date.now() + ROUTER_ERR_TTL_MS,
      };
      routerCache = rc;
      return rc;
    } finally {
      inflightRouter = null;
    }
  })();

  inflightRouter = task;
  return task;
}

async function fetchClashData(routerId: string, clash: ClashClient, force = false): Promise<ClashDataCache> {
  const now = Date.now();
  if (!dataCache || dataCache.routerId !== routerId) {
    dataCache = { routerId, connections: [], connsAt: 0, rules: [], proxies: {}, rulesAt: 0 };
  }
  const cache = dataCache;
  const tasks: Promise<void>[] = [];

  if (force || (!isWsOpen(routerId) && now - cache.connsAt >= CONNS_TTL_MS) || cache.connsAt === 0) {
    tasks.push(
      clash.connections().then((res) => {
        const conns = Array.isArray(res.connections) ? res.connections : [];
        cache.connections = conns;
        cache.connsAt = Date.now();
        recordConnectionsSnapshot(routerId, conns);
      }),
    );
  }
  if (force || now - cache.rulesAt >= RULES_TTL_MS) {
    tasks.push(
      Promise.all([clash.rules(), clash.proxies()]).then(([rules, proxiesRes]) => {
        cache.rules = rules;
        cache.proxies = proxiesRes.proxies ?? {};
        cache.rulesAt = Date.now();
      }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
  return cache;
}

function triggerBackgroundRefresh(routerId: string, clash: ClashClient): void {
  if (inflightBgRefresh) return;
  inflightBgRefresh = fetchClashData(routerId, clash, false)
    .then(() => undefined, () => undefined)
    .finally(() => {
      inflightBgRefresh = null;
    });
}

async function bootstrapRecorder(): Promise<void> {
  try {
    const settings = await loadSettings();
    if (!settings.prefs.overlay.enabled) return;
    const rc = await resolveDefaultClash(settings, false);
    if (rc.clash) triggerBackgroundRefresh(rc.routerId, rc.clash);
  } catch {
    // 启动预热失败静默忽略，待后续请求重试
  }
}

async function handleGetPageRoutes(tabId: number | undefined, req: Extract<OverlayRequest, { type: 'GET_PAGE_ROUTES' }>): Promise<OverlayRoutesResponse> {
  const settings = await loadSettings();
  const overlay = settings.prefs.overlay;
  const mainHost = normalizeHostKey(req.mainHost);
  const active = activeRouter(settings);
  const activeLabel = active ? routerDisplayName(active) : '';
  const hidden = isHostHidden(overlay.hiddenHosts, mainHost);

  if (!overlay.enabled || hidden) {
    return { ok: true, enabled: overlay.enabled, hidden, overlay, routerName: activeLabel, clashOk: false };
  }

  const merged = new Set<string>();
  if (mainHost) merged.add(mainHost);
  if (typeof tabId === 'number' && tabId >= 0) {
    const tracked = tabHosts.get(tabId);
    if (tracked && (!tracked.mainHost || tracked.mainHost === mainHost)) {
      for (const h of tracked.hosts) merged.add(h);
    }
  }
  if (Array.isArray(req.resourceHosts)) {
    for (const raw of req.resourceHosts) {
      if (merged.size >= MAX_HOSTS_PER_TAB) break;
      const h = normalizeHostKey(raw);
      if (h) merged.add(h);
    }
  }

  const rc = await resolveDefaultClash(settings, req.force);
  if (!rc.clash) {
    return {
      ok: true,
      enabled: true,
      hidden: false,
      overlay,
      routerName: rc.routerName,
      clashOk: false,
      error: rc.error ?? 'Clash API 不可达',
    };
  }

  try {
    ensureConnectionsStream(rc.routerId, rc.clash);
    // 非强制刷新且已有缓存时立即返回（stale-while-revalidate），后台异步刷新，绝不阻塞网页交互
    const hasWarmCache = Boolean(dataCache && dataCache.routerId === rc.routerId && dataCache.connsAt > 0);
    const data = !req.force && hasWarmCache ? (triggerBackgroundRefresh(rc.routerId, rc.clash), dataCache!) : await fetchClashData(rc.routerId, rc.clash, Boolean(req.force));
    const snapshot = resolvePageRoutes({
      mainHost,
      hosts: [...merged],
      connections: data.connections,
      recentConnections: seenRouterId === rc.routerId ? seenConns : undefined,
      rules: data.rules,
      proxies: data.proxies,
    });
    return {
      ok: true,
      enabled: true,
      hidden: false,
      overlay,
      routerName: rc.routerName,
      clashOk: true,
      snapshot,
    };
  } catch (e) {
    routerCache = null;
    return {
      ok: true,
      enabled: true,
      hidden: false,
      overlay,
      routerName: rc.routerName,
      clashOk: false,
      error: errMsg(e),
    };
  }
}

async function handleGetQuickData(hostRaw: string): Promise<QuickDataResponse> {
  const settings = await loadSettings();
  const profile = activeRouter(settings);
  if (!profile) {
    return {
      ok: false,
      routerName: '',
      defaultMode: settings.prefs.defaultRuleMode,
      localAllowed: false,
      miaoAllowed: Boolean(settings.miao.baseUrl && settings.miao.apiTokenEnc),
      managedRuleName: settings.miao.managedRuleName,
      targets: [],
      validTargets: [...BUILTIN_TARGETS],
      runtimeRoute: null,
      error: '未配置默认路由器',
    };
  }
  const routerName = routerDisplayName(profile);
  const host = normalizeHostKey(hostRaw);
  const miaoAllowed = Boolean(settings.miao.baseUrl && settings.miao.apiTokenEnc);

  try {
    const ctx = await connectRouter(profile, settings);
    const localAllowed = ctx.caps.file && ctx.caps.exec;
    const clash = ctx.clash && ctx.clashStatus === 'ok' ? ctx.clash : null;
    if (!clash) {
      return {
        ok: false,
        routerName,
        defaultMode: settings.prefs.defaultRuleMode,
        localAllowed,
        miaoAllowed,
        managedRuleName: settings.miao.managedRuleName,
        targets: [],
        validTargets: [...BUILTIN_TARGETS],
        runtimeRoute: null,
        error: ctx.clashMessage || 'Clash API 不可达',
      };
    }
    const [proxiesRes, rules, connsRes] = await Promise.all([clash.proxies(), clash.rules(), clash.connections().catch(() => null)]);
    const conns = Array.isArray(connsRes?.connections) ? connsRes!.connections! : [];
    recordConnectionsSnapshot(profile.id, conns);

    const proxies = proxiesRes.proxies ?? {};
    const list = Object.values(proxies).filter((p) => !p.hidden);
    const groups = list.filter((p) => Array.isArray(p.all) && p.name !== 'GLOBAL');
    const nodes = list.filter((p) => !Array.isArray(p.all) && !['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'PassRule'].includes(p.type));
    const builtin: QuickTarget[] = BUILTIN_TARGETS.filter((b) => b !== 'GLOBAL' && b !== 'COMPATIBLE').map((name) => ({ name, type: '内置', builtin: true }));
    const targets: QuickTarget[] = [
      ...builtin,
      ...groups.map((p) => ({ name: p.name, type: p.type, now: p.now })),
      ...nodes.map((p) => ({ name: p.name, type: p.type, now: p.now })),
    ];
    const valid = [...validTargets(proxies)];
    const snap = resolvePageRoutes({
      mainHost: host,
      hosts: [host],
      connections: conns,
      recentConnections: seenRouterId === profile.id ? seenConns : undefined,
      rules,
      proxies,
    });
    return {
      ok: true,
      routerName,
      defaultMode: settings.prefs.defaultRuleMode,
      localAllowed,
      miaoAllowed,
      managedRuleName: settings.miao.managedRuleName,
      targets,
      validTargets: valid,
      runtimeRoute: snap.entries[0] ?? null,
    };
  } catch (e) {
    return {
      ok: false,
      routerName,
      defaultMode: settings.prefs.defaultRuleMode,
      localAllowed: false,
      miaoAllowed,
      managedRuleName: settings.miao.managedRuleName,
      targets: [],
      validTargets: [...BUILTIN_TARGETS],
      runtimeRoute: null,
      error: errMsg(e),
    };
  }
}

async function handleApplyQuickRule(req: { host: string; rule: string; mode: RuleMode }): Promise<ApplyQuickRuleResponse> {
  if (!isValidRule(req.rule)) return { ok: false, message: '', error: `规则格式无效: ${req.rule}` };
  const settings = await loadSettings();
  const profile = activeRouter(settings);
  if (!profile) return { ok: false, message: '', error: '未配置默认路由器' };
  try {
    const ctx = await connectRouter(profile, settings);
    if (req.mode === 'local') {
      const r = await addLocalRule(ctx, req.rule);
      const message = r.added ? `已写入自定义规则并重启 OpenClash（${Math.round(r.elapsedMs / 1000)} 秒）` : '规则已存在，未改动';
      return { ok: true, message };
    }
    const client = await miaoClient(settings);
    const r = await updateManagedRule(client, settings.miao.managedRuleName, (lines) => addManagedLine(lines, req.rule));
    if (r.changed) await syncSubscription(ctx);
    return { ok: true, message: r.changed ? `已更新覆写「${r.rule.name}」并同步订阅` : '覆写中已有该规则，未改动' };
  } catch (e) {
    return { ok: false, message: '', error: errMsg(e) };
  }
}

async function handleHideOverlay(scope: 'site' | 'global', hostRaw: string): Promise<void> {
  const settings = await loadSettings();
  const o = settings.prefs.overlay;
  if (scope === 'global') {
    await saveSettings({ ...settings, prefs: { ...settings.prefs, overlay: { ...o, enabled: false } }, configUpdatedAt: new Date().toISOString() });
    return;
  }
  const host = normalizeHostKey(hostRaw);
  if (!host) return;
  const hiddenHosts = o.hiddenHosts.includes(host) ? o.hiddenHosts : [...o.hiddenHosts, host];
  await saveSettings({ ...settings, prefs: { ...settings.prefs, overlay: { ...o, hiddenHosts } }, configUpdatedAt: new Date().toISOString() });
}

async function broadcastOverlaySettings(): Promise<void> {
  const settings = await loadSettings();
  const msg: OverlaySettingsBroadcast = { type: 'OVERLAY_SETTINGS_UPDATED', overlay: settings.prefs.overlay };
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).catch(() => []);
  for (const tab of tabs) {
    if (typeof tab.id === 'number') {
      chrome.tabs.sendMessage(tab.id, msg).catch(() => undefined);
    }
  }
}

// ---------- 事件监听 ----------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: '为此站点添加 OpenClash 规则…',
      contexts: ['page', 'link', 'frame'],
    });
  });
  void bootstrapRecorder();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrapRecorder();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  let host = '';
  try {
    host = new URL(info.linkUrl || info.pageUrl || info.frameUrl || tab?.url || '').hostname;
  } catch {
    host = '';
  }
  openQuickWindow(host);
});

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    recordTabHost(details.tabId, details.url, details.type === 'main_frame' && details.frameId === 0);
    return undefined;
  },
  { urls: ['http://*/*', 'https://*/*'] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabHosts.delete(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !('settings' in changes)) return;
  invalidateCaches();
  void broadcastOverlaySettings();
  void bootstrapRecorder();
});

chrome.runtime.onMessage.addListener((msg: OverlayRequest, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  if (msg.type === 'GET_PAGE_ROUTES') {
    void handleGetPageRoutes(sender.tab?.id, msg).then(sendResponse, (e) => {
      sendResponse({ ok: false, enabled: false, hidden: false, error: errMsg(e) });
    });
    return true;
  }
  if (msg.type === 'GET_QUICK_DATA') {
    void handleGetQuickData(msg.host).then(sendResponse, (e) => {
      sendResponse({ ok: false, error: errMsg(e) });
    });
    return true;
  }
  if (msg.type === 'APPLY_QUICK_RULE') {
    void handleApplyQuickRule(msg).then(sendResponse, (e) => {
      sendResponse({ ok: false, message: '', error: errMsg(e) });
    });
    return true;
  }
  if (msg.type === 'HIDE_OVERLAY') {
    void handleHideOverlay(msg.scope, msg.host).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }
  if (msg.type === 'OPEN_QUICK_RULE') {
    openQuickWindow(typeof msg.host === 'string' ? msg.host : '', msg.anchor);
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'OPEN_SETTINGS') {
    const hash = typeof msg.hash === 'string' && msg.hash ? msg.hash : '#settings';
    void chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') + hash });
    sendResponse({ ok: true });
    return;
  }
});

// SW 唤醒后立即在后台预热默认路由器 WebSocket 采集流
void bootstrapRecorder();
