// 跨路由器「复制到…」通用面板（供 DHCP / DNS 视图复用）。
import { html } from 'htm/preact';
import { useEffect, useState } from 'preact/hooks';
import type { ConflictPolicy, CopyOutcome } from '../lib/copy';
import type { OpenWrtApi } from '../lib/openwrt/api';
import { routerDisplayName } from '../lib/settings';
import { errMsg } from '../lib/util';
import type { RouterState } from './dashboard';
import { Badge, Btn, Card, Dot, Spinner } from './components';
import { toast } from './hooks';

interface CopyResultItem {
  id: string;
  label: string;
  outcome: CopyOutcome;
}

const STATUS_BADGE: Record<CopyOutcome['status'], { tone: 'ok' | 'warn' | 'bad'; label: string }> = {
  ok: { tone: 'ok', label: '成功' },
  skip: { tone: 'warn', label: '跳过' },
  error: { tone: 'bad', label: '失败' },
};

const unavailableReason = (r: RouterState): string | null => {
  if (r.error) return `不可达：${r.error}`;
  if (!r.ctx) return '未连接';
  if (!r.ctx.caps.dhcp || !r.ctx.caps.exec) return '权限受限（缺 DHCP/执行权限）';
  return null;
};

export function RouterCopyCard({
  title,
  subtitle,
  targets,
  onExecute,
  onClose,
}: {
  title: string;
  subtitle?: string;
  targets: RouterState[];
  onExecute: (api: OpenWrtApi, policy: ConflictPolicy) => Promise<CopyOutcome>;
  onClose: () => void;
}) {
  const usableIds = targets.filter((r) => !unavailableReason(r)).map((r) => r.profile.id);
  const [selected, setSelected] = useState<string[]>(() => usableIds);
  const [policy, setPolicy] = useState<ConflictPolicy>('skip');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<CopyResultItem[] | null>(null);

  const usableKey = usableIds.join('|');
  useEffect(() => {
    setSelected((prev) => prev.filter((id) => usableIds.includes(id)));
  }, [usableKey]);

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => (on ? [...new Set([...prev, id])] : prev.filter((x) => x !== id)));

  const run = async () => {
    const picked = targets.filter((r) => selected.includes(r.profile.id) && r.ctx);
    if (picked.length === 0) return;
    setBusy(true);
    setResults([]);
    const out: CopyResultItem[] = [];
    for (const r of picked) {
      const label = routerDisplayName(r.profile);
      try {
        const outcome = await onExecute(r.ctx!.api, policy);
        out.push({ id: r.profile.id, label, outcome });
      } catch (e) {
        out.push({ id: r.profile.id, label, outcome: { status: 'error', message: errMsg(e) } });
      }
      setResults([...out]);
    }
    setBusy(false);
    const okCount = out.filter((x) => x.outcome.status === 'ok').length;
    const errCount = out.filter((x) => x.outcome.status === 'error').length;
    toast(errCount > 0 && okCount === 0 ? 'error' : 'ok', `复制完成：成功 ${okCount} · 跳过 ${out.length - okCount - errCount} · 失败 ${errCount}`);
  };

  return html`<${Card} title=${title} subtitle=${subtitle ?? '选择目标路由器执行复制，冲突项默认跳过'} actions=${html`<${Btn} size="sm" kind="ghost" disabled=${busy} onClick=${onClose}>关闭</${Btn}>`}>
    ${targets.length === 0
      ? html`<div class="info-box">还没有其他路由器，请先在 <a href="#settings">设置</a> 中添加。</div>`
      : html`<div>
          <div class="row between mb">
            <div class="row">
              <span class="small muted">冲突处理：</span>
              <div class="seg" role="group" aria-label="冲突处理策略">
                <button type="button" class=${policy === 'skip' ? 'active' : ''} disabled=${busy} onClick=${() => setPolicy('skip')}>跳过已存在</button>
                <button type="button" class=${policy === 'overwrite' ? 'active' : ''} disabled=${busy} onClick=${() => setPolicy('overwrite')}>覆盖冲突项</button>
              </div>
            </div>
            <div class="row">
              <${Btn} size="sm" kind="ghost" disabled=${busy || usableIds.length === 0} onClick=${() => setSelected(usableIds)}>全选可用</${Btn}>
              <${Btn} size="sm" kind="ghost" disabled=${busy || selected.length === 0} onClick=${() => setSelected([])}>清空</${Btn}>
            </div>
          </div>
          <div class="panel-list">
            ${targets.map((r) => {
              const reason = unavailableReason(r);
              const checked = !reason && selected.includes(r.profile.id);
              return html`<label key=${r.profile.id} class=${`panel-item ${reason ? 'off' : 'clickable'} ${checked ? 'picked' : ''}`}>
                <div class="row between">
                  <span class="row" style="gap:6px">
                    <input type="checkbox" disabled=${Boolean(reason) || busy} checked=${checked} onChange=${(e: Event) => toggle(r.profile.id, (e.currentTarget as HTMLInputElement).checked)} />
                    <${Dot} status=${reason ? (r.error ? 'bad' : 'warn') : 'ok'} />
                    <strong>${routerDisplayName(r.profile)}</strong>
                  </span>
                </div>
                <div class=${`small ${reason ? 'tone-warn' : 'muted mono'}`}>${reason ?? r.profile.baseUrl}</div>
              </label>`;
            })}
          </div>
          <div class="row mt">
            <${Btn} kind="primary" disabled=${busy || selected.length === 0} onClick=${() => void run()}>${busy ? html`<${Spinner} />` : `复制到 ${selected.length} 台路由器`}</${Btn}>
            <${Btn} kind="ghost" disabled=${busy} onClick=${onClose}>取消</${Btn}>
          </div>
          ${results && results.length > 0 && html`<div class="mt small" style="display:flex;flex-direction:column;gap:4px">
            ${results.map((item) => {
              const b = STATUS_BADGE[item.outcome.status];
              return html`<div key=${item.id} class="row" style="gap:6px">
                <${Badge} tone=${b.tone}>${b.label}</${Badge}>
                <strong>${item.label}</strong>
                <span class=${item.outcome.status === 'error' ? 'tone-bad' : 'muted'}>${item.outcome.message}</span>
              </div>`;
            })}
          </div>`}
        </div>`}
  </${Card}>`;
}
