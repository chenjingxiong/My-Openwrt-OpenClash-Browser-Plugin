// 基于 UbusClient 的 OpenWrt 高层操作：系统信息、网络、DHCP/DNS（uci dhcp）、文件与进程执行。
import { asNumber, asString, isRecord } from '../guards';
import { sleep } from '../util';
import {
  type ArpEntry,
  type DhcpHost,
  type DhcpUci,
  type Lease,
  type NetDevCounters,
  type OpenClashUci,
  type ServiceStatus,
  lastRealtimeSample,
  parseArp,
  parseDhcpUci,
  parseLeases,
  parseLoad,
  parseNetDev,
  parseOpenClashUci,
  parseServiceList,
  netDevRates,
  tailLog,
} from './parsers';
import { UbusClient, UbusError } from './ubus';

export type { ArpEntry, DhcpHost, DhcpUci, DnsDomain, Lease, NetDevCounters, OpenClashUci, ServiceStatus, UciSection, WildcardEntry } from './parsers';

export interface BoardInfo {
  kernel: string;
  hostname: string;
  model: string;
  system: string;
  distribution: string;
  version: string;
  revision: string;
  description: string;
}

export interface SystemInfo {
  uptime: number;
  load: { m1: number; m5: number; m15: number } | null;
  memory: { total: number; available: number; free: number; cached: number } | null;
  storage: { total: number; free: number } | null;
  localtime: number;
}

export interface IfaceInfo {
  name: string;
  up: boolean;
  uptime: number;
  proto: string;
  device: string;
  ipv4: string[];
  ipv6: string[];
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface FileStat {
  size: number;
  mtime: number;
}

export const CUSTOM_RULES_FILE = '/etc/openclash/custom/openclash_custom_rules.list';
const DNSMASQ_INIT = '/etc/init.d/dnsmasq';
const ODHCPD_INIT = '/etc/init.d/odhcpd';

export class OpenWrtApi {
  constructor(readonly ubus: UbusClient) {}

  // ---------- 系统 ----------

  async board(): Promise<BoardInfo> {
    const d = await this.ubus.call('system', 'board');
    const r = isRecord(d) ? d : {};
    const rel = isRecord(r.release) ? r.release : {};
    return {
      kernel: asString(r.kernel) ?? '-',
      hostname: asString(r.hostname) ?? '-',
      model: asString(r.model) ?? '-',
      system: asString(r.system) ?? '-',
      distribution: asString(rel.distribution) ?? '-',
      version: asString(rel.version) ?? '',
      revision: asString(rel.revision) ?? '',
      description: asString(rel.description) ?? '',
    };
  }

  async info(): Promise<SystemInfo> {
    const d = await this.ubus.call('system', 'info');
    const mem = isRecord(d.memory) ? d.memory : null;
    const root = isRecord(d.root) ? d.root : null;
    return {
      uptime: asNumber(d.uptime) ?? 0,
      load: parseLoad(d.load),
      memory: mem ? { total: asNumber(mem.total) ?? 0, available: asNumber(mem.available) ?? 0, free: asNumber(mem.free) ?? 0, cached: asNumber(mem.cached) ?? 0 } : null,
      storage: root ? { total: asNumber(root.total) ?? 0, free: asNumber(root.avail) ?? asNumber(root.free) ?? 0 } : null,
      localtime: asNumber(d.localtime) ?? 0,
    };
  }

  async cpuUsage(): Promise<string | null> {
    try {
      const d = await this.ubus.call('luci', 'getCPUUsage');
      return asString(d.cpuusage) ?? null;
    } catch (e) {
      if (!(e instanceof UbusError && (e.kind === 'notfound' || e.kind === 'denied'))) throw e;
    }
    // 无 rpcd-mod-luci 时回退采样 /proc/stat（约 0.5 秒两次采样）
    const sample = async (): Promise<{ idle: number; total: number } | null> => {
      const raw = await this.readFile('/proc/stat').catch(() => '');
      const parts = raw.split('\n')[0]?.trim().split(/\s+/).slice(1).map(Number) ?? [];
      if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
      const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
      const total = parts.reduce((a, b) => a + b, 0);
      return { idle, total };
    };
    const a = await sample();
    if (!a) return null;
    await sleep(400);
    const b = await sample();
    if (!b || b.total <= a.total) return null;
    const pct = Math.max(0, Math.min(100, Math.round((1 - (b.idle - a.idle) / (b.total - a.total)) * 100)));
    return `${pct}%`;
  }

  /** 最近 60 秒 conntrack 连接数（每秒一个样本）。 */
  async conntrackSeries(): Promise<number[]> {
    const d = await this.ubus.call('luci', 'getRealtimeStats', { mode: 'conntrack' });
    const rows = isRecord(d) && Array.isArray(d.result) ? (d.result as unknown[]) : [];
    return rows.map((r) => (Array.isArray(r) ? asNumber(r[1]) ?? 0 : 0));
  }

  async conntrackCount(): Promise<number> {
    try {
      const last = lastRealtimeSample(await this.ubus.call('luci', 'getRealtimeStats', { mode: 'conntrack' }));
      return last?.[0] ?? 0;
    } catch (e) {
      if (!(e instanceof UbusError && (e.kind === 'notfound' || e.kind === 'denied'))) throw e;
    }
    const raw = await this.readFile('/proc/sys/net/netfilter/nf_conntrack_count').catch(() => '');
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : 0;
  }

  // ---------- 网络 ----------

  async ifaces(): Promise<IfaceInfo[]> {
    const d = await this.ubus.call('network.interface', 'dump');
    const list = isRecord(d) && Array.isArray(d.interface) ? (d.interface as unknown[]) : [];
    const ips = (v: unknown) => (Array.isArray(v) ? v.flatMap((e) => (isRecord(e) && typeof e.address === 'string' ? [e.address] : [])) : []);
    return list.flatMap((i) => {
      if (!isRecord(i) || typeof i.interface !== 'string') return [];
      return [
        {
          name: i.interface,
          up: i.up === true,
          uptime: asNumber(i.uptime) ?? 0,
          proto: asString(i.proto) ?? '',
          device: asString(i.l3_device) ?? asString(i.device) ?? '',
          ipv4: ips(i['ipv4-address']),
          ipv6: ips(i['ipv6-address']),
        },
      ];
    });
  }

  async netDev(): Promise<Record<string, NetDevCounters>> {
    return parseNetDev(await this.readFile('/proc/net/dev'));
  }

  async arp(): Promise<ArpEntry[]> {
    return parseArp(await this.readFile('/proc/net/arp'));
  }

  async leases(): Promise<Lease[]> {
    try {
      return parseLeases(await this.readFile('/tmp/dhcp.leases'));
    } catch (e) {
      if (e instanceof UbusError && e.kind === 'notfound') return [];
      throw e;
    }
  }

  /** 两次采样计算网卡速率；seconds 为采样间隔。 */
  async netDevRates(seconds = 1): Promise<Record<string, NetDevCounters>> {
    const a = await this.netDev();
    await sleep(seconds * 1000);
    return netDevRates(a, await this.netDev(), seconds);
  }

  // ---------- OpenClash 状态 ----------

  async openClashService(): Promise<ServiceStatus> {
    return parseServiceList(await this.ubus.call('service', 'list', { name: 'openclash' }), 'openclash');
  }

  async openClashUci(): Promise<OpenClashUci | null> {
    const d = await this.ubus.call('uci', 'get', { config: 'openclash' });
    return parseOpenClashUci(isRecord(d) ? d.values : null);
  }

  async openClashLog(lines = 30): Promise<string[]> {
    try {
      return tailLog(await this.readFile('/tmp/openclash.log'), lines);
    } catch (e) {
      if (e instanceof UbusError && (e.kind === 'notfound' || e.kind === 'denied')) return [];
      throw e;
    }
  }

  // ---------- 文件 / 执行 ----------

  async readFile(path: string): Promise<string> {
    const d = await this.ubus.call('file', 'read', { path });
    return isRecord(d) ? (asString(d.data) ?? '') : '';
  }

  async writeFile(path: string, data: string): Promise<void> {
    await this.ubus.call('file', 'write', { path, data });
  }

  async removeFile(path: string): Promise<void> {
    await this.ubus.call('file', 'remove', { path });
  }

  async statFile(path: string): Promise<FileStat | null> {
    try {
      const d = await this.ubus.call('file', 'stat', { path });
      return isRecord(d) ? { size: asNumber(d.size) ?? 0, mtime: asNumber(d.mtime) ?? 0 } : null;
    } catch (e) {
      if (e instanceof UbusError && e.kind === 'notfound') return null;
      throw e;
    }
  }

  async exec(command: string, params: string[] = []): Promise<ExecResult> {
    const d = await this.ubus.call('file', 'exec', { command, params });
    return isRecord(d) ? { code: asNumber(d.code) ?? -1, stdout: asString(d.stdout) ?? '', stderr: asString(d.stderr) ?? '' } : { code: -1, stdout: '', stderr: '' };
  }

  /**
   * 后台执行长任务（OpenClash 重启 / 订阅更新）。rpcd 的 file.exec 会等待子进程关闭 stdio，
   * 直接 `cmd &` 会让 ubus 调用卡满 30 秒；start-stop-daemon -b 会 setsid 并重定向 stdio，立即返回。
   */
  async startDetached(command: string, pidFile: string): Promise<void> {
    const r = await this.exec('/sbin/start-stop-daemon', ['-b', '-S', '-m', '-p', pidFile, '-x', '/bin/sh', '--', '-c', command]);
    if (r.code !== 0) throw new Error(`后台任务启动失败（exit ${r.code}）${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  }

  /** pidFile 对应的后台任务是否仍在运行。 */
  async detachedRunning(pidFile: string): Promise<boolean> {
    const st = await this.statFile(pidFile);
    if (!st) return false;
    const pid = (await this.readFile(pidFile)).trim();
    return /^\d+$/.test(pid) && (await this.statFile(`/proc/${pid}`)) !== null;
  }

  async reloadDnsmasq(): Promise<void> {
    const r = await this.exec(DNSMASQ_INIT, ['reload']);
    if (r.code !== 0) throw new Error(`dnsmasq 重载失败（exit ${r.code}）${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  }

  async reloadOdhcpd(): Promise<void> {
    const r = await this.exec(ODHCPD_INIT, ['reload']);
    if (r.code !== 0) throw new Error(`odhcpd 重载失败（exit ${r.code}）${r.stderr ? `: ${r.stderr.trim()}` : ''}`);
  }

  /** 让路由器上的 dnsmasq 解析域名（busybox nslookup），返回解析到的 IPv4。 */
  async resolveOnRouter(name: string): Promise<string[]> {
    const r = await this.exec('/usr/bin/nslookup', [name, '127.0.0.1']);
    const ips = new Set<string>();
    for (const line of r.stdout.split('\n')) {
      const m = /^Address:\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$/i.exec(line.trim());
      if (m?.[1] && !m[1].startsWith('127.')) ips.add(m[1]);
    }
    return [...ips];
  }

  // ---------- DHCP / DNS（uci dhcp） ----------

  async dhcpUci(): Promise<DhcpUci> {
    const d = await this.ubus.call('uci', 'get', { config: 'dhcp' });
    return parseDhcpUci(isRecord(d) ? d.values : null);
  }

  async commitDhcp(): Promise<void> {
    await this.ubus.call('uci', 'commit', { config: 'dhcp' });
  }

  /** uci.add 返回 `{section: "cfgXXXXX"}`（老版本 rpcd 直接返回字符串）。 */
  private async uciAdd(type: string, values: Record<string, unknown>): Promise<string> {
    const result: unknown = await this.ubus.call('uci', 'add', { config: 'dhcp', type, values });
    const name = isRecord(result) ? asString(result.section) : asString(result);
    if (!name) throw new Error(`uci.add ${type} 未返回段名`);
    return name;
  }

  async addDomain(name: string, ip: string): Promise<string> {
    return this.uciAdd('domain', { name, ip });
  }

  async setDomain(section: string, name: string, ip: string): Promise<void> {
    await this.ubus.call('uci', 'set', { config: 'dhcp', section, values: { name, ip } });
  }

  async deleteDomain(section: string): Promise<void> {
    await this.ubus.call('uci', 'delete', { config: 'dhcp', section });
  }

  async addWildcard(domain: string, ip: string): Promise<void> {
    const uci = await this.dhcpUci();
    if (!uci.dnsmasq) throw new Error('未找到 dnsmasq 配置段');
    await this.ubus.call('uci', 'add_list', { config: 'dhcp', section: uci.dnsmasq.id, option: 'address', value: [`/${domain}/${ip}`] });
  }

  async removeWildcard(domain: string, ip: string): Promise<void> {
    const uci = await this.dhcpUci();
    if (!uci.dnsmasq) throw new Error('未找到 dnsmasq 配置段');
    await this.ubus.call('uci', 'del_list', { config: 'dhcp', section: uci.dnsmasq.id, option: 'address', value: [`/${domain}/${ip}`] });
  }

  async addHost(name: string | null, macs: string[], ip: string): Promise<string> {
    const values: Record<string, unknown> = { mac: macs, ip };
    if (name) values.name = name;
    return this.uciAdd('host', values);
  }

  async setHost(section: string, host: Pick<DhcpHost, 'name' | 'macs' | 'ip'>): Promise<void> {
    const values: Record<string, unknown> = { mac: host.macs, ip: host.ip, name: host.name ?? '' };
    await this.ubus.call('uci', 'set', { config: 'dhcp', section, values });
  }

  async deleteHost(section: string): Promise<void> {
    await this.ubus.call('uci', 'delete', { config: 'dhcp', section });
  }

  /** 提交 DHCP/DNS 变更并重载 dnsmasq（DNS 记录、静态租约均由 dnsmasq 下发）；renewDhcp 时同时重载 odhcpd。 */
  async applyDhcpDns(renewDhcp = false): Promise<void> {
    await this.commitDhcp();
    await this.reloadDnsmasq();
    if (renewDhcp) await this.reloadOdhcpd();
  }

  /** 丢弃未提交的 dhcp 改动（出错回滚用）。 */
  async revertDhcp(): Promise<void> {
    await this.ubus.call('uci', 'revert', { config: 'dhcp' }).catch(() => undefined);
  }
}
