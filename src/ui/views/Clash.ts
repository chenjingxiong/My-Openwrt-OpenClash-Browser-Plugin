// OpenClash 页：运行状态、策略组切换与测速、生效规则、本地自定义规则、miaomiaowuX 覆写、日志。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import type { ClashProxy, ClashRule } from '../../lib/clash/client';
import { listRules } from '../../lib/openclash/customRules';
import { miaoClient, readLocalRules, removeLocalRule, restartOpenClash, syncSubscription, updateManagedRule, type Progress } from '../../lib/flows';
import { MiaoClient, type MiaoCustomRule, deleteCustomRule, listCustomRules, updateCustomRule } from '../../lib/miao/client';
import { parseManagedLines, removeManagedLine } from '../../lib/miao/managedRule';
import { CUSTOM_RULES_FILE } from '../../lib/openwrt/api';
import type { RouterContext } from '../../lib/router';
import type { Settings } from '../../lib/settings';
import { errMsg } from '../../lib/util';
import { Badge, Btn, Card, DataTable, Dot, ErrorBox, type Column } from '../components';
import { toast, useAsync } from '../hooks';
import { Chain, delayClass } from './Connections';
import { QuickRule } from './QuickRule';

type Tab = 'groups' | 'rules' | 'local' | 'miao' | 'log';
const TABS: { id: Tab; label: string }[] = [
  { id: 'groups', label: '策略组 / 节点' },
  { id: 'rules', label: '生效规则' },
  { id: 'local', label: '本地自定义规则' },
  { id: 'miao', label: 'miaomiaowuX 覆写' },
  { id: 'log', label: '日志' },
];
const MODE_LABEL: Record<string, string> = { rule: '规则 (rule)', global: '全局 (global)', direct: '直连 (direct)' };
type Clash = NonNullable<RouterContext['clash']>;

interface Busy {
  label: string;
  log?: string[];
}

const BusyView = ({ busy }: { busy: Busy | null }) =>
  busy
    ? html`<div class="progress-lines mt"><div><span class="spinner"></span> ${busy.label}</div>${busy.log?.length ? html`<pre class="log">${busy.log.slice(-4).join('\n')}</pre>` : ''}</div>`
    : null;

export function ClashView({ ctx, error, settings, reloadRouter }: { ctx: RouterContext | null; error: string | null; settings: Settings; reloadRouter: () => void }) {
  const [tab, setTab] = useState<Tab>('groups');
  if (!ctx) return html`<${ErrorBox} error=${error ?? '路由器未连接'} />`;
  const clash = ctx.clashStatus === 'ok' ? ctx.clash : null;
  return html`<div>
    ${ctx.clash && !clash && html`<div class="warn-box">Clash API 不可用（${ctx.clashStatus === 'auth' ? '密钥不正确' : ctx.clashMessage || '无法连接'}）。策略组、连接与规则读取不可用；可在「设置」中为该路由器手动填写 Clash API 端口与密钥。</div>`}
    <${StatusCard} ctx=${ctx} clash=${clash} reloadRouter=${reloadRouter} />
    <div class="tabs">${TABS.map((t) => html`<button key=${t.id} class=${`tab ${tab === t.id ? 'active' : ''}`} onClick=${() => setTab(t.id)}>${t.label}</button>`)}</div>
    ${tab === 'groups' && html`<${Groups} clash=${clash} />`}
    ${tab === 'rules' && html`<${EffectiveRules} clash=${clash} />`}
    ${tab === 'local' && html`<${LocalRules} ctx=${ctx} settings=${settings} />`}
    ${tab === 'miao' && html`<${MiaoRules} ctx=${ctx} settings=${settings} />`}
    ${tab === 'log' && html`<${LogView} ctx=${ctx} />`}
  </div>`;
}

function StatusCard({ ctx, clash, reloadRouter }: { ctx: RouterContext; clash: Clash | null; reloadRouter: () => void }) {
  const q = useAsync(
    async () => {
      const [svc, configs, version] = await Promise.all([
        ctx.caps.service ? ctx.api.openClashService().catch(() => null) : Promise.resolve(null),
        clash ? clash.configs().catch(() => null) : Promise.resolve(null),
        clash ? clash.version().catch(() => null) : Promise.resolve(null),
      ]);
      return { svc, configs, version };
    },
    [ctx, clash],
    { interval: 10 },
  );
  const [busy, setBusy] = useState<Busy | null>(null);
  const oc = ctx.ocUci;
  const d = q.data;
  const job = async (label: string, fn: (p: Progress) => Promise<unknown>) => {
    if (!confirm(`${label}？期间代理连接会短暂中断（通常 20–60 秒）。`)) return;
    const report: Progress = (l, j) => setBusy({ label: l, log: j?.log });
    setBusy({ label: `${label}…` });
    try {
      await fn(report);
      toast('ok', `${label}完成`);
      await q.refresh();
      reloadRouter();
    } catch (e) {
      toast('error', `${label}失败：${errMsg(e)}`);
    } finally {
      setBusy(null);
    }
  };
  const canOperate = ctx.caps.file && ctx.caps.exec && Boolean(clash);
  const mode = d?.configs?.mode;
  return html`<${Card} title="OpenClash 运行状态">
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
      <div><div class="muted small">服务</div><strong><${Dot} status=${d?.svc?.running ? 'ok' : 'bad'} />${d?.svc ? (d.svc.running ? '运行中' : '已停止') : ctx.caps.service ? '-' : '未知'}</strong>${d?.svc?.pid ? html` <span class="muted small mono">pid ${d.svc.pid}</span>` : ''}</div>
      <div><div class="muted small">内核</div><strong>${d?.version ? `mihomo ${d.version.meta ? 'Meta ' : ''}${d.version.version}` : '-'}</strong>${oc?.coreVersion ? html` <span class="muted small">${oc.coreVersion}</span>` : ''}</div>
      <div><div class="muted small">运行模式</div><strong>${mode ? MODE_LABEL[mode] ?? mode : (oc?.proxyMode ?? '-')}</strong>${oc ? html` <span class="muted small">${oc.enMode} / ${oc.operationMode}</span>` : ''}</div>
      <div><div class="muted small">日志级别</div><strong>${d?.configs?.['log-level'] ?? oc?.logLevel ?? '-'}</strong></div>
      <div><div class="muted small">自定义规则</div><strong>${oc ? (oc.enableCustomClashRules ? html`<${Badge} tone="ok">已启用</${Badge}>` : html`<${Badge} tone="warn">未启用</${Badge}>`) : '-'}</strong><div class="muted small mono">${CUSTOM_RULES_FILE}</div></div>
      <div><div class="muted small">订阅配置</div><strong class="ellipsis" style="max-width:260px" title=${oc?.configPath}>${oc?.subscription?.name ?? oc?.configPath.split('/').pop() ?? '-'}</strong>${oc?.subscription ? html` <span class="muted small">(订阅)</span>` : ''}</div>
    </div>
    <div class="row mt">
      <${Btn} kind="primary" disabled=${!canOperate || Boolean(busy)} onClick=${() => void job('重启 OpenClash', (p) => restartOpenClash(ctx, p))}>重启 OpenClash</${Btn}>
      <${Btn} disabled=${!canOperate || !oc?.subscription || Boolean(busy)} title=${oc?.subscription ? '调用 OpenClash 下载最新订阅并重启' : '当前配置不是订阅'} onClick=${() => void job('更新订阅', (p) => syncSubscription(ctx, p))}>更新订阅</${Btn}>
      <${Btn} kind="ghost" onClick=${q.refresh}>刷新状态</${Btn}>
    </div>
    <${BusyView} busy=${busy} />
  </${Card}>`;
}

function Groups({ clash }: { clash: Clash | null }) {
  const q = useAsync(() => clash!.proxies(), [clash], { interval: 15, enabled: Boolean(clash) });
  const [delays, setDelays] = useState<Record<string, number | string>>({});
  const [testing, setTesting] = useState<string | null>(null);
  const proxies = q.data?.proxies;
  const groups = useMemo(() => (proxies ? Object.values(proxies).filter((p) => Array.isArray(p.all) && p.name !== 'GLOBAL') : []), [proxies]);
  const switchTo = async (g: ClashProxy, name: string) => {
    try {
      await clash!.select(g.name, name);
      toast('ok', `${g.name} → ${name}`);
      await q.refresh();
    } catch (e) {
      toast('error', errMsg(e));
    }
  };
  const test = async (name: string): Promise<number | string> => {
    setTesting(name);
    try {
      const ms = await clash!.delay(name);
      setDelays((d) => ({ ...d, [name]: ms }));
      return ms;
    } catch {
      setDelays((d) => ({ ...d, [name]: '超时' }));
      return '超时';
    } finally {
      setTesting(null);
    }
  };
  const testAll = async (g: ClashProxy) => {
    const queue = [...(g.all ?? [])];
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let n = queue.shift(); n; n = queue.shift()) await test(n);
      }),
    );
    toast('info', `${g.name} 测速完成`);
  };
  if (!clash) return html`<div class="info-box">Clash API 不可用。</div>`;
  const delayText = (n: string) => (typeof delays[n] === 'number' ? `${delays[n]} ms` : (delays[n] ?? ''));
  const delayTone = (n: string) => (typeof delays[n] === 'number' ? delayClass(delays[n] as number) : delays[n] ? 'bad' : '');
  return html`<${Card} title="策略组" subtitle="手动选择组可切换出口节点；自动选择组（URLTest）显示当前节点，测速后可查看各节点延迟">
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <div class="group-list">
      ${groups.map((g) => html`<div key=${g.name} class="group-item">
        <div class="name"><span class="ellipsis" title=${g.name}>${g.name}</span><span class="badge">${g.type === 'URLTest' ? '自动选择' : g.type}</span></div>
        ${g.type === 'Selector'
          ? html`<select value=${g.now ?? ''} onChange=${(e: Event) => void switchTo(g, (e.currentTarget as HTMLSelectElement).value)}>${(g.all ?? []).map((n) => html`<option key=${n} value=${n}>${n}${delays[n] !== undefined ? ` — ${delayText(n)}` : ''}</option>`)}</select>`
          : html`<div class="small">当前：<strong>${g.now ?? '-'}</strong> <span class=${`delay ${delayTone(g.now ?? '')}`}>${delayText(g.now ?? '')}</span></div>`}
        <div class="row small">
          <${Btn} size="sm" kind="ghost" disabled=${testing !== null || !g.now} onClick=${() => void test(g.now ?? '').then((r) => toast(typeof r === 'number' ? 'ok' : 'error', `${g.now}：${typeof r === 'number' ? `${r} ms` : r}`))}>${testing === g.now ? html`<span class="spinner"></span>` : '测速当前'}</${Btn}>
          <${Btn} size="sm" kind="ghost" disabled=${testing !== null} onClick=${() => void testAll(g)}>测速全部 (${g.all?.length ?? 0})</${Btn}>
          ${g.type === 'URLTest' && g.now && html`<${Btn} size="sm" kind="ghost" disabled=${testing !== null} onClick=${() => void (confirm(`把 ${g.name} 固定为当前节点 ${g.now}？（切换为手动选择）`) ? switchTo({ ...g, type: 'Selector' }, g.now!) : void 0)}>固定当前节点</${Btn}>`}
        </div>
        ${g.type === 'URLTest' && (g.all ?? []).some((n) => delays[n] !== undefined) && html`<details class="small"><summary class="muted">节点延迟</summary><div class="table-scroll" style="max-height:200px">${(g.all ?? []).map((n) => html`<div key=${n} class="row between"><span class="ellipsis" title=${n}>${n}</span><span class=${`delay ${delayTone(n)}`}>${delayText(n)}</span></div>`)}</div></details>`}
      </div>`)}
    </div>
  </${Card}>`;
}

function EffectiveRules({ clash }: { clash: Clash | null }) {
  const [filter, setFilter] = useState('');
  const q = useAsync(() => clash!.rules(), [clash], { enabled: Boolean(clash) });
  const proxiesQ = useAsync(() => clash!.proxies(), [clash], { enabled: Boolean(clash) });
  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (q.data ?? []).filter((r) => !f || `${r.type} ${r.payload} ${r.proxy}`.toLowerCase().includes(f));
  }, [q.data, filter]);
  const cols: Column<ClashRule>[] = [
    { title: '#', render: (r) => r.index },
    { title: '类型', render: (r) => html`<span class="mono small">${r.type}</span>` },
    { title: '内容', render: (r) => html`<span class="mono small ellipsis" style="max-width:360px" title=${r.payload}>${r.payload || '-'}</span>` },
    { title: '目标', render: (r) => html`<${Chain} proxies=${proxiesQ.data?.proxies} target=${r.proxy} />` },
    { title: '命中', class: 'num', render: (r) => r.extra?.hitCount ?? '-' },
    { title: '状态', render: (r) => (r.extra?.disabled ? html`<${Badge} tone="warn">已禁用</${Badge}>` : '') },
  ];
  if (!clash) return html`<div class="info-box">Clash API 不可用。</div>`;
  return html`<${Card} title="生效规则（运行中内核按顺序匹配）" subtitle=${q.data ? `共 ${q.data.length} 条；来自订阅/模板 + 自定义规则` : ''}>
    <div class="row mb"><input placeholder="筛选：类型 / 域名 / 策略组" value=${filter} onInput=${(e: Event) => setFilter((e.currentTarget as HTMLInputElement).value)} /><${Btn} kind="ghost" size="sm" onClick=${q.refresh}>刷新</${Btn}></div>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <div class="table-scroll"><${DataTable} columns=${cols} rows=${q.data ? rows : null} rowKey=${(r: ClashRule) => `${r.index}-${r.type}-${r.payload}`} compact empty=${q.data ? '无匹配规则' : '加载中…'} /></div>
  </${Card}>`;
}

function LocalRules({ ctx, settings }: { ctx: RouterContext; settings: Settings }) {
  const q = useAsync(() => readLocalRules(ctx), [ctx]);
  const [busy, setBusy] = useState<Busy | null>(null);
  const rules = useMemo(() => (q.data ? listRules(q.data) : []), [q.data]);
  const remove = async (index: number, rule: string) => {
    if (!q.data || !confirm(`删除自定义规则 ${rule} 并重启 OpenClash？`)) return;
    setBusy({ label: '删除中…' });
    try {
      await removeLocalRule(ctx, index, (label, job) => setBusy({ label, log: job?.log }));
      toast('ok', '已删除并重启 OpenClash');
      await q.refresh();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusy(null);
    }
  };
  if (!ctx.caps.file || !ctx.caps.exec) return html`<div class="warn-box">此路由器未授予 root 完整 ubus 权限，本地自定义规则模式不可用。修复方法见 README「版本兼容」。</div>`;
  const cols: Column<{ index: number; rule: string }>[] = [
    { title: '规则', render: (r) => html`<span class="mono small">${r.rule}</span>` },
    { title: '', render: (r) => html`<div class="cell-actions"><${Btn} size="sm" kind="danger" disabled=${Boolean(busy)} onClick=${() => void remove(r.index, r.rule)}>删除</${Btn}></div>` },
  ];
  return html`<div>
    <${Card} title="添加自定义规则" subtitle="写入路由器 openclash_custom_rules.list 并重启 OpenClash 生效（优先级高于订阅规则）"><${QuickRule} ctx=${ctx} settings=${settings} host=${null} mode="local" onDone=${q.refresh} /></${Card}>
    <${Card} title=${CUSTOM_RULES_FILE} subtitle=${q.data ? `${rules.length} 条生效规则 · 注释行原样保留` : ''} actions=${html`<${Btn} size="sm" kind="ghost" onClick=${q.refresh}>刷新</${Btn}>`}>
      ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
      <${DataTable} columns=${cols} rows=${q.data ? rules : null} rowKey=${(r: { index: number; rule: string }) => `${r.index}-${r.rule}`} empty=${q.data ? '还没有自定义规则' : '加载中…'} />
      ${q.data && html`<details class="mt small"><summary class="muted">查看完整文件（${q.data.length} 行）</summary><pre class="log mt">${q.data.join('\n')}</pre></details>`}
      <${BusyView} busy=${busy} />
    </${Card}>
  </div>`;
}

function MiaoRules({ ctx, settings }: { ctx: RouterContext; settings: Settings }) {
  const [busy, setBusy] = useState<Busy | null>(null);
  const clientQ = useAsync(() => miaoClient(settings), [settings.miao.baseUrl, settings.miao.apiTokenEnc]);
  const client = clientQ.data ?? null;
  const q = useAsync(() => listCustomRules(client!), [client], { enabled: Boolean(client) });
  const managed = q.data?.find((r) => r.type === 'rules' && r.name === settings.miao.managedRuleName);
  const lines = managed ? parseManagedLines(managed.content) : [];
  const report: Progress = (l, j) => setBusy({ label: l, log: j?.log });
  const act = async (label: string, fn: (c: MiaoClient) => Promise<unknown>, after?: () => Promise<unknown>) => {
    if (!client) return;
    setBusy({ label: `${label}…` });
    try {
      await fn(client);
      if (after) await after();
      toast('ok', `${label}成功`);
      await q.refresh();
    } catch (e) {
      toast('error', `${label}失败：${errMsg(e)}`);
    } finally {
      setBusy(null);
    }
  };
  if (!settings.miao.baseUrl || !settings.miao.apiTokenEnc) return html`<div class="warn-box">miaomiaowuX 未配置：到 <a href="#settings">设置</a> 填写服务器地址与 API 令牌。配置后可把分流规则写进订阅服务器的覆写，再由 OpenClash 更新订阅生效。</div>`;
  const cols: Column<MiaoCustomRule>[] = [
    { title: '名称', render: (r) => html`<span class="ellipsis" style="max-width:220px" title=${r.name}>${r.name}${r.name === settings.miao.managedRuleName ? html` <${Badge} tone="info">插件托管</${Badge}>` : ''}</span>` },
    { title: '类型 / 模式', render: (r) => html`<span class="mono small">${r.type} / ${r.mode}</span>` },
    { title: '规则数', class: 'num', render: (r) => (r.type === 'rules' ? parseManagedLines(r.content).length : '-') },
    { title: '状态', render: (r) => html`<${Badge} tone=${r.enabled ? 'ok' : 'warn'}>${r.enabled ? '启用' : '停用'}</${Badge}>` },
    {
      title: '',
      render: (r) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" disabled=${Boolean(busy)} onClick=${() => void act(r.enabled ? '停用' : '启用', (c) => updateCustomRule(c, r.id, { enabled: !r.enabled }))}>${r.enabled ? '停用' : '启用'}</${Btn}>
        <${Btn} size="sm" kind="danger" disabled=${Boolean(busy)} onClick=${() => void (confirm(`删除 miaomiaowuX 覆写「${r.name}」？影响所有订阅生成。`) ? act('删除', (c) => deleteCustomRule(c, r.id)) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];
  const lineCols: Column<string>[] = [
    { title: '规则', render: (l) => html`<span class="mono small">${l}</span>` },
    { title: '', render: (l) => html`<div class="cell-actions"><${Btn} size="sm" kind="danger" disabled=${Boolean(busy)} onClick=${() => void act('移除规则', (c) => updateManagedRule(c, settings.miao.managedRuleName, (ls) => removeManagedLine(ls, l)))}>移除</${Btn}></div>` },
  ];
  const sync = () => act('同步到路由器', async () => undefined, () => syncSubscription(ctx, report));
  return html`<div>
    ${clientQ.error && html`<${ErrorBox} error=${clientQ.error} />`}
    <${Card} title="添加规则到托管覆写" subtitle=${`覆写「${settings.miao.managedRuleName}」(rules / prepend) · 添加后自动更新路由器订阅`}><${QuickRule} ctx=${ctx} settings=${settings} host=${null} mode="miao" onDone=${q.refresh} /></${Card}>
    <${Card} title=${`托管覆写「${settings.miao.managedRuleName}」`} subtitle=${managed ? `${lines.length} 条规则 · 更新于 ${managed.updated_at ?? '-'}` : '尚未创建，添加第一条规则时自动创建'} actions=${html`<${Btn} size="sm" kind="ghost" disabled=${!managed || Boolean(busy)} onClick=${sync}>同步到路由器（更新订阅）</${Btn}>`}>
      ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
      <${DataTable} columns=${lineCols} rows=${managed ? lines : null} rowKey=${(l: string) => l} empty=${managed ? '还没有规则' : q.loading ? '加载中…' : '尚未创建'} />
      <${BusyView} busy=${busy} />
    </${Card}>
    <${Card} title="全部覆写（miaomiaowuX 覆写管理）" subtitle=${q.data ? `共 ${q.data.length} 条 · 修改后由 miaomiaowuX 自动同步到开启「自动同步自定义规则」的订阅文件` : ''} actions=${html`<${Btn} size="sm" kind="ghost" onClick=${q.refresh}>刷新</${Btn}>`}>
      <${DataTable} columns=${cols} rows=${q.data} rowKey=${(r: MiaoCustomRule) => r.id} empty=${q.data ? '还没有覆写' : '加载中…'} />
    </${Card}>
  </div>`;
}

function LogView({ ctx }: { ctx: RouterContext }) {
  const q = useAsync(() => ctx.api.openClashLog(200), [ctx], { interval: 5, enabled: ctx.caps.file });
  return html`<${Card} title="OpenClash 日志（/tmp/openclash.log）" subtitle="每 5 秒刷新，最多 200 行">
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <pre class="log" style="max-height:480px">${(q.data ?? []).join('\n')}</pre>
  </${Card}>`;
}
