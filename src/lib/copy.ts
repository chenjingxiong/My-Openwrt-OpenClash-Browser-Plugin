// 跨路由器 / 跨 1Panel 复制辅助逻辑：DHCP 静态绑定、DNS 精确/泛解析、1Panel 反向代理网站与网站域名。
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
import type { OpenWrtApi } from './openwrt/api';
import { errMsg } from './util';

export type CopyStatus = 'ok' | 'skip' | 'error';
export type ConflictPolicy = 'skip' | 'overwrite';

export interface CopyOutcome {
  status: CopyStatus;
  message: string;
  url?: string;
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

/** 将一条 DHCP 静态绑定复制到目标路由器。 */
export async function copyDhcpHost(
  api: OpenWrtApi,
  source: { name: string | null; macs: string[]; ip: string },
  policy: ConflictPolicy = 'skip',
): Promise<CopyOutcome> {
  const macs = normalizeMacs(source.macs);
  const ip = source.ip.trim();
  const name = source.name?.trim() || null;
  if (macs.length === 0 || !ip) {
    return { status: 'error', message: '源记录缺少有效的 MAC 或 IP' };
  }

  const uci = await api.dhcpUci();
  const macSet = new Set(macs);
  const exact = uci.hosts.find((h) => h.ip.trim() === ip && sameMacSet(normalizeMacs(h.macs), macs));
  if (exact) {
    return { status: 'skip', message: `目标路由器已存在相同绑定（${exact.name || macs[0]} → ${ip}）` };
  }

  const ipHit = uci.hosts.find((h) => h.ip.trim() === ip);
  const macHit = uci.hosts.find((h) => normalizeMacs(h.macs).some((m) => macSet.has(m)));

  if (!ipHit && !macHit) {
    await api.addHost(name, macs, ip);
    await api.applyDhcpDns(true);
    return { status: 'ok', message: '已添加并重载 dnsmasq / odhcpd' };
  }

  if (policy === 'skip') {
    const reasons: string[] = [];
    if (ipHit) reasons.push(`IP ${ip} 已绑定给 ${ipHit.name || ipHit.macs[0]}`);
    if (macHit && macHit.section !== ipHit?.section) reasons.push(`MAC 已绑定到 ${macHit.ip}`);
    return { status: 'skip', message: reasons.join('；') };
  }

  if (ipHit && macHit && ipHit.section !== macHit.section) {
    return { status: 'error', message: 'IP 与 MAC 分别冲突于两条不同绑定，请到目标路由器手动处理' };
  }

  const target = (ipHit ?? macHit)!;
  await api.setHost(target.section, { name, macs, ip });
  await api.applyDhcpDns(true);
  return { status: 'ok', message: `已覆盖原绑定（${target.name || target.macs[0]} → ${target.ip}）并重载` };
}

/** 将一条 DNS 精确解析记录复制到目标路由器。 */
export async function copyDnsDomain(
  api: OpenWrtApi,
  source: { name: string; ip: string },
  policy: ConflictPolicy = 'skip',
): Promise<CopyOutcome> {
  const name = source.name.trim().toLowerCase();
  const ip = source.ip.trim();
  if (!name || !ip) {
    return { status: 'error', message: '源记录缺少有效的域名或 IP' };
  }

  const uci = await api.dhcpUci();
  const hit = uci.domains.find((d) => d.name.trim().toLowerCase() === name);
  if (hit && hit.ip.trim() === ip) {
    return { status: 'skip', message: `目标路由器已存在相同记录（${name} → ${ip}）` };
  }
  if (hit) {
    if (policy === 'skip') {
      return { status: 'skip', message: `已存在同名记录（当前指向 ${hit.ip}）` };
    }
    await api.setDomain(hit.section, name, ip);
    await api.applyDhcpDns();
    return { status: 'ok', message: `已覆盖（原 ${hit.ip} → ${ip}）并重载 dnsmasq` };
  }

  await api.addDomain(name, ip);
  await api.applyDhcpDns();
  return { status: 'ok', message: '已添加并重载 dnsmasq' };
}

/** 将一条 DNS 泛解析记录复制到目标路由器。 */
export async function copyDnsWildcard(
  api: OpenWrtApi,
  source: { domain: string; ip: string },
  policy: ConflictPolicy = 'skip',
): Promise<CopyOutcome> {
  const domain = source.domain.trim().toLowerCase();
  const ip = source.ip.trim();
  if (!domain || !ip) {
    return { status: 'error', message: '源记录缺少有效的域名后缀或 IP' };
  }

  const uci = await api.dhcpUci();
  if (!uci.dnsmasq) {
    return { status: 'error', message: '目标路由器未找到 dnsmasq 配置段' };
  }
  const hits = uci.wildcards.filter((w) => w.domain.trim().toLowerCase() === domain);
  if (hits.length === 1 && hits[0]!.ip.trim() === ip) {
    return { status: 'skip', message: `目标路由器已存在相同泛解析（*.${domain} → ${ip}）` };
  }
  if (hits.length > 0) {
    if (policy === 'skip') {
      return { status: 'skip', message: `已存在 *.${domain}（当前指向 ${hits.map((h) => h.ip).join(', ')}）` };
    }
    for (const h of hits) {
      if (h.ip.trim() !== ip) await api.removeWildcard(h.domain, h.ip);
    }
    if (!hits.some((h) => h.ip.trim() === ip)) {
      await api.addWildcard(domain, ip);
    }
    await api.applyDhcpDns();
    return { status: 'ok', message: `已覆盖 *.${domain} → ${ip} 并重载 dnsmasq` };
  }

  await api.addWildcard(domain, ip);
  await api.applyDhcpDns();
  return { status: 'ok', message: '已添加并重载 dnsmasq' };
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
  const proxy = normalizeProxyTarget(proxyRaw) ?? (() => {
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

  // 复制根规则自定义参数（带路径/非默认 Host/SNI/缓存）以及其余已启用的反代路径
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

/** 将一条域名绑定复制到目标 1Panel 面板上的指定网站。 */
export async function copyPanelDomain(
  targetClient: OnePanelClient,
  targetWebsiteId: number,
  domain: string,
  port: number,
): Promise<CopyOutcome> {
  const clean = domain.trim().toLowerCase();
  if (!clean) return { status: 'error', message: '域名无效' };
  const existing = await targetClient.domains(targetWebsiteId);
  if (existing.some((d) => d.domain.trim().toLowerCase() === clean)) {
    return { status: 'skip', message: `目标网站已绑定域名 ${clean}` };
  }
  const targetPort = port > 0 ? port : (existing[0]?.port ?? 0);
  await targetClient.addDomains(targetWebsiteId, [clean], targetPort);
  return { status: 'ok', message: `已绑定域名 ${clean}${targetPort > 0 ? `:${targetPort}` : ''}` };
}
