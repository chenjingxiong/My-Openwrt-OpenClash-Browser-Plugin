import { describe, expect, it } from 'vitest';
import { copyDhcpHost, copyDhcpHosts, copyDnsDomain, copyDnsDomains, copyDnsWildcard, copyDnsWildcards, copyPanelDomain, copyPanelDomains, copyPanelWebsite, copyPanelWebsites } from '../src/lib/copy';
import { OnePanelClient, type PanelCertificate, type PanelDomain, type PanelGroup, type PanelProxy, type PanelWebsite } from '../src/lib/onepanel/client';
import type { DhcpUci, OpenWrtApi } from '../src/lib/openwrt/api';

function makeMockOpenWrt(initial: Partial<DhcpUci>) {
  const calls: string[] = [];
  const uci: DhcpUci = {
    dnsmasq: initial.dnsmasq === undefined ? { id: 'cfg01', type: 'dnsmasq', anonymous: true, index: 0, options: {} } : initial.dnsmasq,
    hosts: [...(initial.hosts ?? [])],
    domains: [...(initial.domains ?? [])],
    wildcards: [...(initial.wildcards ?? [])],
    sections: [],
  };
  const api = {
    dhcpUci: async () => uci,
    addHost: async (name: string | null, macs: string[], ip: string) => {
      calls.push(`addHost:${name ?? ''}:${macs.join(',')}:${ip}`);
      return 'new-host';
    },
    setHost: async (section: string, host: { name: string | null; macs: string[]; ip: string }) => {
      calls.push(`setHost:${section}:${host.name ?? ''}:${host.macs.join(',')}:${host.ip}`);
    },
    addDomain: async (name: string, ip: string) => {
      calls.push(`addDomain:${name}:${ip}`);
      return 'new-dom';
    },
    setDomain: async (section: string, name: string, ip: string) => {
      calls.push(`setDomain:${section}:${name}:${ip}`);
    },
    addWildcard: async (domain: string, ip: string) => {
      calls.push(`addWildcard:${domain}:${ip}`);
    },
    removeWildcard: async (domain: string, ip: string) => {
      calls.push(`removeWildcard:${domain}:${ip}`);
    },
    applyDhcpDns: async (renewDhcp = false) => {
      calls.push(`apply:${renewDhcp}`);
    },
  } as unknown as OpenWrtApi;
  return { api, calls };
}

function makeMockPanel(state: {
  sites?: PanelWebsite[];
  domainsBySite?: Record<number, PanelDomain[]>;
  proxiesBySite?: Record<number, PanelProxy[]>;
  groups?: PanelGroup[];
  certs?: PanelCertificate[];
}) {
  const calls: string[] = [];
  const sites = [...(state.sites ?? [])];
  const domainsBySite = state.domainsBySite ?? {};
  const proxiesBySite = state.proxiesBySite ?? {};
  let nextSiteId = 100;

  const client = {
    keyType: 'EC256',
    version: 'v2',
    listWebsites: async () => sites,
    findWebsiteByAlias: async (alias: string) => sites.find((s) => s.alias.toLowerCase() === alias.toLowerCase()),
    domains: async (websiteId: number) => domainsBySite[websiteId] ?? [],
    proxies: async (websiteId: number) => proxiesBySite[websiteId] ?? [],
    httpsConfig: async () => ({ enable: true, httpConfig: 'HTTPToHTTPS', sslProtocol: ['TLSv1.3'], algorithm: '', hsts: true, hstsIncludeSubDomains: false, http3: false, httpsPort: '443', ssl: null }),
    groups: async () => state.groups ?? [{ id: 1, name: '默认分组', type: 'website', isDefault: true }],
    certificates: async () => state.certs ?? [],
    createProxySite: async (input: { primaryDomain: string; alias: string; otherDomains: string[]; listenPort: number; proxy: string; groupId: number; remark?: string }) => {
      calls.push(`create:${input.primaryDomain}:${input.alias}:${input.proxy}:${input.otherDomains.join(',')}:p${input.listenPort}:g${input.groupId}`);
      sites.push({
        id: ++nextSiteId,
        primaryDomain: input.primaryDomain,
        alias: input.alias,
        type: 'proxy',
        protocol: 'HTTP',
        status: 'Running',
        remark: input.remark ?? '',
        groupId: input.groupId,
        sslStatus: '',
        sslExpireDate: '',
        sslDomainMismatch: false,
        sitePath: '',
        appName: '',
        createdAt: '',
        httpConfig: '',
        proxy: input.proxy,
      });
    },
    updateHttps: async (input: { websiteId: number; websiteSSLId?: number; httpConfig: string }) => {
      calls.push(`https:${input.websiteId}:ssl${input.websiteSSLId}:${input.httpConfig}`);
    },
    upsertProxy: async (input: { websiteId: number; operate: string; name: string; match: string; proxyPass: string }) => {
      calls.push(`proxy:${input.websiteId}:${input.operate}:${input.name}:${input.match}:${input.proxyPass}`);
    },
    addDomains: async (websiteId: number, domains: string[], port: number) => {
      calls.push(`addDomains:${websiteId}:${domains.join(',')}:p${port}`);
      return [];
    },
  } as unknown as OnePanelClient;
  return { client, calls };
}

describe('copyDhcpHost', () => {
  it('adds missing binding, skips exact match or conflict, and overwrites single conflicting entry', async () => {
    const empty = makeMockOpenWrt({});
    expect(await copyDhcpHost(empty.api, { name: 'nas', macs: ['AA:BB:CC:DD:EE:FF'], ip: '192.168.1.10' })).toMatchObject({ status: 'ok' });
    expect(empty.calls).toEqual(['addHost:nas:aa:bb:cc:dd:ee:ff:192.168.1.10', 'apply:true']);

    const exact = makeMockOpenWrt({ hosts: [{ section: 'h1', name: 'nas', macs: ['aa:bb:cc:dd:ee:ff'], ip: '192.168.1.10' }] });
    expect(await copyDhcpHost(exact.api, { name: 'nas', macs: ['AA:BB:CC:DD:EE:FF'], ip: '192.168.1.10' })).toMatchObject({ status: 'skip' });
    expect(exact.calls).toEqual([]);

    const conflict = makeMockOpenWrt({ hosts: [{ section: 'h1', name: 'old', macs: ['11:22:33:44:55:66'], ip: '192.168.1.10' }] });
    expect(await copyDhcpHost(conflict.api, { name: 'nas', macs: ['aa:bb:cc:dd:ee:ff'], ip: '192.168.1.10' }, 'skip')).toMatchObject({ status: 'skip' });
    expect(await copyDhcpHost(conflict.api, { name: 'nas', macs: ['aa:bb:cc:dd:ee:ff'], ip: '192.168.1.10' }, 'overwrite')).toMatchObject({ status: 'ok' });
    expect(conflict.calls).toEqual(['setHost:h1:nas:aa:bb:cc:dd:ee:ff:192.168.1.10', 'apply:true']);

    const doubleConflict = makeMockOpenWrt({
      hosts: [
        { section: 'h1', name: 'a', macs: ['11:22:33:44:55:66'], ip: '192.168.1.10' },
        { section: 'h2', name: 'b', macs: ['aa:bb:cc:dd:ee:ff'], ip: '192.168.1.20' },
      ],
    });
    expect(await copyDhcpHost(doubleConflict.api, { name: 'nas', macs: ['aa:bb:cc:dd:ee:ff'], ip: '192.168.1.10' }, 'overwrite')).toMatchObject({ status: 'error' });
    expect(doubleConflict.calls).toEqual([]);
  });
});

describe('copyDnsDomain / copyDnsWildcard', () => {
  it('handles add, exact skip, conflict skip, and overwrite for exact DNS records', async () => {
    const empty = makeMockOpenWrt({});
    expect(await copyDnsDomain(empty.api, { name: 'App.Example.com', ip: '10.0.0.2' })).toMatchObject({ status: 'ok' });
    expect(empty.calls).toEqual(['addDomain:app.example.com:10.0.0.2', 'apply:false']);

    const existing = makeMockOpenWrt({ domains: [{ section: 'd1', name: 'app.example.com', ip: '10.0.0.1' }] });
    expect(await copyDnsDomain(existing.api, { name: 'app.example.com', ip: '10.0.0.1' })).toMatchObject({ status: 'skip' });
    expect(await copyDnsDomain(existing.api, { name: 'app.example.com', ip: '10.0.0.2' }, 'skip')).toMatchObject({ status: 'skip' });
    expect(await copyDnsDomain(existing.api, { name: 'app.example.com', ip: '10.0.0.2' }, 'overwrite')).toMatchObject({ status: 'ok' });
    expect(existing.calls).toEqual(['setDomain:d1:app.example.com:10.0.0.2', 'apply:false']);
  });

  it('handles missing dnsmasq, exact skip, conflict skip, and overwrite for wildcards', async () => {
    const noDnsmasq = makeMockOpenWrt({ dnsmasq: null });
    expect(await copyDnsWildcard(noDnsmasq.api, { domain: 'example.com', ip: '10.0.0.2' })).toMatchObject({ status: 'error' });

    const existing = makeMockOpenWrt({ wildcards: [{ domain: 'example.com', ip: '10.0.0.1' }] });
    expect(await copyDnsWildcard(existing.api, { domain: 'example.com', ip: '10.0.0.1' })).toMatchObject({ status: 'skip' });
    expect(await copyDnsWildcard(existing.api, { domain: 'example.com', ip: '10.0.0.2' }, 'skip')).toMatchObject({ status: 'skip' });
    expect(await copyDnsWildcard(existing.api, { domain: 'example.com', ip: '10.0.0.2' }, 'overwrite')).toMatchObject({ status: 'ok' });
    expect(existing.calls).toEqual(['removeWildcard:example.com:10.0.0.1', 'addWildcard:example.com:10.0.0.2', 'apply:false']);
  });
});

describe('copyPanelWebsite / copyPanelDomain', () => {
  const sourceSite: PanelWebsite = {
    id: 1,
    primaryDomain: 'app.example.com',
    alias: 'app.example.com',
    type: 'proxy',
    protocol: 'HTTPS',
    status: 'Running',
    remark: '应用',
    groupId: 1,
    sslStatus: 'success',
    sslExpireDate: '2027-01-01',
    sslDomainMismatch: false,
    sitePath: '',
    appName: '',
    createdAt: '',
    httpConfig: 'HTTPToHTTPS',
    proxy: 'http://192.168.1.10:3000',
  };

  it('copies proxy website with other domains, matching HTTPS cert, and extra proxy rules', async () => {
    const src = makeMockPanel({
      sites: [sourceSite],
      domainsBySite: {
        1: [
          { id: 1, domain: 'app.example.com', port: 80, ssl: true },
          { id: 2, domain: 'app2.example.com', port: 80, ssl: true },
        ],
      },
      proxiesBySite: {
        1: [
          { id: 1, name: 'root', modifier: '^~', match: '/', proxyPass: 'http://192.168.1.10:3000', proxyHost: '$host', enable: true, cache: false, cacheTime: 0, cacheUnit: 'm', serverCacheTime: 0, serverCacheUnit: 'm', sni: false, proxySSLName: '', sslVerify: false, content: '', filePath: '', serviceStatus: '' },
          { id: 2, name: 'api', modifier: '^~', match: '/api', proxyPass: 'http://192.168.1.10:8080', proxyHost: '$host', enable: true, cache: false, cacheTime: 0, cacheUnit: 'm', serverCacheTime: 0, serverCacheUnit: 'm', sni: false, proxySSLName: '', sslVerify: false, content: '', filePath: '', serviceStatus: '' },
        ],
      },
    });
    const dst = makeMockPanel({
      certs: [
        {
          id: 9,
          primaryDomain: '*.example.com',
          domains: '*.example.com',
          provider: 'dnsAccount',
          type: '',
          status: 'ready',
          expireDate: '2027-06-01',
          startDate: '',
          organization: '',
          autoRenew: true,
          keyType: 'EC256',
          hasPem: true,
          acmeAccountId: 1,
          dnsAccountId: 1,
          description: '',
          createdAt: '',
          message: '',
        },
      ],
    });

    const r = await copyPanelWebsite(src.client, sourceSite, dst.client, { matchHttps: true });
    expect(r.status).toBe('ok');
    expect(r.url).toBe('https://app.example.com/');
    expect(dst.calls).toEqual([
      'create:app.example.com:app.example.com:http://192.168.1.10:3000:app2.example.com:p80:g1',
      'https:101:ssl9:HTTPToHTTPS',
      'proxy:101:create:api:/api:http://192.168.1.10:8080',
    ]);

    // 再次复制同名域名应跳过
    expect(await copyPanelWebsite(src.client, sourceSite, dst.client, { matchHttps: true })).toMatchObject({ status: 'skip' });
  });

  it('skips non-proxy sites and copies individual domains while avoiding duplicates', async () => {
    const src = makeMockPanel({});
    const dst = makeMockPanel({
      domainsBySite: { 7: [{ id: 1, domain: 'old.example.com', port: 80, ssl: false }] },
    });
    expect(await copyPanelWebsite(src.client, { ...sourceSite, type: 'static' }, dst.client)).toMatchObject({ status: 'error' });
    expect(await copyPanelDomain(dst.client, 7, 'old.example.com', 80)).toMatchObject({ status: 'skip' });
    expect(await copyPanelDomain(dst.client, 7, 'new.example.com', 80)).toMatchObject({ status: 'ok' });
    expect(dst.calls).toEqual(['addDomains:7:new.example.com:p80']);
  });

  it('batches router DHCP/DNS copies with a single applyDhcpDns reload and handles intra-batch duplicates', async () => {
    const dhcpTarget = makeMockOpenWrt({ hosts: [{ section: 'h0', name: 'existing', macs: ['aa:aa:aa:aa:aa:aa'], ip: '192.168.1.5' }] });
    const dhcpRes = await copyDhcpHosts(dhcpTarget.api, [
      { name: 'existing', macs: ['AA:AA:AA:AA:AA:AA'], ip: '192.168.1.5' },
      { name: 'a', macs: ['11:11:11:11:11:11'], ip: '192.168.1.11' },
      { name: 'a-dup', macs: ['11:11:11:11:11:11'], ip: '192.168.1.11' },
      { name: 'b', macs: ['22:22:22:22:22:22'], ip: '192.168.1.12' },
    ]);
    expect(dhcpRes.status).toBe('ok');
    expect(dhcpRes.message).toContain('成功 2');
    expect(dhcpRes.message).toContain('跳过 2');
    expect(dhcpTarget.calls.filter((c) => c === 'apply:true')).toHaveLength(1);

    const dnsTarget = makeMockOpenWrt({ domains: [{ section: 'd0', name: 'old.local', ip: '10.0.0.1' }] });
    const dnsRes = await copyDnsDomains(
      dnsTarget.api,
      [
        { name: 'old.local', ip: '10.0.0.9' },
        { name: 'new.local', ip: '10.0.0.2' },
      ],
      'overwrite',
    );
    expect(dnsRes.status).toBe('ok');
    expect(dnsRes.message).toContain('成功 2');
    expect(dnsTarget.calls).toEqual(['setDomain:d0:old.local:10.0.0.9', 'addDomain:new.local:10.0.0.2', 'apply:false']);

    const wildTarget = makeMockOpenWrt({ wildcards: [{ domain: 'a.local', ip: '10.0.0.1' }] });
    const wildRes = await copyDnsWildcards(
      wildTarget.api,
      [
        { domain: 'a.local', ip: '10.0.0.1' },
        { domain: 'b.local', ip: '10.0.0.2' },
      ],
      'skip',
    );
    expect(wildRes.status).toBe('ok');
    expect(wildRes.message).toContain('成功 1');
    expect(wildRes.message).toContain('跳过 1');
    expect(wildTarget.calls).toEqual(['addWildcard:b.local:10.0.0.2', 'apply:false']);
  });

  it('batches 1Panel websites (skipping self-panel sites) and domains (grouped by port with deduplication)', async () => {
    const srcA = makeMockPanel({ sites: [sourceSite] });
    const siteB: PanelWebsite = { ...sourceSite, id: 2, primaryDomain: 'b.example.com', alias: 'b.example.com', protocol: 'HTTP', proxy: 'http://192.168.1.20:8080' };
    const srcB = makeMockPanel({ sites: [siteB] });
    const dst = makeMockPanel({});

    const siteBatch = await copyPanelWebsites(
      [
        { sourcePanelId: 'pA', sourceClient: srcA.client, site: sourceSite },
        { sourcePanelId: 'pB', sourceClient: srcB.client, site: siteB },
      ],
      'pA',
      dst.client,
      { matchHttps: false },
    );
    expect(siteBatch.status).toBe('ok');
    expect(siteBatch.message).toContain('成功 1');
    expect(siteBatch.message).toContain('跳过 1');
    expect(dst.calls).toEqual(['create:b.example.com:b.example.com:http://192.168.1.20:8080::p0:g1']);

    const domDst = makeMockPanel({ domainsBySite: { 9: [{ id: 1, domain: 'dup.example.com', port: 80, ssl: false }] } });
    const domBatch = await copyPanelDomains(domDst.client, 9, [
      { domain: 'DUP.example.com', port: 80 },
      { domain: 'one.example.com', port: 80 },
      { domain: 'two.example.com', port: 80 },
      { domain: 'one.example.com', port: 80 },
      { domain: 'alt.example.com', port: 8080 },
    ]);
    expect(domBatch.status).toBe('ok');
    expect(domBatch.message).toContain('成功 3');
    expect(domBatch.message).toContain('跳过 2');
    expect(domDst.calls).toEqual(['addDomains:9:one.example.com,two.example.com:p80', 'addDomains:9:alt.example.com:p8080']);
  });
});
