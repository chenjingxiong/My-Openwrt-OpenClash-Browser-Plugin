// 浏览器工具栏弹窗：为当前站点快捷添加 OpenClash 规则。
import { html } from 'htm/preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { APP_VERSION } from '../lib/defaults';
import { connectRouter, type RouterContext } from '../lib/router';
import { activeRouter, routerDisplayName } from '../lib/settings';
import { errMsg, hostFromUrl } from '../lib/util';
import { Btn, Dot, ErrorBox, ToastHost, type SelectEvent } from './components';
import { useAsync, useSettingsState, useTheme } from './hooks';
import { QuickRule } from './views/QuickRule';

export interface PopupProps {
  /** quick.html：由右键菜单打开，host 来自查询参数 */
  host?: string | null;
}

export function Popup({ host: forcedHost }: PopupProps) {
  const { settings, update } = useSettingsState();
  useTheme(settings?.prefs.theme ?? 'auto');
  const [tabHost, setTabHost] = useState<string | null>(forcedHost ?? null);
  useEffect(() => {
    if (forcedHost) return;
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => setTabHost(hostFromUrl(tabs[0]?.url)));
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
      <${Btn} size="sm" kind="ghost" onClick=${() => openDashboard('#settings')}>设置</${Btn}>
    </div>
    <${ToastHost} />
  </div>`;
}
