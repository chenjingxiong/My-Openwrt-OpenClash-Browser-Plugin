// 插件设置（chrome.storage.local）。凭据字段以 AES-GCM 密文保存（见 crypto.ts）。
import { decryptText, encryptText, generateKey, randomId } from './crypto';
import { BUILD_DEFAULTS } from './defaults';
import { isRecord } from './guards';
import { MANAGED_RULE_NAME_DEFAULT } from './miao/managedRule';

export type RuleMode = 'local' | 'miao';
export type Theme = 'auto' | 'dark' | 'light';
export type OverlayIcon = 'route' | 'globe' | 'shield' | 'dot' | 'count' | 'custom';
export type SyncMode = 'pull' | 'push' | 'merge';

export interface WebDavSettings {
  /** WebDAV 文件或目录 URL（不以 .json 结尾时自动拼接默认文件名） */
  url: string;
  username: string;
  /** AES-GCM 加密保存在本地的 WebDAV 密码（仅存本地，不随同步上传） */
  passwordEnc: string;
  /** 最近一次成功同步的时间（ISO 8601） */
  lastSyncAt: string | null;
  /** 最近一次成功同步的方式 */
  lastSyncAction: SyncMode | null;
}

export interface OverlayPrefs {
  /** 访问网页时是否在右上角显示网络连接路径浮窗 */
  enabled: boolean;
  /** 页面加载后展开显示时长（秒），0 表示默认收起为圆形图标 */
  displaySeconds: number;
  /** 缩小后圆形图标的图案 */
  icon: OverlayIcon;
  /** 自定义短字符/符号（icon === 'custom' 时使用） */
  customIcon: string;
  /** 圆形图标颜色（CSS hex） */
  color: string;
  /** 圆形图标透明度（0.1 ~ 1.0） */
  opacity: number;
  /** 通过右键隐藏了浮窗的站点域名列表 */
  hiddenHosts: string[];
}

export interface RouterProfile {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  passwordEnc: string;
  /** Clash API 端口；null = 从路由器 uci openclash.config.cn_port 自动读取 */
  clashPort: number | null;
  /** Clash API 密钥密文；null = 从 uci dashboard_password 自动读取 */
  clashSecretEnc: string | null;
}

export interface MiaoSettings {
  baseUrl: string;
  apiTokenEnc: string;
  managedRuleName: string;
}

/** 一台 1Panel 面板：地址 + API Key（密文）。接口版本（v1/v2）在连接时自动识别。 */
export interface OnePanelProfile {
  id: string;
  name: string;
  baseUrl: string;
  apiKeyEnc: string;
}

export interface Prefs {
  theme: Theme;
  /** 总览自动刷新间隔（秒），0 = 关闭 */
  refreshInterval: number;
  defaultRuleMode: RuleMode;
  overlay: OverlayPrefs;
}

export interface Settings {
  key: JsonWebKey;
  routers: RouterProfile[];
  activeRouterId: string | null;
  miao: MiaoSettings;
  /** 1Panel 面板列表（可为空；旧版本已保存的设置会自动补全为空数组） */
  panels: OnePanelProfile[];
  prefs: Prefs;
  /** WebDAV 配置同步连接信息（仅保存在本地，不随同步内容上传） */
  webdav: WebDavSettings;
  /** 可同步配置（routers / miao / panels / prefs）的最近修改时间（ISO 8601） */
  configUpdatedAt: string | null;
}

const STORAGE_KEY = 'settings';
let cache: Settings | null = null;
let storageWatcherBound = false;

export const OVERLAY_ICONS: readonly OverlayIcon[] = ['route', 'globe', 'shield', 'dot', 'count', 'custom'];

export const DEFAULT_OVERLAY: OverlayPrefs = {
  enabled: true,
  displaySeconds: 5,
  icon: 'route',
  customIcon: '⚡',
  color: '#3b82f6',
  opacity: 0.45,
  hiddenHosts: [],
};

export const DEFAULT_PREFS: Prefs = {
  theme: 'auto',
  refreshInterval: 10,
  defaultRuleMode: 'local',
  overlay: { ...DEFAULT_OVERLAY },
};

export const DEFAULT_WEBDAV: WebDavSettings = {
  url: '',
  username: '',
  passwordEnc: '',
  lastSyncAt: null,
  lastSyncAction: null,
};

function normalizeWebDav(raw: unknown): WebDavSettings {
  const w = isRecord(raw) ? raw : {};
  const action = w.lastSyncAction === 'pull' || w.lastSyncAction === 'push' || w.lastSyncAction === 'merge' ? w.lastSyncAction : null;
  return {
    url: typeof w.url === 'string' ? w.url.trim() : '',
    username: typeof w.username === 'string' ? w.username.trim() : '',
    passwordEnc: typeof w.passwordEnc === 'string' ? w.passwordEnc : '',
    lastSyncAt: typeof w.lastSyncAt === 'string' && w.lastSyncAt ? w.lastSyncAt : null,
    lastSyncAction: action,
  };
}

export function normalizeOverlayPrefs(raw: unknown): OverlayPrefs {
  const o = isRecord(raw) ? raw : {};
  const icon = typeof o.icon === 'string' && (OVERLAY_ICONS as readonly string[]).includes(o.icon) ? (o.icon as OverlayIcon) : DEFAULT_OVERLAY.icon;
  const secRaw = typeof o.displaySeconds === 'number' && Number.isFinite(o.displaySeconds) ? o.displaySeconds : DEFAULT_OVERLAY.displaySeconds;
  const opRaw = typeof o.opacity === 'number' && Number.isFinite(o.opacity) ? o.opacity : DEFAULT_OVERLAY.opacity;
  const colorRaw = typeof o.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(o.color.trim()) ? o.color.trim() : DEFAULT_OVERLAY.color;
  const customRaw = typeof o.customIcon === 'string' ? [...o.customIcon.trim()].slice(0, 2).join('') : '';
  const hiddenHosts = Array.isArray(o.hiddenHosts)
    ? [...new Set(o.hiddenHosts.filter((h): h is string => typeof h === 'string').map((h) => h.trim().toLowerCase()).filter(Boolean))].slice(0, 200)
    : [];
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : DEFAULT_OVERLAY.enabled,
    displaySeconds: Math.min(60, Math.max(0, Math.round(secRaw))),
    icon,
    customIcon: customRaw || DEFAULT_OVERLAY.customIcon,
    color: colorRaw,
    opacity: Math.min(1, Math.max(0.1, Math.round(opRaw * 100) / 100)),
    hiddenHosts,
  };
}

function normalizeSettings(raw: Settings): Settings {
  const p = isRecord(raw.prefs) ? (raw.prefs as Partial<Prefs>) : {};
  return {
    ...raw,
    panels: Array.isArray(raw.panels) ? raw.panels.filter((x) => isRecord(x) && typeof x.id === 'string' && typeof x.apiKeyEnc === 'string') : [],
    prefs: {
      theme: p.theme === 'dark' || p.theme === 'light' || p.theme === 'auto' ? p.theme : DEFAULT_PREFS.theme,
      refreshInterval: typeof p.refreshInterval === 'number' ? p.refreshInterval : DEFAULT_PREFS.refreshInterval,
      defaultRuleMode: p.defaultRuleMode === 'local' || p.defaultRuleMode === 'miao' ? p.defaultRuleMode : DEFAULT_PREFS.defaultRuleMode,
      overlay: normalizeOverlayPrefs(p.overlay),
    },
    webdav: normalizeWebDav(raw.webdav),
    configUpdatedAt: typeof raw.configUpdatedAt === 'string' && raw.configUpdatedAt ? raw.configUpdatedAt : null,
  };
}

function bindStorageWatcher(): void {
  if (storageWatcherBound || typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
  storageWatcherBound = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(STORAGE_KEY in changes)) return;
    const next: unknown = changes[STORAGE_KEY]?.newValue;
    cache = isSettings(next) ? normalizeSettings(next) : null;
  });
}

/** 用户输入 → 规范 base URL：补 http://、去尾部斜杠。 */
export function normalizeBaseUrl(input: string): string {
  const s = input.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

function isSettings(x: unknown): x is Settings {
  return isRecord(x) && isRecord(x.key) && typeof x.key.k === 'string' && Array.isArray(x.routers) && isRecord(x.miao) && isRecord(x.prefs);
}

/** 首次运行：用构建时注入的默认配置（通用或本地私密）生成设置。 */
async function seedSettings(): Promise<Settings> {
  const key = await generateKey();
  const routers: RouterProfile[] = [];
  for (const r of BUILD_DEFAULTS.routers) {
    routers.push(await makeProfile(r.name, r.host, r.username, r.password, key));
  }
  const s: Settings = {
    key,
    routers,
    activeRouterId: routers[0]?.id ?? null,
    miao: {
      baseUrl: BUILD_DEFAULTS.miaomiaowuX.baseUrl,
      apiTokenEnc: BUILD_DEFAULTS.miaomiaowuX.apiToken ? await encryptText(BUILD_DEFAULTS.miaomiaowuX.apiToken, key) : '',
      managedRuleName: MANAGED_RULE_NAME_DEFAULT,
    },
    panels: [],
    prefs: { ...DEFAULT_PREFS, overlay: { ...DEFAULT_OVERLAY } },
    webdav: { ...DEFAULT_WEBDAV },
    configUpdatedAt: null,
  };
  for (const p of BUILD_DEFAULTS.onePanel) {
    s.panels.push(await makePanel(p.name, p.baseUrl, p.apiKey, key));
  }
  await saveSettings(s);
  return s;
}

export async function loadSettings(): Promise<Settings> {
  bindStorageWatcher();
  if (cache) return cache;
  const got = await chrome.storage.local.get(STORAGE_KEY);
  const raw: unknown = got[STORAGE_KEY];
  if (!isSettings(raw)) {
    cache = await seedSettings();
    return cache;
  }
  const s = normalizeSettings(raw);
  // 旧版本保存的设置没有 panels 字段：用构建时注入的 1Panel 默认配置（本地私密或空）补全一次
  if (!('panels' in raw)) {
    for (const p of BUILD_DEFAULTS.onePanel) s.panels.push(await makePanel(p.name, p.baseUrl, p.apiKey, s.key));
    await saveSettings(s);
  }
  cache = s;
  return s;
}

export async function saveSettings(s: Settings): Promise<void> {
  cache = s;
  await chrome.storage.local.set({ [STORAGE_KEY]: s });
}

export async function makeProfile(name: string, baseUrl: string, username: string, password: string, key: JsonWebKey): Promise<RouterProfile> {
  return {
    id: randomId(),
    name: name.trim() || baseUrl,
    baseUrl: normalizeBaseUrl(baseUrl),
    username: username.trim(),
    passwordEnc: await encryptText(password, key),
    clashPort: null,
    clashSecretEnc: null,
  };
}

/** 更新路由器资料；password 为空表示不改密码。返回新的 Settings（未保存）。 */
export async function withRouter(s: Settings, input: { id: string | null; name: string; baseUrl: string; username: string; password: string; clashPort: number | null; clashSecret: string | null }): Promise<Settings> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const existing = input.id ? s.routers.find((r) => r.id === input.id) : undefined;
  const profile: RouterProfile = {
    id: existing?.id ?? randomId(),
    name: input.name.trim() || baseUrl,
    baseUrl,
    username: input.username.trim(),
    passwordEnc: input.password ? await encryptText(input.password, s.key) : (existing?.passwordEnc ?? (await encryptText('', s.key))),
    clashPort: input.clashPort,
    clashSecretEnc: input.clashSecret ? await encryptText(input.clashSecret, s.key) : null,
  };
  const routers = existing ? s.routers.map((r) => (r.id === profile.id ? profile : r)) : [...s.routers, profile];
  return { ...s, routers, activeRouterId: s.activeRouterId ?? profile.id };
}

export function withoutRouter(s: Settings, id: string): Settings {
  const routers = s.routers.filter((r) => r.id !== id);
  return { ...s, routers, activeRouterId: s.activeRouterId === id ? (routers[0]?.id ?? null) : s.activeRouterId };
}

export function activeRouter(s: Settings): RouterProfile | undefined {
  return s.routers.find((r) => r.id === s.activeRouterId) ?? s.routers[0];
}

/** 展示用路由器名称：附上配置的地址（主机/端口）以便区分同名或同类路由器。 */
export function routerDisplayName(profile: Pick<RouterProfile, 'name' | 'baseUrl'>): string {
  return hostDisplayName(profile.name, profile.baseUrl);
}

/** 名称后附带主机地址；名称中已包含该地址时不重复。 */
export function hostDisplayName(name: string, baseUrl: string): string {
  const host = baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!host || !name) return name || host;
  if (name.includes(host)) return name;
  return `${name} (${host})`;
}

// ---------- 1Panel 面板 ----------

export async function makePanel(name: string, baseUrl: string, apiKey: string, key: JsonWebKey): Promise<OnePanelProfile> {
  return {
    id: randomId(),
    name: name.trim() || baseUrl,
    baseUrl: normalizeBaseUrl(baseUrl),
    apiKeyEnc: await encryptText(apiKey, key),
  };
}

/** 新增或更新 1Panel 面板；apiKey 为空表示沿用已保存的 Key。返回新的 Settings（未保存）。 */
export async function withPanel(s: Settings, input: { id: string | null; name: string; baseUrl: string; apiKey: string }): Promise<Settings> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const existing = input.id ? s.panels.find((p) => p.id === input.id) : undefined;
  const profile: OnePanelProfile = {
    id: existing?.id ?? randomId(),
    name: input.name.trim() || baseUrl,
    baseUrl,
    apiKeyEnc: input.apiKey ? await encryptText(input.apiKey, s.key) : (existing?.apiKeyEnc ?? (await encryptText('', s.key))),
  };
  const panels = existing ? s.panels.map((p) => (p.id === profile.id ? profile : p)) : [...s.panels, profile];
  return { ...s, panels };
}

export function withoutPanel(s: Settings, id: string): Settings {
  return { ...s, panels: s.panels.filter((p) => p.id !== id) };
}

export async function panelApiKey(s: Settings, profile: OnePanelProfile): Promise<string> {
  return profile.apiKeyEnc ? decryptText(profile.apiKeyEnc, s.key) : '';
}

export async function miaoToken(s: Settings): Promise<string> {
  return s.miao.apiTokenEnc ? decryptText(s.miao.apiTokenEnc, s.key) : '';
}

export async function webdavPassword(s: Settings): Promise<string> {
  return s.webdav.passwordEnc ? decryptText(s.webdav.passwordEnc, s.key) : '';
}

/** 判断两次设置变更是否涉及可同步配置（routers / miao / panels / prefs）。 */
export function hasSyncableChange(prev: Settings, next: Settings): boolean {
  return prev.routers !== next.routers || prev.miao !== next.miao || prev.panels !== next.panels || prev.prefs !== next.prefs;
}
