// DNS：精确解析（uci dhcp.domain）与泛解析（dnsmasq address 列表），改动后提交并重载 dnsmasq。
import { html } from 'htm/preact';
import { useState } from 'preact/hooks';
import { copyDnsDomain, copyDnsDomains, copyDnsWildcard, copyDnsWildcards, type ConflictPolicy } from '../../lib/copy';
import type { DnsDomain, OpenWrtApi, WildcardEntry } from '../../lib/openwrt/api';
import type { RouterContext } from '../../lib/router';
import { errMsg, isIPv4, isValidHostname } from '../../lib/util';
import type { RouterState } from '../dashboard';
import { Btn, Card, DataTable, ErrorBox, Field, type Column, type InputEvent } from '../components';
import { BatchCopyBar, RouterCopyBtn, RowCheck, SelectAllCheck, useSelection } from '../copy';
import { toast, useAsync } from '../hooks';

type DomainDraft = { section: string | null; name: string; ip: string };
const EMPTY: DomainDraft = { section: null, name: '', ip: '' };

export function DnsView({ ctx, error, routers = [] }: { ctx: RouterContext | null; error: string | null; routers?: RouterState[] }) {
  if (!ctx) return html`<${ErrorBox} error=${error ?? '路由器未连接'} />`;
  if (!ctx.caps.dhcp || !ctx.caps.exec) return html`<div class="warn-box">此路由器未授予 root 完整 ubus 权限，无法管理 DNS 记录。修复方法见 README「版本兼容」。</div>`;
  return html`<${DnsPanel} ctx=${ctx} routers=${routers} />`;
}

function DnsPanel({ ctx, routers }: { ctx: RouterContext; routers: RouterState[] }) {
  const { api } = ctx;
  const [draft, setDraft] = useState<DomainDraft>(EMPTY);
  const [wild, setWild] = useState({ domain: '', ip: '' });
  const [busy, setBusy] = useState(false);
  const [resolve, setResolve] = useState<Record<string, string | null>>({});
  const otherRouters = routers.filter((r) => r.profile.id !== ctx.profile.id);
  const q = useAsync(() => api.dhcpUci(), [ctx], { interval: 30 });
  const uci = q.data;
  const dnsmasqName = uci?.dnsmasq?.options.domain;
  const domainKeys = (uci?.domains ?? []).map((x) => x.section);
  const wildKeys = (uci?.wildcards ?? []).map((w) => `${w.domain}-${w.ip}`);
  const domainSel = useSelection(domainKeys);
  const wildSel = useSelection(wildKeys);
  const pickedDomains = (uci?.domains ?? []).filter((x) => domainSel.has(x.section));
  const pickedWilds = (uci?.wildcards ?? []).filter((w) => wildSel.has(`${w.domain}-${w.ip}`));

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      toast('ok', `${label}成功，已重载 dnsmasq`);
      setDraft(EMPTY);
      await q.refresh();
    } catch (e) {
      toast('error', `${label}失败：${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const test = async (name: string) => {
    setResolve((r) => ({ ...r, [name]: '…' }));
    try {
      const ips = await api.resolveOnRouter(name);
      setResolve((r) => ({ ...r, [name]: ips.length ? ips.join(', ') : '无结果' }));
    } catch (e) {
      setResolve((r) => ({ ...r, [name]: `失败: ${errMsg(e)}` }));
    }
  };
  const nameValid = isValidHostname(draft.name);
  const ipValid = isIPv4(draft.ip.trim());
  const dup = uci?.domains.find((x) => x.name === draft.name.trim().toLowerCase() && x.section !== draft.section);
  const canSave = nameValid && ipValid && !dup && !busy;
  const wildValid = isValidHostname(wild.domain) && isIPv4(wild.ip.trim()) && !(uci?.wildcards ?? []).some((w) => w.domain === wild.domain.trim().toLowerCase());

  const submit = () =>
    run(draft.section ? '修改 DNS 记录' : '添加 DNS 记录', async () => {
      if (draft.section) await api.setDomain(draft.section, draft.name.trim().toLowerCase(), draft.ip.trim());
      else await api.addDomain(draft.name.trim().toLowerCase(), draft.ip.trim());
      await api.applyDhcpDns();
    });

  const domainCols: Column<DnsDomain>[] = [
    {
      title: html`<${SelectAllCheck} checked=${domainSel.allChecked} indeterminate=${domainSel.someChecked} disabled=${domainKeys.length === 0} onChange=${domainSel.toggleAll} />`,
      class: 'col-check',
      render: (x) => html`<${RowCheck} checked=${domainSel.has(x.section)} onChange=${(on: boolean) => domainSel.toggle(x.section, on)} />`,
    },
    { title: '域名', render: (x) => html`<span class="mono">${x.name}</span>` },
    { title: 'IP', render: (x) => html`<span class="mono">${x.ip}</span>` },
    {
      title: '路由器解析',
      render: (x) =>
        html`<span class="small ${resolve[x.name]?.startsWith('失败') ? 'tone-bad' : ''}">${resolve[x.name] ?? ''} <${Btn} size="sm" kind="ghost" onClick=${() => void test(x.name)}>${resolve[x.name] ? '重测' : '测试'}</${Btn}></span>`,
    },
    {
      title: '',
      render: (x) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => setDraft({ section: x.section, name: x.name, ip: x.ip })}>编辑</${Btn}>
        <${RouterCopyBtn}
          title=${`复制到：${x.name} → ${x.ip}`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDnsDomain(targetApi, { name: x.name, ip: x.ip }, policy)}
        />
        <${Btn} size="sm" kind="danger" disabled=${busy} onClick=${() => void (confirm(`删除 ${x.name} → ${x.ip}？`) ? run('删除 DNS 记录', async () => { await api.deleteDomain(x.section); await api.applyDhcpDns(); }) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];
  const wildCols: Column<WildcardEntry>[] = [
    {
      title: html`<${SelectAllCheck} checked=${wildSel.allChecked} indeterminate=${wildSel.someChecked} disabled=${wildKeys.length === 0} onChange=${wildSel.toggleAll} />`,
      class: 'col-check',
      render: (w) => {
        const k = `${w.domain}-${w.ip}`;
        return html`<${RowCheck} checked=${wildSel.has(k)} onChange=${(on: boolean) => wildSel.toggle(k, on)} />`;
      },
    },
    { title: '域名（含全部子域）', render: (w) => html`<span class="mono">*.${w.domain}</span>` },
    { title: 'IP', render: (w) => html`<span class="mono">${w.ip}</span>` },
    { title: 'uci 写法', render: (w) => html`<span class="mono small muted">address=/${w.domain}/${w.ip}</span>` },
    {
      title: '',
      render: (w) => html`<div class="cell-actions">
        <${RouterCopyBtn}
          title=${`复制到：*.${w.domain} → ${w.ip}`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDnsWildcard(targetApi, { domain: w.domain, ip: w.ip }, policy)}
        />
        <${Btn} size="sm" kind="danger" disabled=${busy} onClick=${() => void (confirm(`删除泛解析 *.${w.domain} → ${w.ip}？`) ? run('删除泛解析', async () => { await api.removeWildcard(w.domain, w.ip); await api.applyDhcpDns(); }) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];

  return html`<div>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    ${uci && !uci.dnsmasq && html`<div class="warn-box">未找到 dnsmasq 配置段（dhcp.@dnsmasq[0]），泛解析不可用。</div>`}
    ${uci?.dnsmasq && Array.isArray(uci.dnsmasq.options.server) && html`<div class="info-box">dnsmasq 当前上游：${(uci.dnsmasq.options.server as string[]).join(', ')}（OpenClash DNS 劫持）。本页记录由 dnsmasq 直接应答，优先于上游。</div>`}
    <${Card} title=${draft.section ? '修改 DNS 记录' : '添加 DNS 记录'} actions=${draft.section && html`<${Btn} size="sm" kind="ghost" onClick=${() => setDraft(EMPTY)}>取消编辑</${Btn}>`}>
      <div class="form-grid">
        <${Field} label="域名" hint=${draft.name && !nameValid ? '域名格式无效' : dup ? `已存在记录 ${dup.name} → ${dup.ip}` : ''}><input class="mono" value=${draft.name} placeholder="gitea.uecast.cn" onInput=${(e: InputEvent) => setDraft({ ...draft, name: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <${Field} label="IPv4" hint=${draft.ip && !ipValid ? '请输入有效 IPv4' : ''}><input class="mono" value=${draft.ip} placeholder="192.168.9.8" onInput=${(e: InputEvent) => setDraft({ ...draft, ip: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <div class="actions"><${Btn} kind="primary" disabled=${!canSave} onClick=${submit}>${busy ? html`<span class="spinner"></span>` : draft.section ? '保存' : '添加'}</${Btn}></div>
      </div>
    </${Card}>
    <${Card} title="精确解析（A 记录）" subtitle=${uci ? `${uci.domains.length} 条 · 修改后立即提交并重载 dnsmasq${dnsmasqName ? ` · 本地域 ${String(dnsmasqName)}` : ''}` : ''}>
      <${BatchCopyBar} count=${domainSel.count} unit="条记录" onClear=${domainSel.clear}>
        <${RouterCopyBtn}
          key=${`domains:${domainSel.keys.join('|')}`}
          title=${`批量复制 ${pickedDomains.length} 条 DNS 精确解析`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDnsDomains(targetApi, pickedDomains.map((x) => ({ name: x.name, ip: x.ip })), policy)}
        />
      </${BatchCopyBar}>
      <${DataTable} columns=${domainCols} rows=${uci?.domains} rowKey=${(x: DnsDomain) => x.section} empty=${uci ? '还没有 DNS 记录' : '加载中…'} />
    </${Card}>
    <${Card} title="泛解析（整个域名后缀指向同一 IP）" subtitle=${uci ? `${uci.wildcards.length} 条 · 写入 dhcp.@dnsmasq[0].address` : ''}>
      <${BatchCopyBar} count=${wildSel.count} unit="条泛解析" onClear=${wildSel.clear}>
        <${RouterCopyBtn}
          key=${`wilds:${wildSel.keys.join('|')}`}
          title=${`批量复制 ${pickedWilds.length} 条 DNS 泛解析`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDnsWildcards(targetApi, pickedWilds.map((w) => ({ domain: w.domain, ip: w.ip })), policy)}
        />
      </${BatchCopyBar}>
      <${DataTable} columns=${wildCols} rows=${uci?.wildcards} rowKey=${(w: WildcardEntry) => `${w.domain}-${w.ip}`} empty=${uci ? '还没有泛解析' : '加载中…'} />
      <div class="form-grid mt">
        <${Field} label="域名后缀" hint=${wild.domain && !isValidHostname(wild.domain) ? '域名格式无效' : ''}><input class="mono" value=${wild.domain} placeholder="uecast.cn" onInput=${(e: InputEvent) => setWild({ ...wild, domain: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <${Field} label="IPv4"><input class="mono" value=${wild.ip} placeholder="192.168.9.8" onInput=${(e: InputEvent) => setWild({ ...wild, ip: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <div class="actions"><${Btn} kind="primary" disabled=${!wildValid || !uci?.dnsmasq} onClick=${() => void run('添加泛解析', async () => { await api.addWildcard(wild.domain.trim().toLowerCase(), wild.ip.trim()); await api.applyDhcpDns(); setWild({ domain: '', ip: '' }); })}>添加</${Btn}></div>
      </div>
    </${Card}>
  </div>`;
}
