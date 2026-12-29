// 浏览器工具栏弹窗：为当前站点快捷添加 OpenClash 规则，并实时发现当前网页是否为未纳管的 1Panel 面板。
import { html } from 'htm/preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { APP_VERSION } from '../lib/defaults';
import { connectPanel } from '../lib/onepanel/client';
import { detectOnePanel, findMatchingPanel, originFromUrl, type DiscoveredOnePanel } from '../lib/onepanel/discover';
import { connectRouter, type RouterContext } from '../lib/router';
import { activeRouter, normalizeBaseUrl, routerDisplayName, withPanel } from '../lib/settings';
import { errMsg, hostFromUrl } from '../lib/util';
import { Badge, Btn, Dot, ErrorBox, Field, Spinner, ToastHost, type InputEvent, type SelectEvent } from './components';
import { toast, useAsync, useSettingsState, useTheme } from './hooks';
import { QuickRule } from './views/QuickRule';

export interface PopupProps {
  /** quick.html：由右键菜单打开，host 来自查询参数 */
  host?: string | null;
}

export function Popup({ host: forcedHost }: PopupProps) {
  const { settings, update } = useSettingsState();
  useTheme(settings?.prefs.theme ?? 'auto');
  const [tabUrl, setTabUrl] = useState<string | null>(null);
  const [tabHost, setTabHost] = useState<string | null>(forcedHost ?? null);
  useEffect(() => {
    if (forcedHost) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const url = tabs[0]?.url ?? '';
      setTabUrl(url);
      setTabHost(hostFromUrl(url));
    });
  }, [forcedHost]);

  const profile = settings ? activeRouter(settings) : undefined;
  const ctxQ = useAsync(() => connectRouter(profile!, settings!), [profile?.id, settings?.key.k], { enabled: Boolean(profile && settings) });
  const onSelect = useCallback((id: string) => void update((s) => ({ ...s, activeRouterId: id })), [update]);
  const openDashboard = (hash: string) => chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') + hash });

  const ctx: RouterContext | null = ctxQ.data ?? null;
  const host = tabHost;
  return html`<div class="popup-wrap">
    <div class="popup-head">
      <h1><img src="icons/icon-32.png" alt="" />OpenWrt 助手</h1>
      <span class="muted small">v${APP_VERSION}</span>
    </div>
    ${!forcedHost && settings && tabUrl && html`<${OnePanelDiscoverCard} tabUrl=${tabUrl} settings=${settings} update=${update} onOpenOnePanel=${() => openDashboard('#onepanel')} />`}
    ${settings && settings.routers.length > 0 && html`<div class="row">
      <select class="grow" value=${profile?.id ?? ''} onChange=${(e: SelectEvent) => onSelect(e.currentTarget.value)}>
        ${settings.routers.map((r) => html`<option key=${r.id} value=${r.id}>${routerDisplayName(r)}</option>`)}
      </select>
      ${ctx && html`<${Dot} status=${ctx.caps.system ? 'ok' : 'warn'} title=${ctx.caps.system ? `已连接 · ${ctx.latencyMs} ms` : '权限受限'} />`}
      ${ctx && html`<span class=${`badge ${ctx.clashStatus === 'ok' ? 'badge-ok' : ctx.clashStatus === 'auth' ? 'badge-bad' : 'badge-warn'}`}>${ctx.clashStatus === 'ok' ? 'Clash' : ctx.clashStatus === 'auth' ? 'Clash 密钥错误' : 'Clash 不可达'}</span>`}
    </div>`}
    ${!settings && html`<div class="muted small">加载设置…</div>`}
    ${settings && settings.routers.length === 0 && html`<div class="info-box">还没有路由器。<${Btn} size="sm" onClick=${() => openDashboard('#settings')}>去设置</${Btn}></div>`}
    ${ctxQ.error && profile && html`<${ErrorBox} error=${`无法连接 ${routerDisplayName(profile)}：${errMsg(ctxQ.error)}`} onRetry=${ctxQ.refresh} />`}
    <div class="popup-section">
      <h4>当前站点</h4>
      ${host ? html`<div class="mono">${host}</div>` : html`<div class="muted small">${tabHost === null ? '检测中…' : '当前页面不是 http/https 站点，可在下方手动输入'}</div>`}
      ${ctx && html`<${QuickRule} ctx=${ctx} settings=${settings!} host=${host} lockHost=${Boolean(forcedHost)} compact />`}
    </div>
    <div class="popup-footer">
      <${Btn} size="sm" kind="ghost" onClick=${() => openDashboard('#overview')}>打开内网总览</${Btn}>
      <${Btn} size="sm" kind="ghost" onClick=${() => openDashboard('#onepanel')}>1Panel 网站</${Btn}>
      <${Btn} size="sm" kind="ghost" onClick=${() => openDashboard('#settings')}>设置</${Btn}>
    </div>
    <${ToastHost} />
  </div>`;
}

function OnePanelDiscoverCard({
  tabUrl,
  settings,
  update,
  onOpenOnePanel,
}: {
  tabUrl: string;
  settings: NonNullable<ReturnType<typeof useSettingsState>['settings']>;
  update: ReturnType<typeof useSettingsState>['update'];
  onOpenOnePanel: () => void;
}) {
  const origin = originFromUrl(tabUrl);
  const existing = origin ? findMatchingPanel(settings.panels, origin) : undefined;
  const [dismissed, setDismissed] = useState(false);
  const [found, setFound] = useState<DiscoveredOnePanel | null>(null);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [added, setAdded] = useState(false);

  useEffect(() => {
    setFound(null);
    setMsg(null);
    setAdded(false);
    setDismissed(false);
    if (!origin || existing) return;
    let alive = true;
    void detectOnePanel(origin).then((res) => {
      if (!alive || !res) return;
      setFound(res);
      setName(res.panelName || new URL(res.baseUrl).hostname);
      setBaseUrl(res.baseUrl);
      setApiKey(res.apiKey);
    });
    return () => {
      alive = false;
    };
  }, [origin, existing?.id]);

  if (existing && !added) {
    return html`<div class="info-box" style="margin:0;align-items:center;justify-content:space-between">
      <span>当前网页是已纳管的 1Panel：<strong>${existing.name}</strong></span>
      <${Btn} size="sm" kind="ghost" onClick=${onOpenOnePanel}>管理网站</${Btn}>
    </div>`;
  }
  if (!found || dismissed) return null;

  const submit = async () => {
    const cleanUrl = normalizeBaseUrl(baseUrl);
    const cleanKey = apiKey.trim();
    if (!cleanUrl) return setMsg({ ok: false, text: '请填写面板地址' });
    if (!cleanKey) return setMsg({ ok: false, text: '请填写 API Key（可在登录面板后重开弹窗自动获取）' });
    setBusy(true);
    setMsg(null);
    try {
      const client = await connectPanel(cleanUrl, cleanKey);
      const total = await client.ping();
      await update((s) => withPanel(s, { id: null, name: name.trim() || new URL(cleanUrl).hostname, baseUrl: cleanUrl, apiKey: cleanKey }));
      setAdded(true);
      setMsg({ ok: true, text: `已加入管理（/api/${client.version} · ${total} 个网站）` });
      toast('ok', '已添加 1Panel 面板');
    } catch (e) {
      setMsg({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };

  const hint = found.apiKey
    ? found.apiEnabled === false
      ? '已自动获取 API Key，但面板「API 接口」未开启；请先在 1Panel 开启后再加入'
      : '已从当前登录会话自动获取 API Key，点击即可测试并加入管理'
    : found.loggedIn
      ? '已登录该面板，但未直接返回 API Key；请在「面板设置 → API」复制后粘贴'
      : '当前未登录该面板：可先在此标签页登录后重新点击插件图标自动获取 Key，或直接粘贴';

  return html`<div class="popup-section">
    <div class="row between mb">
      <div class="row" style="gap:6px">
        <strong class="small">发现 1Panel 面板</strong>
        <${Badge} tone="info">/api/${found.version}</${Badge}>
        ${!added && html`<${Badge} tone="warn">未纳管</${Badge}>`}
        ${added && html`<${Badge} tone="ok">已加入</${Badge}>`}
      </div>
      ${!added && html`<${Btn} size="sm" kind="ghost" onClick=${() => setDismissed(true)}>忽略</${Btn}>`}
    </div>
    <div class=${`small mb ${found.apiKey && found.apiEnabled !== false ? 'tone-ok' : 'muted'}`}>${hint}</div>
    ${!added && html`<div class="form-grid" style="grid-template-columns:1fr;gap:6px">
      <${Field} label="名称"><input value=${name} onInput=${(e: InputEvent) => setName(e.currentTarget.value)} /></${Field}>
      <${Field} label="面板地址"><input class="mono" value=${baseUrl} onInput=${(e: InputEvent) => setBaseUrl(e.currentTarget.value)} /></${Field}>
      <${Field} label="API Key"><input type="password" class="mono" value=${apiKey} placeholder="从 1Panel「设置 → API」获取" autocomplete="off" onInput=${(e: InputEvent) => setApiKey(e.currentTarget.value)} /></${Field}>
      <div class="row between">
        <${Btn} size="sm" kind="primary" disabled=${busy} onClick=${() => void submit()}>${busy ? html`<${Spinner} />` : '测试并加入管理'}</${Btn}>
        ${msg && html`<span class=${`small ${msg.ok ? 'tone-ok' : 'tone-bad'}`}>${msg.text}</span>`}
      </div>
    </div>`}
    ${added && html`<div class="row between">
      <span class="small tone-ok">${msg?.text ?? '已加入管理'}</span>
      <${Btn} size="sm" kind="primary" onClick=${onOpenOnePanel}>去管理网站</${Btn}>
    </div>`}
  </div>`;
}
