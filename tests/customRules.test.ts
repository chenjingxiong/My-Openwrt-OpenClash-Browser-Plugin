import { describe, expect, it } from 'vitest';
import { addRule, ensureHeader, isValidRule, listRules, newRulesFile, parseRuleLine, parseRulesFile, removeRuleAt, replaceRuleAt, serializeRulesFile } from '../src/lib/openclash/customRules';

const REAL_FILE = `rules:
##- PROCESS-NAME,curl,DIRECT #匹配路由自身进程(curl直连)
##- DOMAIN-SUFFIX,google.com,Proxy #匹配域名后缀(交由Proxy代理服务器组)
##- IP-CIDR,127.0.0.0/8,DIRECT #匹配数据目标IP(直连)

##- AND,((DOMAIN,baidu.com),(NETWORK,UDP)),DIRECT
##排序在上的规则优先生效,如添加（去除规则前的#号）：
- DOMAIN-SUFFIX,uecast.cn,DIRECT
- DOMAIN-SUFFIX,example.com,🚀 节点选择 # 工作
- MATCH,🐟 漏网之鱼
`;

describe('isValidRule', () => {
  it('accepts standard rules and logical rules', () => {
    expect(isValidRule('DOMAIN-SUFFIX,example.com,Proxy')).toBe(true);
    expect(isValidRule('IP-CIDR,1.2.3.0/24,DIRECT,no-resolve')).toBe(true);
    expect(isValidRule('MATCH,Proxy')).toBe(true);
    expect(isValidRule('AND,((DOMAIN,baidu.com),(NETWORK,UDP)),DIRECT')).toBe(true);
    expect(isValidRule('DOMAIN-REGEX,^abc.*com,PROXY')).toBe(true);
  });
  it('rejects malformed rules', () => {
    expect(isValidRule('DOMAIN-SUFFIX,example.com')).toBe(false);
    expect(isValidRule('MATCH,Proxy,extra')).toBe(false);
    expect(isValidRule('domain-suffix,a.com,X')).toBe(false);
    expect(isValidRule('')).toBe(false);
  });
});

describe('parseRuleLine', () => {
  it('extracts rule text and drops trailing comments', () => {
    expect(parseRuleLine('- DOMAIN-SUFFIX,a.com,GROUP # note')).toBe('DOMAIN-SUFFIX,a.com,GROUP');
    expect(parseRuleLine('##- DOMAIN-SUFFIX,a.com,GROUP')).toBeNull();
    expect(parseRuleLine('rules:')).toBeNull();
    expect(parseRuleLine('- not a rule')).toBeNull();
  });
});

describe('rules file round trip', () => {
  it('lists only active rule lines with their positions', () => {
    const lines = parseRulesFile(REAL_FILE);
    const rules = listRules(lines);
    expect(rules.map((r) => r.rule)).toEqual(['DOMAIN-SUFFIX,uecast.cn,DIRECT', 'DOMAIN-SUFFIX,example.com,🚀 节点选择', 'MATCH,🐟 漏网之鱼']);
    expect(rules.map((r) => r.index)).toEqual([7, 8, 9]);
  });

  it('addRule appends after the hint comment and keeps comments', () => {
    const lines = parseRulesFile(REAL_FILE);
    const next = addRule(lines, 'DOMAIN,api.openai.com,AI 服务');
    expect(next.at(-1)).toBe('- DOMAIN,api.openai.com,AI 服务');
    expect(next.slice(0, lines.length)).toEqual(lines);
    expect(listRules(next)).toHaveLength(4);
    // 重复规则不追加
    expect(addRule(next, 'DOMAIN,api.openai.com,AI 服务')).toBe(next);
    // 再次解析保持一致
    expect(parseRulesFile(serializeRulesFile(next))).toEqual(next);
  });

  it('removeRuleAt / replaceRuleAt touch only the targeted line', () => {
    const lines = parseRulesFile(REAL_FILE);
    const removed = removeRuleAt(lines, 8);
    expect(removed).toHaveLength(lines.length - 1);
    expect(removed[8]).toBe('- MATCH,🐟 漏网之鱼');
    const replaced = replaceRuleAt(lines, 8, 'DOMAIN-SUFFIX,example.com,DIRECT');
    expect(replaced[8]).toBe('- DOMAIN-SUFFIX,example.com,DIRECT');
    expect(replaced.filter((_, i) => i !== 8)).toEqual(lines.filter((_, i) => i !== 8));
  });

  it('ensureHeader adds rules: key when missing; newRulesFile has it', () => {
    expect(ensureHeader(['##- x', '- MATCH,DIRECT'])).toEqual(['rules:', '##- x', '- MATCH,DIRECT']);
    const fresh = newRulesFile();
    expect(ensureHeader(fresh)).toBe(fresh);
    expect(listRules(ensureHeader(parseRulesFile(serializeRulesFile(newRulesFile()))))).toEqual([]);
  });

  it('handles CRLF and trailing blank lines', () => {
    const lines = parseRulesFile('rules:\r\n- MATCH,DIRECT\r\n\r\n');
    expect(lines).toEqual(['rules:', '- MATCH,DIRECT']);
    expect(serializeRulesFile(lines)).toBe('rules:\n- MATCH,DIRECT\n');
    expect(serializeRulesFile([])).toBe('');
  });
});
