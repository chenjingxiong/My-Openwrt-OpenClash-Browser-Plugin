// OpenClash 自定义规则文件（/etc/openclash/custom/openclash_custom_rules.list）的行级模型。
//
// 文件是 YAML：`rules:` 键下每行一条 `- TYPE,PAYLOAD,TARGET`，`#` 开头为注释（官方模板用 `##- ` 给出示例）。
// 插件按行管理：增删改只动规则行，注释与其它键原样保留。
const RULE_LINE = /^-\s+(.+?)\s*$/;
const TRAILING_COMMENT = /\s+#.*$/;
const RULE_TYPE = /^[A-Z][A-Z0-9-]*$/;

export interface RuleEntry {
  /** 在 lines 中的下标 */
  index: number;
  /** 规则文本，不含 `- ` 前缀与行尾注释 */
  rule: string;
}

export const RULE_TYPES = [
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'IP-CIDR',
  'IP-CIDR6',
  'SRC-IP-CIDR',
  'SRC-IP-CIDR6',
  'GEOIP',
  'GEOSITE',
  'IP-ASN',
  'SRC-IP-ASN',
  'DST-PORT',
  'SRC-PORT',
  'IN-PORT',
  'NETWORK',
  'PROCESS-NAME',
  'RULE-SET',
  'MATCH',
] as const;

/** 校验规则文本：`TYPE,PAYLOAD,TARGET[,no-resolve]`；MATCH 只需 `MATCH,TARGET`。 */
export function isValidRule(rule: string): boolean {
  const fields = rule.split(',').map((s) => s.trim());
  const [type, payload, target] = fields;
  if (!type || !RULE_TYPE.test(type)) return false;
  if (type === 'MATCH') return fields.length === 2 && !!payload;
  if (fields.length < 3) return false;
  // 逻辑规则（AND/OR/NOT）的 payload 含括号与逗号，不逐段校验
  if (type === 'AND' || type === 'OR' || type === 'NOT') return rule.trim().length > 0;
  return !!payload && !!target && !fields.slice(1).some((s) => s.length === 0);
}

/** 从 `- TYPE,PAYLOAD,TARGET # 注释` 行提取规则文本；非规则行返回 null。 */
export function parseRuleLine(line: string): string | null {
  const m = RULE_LINE.exec(line);
  if (!m?.[1]) return null;
  const rule = m[1].replace(TRAILING_COMMENT, '').trim();
  return isValidRule(rule) ? rule : null;
}

export function parseRulesFile(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  // 去掉末尾空行（序列化时统一补一个换行）
  while (lines.length > 0 && lines.at(-1)?.trim() === '') lines.pop();
  return lines;
}

export function serializeRulesFile(lines: string[]): string {
  return lines.length === 0 ? '' : lines.join('\n') + '\n';
}

export function listRules(lines: string[]): RuleEntry[] {
  const out: RuleEntry[] = [];
  lines.forEach((line, index) => {
    const rule = parseRuleLine(line);
    if (rule !== null) out.push({ index, rule });
  });
  return out;
}

/** 新建文件时的最小模板：保留官方提示，后续规则追加在末尾。 */
export function newRulesFile(): string[] {
  return ['rules:', '##- DOMAIN-SUFFIX,example.com,PROXY #匹配域名后缀(交由PROXY代理服务器组)', '##排序在上的规则优先生效,如添加（去除规则前的#号）：'];
}

/** 确保文件含 `rules:` 键（OpenClash 以 YAML 读取，缺键则整个文件被忽略）。 */
export function ensureHeader(lines: string[]): string[] {
  if (lines.some((l) => /^rules:\s*$/.test(l))) return lines;
  return ['rules:', ...lines];
}

/** 追加规则到文件末尾；重复（完全相同）规则返回原数组。 */
export function addRule(lines: string[], rule: string): string[] {
  if (listRules(lines).some((r) => r.rule === rule)) return lines;
  return [...lines, `- ${rule}`];
}

export function removeRuleAt(lines: string[], index: number): string[] {
  return lines.filter((_, i) => i !== index);
}

export function replaceRuleAt(lines: string[], index: number, rule: string): string[] {
  return lines.map((l, i) => (i === index ? `- ${rule}` : l));
}
