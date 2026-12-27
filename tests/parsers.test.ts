import { describe, expect, it } from 'vitest';
import {
  formatAddressEntry,
  lastRealtimeSample,
  parseAddressEntry,
  parseArp,
  parseDhcpUci,
  parseLeases,
  parseLoad,
  parseNetDev,
  parseOpenClashUci,
  parseServiceList,
  netDevRates,
} from '../src/lib/openwrt/parsers';

const DHCP_VALUES = {
  cfg01411c: { '.type': 'dnsmasq', '.name': 'cfg01411c', '.anonymous': true, '.index': 0, domainneeded: '1', server: ['127.0.0.1#7874'], address: '/api.uecast.cn/192.168.9.8' },
  lan: { '.type': 'dhcp', '.name': 'lan', '.anonymous': false, '.index': 1, interface: 'lan', start: '100' },
  cfg05f37d: { '.type': 'domain', '.anonymous': true, '.index': 4, name: 'Gitea.Uecast.cn', ip: '192.168.9.8' },
  cfg0efe63: { '.type': 'host', '.anonymous': true, '.index': 13, name: 'Win11-Template', mac: ['00:50:56:BF:16:78'], ip: '192.168.1.235' },
  cfg0efe64: { '.type': 'host', '.anonymous': true, '.index': 14, mac: ['00:50:56:BF:16:79', '00:50:56:BF:16:7A'], ip: '192.168.1.236' },
};

describe('dhcp uci parsing', () => {
  it('groups dnsmasq / domain / host sections and normalizes case', () => {
    const uci = parseDhcpUci(DHCP_VALUES);
    expect(uci.dnsmasq?.id).toBe('cfg01411c');
    expect(uci.domains).toEqual([{ section: 'cfg05f37d', name: 'gitea.uecast.cn', ip: '192.168.9.8' }]);
    expect(uci.hosts).toEqual([
      { section: 'cfg0efe63', name: 'Win11-Template', macs: ['00:50:56:bf:16:78'], ip: '192.168.1.235' },
      { section: 'cfg0efe64', name: null, macs: ['00:50:56:bf:16:79', '00:50:56:bf:16:7a'], ip: '192.168.1.236' },
    ]);
    expect(uci.wildcards).toEqual([{ domain: 'api.uecast.cn', ip: '192.168.9.8' }]);
    expect(uci.sections.map((s) => s.id)).toEqual(['cfg01411c', 'lan', 'cfg05f37d', 'cfg0efe63', 'cfg0efe64']);
  });

  it('handles string or list address options and rejects unmanaged address syntax', () => {
    expect(parseAddressEntry('/example.lan/192.168.1.10')).toEqual({ domain: 'example.lan', ip: '192.168.1.10' });
    expect(parseAddressEntry('/blocked.invalid/')).toBeNull();
    expect(formatAddressEntry('Example.LAN', '10.0.0.1')).toBe('/example.lan/10.0.0.1');
    const uci = parseDhcpUci({ d: { '.type': 'dnsmasq', '.index': 0, address: ['/a.com/1.1.1.1', '/b.com/2.2.2.2'] } });
    expect(uci.wildcards.map((w) => w.domain)).toEqual(['a.com', 'b.com']);
    expect(parseDhcpUci({}).dnsmasq).toBeNull();
  });
});

describe('openclash uci parsing', () => {
  it('maps the options the plugin needs and resolves the active subscription', () => {
    const oc = parseOpenClashUci({
      cfg: { '.type': 'openclash', '.index': 0, cn_port: '9090', dashboard_password: 's3', enable: '1', proxy_mode: 'rule', en_mode: 'fake-ip-tun', config_path: '/etc/openclash/config/config.yaml', enable_custom_clash_rules: '1', release_branch: 'dev' },
      sub: { '.type': 'config_subscribe', name: 'default', enabled: '1', address: 'https://example.com/x/abc?t=clash' },
    });
    expect(oc).toMatchObject({ section: 'cfg', cnPort: 9090, dashboardPassword: 's3', enable: true, configPath: '/etc/openclash/config/config.yaml', enableCustomClashRules: true, subscription: { name: 'default', enabled: true } });
    expect(parseOpenClashUci({})).toBeNull();
    expect(parseOpenClashUci({ cfg: { '.type': 'openclash' } })).toMatchObject({ cnPort: 9090, subscription: null, enable: false });
  });
});

describe('system text parsing', () => {
  it('parses /proc/net/dev and computes rates', () => {
    const text = 'Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets\n eth1: 1000 1 0 0 0 0 0 0 500 1\n br-lan:    2000 1 0 0 0 0 0 0    300 1\n';
    const a = parseNetDev(text);
    expect(a).toEqual({ eth1: { rx: 1000, tx: 500 }, 'br-lan': { rx: 2000, tx: 300 } });
    const b = { eth1: { rx: 3000, tx: 1500 }, 'br-lan': { rx: 2000, tx: 300 } };
    expect(netDevRates(a, b, 2)).toEqual({ eth1: { rx: 1000, tx: 500 }, 'br-lan': { rx: 0, tx: 0 } });
    expect(netDevRates({ eth1: { rx: 5000, tx: 0 } }, { eth1: { rx: 10, tx: 0 } }, 1)).toEqual({ eth1: { rx: 0, tx: 0 } });
  });

  it('parses dhcp.leases and arp', () => {
    expect(parseLeases('1798384950 1E:9A:E7:F2:37:A1 192.168.1.22 OnePlus-Ace-2-Pro 01:1e:9a:e7:f2:37:a1\n1800 00:11:22:33:44:55 192.168.1.9 * *\n')).toEqual([
      { expiry: 1798384950, mac: '1e:9a:e7:f2:37:a1', ip: '192.168.1.22', host: 'OnePlus-Ace-2-Pro', clientId: '01:1e:9a:e7:f2:37:a1' },
      { expiry: 1800, mac: '00:11:22:33:44:55', ip: '192.168.1.9', host: null, clientId: null },
    ]);
    expect(parseArp('IP address       HW type     Flags       HW address            Mask     Device\n192.168.1.112    0x1         0x0         00:00:00:00:00:00     *        br-lan\n192.168.1.165    0x1         0x2         00:0c:29:1a:2a:3c     *        br-lan\n')).toEqual([
      { ip: '192.168.1.112', mac: null, device: 'br-lan', online: false },
      { ip: '192.168.1.165', mac: '00:0c:29:1a:2a:3c', device: 'br-lan', online: true },
    ]);
  });

  it('parses load, realtime samples and service list', () => {
    expect(parseLoad([3776, 21824, 14560])).toEqual({ m1: 0.06, m5: 0.33, m15: 0.22 });
    expect(parseLoad('x')).toBeNull();
    expect(lastRealtimeSample({ result: [[1, 137, 137, 7], [2, 154, 146, 10]] })).toEqual([154, 146, 10]);
    expect(lastRealtimeSample({ result: [] })).toBeNull();
    expect(parseServiceList({ openclash: { instances: { openclash: { running: true, pid: 7192 } } } }, 'openclash')).toEqual({ running: true, pid: 7192 });
    expect(parseServiceList({ openclash: { instances: {} } }, 'openclash')).toEqual({ running: false, pid: null });
    expect(parseServiceList({}, 'openclash')).toEqual({ running: false, pid: null });
  });
});
