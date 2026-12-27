// 规则匹配与规则构造（纯函数）。
import type { ClashProxy, ClashRule } from './client';
import { isIpLiteral, isIPv4 } from '../util';

export const BUILTIN_TARGETS = ['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL', 'COMPATIBLE'];

export interface RuleMatch {
  rule: ClashRule;
  /** 从规则目标（策略组）沿 `now` 解析到的最终节点链，如 [🚀 节点选择, 新加坡 01] */
  chain: string[];
  final: string;
  /** 命中之前无法离线求值而被跳过的规则数（RULE-SET / GEOIP / 进程 / 端口等） */
  skipped: number;
}

export function resolveChain(proxies: Record<string, ClashProxy>, target: string, depth = 0): string[] {
  const p = proxies[target];
  if (!p || !p.now || depth > 8) return [target];
  return [target, ...resolveChain(proxies, p.now, depth + 1)];
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

function ipv6ToBigInt(ip: string): bigint {
  const [head, tail] = ip.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const groups = [...headParts, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...tailParts];
  let v = 0n;
  for (const g of groups) v = (v << 16n) + BigInt(parseInt(g || '0', 16));
  return v;
}

export function ipToBigInt(ip: string): bigint | null {
  if (isIPv4(ip)) return BigInt(ipv4ToInt(ip));
  if (isIpLiteral(ip)) return ipv6ToBigInt(ip.toLowerCase().split('%')[0] ?? '');
  return null;
}

const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** IPv4/IPv6 CIDR 匹配；IPv4 映射的 IPv6 地址按 IPv4 处理。 */
export function cidrMatch(ip: string, cidr: string): boolean {
  const [range, bitsRaw] = cidr.split('/');
  const bits = Number(bitsRaw);
  if (!range || !Number.isInteger(bits) || bits < 0) return false;
  const mapped = v4Mapped.exec(ip);
  const normIp = mapped?.[1] ? mapped[1] : ip;
  const normRange = (() => {
    const m = v4Mapped.exec(range);
    return m?.[1] ? m[1] : range;
  })();
  if (isIPv4(normIp) !== isIPv4(normRange)) return false;
  const a = ipToBigInt(normIp);
  const b = ipToBigInt(normRange);
  if (a === null || b === null) return false;
  const width = isIPv4(normIp) ? 32 : 128;
  if (bits > width) return false;
  const shift = BigInt(width - bits);
  return a >> shift === b >> shift;
}

/**
 * 按域名（或 IP）推算命中的第一条规则。无法离线求值的类型（GEOIP/GEOSITE/RULE-SET/端口/进程等）跳过，
 * 跳过数量记入 skipped：真实命中可能落在这些规则上，调用方应据此提示。
 */
export function matchRules(rules: ClashRule[], proxies: Record<string, ClashProxy>, host: string, dstPort?: number): RuleMatch | null {
  const h = host.toLowerCase();
  const isIp = isIpLiteral(h);
  let skipped = 0;
  for (const rule of rules) {
    const payload = rule.payload;
    const p = payload.toLowerCase();
    let hit = false;
    switch (rule.type) {
      case 'Domain':
        hit = h === p;
        break;
      case 'DomainSuffix':
        hit = h === p || h.endsWith('.' + p);
        break;
      case 'DomainKeyword':
        hit = h.includes(p);
        break;
      case 'DomainRegex':
        try {
          hit = new RegExp(payload, 'i').test(h);
        } catch {
          hit = false;
        }
        break;
      case 'IPCIDR':
      case 'IPCIDR6':
      case 'IPSuffix':
        hit = isIp && cidrMatch(h, payload);
        break;
      case 'DstPort':
        hit = dstPort !== undefined && (payload.includes('-') ? (() => {
          const [a, b] = payload.split('-').map(Number);
          return a !== undefined && b !== undefined && dstPort >= a && dstPort <= b;
        })() : Number(payload) === dstPort);
        break;
      case 'Match':
        hit = true;
        break;
      default:
        hit = false;
    }
    if (!hit) {
      if (rule.type !== 'Match') skipped++;
      continue;
    }
    const chain = resolveChain(proxies, rule.proxy);
    return { rule, chain, final: chain.at(-1) ?? rule.proxy, skipped };
  }
  return null;
}

export type SuggestType = 'DOMAIN-SUFFIX' | 'DOMAIN' | 'DOMAIN-KEYWORD' | 'IP-CIDR' | 'IP-CIDR6';

/** 根据当前站点主机名给出默认规则类型与 payload 候选。 */
export function suggestRule(host: string): { type: SuggestType; payload: string; candidates: string[] } {
  if (isIpLiteral(host)) {
    return { type: isIPv4(host) ? 'IP-CIDR' : 'IP-CIDR6', payload: isIPv4(host) ? `${host}/32` : `${host}/128`, candidates: [] };
  }
  const parts = host.split('.');
  const candidates = parts.map((_, i) => parts.slice(i).join('.'));
  return { type: 'DOMAIN-SUFFIX', payload: host, candidates };
}

export const buildRule = (type: string, payload: string, target: string) => `${type},${payload},${target}`;

/** 可作为规则目标的名称：内置策略 + 全部节点与策略组。 */
export function validTargets(proxies: Record<string, ClashProxy>): Set<string> {
  return new Set([...BUILTIN_TARGETS, ...Object.keys(proxies)]);
}
