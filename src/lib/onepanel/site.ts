// 反向代理站点的表单辅助与部署流程：别名 / 域名 / 目标地址的推导与校验、证书匹配、在面板上创建并配置 HTTPS。
import { isIPv4, isValidHostname } from '../util';
import { OnePanelError, type HttpsUpdate, type PanelCertificate, type PanelWebsite, type OnePanelClient } from './client';

export const PROXY_TYPE = 'proxy';

export const HTTP_CONFIGS = [
  { value: 'HTTPToHTTPS', label: 'HTTP 跳转 HTTPS（推荐）' },
  { value: 'HTTPAlso', label: 'HTTP 与 HTTPS 并存' },
  { value: 'HTTPSOnly', label: '仅 HTTPS' },
] as const;
export type HttpConfig = (typeof HTTP_CONFIGS)[number]['value'];

/** 面板默认的 ssl_ciphers（与 1Panel 界面一致） */
export const DEFAULT_CIPHERS =
  'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:DHE-RSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-SHA384:ECDHE-RSA-AES128-SHA256:!aNULL:!eNULL:!EXPORT:!DSS:!DES:!RC4:!3DES:!MD5:!PSK:!KRB5:!SRP:!CAMELLIA:!SEED';
export const DEFAULT_TLS_PROTOCOLS = ['TLSv1.3', 'TLSv1.2'];

export const COMMON_PORTS = {
  http: [80, 8080, 8000, 3000, 3001, 5000, 5001, 8088, 8888, 9000, 9090, 8123, 11434],
  https: [443, 8443, 4443, 9443, 10000, 5666],
};

export const SITE_TYPE_LABEL: Record<string, string> = {
  proxy: '反向代理',
  static: '静态网站',
  deployment: '部署应用',
  runtime: '运行环境',
  subsite: '子网站',
  stream: '端口转发',
};

/** 别名用作站点目录名：以字母、数字或 _ 开头，仅含字母、数字、.、-、_（与 1Panel 界面一致，允许完整域名）。 */
export const ALIAS_RE = /^[a-z0-9_][a-z0-9_.-]{0,127}$/i;

/** 由主域名推导别名（与 1Panel 界面一致：取完整域名去掉端口，非法字符替换为 -；default 为保留字）。 */
export function sanitizeAlias(domain: string): string {
  const host = domain.trim().toLowerCase().split(':')[0] ?? '';
  let s = host.replace(/\*\./g, '').replace(/[^a-z0-9_.-]+/g, '-').replace(/^[.-]+/, '');
  if (!s) s = 'site';
  s = s.slice(0, 128).replace(/[.-]+$/, '');
  if (!s || s.toLowerCase() === 'default') s = 'site';
  return s;
}

export const isValidAlias = (alias: string): boolean => ALIAS_RE.test(alias) && alias.toLowerCase() !== 'default';

export function splitHostPort(input: string): { host: string; port: number } {
  const m = /^(.*?)(?::(\d{1,5}))?$/.exec(input.trim());
  return { host: (m?.[1] ?? '').trim().toLowerCase(), port: m?.[2] ? Number(m[2]) : 0 };
}

/** 站点域名：域名 / IP / 泛域名 *.example.com，可带 :端口。 */
export function isValidSiteDomain(input: string): boolean {
  const { host, port } = splitHostPort(input);
  if (!host || (port !== 0 && (port < 1 || port > 65535))) return false;
  return isValidHostname(host.startsWith('*.') ? host.slice(2) : host);
}

/** 多行 / 逗号 / 空格分隔的域名文本 → 去重、小写、去掉协议与路径。 */
export function parseDomainList(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/[\s,，、;；]+/)) {
    const d = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (d) out.add(d);
  }
  return [...out];
}

const SECOND_LEVEL_TLD = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.uk', 'org.uk', 'ac.uk', 'com.hk', 'com.tw', 'com.au', 'com.br', 'co.jp', 'co.kr', 'com.sg']);

/** 域名的可注册后缀（a.b.example.com → example.com；x.example.com.cn → example.com.cn）。 */
export function registrableSuffix(host: string): string {
  const parts = host.toLowerCase().split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  return SECOND_LEVEL_TLD.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo;
}

/** 从已有站点 / 证书域名中统计最常见的域名后缀，用于快捷拼接。 */
export function suggestSuffixes(domains: string[], limit = 10): string[] {
  const count = new Map<string, number>();
  for (const raw of domains) {
    const host = raw.trim().toLowerCase().replace(/^\*\./, '').split(':')[0] ?? '';
    if (!host || !host.includes('.') || isIPv4(host)) continue;
    const suffix = registrableSuffix(host);
    if (suffix.includes('.')) count.set(suffix, (count.get(suffix) ?? 0) + 1);
  }
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([s]) => s);
}

/** 把当前输入的前缀与后缀拼成域名：输入已含「.」时替换第一个点之后的部分。 */
export function composeDomain(input: string, suffix: string): string {
  const cur = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const prefix = cur.includes('.') ? (cur.split('.')[0] ?? '') : cur;
  return prefix ? `${prefix}.${suffix}` : suffix;
}

export function buildProxyUrl(scheme: 'http' | 'https', host: string, port: number): string {
  const h = host.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const defaultPort = scheme === 'https' ? 443 : 80;
  return `${scheme}://${h}${port && port !== defaultPort ? `:${port}` : ''}`;
}

export function parseProxyUrl(url: string): { scheme: 'http' | 'https'; host: string; port: number } | null {
  const t = parseTarget(url);
  return t && !t.path ? { scheme: t.scheme, host: t.host, port: t.port } : null;
}

/** 解析 scheme://host[:port][/path]；缺协议按 http 处理。 */
function parseTarget(input: string): { scheme: 'http' | 'https'; host: string; port: number; path: string } | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  const m = /^(https?):\/\/(\[[^\]]+\]|[^/:#?\s]+)(?::(\d{1,5}))?(\/[^\s]*)?$/i.exec(withScheme);
  if (!m) return null;
  const scheme = (m[1] as string).toLowerCase() as 'http' | 'https';
  const host = m[2] as string;
  if (!isValidHostname(host.startsWith('[') ? host.slice(1, -1) : host)) return null;
  const port = m[3] ? Number(m[3]) : scheme === 'https' ? 443 : 80;
  if (port < 1 || port > 65535) return null;
  return { scheme, host, port, path: (m[4] ?? '').replace(/\/+$/, '') };
}

/** 校验并规范化新建站点的反代目标（只填 IP:端口 / 带协议 / 带尾部斜杠均可；不允许路径）。 */
export function normalizeProxyTarget(input: string): string | null {
  const t = parseTarget(input);
  return t && !t.path ? buildProxyUrl(t.scheme, t.host, t.port) : null;
}

/** 已有站点的 proxy_pass：允许携带路径（如 http://10.0.0.1:8080/api）。 */
export function normalizeProxyPass(input: string): string | null {
  const t = parseTarget(input);
  return t ? `${buildProxyUrl(t.scheme, t.host, t.port)}${t.path}` : null;
}

/** 反代规则名称（对应面板 proxy/<name>.conf 文件名）。 */
export const PROXY_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// ---------- 证书 ----------

export function certificateDomains(cert: Pick<PanelCertificate, 'primaryDomain' | 'domains'>): string[] {
  return [...new Set([cert.primaryDomain, ...cert.domains.split(',')].map((d) => d.trim().toLowerCase()).filter(Boolean))];
}

export function certificateCovers(cert: Pick<PanelCertificate, 'primaryDomain' | 'domains'>, domain: string): boolean {
  const host = domain.trim().toLowerCase().split(':')[0] ?? '';
  return certificateDomains(cert).some((d) => d === host || (d.startsWith('*.') && host.endsWith(d.slice(1))));
}

/** 为域名挑选证书：优先完全匹配，其次泛域名；只考虑已签发（有证书内容）的。 */
export function pickCertificate<T extends Pick<PanelCertificate, 'hasPem' | 'primaryDomain' | 'domains'>>(certs: T[], domain: string): T | undefined {
  const host = domain.trim().toLowerCase().split(':')[0] ?? '';
  const ready = certs.filter((c) => c.hasPem);
  return ready.find((c) => certificateDomains(c).includes(host)) ?? ready.find((c) => certificateCovers(c, host));
}

export const looksLikePrivateKey = (pem: string): boolean => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(pem);
export const looksLikeCertificate = (pem: string): boolean => /-----BEGIN CERTIFICATE-----/.test(pem);

// ---------- 展示 ----------

export function siteUrl(site: Pick<PanelWebsite, 'primaryDomain' | 'protocol'>): string {
  const bare = site.primaryDomain.split(':')[0] ?? site.primaryDomain;
  return site.protocol === 'HTTPS' ? `https://${bare}/` : `http://${site.primaryDomain}/`;
}

/** 距离到期天数；无效或占位日期（未启用 HTTPS）返回 null。 */
export function daysUntil(dateStr: string, now = Date.now()): number | null {
  if (!dateStr) return null;
  const t = Date.parse(dateStr);
  if (!Number.isFinite(t) || t <= 0) return null;
  return Math.ceil((t - now) / 86_400_000);
}

// ---------- 部署 ----------

export type HttpsPlan =
  | { mode: 'none' }
  | { mode: 'existing'; websiteSSLId: number; httpConfig: HttpConfig }
  | { mode: 'manual'; certificate: string; privateKey: string; httpConfig: HttpConfig }
  | { mode: 'acme'; acmeAccountId: number; dnsAccountId: number; httpConfig: HttpConfig };

export interface DeployInput {
  primaryDomain: string;
  alias: string;
  otherDomains: string[];
  /** 0 = 面板默认 HTTP 端口 */
  listenPort: number;
  proxy: string;
  groupId: number;
  remark: string;
  https: HttpsPlan;
}

export interface DeployResult {
  websiteId: number;
  url: string;
  sslId: number | null;
}

const baseHttps = (websiteId: number, httpConfig: HttpConfig): HttpsUpdate => ({
  websiteId,
  enable: true,
  type: 'existed',
  httpConfig,
  sslProtocol: DEFAULT_TLS_PROTOCOLS,
  algorithm: DEFAULT_CIPHERS,
  hsts: true,
  hstsIncludeSubDomains: false,
});

/** 按计划为已存在的网站启用 HTTPS；返回绑定后的证书编号（手动导入时面板自行建档，返回 null）。 */
export async function applyHttpsPlan(
  client: OnePanelClient,
  websiteId: number,
  plan: Exclude<HttpsPlan, { mode: 'none' }>,
  domains: { primaryDomain: string; otherDomains: string[] },
  onStep?: (step: string) => void,
): Promise<number | null> {
  if (plan.mode === 'existing') {
    onStep?.('绑定已有证书并启用 HTTPS');
    await client.updateHttps({ ...baseHttps(websiteId, plan.httpConfig), websiteSSLId: plan.websiteSSLId });
    return plan.websiteSSLId;
  }
  if (plan.mode === 'manual') {
    onStep?.('导入证书并启用 HTTPS');
    await client.updateHttps({ ...baseHttps(websiteId, plan.httpConfig), type: 'manual', privateKey: plan.privateKey, certificate: plan.certificate });
    return null;
  }
  onStep?.('申请证书（ACME DNS 验证）');
  const sslId = await client.applyCertificate({
    primaryDomain: domains.primaryDomain,
    otherDomains: domains.otherDomains,
    acmeAccountId: plan.acmeAccountId,
    dnsAccountId: plan.dnsAccountId,
    keyType: client.keyType,
  });
  onStep?.('等待证书签发');
  await client.waitForCertificate(sslId, { onPoll: (c) => onStep?.(`等待证书签发：${c.status === 'applying' ? 'DNS 验证中…' : c.status}`) });
  onStep?.('绑定证书并启用 HTTPS');
  await client.updateHttps({ ...baseHttps(websiteId, plan.httpConfig), websiteSSLId: sslId });
  return sslId;
}

/** 在一台面板上创建反向代理站点，并按计划配置 HTTPS。onStep 用于展示进度；onCreated 在网站创建成功后回调（即使后续 HTTPS 失败也能定位到该网站）。 */
export async function deployProxySite(
  client: OnePanelClient,
  input: DeployInput,
  hooks: { onStep?: (step: string) => void; onCreated?: (websiteId: number) => void } = {},
): Promise<DeployResult> {
  const { onStep, onCreated } = hooks;
  onStep?.('创建网站');
  await client.createProxySite({
    primaryDomain: input.primaryDomain,
    alias: input.alias,
    otherDomains: input.otherDomains,
    listenPort: input.listenPort,
    proxy: input.proxy,
    groupId: input.groupId,
    remark: input.remark,
  });
  const site = await client.findWebsiteByAlias(input.alias);
  if (!site) throw new OnePanelError('网站已提交创建，但未能在面板中找到它，请刷新面板确认', 'format');
  onCreated?.(site.id);
  let sslId: number | null = null;
  if (input.https.mode !== 'none') {
    try {
      sslId = await applyHttpsPlan(client, site.id, input.https, input, onStep);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new OnePanelError(`网站已创建（HTTP 可访问），但 HTTPS 配置失败：${reason}`, 'api');
    }
  }
  onStep?.('完成');
  return { websiteId: site.id, url: siteUrl({ primaryDomain: input.primaryDomain, protocol: input.https.mode === 'none' ? 'HTTP' : 'HTTPS' }), sslId };
}
