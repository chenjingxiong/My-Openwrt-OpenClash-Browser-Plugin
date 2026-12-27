// 将当前网页访问的所有域名 / IP 与默认路由器的 Clash 运行时连接（实时 + 近期已捕获）关联，
// 供网页右上角路由路径浮窗展示。优先使用真实执行过的节点，不使用 misleading 的 MATCH 推算。
import type { ClashConnection, ClashProxy, ClashRule } from './client';
import { matchRules } from './rules';

export type RouteKind = 'direct' | 'proxy' | 'reject' | 'unknown';
/** live = 当前活动连接；recent = 近期运行时捕获到的实际连接；rule = 显式规则匹配；unknown = 未经过路由器或未捕获 */
export type RouteSource = 'live' | 'recent' | 'rule' | 'unknown';

export interface RuntimeConnectionRecord {
  host: string;
  ip?: string;
  /** mihomo chains 原始顺序：[出口节点, ..., 规则组] */
  chains: string[];
  rule: string;
  rulePayload: string;
  lastSeenAt: number;
  active: boolean;
  activeCount: number;
}

export interface PageRouteEntry {
  host: string;
  isMain: boolean;
  /** 实际出口节点名（如 DIRECT / REJECT / 🇸🇬 新加坡 01） */
  exitNode: string;
  /** 完整路径（规则组 › ... › 出口节点） */
  chain: string[];
  kind: RouteKind;
  source: RouteSource;
  /** 命中的规则描述 */
  rule: string;
  /** 来自活动连接时的目标 IP（如有且非 fake-ip） */
  ip?: string;
  /** 匹配的实时活动连接数量 */
  activeCount: number;
}

export interface PageRouteSummary {
  total: number;
  direct: number;
  proxy: number;
  reject: number;
  unknown: number;
}

export interface PageRouteSnapshot {
  mainHost: string;
  entries: PageRouteEntry[];
  summary: PageRouteSummary;
  capturedAt: number;
}

export interface ResolvePageRoutesInput {
  mainHost: string;
  hosts: string[];
  connections: ClashConnection[];
  /** 由后台 WebSocket / 轮询记录的运行时历史连接（key 为 normalized host 或 IP） */
  recentConnections?: Map<string, RuntimeConnectionRecord>;
  rules: ClashRule[];
  proxies: Record<string, ClashProxy>;
  now?: number;
}

export function normalizeHostKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function classifyNode(exitNode: string): RouteKind {
  const upper = exitNode.toUpperCase();
  if (!upper || upper === 'UNKNOWN') return 'unknown';
  if (upper === 'DIRECT') return 'direct';
  if (upper.startsWith('REJECT')) return 'reject';
  return 'proxy';
}

export function isFakeIp(ip: string): boolean {
  return ip.startsWith('198.18.') || ip.startsWith('198.19.');
}

function connStartMs(c: ClashConnection): number {
  const t = Date.parse(c.start);
  return Number.isFinite(t) ? t : 0;
}

function indexConnections(connections: ClashConnection[]): Map<string, { latest: ClashConnection; count: number }> {
  const map = new Map<string, { latest: ClashConnection; count: number }>();
  const add = (keyRaw: string | undefined, c: ClashConnection) => {
    if (!keyRaw) return;
    const k = normalizeHostKey(keyRaw);
    if (!k) return;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, { latest: c, count: 1 });
    } else {
      prev.count += 1;
      if (connStartMs(c) >= connStartMs(prev.latest)) prev.latest = c;
    }
  };
  for (const c of connections) {
    add(c.metadata.host, c);
    add(c.metadata.destinationIP, c);
  }
  return map;
}

const KIND_ORDER: Record<RouteKind, number> = {
  proxy: 0,
  reject: 1,
  direct: 2,
  unknown: 3,
};

function entryFromChains(host: string, isMain: boolean, chains: string[], rule: string, rulePayload: string, ipRaw: string | undefined, source: 'live' | 'recent', activeCount: number): PageRouteEntry {
  const exitNode = chains[0] ?? 'DIRECT';
  const chain = chains.length > 0 ? [...chains].reverse() : [exitNode];
  const ip = ipRaw && !isFakeIp(ipRaw) ? ipRaw : undefined;
  return {
    host,
    isMain,
    exitNode,
    chain,
    kind: classifyNode(exitNode),
    source,
    rule: rulePayload ? `${rule}: ${rulePayload}` : rule,
    ip,
    activeCount,
  };
}

export function resolvePageRoutes(input: ResolvePageRoutesInput): PageRouteSnapshot {
  const main = normalizeHostKey(input.mainHost);
  const seen = new Set<string>();
  const orderedHosts: string[] = [];
  if (main) {
    seen.add(main);
    orderedHosts.push(main);
  }
  for (const raw of input.hosts) {
    const h = normalizeHostKey(raw);
    if (!h || seen.has(h)) continue;
    seen.add(h);
    orderedHosts.push(h);
  }

  const connIndex = indexConnections(input.connections);
  const entries: PageRouteEntry[] = [];

  for (const host of orderedHosts) {
    const isMain = host === main;
    // 1. 优先取当前正在活动的 Clash 实时连接
    const live = connIndex.get(host);
    if (live) {
      const c = live.latest;
      entries.push(entryFromChains(host, isMain, c.chains, c.rule, c.rulePayload, c.metadata.destinationIP, 'live', live.count));
      continue;
    }

    // 2. 其次取后台持续捕获到的运行时历史连接（短连接刚关闭仍保留真实执行节点）
    const recent = input.recentConnections?.get(host);
    if (recent && recent.chains.length > 0) {
      entries.push(entryFromChains(host, isMain, recent.chains, recent.rule, recent.rulePayload, recent.ip, recent.active ? 'live' : 'recent', recent.active ? recent.activeCount : 0));
      continue;
    }

    // 3. 仅当规则能显式命中（非兜底 MATCH）时展示规则结果；避免把未知流量误报为「推算」
    const m = input.rules.length > 0 ? matchRules(input.rules, input.proxies, host) : null;
    if (m && m.rule.type !== 'Match') {
      const exitNode = m.final;
      entries.push({
        host,
        isMain,
        exitNode,
        chain: m.chain,
        kind: classifyNode(exitNode),
        source: 'rule',
        rule: m.rule.payload ? `${m.rule.type}: ${m.rule.payload}` : m.rule.type,
        activeCount: 0,
      });
      continue;
    }

    entries.push({
      host,
      isMain,
      exitNode: '未捕获',
      chain: [],
      kind: 'unknown',
      source: 'unknown',
      rule: '',
      activeCount: 0,
    });
  }

  entries.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    if (KIND_ORDER[a.kind] !== KIND_ORDER[b.kind]) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (a.activeCount !== b.activeCount) return b.activeCount - a.activeCount;
    return a.host.localeCompare(b.host);
  });

  const summary: PageRouteSummary = { total: entries.length, direct: 0, proxy: 0, reject: 0, unknown: 0 };
  for (const e of entries) summary[e.kind] += 1;

  return {
    mainHost: main,
    entries,
    summary,
    capturedAt: input.now ?? Date.now(),
  };
}
