// mihomo（Clash Meta）RESTful API 客户端：/proxies /connections /rules /configs /version。
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class ClashError extends Error {
  constructor(
    readonly kind: 'auth' | 'notfound' | 'network' | 'api',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ClashError';
  }
}

export interface ClashVersion {
  version: string;
  meta: boolean;
}

export interface ClashConfigs {
  mode: 'rule' | 'global' | 'direct' | string;
  'allow-lan': boolean;
  'mixed-port': number;
  port: number;
  'socks-port': number;
  'tproxy-port': number;
  'log-level': string;
  tun?: Record<string, unknown>;
}

export interface DelayHistory {
  time: string;
  delay: number;
}

export interface ClashProxy {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  alive?: boolean;
  udp?: boolean;
  hidden?: boolean;
  icon?: string;
  testUrl?: string;
  history?: DelayHistory[];
  extra?: Record<string, unknown>;
}

export interface ClashProxies {
  proxies: Record<string, ClashProxy>;
}

export interface ClashConnectionMeta {
  network: string;
  type: string;
  sourceIP: string;
  destinationIP: string;
  sourcePort: string;
  destinationPort: string;
  host: string;
  dnsMode: string;
  process?: string;
  inboundName?: string;
  specialProxy?: string;
  specialRules?: string;
  remoteDestination?: string;
}

export interface ClashConnection {
  id: string;
  metadata: ClashConnectionMeta;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule: string;
  rulePayload: string;
  cur?: string;
}

export interface ClashConnections {
  downloadTotal: number;
  uploadTotal: number;
  connections: ClashConnection[] | null;
  memory?: number;
}

export interface ClashRuleExtra {
  disabled?: boolean;
  hitCount?: number;
  hitAt?: string;
  missCount?: number;
  missAt?: string;
}

export interface ClashRule {
  index: number;
  type: string;
  payload: string;
  proxy: string;
  size?: number;
  extra?: ClashRuleExtra;
}

export interface ClashRules {
  rules: ClashRule[];
}

export class ClashClient {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    baseUrl: string,
    readonly secret = '',
    fetchImpl?: FetchLike,
    private readonly timeoutMs = 15_000,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  static fromRouter(host: string, port: number, secret: string, fetchImpl?: FetchLike): ClashClient {
    return new ClashClient(`http://${host}:${port}`, secret, fetchImpl);
  }

  async version(): Promise<ClashVersion> {
    return this.get<ClashVersion>('/version');
  }

  async configs(): Promise<ClashConfigs> {
    return this.get<ClashConfigs>('/configs');
  }

  async setMode(mode: 'rule' | 'global' | 'direct'): Promise<void> {
    await this.request('PATCH', '/configs', { mode });
  }

  async proxies(): Promise<ClashProxies> {
    return this.get<ClashProxies>('/proxies');
  }

  async select(group: string, name: string): Promise<void> {
    await this.request('PUT', `/proxies/${encodeURIComponent(group)}`, { name });
  }

  async connections(): Promise<ClashConnections> {
    return this.get<ClashConnections>('/connections');
  }

  async closeConnection(id: string): Promise<void> {
    await this.request('DELETE', `/connections/${encodeURIComponent(id)}`);
  }

  async closeAllConnections(): Promise<void> {
    await this.request('DELETE', '/connections');
  }

  async rules(): Promise<ClashRule[]> {
    const r = await this.get<ClashRules>('/rules');
    return Array.isArray(r.rules) ? r.rules : [];
  }

  /** 节点/策略组延迟测试；超时或失败时抛出 ClashError('api')。 */
  async delay(name: string, timeoutMs = 5000, url = 'https://www.gstatic.com/generate_204'): Promise<number> {
    const q = `?timeout=${timeoutMs}&url=${encodeURIComponent(url)}`;
    try {
      const r = await this.get<{ delay?: number; message?: string }>(`/proxies/${encodeURIComponent(name)}/delay${q}`, timeoutMs + 5000);
      if (typeof r.delay !== 'number') throw new ClashError('api', r.message || '测速无结果');
      return r.delay;
    } catch (e) {
      if (e instanceof ClashError && e.kind === 'api') throw e;
      const msg = e instanceof ClashError ? e.message : String(e);
      throw new ClashError('api', e instanceof ClashError && e.kind === 'auth' ? msg : '超时或不可达', e instanceof ClashError ? e.status : undefined);
    }
  }

  // ---------- 内部 ----------

  private async get<T>(path: string, timeoutMs = this.timeoutMs): Promise<T> {
    const res = await this.request('GET', path, undefined, timeoutMs);
    return (await res.json()) as T;
  }

  private async request(method: string, path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers: Record<string, string> = {};
    if (this.secret) headers.authorization = `Bearer ${this.secret}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      const res = await this.fetchImpl(this.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      if (res.status === 401) throw new ClashError('auth', 'Clash API 认证失败：API 密钥不正确', 401);
      if (res.status === 404) throw new ClashError('notfound', `Clash API 无此接口：${path}`, 404);
      if (!res.ok) {
        let detail = '';
        try {
          const j = (await res.json()) as { message?: string };
          detail = j.message ?? '';
        } catch {
          // 无 JSON 体
        }
        throw new ClashError('api', `Clash API ${res.status}${detail ? `: ${detail}` : ''}`, res.status);
      }
      return res;
    } catch (e) {
      if (e instanceof ClashError) throw e;
      const aborted = e instanceof Error && e.name === 'AbortError';
      throw new ClashError('network', aborted ? 'Clash API 连接超时' : `无法连接 Clash API: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
