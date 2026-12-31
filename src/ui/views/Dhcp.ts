// DHCP 静态绑定（uci dhcp.host）与当前租约（/tmp/dhcp.leases + ARP 在线状态）。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import { copyDhcpHost, copyDhcpHosts, type ConflictPolicy } from '../../lib/copy';
import type { DhcpHost, Lease, OpenWrtApi } from '../../lib/openwrt/api';
import type { RouterContext } from '../../lib/router';
import { errMsg, fmtDateTime, isIPv4, isValidMac } from '../../lib/util';
import type { RouterState } from '../dashboard';
import { Badge, Btn, Card, DataTable, Dot, ErrorBox, Field, type Column, type InputEvent } from '../components';
import { BatchCopyBar, RouterCopyBtn, RowCheck, SelectAllCheck, useSelection } from '../copy';
import { toast, useAsync } from '../hooks';

type HostDraft = { section: string | null; name: string; mac: string; ip: string };
const EMPTY: HostDraft = { section: null, name: '', mac: '', ip: '' };

export function DhcpView({ ctx, error, routers = [] }: { ctx: RouterContext | null; error: string | null; routers?: RouterState[] }) {
  if (!ctx) return html`<${ErrorBox} error=${error ?? '路由器未连接'} />`;
  if (!ctx.caps.dhcp || !ctx.caps.exec) return html`<div class="warn-box">此路由器未授予 root 完整 ubus 权限，无法管理 DHCP 静态绑定。修复方法见 README「版本兼容」。</div>`;
  return html`<${DhcpPanel} ctx=${ctx} routers=${routers} />`;
}

function DhcpPanel({ ctx, routers }: { ctx: RouterContext; routers: RouterState[] }) {
  const { api } = ctx;
  const [draft, setDraft] = useState<HostDraft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const otherRouters = routers.filter((r) => r.profile.id !== ctx.profile.id);
  const load = useMemo(
    () => async () => {
      const [uci, leases, arp] = await Promise.all([api.dhcpUci(), api.leases().catch(() => []), api.arp().catch(() => [])]);
      return { uci, leases, online: new Set(arp.filter((a) => a.online).map((a) => a.ip)) };
    },
    [ctx],
  );
  const q = useAsync(load, [ctx], { interval: 30 });
  const d = q.data;
  const hostKeys = (d?.uci.hosts ?? []).map((h) => h.section);
  const leaseKeys = (d?.leases ?? []).map((l) => `${l.mac}-${l.ip}`);
  const hostSel = useSelection(hostKeys);
  const leaseSel = useSelection(leaseKeys);
  const pickedHosts = (d?.uci.hosts ?? []).filter((h) => hostSel.has(h.section));
  const pickedLeases = (d?.leases ?? []).filter((l) => leaseSel.has(`${l.mac}-${l.ip}`));
  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      toast('ok', `${label}成功，已重载 dnsmasq / odhcpd`);
      setDraft(EMPTY);
      await q.refresh();
    } catch (e) {
      toast('error', `${label}失败：${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const macs = draft.mac.split(/[\s,;]+/).map((m) => m.trim().toLowerCase()).filter(Boolean);
  const macsValid = macs.length > 0 && macs.every(isValidMac);
  const ipValid = isIPv4(draft.ip.trim());
  const dupIp = d?.uci.hosts.find((h) => h.ip === draft.ip.trim() && h.section !== draft.section);
  const dupMac = d?.uci.hosts.find((h) => h.macs.some((m) => macs.includes(m)) && h.section !== draft.section);
  const canSave = macsValid && ipValid && !dupIp && !dupMac && !busy;

  const submit = () =>
    run(draft.section ? '修改静态绑定' : '添加静态绑定', async () => {
      if (draft.section) {
        await api.setHost(draft.section, { name: draft.name.trim() || null, macs, ip: draft.ip.trim() });
      } else {
        await api.addHost(draft.name.trim() || null, macs, draft.ip.trim());
      }
      await api.applyDhcpDns(true);
    });

  const hostCols: Column<DhcpHost>[] = [
    {
      title: html`<${SelectAllCheck} checked=${hostSel.allChecked} indeterminate=${hostSel.someChecked} disabled=${hostKeys.length === 0} onChange=${hostSel.toggleAll} />`,
      class: 'col-check',
      render: (h) => html`<${RowCheck} checked=${hostSel.has(h.section)} onChange=${(on: boolean) => hostSel.toggle(h.section, on)} />`,
    },
    { title: '名称', render: (h) => h.name ?? html`<span class="muted">-</span>` },
    { title: 'MAC', render: (h) => html`<span class="mono">${h.macs.join(' / ')}</span>` },
    { title: 'IP', render: (h) => html`<span class="mono">${h.ip}</span>` },
    { title: '状态', render: (h) => html`<${Dot} status=${d?.online.has(h.ip) ? 'ok' : 'off'} title=${d?.online.has(h.ip) ? '在线' : '离线'} />${d?.online.has(h.ip) ? '在线' : '离线'}` },
    {
      title: '',
      render: (h) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => setDraft({ section: h.section, name: h.name ?? '', mac: h.macs.join(', '), ip: h.ip })}>编辑</${Btn}>
        <${RouterCopyBtn}
          title=${`复制到：${h.name || h.macs[0]} → ${h.ip}`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDhcpHost(targetApi, { name: h.name, macs: h.macs, ip: h.ip }, policy)}
        />
        <${Btn} size="sm" kind="danger" disabled=${busy} onClick=${() => void (confirm(`删除静态绑定 ${h.name || h.macs[0]} → ${h.ip}？`) ? run('删除静态绑定', async () => { await api.deleteHost(h.section); await api.applyDhcpDns(true); }) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];

  const leaseCols: Column<Lease>[] = [
    {
      title: html`<${SelectAllCheck} checked=${leaseSel.allChecked} indeterminate=${leaseSel.someChecked} disabled=${leaseKeys.length === 0} onChange=${leaseSel.toggleAll} />`,
      class: 'col-check',
      render: (l) => {
        const k = `${l.mac}-${l.ip}`;
        return html`<${RowCheck} checked=${leaseSel.has(k)} onChange=${(on: boolean) => leaseSel.toggle(k, on)} />`;
      },
    },
    { title: '主机名', render: (l) => l.host ?? html`<span class="muted">未知</span>` },
    { title: 'IP', render: (l) => html`<span class="mono">${l.ip}</span>` },
    { title: 'MAC', render: (l) => html`<span class="mono">${l.mac}</span>` },
    { title: '到期', render: (l) => html`<span class="small muted">${fmtDateTime(l.expiry)}</span>` },
    { title: '状态', render: (l) => html`<${Dot} status=${d?.online.has(l.ip) ? 'ok' : 'off'} />${d?.online.has(l.ip) ? '在线' : '离线'}${d?.uci.hosts.some((h) => h.ip === l.ip) ? html` <${Badge} tone="info">静态</${Badge}>` : ''}` },
    {
      title: '',
      render: (l) => html`<div class="cell-actions">
        ${d?.uci.hosts.some((h) => h.ip === l.ip) ? null : html`<${Btn} size="sm" kind="ghost" onClick=${() => setDraft({ section: null, name: l.host ?? '', mac: l.mac, ip: l.ip })}>设为静态</${Btn}>`}
        <${RouterCopyBtn}
          title=${`复制到：${l.host || l.mac} → ${l.ip}`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDhcpHost(targetApi, { name: l.host, macs: [l.mac], ip: l.ip }, policy)}
        />
      </div>`,
    },
  ];

  return html`<div>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <${Card} title=${draft.section ? '修改静态绑定' : '添加静态绑定'} actions=${draft.section && html`<${Btn} size="sm" kind="ghost" onClick=${() => setDraft(EMPTY)}>取消编辑</${Btn}>`}>
      <div class="form-grid">
        <${Field} label="主机名（可选）" hint="客户端获取租约后可用作 DNS 名"><input value=${draft.name} placeholder="esxi-1" onInput=${(e: InputEvent) => setDraft({ ...draft, name: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <${Field} label="MAC 地址（多个用逗号分隔）" hint=${macs.length > 0 && !macsValid ? 'MAC 格式应为 aa:bb:cc:dd:ee:ff' : dupMac ? `该 MAC 已绑定到 ${dupMac.ip}` : ''}><input class="mono" value=${draft.mac} placeholder="00:50:56:bf:16:78" onInput=${(e: InputEvent) => setDraft({ ...draft, mac: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <${Field} label="固定 IP" hint=${!ipValid && draft.ip ? '请输入有效 IPv4' : dupIp ? `该 IP 已绑定给 ${dupMac ? '' : dupIp.name || dupIp.macs[0]}` : ''}><input class="mono" value=${draft.ip} placeholder="192.168.1.10" onInput=${(e: InputEvent) => setDraft({ ...draft, ip: (e.currentTarget as HTMLInputElement).value })} /></${Field}>
        <div class="actions"><${Btn} kind="primary" disabled=${!canSave} onClick=${submit}>${busy ? html`<span class="spinner"></span>` : draft.section ? '保存' : '添加'}</${Btn}></div>
      </div>
    </${Card}>
    <${Card} title="当前租约" subtitle=${d ? `${d.leases.length} 条 · 在线状态来自 ARP 表` : ''}>
      <${BatchCopyBar} count=${leaseSel.count} unit="条租约" onClear=${leaseSel.clear}>
        <${RouterCopyBtn}
          key=${`leases:${leaseSel.keys.join('|')}`}
          title=${`批量复制 ${pickedLeases.length} 条租约为静态绑定`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDhcpHosts(targetApi, pickedLeases.map((l) => ({ name: l.host, macs: [l.mac], ip: l.ip })), policy)}
        />
      </${BatchCopyBar}>
      <${DataTable} columns=${leaseCols} rows=${d?.leases} rowKey=${(l: Lease) => `${l.mac}-${l.ip}`} compact empty=${d ? '当前没有 DHCP 租约' : '加载中…'} />
    </${Card}>
    <${Card} title="静态绑定（DHCP 固定 IP）" subtitle=${d ? `${d.uci.hosts.length} 条 · 修改后立即提交并重载 dnsmasq / odhcpd` : ''}>
      <${BatchCopyBar} count=${hostSel.count} unit="条绑定" onClear=${hostSel.clear}>
        <${RouterCopyBtn}
          key=${`hosts:${hostSel.keys.join('|')}`}
          title=${`批量复制 ${pickedHosts.length} 条静态绑定`}
          targets=${otherRouters}
          resetKey=${ctx.profile.id}
          onExecute=${(targetApi: OpenWrtApi, policy: ConflictPolicy) => copyDhcpHosts(targetApi, pickedHosts.map((h) => ({ name: h.name, macs: h.macs, ip: h.ip })), policy)}
        />
      </${BatchCopyBar}>
      <${DataTable} columns=${hostCols} rows=${d?.uci.hosts} rowKey=${(h: DhcpHost) => h.section} empty=${d ? '还没有静态绑定' : '加载中…'} />
    </${Card}>
    <div class="muted small">每 30 秒自动刷新</div>
  </div>`;
}

