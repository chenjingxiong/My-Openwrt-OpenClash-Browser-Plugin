// 一台路由器的连接上下文：ubus 会话 + 权限 + Clash API 句柄。
import { ClashClient, type ClashVersion } from './clash/client';
import { decryptText } from './crypto';
import { errMsg, hostFromUrl } from './util';
import { OpenWrtApi, type OpenClashUci } from './openwrt/api';
import { Capabilities, UbusClient } from './openwrt/ubus';
import { getLuciCookie, sessionStore } from './platform';
import type { RouterProfile, Settings } from './settings';

export type ClashStatus = 'ok' | 'auth' | 'unreachable' | 'unconfigured';

export interface RouterContext {
  profile: RouterProfile;
  ubus: UbusClient;
  api: OpenWrtApi;
  caps: Capabilities;
  /** 建立会话 + 权限探测耗时（ms），作为「到路由器的延迟」展示 */
  latencyMs: number;
  clash: ClashClient | null;
  clashStatus: ClashStatus;
  clashMessage: string;
  clashVersion: ClashVersion | null;
  ocUci: OpenClashUci | null;
}

export function createUbusClient(profile: RouterProfile, password: string): UbusClient {
  return new UbusClient({ baseUrl: profile.baseUrl, username: profile.username, password }, { sessionStore, getCookie: getLuciCookie });
}

/** Clash API 地址与密钥：手动设置优先，否则取 uci openclash（cn_port / dashboard_password）。 */
export async function makeClashClient(profile: RouterProfile, ocUci: OpenClashUci | null, settings: Settings): Promise<{ client: ClashClient | null; message: string }> {
  const host = hostFromUrl(profile.baseUrl);
  if (!host) return { client: null, message: '路由器地址无效' };
  const manualSecret = profile.clashSecretEnc ? await decryptText(profile.clashSecretEnc, settings.key) : '';
  const port = profile.clashPort ?? ocUci?.cnPort ?? 9090;
  const secret = manualSecret || ocUci?.dashboardPassword || '';
  return { client: new ClashClient(`http://${host}:${port}`, secret), message: '' };
}

/** 登录并探测权限；Clash API 可达性单独记录，不影响上下文建立。 */
export async function connectRouter(profile: RouterProfile, settings: Settings): Promise<RouterContext> {
  const password = profile.passwordEnc ? await decryptText(profile.passwordEnc, settings.key) : '';
  const ubus = createUbusClient(profile, password);
  const t0 = performance.now();
  const caps = await ubus.connect();
  const latencyMs = Math.round(performance.now() - t0);
  const api = new OpenWrtApi(ubus);
  const ocUci = caps.openclash ? await api.openClashUci().catch(() => null) : null;
  const { client, message } = await makeClashClient(profile, ocUci, settings);
  let clashStatus: ClashStatus = client ? 'ok' : 'unconfigured';
  let clashMessage = message;
  let clashVersion: ClashVersion | null = null;
  if (client) {
    try {
      clashVersion = await client.version();
    } catch (e) {
      clashMessage = errMsg(e);
      clashStatus = /认证失败/.test(clashMessage) ? 'auth' : 'unreachable';
    }
  }
  return { profile, ubus, api, caps, latencyMs, clash: client, clashStatus, clashMessage, clashVersion, ocUci };
}
