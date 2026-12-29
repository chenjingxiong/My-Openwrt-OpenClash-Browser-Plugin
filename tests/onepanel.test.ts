import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OnePanelClient, PANEL_PAGE_SIZE, OnePanelError, connectPanel, parseCertificate, type FetchLike } from '../src/lib/onepanel/client';
import { md5 } from '../src/lib/onepanel/md5';
import { detectOnePanel, findMatchingPanel, originFromUrl } from '../src/lib/onepanel/discover';
import { PROXY_NAME_RE, applyHttpsPlan, buildProxyUrl, certificateCovers, composeDomain, daysUntil, deployProxySite, isValidAlias, isValidSiteDomain, normalizeProxyPass, normalizeProxyTarget, parseDomainList, parseProxyUrl, pickCertificate, registrableSuffix, sanitizeAlias, siteUrl, suggestSuffixes } from '../src/lib/onepanel/site';

const refMd5 = (s: string) => createHash('md5').update(s, 'utf8').digest('hex');

type FakeResult = unknown | { raw: string; status?: number; contentType?: string };
interface Seen {
  method: string;
  version: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** 模拟一台 1Panel：handler 返回数据（包成 code 200）或原始响应；返回 undefined 视为成功空数据。 */
function fakePanel(handler: (method: string, path: string, body: unknown, version: string) => FakeResult | undefined) {
  const seen: Seen[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const version = /^\/api\/(v[12])/.exec(url.pathname)?.[1] ?? '';
    const path = url.pathname.replace(/^\/api\/v[12]/, '');
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const raw = typeof init?.body === 'string' ? init.body : '';
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    seen.push({ method, version, path, headers, body });
    const r = handler(method, path, body, version);
    if (r !== undefined && r !== null && typeof r === 'object' && 'raw' in r) {
      const x = r as { raw: string; status?: number; contentType?: string };
      return new Response(x.raw, { status: x.status ?? 200, headers: { 'content-type': x.contentType ?? 'text/html' } });
    }
    return new Response(JSON.stringify({ code: 200, message: 'success', data: r ?? {} }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { seen, fetchImpl };
}

const envelope = (code: number, message: string): FakeResult => ({ raw: JSON.stringify({ code, message, data: null }), contentType: 'application/json' });
const html = (status = 200): FakeResult => ({ raw: '<!DOCTYPE html><html>panel</html>', status });
const NOW = 1_700_000_123_456;
const SITE = { id: 7, primaryDomain: 'gitlab.example.com', alias: 'gitlab', type: 'proxy', protocol: 'HTTP', status: 'Running', remark: '', sslStatus: '', sslExpireDate: '0001-01-01T00:00:00Z', sitePath: '', proxy: 'http://192.168.1.10:8080', webSiteGroupId: 1 };

describe('md5', () => {
  it('matches known vectors and node crypto across block boundaries', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).toBe('9e107d9d372bb6826bd81d3542a419d6');
    for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 128, 200]) {
      const s = randomBytes(n).toString('base64');
      expect(md5(s)).toBe(refMd5(s));
    }
    const unicode = `1panel 密钥-🔑-${'中文'.repeat(40)}`;
    expect(md5(unicode)).toBe(refMd5(unicode));
  });
});

describe('OnePanelClient', () => {
  it('signs every request with 1Panel-Token / 1Panel-Timestamp under the api prefix', async () => {
    const f = fakePanel(() => ({ total: 0, items: [] }));
    const client = new OnePanelClient('http://192.168.1.2:10086/', 'key123', 'v2', f.fetchImpl, 5000, () => NOW);
    expect(client.baseUrl).toBe('http://192.168.1.2:10086');
    expect(client.keyType).toBe('EC256');
    await client.ping();
    const req = f.seen[0]!;
    expect(req).toMatchObject({ method: 'POST', version: 'v2', path: '/websites/search' });
    const ts = String(Math.floor(NOW / 1000));
    expect(req.headers['1panel-timestamp']).toBe(ts);
    expect(req.headers['1panel-token']).toBe(refMd5(`1panelkey123${ts}`));
    expect(req.headers['accept-language']).toBe('zh-CN');
    expect(req.body).toEqual({ page: 1, pageSize: 1, name: '', orderBy: 'primary_domain', order: 'ascending', websiteGroupId: 0 });
    expect(new OnePanelClient('http://h', 'k', 'v1', f.fetchImpl).keyType).toBe('P256');
  });

  it('merges /websites/search with /websites/list and follows extra pages', async () => {
    const f = fakePanel((_m, path, body) => {
      if (path === '/websites/search') {
        const page = (body as { page: number }).page;
        // 三页（total 大于两页的容量），每页 1~2 条
        return page === 1 ? { total: PANEL_PAGE_SIZE * 2 + 50, items: [SITE, { ...SITE, id: 8, alias: 'b', primaryDomain: 'b.example.com', proxy: '' }] } : { total: PANEL_PAGE_SIZE * 2 + 50, items: [{ ...SITE, id: 8 + page, alias: 'x', primaryDomain: `x${page}.example.com` }] };
      }
      if (path === '/websites/list') return [{ ...SITE, id: 8, proxy: 'http://10.0.0.8:443', webSiteGroupId: 2, httpConfig: 'HTTPToHTTPS' }];
      return undefined;
    });
    const client = new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl);
    const sites = await client.listWebsites();
    expect(sites.map((s) => s.id)).toEqual([7, 8, 10, 11]);
    expect(f.seen.filter((s) => s.path === '/websites/search').map((s) => (s.body as { page: number }).page)).toEqual([1, 2, 3]);
    expect(sites[1]).toMatchObject({ proxy: 'http://10.0.0.8:443', groupId: 2, httpConfig: 'HTTPToHTTPS', primaryDomain: 'b.example.com' });
    expect(sites[0]?.proxy).toBe('http://192.168.1.10:8080');
    expect((await client.findWebsiteByAlias('B'))?.id).toBe(8);
    expect((await new OnePanelClient('http://h', 'k', 'v2', fakePanel(() => html(404)).fetchImpl).listWebsites().catch(() => null)) ?? null).toBeNull();
    const noList = new OnePanelClient('http://h', 'k', 'v2', fakePanel((_m, p) => (p === '/websites/search' ? { total: 1, items: [SITE] } : html(404))).fetchImpl);
    expect((await noList.listWebsites()).map((s) => s.id)).toEqual([7]);
  });

  it('maps envelope, auth, not-found, format and network failures', async () => {
    const call = (r: FakeResult) => new OnePanelClient('http://h', 'k', 'v2', fakePanel(() => r).fetchImpl).request('GET', '/x');
    await expect(call(envelope(500, '内部错误: ErrAliasIsExist'))).rejects.toMatchObject({ name: 'OnePanelError', kind: 'api', code: 500, message: '网站别名已存在，请更换' });
    await expect(call(envelope(500, 'ErrInternalServer: record not found'))).rejects.toMatchObject({ kind: 'api', message: 'record not found' });
    await expect(call(envelope(400, 'ErrInvalidParams: bad port'))).rejects.toMatchObject({ kind: 'api', message: '参数无效：bad port' });
    await expect(call(envelope(401, '调用 API 接口 IP 不在白名单'))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('IP 白名单') });
    await expect(call(envelope(401, 'ErrApiConfigKeyInvalid'))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('API Key 无效') });
    await expect(call(envelope(401, 'ErrApiConfigStatusInvalid'))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('未开启 API 接口') });
    await expect(call(envelope(401, 'ErrApiConfigKeyTimeInvalid'))).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('时间戳') });
    await expect(call(envelope(403, 'forbidden'))).rejects.toMatchObject({ kind: 'auth', code: 403 });
    await expect(call(html(404))).rejects.toMatchObject({ kind: 'notfound', code: 404 });
    await expect(call(html(403))).rejects.toMatchObject({ kind: 'notfound' });
    await expect(call(html())).rejects.toMatchObject({ kind: 'format' });
    await expect(new OnePanelClient('http://h', 'k', 'v2', async () => { throw new TypeError('Failed to fetch'); }).ping()).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('Failed to fetch') });
    await expect(new OnePanelClient('http://h', 'k', 'v2', async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }).ping()).rejects.toMatchObject({ kind: 'network', message: '请求超时' });
    expect(new OnePanelError('x', 'api') instanceof Error).toBe(true);
  });

  it('detects the api version (v2 first, then v1) and surfaces auth errors', async () => {
    const v2 = fakePanel((_m, path) => (path === '/websites/search' ? { total: 5, items: [] } : undefined));
    const c2 = await connectPanel('http://h/', 'k', { fetchImpl: v2.fetchImpl });
    expect(c2.version).toBe('v2');
    expect(v2.seen.map((s) => s.version)).toEqual(['v2']);

    const v1Only = fakePanel((_m, path, _b, version) => (path === '/websites/search' && version === 'v2' ? html() : { total: 2, items: [] }));
    const c1 = await connectPanel('http://h', 'k', { fetchImpl: v1Only.fetchImpl });
    expect(c1.version).toBe('v1');
    expect(v1Only.seen.map((s) => s.version)).toEqual(['v2', 'v1']);

    const v1Notfound = fakePanel((_m, _p, _b, version) => (version === 'v2' ? html(404) : { total: 0, items: [] }));
    expect((await connectPanel('http://h', 'k', { fetchImpl: v1Notfound.fetchImpl })).version).toBe('v1');

    const noApi = fakePanel(() => ({ raw: '', status: 444 }));
    await expect(connectPanel('http://h', 'k', { fetchImpl: noApi.fetchImpl })).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('未识别到 1Panel API') });
    expect(noApi.seen.map((s) => s.version)).toEqual(['v2', 'v1']);

    const denied = fakePanel(() => envelope(401, '调用 API 接口 IP 不在白名单'));
    await expect(connectPanel('http://h', 'k', { fetchImpl: denied.fetchImpl })).rejects.toMatchObject({ kind: 'auth', message: expect.stringContaining('IP 白名单') });
    expect(denied.seen).toHaveLength(1);

    const down = fakePanel(() => { throw new TypeError('Failed to fetch'); });
    await expect(connectPanel('http://h', 'k', { fetchImpl: down.fetchImpl })).rejects.toMatchObject({ kind: 'network' });
    await expect(connectPanel('192.168.1.2', 'k', { fetchImpl: v2.fetchImpl })).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('http://') });
    await expect(connectPanel('http://h', '  ', { fetchImpl: v2.fetchImpl })).rejects.toMatchObject({ kind: 'auth', message: '请填写 API Key' });
  });

  it('creates a reverse-proxy site with fields for both api versions and adds domains per version', async () => {
    const f = fakePanel(() => undefined);
    const input = { primaryDomain: 'gitlab.example.com', alias: 'gitlab', otherDomains: ['git.example.com', '*.git.example.com'], listenPort: 8080, proxy: 'http://192.168.1.10:3000', groupId: 3, remark: 'r' };
    await new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl).createProxySite(input);
    expect(f.seen[0]).toMatchObject({
      method: 'POST',
      path: '/websites',
      body: {
        type: 'proxy',
        alias: 'gitlab',
        remark: 'r',
        proxy: 'http://192.168.1.10:3000',
        webSiteGroupID: 3,
        primaryDomain: 'gitlab.example.com:8080',
        otherDomains: 'git.example.com\n*.git.example.com',
        domains: [
          { domain: 'gitlab.example.com', port: 8080, ssl: false, allowFirewall: false },
          { domain: 'git.example.com', port: 8080, ssl: false, allowFirewall: false },
          { domain: '*.git.example.com', port: 8080, ssl: false, allowFirewall: false },
        ],
      },
    });
    await new OnePanelClient('http://h', 'k', 'v1', f.fetchImpl).createProxySite({ ...input, listenPort: 0, otherDomains: [] });
    expect(f.seen[1]!.body).toMatchObject({ primaryDomain: 'gitlab.example.com', otherDomains: '', domains: [{ domain: 'gitlab.example.com', port: 0 }] });

    const d = fakePanel(() => []);
    await new OnePanelClient('http://h', 'k', 'v2', d.fetchImpl).addDomains(5, ['a.example.com'], 80);
    await new OnePanelClient('http://h', 'k', 'v1', d.fetchImpl).addDomains(5, ['a.example.com', 'b.example.com'], 80);
    expect(d.seen[0]!.body).toEqual({ websiteID: 5, domains: [{ domain: 'a.example.com', port: 80, ssl: false }] });
    expect(d.seen[1]!.body).toEqual({ websiteID: 5, domains: 'a.example.com\nb.example.com' });
    await new OnePanelClient('http://h', 'k', 'v2', d.fetchImpl).operateWebsite(5, 'stop');
    await new OnePanelClient('http://h', 'k', 'v2', d.fetchImpl).deleteWebsite(5);
    await new OnePanelClient('http://h', 'k', 'v2', d.fetchImpl).deleteDomain(9);
    expect(d.seen.slice(2).map((s) => `${s.method} ${s.path} ${JSON.stringify(s.body)}`)).toEqual(['POST /websites/operate {"id":5,"operate":"stop"}', 'POST /websites/del {"id":5,"deleteApp":false,"deleteBackup":false,"forceDelete":false,"deleteDB":false}', 'POST /websites/domains/del {"id":9}']);
  });

  it('edits, toggles and deletes proxy rules with version-dependent fallbacks', async () => {
    const f = fakePanel((_m, path) => (path === '/websites/proxies' ? [{ id: 7, name: 'root', modifier: '^~', match: '/', proxyPass: 'http://10.0.0.1:80', proxyHost: '$host', enable: true, serviceStatus: 'running' }] : undefined));
    const client = new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl);
    expect(await client.proxies(7)).toEqual([expect.objectContaining({ name: 'root', proxyPass: 'http://10.0.0.1:80', enable: true, serviceStatus: 'running', sslVerify: false })]);
    expect(f.seen[0]!.body).toEqual({ id: 7 });
    await client.upsertProxy({ websiteId: 7, operate: 'edit', name: 'root', modifier: '^~', match: '/', proxyPass: 'http://10.0.0.9:8080', proxyHost: '$host' });
    expect(f.seen.at(-1)).toMatchObject({ path: '/websites/proxies/update', body: { id: 7, operate: 'edit', name: 'root', proxyPass: 'http://10.0.0.9:8080', proxyHost: '$host', enable: true, cache: false } });

    const del = fakePanel((_m, path) => (path === '/websites/proxies/delete' ? html(404) : undefined));
    await new OnePanelClient('http://h', 'k', 'v2', del.fetchImpl).deleteProxy(7, 'root');
    expect(del.seen.map((s) => s.path)).toEqual(['/websites/proxies/delete', '/websites/proxies/del']);
    const none = fakePanel((_m, path) => (path === '/websites/proxies/update' ? envelope(500, '内部错误: unknown operate') : html(404)));
    await expect(new OnePanelClient('http://h', 'k', 'v2', none.fetchImpl).deleteProxy(7, 'root')).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('不支持删除反向代理规则') });
    expect(none.seen).toHaveLength(3);
    const denied = fakePanel(() => envelope(401, 'ErrApiConfigKeyInvalid'));
    await expect(new OnePanelClient('http://h', 'k', 'v2', denied.fetchImpl).deleteProxy(7, 'root')).rejects.toMatchObject({ kind: 'auth' });
    expect(denied.seen).toHaveLength(1);

    const toggle = fakePanel((_m, path) => (path === '/websites/proxies/status' ? html(404) : envelope(500, '内部错误: unknown operate')));
    await expect(new OnePanelClient('http://h', 'k', 'v2', toggle.fetchImpl).setProxyEnabled(7, 'root', false)).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('不支持启用 / 停用') });
    const ok = fakePanel(() => undefined);
    await new OnePanelClient('http://h', 'k', 'v2', ok.fetchImpl).setProxyEnabled(7, 'root', false);
    expect(ok.seen[0]!.body).toEqual({ id: 7, operate: 'disable', name: 'root' });
  });

  it('reads groups, certificates, accounts and https config', async () => {
    const f = fakePanel((_m, path) => {
      if (path === '/groups/search') return [{ id: 1, name: 'Default', type: 'website', isDefault: true }];
      if (path === '/websites/ssl/search') return { total: 1, items: [{ id: 4, primaryDomain: 'example.com', domains: 'example.com,*.example.com', provider: 'dnsAccount', status: 'ready', expireDate: '2027-03-21T00:00:00Z', pem: 'PEM', privateKey: 'KEY', acmeAccountId: 2, dnsAccountId: 1 }] };
      if (path === '/websites/acme/search') return { total: 1, items: [{ id: 2, email: 'a@b.c', type: 'letsencrypt', keyType: 'EC256' }] };
      if (path === '/websites/dns/search') return [{ id: 1, name: 'Cloudflare', type: 'CloudFlare' }];
      if (path === '/websites/7/https') return { enable: true, httpConfig: 'HTTPToHTTPS', SSLProtocol: ['TLSv1.3', 'TLSv1.2'], algorithm: 'ECDHE', hsts: true, httpsPort: '443', SSL: { id: 4, primaryDomain: 'example.com', domains: 'example.com', pem: 'PEM' } };
      if (path === '/websites/domains/7') return [{ id: 1, domain: 'gitlab.example.com', port: 80, ssl: false }];
      return undefined;
    });
    const client = new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl);
    expect(await client.groups()).toEqual([{ id: 1, name: 'Default', type: 'website', isDefault: true }]);
    expect(f.seen.find((s) => s.path === '/groups/search')!.body).toEqual({ type: 'website' });
    expect(await client.certificates()).toEqual([expect.objectContaining({ id: 4, hasPem: true, domains: 'example.com,*.example.com', status: 'ready', acmeAccountId: 2, dnsAccountId: 1 })]);
    expect(await client.acmeAccounts()).toEqual([{ id: 2, email: 'a@b.c', type: 'letsencrypt', keyType: 'EC256' }]);
    expect(await client.dnsAccounts()).toEqual([{ id: 1, name: 'Cloudflare', type: 'CloudFlare' }]);
    expect(await client.httpsConfig(7)).toMatchObject({ enable: true, httpConfig: 'HTTPToHTTPS', sslProtocol: ['TLSv1.3', 'TLSv1.2'], hsts: true, ssl: { id: 4 } });
    expect(await client.httpsConfig(8)).toMatchObject({ enable: false, ssl: null, sslProtocol: [] });
    expect(await client.domains(7)).toEqual([{ id: 1, domain: 'gitlab.example.com', port: 80, ssl: false }]);
    expect(parseCertificate({ id: 1, status: 'applying' })).toMatchObject({ id: 1, hasPem: false, status: 'applying', domains: '' });
  });

  it('applies for a certificate, waits for issuance and binds it to the website', async () => {
    let polls = 0;
    const f = fakePanel((method, path) => {
      if (path === '/websites/ssl' && method === 'POST') return { id: 11, primaryDomain: 'gitlab.example.com' };
      if (path === '/websites/ssl/11') return { id: 11, status: (++polls === 1 ? 'applying' : 'ready'), pem: polls === 1 ? '' : 'PEM' };
      return undefined;
    });
    const client = new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl);
    const progress: string[] = [];
    const sslId = await applyHttpsPlan(client, 7, { mode: 'acme', acmeAccountId: 2, dnsAccountId: 1, httpConfig: 'HTTPToHTTPS' }, { primaryDomain: 'gitlab.example.com', otherDomains: ['git.example.com'] }, (s) => progress.push(s));
    expect(sslId).toBe(11);
    expect(f.seen[0]).toMatchObject({ method: 'POST', path: '/websites/ssl', body: { primaryDomain: 'gitlab.example.com', otherDomains: 'git.example.com', provider: 'dnsAccount', acmeAccountId: 2, dnsAccountId: 1, keyType: 'EC256', apply: true, autoRenew: true } });
    expect(f.seen.filter((s) => s.path === '/websites/ssl/11').map((s) => s.method)).toEqual(['GET', 'GET']);
    expect(f.seen.at(-1)).toMatchObject({ method: 'POST', path: '/websites/7/https', body: { websiteId: 7, enable: true, type: 'existed', websiteSSLId: 11, importType: '', httpConfig: 'HTTPToHTTPS', SSLProtocol: ['TLSv1.3', 'TLSv1.2'], algorithm: expect.stringContaining('ECDHE'), hsts: true } });
    expect(progress.join(' > ')).toBe('申请证书（ACME DNS 验证） > 等待证书签发 > 等待证书签发：DNS 验证中… > 等待证书签发：ready > 绑定证书并启用 HTTPS');

    const fail = fakePanel((_m, path) => (path === '/websites/ssl/12' ? { id: 12, status: 'applyError', message: 'dns timeout' } : undefined));
    await expect(new OnePanelClient('http://h', 'k', 'v2', fail.fetchImpl).waitForCertificate(12)).rejects.toMatchObject({ kind: 'api', message: '证书申请失败：dns timeout' });
    const stuck = fakePanel((_m, path) => (path === '/websites/ssl/13' ? { id: 13, status: 'applying' } : undefined));
    await expect(new OnePanelClient('http://h', 'k', 'v2', stuck.fetchImpl, 1000, () => NOW).waitForCertificate(13, { timeoutMs: 0, intervalMs: 1 })).rejects.toMatchObject({ message: expect.stringContaining('证书申请超时') });

    const noId = fakePanel((method, path) => (path === '/websites/ssl' && method === 'POST' ? { id: 0 } : path === '/websites/ssl/search' ? { total: 2, items: [{ id: 3, primaryDomain: 'other.example.com' }, { id: 21, primaryDomain: 'gitlab.example.com', status: 'applying' }] } : undefined));
    expect(await new OnePanelClient('http://h', 'k', 'v1', noId.fetchImpl).applyCertificate({ primaryDomain: 'gitlab.example.com', otherDomains: [], acmeAccountId: 1, dnsAccountId: 1, keyType: 'P256' })).toBe(21);
    expect(noId.seen[0]!.body).toMatchObject({ keyType: 'P256', otherDomains: '' });
    const noRecord = fakePanel((method, path) => (path === '/websites/ssl' && method === 'POST' ? { id: 0 } : path === '/websites/ssl/search' ? { total: 0, items: [] } : undefined));
    await expect(new OnePanelClient('http://h', 'k', 'v2', noRecord.fetchImpl).applyCertificate({ primaryDomain: 'gitlab.example.com', otherDomains: [], acmeAccountId: 1, dnsAccountId: 1, keyType: 'EC256' })).rejects.toMatchObject({ kind: 'format' });
  });
});

describe('site helpers', () => {
  it('derives aliases, validates domains and composes suggestions', () => {
    expect(sanitizeAlias('idrac.corp.example')).toBe('idrac.corp.example');
    expect(sanitizeAlias('1panel.acme.example:8443')).toBe('1panel.acme.example');
    expect(sanitizeAlias('AI-Gateway.corp.example')).toBe('ai-gateway.corp.example');
    expect(sanitizeAlias('my_git.example.com')).toBe('my_git.example.com');
    expect(sanitizeAlias('*.example.com')).toBe('example.com');
    expect(sanitizeAlias('192.168.1.10')).toBe('192.168.1.10');
    expect(sanitizeAlias('default')).toBe('site');
    expect(sanitizeAlias('')).toBe('site');
    expect(isValidAlias('1panel-ai.corp.example')).toBe(true);
    expect(isValidAlias('default')).toBe(false);
    expect(isValidAlias('-bad')).toBe(false);
    expect(isValidAlias('has space')).toBe(false);
    expect(isValidSiteDomain('gitlab.example.com')).toBe(true);
    expect(isValidSiteDomain('*.example.com')).toBe(true);
    expect(isValidSiteDomain('192.168.1.10:8080')).toBe(true);
    expect(isValidSiteDomain('example.com:99999')).toBe(false);
    expect(isValidSiteDomain('bad domain')).toBe(false);
    expect(isValidSiteDomain('')).toBe(false);
    expect(parseDomainList('https://A.example.com/x, b.example.com；\n*.example.com a.example.com')).toEqual(['a.example.com', 'b.example.com', '*.example.com']);
    expect(registrableSuffix('a.b.example.com')).toBe('example.com');
    expect(registrableSuffix('x.example.com.cn')).toBe('example.com.cn');
    expect(registrableSuffix('example.com')).toBe('example.com');
    expect(suggestSuffixes(['idrac.corp.example', 'gitea.corp.example', 'a.goalmi.com', '*.acme.example', '192.168.1.1', 'localhost'])).toEqual(['corp.example', 'acme.example', 'goalmi.com']);
    expect(suggestSuffixes(['a.x.cn', 'b.y.cn'], 1)).toEqual(['x.cn']);
    expect(composeDomain('', 'corp.example')).toBe('corp.example');
    expect(composeDomain('Git', 'corp.example')).toBe('git.corp.example');
    expect(composeDomain('git.other.com', 'corp.example')).toBe('git.corp.example');
    expect(composeDomain('https://git.other.com/', 'corp.example')).toBe('git.corp.example');
  });

  it('builds and parses proxy targets', () => {
    expect(buildProxyUrl('http', '192.168.1.10', 3000)).toBe('http://192.168.1.10:3000');
    expect(buildProxyUrl('https', '192.168.1.10', 443)).toBe('https://192.168.1.10');
    expect(buildProxyUrl('http', '192.168.1.10/', 0)).toBe('http://192.168.1.10');
    expect(parseProxyUrl('https://10.0.0.8:8443')).toEqual({ scheme: 'https', host: '10.0.0.8', port: 8443 });
    expect(parseProxyUrl('http://host')).toEqual({ scheme: 'http', host: 'host', port: 80 });
    expect(parseProxyUrl('ftp://host')).toBeNull();
    expect(parseProxyUrl('http://host/path')).toBeNull();
    expect(normalizeProxyTarget('192.168.1.10:3000')).toBe('http://192.168.1.10:3000');
    expect(normalizeProxyTarget('https://192.168.1.10/')).toBe('https://192.168.1.10');
    expect(normalizeProxyTarget('http://192.168.1.10:80')).toBe('http://192.168.1.10');
    expect(normalizeProxyTarget('nas.local:5000/')).toBe('http://nas.local:5000');
    expect(normalizeProxyTarget('localhost:3000')).toBe('http://localhost:3000');
    expect(normalizeProxyTarget('http://nas.local:5000/sub')).toBeNull();
    expect(normalizeProxyTarget('not a url')).toBeNull();
    expect(normalizeProxyTarget('')).toBeNull();
    expect(normalizeProxyPass('10.0.0.1:8080/api/')).toBe('http://10.0.0.1:8080/api');
    expect(normalizeProxyPass('https://esxi.local/')).toBe('https://esxi.local');
    expect(normalizeProxyPass('http://host/path with space')).toBeNull();
    expect(PROXY_NAME_RE.test('root')).toBe(true);
    expect(PROXY_NAME_RE.test('a/b')).toBe(false);
  });

  it('matches certificates by exact and wildcard domains', () => {
    const exact = { primaryDomain: 'gitea.corp.example', domains: 'gitea.corp.example' };
    const wildcard = { primaryDomain: '*.corp.example', domains: '*.corp.example,corp.example' };
    const certs = [
      { ...exact, id: 1, hasPem: true },
      { ...wildcard, id: 2, hasPem: true },
      { ...exact, id: 3, hasPem: false },
    ];
    expect(certificateCovers(wildcard, 'new.corp.example:443')).toBe(true);
    expect(certificateCovers(wildcard, 'uecast.com')).toBe(false);
    expect(certificateCovers(wildcard, 'corp.example')).toBe(true);
    expect(pickCertificate(certs, 'gitea.corp.example')?.id).toBe(1);
    expect(pickCertificate(certs, 'new.corp.example')?.id).toBe(2);
    expect(pickCertificate([certs[2]!], 'gitea.corp.example')).toBeUndefined();
    expect(pickCertificate(certs, 'other.com')).toBeUndefined();
  });

  it('formats site urls and expiry', () => {
    expect(siteUrl({ primaryDomain: 'gitlab.example.com:8080', protocol: 'HTTP' })).toBe('http://gitlab.example.com:8080/');
    expect(siteUrl({ primaryDomain: 'gitlab.example.com', protocol: 'HTTPS' })).toBe('https://gitlab.example.com/');
    expect(daysUntil('')).toBeNull();
    expect(daysUntil('0001-01-01T00:00:00Z')).toBeNull();
    expect(daysUntil('2027-01-02T00:00:00Z', Date.parse('2027-01-01T00:00:00Z'))).toBe(1);
  });
});

describe('deployProxySite', () => {
  const base = { primaryDomain: 'gitlab.corp.example', alias: 'gitlab', otherDomains: ['git.corp.example'], listenPort: 0, proxy: 'http://192.168.1.10:3000', groupId: 1, remark: '' };
  const panel = (extra: (path: string, method: string) => FakeResult | undefined) =>
    fakePanel((_m, path) => {
      if (path === '/websites/search') return { total: 1, items: [{ ...SITE, alias: 'gitlab', primaryDomain: 'gitlab.corp.example' }] };
      if (path === '/websites/list') return [];
      return extra(path, _m);
    });

  it('creates the site only when https is disabled', async () => {
    const f = panel(() => undefined);
    const steps: string[] = [];
    const res = await deployProxySite(new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl), { ...base, https: { mode: 'none' } }, { onStep: (s) => steps.push(s) });
    expect(res).toEqual({ websiteId: 7, url: 'http://gitlab.corp.example/', sslId: null });
    expect(f.seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /websites', 'POST /websites/search', 'GET /websites/list']);
    expect(f.seen[0]!.body).toMatchObject({ type: 'proxy', alias: 'gitlab', proxy: 'http://192.168.1.10:3000', primaryDomain: 'gitlab.corp.example' });
    expect(steps).toEqual(['创建网站', '完成']);
  });

  it('imports a pasted certificate when https mode is manual', async () => {
    const f = panel(() => undefined);
    const res = await deployProxySite(new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl), { ...base, https: { mode: 'manual', certificate: 'CERT', privateKey: 'KEY', httpConfig: 'HTTPAlso' } });
    expect(res.sslId).toBeNull();
    expect(res.url).toBe('https://gitlab.corp.example/');
    expect(f.seen.at(-1)).toMatchObject({ method: 'POST', path: '/websites/7/https', body: { enable: true, type: 'manual', privateKey: 'KEY', certificate: 'CERT', importType: 'paste', httpConfig: 'HTTPAlso', hsts: true } });
  });

  it('binds an existing certificate and reports partial failure clearly', async () => {
    let n = 0;
    const f = panel((path) => (path === '/websites/7/https' && ++n === 1 ? envelope(500, '内部错误: ErrSSLValid') : undefined));
    const client = new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl);
    let created = 0;
    const input = { ...base, https: { mode: 'existing' as const, websiteSSLId: 4, httpConfig: 'HTTPToHTTPS' as const } };
    await expect(deployProxySite(client, input, { onCreated: () => created++ })).rejects.toMatchObject({ kind: 'api', message: '网站已创建（HTTP 可访问），但 HTTPS 配置失败：证书内容为空或无效（证书可能仍在申请中）' });
    expect(created).toBe(1);
    expect(await deployProxySite(client, input)).toEqual({ websiteId: 7, url: 'https://gitlab.corp.example/', sslId: 4 });
    expect(f.seen.at(-1)!.body).toMatchObject({ type: 'existed', websiteSSLId: 4 });
  });

  it('fails loudly when the panel does not list the newly created site', async () => {
    const f = fakePanel((_m, path) => (path === '/websites/search' ? { total: 0, items: [] } : undefined));
    await expect(deployProxySite(new OnePanelClient('http://h', 'k', 'v2', f.fetchImpl), { ...base, https: { mode: 'none' } })).rejects.toMatchObject({ kind: 'format', message: expect.stringContaining('未能在面板中找到') });
  });
});

describe('1Panel discovery', () => {
  it('normalizes origins and matches existing panels', () => {
    expect(originFromUrl('https://panel.example.com:8443/entrance?tab=1')).toBe('https://panel.example.com:8443');
    expect(originFromUrl('chrome://extensions')).toBeNull();
    expect(originFromUrl('')).toBeNull();
    const list = [{ id: 'a', baseUrl: 'https://panel.example.com/' }];
    expect(findMatchingPanel(list, 'https://panel.example.com/websites')?.id).toBe('a');
    expect(findMatchingPanel(list, 'http://other.example.com')).toBeUndefined();
  });

  it('detects 1Panel v2 and auto-reads apiKey from /core/auth/current when logged in', async () => {
    const fetchImpl: FetchLike = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/v2/core/auth/setting') return new Response(JSON.stringify({ code: 200, data: { panelName: 'MyPanel-v2', isDemo: false, needCaptcha: false } }));
      if (path === '/api/v2/core/auth/current') return new Response(JSON.stringify({ code: 200, data: { apiKey: 'demo-key-v2', apiInterfaceStatus: 'Enable', ipWhiteList: '0.0.0.0/0' } }));
      return new Response('', { status: 404 });
    };
    expect(await detectOnePanel('https://p.example.com/dashboard', { fetchImpl })).toEqual({
      baseUrl: 'https://p.example.com',
      version: 'v2',
      panelName: 'MyPanel-v2',
      loggedIn: true,
      apiKey: 'demo-key-v2',
      apiEnabled: true,
      ipWhiteList: '0.0.0.0/0',
    });
  });

  it('falls back to v2 settings/search and v1 settings/search, and handles logged-out or non-1Panel sites', async () => {
    const v2Legacy: FetchLike = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/v2/core/auth/setting') return new Response(JSON.stringify({ code: 200, data: { panelName: 'Legacy-v2', isDemo: false } }));
      if (path === '/api/v2/core/auth/current') return new Response(JSON.stringify({ code: 404, message: 'nope' }));
      if (path === '/api/v2/core/settings/search') return new Response(JSON.stringify({ code: 200, data: { apiKey: 'legacy-key', apiInterfaceStatus: 'Disable', panelName: 'Legacy-v2-Real' } }));
      return new Response('', { status: 404 });
    };
    expect(await detectOnePanel('http://10.0.0.5:10086/', { fetchImpl: v2Legacy })).toEqual({
      baseUrl: 'http://10.0.0.5:10086',
      version: 'v2',
      panelName: 'Legacy-v2-Real',
      loggedIn: true,
      apiKey: 'legacy-key',
      apiEnabled: false,
      ipWhiteList: '',
    });

    const v1LoggedOut: FetchLike = async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === '/api/v1/auth/setting') return new Response(JSON.stringify({ code: 200, data: { panelName: 'Panel-v1', isDemo: false } }));
      if (path === '/api/v1/settings/search') return new Response(JSON.stringify({ code: 401, message: 'unauth' }));
      return new Response('<html></html>', { status: 200 });
    };
    expect(await detectOnePanel('https://v1.example.com/', { fetchImpl: v1LoggedOut })).toEqual({
      baseUrl: 'https://v1.example.com',
      version: 'v1',
      panelName: 'Panel-v1',
      loggedIn: false,
      apiKey: '',
      apiEnabled: null,
      ipWhiteList: '',
    });

    const normalSite: FetchLike = async () => new Response('<html><title>Normal</title></html>', { status: 200 });
    expect(await detectOnePanel('https://www.example.com', { fetchImpl: normalSite })).toBeNull();
  });
});
