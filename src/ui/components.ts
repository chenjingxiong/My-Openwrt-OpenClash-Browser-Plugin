// 通用 UI 组件（Preact + htm）。
import type { ButtonHTMLAttributes, ComponentChildren, TargetedEvent, VNode } from 'preact';
import { html } from 'htm/preact';
import { useEffect, useRef } from 'preact/hooks';
import { useToasts, type Toast } from './hooks';
import { cls } from '../lib/util';

export type InputEvent = TargetedEvent<HTMLInputElement>;
export type SelectEvent = TargetedEvent<HTMLSelectElement>;

export const Btn = ({ kind, size, class: klass, children, ...rest }: { kind?: 'primary' | 'ghost' | 'danger'; size?: 'sm'; class?: string; children?: ComponentChildren } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'kind' | 'size' | 'class'>) =>
  html`<button class=${cls('btn', kind && `btn-${kind}`, size === 'sm' && 'btn-sm', klass)} ...${rest}>${children}</button>`;

export const Card = ({ title, subtitle, actions, class: klass, children }: { title?: ComponentChildren; subtitle?: ComponentChildren; actions?: ComponentChildren; class?: string; children?: ComponentChildren }) =>
  html`<section class=${cls('card', klass)}>
    ${(title || actions) && html`<header class="card-head"><div><h3>${title}</h3>${subtitle && html`<div class="muted small">${subtitle}</div>`}</div>${actions && html`<div class="card-actions">${actions}</div>`}</header>`}
    ${children}
  </section>`;

export const Stat = ({ label, value, sub, tone }: { label: string; value: ComponentChildren; sub?: ComponentChildren; tone?: 'ok' | 'warn' | 'bad' }) =>
  html`<div class="stat"><div class="stat-label">${label}</div><div class=${cls('stat-value', tone && `tone-${tone}`)}>${value}</div>${sub && html`<div class="stat-sub muted">${sub}</div>`}</div>`;

export const Badge = ({ tone, children }: { tone?: 'ok' | 'warn' | 'bad' | 'info'; children: ComponentChildren }) => html`<span class=${cls('badge', tone && `badge-${tone}`)}>${children}</span>`;

export const Dot = ({ status, title }: { status: 'ok' | 'warn' | 'bad' | 'off'; title?: string }) => html`<span class=${cls('dot', `dot-${status}`)} title=${title} aria-label=${title}></span>`;

export const Field = ({ label, hint, children, class: klass }: { label: string; hint?: string; children: ComponentChildren; class?: string }) =>
  html`<label class=${cls('field', klass)}><span class="field-label">${label}</span>${children}<span class="field-hint muted" title=${hint || undefined}>${hint ?? ''}</span></label>`;

export const ProgressBar = ({ value, tone }: { value: number; tone?: 'ok' | 'warn' | 'bad' }) =>
  html`<div class="progress" role="progressbar" aria-valuenow=${value} aria-valuemin="0" aria-valuemax="100"><div class=${cls('progress-bar', tone && `tone-${tone}`)} style=${`width:${Math.max(0, Math.min(100, value))}%`}></div></div>`;

export const ErrorBox = ({ error, onRetry }: { error: string | null; onRetry?: () => void }) =>
  error
    ? html`<div class="error-box" role="alert"><span>${error}</span>${onRetry && html`<${Btn} size="sm" kind="ghost" onClick=${onRetry}>重试</${Btn}>`}</div>`
    : null;

export const Empty = ({ children }: { children?: ComponentChildren }) => html`<div class="empty muted">${children ?? '暂无数据'}</div>`;

export const Spinner = () => html`<span class="spinner" aria-label="加载中"></span>`;

export interface Column<T> {
  title: ComponentChildren;
  render?: (row: T) => ComponentChildren;
  class?: string;
}

export const DataTable = <T,>({ columns, rows, rowKey, empty, compact }: { columns: Column<T>[]; rows: T[] | null | undefined; rowKey: (row: T) => string | number; empty?: ComponentChildren; compact?: boolean }) =>
  html`<div class="table-wrap"><table class=${cls('table', compact && 'table-compact')}>
    <thead><tr>${columns.map((c) => html`<th class=${c.class}>${c.title}</th>`)}</tr></thead>
    <tbody>
      ${(rows ?? []).map((row) => html`<tr key=${rowKey(row)}>${columns.map((c) => html`<td class=${c.class}>${c.render ? c.render(row) : ''}</td>`)}</tr>`)}
      ${rows && rows.length === 0 && html`<tr><td colspan=${columns.length}><${Empty}>${empty}</${Empty}></td></tr>`}
    </tbody>
  </table></div>`;

/** 折线小图：values 为等间隔采样，自动缩放。 */
export const Sparkline = ({ values, color = 'var(--accent)', height = 36, fill = true }: { values: number[]; color?: string; height?: number; fill?: boolean }) => {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const w = cv.clientWidth || cv.parentElement?.clientWidth || 200;
    const ratio = window.devicePixelRatio || 1;
    cv.width = w * ratio;
    cv.height = height * ratio;
    const g = cv.getContext('2d');
    if (!g) return;
    g.scale(ratio, ratio);
    g.clearRect(0, 0, w, height);
    if (values.length < 2) return;
    const max = Math.max(1, ...values);
    const step = w / (values.length - 1);
    const pts = values.map((v, i) => [i * step, height - 2 - (v / max) * (height - 4)] as const);
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.strokeStyle = color;
    g.lineWidth = 1.5;
    g.stroke();
    if (fill) {
      g.lineTo(w, height);
      g.lineTo(0, height);
      g.closePath();
      g.fillStyle = color;
      g.globalAlpha = 0.15;
      g.fill();
    }
  }, [values, color, height, fill]);
  return html`<canvas ref=${ref} class="sparkline" style=${`height:${height}px`} />`;
};

export const ToastHost = () => {
  const list = useToasts();
  const render = (t: Toast): VNode => html`<div key=${t.id} class=${cls('toast', `toast-${t.kind}`)}>${t.text}</div>`;
  if (list.length === 0) return null;
  return html`<div class="toast-host">${list.map(render)}</div>`;
};

export const Row = ({ children, class: klass }: { children?: ComponentChildren; class?: string }) => html`<div class=${cls('row', klass)}>${children}</div>`;
export const Grid = ({ children, cols, class: klass }: { children?: ComponentChildren; cols?: number; class?: string }) => html`<div class=${cls('grid', klass)} style=${cols ? `grid-template-columns:repeat(${cols},minmax(0,1fr))` : ''}>${children}</div>`;
