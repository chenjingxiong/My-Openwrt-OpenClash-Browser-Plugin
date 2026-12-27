// Clash 活动连接表（总览与 OpenClash 页共用）。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import type { ClashClient, ClashConnection, ClashConnections, ClashProxies } from '../../lib/clash/client';
import { resolveChain } from '../../lib/clash/rules';
import { errMsg, fmtBytes } from '../../lib/util';
import { Btn, DataTable, type Column, type InputEvent, type SelectEvent } from '../components';
import { toast, useAsync } from '../hooks';

type ConnSource = Pick<ClashClient, 'connections' | 'closeConnection' | 'closeAllConnections'>;

export function durationLabel(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d`;
}

/** 规则目标 → 最终节点的链路展示（过长时折叠中间）。 */
export const Chain = ({ proxies, target }: { proxies: ClashProxies['proxies'] | undefined; target: string }) => {
  const chain = proxies ? resolveChain(proxies, target) : [target];
  const show = chain.length > 3 ? [chain[0], '…', chain.at(-1)] : chain;
  return html`<span class="chain" title=${chain.join(' → ')}>${show.map((c, i) => [i > 0 && html`<span class="sep">›</span>`, html`<span>${c}</span>`])}</span>`;
};

export function ConnectionsTable({ clash, limit = 50 }: { clash: ConnSource | null; limit?: number }) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'download' | 'upload' | 'start'>('download');
  const q = useAsync<ClashConnections>(() => clash!.connections(), [clash], { interval: 5, enabled: Boolean(clash) });
  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (q.data?.connections ?? [])
      .filter((c) => !f || `${c.metadata.host} ${c.metadata.destinationIP} ${c.metadata.sourceIP} ${c.chains.join(' ')}`.toLowerCase().includes(f))
      .sort((a, b) => (sort === 'start' ? new Date(b.start).getTime() - new Date(a.start).getTime() : b[sort] - a[sort]))
      .slice(0, limit);
  }, [q.data, filter, sort, limit]);

  const columns: Column<ClashConnection>[] = [
    {
      title: '目标',
      render: (c) => html`<div class="ellipsis" style="max-width:260px" title=${c.metadata.host || c.metadata.destinationIP}>${c.metadata.host || c.metadata.destinationIP}</div><div class="muted small mono">${c.metadata.destinationIP}:${c.metadata.destinationPort} · ${c.metadata.network}</div>`,
    },
    { title: '来源', render: (c) => html`<span class="mono">${c.metadata.sourceIP}<span class="muted">:${c.metadata.sourcePort}</span></span>` },
    { title: '命中规则', render: (c) => html`<span class="mono small">${c.rule}${c.rulePayload ? `: ${c.rulePayload}` : ''}</span>` },
    {
      title: '链路（规则组 › … › 出口节点）',
      render: (c) => {
        // mihomo 的 chains 从出口节点到规则目标排列，展示时反转
        const chain = [...c.chains].reverse();
        return html`<span class="chain" title=${chain.join(' → ')}>${chain.map((n, i) => [i > 0 && html`<span class="sep">›</span>`, html`<span>${n}</span>`])}</span>`;
      },
    },
    { title: '↓', class: 'num', render: (c) => fmtBytes(c.download) },
    { title: '↑', class: 'num', render: (c) => fmtBytes(c.upload) },
    { title: '时长', render: (c) => html`<span title=${new Date(c.start).toLocaleString('zh-CN', { hour12: false })}>${durationLabel(c.start)}</span>` },
    {
      title: '',
      render: (c) => html`<${Btn} size="sm" kind="ghost" class="icon-btn" title="关闭此连接" onClick=${() => void clash!.closeConnection(c.id).then(q.refresh, (e) => toast('error', errMsg(e)))}>✕</${Btn}>`,
    },
  ];

  const count = q.data?.connections?.length ?? 0;
  return html`<div>
    <div class="row between mb">
      <input placeholder="筛选：域名 / IP / 节点" value=${filter} onInput=${(e: InputEvent) => setFilter((e.currentTarget as HTMLInputElement).value)} />
      <div class="row">
        <span class="muted small">${q.data ? `共 ${count} 条 · ↓ ${fmtBytes(q.data.downloadTotal)} · ↑ ${fmtBytes(q.data.uploadTotal)}` : ''}</span>
        <select value=${sort} onChange=${(e: SelectEvent) => setSort((e.currentTarget as HTMLSelectElement).value as typeof sort)}>
          <option value="download">按下载排序</option>
          <option value="upload">按上传排序</option>
          <option value="start">按时间排序</option>
        </select>
        <${Btn} size="sm" kind="danger" disabled=${count === 0} onClick=${() => void (confirm('关闭全部 Clash 连接？') ? clash!.closeAllConnections().then(q.refresh, (e) => toast('error', errMsg(e))) : void 0)}>全部关闭</${Btn}>
      </div>
    </div>
    <${DataTable} columns=${columns} rows=${q.data ? rows : null} rowKey=${(c: ClashConnection) => c.id} empty=${q.error ? `无法读取连接：${q.error}` : '当前没有活动连接'} />
  </div>`;
}

export const delayClass = (ms: number): string => (ms < 300 ? 'good' : ms < 800 ? 'mid' : 'bad');
