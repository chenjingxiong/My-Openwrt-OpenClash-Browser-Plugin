// 规则管理的两条落地路径（对应需求第 5 条）：
//   模式一（本地）：写路由器 /etc/openclash/custom/openclash_custom_rules.list → /etc/init.d/openclash restart
//   模式二（订阅）：改 miaomiaowuX 托管覆写 → OpenClash 更新订阅 openclash.sh <配置文件>
import { addRule, ensureHeader, isValidRule, newRulesFile, parseRulesFile, removeRuleAt, serializeRulesFile } from './openclash/customRules';
import { OpenClashJobs, type JobProgress } from './openclash/jobs';
import { ClashClient } from './clash/client';
import { MiaoClient, type MiaoCustomRule, createCustomRule, deleteCustomRule, listCustomRules, updateCustomRule } from './miao/client';
import { formatManagedLines, parseManagedLines } from './miao/managedRule';
import { CUSTOM_RULES_FILE } from './openwrt/api';
import type { RouterContext } from './router';
import { miaoToken, type Settings } from './settings';

export type Progress = (label: string, job?: JobProgress) => void;

type LocalCapable = RouterContext & { clash: ClashClient };

export const miaoClient = async (s: Settings): Promise<MiaoClient> => {
  const token = await miaoToken(s);
  if (!s.miao.baseUrl || !token) throw new Error('未配置 miaomiaowuX 服务器地址或 API 令牌（设置 → miaomiaowuX）');
  return new MiaoClient(s.miao.baseUrl, token);
};

/** 本地规则模式的前置条件：可写文件 + 可执行重启 + Clash API 可用于确认启动完成。 */
function requireLocalRuleCaps(ctx: RouterContext): LocalCapable {
  if (!ctx.caps.file || !ctx.caps.exec) throw new Error('此路由器权限不足：需要 root 完整 ubus 权限才能写入自定义规则并重启 OpenClash');
  const clash = ctx.clash;
  if (!clash) throw new Error('Clash API 不可用，无法确认 OpenClash 重启完成');
  return { ...ctx, clash };
}

/** 读取路由器当前自定义规则行；文件不存在时按官方模板新建。 */
export async function readLocalRules(ctx: RouterContext): Promise<string[]> {
  const stat = await ctx.api.statFile(CUSTOM_RULES_FILE);
  const raw = stat ? await ctx.api.readFile(CUSTOM_RULES_FILE) : serializeRulesFile(newRulesFile());
  return ensureHeader(parseRulesFile(raw));
}

/** 写回规则文件并重启 OpenClash 使其生效。 */
export async function writeLocalRules(ctx: RouterContext, lines: string[], onProgress?: Progress): Promise<JobProgress & { elapsedMs: number }> {
  const capable = requireLocalRuleCaps(ctx);
  onProgress?.('写入自定义规则文件…');
  await capable.api.writeFile(CUSTOM_RULES_FILE, serializeRulesFile(lines));
  return restartOpenClash(capable, onProgress);
}

export async function restartOpenClash(ctx: RouterContext, onProgress?: Progress): Promise<JobProgress & { elapsedMs: number }> {
  const capable = requireLocalRuleCaps(ctx);
  onProgress?.('重启 OpenClash…');
  const result = await new OpenClashJobs(capable.api, capable.clash).restart((p) => onProgress?.('等待 OpenClash 启动…', p));
  return { ...result, running: true };
}

/** 模式一：追加一条规则。规则已存在时不写文件、不重启。 */
export async function addLocalRule(ctx: RouterContext, rule: string, onProgress?: Progress): Promise<{ added: boolean; elapsedMs: number }> {
  if (!isValidRule(rule)) throw new Error(`规则格式无效: ${rule}`);
  onProgress?.('读取自定义规则文件…');
  const lines = await readLocalRules(ctx);
  const next = addRule(lines, rule);
  if (next === lines) return { added: false, elapsedMs: 0 };
  const r = await writeLocalRules(ctx, next, onProgress);
  return { added: true, elapsedMs: r.elapsedMs };
}

export async function removeLocalRule(ctx: RouterContext, index: number, onProgress?: Progress): Promise<JobProgress & { elapsedMs: number }> {
  onProgress?.('读取自定义规则文件…');
  const lines = await readLocalRules(ctx);
  return writeLocalRules(ctx, removeRuleAt(lines, index), onProgress);
}

export interface ManagedRuleResult {
  rule: MiaoCustomRule;
  changed: boolean;
  /** 托管覆写被删掉（最后一条规则移除后 miaomiaowuX 不允许空内容） */
  deleted: boolean;
}

/**
 * 模式二：修改 miaomiaowuX 托管覆写。mutate 返回 null 表示无需改动。
 * 托管覆写不存在且 mutate 给出内容时自动创建（rules / prepend，插在模板规则之前）；
 * 改动后为空时删除托管覆写（主控要求 content 非空）。
 */
export async function updateManagedRule(client: MiaoClient, managedName: string, mutate: (lines: string[]) => string[] | null): Promise<ManagedRuleResult> {
  const all = await listCustomRules(client);
  const managed = all.find((r) => r.type === 'rules' && r.name === managedName);
  const current = managed ? parseManagedLines(managed.content) : [];
  const next = mutate(current);
  if (!next || next.join('\n') === current.join('\n')) {
    if (managed) return { rule: managed, changed: false, deleted: false };
    throw new Error(`miaomiaowuX 中没有名为「${managedName}」的覆写`);
  }
  if (next.length === 0) {
    if (!managed) return { rule: { id: 0, name: managedName, type: 'rules', mode: 'prepend', content: '', enabled: true }, changed: false, deleted: false };
    await deleteCustomRule(client, managed.id);
    return { rule: { ...managed, content: '' }, changed: true, deleted: true };
  }
  const content = formatManagedLines(next);
  if (!managed) {
    return { rule: await createCustomRule(client, { name: managedName, type: 'rules', mode: 'prepend', content, enabled: true }), changed: true, deleted: false };
  }
  await updateCustomRule(client, managed.id, { content });
  return { rule: { ...managed, content }, changed: true, deleted: false };
}

/** 模式二：覆写改动后让 OpenClash 拉取最新订阅。 */
export async function syncSubscription(ctx: RouterContext, onProgress?: Progress): Promise<JobProgress & { elapsedMs: number }> {
  const capable = requireLocalRuleCaps(ctx);
  const file = capable.ocUci?.configPath.split('/').pop() ?? 'config.yaml';
  onProgress?.(`更新订阅 ${file}…`);
  const result = await new OpenClashJobs(capable.api, capable.clash).updateSubscription(file, (p) => onProgress?.('下载订阅并重启 OpenClash…', p));
  return { ...result, running: true };
}

export { listCustomRules };
