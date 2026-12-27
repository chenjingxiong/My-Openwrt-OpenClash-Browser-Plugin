// 插件在 miaomiaowuX 中托管的一条「覆写」规则：content 为多行 `- TYPE,PAYLOAD,TARGET`。
import { isValidRule, parseRuleLine } from '../openclash/customRules';
import type { MiaoCustomRule } from './client';

export const MANAGED_RULE_NAME_DEFAULT = '浏览器插件分流';

/** 解析覆写 content 中的规则行（忽略注释与非法行）。 */
export function parseManagedLines(content: string): string[] {
  return content
    .split('\n')
    .map(parseRuleLine)
    .filter((r): r is string => r !== null);
}

export const formatManagedLines = (rules: string[]): string => rules.map((r) => `- ${r}`).join('\n');

export function findManaged(rules: MiaoCustomRule[], name: string): MiaoCustomRule | undefined {
  return rules.find((r) => r.type === 'rules' && r.name === name);
}

/** 追加规则行；已存在则返回 null。 */
export function addManagedLine(lines: string[], rule: string): string[] | null {
  if (!isValidRule(rule)) throw new Error(`规则格式无效: ${rule}`);
  return lines.includes(rule) ? null : [...lines, rule];
}

export function removeManagedLine(lines: string[], rule: string): string[] {
  return lines.filter((l) => l !== rule);
}
