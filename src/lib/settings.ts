// 插件设置（chrome.storage.local）。凭据字段以 AES-GCM 密文保存（见 crypto.ts）。
import { decryptText, encryptText, generateKey, randomId } from './crypto';
import { BUILD_DEFAULTS } from './defaults';
import { isRecord } from './guards';
import { MANAGED_RULE_NAME_DEFAULT } from './miao/managedRule';

export type RuleMode = 'local' | 'miao';
export type Theme = 'auto' | 'dark' | 'light';
export type OverlayIcon = 'route' | 'globe' | 'shield' | 'dot' | 'count' | 'custom';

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
  prefs: Prefs;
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
    prefs: {
      theme: p.theme === 'dark' || p.theme === 'light' || p.theme === 'auto' ? p.theme : DEFAULT_PREFS.theme,
      refreshInterval: typeof p.refreshInterval === 'number' ? p.refreshInterval : DEFAULT_PREFS.refreshInterval,
      defaultRuleMode: p.defaultRuleMode === 'local' || p.defaultRuleMode === 'miao' ? p.defaultRuleMode : DEFAULT_PREFS.defaultRuleMode,
      overlay: normalizeOverlayPrefs(p.overlay),
    },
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
    prefs: { ...DEFAULT_PREFS, overlay: { ...DEFAULT_OVERLAY } },
  };
  await saveSettings(s);
  return s;
}

export async function loadSettings(): Promise<Settings> {
  bindStorageWatcher();
  if (cache) return cache;
  const got = await chrome.storage.local.get(STORAGE_KEY);
  const raw: unknown = got[STORAGE_KEY];
  cache = isSettings(raw) ? normalizeSettings(raw) : await seedSettings();
  return cache;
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
  const host = profile.baseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!host) return profile.name;
  if (profile.name.includes(host)) return profile.name;
  return `${profile.name} (${host})`;
}

export async function miaoToken(s: Settings): Promise<string> {
  return s.miao.apiTokenEnc ? decryptText(s.miao.apiTokenEnc, s.key) : '';
}
