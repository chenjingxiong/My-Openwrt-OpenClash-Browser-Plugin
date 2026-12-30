// 总览页（dashboard.html）外壳：侧栏导航 + 路由器选择 + 视图切换。
import { html } from 'htm/preact';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { connectRouter, type RouterContext } from '../lib/router';
import { activeRouter, routerDisplayName, type Settings } from '../lib/settings';
import { APP_VERSION } from '../lib/defaults';
import { errMsg } from '../lib/util';
import { ErrorBox, Spinner, ToastHost, type SelectEvent } from './components';
import { useAsync, useSettingsState, useTheme, type SettingsState } from './hooks';
import { Overview } from './views/Overview';
import { DhcpView } from './views/Dhcp';
import { DnsView } from './views/Dns';
import { ClashView } from './views/Clash';
import { OnePanelView } from './views/OnePanel';
import { SettingsView } from './views/Settings';

export type View = 'overview' | 'dhcp' | 'dns' | 'clash' | 'onepanel' | 'settings';

export interface RouterState {
  profile: Settings['routers'][number];
  ctx: RouterContext | null;
  error: string | null;
}

export interface DashProps {
  settings: Settings;
  update: SettingsState['update'];
  routers: RouterState[];
  selected: RouterState | null;
  onSelect: (id: string | null) => void;
  reload: () => void;
  view: View;
  setView: (v: View) => void;
}

const NAV: { id: View; label: string; ico: string }[] = [
  { id: 'overview', label: '总览', ico: '◉' },
  { id: 'dhcp', label: 'DHCP 静态绑定', ico: '⇄' },
  { id: 'dns', label: 'DNS 解析', ico: '⊞' },
  { id: 'clash', label: 'OpenClash', ico: '⚑' },
  { id: 'onepanel', label: '1Panel 网站', ico: '▤' },
  { id: 'settings', label: '设置', ico: '⚙' },
];

const viewFromHash = (): View => (NAV.find((n) => `#${n.id}` === location.hash)?.id ?? 'overview');

export function Dashboard() {
  const { settings, error, update } = useSettingsState();
  useTheme(settings?.prefs.theme ?? 'auto');
  const [view, setViewState] = useState<View>(viewFromHash);
  const [reloadSeq, bump] = useState(0);
  useEffect(() => {
    const onHash = () => setViewState(viewFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const setView = useCallback((v: View) => {
    location.hash = v;
    setViewState(v);
  }, []);

  const routersKey = settings ? settings.routers.map((r) => `${r.id}:${r.baseUrl}:${r.username}:${r.passwordEnc}:${r.clashPort}:${r.clashSecretEnc}`).join('|') : '';
  const loadRouters = useCallback(async () => {
    if (!settings) return [];
    return Promise.all(
      settings.routers.map(async (profile): Promise<RouterState> => {
        try {
          return { profile, ctx: await connectRouter(profile, settings), error: null };
        } catch (e) {
          return { profile, ctx: null, error: errMsg(e) };
        }
      }),
    );
  }, [routersKey, reloadSeq]);
  const routersQ = useAsync(loadRouters, [routersKey, reloadSeq]);

  const routers = routersQ.data ?? [];
  const selectedId = settings ? activeRouter(settings)?.id : undefined;
  const selected = useMemo(() => routers.find((r) => r.profile.id === selectedId) ?? null, [routers, selectedId]);
  const onSelect = useCallback(
    (id: string | null) => {
      if (!settings) return;
      if (id === null) {
        history.replaceState(null, '', '#overview');
        setViewState('overview');
        return;
      }
      void update((s) => ({ ...s, activeRouterId: id }));
    },
    [settings, update],
  );

  if (error) return html`<div class="main"><${ErrorBox} error=${error} /></div>`;
  if (!settings) return html`<div class="main"><${Spinner} /> 正在加载设置…</div>`;

  const viewProps = { ctx: selected?.ctx ?? null, settings, dash: { settings, update, routers, selected, onSelect, reload: () => bump((n) => n + 1), view, setView } satisfies DashProps };

  return html`<div class="shell">
    <nav class="sidebar">
      <div class="brand"><img src="icons/icon-32.png" alt="" /><span>OpenWrt 助手</span><span class="ver">v${APP_VERSION}</span></div>
      ${NAV.map((n) => html`<a key=${n.id} class=${`nav-item ${view === n.id ? 'active' : ''}`} href=${`#${n.id}`} onClick=${(e: Event) => { e.preventDefault(); setView(n.id); }}><span class="ico">${n.ico}</span><span>${n.label}</span></a>`)}
      <div class="spacer"></div>
      <button class="nav-item" onClick=${() => routersQ.refresh()} title="重新连接全部路由器"><span class="ico">↻</span><span>重新连接</span></button>
    </nav>
    <main class="main">
      <div class="topbar">
        <h2>${NAV.find((n) => n.id === view)?.label}</h2>
        <select class="select-router" value=${selectedId ?? ''} onChange=${(e: SelectEvent) => onSelect((e.currentTarget as HTMLSelectElement).value || null)} title="切换路由器">
          <option value="">① 全部路由器（${routers.length}）</option>
          ${routers.map((r) => html`<option key=${r.profile.id} value=${r.profile.id}>${r.ctx ? '●' : r.error ? '✕' : '…'} ${routerDisplayName(r.profile)}</option>`)}
        </select>
        ${selected?.ctx && html`<span class="muted small">${selected.ctx.caps.system ? `${selected.profile.baseUrl} · 延迟 ${selected.ctx.latencyMs} ms` : selected.profile.baseUrl}</span>`}
        ${selected?.ctx && html`<${CapSummary} caps=${selected.ctx.caps} />`}
      </div>
      ${routersQ.error && html`<${ErrorBox} error=${routersQ.error} onRetry=${routersQ.refresh} />`}
      ${view === 'overview' ? html`<${Overview} ...${viewProps} />` : null}
      ${view === 'dhcp' && selected && html`<${DhcpView} ctx=${selected.ctx} error=${selected.error} settings=${settings} routers=${routers} />`}
      ${view === 'dns' && selected && html`<${DnsView} ctx=${selected.ctx} error=${selected.error} settings=${settings} routers=${routers} />`}
      ${view === 'clash' && selected && html`<${ClashView} ctx=${selected.ctx} error=${selected.error} settings=${settings} reloadRouter=${viewProps.dash.reload} />`}
      ${view === 'onepanel' && html`<${OnePanelView} dash=${viewProps.dash} />`}
      ${view === 'settings' && html`<${SettingsView} dash=${viewProps.dash} />`}
      ${view !== 'overview' && view !== 'settings' && view !== 'onepanel' && !selected && html`<div class="info-box">请先在右上角选择一台路由器，或在「设置」中添加。</div>`}
    </main>
    <${ToastHost} />
  </div>`;
}

const CAP_LABELS: { key: keyof RouterContext['caps']; label: string }[] = [
  { key: 'dhcp', label: 'DHCP/DNS' },
  { key: 'file', label: '文件' },
  { key: 'exec', label: '执行' },
  { key: 'luci', label: '状态' },
];

function CapSummary({ caps }: { caps: RouterContext['caps'] }) {
  // 无 rpcd-mod-luci 时只要有 file 权限，CPU 与 conntrack 会回退读取 /proc，不视为受限
  const missing = CAP_LABELS.filter((c) => (c.key === 'luci' ? !caps.luci && !caps.file : !caps[c.key]));
  if (missing.length === 0) return html`<span class="badge badge-ok" title=${caps.luci ? 'root 完整权限' : '已启用完整管理（CPU/连接数由 /proc 读取）'}>权限完整</span>`;
  return html`<span class="badge badge-warn" title=${`缺少：${missing.map((m) => m.label).join('、')}。请在路由器 /etc/config/rpcd 或 acl.d 配置对应权限（见 README「兼容性说明」）`}>权限受限：缺 ${missing.map((m) => m.label).join('、')}</span>`;
}
