import { describe, expect, it } from 'vitest';
import type { ClashConnection, ClashProxy, ClashRule } from '../src/lib/clash/client';
import { resolvePageRoutes, type RuntimeConnectionRecord } from '../src/lib/clash/pageRoutes';
import { DEFAULT_OVERLAY, normalizeOverlayPrefs, routerDisplayName } from '../src/lib/settings';

function makeConn(partial: Partial<ClashConnection> & { host?: string; ip?: string; chains: string[] }): ClashConnection {
  return {
    id: partial.id ?? Math.random().toString(36).slice(2),
    metadata: {
      network: 'tcp',
      type: 'HTTPS',
      sourceIP: '192.168.1.50',
      destinationIP: partial.ip ?? '1.2.3.4',
      sourcePort: '50000',
      destinationPort: '443',
      host: partial.host ?? '',
      dnsMode: 'fake-ip',
    },
    upload: 100,
    download: 200,
    start: partial.start ?? '2026-12-27T12:00:00Z',
    chains: partial.chains,
    rule: partial.rule ?? 'RuleSet',
    rulePayload: partial.rulePayload ?? 'github',
  };
}

describe('resolvePageRoutes', () => {
  const proxies: Record<string, ClashProxy> = {
    '🚀 节点选择': { name: '🚀 节点选择', type: 'Selector', now: '🇸🇬 新加坡 01' },
    '🇸🇬 新加坡 01': { name: '🇸🇬 新加坡 01', type: 'Vmess' },
    DIRECT: { name: 'DIRECT', type: 'Direct' },
  };
  const rules: ClashRule[] = [
    { index: 0, type: 'DomainSuffix', payload: 'cn', proxy: 'DIRECT' },
    { index: 1, type: 'RuleSet', payload: 'proxy-list', proxy: '🚀 节点选择' },
    { index: 2, type: 'Match', payload: '', proxy: '🚀 节点选择' },
  ];

  it('prefers live then recent runtime connections over rule fallback, never guessing MATCH', () => {
    const recent = new Map<string, RuntimeConnectionRecord>([
      [
        'cdn.shortlived.io',
        {
          host: 'cdn.shortlived.io',
          ip: '104.18.1.1',
          chains: ['DIRECT', '云服务'],
          rule: 'RuleSet',
          rulePayload: 'cloudflare',
          lastSeenAt: 1000,
          active: false,
          activeCount: 0,
        },
      ],
    ]);

    const res = resolvePageRoutes({
      mainHost: 'github.com',
      hosts: ['cdn.shortlived.io', 'static.example.cn', 'ads.doubleclick.net', 'unknown.example.org', '203.0.113.9'],
      connections: [
        makeConn({ host: 'github.com', ip: '140.82.112.4', chains: ['🇸🇬 新加坡 01', '🚀 节点选择'], start: '2026-12-27T12:00:01Z' }),
        makeConn({ host: 'github.com', ip: '140.82.112.5', chains: ['🇯🇵 日本 02', '🚀 节点选择'], start: '2026-12-27T12:00:05Z' }),
        makeConn({ host: 'ads.doubleclick.net', ip: '198.18.0.22', chains: ['REJECT'], rule: 'DomainSuffix', rulePayload: 'doubleclick.net' }),
        makeConn({ host: '', ip: '203.0.113.9', chains: ['DIRECT'], rule: 'IPCIDR', rulePayload: '203.0.113.0/24' }),
      ],
      recentConnections: recent,
      rules,
      proxies,
      now: 12345,
    });

    expect(res.capturedAt).toBe(12345);
    expect(res.entries[0]).toMatchObject({
      host: 'github.com',
      isMain: true,
      exitNode: '🇯🇵 日本 02',
      chain: ['🚀 节点选择', '🇯🇵 日本 02'],
      kind: 'proxy',
      source: 'live',
      ip: '140.82.112.5',
      activeCount: 2,
    });

    const shortLived = res.entries.find((e) => e.host === 'cdn.shortlived.io');
    expect(shortLived).toMatchObject({ kind: 'direct', exitNode: 'DIRECT', chain: ['云服务', 'DIRECT'], source: 'recent', ip: '104.18.1.1' });

    const ads = res.entries.find((e) => e.host === 'ads.doubleclick.net');
    expect(ads).toMatchObject({ kind: 'reject', exitNode: 'REJECT', source: 'live', ip: undefined });

    const cn = res.entries.find((e) => e.host === 'static.example.cn');
    expect(cn).toMatchObject({ kind: 'direct', exitNode: 'DIRECT', source: 'rule' });

    const unknown = res.entries.find((e) => e.host === 'unknown.example.org');
    expect(unknown).toMatchObject({ kind: 'unknown', exitNode: '未捕获', source: 'unknown' });

    const rawIp = res.entries.find((e) => e.host === '203.0.113.9');
    expect(rawIp).toMatchObject({ kind: 'direct', exitNode: 'DIRECT', source: 'live', ip: '203.0.113.9' });

    expect(res.summary).toEqual({ total: 6, direct: 3, proxy: 1, reject: 1, unknown: 1 });
  });

  it('deduplicates hosts, strips IPv6 brackets, and puts main host first', () => {
    const res = resolvePageRoutes({
      mainHost: 'WWW.Example.CN.',
      hosts: ['www.example.cn', '[2001:db8::1]', '2001:db8::1'],
      connections: [],
      rules: [],
      proxies: {},
    });
    expect(res.entries.map((e) => e.host)).toEqual(['www.example.cn', '2001:db8::1']);
    expect(res.entries[0]?.isMain).toBe(true);
    expect(res.summary).toEqual({ total: 2, direct: 0, proxy: 0, reject: 0, unknown: 2 });
  });
});

describe('routerDisplayName & normalizeOverlayPrefs', () => {
  it('appends configured address when not already in name', () => {
    expect(routerDisplayName({ name: '路由器1', baseUrl: 'http://192.168.1.1' })).toBe('路由器1 (192.168.1.1)');
    expect(routerDisplayName({ name: '家 (192.168.1.1)', baseUrl: 'http://192.168.1.1/' })).toBe('家 (192.168.1.1)');
    expect(routerDisplayName({ name: '主路由', baseUrl: 'https://gw.example.com:8443/' })).toBe('主路由 (gw.example.com:8443)');
  });

  it('fills defaults and clamps out-of-range values', () => {
    expect(normalizeOverlayPrefs(undefined)).toEqual(DEFAULT_OVERLAY);
    expect(normalizeOverlayPrefs({ enabled: false, displaySeconds: 999, opacity: 0.01, color: 'bad', icon: 'invalid', customIcon: '🚀AB', hiddenHosts: [' Example.COM ', 'example.com', ''] })).toEqual({
      enabled: false,
      displaySeconds: 60,
      opacity: 0.1,
      color: DEFAULT_OVERLAY.color,
      icon: DEFAULT_OVERLAY.icon,
      customIcon: '🚀A',
      hiddenHosts: ['example.com'],
    });
  });
});
