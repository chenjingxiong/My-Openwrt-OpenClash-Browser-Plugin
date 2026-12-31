// 1Panel 网站：多面板反向代理站点的查看 / 新建（同一配置可同步到多台面板）/ 反代与 HTTPS 管理。
import { html } from 'htm/preact';
import type { TargetedEvent } from 'preact';
import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { copyPanelDomains, copyPanelWebsites, type CopyOutcome } from '../../lib/copy';
import type { Lease } from '../../lib/openwrt/api';
import { connectPanel, type OnePanelClient, type PanelCertificate, type PanelDomain, type PanelGroup, type PanelProxy, type PanelWebsite } from '../../lib/onepanel/client';
import {
  COMMON_PORTS,
  DEFAULT_CIPHERS,
  DEFAULT_TLS_PROTOCOLS,
  HTTP_CONFIGS,
  PROXY_NAME_RE,
  PROXY_TYPE,
  SITE_TYPE_LABEL,
  applyHttpsPlan,
  buildProxyUrl,
  certificateCovers,
  composeDomain,
  daysUntil,
  deployProxySite,
  isValidAlias,
  isValidSiteDomain,
  looksLikeCertificate,
  looksLikePrivateKey,
  normalizeProxyPass,
  normalizeProxyTarget,
  parseDomainList,
  pickCertificate,
  sanitizeAlias,
  siteUrl,
  suggestSuffixes,
  type DeployInput,
  type HttpConfig,
  type HttpsPlan,
} from '../../lib/onepanel/site';
import type { RouterContext } from '../../lib/router';
import { hostDisplayName, panelApiKey, type OnePanelProfile } from '../../lib/settings';
import { cls, errMsg, isIPv4, isValidHostname } from '../../lib/util';
import type { DashProps } from '../dashboard';
import { Badge, Btn, Card, DataTable, Dot, Empty, ErrorBox, Field, Spinner, type Column, type InputEvent, type SelectEvent } from '../components';
import { BatchCopyBar, COPY_STATUS_BADGE, CopyPopover, RowCheck, SelectAllCheck, useSelection } from '../copy';
import { toast, useAsync } from '../hooks';
type TextAreaEvent = TargetedEvent<HTMLTextAreaElement>;
type FileEvent = TargetedEvent<HTMLInputElement>;

interface Online extends PanelConn {
  client: OnePanelClient;
  error: null;
}
interface PanelConn {
  profile: OnePanelProfile;
  client: OnePanelClient | null;
  error: string | null;
  latencyMs: number;
}
const isOnline = (c: PanelConn): c is Online => c.client !== null;

interface PanelSites {
  conn: Online;
  sites: PanelWebsite[];
  error: string | null;
}
interface SiteRow {
  conn: Online;
  site: PanelWebsite;
}
type EditorKind = 'proxy' | 'https' | 'domain';
interface EditorState {
  kind: EditorKind;
  conn: Online;
  site: PanelWebsite;
}

const TYPE_FILTERS = [
  { value: '', label: '全部类型' },
  { value: 'proxy', label: '反向代理' },
  { value: 'static', label: '静态网站' },
  { value: 'deployment', label: '部署应用' },
  { value: 'runtime', label: '运行环境' },
  { value: 'subsite', label: '子网站' },
];

const HTTPS_MODES = [
  { value: 'none', label: '不启用 HTTPS（仅 HTTP）' },
  { value: 'existing', label: '使用面板已有证书（自动匹配域名）' },
  { value: 'manual', label: '手动导入证书（粘贴或选择文件）' },
  { value: 'acme', label: '自动申请新证书（ACME + DNS 账户）' },
];

const PROXY_MODIFIERS = [
  { value: '^~', label: '^~  前缀匹配（推荐）' },
  { value: '=', label: '=  精确匹配' },
  { value: '~', label: '~  正则（区分大小写）' },
  { value: '~*', label: '~* 正则（不区分大小写）' },
];

const HOST_HEADER_OPTIONS = [
  { value: '$host', label: '$host（透传访问域名，推荐）' },
  { value: 'domain', label: '站点主域名' },
  { value: 'custom', label: '自定义' },
];

const hostOnly = (primaryDomain: string): string => primaryDomain.split(':')[0] ?? primaryDomain;

// 面板展示名：默认名称（如 1Panel 1）后附面板地址主机，便于一眼区分不同面板。
const panelLabel = (p: OnePanelProfile): string => hostDisplayName(p.name, p.baseUrl);

// ---------- 主视图 ----------

export function OnePanelView({ dash }: { dash: DashProps }) {
  const panels = dash.settings.panels;
  const panelsKey = panels.map((p) => `${p.id}:${p.baseUrl}:${p.apiKeyEnc}`).join('|');
  const [seq, bump] = useState(0);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const reload = useCallback(() => bump((n) => n + 1), []);

  const connsQ = useAsync(async () => {
    const out: PanelConn[] = [];
    await Promise.all(
      panels.map(async (profile) => {
        const t0 = performance.now();
        try {
          out.push({ profile, client: await connectPanel(profile.baseUrl, await panelApiKey(dash.settings, profile)), error: null, latencyMs: Math.round(performance.now() - t0) });
        } catch (e) {
          out.push({ profile, client: null, error: errMsg(e), latencyMs: 0 });
        }
      }),
    );
    return out.sort((a, b) => panels.findIndex((p) => p.id === a.profile.id) - panels.findIndex((p) => p.id === b.profile.id));
  }, [panelsKey, seq]);

  const conns = connsQ.data ?? [];
  const online = conns.filter(isOnline);
  const targets = picked === null ? online : online.filter((c) => picked.includes(c.profile.id));
  const targetKey = targets.map((c) => c.profile.id).join('|');

  const sitesQ = useAsync(
    () =>
      Promise.all(
        targets.map(async (conn): Promise<PanelSites> => {
          try {
            return { conn, sites: await conn.client.listWebsites(), error: null };
          } catch (e) {
            return { conn, sites: [], error: errMsg(e) };
          }
        }),
      ),
    [targetKey, seq],
    { interval: 30 },
  );
  const siteCount = (panelId: string): number | null => {
    const p = sitesQ.data?.find((x) => x.conn.profile.id === panelId);
    return p && !p.error ? p.sites.length : null;
  };

  const rows = useMemo(() => (sitesQ.data ?? []).flatMap((p) => p.sites.map((site) => ({ conn: p.conn, site }))), [sitesQ.data]);
  const q = query.trim().toLowerCase();
  const filtered = rows.filter(({ site }) => (!typeFilter || site.type === typeFilter) && (!q || site.primaryDomain.includes(q) || site.alias.toLowerCase().includes(q) || site.remark.toLowerCase().includes(q) || site.proxy.includes(q)));
  const manyPanels = targets.length > 1;
  const siteRowKey = (r: SiteRow) => `${r.conn.profile.id}:${r.site.id}`;
  const selectableSiteKeys = filtered.filter((r) => r.site.type === PROXY_TYPE).map(siteRowKey);
  const siteSel = useSelection(selectableSiteKeys);
  const pickedSites = filtered.filter((r) => siteSel.has(siteRowKey(r)));

  const togglePick = (id: string, on: boolean) => setPicked((prev) => {
    const base = prev === null ? online.map((c) => c.profile.id) : prev;
    return on ? [...new Set([...base, id])] : base.filter((x) => x !== id);
  });
  const act = async (key: string, fn: () => Promise<unknown>, okText: string) => {
    setBusyKey(key);
    try {
      await fn();
      toast('ok', okText);
      await sitesQ.refresh();
    } catch (e) {
      toast('error', errMsg(e));
    } finally {
      setBusyKey(null);
    }
  };

  const cols: Column<SiteRow>[] = [
    {
      title: html`<${SelectAllCheck} checked=${siteSel.allChecked} indeterminate=${siteSel.someChecked} disabled=${selectableSiteKeys.length === 0} onChange=${siteSel.toggleAll} />`,
      class: 'col-check',
      render: (r) => {
        const k = siteRowKey(r);
        const canCopy = r.site.type === PROXY_TYPE;
        return html`<${RowCheck} checked=${siteSel.has(k)} disabled=${!canCopy} title=${canCopy ? '选择此反向代理网站' : '仅反向代理站点支持直接复制，可在「域名」中复制域名'} onChange=${(on: boolean) => siteSel.toggle(k, on)} />`;
      },
    },
    {
      title: '网站',
      render: ({ conn, site }) => html`<div>
        <a class="mono" href=${siteUrl(site)} target="_blank" rel="noreferrer">${site.primaryDomain}</a>
        ${site.remark && html` <span class="muted small">${site.remark}</span>`}
        <div class="muted small">${site.alias}${manyPanels ? ` · ${panelLabel(conn.profile)}` : ''}</div>
      </div>`,
    },
    { title: '类型', render: ({ site }) => SITE_TYPE_LABEL[site.type] ?? site.type },
    {
      title: '状态',
      render: ({ conn, site }) => html`<div class="row" style="gap:6px">
        <${Dot} status=${site.status === 'Running' ? 'ok' : 'warn'} title=${site.status} />${site.status === 'Running' ? '运行中' : '已停止'}
        <${Btn} size="sm" kind="ghost" disabled=${busyKey === `${conn.profile.id}:${site.id}`} onClick=${() => void act(`${conn.profile.id}:${site.id}`, () => conn.client.operateWebsite(site.id, site.status === 'Running' ? 'stop' : 'start'), site.status === 'Running' ? '已停止网站' : '已启动网站')}>${site.status === 'Running' ? '停止' : '启动'}</${Btn}>
      </div>`,
    },
    {
      title: 'HTTPS',
      render: ({ site }) => {
        if (site.protocol !== 'HTTPS') return html`<${Badge}>HTTP</${Badge}>`;
        const days = daysUntil(site.sslExpireDate);
        const warn = site.sslStatus !== 'success' || (days !== null && days <= 15);
        return html`<div>
          <${Badge} tone=${warn ? 'warn' : 'ok'}>HTTPS</${Badge}> <span class="small muted">${days !== null ? `${days} 天后到期` : ''}</span>
          ${site.sslStatus !== 'success' && html`<div class="small tone-warn">证书状态：${site.sslStatus || '未知'}</div>`}
          ${site.sslDomainMismatch && html`<div class="small tone-warn">证书与域名不匹配</div>`}
        </div>`;
      },
    },
    {
      title: '反代目标',
      render: ({ site }) => (site.type === PROXY_TYPE ? (site.proxy ? html`<span class="mono small">${site.proxy}</span>` : html`<span class="muted small">见「反代」</span>`) : html`<span class="muted">—</span>`),
    },
    {
      title: '',
      render: ({ conn, site }) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => setEditor({ kind: 'proxy', conn, site })}>反代</${Btn}>
        <${Btn} size="sm" kind="ghost" onClick=${() => setEditor({ kind: 'https', conn, site })}>HTTPS</${Btn}>
        <${Btn} size="sm" kind="ghost" onClick=${() => setEditor({ kind: 'domain', conn, site })}>域名</${Btn}>
        <${SiteCopyBtn} sources=${[{ conn, site }]} allConns=${conns} onCopied=${() => void sitesQ.refresh()} />
        <${Btn} size="sm" kind="danger" disabled=${busyKey === `${conn.profile.id}:${site.id}`} onClick=${() => void (confirm(`在「${panelLabel(conn.profile)}」删除网站 ${site.primaryDomain}？此操作会删除该面板上的站点配置目录。`) ? act(`${conn.profile.id}:${site.id}`, () => conn.client.deleteWebsite(site.id), '网站已删除') : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];

  if (panels.length === 0) {
    return html`<div>
      <div class="info-box">还没有 1Panel 面板。到 <a href="#settings">设置</a> 添加面板地址与 API Key（需在面板「设置 → API」开启接口并把本机 IP 加入白名单）。</div>
      <a href="#settings"><${Btn} kind="primary">去添加 1Panel</${Btn}></a>
    </div>`;
  }
  if (!connsQ.data && connsQ.error) return html`<${ErrorBox} error=${connsQ.error} onRetry=${connsQ.refresh} />`;

  return html`<div>
    <${QuickAddProxy} targets=${targets} sites=${sitesQ.data ?? []} router=${dash.selected?.ctx ?? null} onDeployed=${() => void sitesQ.refresh()} onMore=${() => setShowCreate(true)} />
    <${Card} title="1Panel 面板" subtitle="点击卡片选择要查看 / 下发配置的面板（再次点击取消）；接口版本（v1 / v2）自动识别" actions=${html`<div class="row">
      <${Btn} size="sm" kind="ghost" onClick=${() => setPicked(null)}>全部面板</${Btn}>
      <${Btn} size="sm" kind="ghost" onClick=${() => setPicked([])}>清空</${Btn}>
      <${Btn} size="sm" kind="ghost" onClick=${reload}>重新连接</${Btn}>
    </div>`}>
      <div class="panel-list">
        ${conns.map((c) => {
          const pickedOn = isOnline(c) && targets.some((t) => t.profile.id === c.profile.id);
          return html`<div key=${c.profile.id} class=${cls('panel-item', !isOnline(c) && 'off', pickedOn && 'picked', isOnline(c) && 'clickable')} title=${isOnline(c) ? (pickedOn ? '点击取消选择该面板' : '点击选择该面板') : undefined} onClick=${isOnline(c) ? () => togglePick(c.profile.id, !pickedOn) : undefined}>
          <div class="row between">
            <strong>${panelLabel(c.profile)}</strong>
            <span class="row" style="gap:8px">
              ${isOnline(c) && (pickedOn ? html`<span class="picked-mark">✓ 选中</span>` : html`<span class="muted small">未选中</span>`)}
              <a class="small" href=${c.profile.baseUrl} target="_blank" rel="noreferrer" onClick=${(e: TargetedEvent<HTMLAnchorElement, MouseEvent>) => e.stopPropagation()}>打开面板 ↗</a>
            </span>
          </div>
          ${isOnline(c)
            ? html`<div class="row small"><span class="tone-ok">已连接 · /api/${c.client.version} · ${c.latencyMs} ms</span><span class="muted">${siteCount(c.profile.id) === null ? '' : `${siteCount(c.profile.id)} 个网站`}</span></div>`
            : html`<div class="small tone-bad">${c.error}</div>`}
        </div>`;
        })}
        ${conns.length === 0 && html`<div class="muted small">加载中…</div>`}
      </div>
      ${picked !== null && targets.length === 0 && html`<div class="warn-box">未选择任何面板。<${Btn} size="sm" kind="ghost" onClick=${() => setPicked(null)}>选择全部面板</${Btn}></div>`}
    </${Card}>

    ${editor && html`<${Editor} key=${`${editor.kind}:${editor.conn.profile.id}:${editor.site.id}`} editor=${editor} allConns=${conns} onDone=${() => { setEditor(null); void sitesQ.refresh(); }} onCancel=${() => setEditor(null)} />`}
    ${showCreate && html`<${CreateProxyForm} targets=${targets} sites=${sitesQ.data ?? []} router=${dash.selected?.ctx ?? null} onDeployed=${() => void sitesQ.refresh()} onCancel=${() => setShowCreate(false)} />`}

    <${Card} title="网站" subtitle=${`${filtered.length} / ${rows.length} 个${sitesQ.error ? ' · 刷新失败：' + sitesQ.error : ''}`} actions=${html`<${Btn} kind="primary" disabled=${targets.length === 0} onClick=${() => setShowCreate(true)}>新建反向代理</${Btn}>`}>
      <div class="row mb">
        <input placeholder="搜索域名 / 别名 / 备注 / 反代目标" value=${query} onInput=${(e: InputEvent) => setQuery(e.currentTarget.value)} />
        <select value=${typeFilter} onChange=${(e: SelectEvent) => setTypeFilter(e.currentTarget.value)}>
          ${TYPE_FILTERS.map((t) => html`<option key=${t.value} value=${t.value}>${t.label}</option>`)}
        </select>
        <${Btn} kind="ghost" onClick=${() => void sitesQ.refresh()}>刷新</${Btn}>
        ${sitesQ.loading && html`<${Spinner} />`}
      </div>
      ${(sitesQ.data ?? []).filter((p) => p.error).map((p) => html`<${ErrorBox} key=${p.conn.profile.id} error=${`${panelLabel(p.conn.profile)}：${p.error}`} onRetry=${sitesQ.refresh} />`)}
      <${BatchCopyBar} count=${siteSel.count} unit="个反向代理网站" onClear=${siteSel.clear}>
        <${SiteCopyBtn} key=${`sites:${siteSel.keys.join('|')}`} sources=${pickedSites} allConns=${conns} onCopied=${() => void sitesQ.refresh()} />
      </${BatchCopyBar}>
      ${targets.length === 0 ? html`<${Empty}>没有可用的面板</${Empty}>` : html`<${DataTable} columns=${cols} rows=${filtered} rowKey=${siteRowKey} empty=${sitesQ.loading ? '加载中…' : '没有符合条件的网站'} />`}
    </${Card}>
  </div>`;
}

// ---------- 新建反向代理（多面板同步） ----------

type OverrideKey = 'group' | 'cert' | 'acme' | 'dns';
type HttpsMode = 'none' | 'existing' | 'manual' | 'acme';

interface Draft {
  domain: string;
  alias: string;
  aliasTouched: boolean;
  otherDomains: string;
  listenPort: string;
  scheme: 'http' | 'https';
  targetHost: string;
  targetPort: string;
  hostHeader: string;
  customHostHeader: string;
  remark: string;
  httpsMode: HttpsMode;
  httpConfig: HttpConfig;
  certText: string;
  keyText: string;
  overrides: Record<OverrideKey, Record<string, string>>;
}

const EMPTY_DRAFT: Draft = {
  domain: '',
  alias: '',
  aliasTouched: false,
  otherDomains: '',
  listenPort: '',
  scheme: 'http',
  targetHost: '',
  targetPort: '80',
  hostHeader: '$host',
  customHostHeader: '',
  remark: '',
  httpsMode: 'none',
  httpConfig: 'HTTPToHTTPS',
  certText: '',
  keyText: '',
  overrides: { group: {}, cert: {}, acme: {}, dns: {} },
};

interface PanelMeta {
  conn: Online;
  groups: PanelGroup[];
  certificates: PanelCertificate[];
  acme: { id: number; email: string; type: string }[];
  dns: { id: number; name: string; type: string }[];
  error: string | null;
}

interface DeployProgress {
  status: 'running' | 'ok' | 'skip' | 'error';
  step?: string;
  message?: string;
  url?: string;
  websiteId?: number;
}

interface LanHost {
  ip: string;
  name: string;
}

async function loadLanHosts(ctx: RouterContext | null): Promise<LanHost[]> {
  if (!ctx) return [];
  const [uci, leases] = await Promise.all([ctx.caps.dhcp ? ctx.api.dhcpUci().catch(() => null) : Promise.resolve(null), ctx.caps.file ? ctx.api.leases().catch(() => [] as Lease[]) : Promise.resolve([] as Lease[])]);
  const map = new Map<string, string>();
  for (const h of uci?.hosts ?? []) if (h.ip) map.set(h.ip, h.name ?? map.get(h.ip) ?? '');
  for (const l of leases) if (l.ip && l.host && !map.get(l.ip)) map.set(l.ip, l.host);
  const ipv4Num = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
  return [...map]
    .filter(([ip]) => isIPv4(ip))
    .map(([ip, name]) => ({ ip, name }))
    .sort((a, b) => ipv4Num(a.ip) - ipv4Num(b.ip));
}

const readFile = async (file: File | undefined, apply: (text: string) => void) => {
  if (file) apply((await file.text()).trim());
};

function CreateProxyForm({ targets, sites, router, onDeployed, onCancel }: { targets: Online[]; sites: PanelSites[]; router: RouterContext | null; onDeployed: () => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [results, setResults] = useState<Record<string, DeployProgress>>({});
  const [running, setRunning] = useState(false);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const targetKey = targets.map((t) => t.profile.id).join('|');

  const metaQ = useAsync(
    () =>
      Promise.all(
        targets.map(async (conn): Promise<PanelMeta> => {
          try {
            const [groups, certificates, acme, dns] = await Promise.all([conn.client.groups(), conn.client.certificates(), conn.client.acmeAccounts(), conn.client.dnsAccounts()]);
            return { conn, groups, certificates, acme, dns, error: null };
          } catch (e) {
            return { conn, groups: [], certificates: [], acme: [], dns: [], error: errMsg(e) };
          }
        }),
      ),
    [targetKey],
  );
  const lanQ = useAsync(() => loadLanHosts(router), [router]);
  const meta = metaQ.data ?? [];

  const domain = draft.domain.trim().toLowerCase();
  const domainValid = isValidSiteDomain(domain) && !domain.startsWith('*.');
  const others = parseDomainList(draft.otherDomains);
  const othersValid = others.every(isValidSiteDomain);
  const aliasValid = isValidAlias(draft.alias);
  const listenPort = Number(draft.listenPort) || 0;
  const listenPortValid = draft.listenPort === '' || (listenPort >= 1 && listenPort <= 65535);
  const targetPort = Number(draft.targetPort);
  const host = draft.targetHost.trim();
  const target = isValidHostname(host) && targetPort >= 1 && targetPort <= 65535 ? buildProxyUrl(draft.scheme, host, targetPort) : null;
  const proxyHost = draft.hostHeader === '$host' ? '$host' : draft.hostHeader === 'domain' ? domain : draft.customHostHeader.trim();
  const certOk = looksLikeCertificate(draft.certText) && looksLikePrivateKey(draft.keyText);

  const onDomain = (value: string) => setDraft((d) => ({ ...d, domain: value, alias: d.aliasTouched ? d.alias : sanitizeAlias(value) }));
  const suffixes = useMemo(
    () => suggestSuffixes([...sites.flatMap((p) => p.sites.map((s) => s.primaryDomain)), ...meta.flatMap((m) => m.certificates.flatMap((c) => c.domains.split(',')))]),
    [sites, meta],
  );

  const metaById = new Map(meta.map((m) => [m.conn.profile.id, m]));
  const effective = (panelId: string, key: OverrideKey): string => {
    const m = metaById.get(panelId);
    const chosen = draft.overrides[key][panelId];
    if (chosen !== undefined) return chosen;
    if (!m) return '';
    if (key === 'group') return String((m.groups.find((g) => g.isDefault) ?? m.groups[0])?.id ?? '');
    if (key === 'cert') return domainValid ? String(pickCertificate(m.certificates, domain)?.id ?? '') : '';
    return String(m[key][0]?.id ?? '');
  };
  const override = (key: OverrideKey, panelId: string, value: string) => setDraft((d) => ({ ...d, overrides: { ...d.overrides, [key]: { ...d.overrides[key], [panelId]: value } } }));

  const conflicts = new Set<string>();
  if (domainValid) {
    for (const p of sites) if (p.sites.some((w) => hostOnly(w.primaryDomain) === domain)) conflicts.add(p.conn.profile.id);
  }

  const inputFor = (t: Online): DeployInput => {
    const id = t.profile.id;
    let https: HttpsPlan = { mode: 'none' };
    if (draft.httpsMode === 'existing') https = { mode: 'existing', websiteSSLId: Number(effective(id, 'cert')), httpConfig: draft.httpConfig };
    else if (draft.httpsMode === 'manual') https = { mode: 'manual', certificate: draft.certText, privateKey: draft.keyText, httpConfig: draft.httpConfig };
    else if (draft.httpsMode === 'acme') https = { mode: 'acme', acmeAccountId: Number(effective(id, 'acme')), dnsAccountId: Number(effective(id, 'dns')), httpConfig: draft.httpConfig };
    return { primaryDomain: domain, alias: draft.alias, otherDomains: others, listenPort, proxy: target ?? '', groupId: Number(effective(id, 'group')), remark: draft.remark.trim(), https };
  };

  const ready = targets.filter((t) => {
    const m = metaById.get(t.profile.id);
    if (!m || m.error || effective(t.profile.id, 'group') === '') return false;
    if (draft.httpsMode === 'existing') return effective(t.profile.id, 'cert') !== '';
    if (draft.httpsMode === 'acme') return effective(t.profile.id, 'acme') !== '' && effective(t.profile.id, 'dns') !== '';
    return true;
  });
  const toCreate = ready.filter((t) => !conflicts.has(t.profile.id));
  const formValid = domainValid && othersValid && aliasValid && listenPortValid && target !== null && (draft.httpsMode !== 'manual' || certOk) && (draft.hostHeader !== 'custom' || proxyHost !== '');
  const canSubmit = !running && formValid && toCreate.length > 0;

  const patchResult = (id: string, p: Partial<DeployProgress>) => setResults((r) => ({ ...r, [id]: { status: 'running', ...(r[id] ?? {}), ...p } }));
  const run = async () => {
    setRunning(true);
    const initial: Record<string, DeployProgress> = {};
    for (const t of targets) {
      initial[t.profile.id] = conflicts.has(t.profile.id)
        ? { status: 'skip', message: '该面板已存在同名域名，未创建' }
        : !ready.includes(t)
          ? { status: 'error', message: '缺少必要的面板配置（分组 / 证书 / 账户），未创建' }
          : { status: 'running', step: '排队中…' };
    }
    setResults(initial);
    let anyOk = false;
    for (const t of toCreate) {
      const id = t.profile.id;
      patchResult(id, { status: 'running', step: '准备中…' });
      try {
        const res = await deployProxySite(t.client, inputFor(t), {
          onStep: (step) => patchResult(id, { step }),
          onCreated: (websiteId) => patchResult(id, { websiteId }),
        });
        anyOk = true;
        patchResult(id, { status: 'ok', step: undefined, url: res.url, message: res.sslId ? `已申请并绑定证书 #${res.sslId}` : draft.httpsMode === 'manual' ? '已导入证书并启用 HTTPS' : '' });
      } catch (e) {
        patchResult(id, { status: 'error', message: errMsg(e) });
      }
    }
    setRunning(false);
    toast(anyOk ? 'ok' : 'error', anyOk ? '反向代理创建完成，详见执行结果' : '没有创建成功的面板，详见执行结果');
    onDeployed();
  };
  const lanHosts = lanQ.data ?? [];
  const portChips = COMMON_PORTS[draft.scheme];

  const resultCols: Column<Online>[] = [
    { title: '面板', render: (t) => html`<strong>${panelLabel(t.profile)}</strong>` },
    {
      title: '结果',
      render: (t) => {
        const r = results[t.profile.id];
        if (!r) return html`<span class="muted">—</span>`;
        if (r.status === 'running') return html`<span class="row" style="gap:6px"><${Spinner} />${r.step ?? '执行中…'}</span>`;
        if (r.status === 'ok') return html`<span class="row" style="gap:6px"><span class="tone-ok">成功</span>${r.url ? html`<a href=${r.url} target="_blank" rel="noreferrer">打开网站 ↗</a>` : ''}</span>`;
        if (r.status === 'skip') return html`<span class="tone-warn">跳过</span>`;
        return html`<span class="tone-bad">失败</span>`;
      },
    },
    { title: '说明', render: (t) => { const r = results[t.profile.id]; return r?.status === 'error' ? html`<span class="tone-bad">${r.message}</span>` : (r?.message ?? ''); } },
  ];

  const perPanelCols: Column<PanelMeta>[] = [
    { title: '面板', render: (m) => html`<div><strong>${panelLabel(m.conn.profile)}</strong><div class="muted small mono">${m.conn.profile.baseUrl}</div></div>` },
    {
      title: '分组',
      render: (m) => html`<select disabled=${m.groups.length === 0} value=${effective(m.conn.profile.id, 'group')} onChange=${(e: SelectEvent) => override('group', m.conn.profile.id, e.currentTarget.value)}>
        ${m.groups.map((g) => html`<option key=${g.id} value=${String(g.id)}>${g.name}${g.isDefault ? '（默认）' : ''}</option>`)}
      </select>`,
    },
  ];
  if (draft.httpsMode === 'existing') {
    perPanelCols.push({
      title: '证书',
      render: (m) => {
        const id = m.conn.profile.id;
        const chosen = m.certificates.find((c) => String(c.id) === effective(id, 'cert'));
        return html`<div>
          <select value=${effective(id, 'cert')} onChange=${(e: SelectEvent) => override('cert', id, e.currentTarget.value)}>
            <option value="">（不选择）</option>
            ${m.certificates.map((c) => html`<option key=${c.id} value=${String(c.id)} disabled=${!c.hasPem}>${c.primaryDomain} · ${c.status === 'ready' ? '已签发' : c.status} · ${c.expireDate.slice(0, 10)}</option>`)}
          </select>
          ${chosen && domainValid && !certificateCovers(chosen, domain) && html`<div class="small tone-warn">该证书不包含 ${domain}</div>`}
        </div>`;
      },
    });
  } else if (draft.httpsMode === 'acme') {
    perPanelCols.push(
      {
        title: 'ACME 账户',
        render: (m) => html`<select value=${effective(m.conn.profile.id, 'acme')} onChange=${(e: SelectEvent) => override('acme', m.conn.profile.id, e.currentTarget.value)}>
          ${m.acme.length === 0 && html`<option value="">（面板暂无 ACME 账户）</option>`}
          ${m.acme.map((a) => html`<option key=${a.id} value=${String(a.id)}>${a.type} · ${a.email}</option>`)}
        </select>`,
      },
      {
        title: 'DNS 账户',
        render: (m) => html`<select value=${effective(m.conn.profile.id, 'dns')} onChange=${(e: SelectEvent) => override('dns', m.conn.profile.id, e.currentTarget.value)}>
          ${m.dns.length === 0 && html`<option value="">（面板暂无 DNS 账户）</option>`}
          ${m.dns.map((d) => html`<option key=${d.id} value=${String(d.id)}>${d.name} · ${d.type}</option>`)}
        </select>`,
      },
    );
  }

  return html`<div>
    <${Card} title="新建反向代理" subtitle="同一份配置可同步下发到多台 1Panel；别名、分组、证书等已按域名与面板自动填写，可直接修改" actions=${html`<${Btn} kind="ghost" disabled=${running} onClick=${onCancel}>收起</${Btn}>`}>
      <div class="section-title">目标面板（${toCreate.length} 台将创建${conflicts.size ? `，${conflicts.size} 台因域名已存在将跳过` : ''}）</div>
      ${metaQ.error && html`<${ErrorBox} error=${metaQ.error} onRetry=${metaQ.refresh} />`}
      ${targets.length === 0 && html`<div class="warn-box">没有可用的面板，请先在上方勾选或到「设置」添加 1Panel。</div>`}
      <div class="panel-list">
        ${targets.map((t) => {
          const m = metaById.get(t.profile.id);
          const isConflict = conflicts.has(t.profile.id);
          return html`<div key=${t.profile.id} class=${cls('panel-item', (isConflict || (m && m.error)) && 'off')}>
            <div class="row between"><strong>${panelLabel(t.profile)}</strong>${isConflict ? html`<${Badge} tone="warn">域名已存在，将跳过</${Badge}>` : ready.includes(t) ? html`<${Badge} tone="ok">将创建</${Badge}>` : html`<${Badge} tone="warn">待配置</${Badge}>`}</div>
            <div class="muted small mono">${t.profile.baseUrl}</div>
            ${m?.error && html`<div class="small tone-bad">${m.error}</div>`}
          </div>`;
        })}
      </div>

      <div class="section-title">域名</div>
      <div class="form-grid">
        <${Field} label="主域名" hint=${draft.domain && !domainValid ? '需为域名或 IP（可带 :端口），不能是泛域名' : conflicts.size && domainValid ? `${conflicts.size} 台面板已存在该域名` : ''}>
          <input class="mono" value=${draft.domain} placeholder="gitlab.example.com" onInput=${(e: InputEvent) => onDomain(e.currentTarget.value)} />
        </${Field}>
        <${Field} label="别名（站点目录名，默认取主域名）" hint=${draft.alias && !aliasValid ? '需以字母、数字或 _ 开头，仅含字母、数字、.、-、_，且不能是 default' : ''}>
          <div class="row">
            <input class="mono" value=${draft.alias} placeholder="gitlab.example.com" onInput=${(e: InputEvent) => set({ alias: e.currentTarget.value, aliasTouched: true })} />
            <${Btn} size="sm" kind="ghost" disabled=${!domain} onClick=${() => set({ alias: sanitizeAlias(domain), aliasTouched: false })} title="按主域名重新生成">重新生成</${Btn}>
          </div>
        </${Field}>
      </div>
      ${suffixes.length > 0 && html`<div class="row mt small"><span class="muted">常用后缀：</span><div class="chips">${suffixes.map((s) => html`<button type="button" key=${s} class="chip" title=${`拼接为 …${s}`} onClick=${() => onDomain(composeDomain(draft.domain, s))}>${s}</button>`)}</div></div>`}
      <div class="form-grid mt">
        <${Field} label="其他域名 / 泛域名（每行一个，可选）" hint=${!othersValid ? '存在格式无效的域名' : others.length ? `${others.length} 个附加域名` : '例如 www.example.com 或 *.example.com'}>
          <textarea value=${draft.otherDomains} placeholder=${'www.example.com\n*.example.com'} onInput=${(e: TextAreaEvent) => set({ otherDomains: e.currentTarget.value })}></textarea>
        </${Field}>
        <${Field} label="监听端口" hint=${!listenPortValid ? '端口范围 1–65535' : '留空使用面板默认 HTTP 端口（通常 80）'}>
          <input class="mono" inputmode="numeric" value=${draft.listenPort} placeholder="默认" onInput=${(e: InputEvent) => set({ listenPort: e.currentTarget.value.replace(/\D/g, '') })} />
        </${Field}>
      </div>

      <div class="section-title">反向代理指向（内网服务器）</div>
      <div class="form-grid">
        <${Field} label="协议">
          <select value=${draft.scheme} onChange=${(e: SelectEvent) => {
            const scheme = e.currentTarget.value === 'https' ? 'https' : 'http';
            set({ scheme, targetPort: draft.targetPort === '80' || draft.targetPort === '443' ? (scheme === 'https' ? '443' : '80') : draft.targetPort });
          }}>
            <option value="http">http://</option><option value="https">https://</option>
          </select>
        </${Field}>
        <${Field} label="内网服务器 IP / 主机名" hint=${host && !isValidHostname(host) ? 'IP 或主机名格式无效' : router && lanHosts.length ? `可从路由器 ${hostDisplayName(router.profile.name, router.profile.baseUrl)} 的 DHCP 中选择` : '在右上角选择路由器后可从 DHCP 静态绑定中快速选择'}>
          <input class="mono" value=${draft.targetHost} placeholder="192.168.1.10" onInput=${(e: InputEvent) => set({ targetHost: e.currentTarget.value.trim() })} list="onepanel-lan-hosts" />
          <datalist id="onepanel-lan-hosts">
            ${lanHosts.map((h) => html`<option key=${h.ip} value=${h.ip}>${h.name || h.ip}</option>`)}
          </datalist>
          ${lanHosts.length > 0 && html`<select value="" onChange=${(e: SelectEvent) => { if (e.currentTarget.value) set({ targetHost: e.currentTarget.value }); }}>
            <option value="">从 DHCP 静态绑定 / 租约选择…</option>
            ${lanHosts.map((h) => html`<option key=${h.ip} value=${h.ip}>${h.name ? `${h.name} (${h.ip})` : h.ip}</option>`)}
          </select>`}
        </${Field}>
        <${Field} label="端口" hint=${!(targetPort >= 1 && targetPort <= 65535) ? '端口范围 1–65535' : ''}>
          <input class="mono" inputmode="numeric" value=${draft.targetPort} onInput=${(e: InputEvent) => set({ targetPort: e.currentTarget.value.replace(/\D/g, '') })} />
          <div class="chips">${portChips.map((p) => html`<button type="button" key=${p} class=${cls('chip', String(p) === draft.targetPort && 'active')} onClick=${() => set({ targetPort: String(p) })}>${p}</button>`)}</div>
        </${Field}>
        <${Field} label="透传 Host 头" hint="上游按该 Host 识别站点；一般保持 $host">
          <select value=${draft.hostHeader} onChange=${(e: SelectEvent) => set({ hostHeader: e.currentTarget.value as Draft['hostHeader'] })}>
            ${HOST_HEADER_OPTIONS.map((o) => html`<option key=${o.value} value=${o.value}>${o.label}</option>`)}
          </select>
          ${draft.hostHeader === 'custom' && html`<input class="mono" value=${draft.customHostHeader} placeholder="upstream.example.com" onInput=${(e: InputEvent) => set({ customHostHeader: e.currentTarget.value })} />`}
        </${Field}>
        <${Field} label="备注（可选）"><input value=${draft.remark} placeholder="内网 GitLab" onInput=${(e: InputEvent) => set({ remark: e.currentTarget.value })} /></${Field}>
      </div>
      <div class="info-box">反代目标预览：<span class="mono">${target ?? '（请填写内网服务器与端口）'}</span> → 访问 <span class="mono">${domain || '主域名'}</span> 时转发${proxyHost && proxyHost !== '$host' ? html`，Host 头为 <span class="mono">${proxyHost}</span>` : ''}。</div>

      <div class="section-title">HTTPS 证书</div>
      <div class="form-grid">
        <${Field} label="证书方式">
          <select value=${draft.httpsMode} onChange=${(e: SelectEvent) => set({ httpsMode: e.currentTarget.value as HttpsMode })}>
            ${HTTPS_MODES.map((m) => html`<option key=${m.value} value=${m.value}>${m.label}</option>`)}
          </select>
        </${Field}>
        ${draft.httpsMode !== 'none' && html`<${Field} label="HTTP 访问方式">
          <select value=${draft.httpConfig} onChange=${(e: SelectEvent) => set({ httpConfig: e.currentTarget.value as HttpConfig })}>
            ${HTTP_CONFIGS.map((c) => html`<option key=${c.value} value=${c.value}>${c.label}</option>`)}
          </select>
        </${Field}>`}
      </div>
      ${draft.httpsMode === 'manual' && html`<div class="form-grid mt">
        <${Field} label="证书（PEM，可多张串联）" hint=${draft.certText && !looksLikeCertificate(draft.certText) ? '内容不像 PEM 证书（需含 BEGIN CERTIFICATE）' : ''}>
          <div class="row"><input type="file" accept=".pem,.crt,.cer,.txt" onChange=${(e: FileEvent) => void readFile(e.currentTarget.files?.[0], (certText) => set({ certText }))} /></div>
          <textarea class="cert" value=${draft.certText} placeholder="-----BEGIN CERTIFICATE-----" onInput=${(e: TextAreaEvent) => set({ certText: e.currentTarget.value })}></textarea>
        </${Field}>
        <${Field} label="私钥（PEM）" hint=${draft.keyText && !looksLikePrivateKey(draft.keyText) ? '内容不像 PEM 私钥（需含 PRIVATE KEY）' : ''}>
          <div class="row"><input type="file" accept=".key,.pem,.txt" onChange=${(e: FileEvent) => void readFile(e.currentTarget.files?.[0], (keyText) => set({ keyText }))} /></div>
          <textarea class="cert" value=${draft.keyText} placeholder="-----BEGIN PRIVATE KEY-----" onInput=${(e: TextAreaEvent) => set({ keyText: e.currentTarget.value })}></textarea>
        </${Field}>
      </div>`}
      <div class="section-title">各面板的分组与证书（自动填写，可修改）</div>
      <${DataTable} columns=${perPanelCols} rows=${meta} rowKey=${(m: PanelMeta) => m.conn.profile.id} empty=${metaQ.loading ? '加载面板分组与证书…' : '没有可用的面板'} compact />
      ${draft.httpsMode === 'acme' && html`<div class="info-box">通过面板已有的 ACME 账户与 DNS 账户申请证书（DNS-01 验证，自动续期）；签发通常需要十几秒到几分钟，期间请勿关闭页面。</div>`}

      <div class="row mt">
        <${Btn} kind="primary" disabled=${!canSubmit} onClick=${() => void run()}>${running ? html`<${Spinner} />` : `在 ${toCreate.length} 台面板创建`}</${Btn}>
        <${Btn} kind="ghost" disabled=${running} onClick=${() => setDraft(EMPTY_DRAFT)}>清空表单</${Btn}>
        ${!formValid && html`<span class="muted small">请补全主域名、内网服务器等必填项</span>`}
      </div>
      ${Object.keys(results).length > 0 && html`<div class="mt">
        <h4>执行结果</h4>
        <${DataTable} columns=${resultCols} rows=${targets} rowKey=${(t: Online) => t.profile.id} compact />
      </div>`}
    </${Card}>
  </div>`;
}


// ---------- 快捷添加反向代理（域名 / 目标 / 证书，其余参数自动推断） ----------

const CERT_NONE = '';
const CERT_AUTO = 'auto';

interface QuickMeta {
  conn: Online;
  groups: PanelGroup[];
  certificates: PanelCertificate[];
  error: string | null;
}

function QuickAddProxy({ targets, sites, router, onDeployed, onMore }: { targets: Online[]; sites: PanelSites[]; router: RouterContext | null; onDeployed: () => void; onMore: () => void }) {
  const [domain, setDomain] = useState('');
  const [target, setTarget] = useState('');
  const [certChoice, setCertChoice] = useState(CERT_NONE);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<{ label: string; level: 'ok' | 'skip' | 'bad'; message: string }[] | null>(null);

  const targetKey = targets.map((t) => t.profile.id).join('|');
  const metaQ = useAsync(
    () =>
      Promise.all(
        targets.map(async (conn): Promise<QuickMeta> => {
          try {
            const [groups, certificates] = await Promise.all([conn.client.groups(), conn.client.certificates()]);
            return { conn, groups, certificates, error: null };
          } catch (e) {
            return { conn, groups: [], certificates: [], error: errMsg(e) };
          }
        }),
      ),
    [targetKey],
  );
  const lanQ = useAsync(() => loadLanHosts(router), [router]);
  const lanHosts = lanQ.data ?? [];
  const metas = metaQ.data ?? [];
  const metaById = new Map(metas.map((m) => [m.conn.profile.id, m]));

  const d = domain.trim().toLowerCase();
  const domainValid = isValidSiteDomain(d) && !d.startsWith('*.');
  const proxy = normalizeProxyTarget(target);
  const alias = domainValid ? sanitizeAlias(d) : '';
  const aliasOk = alias !== '' && isValidAlias(alias);
  const conflicts = domainValid ? sites.filter((p) => p.sites.some((w) => hostOnly(w.primaryDomain) === d)) : [];
  const groupIdFor = (m: QuickMeta): number => Number((m.groups.find((g) => g.isDefault) ?? m.groups[0])?.id ?? 0);
  // HTTPS 自动推断：不选证书仅 HTTP；「自动」按域名匹配各面板已有证书；指定证书则仅该面板启用 HTTPS，其余跳过。
  const planFor = (m: QuickMeta): { plan: HttpsPlan; skip: string | null } => {
    if (certChoice === CERT_NONE) return { plan: { mode: 'none' }, skip: null };
    const [pid, cid] = certChoice.split(':');
    const cert =
      certChoice === CERT_AUTO
        ? pickCertificate(m.certificates, d)
        : pid === m.conn.profile.id
          ? m.certificates.find((c) => String(c.id) === cid)
          : undefined;
    return cert?.hasPem
      ? { plan: { mode: 'existing', websiteSSLId: cert.id, httpConfig: 'HTTPToHTTPS' }, skip: null }
      : { plan: { mode: 'none' }, skip: certChoice === CERT_AUTO ? '没有覆盖该域名的证书' : '未指定该面板的证书' };
  };
  const planByPanel = new Map(metas.filter((m) => !m.error && groupIdFor(m) > 0).map((m) => [m.conn.profile.id, planFor(m)]));
  const conflictIds = new Set(conflicts.map((p) => p.conn.profile.id));
  const toCreate = metas.filter((m) => planByPanel.get(m.conn.profile.id)?.skip === null && !conflictIds.has(m.conn.profile.id));
  const canSubmit = !running && domainValid && aliasOk && proxy !== null && toCreate.length > 0;

  const run = async () => {
    if (!domainValid || !aliasOk || !proxy) return;
    setRunning(true);
    setResults([]);
    const out: { label: string; level: 'ok' | 'skip' | 'bad'; message: string }[] = [];
    for (const t of targets) {
      const label = panelLabel(t.profile);
      const m = metaById.get(t.profile.id);
      if (conflictIds.has(t.profile.id)) {
        out.push({ label, level: 'skip', message: '该面板已存在该域名' });
        continue;
      }
      if (!m || m.error || groupIdFor(m) === 0) {
        out.push({ label, level: 'skip', message: m?.error ? `连接失败：${m.error}` : '没有可用的网站分组' });
        continue;
      }
      const { plan, skip } = planFor(m);
      if (skip) {
        out.push({ label, level: 'skip', message: skip });
        continue;
      }
      try {
        const res = await deployProxySite(t.client, { primaryDomain: d, alias, otherDomains: [], listenPort: 0, proxy, groupId: groupIdFor(m), remark: '', https: plan });
        out.push({ label, level: 'ok', message: plan.mode === 'existing' ? `已创建并启用 HTTPS：${res.url}` : `已创建（仅 HTTP）：${res.url}` });
      } catch (e) {
        out.push({ label, level: 'bad', message: errMsg(e) });
      }
    }
    setResults(out);
    setRunning(false);
    toast(out.some((r) => r.level === 'ok') ? 'ok' : 'error', out.some((r) => r.level === 'ok') ? '反向代理创建完成' : '没有创建成功的面板');
    onDeployed();
  };

  return html`<${Card} title="快捷添加反向代理" subtitle="只需域名、反代目标与证书：选了证书自动启用 HTTPS（HTTP 自动跳转），不选则仅 HTTP；别名、分组、端口等其余参数按默认值自动处理" actions=${html`<${Btn} size="sm" kind="ghost" onClick=${onMore}>更多设置</${Btn}>`}>
    ${targets.length === 0
      ? html`<div class="warn-box">没有可用的面板：等待连接，或在下方「1Panel 面板」卡片点击选择，或到 <a href="#settings">设置</a> 添加面板。</div>`
      : html`<div>
          <div class="form-grid">
            <${Field} label="域名" hint=${domain && !domainValid ? '需为域名或 IP（可带 :端口），不能是泛域名' : conflicts.length > 0 ? `${conflicts.map((p) => panelLabel(p.conn.profile)).join('、')} 已存在该域名，将在这些面板跳过` : '即访问该站点使用的域名'}>
              <input class="mono" value=${domain} placeholder="gitlab.example.com" onInput=${(e: InputEvent) => setDomain(e.currentTarget.value)} />
            </${Field}>
            <${Field} label="目标（转发到内网服务）" hint=${target && !proxy ? '格式：IP或主机名[:端口]，或 http(s)://…，不含路径' : proxy ? `转发到 ${proxy}` : '例如 192.168.1.10:3000，可从下拉中选择 DHCP 主机'}>
              <input class="mono" value=${target} placeholder="192.168.1.10:3000" onInput=${(e: InputEvent) => setTarget(e.currentTarget.value)} list="quickadd-lan-hosts" />
              <datalist id="quickadd-lan-hosts">${lanHosts.map((h) => html`<option key=${h.ip} value=${h.ip}>${h.name || h.ip}</option>`)}</datalist>
            </${Field}>
            <${Field} label="证书（决定是否启用 HTTPS）" hint=${certChoice === CERT_AUTO ? '按域名自动匹配各面板已有证书，无匹配证书的面板将跳过' : certChoice === CERT_NONE ? '不启用 HTTPS，仅 HTTP 访问' : '仅所选证书所在面板启用 HTTPS，其余面板跳过'}>
              <select value=${certChoice} onChange=${(e: SelectEvent) => setCertChoice(e.currentTarget.value)}>
                <option value=${CERT_NONE}>不使用证书（仅 HTTP）</option>
                <option value=${CERT_AUTO}>自动匹配面板已有证书（按域名）</option>
                ${metas.flatMap((m) => m.certificates.filter((c) => c.hasPem).map((c) => html`<option key=${`${m.conn.profile.id}:${c.id}`} value=${`${m.conn.profile.id}:${c.id}`}>指定证书：${panelLabel(m.conn.profile)} · ${c.primaryDomain} · ${c.expireDate.slice(0, 10)}</option>`))}
              </select>
            </${Field}>
          </div>
          <div class="row mt">
            <${Btn} kind="primary" disabled=${!canSubmit} onClick=${() => void run()}>${running ? html`<${Spinner} />` : `在 ${toCreate.length} 台面板创建`}</${Btn}>
            ${!running && !canSubmit && targets.length > 0 && html`<span class="muted small">${!domainValid || !aliasOk || !proxy ? '请填写有效的域名与目标' : '没有满足条件的面板（检查证书 / 分组，或域名已存在）'}</span>`}
            ${metaQ.loading && html`<${Spinner} />`}
          </div>
          ${results && results.length > 0 && html`<div class="mt small">
            ${results.map((r, i) => html`<div key=${i}><span class=${r.level === 'ok' ? 'tone-ok' : r.level === 'skip' ? 'tone-warn' : 'tone-bad'}>${r.label}：${r.level === 'ok' ? '成功' : r.level === 'skip' ? '跳过' : '失败'}</span> <span class="muted">${r.message}</span></div>`)}
          </div>`}
        </div>`}
  </${Card}>`;
}

// ---------- 站点编辑器（反代 / HTTPS / 域名） ----------

interface EditorProps {
  editor: EditorState;
  allConns: PanelConn[];
  onDone: () => void;
  onCancel: () => void;
}

function Editor(props: EditorProps) {
  const { kind } = props.editor;
  if (kind === 'proxy') return html`<${ProxyEditor} ...${props} />`;
  if (kind === 'https') return html`<${HttpsEditor} ...${props} />`;
  return html`<${DomainEditor} ...${props} />`;
}

function SiteCopyBtn({ sources, allConns, onCopied }: { sources: SiteRow[]; allConns: PanelConn[]; onCopied: () => void }) {
  const isSingle = sources.length === 1;
  const soleSourceId = sources.every((s) => s.conn.profile.id === sources[0]?.conn.profile.id) ? sources[0]?.conn.profile.id : null;
  const others = allConns.filter((c) => c.profile.id !== soleSourceId);
  const online = others.filter(isOnline);
  const hasHttps = sources.some((s) => s.site.protocol === 'HTTPS');
  const [matchHttps, setMatchHttps] = useState(hasHttps);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [results, setResults] = useState<Record<string, CopyOutcome>>({});
  const allProxy = sources.length > 0 && sources.every((s) => s.site.type === PROXY_TYPE);
  const pendingOnline = online.filter((c) => results[c.profile.id]?.status !== 'ok');

  const runOne = async (target: Online): Promise<CopyOutcome> => {
    setBusyId(target.profile.id);
    const label = panelLabel(target.profile);
    try {
      const outcome = await copyPanelWebsites(
        sources.map((s) => ({ sourcePanelId: s.conn.profile.id, sourceClient: s.conn.client, site: s.site })),
        target.profile.id,
        target.client,
        { matchHttps },
      );
      setResults((prev) => ({ ...prev, [target.profile.id]: outcome }));
      toast(outcome.status === 'error' ? 'error' : outcome.status === 'ok' ? 'ok' : 'info', `${label}：${outcome.message}`);
      if (outcome.status === 'ok') onCopied();
      return outcome;
    } catch (e) {
      const outcome: CopyOutcome = { status: 'error', message: errMsg(e) };
      setResults((prev) => ({ ...prev, [target.profile.id]: outcome }));
      toast('error', `${label}：${outcome.message}`);
      return outcome;
    } finally {
      setBusyId(null);
    }
  };

  const runAll = async () => {
    if (pendingOnline.length === 0) return;
    setBulkBusy(true);
    let okCount = 0;
    let skipCount = 0;
    let errCount = 0;
    for (const target of pendingOnline) {
      const out = await runOne(target);
      if (out.status === 'ok') okCount++;
      else if (out.status === 'skip') skipCount++;
      else errCount++;
    }
    setBulkBusy(false);
    toast(errCount > 0 && okCount === 0 ? 'error' : 'ok', `批量复制完成：成功 ${okCount} · 跳过 ${skipCount} · 失败 ${errCount}`);
  };

  const title = isSingle ? `复制到：${sources[0]!.site.primaryDomain}` : `批量复制 ${sources.length} 个网站`;

  return html`<${CopyPopover}
    title=${title}
    disabled=${!allProxy}
    tooltip=${allProxy ? '直接选择目标 1Panel 面板完成复制' : '仅反向代理站点支持直接复制，可在「域名」中复制域名'}
  >
    ${others.length === 0
      ? html`<div class="small muted">还没有其他 1Panel 面板，请先到 <a href="#settings">设置</a> 添加。</div>`
      : html`<div style="display:flex;flex-direction:column;gap:8px">
          ${!isSingle && soleSourceId === null && html`<div class="small muted">已选网站来自多个面板，每个站点会自动跳过自身所在面板。</div>`}
          ${hasHttps && html`<label class="checkbox small">
            <input type="checkbox" disabled=${busyId !== null || bulkBusy} checked=${matchHttps} onChange=${(e: InputEvent) => setMatchHttps((e.currentTarget as HTMLInputElement).checked)} />
            <span>自动匹配目标面板已有 HTTPS 证书</span>
          </label>`}
          <div class="copy-pop-list">
            ${others.map((c) => {
              const off = !isOnline(c);
              const res = results[c.profile.id];
              const isBusy = busyId === c.profile.id;
              const badge = res ? COPY_STATUS_BADGE[res.status] : null;
              const disabled = off || bulkBusy || isBusy || busyId !== null || res?.status === 'ok';
              return html`<div key=${c.profile.id}>
                <button
                  type="button"
                  class=${cls('copy-pop-item', res && `is-${res.status}`)}
                  disabled=${disabled}
                  onClick=${() => { if (isOnline(c)) void runOne(c); }}
                >
                  <div class="row between" style="width:100%">
                    <span class="row" style="gap:6px;min-width:0">
                      <${Dot} status=${off ? 'bad' : 'ok'} />
                      <strong class="ellipsis">${panelLabel(c.profile)}</strong>
                    </span>
                    ${isBusy
                      ? html`<${Spinner} />`
                      : badge
                        ? html`<${Badge} tone=${badge.tone}>${badge.label}</${Badge}>`
                        : off
                          ? html`<span class="small tone-bad">不可用</span>`
                          : html`<span class="small" style="color:var(--accent)">点击复制</span>`}
                  </div>
                  <div class=${`small ${res?.status === 'error' || off ? 'tone-bad' : 'muted mono'}`}>
                    ${res ? res.message : off ? (c.error ?? '未连接') : `${c.profile.baseUrl} · /api/${c.client.version}`}
                  </div>
                </button>
                ${res?.url && html`<div class="small" style="padding:2px 4px 0"><a href=${res.url} target="_blank" rel="noreferrer">打开网站 ↗</a></div>`}
              </div>`;
            })}
          </div>
          ${online.length > 1 && html`<div class="copy-pop-foot">
            <span class="small muted">点击单个面板立即复制</span>
            <${Btn} size="sm" kind="primary" disabled=${busyId !== null || bulkBusy || pendingOnline.length === 0} onClick=${() => void runAll()}>
              ${bulkBusy ? html`<${Spinner} />` : `全部复制（${pendingOnline.length}）`}
            </${Btn}>
          </div>`}
        </div>`}
  </${CopyPopover}>`;
}

const editorTitle = (p: Pick<EditorProps, 'editor' | 'onDone' | 'onCancel'>, label: string): string => `${label} · ${p.editor.site.primaryDomain} · ${panelLabel(p.editor.conn.profile)}`;

const editorActions = (p: Pick<EditorProps, 'editor' | 'onDone' | 'onCancel'>) => html`<${Btn} size="sm" kind="ghost" onClick=${p.onCancel}>关闭</${Btn}>`;

async function runEdit(busy: (on: boolean) => void, fail: (msg: string) => void, fn: () => Promise<unknown>, okText: string, after?: () => unknown) {
  busy(true);
  try {
    await fn();
    toast('ok', okText);
    await after?.();
  } catch (e) {
    fail(errMsg(e));
  } finally {
    busy(false);
  }
}

interface ProxyDraft {
  operate: 'create' | 'edit';
  name: string;
  modifier: string;
  match: string;
  proxyPass: string;
  proxyHost: string;
  sni: boolean;
  cache: boolean;
}

function ProxyEditor({ editor, onDone, onCancel }: EditorProps) {
  const { client } = editor.conn;
  const site = editor.site;
  const q = useAsync(() => client.proxies(site.id), [client, site.id]);
  const [draft, setDraft] = useState<ProxyDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const fail = (m: string) => setMsg(m);
  const set = (patch: Partial<ProxyDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const startEdit = (p: PanelProxy) => {
    setMsg(null);
    setDraft({ operate: 'edit', name: p.name, modifier: p.modifier || '^~', match: p.match, proxyPass: p.proxyPass, proxyHost: p.proxyHost || '$host', sni: p.sni, cache: p.cache });
  };
  const startNew = () => {
    setMsg(null);
    setDraft({ operate: 'create', name: '', modifier: '^~', match: '/', proxyPass: 'http://', proxyHost: '$host', sni: false, cache: false });
  };
  const target = draft ? normalizeProxyPass(draft.proxyPass) : null;
  const canSave = !!draft && !!target && PROXY_NAME_RE.test(draft.name) && draft.match.trim() !== '' && draft.proxyHost.trim() !== '' && !busy;
  const save = () =>
    draft &&
    runEdit(
      setBusy,
      fail,
      async () => {
        await client.upsertProxy({ websiteId: site.id, operate: draft.operate, name: draft.name, modifier: draft.modifier, match: draft.match.trim(), proxyPass: target ?? '', proxyHost: draft.proxyHost.trim(), sni: draft.sni, cache: draft.cache });
        setDraft(null);
      },
      '反向代理已保存，OpenResty 已重载',
      () => q.refresh(),
    );
  const cols: Column<PanelProxy>[] = [
    { title: '规则', render: (p) => html`<div><span class="mono">${p.name}</span> <span class="muted small">${p.enable ? '' : '· 已停用'}</span>${p.serviceStatus ? html`<div class="muted small">上游：${p.serviceStatus}</div>` : ''}</div>` },
    { title: '匹配', render: (p) => html`<span class="mono">${p.modifier || '='} ${p.match}</span>` },
    { title: '转发到', render: (p) => html`<div class="mono">${p.proxyPass}</div><div class="muted small">Host ${p.proxyHost}${p.cache ? ' · 缓存' : ''}</div>` },
    {
      title: '',
      render: (p) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => startEdit(p)}>编辑</${Btn}>
        <${Btn} size="sm" kind="ghost" disabled=${busy} onClick=${() => void runEdit(setBusy, fail, () => client.setProxyEnabled(site.id, p.name, !p.enable), p.enable ? '已停用该反代规则' : '已启用该反代规则', () => q.refresh())}>${p.enable ? '停用' : '启用'}</${Btn}>
        <${Btn} size="sm" kind="danger" disabled=${busy} onClick=${() => void (confirm(`删除反代规则「${p.name}」？`) ? runEdit(setBusy, fail, () => client.deleteProxy(site.id, p.name), '反代规则已删除', () => q.refresh()) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];
  return html`<${Card} title=${editorTitle({ editor, onDone, onCancel }, '反向代理')} subtitle="修改后立即重载 OpenResty；根规则 root 匹配 / 即整站转发" actions=${editorActions({ editor, onDone, onCancel })}>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <${DataTable} columns=${cols} rows=${q.data ?? []} rowKey=${(p: PanelProxy) => p.name} empty=${q.loading ? '加载中…' : '没有反代规则'} compact />
    <div class="row mt mb">
      <${Btn} size="sm" kind="primary" disabled=${busy || !!draft} onClick=${startNew}>新增反代路径</${Btn}>
      ${busy && html`<${Spinner} />`}
      ${msg && html`<span class="small tone-bad">${msg}</span>`}
    </div>
    ${draft && html`<div class="form-grid">
      <${Field} label="规则名称（文件名）" hint=${draft.name && !PROXY_NAME_RE.test(draft.name) ? '仅字母、数字、- 和 _' : draft.operate === 'edit' ? '编辑时不可改名' : ''}>
        <input class="mono" value=${draft.name} disabled=${draft.operate === 'edit'} placeholder=${draft.operate === 'create' ? 'api' : ''} onInput=${(e: InputEvent) => set({ name: e.currentTarget.value.trim() })} />
      </${Field}>
      <${Field} label="匹配方式">
        <select value=${draft.modifier} onChange=${(e: SelectEvent) => set({ modifier: e.currentTarget.value })}>${PROXY_MODIFIERS.map((m) => html`<option key=${m.value} value=${m.value}>${m.label}</option>`)}</select>
      </${Field}>
      <${Field} label="路径"><input class="mono" value=${draft.match} placeholder="/" onInput=${(e: InputEvent) => set({ match: e.currentTarget.value })} /></${Field}>
      <${Field} label="转发到（proxy_pass）" hint=${draft.proxyPass && !target ? '格式：http(s)://IP 或域名[:端口][/路径]' : target && target !== draft.proxyPass.trim() ? `将保存为 ${target}` : ''}>
        <input class="mono" value=${draft.proxyPass} placeholder="http://192.168.1.10:3000" onInput=${(e: InputEvent) => set({ proxyPass: e.currentTarget.value })} />
      </${Field}>
      <${Field} label="透传 Host 头">
        <input class="mono" value=${draft.proxyHost} placeholder="$host" onInput=${(e: InputEvent) => set({ proxyHost: e.currentTarget.value })} />
      </${Field}>
      <${Field} label="选项">
        <div class="row">
          <label class="checkbox"><input type="checkbox" checked=${draft.sni} onChange=${(e: InputEvent) => set({ sni: (e.currentTarget as HTMLInputElement).checked })} /> SNI（上游为 HTTPS 时发送域名）</label>
          <label class="checkbox"><input type="checkbox" checked=${draft.cache} onChange=${(e: InputEvent) => set({ cache: (e.currentTarget as HTMLInputElement).checked })} /> 缓存</label>
        </div>
      </${Field}>
      <div class="actions">
        <${Btn} kind="primary" disabled=${!canSave} onClick=${save}>${busy ? html`<${Spinner} />` : '保存'}</${Btn}>
        <${Btn} kind="ghost" disabled=${busy} onClick=${() => setDraft(null)}>取消</${Btn}>
      </div>
    </div>`}
  </${Card}>`;
}

interface HttpsForm {
  enable: boolean;
  type: 'existed' | 'manual' | 'acme';
  certId: string;
  acmeId: string;
  dnsId: string;
  certText: string;
  keyText: string;
  httpConfig: HttpConfig;
  protocols: string[];
  hsts: boolean;
}

function HttpsEditor({ editor, onDone, onCancel }: EditorProps) {
  const { client } = editor.conn;
  const site = editor.site;
  const q = useAsync(() => Promise.all([client.httpsConfig(site.id), client.certificates(), client.acmeAccounts(), client.dnsAccounts(), client.domains(site.id)] as const), [client, site.id]);
  const [cfg, certs, acme, dns, domains] = q.data ?? [null, [], [], [], []];
  const [form, setForm] = useState<HttpsForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (cfg && !form) {
      setForm({
        enable: cfg.enable,
        type: 'existed',
        certId: cfg.ssl ? String(cfg.ssl.id) : '',
        acmeId: String(acme[0]?.id ?? ''),
        dnsId: String(dns[0]?.id ?? ''),
        certText: '',
        keyText: '',
        httpConfig: (cfg.httpConfig || 'HTTPToHTTPS') as HttpConfig,
        protocols: cfg.sslProtocol.length ? cfg.sslProtocol : DEFAULT_TLS_PROTOCOLS,
        hsts: cfg.hsts,
      });
    }
  }, [cfg, form, acme, dns]);
  const set = (patch: Partial<HttpsForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const primary = hostOnly(site.primaryDomain);
  const otherDomains = domains.map((d) => d.domain).filter((d) => d !== primary);
  const chosen = certs.find((c) => String(c.id) === form?.certId);
  const certReady = form?.type !== 'manual' || (looksLikeCertificate(form.certText) && looksLikePrivateKey(form.keyText));
  const canSave = !!form && certReady && (!form.enable || form.type !== 'existed' || form.certId !== '') && (!form.enable || form.type !== 'acme' || (form.acmeId !== '' && form.dnsId !== '')) && form.protocols.length > 0 && !busy;

  const save = async () => {
    if (!form) return;
    setMsg(null);
    setStep(null);
    await runEdit(
      setBusy,
      setMsg,
      async () => {
        if (!form.enable) {
          await client.updateHttps({ websiteId: site.id, enable: false, type: 'existed', httpConfig: form.httpConfig, sslProtocol: form.protocols, algorithm: DEFAULT_CIPHERS, hsts: form.hsts });
          return;
        }
        const plan: Exclude<HttpsPlan, { mode: 'none' }> =
          form.type === 'existed'
            ? { mode: 'existing', websiteSSLId: Number(form.certId), httpConfig: form.httpConfig }
            : form.type === 'manual'
              ? { mode: 'manual', certificate: form.certText, privateKey: form.keyText, httpConfig: form.httpConfig }
              : { mode: 'acme', acmeAccountId: Number(form.acmeId), dnsAccountId: Number(form.dnsId), httpConfig: form.httpConfig };
        await applyHttpsPlan(client, site.id, plan, { primaryDomain: primary, otherDomains }, setStep);
      },
      form.enable ? 'HTTPS 已启用，OpenResty 已重载' : '已关闭 HTTPS',
      onDone,
    );
    setStep(null);
  };

  const toggleProtocol = (p: string, on: boolean) => setForm((f) => (f ? { ...f, protocols: on ? [...f.protocols, p] : f.protocols.filter((x) => x !== p) } : f));

  return html`<${Card} title=${editorTitle({ editor, onDone, onCancel }, 'HTTPS')} subtitle=${cfg?.enable && cfg.ssl ? `当前证书：${cfg.ssl.primaryDomain} · ${cfg.ssl.status === 'ready' ? '已签发' : cfg.ssl.status} · 到期 ${cfg.ssl.expireDate.slice(0, 10)} · ${cfg.httpConfig}` : cfg && !cfg.enable ? '当前未启用 HTTPS' : ''} actions=${editorActions({ editor, onDone, onCancel })}>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    ${!form && !q.error && html`<${Spinner} />`}
    ${form && html`<div>
      <div class="row mb">
        <label class="checkbox"><input type="checkbox" checked=${form.enable} onChange=${(e: InputEvent) => set({ enable: (e.currentTarget as HTMLInputElement).checked })} /> <strong>启用 HTTPS</strong></label>
        ${busy && html`<span class="row" style="gap:6px"><${Spinner} />${step ?? '保存中…'}</span>`}
      </div>
      <div class="form-grid" style=${form.enable ? '' : 'opacity:0.55'}>
        <${Field} label="证书来源">
          <select value=${form.type} disabled=${!form.enable} onChange=${(e: SelectEvent) => set({ type: e.currentTarget.value as HttpsForm['type'] })}>
            <option value="existed">面板已有证书</option><option value="manual">手动导入（PEM）</option><option value="acme">申请新证书（ACME + DNS）</option>
          </select>
        </${Field}>
        <${Field} label="HTTP 访问方式">
          <select value=${form.httpConfig} disabled=${!form.enable} onChange=${(e: SelectEvent) => set({ httpConfig: e.currentTarget.value as HttpConfig })}>${HTTP_CONFIGS.map((c) => html`<option key=${c.value} value=${c.value}>${c.label}</option>`)}</select>
        </${Field}>
        <${Field} label="TLS 协议">
          <div class="row">${DEFAULT_TLS_PROTOCOLS.concat(form.protocols.filter((p) => !DEFAULT_TLS_PROTOCOLS.includes(p))).map((p) => html`<label key=${p} class="checkbox"><input type="checkbox" disabled=${!form.enable} checked=${form.protocols.includes(p)} onChange=${(e: InputEvent) => toggleProtocol(p, (e.currentTarget as HTMLInputElement).checked)} /> ${p.replace('TLSv', 'TLS ')}</label>`)}</div>
        </${Field}>
        <${Field} label="安全">
          <label class="checkbox"><input type="checkbox" disabled=${!form.enable} checked=${form.hsts} onChange=${(e: InputEvent) => set({ hsts: (e.currentTarget as HTMLInputElement).checked })} /> HSTS（强制浏览器使用 HTTPS）</label>
        </${Field}>
      </div>
      ${form.enable && form.type === 'existed' && html`<div class="form-grid mt">
        <${Field} label="证书" hint=${chosen && !certificateCovers(chosen, primary) ? `该证书不包含 ${primary}` : ''}>
          <select value=${form.certId} onChange=${(e: SelectEvent) => set({ certId: e.currentTarget.value })}>
            <option value="">（请选择）</option>
            ${certs.map((c) => html`<option key=${c.id} value=${String(c.id)} disabled=${!c.hasPem}>${c.primaryDomain} · ${c.status === 'ready' ? '已签发' : c.status} · ${c.expireDate.slice(0, 10)}</option>`)}
          </select>
        </${Field}>
      </div>`}
      ${form.enable && form.type === 'manual' && html`<div class="form-grid mt">
        <${Field} label="证书（PEM）" hint=${form.certText && !looksLikeCertificate(form.certText) ? '内容不像 PEM 证书' : ''}>
          <div class="row"><input type="file" accept=".pem,.crt,.cer,.txt" onChange=${(e: FileEvent) => void readFile(e.currentTarget.files?.[0], (certText) => set({ certText }))} /></div>
          <textarea class="cert" value=${form.certText} placeholder="-----BEGIN CERTIFICATE-----" onInput=${(e: TextAreaEvent) => set({ certText: e.currentTarget.value })}></textarea>
        </${Field}>
        <${Field} label="私钥（PEM）" hint=${form.keyText && !looksLikePrivateKey(form.keyText) ? '内容不像 PEM 私钥' : ''}>
          <div class="row"><input type="file" accept=".key,.pem,.txt" onChange=${(e: FileEvent) => void readFile(e.currentTarget.files?.[0], (keyText) => set({ keyText }))} /></div>
          <textarea class="cert" value=${form.keyText} placeholder="-----BEGIN PRIVATE KEY-----" onInput=${(e: TextAreaEvent) => set({ keyText: e.currentTarget.value })}></textarea>
        </${Field}>
      </div>`}
      ${form.enable && form.type === 'acme' && html`<div class="form-grid mt">
        <${Field} label="ACME 账户">
          <select value=${form.acmeId} onChange=${(e: SelectEvent) => set({ acmeId: e.currentTarget.value })}>
            ${acme.length === 0 && html`<option value="">（面板暂无 ACME 账户）</option>`}
            ${acme.map((a) => html`<option key=${a.id} value=${String(a.id)}>${a.type} · ${a.email}</option>`)}
          </select>
        </${Field}>
        <${Field} label="DNS 账户">
          <select value=${form.dnsId} onChange=${(e: SelectEvent) => set({ dnsId: e.currentTarget.value })}>
            ${dns.length === 0 && html`<option value="">（面板暂无 DNS 账户）</option>`}
            ${dns.map((d) => html`<option key=${d.id} value=${String(d.id)}>${d.name} · ${d.type}</option>`)}
          </select>
        </${Field}>
      </div>`}
      <div class="row mt">
        <${Btn} kind="primary" disabled=${!canSave} onClick=${() => void save()}>${busy ? html`<${Spinner} />` : '保存'}</${Btn}>
        ${msg && html`<span class="small tone-bad">${msg}</span>`}
      </div>
    </div>`}
  </${Card}>`;
}

function DomainEditor({ editor, allConns, onDone, onCancel }: EditorProps) {
  const { client } = editor.conn;
  const site = editor.site;
  const q = useAsync(() => client.domains(site.id), [client, site.id]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const domains = q.data ?? [];
  const port = domains[0]?.port ?? 0;
  const list = parseDomainList(text);
  const canAdd = list.length > 0 && list.every(isValidSiteDomain) && list.every((d) => !domains.some((x) => x.domain === d)) && !busy;
  const domainKey = (d: PanelDomain) => `${d.id}:${d.domain}`;
  const domainKeys = domains.map(domainKey);
  const domainSel = useSelection(domainKeys);
  const pickedDomains = domains.filter((d) => domainSel.has(domainKey(d)));
  const cols: Column<PanelDomain>[] = [
    {
      title: html`<${SelectAllCheck} checked=${domainSel.allChecked} indeterminate=${domainSel.someChecked} disabled=${domainKeys.length === 0} onChange=${domainSel.toggleAll} />`,
      class: 'col-check',
      render: (d) => {
        const k = domainKey(d);
        return html`<${RowCheck} checked=${domainSel.has(k)} onChange=${(on: boolean) => domainSel.toggle(k, on)} />`;
      },
    },
    { title: '域名', render: (d) => html`<span class="mono">${d.domain}</span>` },
    { title: '端口', render: (d) => String(d.port || port || '默认') },
    {
      title: '',
      render: (d) => html`<div class="cell-actions">
        <${DomainCopyBtn} domains=${[d]} sourceConn=${editor.conn} sourceSite=${site} allConns=${allConns} />
        <${Btn} size="sm" kind="danger" disabled=${busy || domains.length <= 1} title=${domains.length <= 1 ? '至少保留一个域名' : '删除域名'} onClick=${() => void (confirm(`删除域名 ${d.domain}？`) ? runEdit(setBusy, setMsg, () => client.deleteDomain(d.id), '域名已删除', () => q.refresh()) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];
  return html`<${Card} title=${editorTitle({ editor, onDone, onCancel }, '域名')} subtitle="为一个网站绑定多个域名或泛域名" actions=${editorActions({ editor, onDone, onCancel })}>
    ${q.error && html`<${ErrorBox} error=${q.error} onRetry=${q.refresh} />`}
    <${BatchCopyBar} count=${domainSel.count} unit="个域名" onClear=${domainSel.clear}>
      <${DomainCopyBtn} key=${`domains:${domainSel.keys.join('|')}`} domains=${pickedDomains} sourceConn=${editor.conn} sourceSite=${site} allConns=${allConns} />
    </${BatchCopyBar}>
    <${DataTable} columns=${cols} rows=${domains} rowKey=${domainKey} empty=${q.loading ? '加载中…' : ''} compact />
    <div class="form-grid mt">
      <${Field} label="新增域名（每行一个）" hint=${list.some((d) => !isValidSiteDomain(d)) ? '存在格式无效的域名' : port ? `监听端口 ${port}` : '使用面板默认端口'}>
        <textarea value=${text} placeholder=${'www.example.com\n*.example.com'} onInput=${(e: TextAreaEvent) => setText(e.currentTarget.value)}></textarea>
      </${Field}>
      <div class="actions">
        <${Btn} kind="primary" disabled=${!canAdd} onClick=${() => void runEdit(setBusy, setMsg, () => client.addDomains(site.id, list, port).then(() => setText('')), '域名已添加', () => q.refresh())}>${busy ? html`<${Spinner} />` : '添加'}</${Btn}>
        ${msg && html`<span class="small tone-bad">${msg}</span>`}
      </div>
    </div>
  </${Card}>`;
}

function DomainCopyBtn({ domains, sourceConn, sourceSite, allConns }: { domains: PanelDomain[]; sourceConn: Online; sourceSite: PanelWebsite; allConns: PanelConn[] }) {
  const isSingle = domains.length === 1;
  const others = allConns.filter((c) => c.profile.id !== sourceConn.profile.id);
  const onlineOthers = others.filter(isOnline);
  const onlineKey = onlineOthers.map((c) => c.profile.id).join('|');
  const [opened, setOpened] = useState(false);
  const [targetSiteIds, setTargetSiteIds] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [results, setResults] = useState<Record<string, CopyOutcome>>({});

  const sitesQ = useAsync(
    () =>
      Promise.all(
        onlineOthers.map(async (conn) => {
          try {
            return { id: conn.profile.id, sites: await conn.client.listWebsites(), error: null };
          } catch (e) {
            return { id: conn.profile.id, sites: [] as PanelWebsite[], error: errMsg(e) };
          }
        }),
      ),
    [onlineKey],
    { enabled: opened },
  );

  useEffect(() => {
    if (!sitesQ.data) return;
    const srcHost = hostOnly(sourceSite.primaryDomain).toLowerCase();
    const srcAlias = sourceSite.alias.toLowerCase();
    const nextIds: Record<string, number> = {};
    for (const p of sitesQ.data) {
      const match =
        p.sites.find((w) => hostOnly(w.primaryDomain).toLowerCase() === srcHost) ??
        p.sites.find((w) => w.alias.toLowerCase() === srcAlias);
      if (match) nextIds[p.id] = match.id;
      else if (p.sites[0]) nextIds[p.id] = p.sites[0].id;
    }
    setTargetSiteIds((prev) => ({ ...nextIds, ...prev }));
  }, [sitesQ.data]);

  const sitesByPanel = new Map((sitesQ.data ?? []).map((p) => [p.id, p]));
  const readyOnline = onlineOthers.filter((c) => {
    const p = sitesByPanel.get(c.profile.id);
    return !p?.error && Boolean(targetSiteIds[c.profile.id]);
  });
  const pendingOnline = readyOnline.filter((c) => results[c.profile.id]?.status !== 'ok');

  const runOne = async (target: Online): Promise<CopyOutcome | null> => {
    const siteId = targetSiteIds[target.profile.id];
    if (!siteId) return null;
    setBusyId(target.profile.id);
    const label = panelLabel(target.profile);
    try {
      const outcome = await copyPanelDomains(
        target.client,
        siteId,
        domains.map((d) => ({ domain: d.domain, port: d.port })),
      );
      setResults((prev) => ({ ...prev, [target.profile.id]: outcome }));
      toast(outcome.status === 'error' ? 'error' : outcome.status === 'ok' ? 'ok' : 'info', `${label}：${outcome.message}`);
      return outcome;
    } catch (e) {
      const outcome: CopyOutcome = { status: 'error', message: errMsg(e) };
      setResults((prev) => ({ ...prev, [target.profile.id]: outcome }));
      toast('error', `${label}：${outcome.message}`);
      return outcome;
    } finally {
      setBusyId(null);
    }
  };

  const runAll = async () => {
    if (pendingOnline.length === 0) return;
    setBulkBusy(true);
    let okCount = 0;
    let skipCount = 0;
    let errCount = 0;
    for (const target of pendingOnline) {
      const out = await runOne(target);
      if (out?.status === 'ok') okCount++;
      else if (out?.status === 'skip') skipCount++;
      else if (out?.status === 'error') errCount++;
    }
    setBulkBusy(false);
    toast(errCount > 0 && okCount === 0 ? 'error' : 'ok', `域名批量复制完成：成功 ${okCount} · 跳过 ${skipCount} · 失败 ${errCount}`);
  };

  const title = isSingle ? `复制域名：${domains[0]!.domain}` : `批量复制 ${domains.length} 个域名`;

  return html`<${CopyPopover}
    title=${title}
    tooltip="直接选择目标 1Panel 网站完成复制"
    onOpenChange=${(open: boolean) => { if (open) setOpened(true); }}
  >
    ${others.length === 0
      ? html`<div class="small muted">还没有其他 1Panel 面板，请先到 <a href="#settings">设置</a> 添加。</div>`
      : html`<div style="display:flex;flex-direction:column;gap:8px">
          ${sitesQ.loading && html`<div class="row small muted"><${Spinner} /> 正在加载目标网站…</div>`}
          <div class="copy-pop-list">
            ${others.map((c) => {
              const p = sitesByPanel.get(c.profile.id);
              const off = !isOnline(c) || Boolean(p?.error) || (p !== undefined && p.sites.length === 0);
              const val = targetSiteIds[c.profile.id] ? String(targetSiteIds[c.profile.id]) : '';
              const res = results[c.profile.id];
              const isBusy = busyId === c.profile.id;
              const badge = res ? COPY_STATUS_BADGE[res.status] : null;
              return html`<div key=${c.profile.id} class=${cls('copy-pop-item static', res && `is-${res.status}`)}>
                <div class="row between" style="width:100%">
                  <span class="row" style="gap:6px;min-width:0">
                    <${Dot} status=${off ? 'bad' : 'ok'} />
                    <strong class="ellipsis">${panelLabel(c.profile)}</strong>
                  </span>
                  ${badge
                    ? html`<${Badge} tone=${badge.tone}>${badge.label}</${Badge}>`
                    : html`<${Btn} size="sm" kind="primary" disabled=${off || !val || isBusy || busyId !== null || bulkBusy} onClick=${() => { if (isOnline(c)) void runOne(c); }}>
                        ${isBusy ? html`<${Spinner} />` : '复制'}
                      </${Btn}>`}
                </div>
                ${!isOnline(c)
                  ? html`<div class="small tone-bad">${c.error ?? '未连接'}</div>`
                  : p?.error
                    ? html`<div class="small tone-bad">${p.error}</div>`
                    : p && p.sites.length === 0
                      ? html`<div class="small muted">目标面板暂无网站</div>`
                      : html`<select
                          disabled=${busyId !== null || bulkBusy || !p}
                          value=${val}
                          onChange=${(e: SelectEvent) => {
                            const id = Number(e.currentTarget.value);
                            setTargetSiteIds((prev) => ({ ...prev, [c.profile.id]: id }));
                            setResults((prev) => {
                              if (!(c.profile.id in prev)) return prev;
                              const next = { ...prev };
                              delete next[c.profile.id];
                              return next;
                            });
                          }}
                        >
                          ${(p?.sites ?? []).map((w) => html`<option key=${w.id} value=${String(w.id)}>${w.primaryDomain}${w.alias && w.alias !== w.primaryDomain ? ` (${w.alias})` : ''}</option>`)}
                        </select>`}
                ${res && html`<div class=${`small ${res.status === 'error' ? 'tone-bad' : 'muted'}`}>${res.message}</div>`}
              </div>`;
            })}
          </div>
          ${readyOnline.length > 1 && html`<div class="copy-pop-foot">
            <span class="small muted">选好目标站点后点「复制」</span>
            <${Btn} size="sm" kind="primary" disabled=${busyId !== null || bulkBusy || pendingOnline.length === 0} onClick=${() => void runAll()}>
              ${bulkBusy ? html`<${Spinner} />` : `全部复制（${pendingOnline.length}）`}
            </${Btn}>
          </div>`}
        </div>`}
  </${CopyPopover}>`;
}
