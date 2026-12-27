// OpenWrt ubus JSON-RPC 客户端（uhttpd `/ubus` 端点）。
//
// 登录策略：优先 ubus `session.login`（固件 /etc/config/rpcd 给 root 完整 ACL 时可用，如 ImmortalWrt/OpenWrt 官方默认）；
// 若该会话权限不足且提供了 getCookie，则回退到 LuCI 表单登录（sysauth cookie 中的 sid 即 ubus 会话）。
import { asNumber, asString, isRecord } from '../guards';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface SessionStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface RouterAuth {
  baseUrl: string;
  username: string;
  password: string;
}

export interface UbusOptions {
  fetchImpl?: FetchLike;
  sessionStore?: SessionStore;
  /** 读取 LuCI 登录后浏览器保存的 cookie 值（扩展内用 chrome.cookies 实现）。 */
  getCookie?: (baseUrl: string, names: string[]) => Promise<string | undefined>;
  timeoutMs?: number;
  now?: () => number;
}

export type UbusErrorKind = 'auth' | 'denied' | 'timeout' | 'notfound' | 'ubus' | 'network';

export class UbusError extends Error {
  constructor(
    readonly kind: UbusErrorKind,
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'UbusError';
  }
}

export interface Capabilities {
  /** system.board / system.info */
  system: boolean;
  /** network.interface dump */
  network: boolean;
  /** uci dhcp 读写（DHCP 静态绑定、DNS 记录） */
  dhcp: boolean;
  /** uci openclash 读取 */
  openclash: boolean;
  /** file.read / write（OpenClash 自定义规则文件等） */
  file: boolean;
  /** file.exec（重载 dnsmasq、重启 OpenClash） */
  exec: boolean;
  /** luci.* 辅助方法（conntrack、CPU） */
  luci: boolean;
  /** service.list（OpenClash 运行状态） */
  service: boolean;
}

export const NO_CAPS: Capabilities = { system: false, network: false, dhcp: false, openclash: false, file: false, exec: false, luci: false, service: false };

export const capCount = (c: Capabilities) => Object.values(c).filter(Boolean).length;

interface RpcResponse {
  jsonrpc?: string;
  id?: number;
  result?: unknown[];
  error?: { code: number; message: string };
}

const ANON_SID = '0'.repeat(32);
const RPC_DENIED = -32002;
const RPC_NOT_FOUND = -32000;
const UBUS_TIMEOUT = 7;
const LUCI_COOKIE_NAMES = ['sysauth_http', 'sysauth_https', 'sysauth'];

export class UbusClient {
  readonly baseUrl: string;
  private sid: string | null = null;
  private sidLoaded = false;
  private via: 'ubus' | 'luci' = 'ubus';
  private expiresAt = 0;
  private reqId = 0;
  private readonly denied = new Set<string>();
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private storeKey: string;

  constructor(
    readonly auth: RouterAuth,
    private readonly opts: UbusOptions = {},
  ) {
    this.baseUrl = auth.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = opts.now ?? (() => Date.now());
    this.timeoutMs = opts.timeoutMs ?? 35_000;
    this.storeKey = `ubus:${this.baseUrl}:${auth.username}`;
  }

  get sessionSource(): 'ubus' | 'luci' | null {
    return this.sid ? this.via : null;
  }

  // ---------- 登录与会话 ----------

  async login(force = false): Promise<void> {
    if (!this.sidLoaded) await this.loadStoredSession();
    if (!force && this.sid && this.expiresAt > this.now() + 5_000) return;
    const { sid, timeout } = await this.loginViaUbus();
    this.sid = sid;
    this.via = 'ubus';
    this.expiresAt = this.now() + Math.max(30, timeout - 10) * 1000;
    this.sidLoaded = true;
    this.denied.clear();
    await this.opts.sessionStore?.set(this.storeKey, JSON.stringify({ sid, via: this.via, expiresAt: this.expiresAt }));
  }

  /** LuCI 表单登录并替换当前会话；失败返回 false。 */
  async switchToLuciLogin(): Promise<boolean> {
    const body = new URLSearchParams({ luci_username: this.auth.username, luci_password: this.auth.password }).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let status = 0;
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/cgi-bin/luci/`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
        credentials: 'include',
        redirect: 'follow',
        signal: ctrl.signal,
      });
      status = res.status;
      await res.arrayBuffer();
    } catch (e) {
      clearTimeout(timer);
      throw new UbusError('network', this.networkMessage(e));
    }
    clearTimeout(timer);
    if (status >= 400) return false;
    const sid = this.opts.getCookie && (await this.opts.getCookie(this.baseUrl, LUCI_COOKIE_NAMES));
    if (!sid) return false;
    this.sid = sid;
    this.via = 'luci';
    this.expiresAt = this.now() + 4 * 60_000;
    this.sidLoaded = true;
    this.denied.clear();
    await this.opts.sessionStore?.set(this.storeKey, JSON.stringify({ sid, via: this.via, expiresAt: this.expiresAt }));
    return true;
  }

  async logout(): Promise<void> {
    if (this.sid) await this.callOnce('session', 'destroy', { ubus_rpc_session: this.sid }).catch(() => undefined);
    this.sid = null;
    this.expiresAt = 0;
    this.sidLoaded = true;
    await this.opts.sessionStore?.delete(this.storeKey);
  }

  // ---------- 调用 ----------

  async call<T = Record<string, unknown>>(obj: string, method: string, args: Record<string, unknown> = {}): Promise<T> {
    await this.login();
    const key = `${obj}.${method}`;
    let res = await this.post([this.sid, obj, method, args]);
    if (res.error?.code === RPC_DENIED && !this.denied.has(key)) {
      await this.relogin();
      res = await this.post([this.sid, obj, method, args]);
      if (res.error?.code === RPC_DENIED) this.denied.add(key);
    }
    // ubus 返回的是松散 JSON，具体形状由调用方按 T 解释
    const data: unknown = this.unwrap(res, obj, method);
    return data as T;
  }

  /** 单次调用：不自动重登录（刚登录后的权限探测用）。 */
  private async callOnce(obj: string, method: string, args: Record<string, unknown> = {}): Promise<unknown> {
    await this.login();
    return this.unwrap(await this.post([this.sid, obj, method, args]), obj, method);
  }

  /** 按当前会话来源重新登录：LuCI 会话优先走表单登录，失败再回退 ubus 登录。 */
  private async relogin(): Promise<void> {
    if (this.via === 'luci' && this.opts.getCookie && (await this.switchToLuciLogin().catch(() => false))) return;
    await this.login(true);
  }

  /** 权限探测：逐个真实调用（session.access 对 exec 等不可靠）。 */
  async probe(): Promise<Capabilities> {
    const test = async (obj: string, method: string, args: Record<string, unknown> = {}): Promise<boolean> => {
      try {
        await this.callOnce(obj, method, args);
        return true;
      } catch (e) {
        if (e instanceof UbusError && (e.kind === 'denied' || e.kind === 'notfound')) return false;
        if (e instanceof UbusError && e.kind === 'ubus') return true;
        throw e;
      }
    };
    const [system, network, dhcp, openclash, file, exec, luci, service] = await Promise.all([
      test('system', 'board'),
      test('network.interface', 'dump'),
      test('uci', 'get', { config: 'dhcp' }),
      test('uci', 'get', { config: 'openclash' }),
      test('file', 'stat', { path: '/etc/openclash/custom/openclash_custom_rules.list' }),
      test('file', 'exec', { command: '/bin/true' }),
      test('luci', 'getCPUUsage'),
      test('service', 'list', { name: 'openclash' }),
    ]);
    return { system, network, dhcp, openclash, file, exec, luci, service };
  }

  /**
   * 建立会话并探测权限。ubus 登录后若所有关键能力都被拒，且宿主提供了 getCookie，则尝试 LuCI 表单登录再探测一次。
   */
  async connect(): Promise<Capabilities> {
    await this.login(true);
    let caps = await this.probe();
    if (caps.system || caps.dhcp || caps.file || !this.opts.getCookie) return caps;
    if (await this.switchToLuciLogin()) {
      const luciCaps = await this.probe();
      if (capCount(luciCaps) > capCount(caps)) caps = luciCaps;
    }
    return caps;
  }

  // ---------- 内部 ----------

  private async loadStoredSession(): Promise<void> {
    this.sidLoaded = true;
    const raw = await this.opts.sessionStore?.get(this.storeKey).catch(() => undefined);
    if (!raw) return;
    try {
      const s = JSON.parse(raw) as { sid?: string; via?: 'ubus' | 'luci'; expiresAt?: number };
      if (s.sid && (s.expiresAt ?? 0) > this.now()) {
        this.sid = s.sid;
        this.via = s.via === 'luci' ? 'luci' : 'ubus';
        this.expiresAt = s.expiresAt ?? 0;
      }
    } catch {
      // 损坏的缓存会话：忽略，走重新登录
    }
  }

  private async loginViaUbus(): Promise<{ sid: string; timeout: number }> {
    const res = await this.post([ANON_SID, 'session', 'login', { username: this.auth.username, password: this.auth.password }]);
    if (res.error?.code === RPC_DENIED) throw new UbusError('auth', '用户名或密码错误');
    if (res.error) throw new UbusError('auth', `登录失败: ${res.error.message} (${res.error.code})`);
    const data = res.result?.[1];
    const sid = isRecord(data) ? asString(data.ubus_rpc_session) : undefined;
    if (res.result?.[0] !== 0 || !sid) throw new UbusError('auth', '登录失败: 路由器未返回会话');
    const expires = isRecord(data) ? asNumber(data.expires) : undefined;
    const timeout = isRecord(data) ? asNumber(data.timeout) : undefined;
    return { sid, timeout: expires ?? timeout ?? 300 };
  }

  private async post(params: unknown[]): Promise<RpcResponse> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/ubus`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.reqId, method: 'call', params }),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new UbusError('network', `HTTP ${res.status}${res.status === 404 ? '（/ubus 不存在，目标不是 OpenWrt 或地址有误）' : ''}`);
      if (!text.trim()) throw new UbusError('timeout', 'ubus 调用超时（30 秒无响应）');
      try {
        return JSON.parse(text) as RpcResponse;
      } catch {
        throw new UbusError('network', '响应不是 JSON（目标可能不是 OpenWrt）');
      }
    } catch (e) {
      if (e instanceof UbusError) throw e;
      throw new UbusError('network', this.networkMessage(e));
    } finally {
      clearTimeout(timer);
    }
  }

  private networkMessage(e: unknown): string {
    const name = e instanceof Error ? e.name : '';
    if (name === 'AbortError') return `连接超时（${Math.round(this.timeoutMs / 1000)} 秒）`;
    const msg = e instanceof Error ? e.message : String(e);
    return `无法连接路由器: ${msg}`;
  }

  private unwrap(res: RpcResponse, obj: string, method: string): unknown {
    if (res.error) {
      const { code, message } = res.error;
      if (code === RPC_DENIED) throw new UbusError('denied', `${obj}.${method}: 权限不足（该固件未授予 root 完整 ubus 权限）`, code);
      if (code === RPC_NOT_FOUND) throw new UbusError('notfound', `${obj}.${method}: 对象或方法不存在`, code);
      throw new UbusError('ubus', `${obj}.${method}: ${message}`, code);
    }
    const rawCode = res.result?.[0];
    const data = res.result?.[1];
    const code = typeof rawCode === 'number' ? rawCode : undefined;
    if (code === undefined) throw new UbusError('timeout', `${obj}.${method}: ubus 调用超时`);
    if (code === UBUS_TIMEOUT) throw new UbusError('timeout', `${obj}.${method}: ubus 调用超时`);
    if (code === 4) throw new UbusError('notfound', `${obj}.${method}: 未找到`);
    if (code === 6) throw new UbusError('denied', `${obj}.${method}: 权限不足`, code);
    // rpcd 的部分方法（如 luci.getRealtimeStats）以 code 0 + {error} 报告参数错误
    if (isRecord(data) && typeof data.error === 'string') throw new UbusError('ubus', `${obj}.${method}: ${data.error}`, code);
    if (code !== 0) {
      throw new UbusError('ubus', `${obj}.${method}: ubus 状态 ${code}`, code);
    }
    return data;
  }
}
