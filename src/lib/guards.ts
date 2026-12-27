// 松散 JSON（ubus / REST / 配置文件）的运行时收窄辅助：只做最小检查，读到的字段带类型。
export function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function asArray(v: unknown): unknown[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

/** uci 列表选项可能是字符串（单值）或数组；统一成 string[]。 */
export function asStringList(v: unknown): string[] {
  const arr = asArray(v);
  if (arr) return arr.filter((s): s is string => typeof s === 'string');
  const s = asString(v);
  return s === undefined ? [] : [s];
}
