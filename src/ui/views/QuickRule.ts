// 快捷规则：为某个域名/IP 选择策略组或节点，按「本地自定义规则」或「miaomiaowuX 覆写」两种模式落地。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import type { ClashProxies } from '../../lib/clash/client';
import { BUILTIN_TARGETS, buildRule, matchRules, suggestRule, validTargets, type SuggestType } from '../../lib/clash/rules';
import { normalizeHostKey } from '../../lib/clash/pageRoutes';
import { isValidRule } from '../../lib/openclash/customRules';
import { addLocalRule, miaoClient, syncSubscription, updateManagedRule, type Progress } from '../../lib/flows';
import type { RouterContext } from '../../lib/router';
import type { RuleMode, Settings } from '../../lib/settings';
import { hostSuffixes, errMsg } from '../../lib/util';
import { addManagedLine } from '../../lib/miao/managedRule';
import { Btn, ErrorBox, Field, Spinner, type InputEvent, type SelectEvent } from '../components';
import { toast, useAsync } from '../hooks';
import { Chain } from './Connections';

const TYPE_OPTIONS: { value: SuggestType; label: string }[] = [
  { value: 'DOMAIN-SUFFIX', label: '域名后缀 (DOMAIN-SUFFIX)' },
  { value: 'DOMAIN', label: '精确域名 (DOMAIN)' },
  { value: 'DOMAIN-KEYWORD', label: '域名关键字 (DOMAIN-KEYWORD)' },
  { value: 'IP-CIDR', label: 'IPv4 段 (IP-CIDR)' },
  { value: 'IP-CIDR6', label: 'IPv6 段 (IP-CIDR6)' },
];

export interface QuickRuleProps {
  ctx: RouterContext;
  settings: Settings;
  host: string | null;
  /** 初始模式；缺省取设置里的默认值 */
  mode?: RuleMode;
  onDone?: () => void;
  /** 紧凑布局（弹窗） */
  compact?: boolean;
  /** 锁定站点输入（右键菜单打开时） */
  lockHost?: boolean;
}

export function QuickRule({ ctx, settings, host, mode: initialMode, onDone, compact, lockHost }: QuickRuleProps) {
  const suggest = useMemo(() => suggestRule(host ?? ''), [host]);
  const [hostInput, setHostInput] = useState(host ?? '');
  const [type, setType] = useState<SuggestType>(suggest.type);
  const [payload, setPayload] = useState(suggest.payload);
  const [customPayload, setCustomPayload] = useState(false);
  const [target, setTarget] = useState('');
  const [targetFilter, setTargetFilter] = useState('');
  const [mode, setMode] = useState<RuleMode>(initialMode ?? settings.prefs.defaultRuleMode);
  const [progress, setProgress] = useState<{ label: string; log?: string[] } | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const clash = ctx.clash && ctx.clashStatus === 'ok' ? ctx.clash : null;
  const proxiesQ = useAsync(async () => {
    if (!clash) return null;
    const [p, r, conns] = await Promise.all([clash.proxies(), clash.rules(), clash.connections().catch(() => null)]);
    return { proxies: p.proxies, rules: r, connections: conns?.connections ?? [] };
  }, [clash]);
  const proxies = proxiesQ.data?.proxies as ClashProxies['proxies'] | undefined;
  const rules = proxiesQ.data?.rules;
  const currentHost = normalizeHostKey(hostInput);
  const candidates = hostSuffixes(currentHost);
  const targets = useMemo(() => {
    if (!proxies) return [];
    const list = Object.values(proxies).filter((p) => !p.hidden);
    const groups = list.filter((p) => Array.isArray(p.all) && p.name !== 'GLOBAL');
    const nodes = list.filter((p) => !Array.isArray(p.all) && !['Direct', 'Reject', 'RejectDrop', 'Compatible', 'Pass', 'PassRule'].includes(p.type));
    return [...groups, ...nodes].map((p) => ({ name: p.name, type: p.type, now: p.now }));
  }, [proxies]);
  const valid = useMemo(() => (proxies ? validTargets(proxies) : new Set(BUILTIN_TARGETS)), [proxies]);
  const filteredTargets = useMemo(() => {
    const f = targetFilter.trim().toLowerCase();
    return targets.filter((t) => !f || t.name.toLowerCase().includes(f) || t.type.toLowerCase().includes(f));
  }, [targets, targetFilter]);
  const liveConn = useMemo(() => {
    const conns = proxiesQ.data?.connections ?? [];
    if (!currentHost || conns.length === 0) return null;
    const matched = conns.filter((c) => normalizeHostKey(c.metadata.host || '') === currentHost || normalizeHostKey(c.metadata.destinationIP || '') === currentHost);
    if (matched.length === 0) return null;
    return matched.sort((a, b) => Date.parse(b.start) - Date.parse(a.start))[0] ?? null;
  }, [proxiesQ.data?.connections, currentHost]);
  const match = useMemo(() => (rules && currentHost ? matchRules(rules, proxies ?? {}, currentHost, 443) : null), [rules, proxies, currentHost]);
  const effectiveTarget = target || (liveConn ? liveConn.chains.at(-1) ?? '' : match && match.rule.type !== 'Match' ? match.chain[0] ?? '' : '');
  const rule = buildRule(type, payload, effectiveTarget);
  const ruleValid = isValidRule(rule) && valid.has(effectiveTarget);
  const localBlocked = !ctx.caps.file || !ctx.caps.exec;
  const miaoBlocked = !settings.miao.baseUrl || !settings.miao.apiTokenEnc;

  const onHost = (v: string) => {
    setHostInput(v);
    setResult(null);
    const s = suggestRule(v.trim());
    setType(s.type);
    setPayload(s.payload);
    setCustomPayload(false);
  };
  const submit = async () => {
    if (!ruleValid) return;
    setProgress({ label: '准备…' });
    setResult(null);
    const report: Progress = (label, job) => setProgress({ label, log: job?.log });
    try {
      if (mode === 'local') {
        const r = await addLocalRule(ctx, rule, report);
        const text = r.added ? `已写入自定义规则并重启 OpenClash（${Math.round(r.elapsedMs / 1000)} 秒）` : '规则已存在于自定义规则文件，未改动';
        setResult({ ok: true, text });
        toast('ok', text);
      } else {
        const client = await miaoClient(settings);
        const r = await updateManagedRule(client, settings.miao.managedRuleName, (lines) => addManagedLine(lines, rule));
        if (r.changed) await syncSubscription(ctx, report);
        const text = r.changed ? `已更新覆写「${r.rule.name}」并更新路由器订阅` : `覆写中已有该规则，未改动`;
        setResult({ ok: true, text });
        toast('ok', text);
      }
      onDone?.();
    } catch (e) {
      setResult({ ok: false, text: errMsg(e) });
      toast('error', errMsg(e));
    } finally {
      setProgress(null);
    }
  };

  return html`<div class=${compact ? '' : 'card'}>
    <${Field} label="站点 / 域名 / IP">
      <input class="mono" value=${hostInput} placeholder="example.com 或 1.2.3.4" onInput=${(e: InputEvent) => onHost(e.currentTarget.value)} disabled=${lockHost} />
    </${Field}>
    ${liveConn && html`<div class="small mt">实际执行：<span class="badge ${liveConn.chains[0]?.toUpperCase() === 'DIRECT' ? 'badge-ok' : 'badge-info'}">${liveConn.chains[0] ?? 'DIRECT'}</span> <span class="muted">（${[...liveConn.chains].reverse().join(' › ')}${liveConn.rule ? ` · ${liveConn.rule}${liveConn.rulePayload ? `: ${liveConn.rulePayload}` : ''}` : ''}）</span></div>`}
    ${!liveConn && match && match.rule.type !== 'Match' && proxies && html`<div class="small mt">静态规则：<span class="mono">${match.rule.type}: ${match.rule.payload || '-'}</span> → <${Chain} proxies=${proxies} target=${match.rule.proxy} /></div>`}
    ${!liveConn && (!match || match.rule.type === 'Match') && rules && currentHost && html`<div class="small muted mt">暂未在当前活动连接中捕获该站点（可直接指定目标规则）</div>`}
    <div class="row mt">
      <${Field} label="规则类型" class="grow"><select value=${type} onChange=${(e: SelectEvent) => setType((e.currentTarget as HTMLSelectElement).value as SuggestType)}>${TYPE_OPTIONS.map((o) => html`<option key=${o.value} value=${o.value}>${o.label}</option>`)}</select></${Field}>
      <${Field} label="匹配内容" class="grow">
        ${candidates.length > 1 && !customPayload
          ? html`<div class="row"><select class="mono" value=${payload} onChange=${(e: SelectEvent) => setPayload((e.currentTarget as HTMLSelectElement).value)}>${candidates.map((c) => html`<option key=${c} value=${c}>${type === 'DOMAIN-SUFFIX' ? `*.${c} / ${c}` : c}</option>`)}</select><${Btn} size="sm" kind="ghost" onClick=${() => setCustomPayload(true)}>自定义</${Btn}></div>`
          : html`<input class="mono" value=${payload} onInput=${(e: InputEvent) => setPayload((e.currentTarget as HTMLInputElement).value)} />`}
      </${Field}>
    </div>
    <div class="mt"><${TargetPicker} targets=${filteredTargets} all=${targets} selected=${effectiveTarget} filter=${targetFilter} onFilter=${setTargetFilter} onSelect=${setTarget} proxies=${proxies} /></div>
    <div class="row between mt">
      <div class="seg" role="radiogroup">
        <button class=${mode === 'local' ? 'active' : ''} disabled=${localBlocked} title=${localBlocked ? '此路由器权限不足' : '写入路由器自定义规则文件并重启 OpenClash'} onClick=${() => setMode('local')}>本地自定义规则</button>
        <button class=${mode === 'miao' ? 'active' : ''} disabled=${miaoBlocked} title=${miaoBlocked ? '未配置 miaomiaowuX' : '修改 miaomiaowuX 覆写并更新订阅'} onClick=${() => setMode('miao')}>miaomiaowuX 覆写</button>
      </div>
      <${Btn} kind="primary" disabled=${!ruleValid || Boolean(progress)} onClick=${submit}>${progress ? html`<${Spinner} />` : '添加规则并应用'}</${Btn}>
    </div>
    <div class="small mono mt muted">预览：${rule}${!valid.has(effectiveTarget) && effectiveTarget ? html`<span class="tone-bad">（目标不在当前策略组/节点列表中）</span>` : ''}</div>
    ${localBlocked && mode === 'local' && html`<div class="warn-box">此路由器未授予 root 完整 ubus 权限，本地自定义规则模式不可用。</div>`}
    ${miaoBlocked && html`<div class="warn-box">miaomiaowuX 未配置：到 <a href=${chrome.runtime.getURL('dashboard.html') + '#settings'} target="_blank">设置</a> 填写服务器地址与 API 令牌。</div>`}
    ${progress && html`<div class="progress-lines mt"><div><${Spinner} /> ${progress.label}</div>${progress.log && html`<pre class="log">${progress.log.join('\n')}</pre>`}</div>`}
    ${result && (result.ok ? html`<div class="info-box mt">${result.text}</div>` : html`<${ErrorBox} error=${result.text} />`)}
    ${proxiesQ.error && clash && html`<${ErrorBox} error=${`无法读取 Clash 策略组：${proxiesQ.error}`} onRetry=${proxiesQ.refresh} />`}
  </div>`;
}

function TargetPicker({ targets, all, selected, filter, onFilter, onSelect, proxies }: { targets: { name: string; type: string; now?: string }[]; all: { name: string; type: string; now?: string }[]; selected: string; filter: string; onFilter: (v: string) => void; onSelect: (v: string) => void; proxies?: ClashProxies['proxies'] }) {
  const builtin = BUILTIN_TARGETS.filter((b) => b !== 'GLOBAL' && b !== 'COMPATIBLE');
  const selType = all.find((t) => t.name === selected)?.type ?? (builtin.includes(selected) ? '内置' : '');
  const isGroup = (t: { type: string }) => /Selector|URLTest|Fallback|LoadBalance|Relay|Smart/i.test(t.type);
  // 无关键字时只列策略组 + 前 25 个节点，避免列表过长
  const shown = filter ? targets : [...targets.filter(isGroup), ...targets.filter((t) => !isGroup(t)).slice(0, 25)];
  const hidden = targets.length - shown.length;
  return html`<div class="target-picker">
    <div class="row"><input placeholder="搜索策略组 / 节点…" value=${filter} onInput=${(e: InputEvent) => onFilter((e.currentTarget as HTMLInputElement).value)} /><span class="muted small">${all.length} 项${selected ? ` · 已选 ${selected} (${selType})` : ''}</span></div>
    <div class="target-list">
      ${builtin.map((b) => html`<${TargetRow} key=${b} name=${b} type="内置" selected=${selected} onSelect=${onSelect} proxies=${proxies} />`)}
      ${shown.map((t) => html`<${TargetRow} key=${t.name} name=${t.name} type=${t.type} selected=${selected} onSelect=${onSelect} proxies=${proxies} />`)}
      ${hidden > 0 && html`<div class="muted small" style="padding:6px 10px">还有 ${hidden} 个节点未显示，输入关键字筛选</div>`}
    </div>
  </div>`;
}

function TargetRow({ name, type, selected, onSelect, proxies }: { name: string; type: string; selected: string; onSelect: (v: string) => void; proxies?: ClashProxies['proxies'] }) {
  const now = proxies?.[name]?.now;
  return html`<button type="button" class=${selected === name ? 'selected' : ''} onClick=${() => onSelect(name)}><span class="ellipsis">${name}</span><span class="type">${type}${now ? ` → ${now}` : ''}</span></button>`;
}
