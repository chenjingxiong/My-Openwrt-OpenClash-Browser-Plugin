// 跨路由器 / 跨 1Panel 复制辅助逻辑：DHCP 静态绑定、DNS 精确/泛解析、1Panel 反向代理网站与网站域名（均支持单条与批量）。
import type { OnePanelClient, PanelWebsite } from './onepanel/client';
import {
  HTTP_CONFIGS,
  PROXY_TYPE,
  SITE_TYPE_LABEL,
  deployProxySite,
  isValidAlias,
  normalizeProxyTarget,
  pickCertificate,
  sanitizeAlias,
  splitHostPort,
  type HttpConfig,
  type HttpsPlan,
} from './onepanel/site';
import type { DhcpHost, DnsDomain, OpenWrtApi, WildcardEntry } from './openwrt/api';
import { errMsg } from './util';

export type CopyStatus = 'ok' | 'skip' | 'error';
export type ConflictPolicy = 'skip' | 'overwrite';

export interface CopyOutcome {
  status: CopyStatus;
  message: string;
  url?: string;
}

export interface DhcpHostInput {
  name: string | null;
  macs: string[];
  ip: string;
}

export interface DnsDomainInput {
  name: string;
  ip: string;
}

export interface DnsWildcardInput {
  domain: string;
  ip: string;
}

export interface SiteCopySource {
  sourcePanelId: string;
  sourceClient: OnePanelClient;
  site: PanelWebsite;
}

const VALID_HTTP_CONFIGS = new Set<string>(HTTP_CONFIGS.map((c) => c.value));

function normalizeMacs(macs: string[]): string[] {
  return [...new Set(macs.map((m) => m.trim().toLowerCase()).filter(Boolean))];
}

function sameMacSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((m) => setA.has(m));
}

function isHttpConfig(v: string): v is HttpConfig {
  return VALID_HTTP_CONFIGS.has(v);
}

function summarizeBatch(
  label: string,
  counts: { ok: number; skip: number; error: number },
  details: string[],
  singleOutcome?: CopyOutcome,
): CopyOutcome {
  if (singleOutcome) return singleOutcome;
  const parts: string[] = [];
  if (counts.ok > 0) parts.push(`成功 ${counts.ok}`);
  if (counts.skip > 0) parts.push(`跳过 ${counts.skip}`);
  if (counts.error > 0) parts.push(`失败 ${counts.error}`);
  const summary = parts.length > 0 ? `${label}：${parts.join(' · ')}` : `${label}：无操作`;
  const detailText = details.length > 0 ? `（${details.slice(0, 3).join('；')}${details.length > 3 ? ` 等 ${details.length} 项` : ''}）` : '';
  const status: CopyStatus = counts.ok > 0 ? 'ok' : counts.error > 0 ? 'error' : 'skip';
  return { status, message: `${summary}${detailText}` };
}

/** 将一条 DHCP 静态绑定复制到目标路由器。 */
export async function copyDhcpHost(api: OpenWrtApi, source: DhcpHostInput, policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  return copyDhcpHosts(api, [source], policy);
}

/** 将多条 DHCP 静态绑定批量复制到目标路由器（仅读取 UCI 与重载服务各一次）。 */
export async function copyDhcpHosts(api: OpenWrtApi, sources: DhcpHostInput[], policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  if (sources.length === 0) return { status: 'skip', message: '未选择任何静态绑定' };
  const isSingle = sources.length === 1;
  const uci = await api.dhcpUci();
  const hosts: DhcpHost[] = uci.hosts.map((h) => ({ ...h, macs: [...h.macs] }));
  const counts = { ok: 0, skip: 0, error: 0 };
  const details: string[] = [];
  let changed = false;
  let lastSingle: CopyOutcome | undefined;

  for (const source of sources) {
    const macs = normalizeMacs(source.macs);
    const ip = source.ip.trim();
    const name = source.name?.trim() || null;
    const itemLabel = name || macs[0] || ip || '条目';
    if (macs.length === 0 || !ip) {
      counts.error++;
      const msg = '源记录缺少有效的 MAC 或 IP';
      details.push(`${itemLabel}: ${msg}`);
      if (isSingle) lastSingle = { status: 'error', message: msg };
      continue;
    }

    const macSet = new Set(macs);
    const exact = hosts.find((h) => h.ip.trim() === ip && sameMacSet(normalizeMacs(h.macs), macs));
    if (exact) {
      counts.skip++;
      const msg = `目标路由器已存在相同绑定（${exact.name || macs[0]} → ${ip}）`;
      details.push(`${itemLabel}: 已存在`);
      if (isSingle) lastSingle = { status: 'skip', message: msg };
      continue;
    }

    const ipHit = hosts.find((h) => h.ip.trim() === ip);
    const macHit = hosts.find((h) => normalizeMacs(h.macs).some((m) => macSet.has(m)));

    if (!ipHit && !macHit) {
      const section = await api.addHost(name, macs, ip);
      hosts.push({ section, name, macs, ip });
      changed = true;
      counts.ok++;
      if (isSingle) lastSingle = { status: 'ok', message: '已添加并重载 dnsmasq / odhcpd' };
      continue;
    }

    if (policy === 'skip') {
      const reasons: string[] = [];
      if (ipHit) reasons.push(`IP ${ip} 已绑定给 ${ipHit.name || ipHit.macs[0]}`);
      if (macHit && macHit.section !== ipHit?.section) reasons.push(`MAC 已绑定到 ${macHit.ip}`);
      counts.skip++;
      details.push(`${itemLabel}: 冲突已跳过`);
      if (isSingle) lastSingle = { status: 'skip', message: reasons.join('；') };
      continue;
    }

    if (ipHit && macHit && ipHit.section !== macHit.section) {
      counts.error++;
      const msg = 'IP 与 MAC 分别冲突于两条不同绑定，请到目标路由器手动处理';
      details.push(`${itemLabel}: IP/MAC 双重冲突`);
      if (isSingle) lastSingle = { status: 'error', message: msg };
      continue;
    }

    const target = (ipHit ?? macHit)!;
    await api.setHost(target.section, { name, macs, ip });
    target.name = name;
    target.macs = macs;
    target.ip = ip;
    changed = true;
    counts.ok++;
    if (isSingle) lastSingle = { status: 'ok', message: `已覆盖原绑定（${ipHit?.name || macHit?.name || macs[0]} → ${ip}）并重载` };
  }

  if (changed) await api.applyDhcpDns(true);
  if (isSingle && lastSingle) {
    // 单条覆盖时保留原绑定展示文案与此前一致
    if (lastSingle.status === 'ok' && lastSingle.message.startsWith('已覆盖原绑定')) {
      const orig = uci.hosts.find((h) => h.ip.trim() === sources[0]!.ip.trim() || normalizeMacs(h.macs).some((m) => normalizeMacs(sources[0]!.macs).includes(m)));
      if (orig) lastSingle = { status: 'ok', message: `已覆盖原绑定（${orig.name || orig.macs[0]} → ${orig.ip}）并重载` };
    }
    return lastSingle;
  }
  return summarizeBatch(`复制 ${sources.length} 条绑定${changed ? '（已重载）' : ''}`, counts, details);
}

/** 将一条 DNS 精确解析记录复制到目标路由器。 */
export async function copyDnsDomain(api: OpenWrtApi, source: DnsDomainInput, policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  return copyDnsDomains(api, [source], policy);
}

/** 将多条 DNS 精确解析记录批量复制到目标路由器（仅读取 UCI 与重载服务各一次）。 */
export async function copyDnsDomains(api: OpenWrtApi, sources: DnsDomainInput[], policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  if (sources.length === 0) return { status: 'skip', message: '未选择任何 DNS 记录' };
  const isSingle = sources.length === 1;
  const uci = await api.dhcpUci();
  const domains: DnsDomain[] = uci.domains.map((d) => ({ ...d }));
  const counts = { ok: 0, skip: 0, error: 0 };
  const details: string[] = [];
  let changed = false;
  let lastSingle: CopyOutcome | undefined;

  for (const source of sources) {
    const name = source.name.trim().toLowerCase();
    const ip = source.ip.trim();
    if (!name || !ip) {
      counts.error++;
      const msg = '源记录缺少有效的域名或 IP';
      details.push(`${name || '条目'}: ${msg}`);
      if (isSingle) lastSingle = { status: 'error', message: msg };
      continue;
    }

    const hit = domains.find((d) => d.name.trim().toLowerCase() === name);
    if (hit && hit.ip.trim() === ip) {
      counts.skip++;
      details.push(`${name}: 已存在`);
      if (isSingle) lastSingle = { status: 'skip', message: `目标路由器已存在相同记录（${name} → ${ip}）` };
      continue;
    }
    if (hit) {
      if (policy === 'skip') {
        counts.skip++;
        details.push(`${name}: 已指向 ${hit.ip}`);
        if (isSingle) lastSingle = { status: 'skip', message: `已存在同名记录（当前指向 ${hit.ip}）` };
        continue;
      }
      const oldIp = hit.ip;
      await api.setDomain(hit.section, name, ip);
      hit.ip = ip;
      changed = true;
      counts.ok++;
      if (isSingle) lastSingle = { status: 'ok', message: `已覆盖（原 ${oldIp} → ${ip}）并重载 dnsmasq` };
      continue;
    }

    const section = await api.addDomain(name, ip);
    domains.push({ section, name, ip });
    changed = true;
    counts.ok++;
    if (isSingle) lastSingle = { status: 'ok', message: '已添加并重载 dnsmasq' };
  }

  if (changed) await api.applyDhcpDns();
  return summarizeBatch(`复制 ${sources.length} 条记录${changed ? '（已重载）' : ''}`, counts, details, isSingle ? lastSingle : undefined);
}

/** 将一条 DNS 泛解析记录复制到目标路由器。 */
export async function copyDnsWildcard(api: OpenWrtApi, source: DnsWildcardInput, policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  return copyDnsWildcards(api, [source], policy);
}

/** 将多条 DNS 泛解析记录批量复制到目标路由器（仅读取 UCI 与重载服务各一次）。 */
export async function copyDnsWildcards(api: OpenWrtApi, sources: DnsWildcardInput[], policy: ConflictPolicy = 'skip'): Promise<CopyOutcome> {
  if (sources.length === 0) return { status: 'skip', message: '未选择任何泛解析' };
  const isSingle = sources.length === 1;
  const uci = await api.dhcpUci();
  if (!uci.dnsmasq) {
    return { status: 'error', message: '目标路由器未找到 dnsmasq 配置段' };
  }
  let wildcards: WildcardEntry[] = uci.wildcards.map((w) => ({ ...w }));
  const counts = { ok: 0, skip: 0, error: 0 };
  const details: string[] = [];
  let changed = false;
  let lastSingle: CopyOutcome | undefined;

  for (const source of sources) {
    const domain = source.domain.trim().toLowerCase();
    const ip = source.ip.trim();
    if (!domain || !ip) {
      counts.error++;
      const msg = '源记录缺少有效的域名后缀或 IP';
      details.push(`${domain || '条目'}: ${msg}`);
      if (isSingle) lastSingle = { status: 'error', message: msg };
      continue;
    }

    const hits = wildcards.filter((w) => w.domain.trim().toLowerCase() === domain);
    if (hits.length === 1 && hits[0]!.ip.trim() === ip) {
      counts.skip++;
      details.push(`*.${domain}: 已存在`);
      if (isSingle) lastSingle = { status: 'skip', message: `目标路由器已存在相同泛解析（*.${domain} → ${ip}）` };
      continue;
    }
    if (hits.length > 0) {
      if (policy === 'skip') {
        counts.skip++;
        details.push(`*.${domain}: 已指向 ${hits.map((h) => h.ip).join(', ')}`);
        if (isSingle) lastSingle = { status: 'skip', message: `已存在 *.${domain}（当前指向 ${hits.map((h) => h.ip).join(', ')}）` };
        continue;
      }
      for (const h of hits) {
        if (h.ip.trim() !== ip) await api.removeWildcard(h.domain, h.ip);
      }
      if (!hits.some((h) => h.ip.trim() === ip)) {
        await api.addWildcard(domain, ip);
      }
      wildcards = [...wildcards.filter((w) => w.domain.trim().toLowerCase() !== domain), { domain, ip }];
      changed = true;
      counts.ok++;
      if (isSingle) lastSingle = { status: 'ok', message: `已覆盖 *.${domain} → ${ip} 并重载 dnsmasq` };
      continue;
    }

    await api.addWildcard(domain, ip);
    wildcards.push({ domain, ip });
    changed = true;
    counts.ok++;
    if (isSingle) lastSingle = { status: 'ok', message: '已添加并重载 dnsmasq' };
  }

  if (changed) await api.applyDhcpDns();
  return summarizeBatch(`复制 ${sources.length} 条泛解析${changed ? '（已重载）' : ''}`, counts, details, isSingle ? lastSingle : undefined);
}

function uniqueAlias(preferred: string, existingAliases: Set<string>): string {
  const base = isValidAlias(preferred) ? preferred : sanitizeAlias(preferred);
  if (!existingAliases.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 128 - suffix.length)}${suffix}`;
    if (!existingAliases.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

/**
 * 将一台 1Panel 面板上的反向代理网站复制到另一台 1Panel 面板：
 * - 自动读取源站点的全部域名、反代规则与 HTTPS 设置；
 * - 若目标面板已存在同名主域名则跳过；
 * - 若别名冲突则自动追加序号后缀；
 * - matchHttps=true 且源站点启用 HTTPS 时，自动匹配目标面板已有证书（无匹配则先以 HTTP 创建）。
 */
export async function copyPanelWebsite(
  sourceClient: OnePanelClient,
  sourceSite: PanelWebsite,
  targetClient: OnePanelClient,
  opts: { matchHttps?: boolean } = {},
): Promise<CopyOutcome> {
  if (sourceSite.type !== PROXY_TYPE) {
    return { status: 'error', message: `暂不支持直接复制「${SITE_TYPE_LABEL[sourceSite.type] ?? sourceSite.type}」类型网站，仅支持反向代理` };
  }

  const matchHttps = opts.matchHttps !== false;
  const [sourceDomains, sourceProxies, sourceHttps] = await Promise.all([
    sourceClient.domains(sourceSite.id).catch(() => []),
    sourceClient.proxies(sourceSite.id).catch(() => []),
    sourceSite.protocol === 'HTTPS' && matchHttps ? sourceClient.httpsConfig(sourceSite.id).catch(() => null) : Promise.resolve(null),
  ]);

  const parsedPrimary = splitHostPort(sourceSite.primaryDomain);
  const primaryDomain = parsedPrimary.host;
  if (!primaryDomain) {
    return { status: 'error', message: '源站点主域名无效' };
  }
  const listenPort = sourceDomains[0]?.port || parsedPrimary.port || 0;
  const otherDomains = [...new Set(sourceDomains.map((d) => d.domain.trim().toLowerCase()).filter((d) => d && d !== primaryDomain))];

  const rootRule = sourceProxies.find((p) => p.match === '/' || p.name === 'root');
  const proxyRaw = rootRule?.proxyPass || sourceSite.proxy;
  const proxy =
    normalizeProxyTarget(proxyRaw) ??
    (() => {
      try {
        const u = new URL(proxyRaw);
        return `${u.protocol}//${u.host}`;
      } catch {
        return null;
      }
    })();
  if (!proxy) {
    return { status: 'error', message: '源站点未配置有效的反向代理目标' };
  }

  const [targetSites, targetGroups] = await Promise.all([targetClient.listWebsites(), targetClient.groups()]);
  if (targetSites.some((w) => splitHostPort(w.primaryDomain).host === primaryDomain)) {
    return { status: 'skip', message: `目标面板已存在域名 ${primaryDomain}` };
  }
  const group = targetGroups.find((g) => g.isDefault) ?? targetGroups[0];
  if (!group) {
    return { status: 'error', message: '目标面板没有可用的网站分组' };
  }

  const alias = uniqueAlias(sourceSite.alias || primaryDomain, new Set(targetSites.map((w) => w.alias.toLowerCase())));

  let https: HttpsPlan = { mode: 'none' };
  const notes: string[] = [];
  if (sourceSite.protocol === 'HTTPS' && matchHttps) {
    const certs = await targetClient.certificates().catch(() => []);
    const cert = pickCertificate(certs, primaryDomain);
    if (cert) {
      const httpCfgRaw = sourceHttps?.httpConfig || sourceSite.httpConfig;
      const httpConfig: HttpConfig = isHttpConfig(httpCfgRaw) ? httpCfgRaw : 'HTTPToHTTPS';
      https = { mode: 'existing', websiteSSLId: cert.id, httpConfig };
      notes.push(`已匹配证书 ${cert.primaryDomain}`);
    } else {
      notes.push('目标面板无覆盖该域名的证书，已先以 HTTP 创建');
    }
  }

  const res = await deployProxySite(targetClient, {
    primaryDomain,
    alias,
    otherDomains,
    listenPort,
    proxy,
    groupId: group.id,
    remark: sourceSite.remark,
    https,
  });

  if (rootRule && (rootRule.proxyPass !== proxy || (rootRule.proxyHost && rootRule.proxyHost !== '$host') || rootRule.sni || rootRule.cache)) {
    await targetClient
      .upsertProxy({
        websiteId: res.websiteId,
        operate: 'edit',
        name: rootRule.name,
        modifier: rootRule.modifier || '^~',
        match: rootRule.match || '/',
        proxyPass: rootRule.proxyPass,
        proxyHost: rootRule.proxyHost || '$host',
        sni: rootRule.sni,
        proxySSLName: rootRule.proxySSLName,
        sslVerify: rootRule.sslVerify,
        cache: rootRule.cache,
        cacheTime: rootRule.cacheTime,
        cacheUnit: rootRule.cacheUnit,
      })
      .catch((e) => notes.push(`根规则参数同步失败：${errMsg(e)}`));
  }

  const extraRules = sourceProxies.filter((p) => p.enable && p.match !== '/' && p.name !== 'root');
  if (extraRules.length > 0) {
    let copied = 0;
    const failed: string[] = [];
    for (const p of extraRules) {
      try {
        await targetClient.upsertProxy({
          websiteId: res.websiteId,
          operate: 'create',
          name: p.name,
          modifier: p.modifier || '^~',
          match: p.match,
          proxyPass: p.proxyPass,
          proxyHost: p.proxyHost || '$host',
          sni: p.sni,
          proxySSLName: p.proxySSLName,
          sslVerify: p.sslVerify,
          cache: p.cache,
          cacheTime: p.cacheTime,
          cacheUnit: p.cacheUnit,
        });
        copied++;
      } catch (e) {
        failed.push(`${p.name}(${errMsg(e)})`);
      }
    }
    if (copied > 0) notes.push(`已复制 ${copied} 条附加反代规则`);
    if (failed.length > 0) notes.push(`附加规则失败：${failed.join('、')}`);
  }

  if (otherDomains.length > 0) notes.push(`含 ${otherDomains.length} 个附加域名`);
  return {
    status: 'ok',
    url: res.url,
    message: notes.length > 0 ? `已创建（${notes.join('；')}）` : '已创建',
  };
}

/** 将多个反向代理网站批量复制到目标 1Panel 面板（自动跳过已在目标面板上的源站点）。 */
export async function copyPanelWebsites(
  sources: SiteCopySource[],
  targetPanelId: string,
  targetClient: OnePanelClient,
  opts: { matchHttps?: boolean } = {},
): Promise<CopyOutcome> {
  if (sources.length === 0) return { status: 'skip', message: '未选择任何网站' };
  const isSingle = sources.length === 1;
  const counts = { ok: 0, skip: 0, error: 0 };
  const details: string[] = [];
  let singleOutcome: CopyOutcome | undefined;

  for (const s of sources) {
    if (s.sourcePanelId === targetPanelId) {
      counts.skip++;
      details.push(`${s.site.primaryDomain}: 已在该面板`);
      if (isSingle) singleOutcome = { status: 'skip', message: '源站点已在目标面板中' };
      continue;
    }
    try {
      const outcome = await copyPanelWebsite(s.sourceClient, s.site, targetClient, opts);
      counts[outcome.status]++;
      if (outcome.status !== 'ok') details.push(`${s.site.primaryDomain}: ${outcome.message}`);
      if (isSingle) singleOutcome = outcome;
    } catch (e) {
      const msg = errMsg(e);
      counts.error++;
      details.push(`${s.site.primaryDomain}: ${msg}`);
      if (isSingle) singleOutcome = { status: 'error', message: msg };
    }
  }

  return summarizeBatch(`复制 ${sources.length} 个网站`, counts, details, isSingle ? singleOutcome : undefined);
}

/** 将一条域名绑定复制到目标 1Panel 面板上的指定网站。 */
export async function copyPanelDomain(targetClient: OnePanelClient, targetWebsiteId: number, domain: string, port: number): Promise<CopyOutcome> {
  return copyPanelDomains(targetClient, targetWebsiteId, [{ domain, port }]);
}

/** 将多条域名绑定批量复制到目标 1Panel 面板上的指定网站（按端口分组写入、自动跳过已存在与批内重复项）。 */
export async function copyPanelDomains(
  targetClient: OnePanelClient,
  targetWebsiteId: number,
  items: { domain: string; port: number }[],
): Promise<CopyOutcome> {
  if (items.length === 0) return { status: 'skip', message: '未选择任何域名' };
  const isSingle = items.length === 1;
  const existing = await targetClient.domains(targetWebsiteId);
  const existingSet = new Set(existing.map((d) => d.domain.trim().toLowerCase()));
  const fallbackPort = existing[0]?.port ?? 0;

  const byPort = new Map<number, string[]>();
  const counts = { ok: 0, skip: 0, error: 0 };
  const details: string[] = [];
  let singleOutcome: CopyOutcome | undefined;

  for (const item of items) {
    const clean = item.domain.trim().toLowerCase();
    if (!clean) {
      counts.error++;
      details.push('域名无效');
      if (isSingle) singleOutcome = { status: 'error', message: '域名无效' };
      continue;
    }
    if (existingSet.has(clean)) {
      counts.skip++;
      details.push(`${clean}: 已绑定`);
      if (isSingle) singleOutcome = { status: 'skip', message: `目标网站已绑定域名 ${clean}` };
      continue;
    }
    existingSet.add(clean);
    const targetPort = item.port > 0 ? item.port : fallbackPort;
    const list = byPort.get(targetPort) ?? [];
    list.push(clean);
    byPort.set(targetPort, list);
  }

  for (const [port, list] of byPort) {
    try {
      await targetClient.addDomains(targetWebsiteId, list, port);
      counts.ok += list.length;
      if (isSingle) singleOutcome = { status: 'ok', message: `已绑定域名 ${list[0]}${port > 0 ? `:${port}` : ''}` };
    } catch (e) {
      const msg = errMsg(e);
      counts.error += list.length;
      details.push(`${list.join(',')}: ${msg}`);
      if (isSingle) singleOutcome = { status: 'error', message: msg };
    }
  }

  return summarizeBatch(`复制 ${items.length} 个域名`, counts, details, isSingle ? singleOutcome : undefined);
}
