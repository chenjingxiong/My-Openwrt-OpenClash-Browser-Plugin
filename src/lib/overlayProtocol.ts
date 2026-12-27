// 网页右上角路由路径浮窗的共享协议与图标渲染辅助。
import type { PageRouteEntry, PageRouteSnapshot } from './clash/pageRoutes';
import type { OverlayIcon, OverlayPrefs, RuleMode } from './settings';

export interface PopupAnchor {
  left: number;
  top: number;
  right: number;
  bottom: number;
  availLeft: number;
  availTop: number;
  availWidth: number;
  availHeight: number;
}

export interface QuickTarget {
  name: string;
  type: string;
  now?: string;
  builtin?: boolean;
}

export type OverlayRequest =
  | { type: 'GET_PAGE_ROUTES'; mainHost: string; resourceHosts?: string[]; force?: boolean }
  | { type: 'GET_QUICK_DATA'; host: string }
  | { type: 'APPLY_QUICK_RULE'; host: string; rule: string; mode: RuleMode }
  | { type: 'HIDE_OVERLAY'; scope: 'site' | 'global'; host: string }
  | { type: 'OPEN_QUICK_RULE'; host: string; anchor?: PopupAnchor }
  | { type: 'OPEN_SETTINGS'; hash?: string };

export interface OverlayRoutesResponse {
  ok: boolean;
  enabled: boolean;
  hidden: boolean;
  overlay: OverlayPrefs;
  routerName: string;
  clashOk: boolean;
  error?: string;
  snapshot?: PageRouteSnapshot;
}

export interface QuickDataResponse {
  ok: boolean;
  routerName: string;
  defaultMode: RuleMode;
  localAllowed: boolean;
  miaoAllowed: boolean;
  managedRuleName: string;
  targets: QuickTarget[];
  validTargets: string[];
  runtimeRoute: PageRouteEntry | null;
  error?: string;
}

export interface ApplyQuickRuleResponse {
  ok: boolean;
  message: string;
  error?: string;
}

export interface OverlaySettingsBroadcast {
  type: 'OVERLAY_SETTINGS_UPDATED';
  overlay: OverlayPrefs;
}

export const OVERLAY_ICON_OPTIONS: readonly { value: OverlayIcon; label: string }[] = [
  { value: 'route', label: '路由节点' },
  { value: 'globe', label: '地球' },
  { value: 'shield', label: '盾牌' },
  { value: 'dot', label: '简约圆点' },
  { value: 'count', label: '代理数' },
  { value: 'custom', label: '自定义文字 / 符号' },
];

/** 返回圆形按钮内部图案的 SVG 字符串（纯静态受控路径，不含用户输入 HTML）。 */
export function overlayIconSvg(icon: OverlayIcon): string | null {
  switch (icon) {
    case 'route':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H13a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h4.5"/></svg>';
    case 'globe':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>';
    case 'shield':
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 5-3.2 8.5-7 10-3.8-1.5-7-5-7-10V6l7-3z"/><path d="M9.5 12l1.8 1.8L15 10"/></svg>';
    case 'dot':
      return '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="4.5"/></svg>';
    default:
      return null;
  }
}

export function overlayIconLabel(icon: OverlayIcon, customIcon: string, proxyCount?: number, directOnly?: boolean): string {
  if (icon === 'custom') return [...(customIcon || '⚡')].slice(0, 2).join('');
  if (icon === 'count') {
    if (typeof proxyCount === 'number' && proxyCount > 0) return String(proxyCount > 99 ? '99' : proxyCount);
    return directOnly ? 'D' : '0';
  }
  return '';
}
