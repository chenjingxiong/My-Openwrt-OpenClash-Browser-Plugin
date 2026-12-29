// 1Panel 面板 API 客户端（/api/v1 与 /api/v2 自适应）。
// 鉴权：请求头 1Panel-Token = md5("1panel" + apiKey + 秒级时间戳)，1Panel-Timestamp = 该时间戳；
// 面板需在「面板设置 → API」开启接口，并把本机出口 IP 加入 IP 白名单。
// 响应统一为 { code, message, data }：code === 200 成功；业务错误时 HTTP 可能仍为 200。
import { asArray, isRecord } from '../guards';
import { md5 } from './md5';

export type PanelApiVersion = 'v1' | 'v2';
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type OnePanelErrorKind = 'auth' | 'network' | 'format' | 'api' | 'notfound';

export class OnePanelError extends Error {
  constructor(
    message: string,
    readonly kind: OnePanelErrorKind,
    readonly code?: number,
  ) {
    super(message);
    this.name = 'OnePanelError';
  }
}

// ---------- 数据类型 ----------

export interface PanelWebsite {
  id: number;
  primaryDomain: string;
  alias: string;
  /** proxy | static | deployment | runtime | subsite | stream */
  type: string;
  /** HTTP | HTTPS | TCP/UDP */
  protocol: string;
  /** Running | Stopped */
  status: string;
  remark: string;
  groupId: number;
  sslStatus: string;
  sslExpireDate: string;
  sslDomainMismatch: boolean;
  sitePath: string;
  appName: string;
  createdAt: string;
  httpConfig: string;
  /** 仅反向代理站点：创建时填写的目标（后续在面板中编辑反代后可能不同，以 proxies() 实时结果为准） */
  proxy: string;
}

export interface PanelProxy {
  id: number;
  name: string;
  modifier: string;
  match: string;
  proxyPass: string;
  proxyHost: string;
  enable: boolean;
  cache: boolean;
  cacheTime: number;
  cacheUnit: string;
  serverCacheTime: number;
  serverCacheUnit: string;
  sni: boolean;
  proxySSLName: string;
  sslVerify: boolean;
  content: string;
  filePath: string;
  serviceStatus: string;
}

export interface ProxyInput {
  websiteId: number;
  operate: 'create' | 'edit';
  name: string;
  modifier: string;
  match: string;
  proxyPass: string;
  proxyHost: string;
  cache?: boolean;
  cacheTime?: number;
  cacheUnit?: string;
  sni?: boolean;
  proxySSLName?: string;
  sslVerify?: boolean;
}

export interface PanelGroup {
  id: number;
  name: string;
  type: string;
  isDefault: boolean;
}

export interface PanelCertificate {
  id: number;
  primaryDomain: string;
  /** 逗号分隔的全部域名（含泛域名） */
  domains: string;
  provider: string;
  type: string;
  /** init | applying | ready | error | applyError */
  status: string;
  expireDate: string;
  startDate: string;
  organization: string;
  autoRenew: boolean;
  keyType: string;
  hasPem: boolean;
  acmeAccountId: number;
  dnsAccountId: number;
  description: string;
  createdAt: string;
  message: string;
}

export interface PanelAcmeAccount {
  id: number;
  email: string;
  type: string;
  keyType: string;
}

export interface PanelDnsAccount {
  id: number;
  name: string;
  type: string;
}

export interface PanelDomain {
  id: number;
  domain: string;
  port: number;
  ssl: boolean;
}

export interface HttpsConfig {
  enable: boolean;
  httpConfig: string;
  sslProtocol: string[];
  algorithm: string;
  hsts: boolean;
  hstsIncludeSubDomains: boolean;
  http3: boolean;
  httpsPort: string;
  ssl: PanelCertificate | null;
}

export interface HttpsUpdate {
  websiteId: number;
  enable: boolean;
  type: 'existed' | 'manual';
  websiteSSLId?: number;
  privateKey?: string;
  certificate?: string;
  /** HTTPSOnly | HTTPAlso | HTTPToHTTPS */
  httpConfig: string;
  sslProtocol: string[];
  algorithm: string;
  hsts: boolean;
  hstsIncludeSubDomains?: boolean;
}

export interface CertificateApplyInput {
  primaryDomain: string;
  otherDomains: string[];
  acmeAccountId: number;
  dnsAccountId: number;
  keyType: string;
  autoRenew?: boolean;
}

export interface CreateProxySiteInput {
  primaryDomain: string;
  alias: string;
  otherDomains: string[];
  /** 0 = 面板默认 HTTP 端口（通常 80） */
  listenPort: number;
  /** 反向代理目标，如 http://192.168.1.10:3000 */
  proxy: string;
  groupId: number;
  remark?: string;
}

// ---------- 解析 ----------

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : fallback);
const num = (v: unknown): number => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return 0;
};
const bool = (v: unknown): boolean => v === true || v === 'true' || v === 1;

function parseWebsite(r: Record<string, unknown>): PanelWebsite {
  return {
    id: num(r.id),
    primaryDomain: str(r.primaryDomain),
    alias: str(r.alias),
    type: str(r.type),
    protocol: str(r.protocol),
    status: str(r.status),
    remark: str(r.remark),
    groupId: num(r.webSiteGroupId ?? r.websiteGroupId),
    sslStatus: str(r.sslStatus),
    sslExpireDate: str(r.sslExpireDate),
    sslDomainMismatch: bool(r.sslDomainMismatch),
    sitePath: str(r.sitePath),
    appName: str(r.appName),
    createdAt: str(r.createdAt),
    httpConfig: str(r.httpConfig),
    proxy: str(r.proxy),
  };
}

function parseProxy(r: Record<string, unknown>): PanelProxy {
  return {
    id: num(r.id),
    name: str(r.name),
    modifier: str(r.modifier),
    match: str(r.match),
    proxyPass: str(r.proxyPass),
    proxyHost: str(r.proxyHost),
    enable: bool(r.enable),
    cache: bool(r.cache),
    cacheTime: num(r.cacheTime),
    cacheUnit: str(r.cacheUnit),
    serverCacheTime: num(r.serverCacheTime),
    serverCacheUnit: str(r.serverCacheUnit),
    sni: bool(r.sni),
    proxySSLName: str(r.proxySSLName),
    sslVerify: bool(r.sslVerify),
    content: str(r.content),
    filePath: str(r.filePath),
    serviceStatus: str(r.serviceStatus),
  };
}

export function parseCertificate(r: Record<string, unknown>): PanelCertificate {
  return {
    id: num(r.id),
    primaryDomain: str(r.primaryDomain),
    domains: str(r.domains),
    provider: str(r.provider),
    type: str(r.type),
    status: str(r.status),
    expireDate: str(r.expireDate),
    startDate: str(r.startDate),
    organization: str(r.organization),
    autoRenew: bool(r.autoRenew),
    keyType: str(r.keyType),
    hasPem: str(r.pem).trim() !== '',
    acmeAccountId: num(r.acmeAccountId),
    dnsAccountId: num(r.dnsAccountId),
    description: str(r.description),
    createdAt: str(r.createdAt),
    message: str(r.message),
  };
}

function parseAcme(r: Record<string, unknown>): PanelAcmeAccount {
  return { id: num(r.id), email: str(r.email), type: str(r.type), keyType: str(r.keyType) };
}

function parseDnsAccount(r: Record<string, unknown>): PanelDnsAccount {
  return { id: num(r.id), name: str(r.name), type: str(r.type) };
}

function parseDomain(r: Record<string, unknown>): PanelDomain {
  return { id: num(r.id), domain: str(r.domain), port: num(r.port), ssl: bool(r.ssl) };
}

function parseHttps(r: Record<string, unknown>): HttpsConfig {
  return {
    enable: bool(r.enable),
    httpConfig: str(r.httpConfig),
    sslProtocol: asArray(r.SSLProtocol)?.filter((p): p is string => typeof p === 'string') ?? [],
    algorithm: str(r.algorithm),
    hsts: bool(r.hsts),
    hstsIncludeSubDomains: bool(r.hstsIncludeSubDomains),
    http3: bool(r.http3),
    httpsPort: str(r.httpsPort),
    ssl: isRecord(r.SSL) && num(r.SSL.id) > 0 ? parseCertificate(r.SSL) : null,
  };
}

const records = (data: unknown): Record<string, unknown>[] => (asArray(data) ?? []).filter(isRecord);
const pageItems = (data: unknown): Record<string, unknown>[] => (isRecord(data) ? asArray(data.items) ?? [] : asArray(data) ?? []).filter(isRecord);

// ---------- 客户端 ----------

/** 列表接口分页大小（网站 / 证书） */
export const PANEL_PAGE_SIZE = 200;
/** 证书申请（ACME DNS-01）为面板端异步任务，轮询上限 */
export const CERT_APPLY_TIMEOUT_MS = 300_000;

export interface ConnectOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  now?: () => number;
}

export class OnePanelClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    readonly apiKey: string,
    readonly version: PanelApiVersion,
    private readonly fetchImpl: FetchLike,
    private readonly timeoutMs = 20_000,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /** 当前接口版本的默认证书密钥类型（v2 为 EC256，v1 为 P256）。 */
  get keyType(): string {
    return this.version === 'v2' ? 'EC256' : 'P256';
  }

  /** 发送请求并解析 { code, message, data } 信封；成功返回 data。 */
  async request<T = void>(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    const ts = String(Math.floor(this.now() / 1000));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/${this.version}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'accept-language': 'zh-CN',
          '1Panel-Token': md5(`1panel${this.apiKey}${ts}`),
          '1Panel-Timestamp': ts,
        },
        body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
        signal: ctrl.signal,
        credentials: 'omit',
        cache: 'no-store',
      });
      text = await res.text();
    } catch (e) {
      const aborted = e instanceof Error && e.name === 'AbortError';
      throw new OnePanelError(aborted ? '请求超时' : `无法连接 1Panel：${e instanceof Error ? e.message : String(e)}`, 'network');
    } finally {
      clearTimeout(timer);
    }
    let env: unknown = null;
    try {
      env = JSON.parse(text);
    } catch {
      env = null;
    }
    if (!isRecord(env) || typeof env.code !== 'number') {
      if (res.status === 404 || res.status === 403 || res.status === 405) throw new OnePanelError(`接口不存在或无权访问（HTTP ${res.status}）`, 'notfound', res.status);
      throw new OnePanelError(`面板返回了非 JSON 响应（HTTP ${res.status}），地址是否指向 1Panel？`, 'format', res.status);
    }
    if (env.code === 200) return (env.data ?? undefined) as T;
    throw mapPanelError(env.code, typeof env.message === 'string' ? env.message : '');
  }

  // ---------- 连通性 ----------

  async ping(): Promise<number> {
    const data = await this.request<unknown>('POST', '/websites/search', {
      page: 1,
      pageSize: 1,
      name: '',
      orderBy: 'primary_domain',
      order: 'ascending',
      websiteGroupId: 0,
    });
    return isRecord(data) ? num(data.total) : 0;
  }

  // ---------- 网站 ----------

  /** 全部网站：/websites/search 提供运行与证书状态，/websites/list 补充反代目标与分组。 */
  async listWebsites(): Promise<PanelWebsite[]> {
    const byId = new Map<number, PanelWebsite>();
    let page = 1;
    for (;;) {
      const data = await this.request<unknown>('POST', '/websites/search', {
        page,
        pageSize: PANEL_PAGE_SIZE,
        name: '',
        orderBy: 'primary_domain',
        order: 'ascending',
        websiteGroupId: 0,
      });
      const items = pageItems(data);
      for (const raw of items) {
        const w = parseWebsite(raw);
        byId.set(w.id, w);
      }
      const total = isRecord(data) ? num(data.total) : items.length;
      if (items.length === 0 || page * PANEL_PAGE_SIZE >= total) break;
      page += 1;
    }
    const list = await this.request<unknown>('GET', '/websites/list').catch(() => null);
    for (const raw of records(list)) {
      const w = parseWebsite(raw);
      const prev = byId.get(w.id);
      if (prev) {
        prev.proxy = w.proxy || prev.proxy;
        prev.groupId = w.groupId || prev.groupId;
        prev.httpConfig = w.httpConfig || prev.httpConfig;
        prev.remark = w.remark || prev.remark;
        if (!prev.protocol) prev.protocol = w.protocol;
      } else {
        byId.set(w.id, w);
      }
    }
    return [...byId.values()];
  }

  async findWebsiteByAlias(alias: string): Promise<PanelWebsite | undefined> {
    return (await this.listWebsites()).find((w) => w.alias.toLowerCase() === alias.toLowerCase());
  }

  async operateWebsite(id: number, operate: 'start' | 'stop'): Promise<void> {
    await this.request('POST', '/websites/operate', { id, operate });
  }

  async deleteWebsite(id: number): Promise<void> {
    await this.request('POST', '/websites/del', { id, deleteApp: false, deleteBackup: false, forceDelete: false, deleteDB: false });
  }

  /** 创建反向代理类型的网站（v1 用 primaryDomain/otherDomains，v2 用 domains 数组，两套字段一并发送，对面版本忽略多余字段）。 */
  async createProxySite(input: CreateProxySiteInput): Promise<void> {
    const portSuffix = input.listenPort > 0 ? `:${input.listenPort}` : '';
    await this.request('POST', '/websites', {
      type: 'proxy',
      alias: input.alias,
      remark: input.remark ?? '',
      proxy: input.proxy,
      webSiteGroupID: input.groupId,
      IPV6: false,
      primaryDomain: `${input.primaryDomain}${portSuffix}`,
      otherDomains: input.otherDomains.join('\n'),
      domains: [input.primaryDomain, ...input.otherDomains].map((domain) => ({ domain, port: input.listenPort, ssl: false, allowFirewall: false })),
    });
  }

  // ---------- 域名 ----------

  async domains(websiteId: number): Promise<PanelDomain[]> {
    return records(await this.request('GET', `/websites/domains/${websiteId}`)).map(parseDomain);
  }

  async addDomains(websiteId: number, domains: string[], port: number): Promise<PanelDomain[]> {
    const body =
      this.version === 'v2'
        ? { websiteID: websiteId, domains: domains.map((domain) => ({ domain, port, ssl: false })) }
        : { websiteID: websiteId, domains: domains.join('\n') };
    return records(await this.request('POST', '/websites/domains', body)).map(parseDomain);
  }

  async deleteDomain(id: number): Promise<void> {
    await this.request('POST', '/websites/domains/del', { id });
  }

  // ---------- 反向代理 ----------

  async proxies(websiteId: number): Promise<PanelProxy[]> {
    return records(await this.request('POST', '/websites/proxies', { id: websiteId })).map(parseProxy);
  }

  async upsertProxy(input: ProxyInput): Promise<void> {
    await this.request('POST', '/websites/proxies/update', {
      id: input.websiteId,
      operate: input.operate,
      enable: true,
      cache: input.cache ?? false,
      cacheTime: input.cacheTime ?? 0,
      cacheUnit: input.cacheUnit ?? 'm',
      serverCacheTime: 0,
      serverCacheUnit: 'm',
      name: input.name,
      modifier: input.modifier,
      match: input.match,
      proxyPass: input.proxyPass,
      proxyHost: input.proxyHost,
      content: '',
      filePath: '',
      replaces: {},
      sni: input.sni ?? false,
      proxySSLName: input.proxySSLName ?? '',
      sslVerify: input.sslVerify ?? false,
    });
  }

  /** 启用 / 停用一条反代规则；仅新版面板提供该接口。 */
  async setProxyEnabled(websiteId: number, name: string, enable: boolean): Promise<void> {
    const status = enable ? 'enable' : 'disable';
    try {
      await this.request('POST', '/websites/proxies/update', { id: websiteId, operate: status, name });
    } catch (e) {
      if (!(e instanceof OnePanelError) || e.kind === 'auth' || e.kind === 'network') throw e;
      try {
        await this.request('POST', '/websites/proxies/status', { id: websiteId, name, status });
      } catch {
        throw new OnePanelError('当前 1Panel 版本的 API 不支持启用 / 停用反向代理规则，请在面板中操作', 'api');
      }
    }
  }

  /** 删除一条反代规则；不同版本的接口路径不同，逐一尝试。 */
  async deleteProxy(websiteId: number, name: string): Promise<void> {
    const attempts: Array<() => Promise<void>> = [
      () => this.request('POST', '/websites/proxies/delete', { id: websiteId, name }),
      () => this.request('POST', '/websites/proxies/del', { id: websiteId, name }),
      () => this.request('POST', '/websites/proxies/update', { id: websiteId, operate: 'delete', name }),
    ];
    let last: unknown = null;
    for (const attempt of attempts) {
      try {
        await attempt();
        return;
      } catch (e) {
        last = e;
        if (e instanceof OnePanelError && (e.kind === 'auth' || e.kind === 'network')) throw e;
      }
    }
    const detail = last instanceof OnePanelError ? `：${last.message}` : '';
    throw new OnePanelError(`当前 1Panel 版本的 API 不支持删除反向代理规则，请在面板中操作${detail}`, 'api');
  }

  // ---------- 分组 / 证书 / 账户 ----------

  async groups(): Promise<PanelGroup[]> {
    return records(await this.request('POST', '/groups/search', { type: 'website' })).map((r) => ({ id: num(r.id), name: str(r.name), type: str(r.type), isDefault: bool(r.isDefault) }));
  }

  async certificates(): Promise<PanelCertificate[]> {
    const out: PanelCertificate[] = [];
    let page = 1;
    for (;;) {
      const data = await this.request<unknown>('POST', '/websites/ssl/search', { page, pageSize: PANEL_PAGE_SIZE });
      const items = pageItems(data);
      out.push(...items.map(parseCertificate));
      const total = isRecord(data) ? num(data.total) : items.length;
      if (items.length === 0 || page * PANEL_PAGE_SIZE >= total) break;
      page += 1;
    }
    return out;
  }

  async certificate(id: number): Promise<PanelCertificate> {
    return parseCertificate((await this.request<Record<string, unknown>>('GET', `/websites/ssl/${id}`)) ?? {});
  }

  async acmeAccounts(): Promise<PanelAcmeAccount[]> {
    return pageItems(await this.request('POST', '/websites/acme/search', { page: 1, pageSize: 100 })).map(parseAcme);
  }

  async dnsAccounts(): Promise<PanelDnsAccount[]> {
    return pageItems(await this.request('POST', '/websites/dns/search', { page: 1, pageSize: 100 })).map(parseDnsAccount);
  }

  // ---------- HTTPS ----------

  async httpsConfig(websiteId: number): Promise<HttpsConfig> {
    return parseHttps((await this.request<Record<string, unknown>>('GET', `/websites/${websiteId}/https`)) ?? {});
  }

  async updateHttps(req: HttpsUpdate): Promise<void> {
    await this.request('POST', `/websites/${req.websiteId}/https`, {
      websiteId: req.websiteId,
      enable: req.enable,
      type: req.type,
      websiteSSLId: req.websiteSSLId ?? 0,
      privateKey: req.privateKey ?? '',
      certificate: req.certificate ?? '',
      privateKeyPath: '',
      certificatePath: '',
      importType: req.type === 'manual' ? 'paste' : '',
      httpConfig: req.httpConfig,
      SSLProtocol: req.sslProtocol,
      algorithm: req.algorithm,
      hsts: req.hsts,
      hstsIncludeSubDomains: req.hstsIncludeSubDomains ?? false,
      http3: false,
    });
  }

  /**
   * 通过 ACME 账户 + DNS 账户申请新证书（DNS-01）。面板端异步签发，返回证书编号；
   * 需再调用 waitForCertificate() 等待 status 变为 ready 后才能绑定到网站。
   */
  async applyCertificate(input: CertificateApplyInput): Promise<number> {
    const data = await this.request<Record<string, unknown>>(
      'POST',
      '/websites/ssl',
      {
        primaryDomain: input.primaryDomain,
        otherDomains: input.otherDomains.join('\n'),
        provider: 'dnsAccount',
        acmeAccountId: input.acmeAccountId,
        dnsAccountId: input.dnsAccountId,
        autoRenew: input.autoRenew ?? true,
        keyType: input.keyType,
        apply: true,
        description: '',
      },
      Math.max(this.timeoutMs, 120_000),
    );
    const id = isRecord(data) ? num(data.id) : 0;
    if (id > 0) return id;
    // 个别版本不回显 id：按主域名取最新的申请中记录
    const match = (await this.certificates()).filter((c) => c.primaryDomain === input.primaryDomain).sort((a, b) => b.id - a.id)[0];
    if (!match) throw new OnePanelError('面板未返回证书编号，请到「网站 → 证书」查看申请进度', 'format');
    return match.id;
  }

  /** 轮询证书状态直到签发完成；失败或超时抛出带原因的错误。 */
  async waitForCertificate(id: number, opts: { timeoutMs?: number; intervalMs?: number; onPoll?: (cert: PanelCertificate) => void } = {}): Promise<PanelCertificate> {
    const timeoutMs = opts.timeoutMs ?? CERT_APPLY_TIMEOUT_MS;
    const intervalMs = opts.intervalMs ?? 3000;
    const deadline = this.now() + timeoutMs;
    for (;;) {
      const cert = await this.certificate(id);
      opts.onPoll?.(cert);
      if (cert.hasPem && (cert.status === 'ready' || cert.status === 'success')) return cert;
      if (cert.status === 'error' || cert.status === 'applyError') throw new OnePanelError(`证书申请失败：${cert.message || cert.status}`, 'api');
      if (this.now() >= deadline) throw new OnePanelError('证书申请超时（可在面板「网站 → 证书」查看进度与日志）', 'api');
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
}

// ---------- 错误映射 ----------

/** 去掉面板错误信息里的通用前缀（内部错误: … / ErrInternalServer: …）。 */
export function cleanPanelMessage(message: string): string {
  return message
    .replace(/^(内部错误|内部服务器错误|Internal Server Error|ErrInternalServer)\s*[:：]\s*/i, '')
    .replace(/^ErrInvalidParams\s*[:：]\s*/i, '参数无效：')
    .trim();
}

const BUSINESS_HINTS: [RegExp, string][] = [
  [/ErrDomainIsUsed/i, '该域名在此面板上已被其他网站使用'],
  [/ErrAliasIsExist/i, '网站别名已存在，请更换'],
  [/ErrNameIsExist/i, '名称已存在'],
  [/ErrPortExist|ErrPortInUsed/i, '监听端口已被占用'],
  [/ErrSSLValid/i, '证书内容为空或无效（证书可能仍在申请中）'],
  [/ErrDomainFormat/i, '域名格式无效'],
  [/ErrApiConfigStatusInvalid|ApiConfigStatus/i, '面板未开启 API 接口：请在「面板设置 → API」中开启'],
  [/ErrApiConfigIPInvalid|IP\s*不在白名单|IP.*(whitelist|white list)/i, '本机出口 IP 不在面板 API 白名单：请在「面板设置 → API」的 IP 白名单中加入当前 IP'],
  [/ErrApiConfigKeyInvalid|ApiConfigKeyInvalid/i, 'API Key 无效：请核对「面板设置 → API」中的密钥'],
  [/ErrApiConfigKeyTimeInvalid|ApiConfigKeyTimeInvalid/i, '请求时间戳无效：本机与面板时间不同步，或超出了面板设置的 API 有效期'],
  [/ErrNotLogin|NotLogin/i, '面板拒绝了 API 鉴权：请确认已在「面板设置 → API」开启接口并使用 API Key'],
];

function mapPanelError(code: number, message: string): OnePanelError {
  const auth = code === 401 || code === 403;
  for (const [re, text] of BUSINESS_HINTS) {
    if (re.test(message)) return new OnePanelError(text, auth ? 'auth' : 'api', code);
  }
  const detail = cleanPanelMessage(message);
  if (auth) return new OnePanelError(`面板拒绝了 API 请求（${code}）：${detail || '请检查 API Key 与 IP 白名单'}`, 'auth', code);
  return new OnePanelError(detail || `1Panel 返回错误 ${code}`, 'api', code);
}

/** 连接面板并识别接口版本（先 v2 后 v1）；接口存在但鉴权失败时直接抛出鉴权错误。 */
export async function connectPanel(baseUrl: string, apiKey: string, opts: ConnectOptions = {}): Promise<OnePanelClient> {
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? (() => Date.now());
  const base = baseUrl.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new OnePanelError('面板地址需以 http:// 或 https:// 开头', 'format');
  if (!apiKey.trim()) throw new OnePanelError('请填写 API Key', 'auth');
  for (const version of ['v2', 'v1'] as const) {
    const client = new OnePanelClient(base, apiKey, version, fetchImpl, opts.timeoutMs, now);
    try {
      await client.ping();
      return client;
    } catch (e) {
      if (e instanceof OnePanelError && (e.kind === 'notfound' || e.kind === 'format')) continue;
      throw e;
    }
  }
  throw new OnePanelError('未识别到 1Panel API（/api/v2 与 /api/v1 均不可用）：请检查面板地址、端口与安全入口', 'format');
}
