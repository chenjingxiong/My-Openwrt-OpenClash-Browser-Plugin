// OpenWrt 文本/uci 数据的纯解析函数（无 IO，便于单测）。
import { asArray, asNumber, asString, asStringList, isRecord } from '../guards';

export interface NetDevCounters {
  rx: number;
  tx: number;
}

/** /proc/net/dev → 网卡收发字节计数。 */
export function parseNetDev(text: string): Record<string, NetDevCounters> {
  const out: Record<string, NetDevCounters> = {};
  for (const line of text.split('\n').slice(2)) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const name = line.slice(0, idx).trim();
    const fields = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    const rx = fields[0];
    const tx = fields[8];
    if (name && rx !== undefined && tx !== undefined && Number.isFinite(rx) && Number.isFinite(tx)) out[name] = { rx, tx };
  }
  return out;
}

/** 两次 /proc/net/dev 采样 → 每秒速率（计数器回绕时按 0 处理）。 */
export function netDevRates(a: Record<string, NetDevCounters>, b: Record<string, NetDevCounters>, seconds: number): Record<string, NetDevCounters> {
  const out: Record<string, NetDevCounters> = {};
  if (!(seconds > 0)) return out;
  for (const name of Object.keys(b)) {
    const pa = a[name];
    const pb = b[name];
    if (!pa || !pb) continue;
    out[name] = {
      rx: pb.rx >= pa.rx ? (pb.rx - pa.rx) / seconds : 0,
      tx: pb.tx >= pa.tx ? (pb.tx - pa.tx) / seconds : 0,
    };
  }
  return out;
}

export interface Lease {
  expiry: number;
  mac: string;
  ip: string;
  host: string | null;
  clientId: string | null;
}

/** /tmp/dhcp.leases：`<expiry> <mac> <ip> <hostname|*> <clientid>` */
export function parseLeases(text: string): Lease[] {
  return text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 4 && /^\d+$/.test(f[0] ?? ''))
    .map((f) => ({
      expiry: Number(f[0]),
      mac: f[1]!.toLowerCase(),
      ip: f[2]!,
      host: f[3] && f[3] !== '*' ? f[3] : null,
      clientId: f[4] && f[4] !== '*' ? f.slice(4).join(' ') : null,
    }));
}

export interface ArpEntry {
  ip: string;
  mac: string | null;
  device: string;
  online: boolean;
}

/** /proc/net/arp：Flags 0x2 = ARP 完成（在线）。 */
export function parseArp(text: string): ArpEntry[] {
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length >= 6 && /^\d{1,3}(\.\d{1,3}){3}$/.test(f[0] ?? ''))
    .map((f) => {
      const flags = Number(f[2]);
      const mac = f[3] ?? '';
      const complete = flags === 0x2 && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(mac);
      return { ip: f[0]!, mac: complete ? mac.toLowerCase() : null, device: f[5]!, online: complete };
    });
}

/** system.info 的 load 平均值（1/100 秒为单位，65536 = 1.0）。 */
export function parseLoad(load: unknown): { m1: number; m5: number; m15: number } | null {
  const arr = asArray(load);
  if (!arr) return null;
  const [a, b, c] = arr.map((v) => Math.round(((asNumber(v) ?? 0) / 65536) * 100) / 100);
  return { m1: a ?? 0, m5: b ?? 0, m15: c ?? 0 };
}

// ---------- uci dhcp ----------

export interface UciSection {
  id: string;
  type: string;
  anonymous: boolean;
  index: number;
  options: Record<string, unknown>;
}

export interface DnsDomain {
  section: string;
  name: string;
  ip: string;
}

export interface DhcpHost {
  section: string;
  name: string | null;
  macs: string[];
  ip: string;
}

export interface WildcardEntry {
  domain: string;
  ip: string;
}

export interface DhcpUci {
  sections: UciSection[];
  /** 第一个 dnsmasq 实例段（address 列表所在）。 */
  dnsmasq: UciSection | null;
  domains: DnsDomain[];
  hosts: DhcpHost[];
  wildcards: WildcardEntry[];
}

/** uci.get dhcp 的 values → 结构化 DHCP/DNS 配置。 */
export function parseDhcpUci(values: unknown): DhcpUci {
  const sections: UciSection[] = [];
  if (isRecord(values)) {
    for (const [id, raw] of Object.entries(values)) {
      if (!isRecord(raw)) continue;
      const options: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) if (!k.startsWith('.')) options[k] = v;
      sections.push({
        id,
        type: asString(raw['.type']) ?? '',
        anonymous: raw['.anonymous'] === true,
        index: asNumber(raw['.index']) ?? 0,
        options,
      });
    }
    sections.sort((a, b) => a.index - b.index);
  }
  const dnsmasq = sections.find((s) => s.type === 'dnsmasq') ?? null;
  const domains: DnsDomain[] = [];
  const hosts: DhcpHost[] = [];
  const wildcards: WildcardEntry[] = [];
  for (const s of sections) {
    if (s.type === 'domain') {
      const name = asString(s.options.name)?.toLowerCase();
      const ip = asString(s.options.ip);
      if (name && ip) domains.push({ section: s.id, name, ip });
    } else if (s.type === 'host') {
      const ip = asString(s.options.ip);
      if (ip) hosts.push({ section: s.id, name: asString(s.options.name) ?? null, macs: asStringList(s.options.mac).map((m) => m.toLowerCase()), ip });
    }
  }
  if (dnsmasq) {
    for (const addr of asStringList(dnsmasq.options.address)) {
      const parsed = parseAddressEntry(addr);
      if (parsed) wildcards.push(parsed);
    }
  }
  return { sections, dnsmasq, domains, hosts, wildcards };
}

/** dnsmasq `address=/domain/ip` → {domain, ip}；其它 address 写法（如 =/domain/ 返回空地址）不管理。 */
export function parseAddressEntry(s: string): WildcardEntry | null {
  const m = /^\/([^/]+)\/(.+)$/.exec(s.trim());
  if (!m?.[1] || !m[2]) return null;
  return { domain: m[1].toLowerCase(), ip: m[2] };
}

export const formatAddressEntry = (domain: string, ip: string) => `/${domain.toLowerCase()}/${ip}`;

// ---------- OpenClash uci ----------

export interface OpenClashUci {
  section: string;
  enable: boolean;
  cnPort: number;
  dashboardPassword: string;
  proxyMode: string;
  enMode: string;
  operationMode: string;
  configPath: string;
  enableCustomClashRules: boolean;
  coreVersion: string | null;
  releaseBranch: string | null;
  logLevel: string | null;
  /** 当前使用的订阅（config_path 对应的 config_subscribe 段），若为空则不是订阅配置。 */
  subscription: { name: string; enabled: boolean } | null;
}

/** uci.get openclash 的 values → 插件关心的 OpenClash 选项。 */
export function parseOpenClashUci(values: unknown): OpenClashUci | null {
  if (!isRecord(values)) return null;
  let cfg: UciSection | null = null;
  const subs: { name: string; enabled: boolean; address: string; file: string | null }[] = [];
  for (const [id, raw] of Object.entries(values)) {
    if (!isRecord(raw)) continue;
    const options: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) if (!k.startsWith('.')) options[k] = v;
    const type = asString(raw['.type']);
    if (type === 'openclash') cfg = { id, type, anonymous: false, index: 0, options };
    else if (type === 'config_subscribe') {
      subs.push({
        name: asString(options.name) ?? '',
        enabled: options.enabled === '1' || options.enabled === 1 || options.enabled === true,
        address: asString(options.address) ?? '',
        file: asString(options.file) ?? null,
      });
    }
  }
  if (!cfg) return null;
  const o = cfg.options;
  const configPath = asString(o.config_path) ?? '/etc/openclash/config/config.yaml';
  const file = configPath.split('/').pop() ?? '';
  const sub = subs.find((s) => s.enabled && (s.file === file || file === 'config.yaml' && !s.file)) ?? null;
  return {
    section: cfg.id,
    enable: o.enable === '1' || o.enable === 1 || o.enable === true,
    cnPort: asNumber(o.cn_port) ?? 9090,
    dashboardPassword: asString(o.dashboard_password) ?? '',
    proxyMode: asString(o.proxy_mode) ?? 'rule',
    enMode: asString(o.en_mode) ?? '',
    operationMode: asString(o.operation_mode) ?? 'fake-ip',
    configPath,
    enableCustomClashRules: o.enable_custom_clash_rules === '1' || o.enable_custom_clash_rules === 1 || o.enable_custom_clash_rules === true,
    coreVersion: asString(o.core_version) ?? null,
    releaseBranch: asString(o.release_branch) ?? null,
    logLevel: asString(o.log_level) ?? null,
    subscription: sub ? { name: sub.name || file, enabled: true } : null,
  };
}

export interface ServiceStatus {
  running: boolean;
  pid: number | null;
}

/** service.list {name} → 运行状态（取第一个实例）。 */
export function parseServiceList(data: unknown, name: string): ServiceStatus {
  const service = isRecord(data) && isRecord(data[name]) ? data[name] : null;
  const instances = service && isRecord(service.instances) ? service.instances : null;
  const first = instances ? Object.values(instances).find(isRecord) : null;
  return { running: first?.running === true, pid: asNumber(first?.pid) ?? null };
}

/** luci.getRealtimeStats → 样本数组 [[ts, ...values], ...]；返回最后一条的值（去掉时间戳）。 */
export function lastRealtimeSample(data: unknown): number[] | null {
  const rows = isRecord(data) ? asArray(data.result) : null;
  const last = rows?.at(-1);
  const nums = asArray(last)?.map((v) => asNumber(v)).filter((v): v is number => v !== undefined);
  return nums && nums.length > 1 ? nums.slice(1) : null;
}

/** /tmp/openclash.log 尾部 N 行（去掉超长行）。 */
export function tailLog(text: string, lines = 20): string[] {
  return text
    .trim()
    .split('\n')
    .slice(-lines)
    .map((l) => (l.length > 400 ? l.slice(0, 400) + '…' : l));
}
