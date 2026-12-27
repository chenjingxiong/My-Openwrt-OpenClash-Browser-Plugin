import { describe, expect, it } from 'vitest';
import type { ClashProxy, ClashRule } from '../src/lib/clash/client';
import { buildRule, cidrMatch, matchRules, resolveChain, suggestRule, validTargets } from '../src/lib/clash/rules';
import { hostFromUrl, hostSuffixes, isIpLiteral, isValidHostname, isValidMac } from '../src/lib/util';

const proxies: Record<string, ClashProxy> = {
  '🚀 节点选择': { name: '🚀 节点选择', type: 'Selector', now: '🇸🇬 新加坡节点', all: ['🚀 节点选择', 'DIRECT'] },
  '🇸🇬 新加坡节点': { name: '🇸🇬 新加坡节点', type: 'URLTest', now: '🇸🇬新加坡3 | hy2', all: [] },
  DIRECT: { name: 'DIRECT', type: 'Direct' },
  '🐟 漏网之鱼': { name: '🐟 漏网之鱼', type: 'Selector', now: '🚀 节点选择' },
};

const rules: ClashRule[] = [
  { index: 0, type: 'DomainSuffix', payload: 'browserleaks.net', proxy: '🐟 漏网之鱼' },
  { index: 1, type: 'DomainSuffix', payload: 'uecast.cn', proxy: 'DIRECT' },
  { index: 2, type: 'GeoIP', payload: 'CN', proxy: 'DIRECT' },
  { index: 3, type: 'IPCIDR', payload: '192.168.0.0/16', proxy: 'DIRECT' },
  { index: 4, type: 'RuleSet', payload: 'cn-domains', proxy: 'DIRECT' },
  { index: 5, type: 'Match', payload: '', proxy: '🐟 漏网之鱼' },
];

describe('cidrMatch', () => {
  it('matches v4 and v6 ranges', () => {
    expect(cidrMatch('192.168.1.1', '192.168.0.0/16')).toBe(true);
    expect(cidrMatch('192.169.5.1', '192.168.0.0/16')).toBe(false);
    expect(cidrMatch('10.0.0.1', '10.0.0.1/32')).toBe(true);
    expect(cidrMatch('8.8.8.6', '8.8.8.4/30')).toBe(true);
    expect(cidrMatch('8.8.8.8', '8.8.8.4/30')).toBe(false);
    expect(cidrMatch('8.8.8.5', '8.8.8.4/31')).toBe(true);
    expect(cidrMatch('8.8.8.6', '8.8.8.4/31')).toBe(false);
    expect(cidrMatch('2408:8207::1', '2408:8207::/32')).toBe(true);
    expect(cidrMatch('2408:8208::1', '2408:8207::/32')).toBe(false);
    expect(cidrMatch('::ffff:8.8.8.8', '8.8.8.0/24')).toBe(true);
    expect(cidrMatch('192.168.1.1', '2408::/32')).toBe(false);
    expect(cidrMatch('1.1.1.1', 'bad')).toBe(false);
  });
});

describe('matchRules', () => {
  it('returns first matching rule with resolved chain', () => {
    expect(matchRules(rules, proxies, 'gitea.uecast.cn')).toMatchObject({ rule: { index: 1 }, chain: ['DIRECT'], final: 'DIRECT' });
    expect(matchRules(rules, proxies, 'browserleaks.net')).toMatchObject({ chain: ['🐟 漏网之鱼', '🚀 节点选择', '🇸🇬 新加坡节点', '🇸🇬新加坡3 | hy2'], final: '🇸🇬新加坡3 | hy2' });
    expect(matchRules(rules, proxies, 'Example.COM')).toMatchObject({ rule: { index: 5 } });
    expect(matchRules(rules, proxies, '192.168.1.6')).toMatchObject({ rule: { index: 3 } });
    // 无法离线求值的 GeoIP / RuleSet 跳过，但 IP 仍命中后面的 IPCIDR
    expect(matchRules(rules, proxies, '8.8.8.8')).toMatchObject({ rule: { index: 5 } });
  });
  it('handles keyword / regex / port rules and missing proxies', () => {
    const r: ClashRule[] = [
      { index: 0, type: 'DomainKeyword', payload: 'GitHub', proxy: 'A' },
      { index: 1, type: 'DomainRegex', payload: '^api\\..*\\.com$', proxy: 'B' },
      { index: 2, type: 'DstPort', payload: '8443', proxy: 'C' },
      { index: 3, type: 'DstPort', payload: '8000-8080', proxy: 'D' },
      { index: 4, type: 'DomainRegex', payload: '(', proxy: 'E' },
      { index: 5, type: 'Match', payload: '', proxy: 'Z' },
    ];
    expect(matchRules(r, {}, 'api.github.com')?.rule.proxy).toBe('A');
    expect(matchRules(r, {}, 'api.foo.com')?.rule.proxy).toBe('B');
    expect(matchRules(r, {}, 'x.org', 8443)?.rule.proxy).toBe('C');
    expect(matchRules(r, {}, 'x.org', 8080)?.rule.proxy).toBe('D');
    expect(matchRules(r, {}, 'x.org', 8081)?.rule.proxy).toBe('Z');
    expect(matchRules(r, {}, 'x.org')?.rule.proxy).toBe('Z');
    expect(resolveChain({}, 'Nothing')).toEqual(['Nothing']);
  });
});

describe('rule construction', () => {
  it('suggests type and candidates for hosts and IPs', () => {
    expect(suggestRule('www.example.co.uk')).toEqual({ type: 'DOMAIN-SUFFIX', payload: 'www.example.co.uk', candidates: ['www.example.co.uk', 'example.co.uk', 'co.uk', 'uk'] });
    expect(suggestRule('192.168.1.6')).toEqual({ type: 'IP-CIDR', payload: '192.168.1.6/32', candidates: [] });
    expect(suggestRule('fd00::1')).toMatchObject({ type: 'IP-CIDR6', payload: 'fd00::1/128' });
    expect(buildRule('DOMAIN-SUFFIX', 'a.com', 'DIRECT')).toBe('DOMAIN-SUFFIX,a.com,DIRECT');
    expect([...validTargets(proxies)].sort()).toEqual(['COMPATIBLE', 'DIRECT', 'GLOBAL', 'PASS', 'REJECT', 'REJECT-DROP', '🚀 节点选择', '🐟 漏网之鱼', '🇸🇬 新加坡节点'].sort());
  });
});

describe('host helpers', () => {
  it('extracts hostnames only from http(s) urls', () => {
    expect(hostFromUrl('https://a.b.com:8443/path?q=1')).toBe('a.b.com');
    expect(hostFromUrl('http://[fd00::1]/')).toBe('fd00::1');
    expect(hostFromUrl('chrome-extension://abc/popup.html')).toBeNull();
    expect(hostFromUrl('file:///C:/x')).toBeNull();
    expect(hostFromUrl('about:blank')).toBeNull();
  });
  it('validates hosts, macs and suffixes', () => {
    expect(isValidHostname('Gitea.uecast.cn')).toBe(true);
    expect(isValidHostname('esxi-2.uecast.cn')).toBe(true);
    expect(isValidHostname('bad name')).toBe(false);
    expect(isValidHostname('a..b')).toBe(false);
    expect(isValidMac('00:50:56:BF:16:78')).toBe(true);
    expect(isValidMac('00:50:56')).toBe(false);
    expect(isIpLiteral('192.168.1.1')).toBe(true);
    expect(isIpLiteral('fe80::1')).toBe(true);
    expect(hostSuffixes('a.b.com')).toEqual(['a.b.com', 'b.com', 'com']);
    expect(hostSuffixes('10.0.0.1')).toEqual(['10.0.0.1']);
  });
});
