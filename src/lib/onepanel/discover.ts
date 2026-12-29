// 实时发现当前浏览网页是否为 1Panel 面板，并在用户已登录该面板时尝试通过浏览器会话自动读取 API Key。
import { isRecord } from '../guards';
import type { FetchLike, PanelApiVersion } from './client';

export interface DiscoveredOnePanel {
  baseUrl: string;
  version: PanelApiVersion;
  panelName: string;
  loggedIn: boolean;
  apiKey: string;
  /** true = 已开启 API；false = 未开启；null = 未获取到状态 */
  apiEnabled: boolean | null;
  ipWhiteList: string;
}

export interface DiscoverOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function parseApiEnabled(v: unknown): boolean | null {
  const s = str(v).toLowerCase();
  if (s === 'enable' || s === 'enabled' || s === 'true') return true;
  if (s === 'disable' || s === 'disabled' || s === 'false') return false;
  return null;
}

async function fetchJson(fetchImpl: FetchLike, url: string, method: 'GET' | 'POST', timeoutMs: number): Promise<Record<string, unknown> | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers: method === 'POST' ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
      body: method === 'POST' ? '{}' : undefined,
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const text = await res.text();
    if (!text.trim().startsWith('{')) return null;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeAuthSetting(env: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!env || env.code !== 200 || !isRecord(env.data)) return null;
  const d = env.data;
  // 1Panel v1/v2 登录设置接口均包含 panelName / isDemo / language 等特征字段
  if ('panelName' in d || 'isDemo' in d || 'needCaptcha' in d) return d;
  return null;
}

function extractApiFields(data: Record<string, unknown>): { apiKey: string; apiEnabled: boolean | null; ipWhiteList: string; panelName: string } {
  return {
    apiKey: str(data.apiKey ?? data.ApiKey),
    apiEnabled: parseApiEnabled(data.apiInterfaceStatus ?? data.ApiInterfaceStatus),
    ipWhiteList: str(data.ipWhiteList ?? data.IpWhiteList),
    panelName: str(data.panelName ?? data.PanelName),
  };
}

/** 从任意 http/https URL 提取规范化 origin（去掉路径与尾部斜杠）；非 http(s) 返回 null。 */
export function originFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** 探测目标站点是否为 1Panel（v2 优先，其次 v1）；若浏览器已登录，则尝试自动读取 API Key。 */
export async function detectOnePanel(rawUrl: string, opts: DiscoverOptions = {}): Promise<DiscoveredOnePanel | null> {
  const baseUrl = originFromUrl(rawUrl);
  if (!baseUrl) return null;
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 2500;

  let version: PanelApiVersion | null = null;
  let authData: Record<string, unknown> | null = null;
  for (const candidate of [
    { version: 'v2' as const, path: '/api/v2/core/auth/setting' },
    { version: 'v1' as const, path: '/api/v1/auth/setting' },
  ]) {
    const hit = looksLikeAuthSetting(await fetchJson(fetchImpl, baseUrl + candidate.path, 'GET', timeoutMs));
    if (hit) {
      version = candidate.version;
      authData = hit;
      break;
    }
  }
  if (!version || !authData) return null;

  let panelName = str(authData.panelName) || new URL(baseUrl).hostname;
  let loggedIn = false;
  let apiKey = '';
  let apiEnabled: boolean | null = null;
  let ipWhiteList = '';

  const apply = (env: Record<string, unknown> | null) => {
    if (!env || env.code !== 200 || !isRecord(env.data)) return false;
    loggedIn = true;
    const f = extractApiFields(env.data);
    if (f.apiKey && !apiKey) apiKey = f.apiKey;
    if (f.apiEnabled !== null && apiEnabled === null) apiEnabled = f.apiEnabled;
    if (f.ipWhiteList && !ipWhiteList) ipWhiteList = f.ipWhiteList;
    if (f.panelName) panelName = f.panelName;
    return true;
  };

  if (version === 'v2') {
    // 1Panel v2.x 新版通过 /core/auth/current 返回当前登录账号的 apiKey；旧版 v2 在 /core/settings/search 返回
    apply(await fetchJson(fetchImpl, `${baseUrl}/api/v2/core/auth/current`, 'GET', timeoutMs));
    if (!apiKey) {
      apply(await fetchJson(fetchImpl, `${baseUrl}/api/v2/core/settings/search`, 'POST', timeoutMs));
    }
  } else {
    apply(await fetchJson(fetchImpl, `${baseUrl}/api/v1/settings/search`, 'POST', timeoutMs));
  }

  return { baseUrl, version, panelName, loggedIn, apiKey, apiEnabled, ipWhiteList };
}

/** 判断探测到的面板地址是否已在用户配置的 1Panel 列表中。 */
export function findMatchingPanel<T extends { baseUrl: string }>(panels: T[], baseUrl: string): T | undefined {
  const target = originFromUrl(baseUrl);
  if (!target) return undefined;
  return panels.find((p) => originFromUrl(p.baseUrl) === target);
}
