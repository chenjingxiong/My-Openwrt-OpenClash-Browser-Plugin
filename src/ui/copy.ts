// 就地「复制到…」弹层：点击按钮时直接在按钮附近弹出目标列表，点击目标即可完成复制。
import type { ComponentChildren, TargetedEvent } from 'preact';
import { html } from 'htm/preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ConflictPolicy, CopyOutcome } from '../lib/copy';
import type { OpenWrtApi } from '../lib/openwrt/api';
import { routerDisplayName } from '../lib/settings';
import { cls, errMsg } from '../lib/util';
import type { RouterState } from './dashboard';
import { Badge, Btn, Dot, Spinner } from './components';
import { toast } from './hooks';

export const COPY_STATUS_BADGE: Record<CopyOutcome['status'], { tone: 'ok' | 'warn' | 'bad'; label: string }> = {
  ok: { tone: 'ok', label: '成功' },
  skip: { tone: 'warn', label: '跳过' },
  error: { tone: 'bad', label: '失败' },
};

const POP_GAP = 6;
const VIEW_MARGIN = 8;

/** 列表多选状态：自动清理已不在当前可见列表中的勾选键。 */
export function useSelection(availableKeys: string[]) {
  const [selected, setSelected] = useState<string[]>([]);
  const availKey = availableKeys.join('\0');
  const availSet = useMemo(() => new Set(availableKeys), [availKey]);

  useEffect(() => {
    setSelected((prev) => {
      const next = prev.filter((k) => availSet.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [availKey]);

  const active = useMemo(() => selected.filter((k) => availSet.has(k)), [selected, availSet]);
  const activeSet = useMemo(() => new Set(active), [active]);

  const toggle = (key: string, on: boolean) =>
    setSelected((prev) => (on ? [...new Set([...prev, key])] : prev.filter((k) => k !== key)));

  const toggleAll = (on: boolean) => setSelected(on ? [...availSet] : []);
  const clear = () => setSelected([]);

  const allChecked = availableKeys.length > 0 && active.length === availableKeys.length;
  const someChecked = active.length > 0 && !allChecked;

  return { keys: active, count: active.length, has: (k: string) => activeSet.has(k), toggle, toggleAll, clear, allChecked, someChecked };
}

/** 表头全选复选框（支持半选 indeterminate 状态）。 */
export function SelectAllCheck({
  checked,
  indeterminate,
  disabled,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return html`<input
    ref=${ref}
    type="checkbox"
    aria-label="全选"
    disabled=${disabled}
    checked=${checked}
    onChange=${(e: TargetedEvent<HTMLInputElement>) => onChange(e.currentTarget.checked)}
  />`;
}

/** 表格行复选框。 */
export function RowCheck({
  checked,
  disabled,
  title,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (checked: boolean) => void;
}) {
  return html`<input
    type="checkbox"
    aria-label=${title || '选择此行'}
    title=${title}
    disabled=${disabled}
    checked=${checked}
    onChange=${(e: TargetedEvent<HTMLInputElement>) => onChange(e.currentTarget.checked)}
  />`;
}

/** 选中多条后的批量操作栏（紧贴表格上方，原地弹出目标选择器）。 */
export function BatchCopyBar({
  count,
  unit = '项',
  onClear,
  children,
}: {
  count: number;
  unit?: string;
  onClear: () => void;
  children: ComponentChildren;
}) {
  if (count === 0) return null;
  return html`<div class="batch-bar">
    <span>已选 <strong>${count}</strong> ${unit}</span>
    <div class="row" style="gap:6px">
      ${children}
      <${Btn} size="sm" kind="ghost" onClick=${onClear}>取消选择</${Btn}>
    </div>
  </div>`;
}

/** 就地弹出容器：fixed 定位绕开表格 overflow 裁剪，自动贴合按钮并在空间不足时翻转到上方。 */
export function CopyPopover({
  label = '复制到…',
  title,
  disabled,
  tooltip,
  resetKey,
  onOpenChange,
  children,
}: {
  label?: string;
  title: string;
  disabled?: boolean;
  tooltip?: string;
  resetKey?: string;
  onOpenChange?: (open: boolean) => void;
  children: ComponentChildren;
}) {
  const [open, setOpenState] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; visibility: 'hidden' | 'visible' }>({ top: 0, left: 0, visibility: 'hidden' });
  const anchorRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (resetKey !== undefined && open) setOpen(false);
  }, [resetKey]);

  const place = () => {
    const anchor = anchorRef.current;
    const pop = popRef.current;
    if (!anchor || !pop) return;
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth || 340;
    const h = pop.offsetHeight || 160;
    let left = r.right - w;
    if (left < VIEW_MARGIN) left = VIEW_MARGIN;
    if (left + w > window.innerWidth - VIEW_MARGIN) left = Math.max(VIEW_MARGIN, window.innerWidth - w - VIEW_MARGIN);
    let top = r.bottom + POP_GAP;
    if (top + h > window.innerHeight - VIEW_MARGIN && r.top - POP_GAP - h >= VIEW_MARGIN) {
      top = r.top - POP_GAP - h;
    } else if (top + h > window.innerHeight - VIEW_MARGIN) {
      top = Math.max(VIEW_MARGIN, window.innerHeight - h - VIEW_MARGIN);
    }
    setPos({ top, left, visibility: 'visible' });
  };

  useLayoutEffect(() => {
    if (!open) return;
    setPos((p) => ({ ...p, visibility: 'hidden' }));
    place();
    const raf = requestAnimationFrame(place);
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, children]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && (anchorRef.current?.contains(target) || popRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onScrollOrResize = () => place();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  return html`<span ref=${anchorRef} class="copy-anchor" onClick=${(e: TargetedEvent<HTMLSpanElement, MouseEvent>) => e.stopPropagation()}>
    <${Btn} size="sm" kind="ghost" disabled=${disabled} title=${tooltip} aria-expanded=${open} onClick=${() => setOpen(!open)}>${label}</${Btn}>
    ${open && html`<div
      ref=${popRef}
      class="copy-popover"
      role="dialog"
      aria-label=${title}
      style=${`top:${pos.top}px;left:${pos.left}px;visibility:${pos.visibility}`}
    >
      <div class="copy-pop-head">
        <span class="copy-pop-title" title=${title}>${title}</span>
        <${Btn} size="sm" kind="ghost" onClick=${() => setOpen(false)} title="关闭">×</${Btn}>
      </div>
      ${children}
    </div>`}
  </span>`;
}

const unavailableReason = (r: RouterState): string | null => {
  if (r.error) return `不可达：${r.error}`;
  if (!r.ctx) return '未连接';
  if (!r.ctx.caps.dhcp || !r.ctx.caps.exec) return '权限受限（缺 DHCP/执行权限）';
  return null;
};

/** 跨路由器就地复制按钮：弹出目标路由器列表，点选目标即执行复制。 */
export function RouterCopyBtn({
  title,
  targets,
  resetKey,
  onExecute,
}: {
  title: string;
  targets: RouterState[];
  resetKey?: string;
  onExecute: (api: OpenWrtApi, policy: ConflictPolicy) => Promise<CopyOutcome>;
}) {
  const [policy, setPolicy] = useState<ConflictPolicy>('skip');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [results, setResults] = useState<Record<string, CopyOutcome>>({});

  const usable = targets.filter((r) => !unavailableReason(r));
  const pendingUsable = usable.filter((r) => results[r.profile.id]?.status !== 'ok');

  const changePolicy = (next: ConflictPolicy) => {
    if (next === policy) return;
    setPolicy(next);
    // 切换冲突策略后清除旧结果，便于将跳过项改为覆盖重试
    setResults({});
  };

  const runOne = async (r: RouterState): Promise<CopyOutcome | null> => {
    if (!r.ctx) return null;
    setBusyId(r.profile.id);
    const label = routerDisplayName(r.profile);
    try {
      const outcome = await onExecute(r.ctx.api, policy);
      setResults((prev) => ({ ...prev, [r.profile.id]: outcome }));
      toast(outcome.status === 'error' ? 'error' : outcome.status === 'ok' ? 'ok' : 'info', `${label}：${outcome.message}`);
      return outcome;
    } catch (e) {
      const outcome: CopyOutcome = { status: 'error', message: errMsg(e) };
      setResults((prev) => ({ ...prev, [r.profile.id]: outcome }));
      toast('error', `${label}：${outcome.message}`);
      return outcome;
    } finally {
      setBusyId(null);
    }
  };

  const runAll = async () => {
    if (pendingUsable.length === 0) return;
    setBulkBusy(true);
    let okCount = 0;
    let skipCount = 0;
    let errCount = 0;
    for (const r of pendingUsable) {
      const out = await runOne(r);
      if (out?.status === 'ok') okCount++;
      else if (out?.status === 'skip') skipCount++;
      else if (out?.status === 'error') errCount++;
    }
    setBulkBusy(false);
    toast(errCount > 0 && okCount === 0 ? 'error' : 'ok', `批量复制完成：成功 ${okCount} · 跳过 ${skipCount} · 失败 ${errCount}`);
  };

  return html`<${CopyPopover} title=${title} resetKey=${resetKey} tooltip="直接选择目标路由器完成复制">
    ${targets.length === 0
      ? html`<div class="small muted">还没有其他路由器，请先到 <a href="#settings">设置</a> 添加。</div>`
      : html`<div style="display:flex;flex-direction:column;gap:8px">
          <div class="row between">
            <span class="small muted">冲突处理</span>
            <div class="seg seg-sm" role="group" aria-label="冲突处理策略">
              <button type="button" class=${policy === 'skip' ? 'active' : ''} disabled=${busyId !== null || bulkBusy} onClick=${() => changePolicy('skip')}>跳过已存在</button>
              <button type="button" class=${policy === 'overwrite' ? 'active' : ''} disabled=${busyId !== null || bulkBusy} onClick=${() => changePolicy('overwrite')}>覆盖冲突项</button>
            </div>
          </div>
          <div class="copy-pop-list">
            ${targets.map((r) => {
              const reason = unavailableReason(r);
              const res = results[r.profile.id];
              const isBusy = busyId === r.profile.id;
              const disabled = Boolean(reason) || bulkBusy || isBusy || busyId !== null || res?.status === 'ok';
              const badge = res ? COPY_STATUS_BADGE[res.status] : null;
              return html`<button
                type="button"
                key=${r.profile.id}
                class=${cls('copy-pop-item', res && `is-${res.status}`)}
                disabled=${disabled}
                onClick=${() => void runOne(r)}
              >
                <div class="row between" style="width:100%">
                  <span class="row" style="gap:6px;min-width:0">
                    <${Dot} status=${reason ? (r.error ? 'bad' : 'warn') : 'ok'} />
                    <strong class="ellipsis">${routerDisplayName(r.profile)}</strong>
                  </span>
                  ${isBusy
                    ? html`<${Spinner} />`
                    : badge
                      ? html`<${Badge} tone=${badge.tone}>${badge.label}</${Badge}>`
                      : reason
                        ? html`<span class="small tone-warn">不可用</span>`
                        : html`<span class="small" style="color:var(--accent)">点击复制</span>`}
                </div>
                <div class=${`small ${res?.status === 'error' ? 'tone-bad' : reason ? 'tone-warn' : 'muted mono'}`}>
                  ${res ? res.message : (reason ?? r.profile.baseUrl)}
                </div>
              </button>`;
            })}
          </div>
          ${usable.length > 1 && html`<div class="copy-pop-foot">
            <span class="small muted">点击单个目标立即复制</span>
            <${Btn} size="sm" kind="primary" disabled=${busyId !== null || bulkBusy || pendingUsable.length === 0} onClick=${() => void runAll()}>
              ${bulkBusy ? html`<${Spinner} />` : `全部复制（${pendingUsable.length}）`}
            </${Btn}>
          </div>`}
        </div>`}
  </${CopyPopover}>`;
}
