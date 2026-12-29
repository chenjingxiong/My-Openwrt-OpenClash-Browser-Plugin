// 首页：全部路由器卡片 + 单台路由器的内网总览（运行情况 / 网络质量 / 路由走向 / 活动连接）。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import type { ClashClient, ClashConfigs, ClashConnections, ClashProxies, ClashVersion } from '../../lib/clash/client';
import { resolveChain } from '../../lib/clash/rules';
import type { RouterContext } from '../../lib/router';
import { routerDisplayName, type Settings } from '../../lib/settings';
import { errMsg, fmtBytes, fmtRate, fmtUptime, percent } from '../../lib/util';
import type { DashProps } from '../dashboard';
import { Btn, Card, Dot, ErrorBox, ProgressBar, Sparkline, Stat } from '../components';
import { toast, useAsync, useSeries } from '../hooks';
import { ConnectionsTable } from './Connections';

interface ClashSnapshot {
  version: ClashVersion | null;
  configs: ClashConfigs | null;
  proxies: ClashProxies | null;
  connections: ClashConnections | null;
}

interface Rate {
  wanRx: number;
  wanTx: number;
  lanRx: number;
  lanTx: number;
}

const MODE_LABEL: Record<string, string> = { rule: '规则', global: '全局', direct: '直连' };

const snapshot = (clash: ClashClient | null, status: RouterContext['clashStatus']): Promise<ClashSnapshot | null> =>
  clash && status !== 'unconfigured'
    ? Promise.all([clash.version().catch(() => null), clash.configs().catch(() => null), clash.proxies().catch(() => null), clash.connections().catch(() => null)]).then(([version, configs, proxies, connections]) => ({ version, configs, proxies, connections }))
    : Promise.resolve(null);

export function Overview({ dash, ctx, settings }: { dash: DashProps; ctx: RouterContext | null; settings: Settings }) {
  if (!ctx) {
    if (dash.routers.length === 0) return html`<div class="info-box">还没有路由器。到 <a href="#settings">设置</a> 添加一台，或检查默认配置是否可达。</div>`;
    return html`<div>
      <div class="info-box">这里汇总所有已配置路由器的可达性与运行状态；点卡片进入单台总览。</div>
      <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(300px,1fr))">
        ${dash.routers.map((r) => html`<${RouterCard} key=${r.profile.id} state=${r} onSelect=${() => dash.onSelect(r.profile.id)} />`)}
      </div>
    </div>`;
  }
  return html`<${RouterOverview} ctx=${ctx} settings=${settings} />`;
}

function RouterCard({ state, onSelect }: { state: DashProps['routers'][number]; onSelect: () => void }) {
  const { profile, ctx, error } = state;
  const q = useAsync(
    async () => {
      if (!ctx) return null;
      const [board, info, svc, clash] = await Promise.all([
        ctx.caps.system ? ctx.api.board().catch(() => null) : Promise.resolve(null),
        ctx.caps.system ? ctx.api.info().catch(() => null) : Promise.resolve(null),
        ctx.caps.service ? ctx.api.openClashService().catch(() => null) : Promise.resolve(null),
        snapshot(ctx.clash, ctx.clashStatus),
      ]);
      return { board, info, svc, clash };
    },
    [ctx],
    { interval: 15, enabled: Boolean(ctx) },
  );
  const d = q.data;
  const mem = d?.info?.memory;
  return html`<div class="card router-card" role="button" onClick=${onSelect}>
    <div class="row between">
      <div class="row"><${Dot} status=${error ? 'bad' : ctx ? (ctx.clashStatus === 'ok' ? 'ok' : 'warn') : 'warn'} /> <strong>${routerDisplayName(profile)}</strong></div>
      <span class="muted small mono">${profile.baseUrl}</span>
    </div>
    ${error && html`<${ErrorBox} error=${error} />`}
    ${d?.board && html`<div class="small muted mt">${d.board.model} · ${d.board.distribution} ${d.board.version}</div>`}
    <div class="grid mt" style="grid-template-columns:1fr 1fr 1fr">
      <${Stat} label="延迟" value=${ctx ? `${ctx.latencyMs} ms` : '-'} />
      <${Stat} label="运行时间" value=${fmtUptime(d?.info?.uptime)} />
      <${Stat} label="OpenClash" tone=${d?.svc?.running ? 'ok' : 'bad'} value=${d?.svc ? (d.svc.running ? '运行中' : '已停止') : '-'} sub=${d?.clash?.connections ? `${d.clash.connections.connections?.length ?? 0} 条连接` : ''} />
    </div>
    ${mem && html`<div class="mt small muted">内存 ${fmtBytes(mem.total - mem.available)} / ${fmtBytes(mem.total)}<${ProgressBar} value=${percent(mem.total - mem.available, mem.total)} tone=${mem.available < mem.total * 0.1 ? 'bad' : 'ok'} /></div>`}
  </div>`;
}

function RouterOverview({ ctx, settings }: { ctx: RouterContext; settings: Settings }) {
  const { api, caps, clash } = ctx;
  const rates = useSeries<Rate>(60);
  const [expandedGroups, setExpandedGroups] = useState(false);
  const load = useMemo(
    () => async () => {
      const [board, info, cpu, ifaces, ct, leases, svc, clashData] = await Promise.all([
        caps.system ? api.board() : Promise.resolve(null),
        caps.system ? api.info() : Promise.resolve(null),
        caps.luci || caps.file ? api.cpuUsage().catch(() => null) : Promise.resolve(null),
        caps.network ? api.ifaces() : Promise.resolve([]),
        caps.luci
          ? api.conntrackSeries().catch(() => null)
          : caps.file
            ? api.conntrackCount().then((n) => (n > 0 ? [n] : null)).catch(() => null)
            : Promise.resolve(null),
        caps.file ? api.leases().catch(() => []) : Promise.resolve([]),
        caps.service ? api.openClashService().catch(() => null) : Promise.resolve(null),
        snapshot(clash, ctx.clashStatus),
      ]);
      const wanDev = ifaces.find((i) => i.name === 'wan')?.device || ifaces.find((i) => i.name.startsWith('wan') && i.up)?.device || '';
      const lanDev = ifaces.find((i) => i.name === 'lan')?.device || 'br-lan';
      let rate: Rate | null = null;
      if (caps.file && (wanDev || lanDev)) {
        const r = await api.netDevRates(1).catch(() => null);
        if (r) {
          rate = { wanRx: r[wanDev]?.rx ?? 0, wanTx: r[wanDev]?.tx ?? 0, lanRx: r[lanDev]?.rx ?? 0, lanTx: r[lanDev]?.tx ?? 0 };
          rates.push(rate);
        }
      }
      return { board, info, cpu, ifaces, ct, leases, svc, clash: clashData, rate };
    },
    [ctx],
  );
  const q = useAsync(load, [ctx], { interval: settings.prefs.refreshInterval || undefined });
  const d = q.data;
  const mem = d?.info?.memory;
  const storage = d?.info?.storage;
  const proxies = d?.clash?.proxies?.proxies;
  const groups = useMemo(() => (proxies ? Object.values(proxies).filter((p) => Array.isArray(p.all) && p.name !== 'GLOBAL') : []), [proxies]);
  const wan = d?.ifaces.find((i) => i.name === 'wan') ?? d?.ifaces.find((i) => i.name.startsWith('wan'));
  const lan = d?.ifaces.find((i) => i.name === 'lan');
  const mode = d?.clash?.configs?.mode;
  const shownGroups = expandedGroups ? groups : groups.slice(0, 8);
  const setMode = (m: 'rule' | 'global' | 'direct') => void clash?.setMode(m).then(q.refresh, (e) => toast('error', errMsg(e)));

  return html`<div>
    ${ctx.clash && ctx.clashStatus !== 'ok' && html`<div class="warn-box">Clash API 不可用（${ctx.clashStatus === 'auth' ? '密钥不正确' : ctx.clashMessage || '无法连接'}）。可在「设置」中为该路由器手动填写 Clash API 端口与密钥。</div>`}
    ${!caps.system && html`<div class="warn-box">此路由器未授予 root 完整 ubus 权限，只能显示有限信息；DHCP / DNS / 本地规则功能不可用。修复方法见 README「版本兼容」。</div>`}
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}

    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(140px,1fr))">
      <${Stat} label="路由器延迟" tone=${ctx.latencyMs < 300 ? 'ok' : ctx.latencyMs < 1500 ? 'warn' : 'bad'} value="${ctx.latencyMs} ms" sub=${d?.board ? `${d.board.distribution} ${d.board.version}` : ''} />
      <${Stat} label="运行时间" value=${fmtUptime(d?.info?.uptime)} sub=${d?.board ? d.board.model : ''} />
      <${Stat} label="负载 (1/5/15 分)" value=${d?.info?.load ? `${d.info.load.m1} / ${d.info.load.m5} / ${d.info.load.m15}` : '-'} sub=${d?.cpu ? `CPU ${d.cpu}` : ''} />
      <${Stat} label="内存" value=${mem ? `${fmtBytes(mem.total - mem.available)} / ${fmtBytes(mem.total)}` : '-'} sub=${mem ? html`<${ProgressBar} value=${percent(mem.total - mem.available, mem.total)} tone=${mem.available < mem.total * 0.1 ? 'bad' : 'ok'} />` : ''} />
      <${Stat} label="根文件系统 (/)" value=${storage ? `${fmtBytes((storage.total - storage.free) * 1024)} / ${fmtBytes(storage.total * 1024)}` : '-'} sub=${storage ? html`<${ProgressBar} value=${percent(storage.total - storage.free, storage.total)} tone=${storage.free < storage.total * 0.15 ? 'warn' : 'ok'} />` : ''} />
      <${Stat} label="OpenClash" tone=${d?.svc?.running ? 'ok' : 'bad'} value=${d?.svc ? (d.svc.running ? '运行中' : '已停止') : caps.service ? '-' : '未知'} sub=${d?.clash?.version ? `mihomo ${d.clash.version.meta ? 'Meta ' : ''}${d.clash.version.version}` : ctx.ocUci ? ctx.ocUci.enMode : ''} />
      <${Stat} label="Clash 连接" value=${d?.clash?.connections ? `${d.clash.connections.connections?.length ?? 0}` : '-'} sub=${d?.clash?.connections ? `↓ ${fmtBytes(d.clash.connections.downloadTotal)} · ↑ ${fmtBytes(d.clash.connections.uploadTotal)}` : ''} />
      <${Stat} label="系统连接跟踪" value=${d?.ct?.at(-1) ?? '-'} sub=${d?.ct && d.ct.length > 1 ? html`<${Sparkline} values=${d.ct} height=${28} />` : ''} />
      <${Stat} label="DHCP 租约" value=${d ? `${d.leases.length}` : '-'} sub=${html`<a href="#dhcp">静态绑定 →</a>`} />
      <${Stat} label="DNS 记录" value=${html`<a href="#dns">查看 →</a>`} sub=${html`<a href="#clash">OpenClash 规则 →</a>`} />
      ${settings.panels.length > 0 && html`<${Stat} label="1Panel 网站" value=${html`<a href="#onepanel">${settings.panels.length} 个面板 →</a>`} sub="反向代理 / HTTPS 证书" />`}
    </div>

    <div class="grid mt" style="grid-template-columns:repeat(auto-fit,minmax(320px,1fr))">
      <${Card} title="网络质量" subtitle=${wan ? `WAN ${wan.up ? '已连接' : '未连接'} · ${wan.ipv4.join(' / ') || '无 IPv4'}${wan.ipv6.length ? ` · ${wan.ipv6[0]}` : ''}` : 'WAN 状态'}>
        <dl class="kv">
          <dt>WAN</dt><dd class="mono">${wan ? `${wan.name} (${wan.proto}) ${wan.ipv4.join(', ')}` : '-'}</dd>
          <dt>LAN</dt><dd class="mono">${lan ? lan.ipv4.join(', ') : '-'}</dd>
          <dt>WAN 速率</dt><dd>${d?.rate ? `↓ ${fmtRate(d.rate.wanRx)} · ↑ ${fmtRate(d.rate.wanTx)}` : caps.file ? '采样中…' : '不可用'}</dd>
          <dt>LAN 速率</dt><dd>${d?.rate ? `↓ ${fmtRate(d.rate.lanRx)} · ↑ ${fmtRate(d.rate.lanTx)}` : caps.file ? '采样中…' : '不可用'}</dd>
        </dl>
        ${rates.series.length > 1 && html`<div class="mt small muted">WAN ↓ / ↑ 速率 (B/s)<${Sparkline} values=${rates.series.map((s) => s.wanRx)} height=${40} /><${Sparkline} values=${rates.series.map((s) => s.wanTx)} height=${40} color="var(--warn)" /></div>`}
        <div class="row mt small">
          <span class="muted">DHCP 租约：${d?.leases.length ?? 0} 个</span>
          ${d?.leases.slice(0, 12).map((l) => html`<span key=${l.ip} class="badge" title=${`${l.host ?? ''} ${l.mac}`}>${l.host ?? l.ip}</span>`)}
          ${(d?.leases.length ?? 0) > 12 ? html`<span class="muted">+${(d?.leases.length ?? 0) - 12}</span>` : ''}
        </div>
      </${Card}>
      <${Card} title="路由走向（Clash 策略组当前选择）" subtitle=${mode ? `模式：${MODE_LABEL[mode] ?? mode}${ctx.ocUci ? ` · ${ctx.ocUci.enMode} / ${ctx.ocUci.operationMode}` : ''}` : 'Clash API 未连接'} actions=${html`<${Btn} size="sm" kind="ghost" onClick=${() => (location.hash = 'clash')}>管理</${Btn}>`}>
        ${mode && html`<div class="row mb small"><span class="muted">切换模式：</span><div class="seg">${(['rule', 'global', 'direct'] as const).map((m) => html`<button key=${m} class=${mode === m ? 'active' : ''} onClick=${() => setMode(m)}>${MODE_LABEL[m]}</button>`)}</div></div>`}
        ${groups.length === 0 ? html`<div class="muted small">${d ? '未读取到策略组' : '加载中…'}</div>` : html`<div class="group-list">${shownGroups.map((g) => html`<div key=${g.name} class="group-item"><div class="name ellipsis" title=${g.name}><span class="ellipsis">${g.name}</span> <span class="badge">${g.type === 'URLTest' ? '自动' : g.type}</span></div><div class="small ellipsis" title=${proxies && resolveChain(proxies, g.name).join(' → ')}>${g.now ?? '-'}</div></div>`)}</div>`}
        ${groups.length > 8 && html`<${Btn} size="sm" kind="ghost" onClick=${() => setExpandedGroups((v) => !v)}>${expandedGroups ? '收起' : `展开全部 ${groups.length} 个策略组`}</${Btn}>`}
      </${Card}>
    </div>

    <${Card} title="当前活动连接（Clash）" subtitle=${clash ? '每 5 秒刷新' : 'Clash API 未连接'}>
      <${ConnectionsTable} clash=${clash && ctx.clashStatus === 'ok' ? clash : null} limit=${40} />
    </${Card}>
  </div>`;
}
