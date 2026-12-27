export function fmtBytes(n: number | undefined | null, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return '-';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : digits)} ${units[i]}`;
}

export function fmtRate(bytesPerSec: number | undefined | null): string {
  return bytesPerSec == null ? '-' : `${fmtBytes(bytesPerSec)}/s`;
}

export function fmtUptime(sec: number | undefined | null): string {
  if (sec == null || !Number.isFinite(sec)) return '-';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分 ${s} 秒`;
}

export function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.floor(sec)} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分 ${Math.floor(sec % 60)} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export function fmtTime(ts: number | string | Date): string {
  const d = ts instanceof Date ? ts : new Date(ts);
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function fmtClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

export function fmtDateTime(ts: number): string {
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export function hostFromUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  return u.hostname.replace(/^\[|\]$/g, '') || null;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
export function isIPv4(s: string): boolean {
  const m = IPV4.exec(s);
  return !!m && m.slice(1).every((p) => Number(p) <= 255);
}
export function isIPv6(s: string): boolean {
  return /^[0-9a-fA-F:]+$/.test(s) && s.includes(':');
}
export const isIpLiteral = (s: string) => isIPv4(s) || isIPv6(s);

export function isValidMac(s: string): boolean {
  return /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(s.trim());
}

export function isValidHostname(s: string): boolean {
  const h = s.trim().toLowerCase().replace(/\.$/, '');
  if (h.length === 0 || h.length > 253) return false;
  if (isIpLiteral(h)) return true;
  return h.split('.').every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label));
}

/** 域名及其所有父级后缀（www.a.b.com → [www.a.b.com, a.b.com, b.com, com]），用于 DOMAIN-SUFFIX 候选。 */
export function hostSuffixes(host: string): string[] {
  if (isIpLiteral(host)) return [host];
  const parts = host.toLowerCase().split('.').filter(Boolean);
  return parts.map((_, i) => parts.slice(i).join('.'));
}

export function debounce<T extends (...args: never[]) => void>(fn: T, ms: number): T {
  let t: ReturnType<typeof setTimeout> | undefined;
  return ((...args: Parameters<T>) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  }) as T;
}

export function cls(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** 从错误中提取可展示的原因；网络类错误补充常见成因提示。 */
export function explainError(e: unknown): string {
  const msg = errMsg(e);
  if (/Failed to fetch|NetworkError|load failed|无法连接/i.test(msg)) return `${msg}（路由器不可达、HTTP/HTTPS 协议不匹配，或自签名证书未被信任）`;
  return msg;
}

export function percent(used: number, total: number): number {
  return total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
}
