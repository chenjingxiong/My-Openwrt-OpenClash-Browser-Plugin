// 首页：全部路由器卡片 + 单台路由器的内网总览（运行情况 / 网络质量 / 路由走向 / 活动连接）。
import { html } from 'htm/preact';
import { useMemo, useState } from 'preact/hooks';
import type { ClashClient, ClashConfigs, ClashConnections, ClashProxies, ClashVersion } from '../../lib/clash/client';
import { resolveChain } from '../../lib/clash/rules';
import type { RouterContext } from '../../lib/router';
import { hostDisplayName, panelApiKey, routerDisplayName, type Settings } from '../../lib/settings';
import { connectPanel, type OnePanelClient } from '../../lib/onepanel/client';
import { deployProxySite, normalizeProxyTarget, pickCertificate, PROXY_NAME_RE, sanitizeAlias, type HttpsPlan } from '../../lib/onepanel/site';
import { errMsg, fmtBytes, fmtRate, fmtUptime, isIPv4, isValidHostname, isValidMac, percent } from '../../lib/util';
import type { DashProps } from '../dashboard';
import { Btn, Card, Dot, ErrorBox, Field, ProgressBar, Sparkline, Spinner, Stat, type InputEvent, type SelectEvent } from '../components';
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
  const routerChoices = dash.routers.filter((r) => r.ctx).map((r) => ({ id: r.profile.id, label: routerDisplayName(r.profile), ctx: r.ctx! }));
  return html`<${RouterOverview} ctx=${ctx} settings=${settings} routers=${routerChoices} currentId=${ctx.profile.id} />`;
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

function RouterOverview({ ctx, settings, routers, currentId }: { ctx: RouterContext; settings: Settings; routers: RouterChoice[]; currentId: string }) {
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

    <div class="mt"><${AddServer} routers=${routers} currentId=${currentId} settings=${settings} /></div>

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

// ---------- 增加服务器（DHCP 静态绑定 + DNS 精确解析 + 1Panel 反向代理 一站式） ----------
const CERT_NONE = '';
const CERT_AUTO = 'auto';
const HOST_ONLY = (h: string) => h.split(/[:/]/)[0]?.trim().toLowerCase() ?? '';
type RouterChoice = { id: string; label: string; ctx: RouterContext };

type StepResult = { label: string; level: 'ok' | 'skip' | 'bad'; message: string };
type AddPanelMeta = {
  id: string;
  label: string;
  client: OnePanelClient | null;
  groups: { id: number; isDefault?: boolean }[];
  certificates: { id: number; hasPem: boolean; primaryDomain: string; domains: string }[];
  sites: { primaryDomain: string }[];
  error: string | null;
};

function AddServer({ routers, currentId, settings }: { routers: RouterChoice[]; currentId: string; settings: Settings }) {
  const [routerId, setRouterId] = useState(currentId);
  const [picked, setPicked] = useState<string[]>(settings.panels.map((p) => p.id));
  const sel = routers.find((r) => r.id === routerId) ?? routers[0];
  const selUci = Boolean(sel && sel.ctx.caps.dhcp && sel.ctx.caps.exec);
  const pickedPanels = settings.panels.filter((p) => picked.includes(p.id));
  const [name, setName] = useState('');
  const [ip, setIp] = useState('');
  const [mac, setMac] = useState('');
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState('');
  const [withDhcp, setWithDhcp] = useState(true);
  const [withDns, setWithDns] = useState(true);
  const [withPanel, setWithPanel] = useState(settings.panels.length > 0);
  const [certChoice, setCertChoice] = useState(CERT_AUTO);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<StepResult[] | null>(null);

  const panelKey = settings.panels.map((p) => p.id).join('|');
  const panelQ = useAsync(
    () =>
      Promise.all(
        settings.panels.map(async (p): Promise<AddPanelMeta> => {
          const label = hostDisplayName(p.name, p.baseUrl);
          try {
            const client = await connectPanel(p.baseUrl, await panelApiKey(settings, p));
            const [groups, certificates, sites] = await Promise.all([client.groups(), client.certificates(), client.listWebsites()]);
            return { id: p.id, label, client, groups, certificates: certificates.map((c) => ({ id: c.id, hasPem: c.hasPem, primaryDomain: c.primaryDomain, domains: c.domains })), sites, error: null };
          } catch (e) {
            return { id: p.id, label, client: null, groups: [], certificates: [], sites: [], error: errMsg(e) };
          }
        }),
      ),
    [panelKey],
    { enabled: withPanel && settings.panels.length > 0 },
  );
  const metas = panelQ.data ?? [];
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const pickedMetas = metas.filter((m) => picked.includes(m.id));

  const ipTrim = ip.trim();
  const ipValid = isIPv4(ipTrim);
  const macs = mac.split(/[\s,;]+/).map((m) => m.trim().toLowerCase()).filter(Boolean);
  const macOk = macs.length > 0 && macs.every(isValidMac);
  const d = domain.trim().toLowerCase();
  const domainValid = isValidHostname(d);
  const portNum = Number(port.trim());
  const portOk = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  const proxy = ipValid && portOk ? normalizeProxyTarget(`${ipTrim}:${portNum}`) : null;
  const alias = domainValid ? sanitizeAlias(d) : '';
  const aliasOk = alias !== '' && PROXY_NAME_RE.test(alias);
  const needDomain = withDns || withPanel;
  const dupDomain = domainValid ? pickedMetas.filter((m) => m.sites.some((w) => HOST_ONLY(w.primaryDomain) === d)) : [];
  const groupIdFor = (m: AddPanelMeta): number => Number((m.groups.find((g) => g.isDefault) ?? m.groups[0])?.id ?? 0);
  // HTTPS 自动推断：不选证书仅 HTTP；「自动」按域名匹配各面板已有证书；指定证书则仅该面板启用 HTTPS，其余跳过。
  const planFor = (m: AddPanelMeta): { plan: HttpsPlan; skip: string | null } => {
    if (certChoice === CERT_NONE) return { plan: { mode: 'none' }, skip: null };
    const [pid, cid] = certChoice.split(':');
    const cert = certChoice === CERT_AUTO ? pickCertificate(m.certificates, d) : pid === m.id ? m.certificates.find((c) => String(c.id) === cid) : undefined;
    return cert?.hasPem
      ? { plan: { mode: 'existing', websiteSSLId: cert.id, httpConfig: 'HTTPToHTTPS' }, skip: null }
      : { plan: { mode: 'none' }, skip: certChoice === CERT_AUTO ? '没有覆盖该域名的证书' : '未指定该面板的证书' };
  };
  const stepsOn = [withDhcp && selUci, withDns && selUci, withPanel && pickedPanels.length > 0].filter(Boolean).length;
  const missing = [
    !ipValid ? '有效内网 IP' : '',
    withDhcp && selUci && !macOk ? 'MAC 地址' : '',
    needDomain && (!domainValid || !aliasOk) ? '合法域名' : '',
    withPanel && pickedPanels.length > 0 && !portOk ? '有效 Web 端口' : '',
  ].filter(Boolean);
  const canSubmit = !running && stepsOn > 0 && missing.length === 0;

  const run = async () => {
    if (!canSubmit) return;
    setRunning(true);
    setResults([]);
    const out: StepResult[] = [];
    let uciChanged = false;
    if (withDhcp && selUci && ipValid && macOk && sel) {
      try {
        await sel.ctx.api.addHost(name.trim() || null, macs, ipTrim);
        uciChanged = true;
        out.push({ label: 'DHCP 静态绑定', level: 'ok', message: `${name.trim() || ipTrim} 固定为 ${ipTrim}` });
      } catch (e) {
        out.push({ label: 'DHCP 静态绑定', level: 'bad', message: errMsg(e) });
      }
    }
    if (withDns && selUci && domainValid && ipValid && sel) {
      try {
        await sel.ctx.api.addDomain(d, ipTrim);
        uciChanged = true;
        out.push({ label: 'DNS 精确解析', level: 'ok', message: `${d} → ${ipTrim}` });
      } catch (e) {
        out.push({ label: 'DNS 精确解析', level: 'bad', message: errMsg(e) });
      }
    }
    if (uciChanged && sel) {
      try {
        await sel.ctx.api.applyDhcpDns();
        out.push({ label: 'dnsmasq', level: 'ok', message: '已提交并重载' });
      } catch (e) {
        out.push({ label: 'dnsmasq', level: 'bad', message: `重载失败：${errMsg(e)}` });
      }
    }
    if (withPanel) {
      if (settings.panels.length === 0) {
        out.push({ label: '1Panel 反向代理', level: 'skip', message: '尚未配置 1Panel 面板，可到「设置」添加' });
      } else if (pickedPanels.length === 0) {
        out.push({ label: '1Panel 反向代理', level: 'skip', message: '未选择任何 1Panel 面板' });
      } else if (domainValid && aliasOk && proxy) {
        for (const p of pickedPanels) {
          const label = hostDisplayName(p.name, p.baseUrl);
          const m = metaById.get(p.id);
          if (!m || m.error || !m.client || groupIdFor(m) === 0) {
            out.push({ label, level: 'skip', message: m?.error ? `连接失败：${m.error}` : '没有可用的网站分组' });
            continue;
          }
          if (m.sites.some((w) => HOST_ONLY(w.primaryDomain) === d)) {
            out.push({ label, level: 'skip', message: '已存在该域名的网站' });
            continue;
          }
          const { plan, skip } = planFor(m);
          if (skip) {
            out.push({ label, level: 'skip', message: skip });
            continue;
          }
          try {
            const res = await deployProxySite(m.client, { primaryDomain: d, alias, otherDomains: [], listenPort: 0, proxy, groupId: groupIdFor(m), remark: '', https: plan });
            out.push({ label, level: 'ok', message: plan.mode === 'existing' ? `已创建并启用 HTTPS：${res.url}` : `已创建（仅 HTTP）：${res.url}` });
          } catch (e) {
            out.push({ label, level: 'bad', message: errMsg(e) });
          }
        }
      } else {
        out.push({ label: '1Panel 反向代理', level: 'skip', message: '域名 / IP / 端口未填写完整' });
      }
    }
    setResults(out);
    setRunning(false);
    const okCount = out.filter((r) => r.level === 'ok').length;
    toast(okCount > 0 ? 'ok' : 'error', okCount > 0 ? `服务器添加完成（${okCount} 步成功）` : '没有成功的步骤，请检查上方结果');
  };

  const toggle = (set: (v: boolean) => void) => (e: InputEvent) => set((e.currentTarget as HTMLInputElement).checked);
  const togglePick = (id: string) => setPicked((v) => (v.includes(id) ? v.filter((x) => x !== id) : [...v, id]));

  return html`<${Card} title="增加服务器" subtitle="选择目标路由器与 1Panel 面板，DHCP 固定 IP、DNS 精确解析、反向代理一次提交（HTTPS 由所选证书自动推断）">
    ${sel && !selUci && html`<div class="warn-box">「${sel.label}」未授予 root 完整 ubus 权限，无法添加 DHCP 静态绑定与 DNS 记录；修复方法见 README「版本兼容」。</div>`}
    ${routers.length === 0 && html`<div class="warn-box">当前没有已连接的路由器，DHCP / DNS 步骤不可用。</div>`}
    ${sel && routers.length > 0 && html`<div class="row mb small">
      <span class="muted">目标路由器：</span>
      ${routers.map((r) => html`<button key=${r.id} class=${`chip ${r.id === sel.id ? 'active' : ''}`} disabled=${running} onClick=${() => setRouterId(r.id)}>${r.id === sel.id ? '✓ ' : ''}${r.label}</button>`)}
    </div>`}
    ${withPanel && settings.panels.length > 0 && html`<div class="row mb small">
      <span class="muted">目标 1Panel 面板：</span>
      ${settings.panels.map((p) => html`<button key=${p.id} class=${`chip ${picked.includes(p.id) ? 'active' : ''}`} disabled=${running} onClick=${() => togglePick(p.id)}>${picked.includes(p.id) ? '✓ ' : ''}${hostDisplayName(p.name, p.baseUrl)}</button>`)}
      <button class="chip" disabled=${running} onClick=${() => setPicked(settings.panels.map((p) => p.id))}>全选</button>
      <button class="chip" disabled=${running} onClick=${() => setPicked([])}>清空</button>
    </div>`}
    <div class="row mb small">
      <label><input type="checkbox" checked=${withDhcp} disabled=${running || !selUci} onChange=${toggle(setWithDhcp)} /> DHCP 静态绑定（固定 IP）</label>
      <label><input type="checkbox" checked=${withDns} disabled=${running || !selUci} onChange=${toggle(setWithDns)} /> DNS 精确解析</label>
      <label><input type="checkbox" checked=${withPanel} disabled=${running} onChange=${toggle(setWithPanel)} /> 1Panel 反向代理${settings.panels.length > 0 ? `（${settings.panels.length} 个面板）` : ''}</label>
    </div>
    <div class="form-grid">
      ${withDhcp && selUci && html`<${Field} label="服务器名称（可留空）" hint="DHCP 静态绑定备注，也会显示在租约列表">
        <input class="mono" value=${name} placeholder="nas" onInput=${(e: InputEvent) => setName(e.currentTarget.value)} />
      </${Field}>`}
      <${Field} label="内网 IP" hint=${ip && !ipValid ? '请输入有效 IPv4' : 'DHCP 固定 IP 与 DNS 记录的指向'}>
        <input class="mono" value=${ip} placeholder="192.168.1.100" onInput=${(e: InputEvent) => setIp(e.currentTarget.value)} />
      </${Field}>
      ${withDhcp && selUci && html`<${Field} label="MAC 地址（多个用逗号分隔）" hint=${mac && !macOk ? 'MAC 格式应为 aa:bb:cc:dd:ee:ff' : '按 MAC 固定分配上面的 IP'}>
        <input class="mono" value=${mac} placeholder="00:50:56:bf:16:78" onInput=${(e: InputEvent) => setMac(e.currentTarget.value)} />
      </${Field}>`}
      ${needDomain && html`<${Field} label="域名（DNS 与反代共用）" hint=${domain && !domainValid ? '需为合法主机名（不能带路径或泛域名）' : dupDomain.length > 0 ? `${dupDomain.map((m) => m.label).join('、')} 已存在该域名，将在这些面板跳过` : '如 nas.example.com，将解析到上面的内网 IP'}>
        <input class="mono" value=${domain} placeholder="nas.example.com" onInput=${(e: InputEvent) => setDomain(e.currentTarget.value)} />
      </${Field}>`}
      ${withPanel && html`<${Field} label="Web 端口（转发目标）" hint=${port && !portOk ? '端口范围 1–65535' : `转发到 ${ipTrim || '内网 IP'}:${port || '端口'}`}>
        <input class="mono" value=${port} placeholder="5000" onInput=${(e: InputEvent) => setPort(e.currentTarget.value)} />
      </${Field}>`}
      ${withPanel && settings.panels.length > 0 && html`<${Field} label="证书（决定是否启用 HTTPS）" hint=${certChoice === CERT_NONE ? '不启用 HTTPS，仅 HTTP 访问' : certChoice === CERT_AUTO ? '按域名自动匹配各面板已有证书，无匹配证书的面板将跳过' : '仅所选证书所在面板启用 HTTPS，其余面板跳过'}>
        <select value=${certChoice} onChange=${(e: SelectEvent) => setCertChoice(e.currentTarget.value)}>
          <option value=${CERT_NONE}>不使用证书（仅 HTTP）</option>
          <option value=${CERT_AUTO}>自动匹配面板已有证书（按域名）</option>
          ${pickedMetas.flatMap((m) => m.certificates.filter((c) => c.hasPem).map((c) => html`<option key=${`${m.id}:${c.id}`} value=${`${m.id}:${c.id}`}>指定证书：${m.label} · ${c.primaryDomain}</option>`))}
        </select>
      </${Field}>`}
    </div>
    <div class="row mt">
      <${Btn} kind="primary" disabled=${!canSubmit} onClick=${() => void run()}>${running ? html`<${Spinner} />` : stepsOn > 0 ? `添加（${stepsOn} 步）` : '请至少选择一个步骤'}</${Btn}>
      ${panelQ.loading && html`<${Spinner} />`}
      ${!running && !canSubmit && stepsOn > 0 && missing.length > 0 && html`<span class="muted small">还需填写：${missing.join('、')}</span>`}
    </div>
    ${results && results.length > 0 && html`<div class="mt small">
      ${results.map((r, i) => html`<div key=${i}><span class=${r.level === 'ok' ? 'tone-ok' : r.level === 'skip' ? 'tone-warn' : 'tone-bad'}>${r.label}：${r.level === 'ok' ? '成功' : r.level === 'skip' ? '跳过' : '失败'}</span> <span class="muted">${r.message}</span></div>`)}
    </div>`}
  </${Card}>`;
}
