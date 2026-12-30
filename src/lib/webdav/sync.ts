// 配置同步：导出/解析可移植快照、三种同步策略（采用云端 / 上传本地 / 两者合并）、应用到本地（使用本机密钥重新加密）。
import { decryptText, encryptText, randomId } from '../crypto';
import { isRecord } from '../guards';
import { MANAGED_RULE_NAME_DEFAULT } from '../miao/managedRule';
import {
  DEFAULT_PREFS,
  normalizeBaseUrl,
  normalizeOverlayPrefs,
  type OnePanelProfile,
  type Prefs,
  type RouterProfile,
  type Settings,
  type SyncMode,
} from '../settings';
import { WebDavClient, WebDavError } from './client';

export const SYNC_FORMAT = 'openwrt-assistant-sync';
export const SYNC_VERSION = 1;

export interface SyncRouter {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  password: string;
  clashPort: number | null;
  clashSecret: string | null;
}

export interface SyncMiao {
  baseUrl: string;
  apiToken: string;
  managedRuleName: string;
}

export interface SyncPanel {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
}

export interface SyncData {
  routers: SyncRouter[];
  activeRouterId: string | null;
  miao: SyncMiao;
  panels: SyncPanel[];
  prefs: Prefs;
}

export interface SyncSnapshot {
  format: typeof SYNC_FORMAT;
  version: typeof SYNC_VERSION;
  updatedAt: string;
  data: SyncData;
}

export interface MergeStats {
  routersAdded: number;
  routersMerged: number;
  panelsAdded: number;
  panelsMerged: number;
}

export interface SyncSummary {
  routerCount: number;
  panelCount: number;
  miaoConfigured: boolean;
}

export interface SyncResult {
  mode: SyncMode;
  settings: Settings;
  snapshot: SyncSnapshot;
  stats?: MergeStats;
  message: string;
}

export function summarizeData(data: SyncData): SyncSummary {
  return {
    routerCount: data.routers.length,
    panelCount: data.panels.length,
    miaoConfigured: Boolean(data.miao.baseUrl && data.miao.apiToken),
  };
}

export function formatSyncSummary(data: SyncData): string {
  const s = summarizeData(data);
  return `${s.routerCount} 台路由器 · ${s.panelCount} 个 1Panel · miaomiaowuX ${s.miaoConfigured ? '已配置' : '未配置'}`;
}

function normUrlKey(url: string): string {
  return normalizeBaseUrl(url).toLowerCase();
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function normalizePrefs(raw: unknown): Prefs {
  const p = isRecord(raw) ? raw : {};
  return {
    theme: p.theme === 'dark' || p.theme === 'light' || p.theme === 'auto' ? p.theme : DEFAULT_PREFS.theme,
    refreshInterval: typeof p.refreshInterval === 'number' && Number.isFinite(p.refreshInterval) ? p.refreshInterval : DEFAULT_PREFS.refreshInterval,
    defaultRuleMode: p.defaultRuleMode === 'local' || p.defaultRuleMode === 'miao' ? p.defaultRuleMode : DEFAULT_PREFS.defaultRuleMode,
    overlay: normalizeOverlayPrefs(p.overlay),
  };
}

/** 校验并规范化云端 JSON 文本为 SyncSnapshot。 */
export function parseSnapshot(text: string): SyncSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new WebDavError('云端文件不是有效的 JSON，请确认 WebDAV 路径是否正确', 'format');
  }
  if (!isRecord(raw) || raw.format !== SYNC_FORMAT) {
    throw new WebDavError('云端文件不是本插件的配置同步文件（format 不匹配）', 'format');
  }
  if (raw.version !== SYNC_VERSION) {
    throw new WebDavError(`不支持的同步文件版本：${String(raw.version)}（请升级插件后重试）`, 'format');
  }
  if (!isRecord(raw.data)) {
    throw new WebDavError('云端同步文件缺少 data 字段', 'format');
  }
  const d = raw.data;
  if (!Array.isArray(d.routers)) {
    throw new WebDavError('云端同步文件 routers 字段格式错误', 'format');
  }
  const routers: SyncRouter[] = d.routers
    .filter((x): x is Record<string, unknown> => isRecord(x) && typeof x.baseUrl === 'string' && x.baseUrl.trim().length > 0)
    .map((x) => {
      const baseUrl = normalizeBaseUrl(String(x.baseUrl));
      const portRaw = typeof x.clashPort === 'number' && Number.isFinite(x.clashPort) && x.clashPort > 0 && x.clashPort <= 65535 ? Math.round(x.clashPort) : null;
      return {
        id: typeof x.id === 'string' && x.id.trim() ? x.id.trim() : randomId(),
        name: typeof x.name === 'string' && x.name.trim() ? x.name.trim() : baseUrl,
        baseUrl,
        username: typeof x.username === 'string' ? x.username.trim() : 'root',
        password: typeof x.password === 'string' ? x.password : '',
        clashPort: portRaw,
        clashSecret: typeof x.clashSecret === 'string' && x.clashSecret ? x.clashSecret : null,
      };
    });

  const rawPanels = Array.isArray(d.panels) ? d.panels : [];
  const panels: SyncPanel[] = rawPanels
    .filter((x): x is Record<string, unknown> => isRecord(x) && typeof x.baseUrl === 'string' && x.baseUrl.trim().length > 0)
    .map((x) => {
      const baseUrl = normalizeBaseUrl(String(x.baseUrl));
      return {
        id: typeof x.id === 'string' && x.id.trim() ? x.id.trim() : randomId(),
        name: typeof x.name === 'string' && x.name.trim() ? x.name.trim() : baseUrl,
        baseUrl,
        apiKey: typeof x.apiKey === 'string' ? x.apiKey : '',
      };
    });

  const m = isRecord(d.miao) ? d.miao : {};
  const miaoBase = typeof m.baseUrl === 'string' && m.baseUrl.trim() ? normalizeBaseUrl(m.baseUrl) : '';
  const miao: SyncMiao = {
    baseUrl: miaoBase,
    apiToken: typeof m.apiToken === 'string' ? m.apiToken : '',
    managedRuleName: typeof m.managedRuleName === 'string' && m.managedRuleName.trim() ? m.managedRuleName.trim() : MANAGED_RULE_NAME_DEFAULT,
  };

  const activeId = typeof d.activeRouterId === 'string' && routers.some((r) => r.id === d.activeRouterId) ? d.activeRouterId : (routers[0]?.id ?? null);
  const updatedAt = typeof raw.updatedAt === 'string' && parseTimestamp(raw.updatedAt) !== null ? raw.updatedAt : new Date().toISOString();

  return {
    format: SYNC_FORMAT,
    version: SYNC_VERSION,
    updatedAt,
    data: {
      routers,
      activeRouterId: activeId,
      miao,
      panels,
      prefs: normalizePrefs(d.prefs),
    },
  };
}

/** 将本地设置导出为可跨设备同步的明文快照（不包含本机加密密钥与 WebDAV 凭据）。 */
export async function exportSnapshot(s: Settings, fallbackTimestamp = new Date().toISOString()): Promise<SyncSnapshot> {
  const routers: SyncRouter[] = [];
  for (const r of s.routers) {
    routers.push({
      id: r.id,
      name: r.name,
      baseUrl: r.baseUrl,
      username: r.username,
      password: r.passwordEnc ? await decryptText(r.passwordEnc, s.key) : '',
      clashPort: r.clashPort,
      clashSecret: r.clashSecretEnc ? await decryptText(r.clashSecretEnc, s.key) : null,
    });
  }
  const panels: SyncPanel[] = [];
  for (const p of s.panels) {
    panels.push({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      apiKey: p.apiKeyEnc ? await decryptText(p.apiKeyEnc, s.key) : '',
    });
  }
  const miao: SyncMiao = {
    baseUrl: s.miao.baseUrl,
    apiToken: s.miao.apiTokenEnc ? await decryptText(s.miao.apiTokenEnc, s.key) : '',
    managedRuleName: s.miao.managedRuleName || MANAGED_RULE_NAME_DEFAULT,
  };
  return {
    format: SYNC_FORMAT,
    version: SYNC_VERSION,
    updatedAt: s.configUpdatedAt ?? fallbackTimestamp,
    data: {
      routers,
      activeRouterId: s.activeRouterId,
      miao,
      panels,
      prefs: normalizePrefs(s.prefs),
    },
  };
}

/** 将同步快照应用到本地设置，所有凭据均使用本机密钥重新加密，保留本地 WebDAV 连接配置。 */
export async function applySnapshot(base: Settings, snapshot: SyncSnapshot, syncMode: SyncMode, syncAt: string): Promise<Settings> {
  const d = snapshot.data;
  const routers: RouterProfile[] = [];
  for (const r of d.routers) {
    routers.push({
      id: r.id,
      name: r.name,
      baseUrl: normalizeBaseUrl(r.baseUrl),
      username: r.username,
      passwordEnc: await encryptText(r.password, base.key),
      clashPort: r.clashPort,
      clashSecretEnc: r.clashSecret ? await encryptText(r.clashSecret, base.key) : null,
    });
  }
  const panels: OnePanelProfile[] = [];
  for (const p of d.panels) {
    panels.push({
      id: p.id,
      name: p.name,
      baseUrl: normalizeBaseUrl(p.baseUrl),
      apiKeyEnc: await encryptText(p.apiKey, base.key),
    });
  }
  const activeRouterId = d.activeRouterId && routers.some((r) => r.id === d.activeRouterId) ? d.activeRouterId : (routers[0]?.id ?? null);
  return {
    ...base,
    routers,
    activeRouterId,
    miao: {
      baseUrl: d.miao.baseUrl ? normalizeBaseUrl(d.miao.baseUrl) : '',
      apiTokenEnc: d.miao.apiToken ? await encryptText(d.miao.apiToken, base.key) : '',
      managedRuleName: d.miao.managedRuleName || MANAGED_RULE_NAME_DEFAULT,
    },
    panels,
    prefs: normalizePrefs(d.prefs),
    webdav: {
      ...base.webdav,
      lastSyncAt: syncAt,
      lastSyncAction: syncMode,
    },
    configUpdatedAt: snapshot.updatedAt,
  };
}

function preferRemote(localUpdatedAt: string | null, remoteUpdatedAt: string | null): boolean {
  const l = parseTimestamp(localUpdatedAt);
  const r = parseTimestamp(remoteUpdatedAt);
  if (l === null && r !== null) return true;
  if (l !== null && r === null) return false;
  if (l === null || r === null) return false;
  return r > l;
}

function mergeRouter(local: SyncRouter, remote: SyncRouter, remoteNewer: boolean): SyncRouter {
  const primary = remoteNewer ? remote : local;
  const secondary = remoteNewer ? local : remote;
  return {
    // 始终保留本地 id，保证本机引用稳定
    id: local.id,
    name: primary.name || secondary.name,
    baseUrl: primary.baseUrl || secondary.baseUrl,
    username: primary.username || secondary.username,
    password: primary.password || secondary.password,
    clashPort: primary.clashPort ?? secondary.clashPort,
    clashSecret: primary.clashSecret || secondary.clashSecret,
  };
}

function mergePanel(local: SyncPanel, remote: SyncPanel, remoteNewer: boolean): SyncPanel {
  const primary = remoteNewer ? remote : local;
  const secondary = remoteNewer ? local : remote;
  return {
    id: local.id,
    name: primary.name || secondary.name,
    baseUrl: primary.baseUrl || secondary.baseUrl,
    apiKey: primary.apiKey || secondary.apiKey,
  };
}

/**
 * 合并本地与云端配置：
 * - 路由器 / 1Panel：优先按 id 匹配，其次按规范化 baseUrl 去重；双方独有项全部保留；冲突项以更新的一方为主，空字段用另一方补全。
 * - miaomiaowuX：以更新的一方为主，空字段用另一方补全。
 * - 偏好与浮窗：标量项以更新的一方为主，hiddenHosts 取并集去重。
 */
export function mergeSnapshots(
  local: SyncSnapshot,
  remote: SyncSnapshot,
  localUpdatedAt: string | null,
  now = new Date().toISOString(),
): { snapshot: SyncSnapshot; stats: MergeStats } {
  const remoteNewer = preferRemote(localUpdatedAt, remote.updatedAt);

  // --- routers ---
  const mergedRouters = local.data.routers.map((r) => ({ ...r }));
  const remoteToMergedRouterId = new Map<string, string>();
  const matchedRouterIdx = new Set<number>();
  let routersAdded = 0;
  let routersMerged = 0;

  for (const rem of remote.data.routers) {
    let idx = mergedRouters.findIndex((x, i) => !matchedRouterIdx.has(i) && x.id === rem.id);
    if (idx < 0) {
      const remKey = normUrlKey(rem.baseUrl);
      idx = mergedRouters.findIndex((x, i) => !matchedRouterIdx.has(i) && normUrlKey(x.baseUrl) === remKey);
    }
    if (idx >= 0) {
      const cur = mergedRouters[idx]!;
      mergedRouters[idx] = mergeRouter(cur, rem, remoteNewer);
      matchedRouterIdx.add(idx);
      remoteToMergedRouterId.set(rem.id, cur.id);
      routersMerged++;
    } else {
      const newId = mergedRouters.some((x) => x.id === rem.id) ? randomId() : rem.id;
      mergedRouters.push({ ...rem, id: newId });
      remoteToMergedRouterId.set(rem.id, newId);
      routersAdded++;
    }
  }

  // --- panels ---
  const mergedPanels = local.data.panels.map((p) => ({ ...p }));
  const matchedPanelIdx = new Set<number>();
  let panelsAdded = 0;
  let panelsMerged = 0;

  for (const rem of remote.data.panels) {
    let idx = mergedPanels.findIndex((x, i) => !matchedPanelIdx.has(i) && x.id === rem.id);
    if (idx < 0) {
      const remKey = normUrlKey(rem.baseUrl);
      idx = mergedPanels.findIndex((x, i) => !matchedPanelIdx.has(i) && normUrlKey(x.baseUrl) === remKey);
    }
    if (idx >= 0) {
      const cur = mergedPanels[idx]!;
      mergedPanels[idx] = mergePanel(cur, rem, remoteNewer);
      matchedPanelIdx.add(idx);
      panelsMerged++;
    } else {
      const newId = mergedPanels.some((x) => x.id === rem.id) ? randomId() : rem.id;
      mergedPanels.push({ ...rem, id: newId });
      panelsAdded++;
    }
  }

  // --- miao ---
  const pm = remoteNewer ? remote.data.miao : local.data.miao;
  const sm = remoteNewer ? local.data.miao : remote.data.miao;
  const miao: SyncMiao = {
    baseUrl: pm.baseUrl || sm.baseUrl,
    apiToken: pm.apiToken || sm.apiToken,
    managedRuleName: pm.baseUrl ? pm.managedRuleName || sm.managedRuleName || MANAGED_RULE_NAME_DEFAULT : sm.managedRuleName || pm.managedRuleName || MANAGED_RULE_NAME_DEFAULT,
  };

  // --- prefs ---
  const pp = remoteNewer ? remote.data.prefs : local.data.prefs;
  const prefs: Prefs = {
    theme: pp.theme,
    refreshInterval: pp.refreshInterval,
    defaultRuleMode: pp.defaultRuleMode,
    overlay: normalizeOverlayPrefs({
      ...pp.overlay,
      hiddenHosts: [...local.data.prefs.overlay.hiddenHosts, ...remote.data.prefs.overlay.hiddenHosts],
    }),
  };

  // --- activeRouterId ---
  let activeRouterId: string | null = null;
  if (local.data.activeRouterId && mergedRouters.some((r) => r.id === local.data.activeRouterId)) {
    activeRouterId = local.data.activeRouterId;
  } else if (remote.data.activeRouterId) {
    const mapped = remoteToMergedRouterId.get(remote.data.activeRouterId);
    if (mapped && mergedRouters.some((r) => r.id === mapped)) activeRouterId = mapped;
  }
  if (!activeRouterId) activeRouterId = mergedRouters[0]?.id ?? null;

  return {
    snapshot: {
      format: SYNC_FORMAT,
      version: SYNC_VERSION,
      updatedAt: now,
      data: {
        routers: mergedRouters,
        activeRouterId,
        miao,
        panels: mergedPanels,
        prefs,
      },
    },
    stats: { routersAdded, routersMerged, panelsAdded, panelsMerged },
  };
}

/** 从 WebDAV 读取并解析云端快照；不存在返回 null。 */
export async function fetchCloudSnapshot(client: WebDavClient): Promise<SyncSnapshot | null> {
  const res = await client.getText();
  if (!res) return null;
  return parseSnapshot(res.text);
}

/** 执行一次完整同步操作，返回待保存的 Settings 与展示信息。 */
export async function executeSync(settings: Settings, client: WebDavClient, mode: SyncMode, now = new Date().toISOString()): Promise<SyncResult> {
  if (mode === 'push') {
    const snapshot = await exportSnapshot(settings, now);
    // 上传时若本机从未记录修改时间，写入当前时间，确保后续合并有可靠时间戳
    const uploaded: SyncSnapshot = { ...snapshot, updatedAt: settings.configUpdatedAt ?? now };
    await client.putText(JSON.stringify(uploaded, null, 2));
    const next: Settings = {
      ...settings,
      webdav: { ...settings.webdav, lastSyncAt: now, lastSyncAction: 'push' },
      configUpdatedAt: uploaded.updatedAt,
    };
    return {
      mode,
      settings: next,
      snapshot: uploaded,
      message: `已上传本地配置到云端（${formatSyncSummary(uploaded.data)}）`,
    };
  }

  const remote = await fetchCloudSnapshot(client);

  if (mode === 'pull') {
    if (!remote) {
      throw new WebDavError('云端暂无同步文件，无法采用云端；首次同步请选择「上传本地」', 'not_found', 404);
    }
    const next = await applySnapshot(settings, remote, 'pull', now);
    return {
      mode,
      settings: next,
      snapshot: remote,
      message: `已采用云端配置（${formatSyncSummary(remote.data)}）`,
    };
  }

  // merge：若云端尚无文件，直接上传本地配置
  const local = await exportSnapshot(settings, now);
  if (!remote) {
    const uploaded: SyncSnapshot = { ...local, updatedAt: settings.configUpdatedAt ?? now };
    await client.putText(JSON.stringify(uploaded, null, 2));
    const next: Settings = {
      ...settings,
      webdav: { ...settings.webdav, lastSyncAt: now, lastSyncAction: 'merge' },
      configUpdatedAt: uploaded.updatedAt,
    };
    return {
      mode,
      settings: next,
      snapshot: uploaded,
      stats: { routersAdded: 0, routersMerged: local.data.routers.length, panelsAdded: 0, panelsMerged: local.data.panels.length },
      message: `云端暂无配置，已上传本地配置（${formatSyncSummary(uploaded.data)}）`,
    };
  }

  const { snapshot: merged, stats } = mergeSnapshots(local, remote, settings.configUpdatedAt, now);
  await client.putText(JSON.stringify(merged, null, 2));
  const next = await applySnapshot(settings, merged, 'merge', now);
  return {
    mode,
    settings: next,
    snapshot: merged,
    stats,
    message: `已合并本地与云端并回传（路由器新增 ${stats.routersAdded}、合并 ${stats.routersMerged}；1Panel 新增 ${stats.panelsAdded}、合并 ${stats.panelsMerged}）`,
  };
}
