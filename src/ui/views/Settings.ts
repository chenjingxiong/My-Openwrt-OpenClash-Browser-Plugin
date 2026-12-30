// 设置：路由器列表（增删改、连接测试）、miaomiaowuX、1Panel 面板、页面路由浮窗、偏好。
import { html } from 'htm/preact';
import { useState } from 'preact/hooks';
import { MiaoClient, ping } from '../../lib/miao/client';
import { connectPanel } from '../../lib/onepanel/client';
import { connectRouter } from '../../lib/router';
import { WebDavClient, resolveWebDavFileUrl } from '../../lib/webdav/client';
import { executeSync, fetchCloudSnapshot, formatSyncSummary, type SyncSnapshot } from '../../lib/webdav/sync';
import { hostDisplayName, miaoToken, normalizeBaseUrl, normalizeOverlayPrefs, DEFAULT_OVERLAY, withRouter, withoutRouter, panelApiKey, withPanel, withoutPanel, webdavPassword, type OnePanelProfile, type OverlayIcon, type OverlayPrefs, type RouterProfile, type RuleMode, type Settings, type SyncMode, type Theme } from '../../lib/settings';
import { OVERLAY_ICON_OPTIONS, overlayIconLabel, overlayIconSvg } from '../../lib/overlayProtocol';
import { MANAGED_RULE_NAME_DEFAULT } from '../../lib/miao/managedRule';
import { decryptText, encryptText } from '../../lib/crypto';
import { APP_VERSION } from '../../lib/defaults';
import { errMsg, fmtTime } from '../../lib/util';
import type { DashProps } from '../dashboard';
import { Badge, Btn, Card, DataTable, Dot, Field, Spinner, type Column, type InputEvent, type SelectEvent } from '../components';
import { toast } from '../hooks';

interface RouterForm {
  id: string | null;
  name: string;
  baseUrl: string;
  username: string;
  password: string;
  clashPort: string;
  clashSecret: string;
}

const EMPTY: RouterForm = { id: null, name: '', baseUrl: '', username: 'root', password: '', clashPort: '', clashSecret: '' };

const formInput = (f: RouterForm) => ({ id: f.id, name: f.name, baseUrl: f.baseUrl, username: f.username, password: f.password, clashPort: f.clashPort ? Number(f.clashPort) : null, clashSecret: f.clashSecret || null });

export function SettingsView({ dash }: { dash: DashProps }) {
  return html`<div>
    <${RoutersSection} dash=${dash} />
    <${MiaoSection} dash=${dash} />
    <${PanelsSection} dash=${dash} />
    <${WebDavSection} dash=${dash} />
    <${OverlaySection} dash=${dash} />
    <${PrefsSection} dash=${dash} />
    <${Card} title="关于"><div class="kv"><dt>版本</dt><dd>v${APP_VERSION}</dd><dt>项目</dt><dd><a href="https://github.com/chenjingxiong/My-Openwrt-OpenClash-Browser-Plugin" target="_blank" rel="noreferrer">My-Openwrt-OpenClash-Browser-Plugin</a></dd><dt>权限说明</dt><dd>路由器、订阅服务器、1Panel 面板与 WebDAV 的凭据以 AES-GCM 密文保存在插件本地存储，密钥与密文同存，用于防止明文泄露。</dd></div></${Card}>
  </div>`;
}

function RoutersSection({ dash }: { dash: DashProps }) {
  const [form, setForm] = useState<RouterForm | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const state = (id: string) => dash.routers.find((r) => r.profile.id === id);
  const startEdit = async (p: RouterProfile) => {
    const key = dash.settings.key;
    setTest(null);
    setForm({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      username: p.username,
      password: p.passwordEnc ? await decryptText(p.passwordEnc, key) : '',
      clashPort: p.clashPort?.toString() ?? '',
      clashSecret: p.clashSecretEnc ? await decryptText(p.clashSecretEnc, key) : '',
    });
  };
  const runTest = async () => {
    if (!form) return;
    setBusy(true);
    setTest({ ok: true, text: '连接中…' });
    try {
      const s = dash.settings;
      const candidate: RouterProfile = {
        id: form.id ?? 'candidate',
        name: form.name || form.baseUrl,
        baseUrl: normalizeBaseUrl(form.baseUrl),
        username: form.username.trim(),
        passwordEnc: await encryptText(form.password, s.key),
        clashPort: form.clashPort ? Number(form.clashPort) : null,
        clashSecretEnc: form.clashSecret ? await encryptText(form.clashSecret, s.key) : null,
      };
      const ctx = await connectRouter(candidate, s);
      const caps = Object.entries(ctx.caps).filter(([, v]) => v).map(([k]) => k);
      setTest({
        ok: true,
        text: `可连接（${ctx.latencyMs} ms）· 权限：${caps.join(', ') || '无'} · Clash API ${ctx.clashStatus === 'ok' ? `${ctx.clashVersion?.version ?? ''}` : ctx.clashStatus === 'auth' ? '密钥错误' : '不可达'}`,
      });
    } catch (e) {
      setTest({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!form) return;
    if (!form.baseUrl.trim() || !form.username.trim()) return toast('error', '请填写地址与用户名');
    if (!form.id && !form.password) return toast('error', '请填写密码');
    try {
      await dash.update((s) => withRouter(s, formInput(form)));
      toast('ok', '路由器已保存');
      setForm(null);
      dash.reload();
    } catch (e) {
      toast('error', `保存失败：${errMsg(e)}`);
    }
  };
  const cols: Column<RouterProfile>[] = [
    { title: '名称', render: (p) => html`<strong>${p.name}</strong>` },
    { title: '地址 / 用户', render: (p) => html`<span class="mono small">${p.baseUrl}</span><div class="muted small">${p.username}</div>` },
    {
      title: '状态',
      render: (p) => {
        const st = state(p.id);
        if (st?.error) return html`<span title=${st.error}><${Dot} status="bad" />不可达</span>`;
        if (!st?.ctx) return html`<span class="muted">检测中…</span>`;
        const full = st.ctx.caps.system;
        return html`<span title=${full ? 'root 完整权限' : '缺少 root 完整 ubus 权限，部分功能不可用'}><${Dot} status=${full ? 'ok' : 'warn'} />${full ? '权限完整' : '权限受限'} · ${st.ctx.latencyMs} ms</span>`;
      },
    },
    {
      title: 'Clash API',
      render: (p) => {
        const st = state(p.id);
        if (!st?.ctx) return '-';
        return st.ctx.clashStatus === 'ok' ? html`<${Badge} tone="ok">可用 ${st.ctx.clashVersion?.version ?? ''}</${Badge}>` : html`<${Badge} tone="warn">${st.ctx.clashStatus === 'auth' ? '密钥错误' : st.ctx.clashStatus === 'unconfigured' ? '未配置' : '不可达'}</${Badge}>`;
      },
    },
    {
      title: '',
      render: (p) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => void startEdit(p)}>编辑</${Btn}>
        <${Btn} size="sm" kind="danger" onClick=${() => void (confirm(`删除路由器「${p.name}」？`) ? dash.update((s) => withoutRouter(s, p.id)).then(() => dash.reload()) : void 0)}>删除</${Btn}>
      </div>`,
    },
  ];
  const set = (patch: Partial<RouterForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  return html`<${Card} title="路由器" subtitle="支持多台；修改地址/密码后点「测试连接」确认权限与 Clash API" actions=${html`<${Btn} kind="primary" onClick=${() => { setTest(null); setForm(EMPTY); }}>添加路由器</${Btn}>`}>
    <${DataTable} columns=${cols} rows=${dash.settings.routers} rowKey=${(p: RouterProfile) => p.id} empty="还没有路由器" />
    ${form && html`<div class="mt">
      <h4>${form.id ? '编辑路由器' : '添加路由器'}</h4>
      <div class="form-grid mt">
        <${Field} label="名称"><input value=${form.name} placeholder="路由器 1" onInput=${(e: InputEvent) => set({ name: e.currentTarget.value })} /></${Field}>
        <${Field} label="地址（IP 或域名，可带 http:// / https://）"><input class="mono" value=${form.baseUrl} placeholder="192.168.1.1" onInput=${(e: InputEvent) => set({ baseUrl: e.currentTarget.value })} /></${Field}>
        <${Field} label="用户名"><input value=${form.username} onInput=${(e: InputEvent) => set({ username: e.currentTarget.value })} /></${Field}>
        <${Field} label="密码" hint=${form.id ? '留空保持原密码' : ''}><input type="password" value=${form.password} autocomplete="new-password" onInput=${(e: InputEvent) => set({ password: e.currentTarget.value })} /></${Field}>
        <${Field} label="Clash API 端口" hint="留空自动读取 openclash.config.cn_port"><input class="mono" value=${form.clashPort} placeholder="9090" onInput=${(e: InputEvent) => set({ clashPort: e.currentTarget.value })} /></${Field}>
        <${Field} label="Clash API 密钥" hint="留空自动读取 dashboard_password；受限固件需手填"><input type="password" class="mono" value=${form.clashSecret} autocomplete="off" onInput=${(e: InputEvent) => set({ clashSecret: e.currentTarget.value })} /></${Field}>
      </div>
      <div class="row mt">
        <${Btn} kind="primary" disabled=${busy} onClick=${save}>保存</${Btn}>
        <${Btn} disabled=${busy} onClick=${runTest}>${busy ? html`<${Spinner} />` : '测试连接'}</${Btn}>
        <${Btn} kind="ghost" onClick=${() => setForm(null)}>取消</${Btn}>
        ${test && html`<span class=${`small ${test.ok ? '' : 'tone-bad'}`}>${test.text}</span>`}
      </div>
    </div>`}
  </${Card}>`;
}

function MiaoSection({ dash }: { dash: DashProps }) {
  const m = dash.settings.miao;
  const [baseUrl, setBaseUrl] = useState(m.baseUrl);
  const [token, setToken] = useState('');
  const [managedName, setManagedName] = useState(m.managedRuleName);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = (): Promise<Settings> =>
    dash.update(async (s) => ({
      ...s,
      miao: {
        baseUrl: normalizeBaseUrl(baseUrl),
        apiTokenEnc: token ? await encryptText(token, s.key) : s.miao.apiTokenEnc,
        managedRuleName: managedName.trim() || MANAGED_RULE_NAME_DEFAULT,
      },
    }));
  const test = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const s = await save();
      const n = await ping(await new MiaoClient(s.miao.baseUrl, await miaoToken(s)));
      setMsg({ ok: true, text: `连接成功：${n} 条覆写规则` });
    } catch (e) {
      setMsg({ ok: false, text: `连接失败：${errMsg(e)}` });
    } finally {
      setBusy(false);
    }
  };
  return html`<${Card} title="miaomiaowuX 订阅服务器" subtitle="通过主控 MCP 接口（/mcp）管理覆写；需要管理员 API 令牌">
    <div class="form-grid">
      <${Field} label="服务器地址"><input class="mono" value=${baseUrl} placeholder="https://miao.example.com/" onInput=${(e: InputEvent) => setBaseUrl(e.currentTarget.value)} /></${Field}>
      <${Field} label="API 令牌" hint=${m.apiTokenEnc ? '已保存（留空不改）' : '必填'}><input type="password" class="mono" value=${token} placeholder="mmwx_… 或 UUID" autocomplete="off" onInput=${(e: InputEvent) => setToken(e.currentTarget.value)} /></${Field}>
      <${Field} label="托管覆写名称" hint="插件在该覆写中增删分流规则"><input value=${managedName} onInput=${(e: InputEvent) => setManagedName(e.currentTarget.value)} /></${Field}>
      <div class="actions">
        <${Btn} kind="primary" disabled=${busy} onClick=${() => void save().then(() => { toast('ok', '已保存'); setToken(''); }, (e) => toast('error', errMsg(e)))}>保存</${Btn}>
        <${Btn} disabled=${busy} onClick=${test}>${busy ? html`<${Spinner} />` : '保存并测试'}</${Btn}>
        ${msg && html`<span class=${`small ${msg.ok ? 'tone-ok' : 'tone-bad'}`}>${msg.text}</span>`}
      </div>
    </div>
  </${Card}>`;
}

interface PanelForm {
  id: string | null;
  name: string;
  baseUrl: string;
  apiKey: string;
}

const EMPTY_PANEL: PanelForm = { id: null, name: '', baseUrl: '', apiKey: '' };

function PanelsSection({ dash }: { dash: DashProps }) {
  const [form, setForm] = useState<PanelForm | null>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const panels = dash.settings.panels;
  const startEdit = async (p: OnePanelProfile) => {
    setTest(null);
    setForm({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: await panelApiKey(dash.settings, p) });
  };
  const save = async (): Promise<Settings> => {
    if (!form) return dash.settings;
    if (!form.baseUrl.trim()) {
      toast('error', '请填写面板地址');
      return dash.settings;
    }
    if (!form.id && !form.apiKey.trim()) {
      toast('error', '请填写 API Key');
      return dash.settings;
    }
    const name = form.name.trim() || `1Panel ${panels.length + 1}`;
    return dash.update((s) => withPanel(s, { id: form.id, name, baseUrl: form.baseUrl, apiKey: form.apiKey.trim() }));
  };
  const runTest = async () => {
    if (!form) return;
    setBusy(true);
    setTest({ ok: true, text: '连接中…' });
    try {
      const existing = form.id ? panels.find((p) => p.id === form.id) : undefined;
      const key = form.apiKey.trim() || (existing ? await panelApiKey(dash.settings, existing) : '');
      const client = await connectPanel(form.baseUrl, key);
      const [total, groups, certs] = await Promise.all([client.ping(), client.groups(), client.certificates()]);
      setTest({ ok: true, text: `连接成功：/api/${client.version} · ${total} 个网站 · ${groups.length} 个分组 · ${certs.length} 张证书` });
    } catch (e) {
      setTest({ ok: false, text: errMsg(e) });
    } finally {
      setBusy(false);
    }
  };
  const cols: Column<OnePanelProfile>[] = [
    { title: '名称', render: (p) => html`<strong>${hostDisplayName(p.name, p.baseUrl)}</strong>` },
    { title: '面板地址', render: (p) => html`<a class="mono small" href=${p.baseUrl} target="_blank" rel="noreferrer">${hostDisplayName('', p.baseUrl)}</a>` },
    {
      title: '',
      render: (p) => html`<div class="cell-actions">
        <${Btn} size="sm" kind="ghost" onClick=${() => void startEdit(p)}>编辑</${Btn}>
        <${Btn} size="sm" kind="danger" onClick=${() => void (confirm(`移除 1Panel「${p.name}」？（只删除插件中的连接信息，不影响面板上的网站）`) ? dash.update((s) => withoutPanel(s, p.id)).then(() => toast('ok', '已移除')) : void 0)}>移除</${Btn}>
      </div>`,
    },
  ];
  const set = (patch: Partial<PanelForm>) => setForm((f) => (f ? { ...f, ...patch } : f));
  return html`<${Card} title="1Panel 面板" subtitle="管理面板上的网站（反向代理 / HTTPS 证书）。需在面板「设置 → API」开启接口、把本机出口 IP 加入白名单，并使用 API Key" actions=${html`<${Btn} kind="primary" onClick=${() => { setTest(null); setForm(EMPTY_PANEL); }}>添加 1Panel</${Btn}>`}>
    <${DataTable} columns=${cols} rows=${panels} rowKey=${(p: OnePanelProfile) => p.id} empty=${'还没有 1Panel 面板'} />
    ${form && html`<div class="mt">
      <h4>${form.id ? '编辑 1Panel' : '添加 1Panel'}</h4>
      <div class="form-grid mt">
        <${Field} label="名称" hint="留空自动编号，如 1Panel 1"><input value=${form.name} placeholder="家里 N305 / 公网 1Panel" onInput=${(e: InputEvent) => set({ name: e.currentTarget.value })} /></${Field}>
        <${Field} label="面板地址（含端口与协议）"><input class="mono" value=${form.baseUrl} placeholder="http://192.168.1.10:10086 或 https://1panel.example.com" onInput=${(e: InputEvent) => set({ baseUrl: e.currentTarget.value })} /></${Field}>
        <${Field} label="API Key" hint=${form.id ? '留空保持原 Key；位于面板「设置 → API」' : '必填；位于面板「设置 → API」'}><input type="password" class="mono" value=${form.apiKey} autocomplete="off" onInput=${(e: InputEvent) => set({ apiKey: e.currentTarget.value })} /></${Field}>
      </div>
      <div class="row mt">
        <${Btn} kind="primary" disabled=${busy} onClick=${() => void save().then(() => { toast('ok', '1Panel 已保存'); setForm(null); }, (e) => toast('error', `保存失败：${errMsg(e)}`))}>保存</${Btn}>
        <${Btn} disabled=${busy} onClick=${runTest}>${busy ? html`<${Spinner} />` : '测试连接'}</${Btn}>
        <${Btn} kind="ghost" onClick=${() => setForm(null)}>取消</${Btn}>
        ${test && html`<span class=${`small ${test.ok ? '' : 'tone-bad'}`}>${test.text}</span>`}
      </div>
    </div>`}
  </${Card}>`;
}

const SYNC_MODE_OPTIONS: { value: SyncMode; label: string; desc: string }[] = [
  { value: 'merge', label: '两者合并', desc: '保留双方独有路由器与 1Panel，冲突项以较新修改为准并补全空字段，合并后更新本地并回传云端。' },
  { value: 'pull', label: '采用云端', desc: '用云端配置完整覆盖本地路由器、miaomiaowuX、1Panel 与偏好设置（保留本机 WebDAV 连接信息）。' },
  { value: 'push', label: '上传本地', desc: '用当前本地配置完整覆盖上传到云端 WebDAV 文件（不含本机加密密钥与 WebDAV 连接信息）。' },
];

const syncModeLabel = (mode: SyncMode) => SYNC_MODE_OPTIONS.find((o) => o.value === mode)?.label ?? mode;

type CloudState =
  | { status: 'unknown' }
  | { status: 'empty' }
  | { status: 'exists'; snapshot: SyncSnapshot };

function WebDavSection({ dash }: { dash: DashProps }) {
  const w = dash.settings.webdav;
  const [url, setUrl] = useState(w.url);
  const [username, setUsername] = useState(w.username);
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<SyncMode>('merge');
  const [cloud, setCloud] = useState<CloudState>({ status: 'unknown' });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const resolvedUrl = (() => {
    if (!url.trim()) return '';
    try {
      return resolveWebDavFileUrl(url);
    } catch {
      return '';
    }
  })();

  const save = async (): Promise<Settings> => {
    const cleanUrl = url.trim();
    if (!cleanUrl) throw new Error('请填写 WebDAV 路径');
    resolveWebDavFileUrl(cleanUrl);
    const saved = await dash.update(
      async (s) => ({
        ...s,
        webdav: {
          ...s.webdav,
          url: cleanUrl,
          username: username.trim(),
          passwordEnc: password ? await encryptText(password, s.key) : s.webdav.passwordEnc,
        },
      }),
      { preserveTimestamp: true },
    );
    setPassword('');
    return saved;
  };

  const makeClient = async (s: Settings): Promise<WebDavClient> =>
    new WebDavClient({
      url: s.webdav.url,
      username: s.webdav.username,
      password: await webdavPassword(s),
    });

  const test = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const s = await save();
      const snapshot = await fetchCloudSnapshot(await makeClient(s));
      if (!snapshot) {
        setCloud({ status: 'empty' });
        setMsg({ ok: true, text: '连接成功：云端尚无同步文件，首次同步请选择「上传本地」或「两者合并」' });
      } else {
        setCloud({ status: 'exists', snapshot });
        setMsg({ ok: true, text: `连接成功：云端已有配置（${fmtTime(snapshot.updatedAt)} · ${formatSyncSummary(snapshot.data)}）` });
      }
    } catch (e) {
      setMsg({ ok: false, text: `连接失败：${errMsg(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const runSync = async () => {
    if (mode === 'pull' && !confirm('确定用云端配置覆盖本地配置吗？\n（本地路由器、miaomiaowuX、1Panel 与偏好设置会被替换，本机 WebDAV 连接信息保留）')) return;
    if (mode === 'push' && cloud.status === 'exists' && !confirm(`云端已有配置（${fmtTime(cloud.snapshot.updatedAt)}），确定用本地配置覆盖云端吗？`)) return;
    setBusy(true);
    setMsg(null);
    try {
      const s = await save();
      const result = await executeSync(s, await makeClient(s), mode);
      await dash.update(() => result.settings, { preserveTimestamp: true });
      setCloud({ status: 'exists', snapshot: result.snapshot });
      setMsg({ ok: true, text: result.message });
      toast('ok', result.message);
      if (mode === 'pull' || mode === 'merge') dash.reload();
    } catch (e) {
      const text = `同步失败：${errMsg(e)}`;
      setMsg({ ok: false, text });
      toast('error', text);
    } finally {
      setBusy(false);
    }
  };

  const modeDesc = SYNC_MODE_OPTIONS.find((o) => o.value === mode)?.desc ?? '';
  const localSummary = `${dash.settings.routers.length} 台路由器 · ${dash.settings.panels.length} 个 1Panel · miaomiaowuX ${dash.settings.miao.baseUrl && dash.settings.miao.apiTokenEnc ? '已配置' : '未配置'}`;

  return html`<${Card} title="WebDAV 配置同步" subtitle="在多台设备间同步路由器、miaomiaowuX、1Panel 与界面偏好设置">
    <div class="form-grid">
      <${Field} label="WebDAV 路径" hint=${resolvedUrl ? `同步文件：${resolvedUrl}` : '填写目录或 .json 文件地址（需以 http:// 或 https:// 开头）'}>
        <input class="mono" value=${url} placeholder="https://dav.example.com/dav/openwrt-assistant/" onInput=${(e: InputEvent) => { setUrl(e.currentTarget.value); setCloud({ status: 'unknown' }); }} />
      </${Field}>
      <${Field} label="用户名" hint="匿名服务可留空">
        <input value=${username} autocomplete="username" onInput=${(e: InputEvent) => { setUsername(e.currentTarget.value); setCloud({ status: 'unknown' }); }} />
      </${Field}>
      <${Field} label="密码" hint=${w.passwordEnc ? '已保存（留空不改）' : '支持应用专用密码；匿名服务可留空'}>
        <input type="password" value=${password} autocomplete="new-password" onInput=${(e: InputEvent) => setPassword(e.currentTarget.value)} />
      </${Field}>
      <div class="actions">
        <${Btn} disabled=${busy} onClick=${() => void save().then(() => toast('ok', 'WebDAV 设置已保存'), (e) => toast('error', errMsg(e)))}>保存</${Btn}>
        <${Btn} disabled=${busy} onClick=${test}>${busy ? html`<${Spinner} />` : '保存并测试'}</${Btn}>
      </div>
    </div>
    <div class="info-box mt" style="flex-direction:column;gap:4px">
      <div class="small"><strong>本地配置</strong>：${localSummary}${dash.settings.configUpdatedAt ? ` · 修改于 ${fmtTime(dash.settings.configUpdatedAt)}` : ''}</div>
      <div class="small"><strong>云端配置</strong>：${cloud.status === 'exists' ? `${formatSyncSummary(cloud.snapshot.data)} · 更新于 ${fmtTime(cloud.snapshot.updatedAt)}` : cloud.status === 'empty' ? '尚无同步文件' : '尚未检测（点击「保存并测试」查看）'}</div>
      ${w.lastSyncAt && html`<div class="small muted">最近同步：${fmtTime(w.lastSyncAt)}${w.lastSyncAction ? `（${syncModeLabel(w.lastSyncAction)}）` : ''}</div>`}
    </div>
    <div class="row mt">
      <div class="seg" role="group" aria-label="同步方式">
        ${SYNC_MODE_OPTIONS.map((opt) => html`<button type="button" key=${opt.value} class=${mode === opt.value ? 'active' : ''} disabled=${busy} onClick=${() => setMode(opt.value)}>${opt.label}</button>`)}
      </div>
      <${Btn} kind="primary" disabled=${busy} onClick=${runSync}>${busy ? html`<${Spinner} />` : `立即同步（${syncModeLabel(mode)}）`}</${Btn}>
      ${msg && html`<span class=${`small ${msg.ok ? 'tone-ok' : 'tone-bad'}`}>${msg.text}</span>`}
    </div>
    <div class="muted small mt">${modeDesc} 同步文件包含路由器、miaomiaowuX 与 1Panel 凭据（不含本机加密密钥与 WebDAV 连接信息），导入时会用本机密钥重新加密；建议使用 HTTPS WebDAV 地址。</div>
  </${Card}>`;
}

const COLOR_PRESETS = ['#3b82f6', '#10b981', '#64748b', '#8b5cf6', '#f59e0b', '#0f172a'];

function OverlaySection({ dash }: { dash: DashProps }) {
  const o = dash.settings.prefs.overlay ?? DEFAULT_OVERLAY;
  const setOverlay = (patch: Partial<OverlayPrefs>) => {
    const next = normalizeOverlayPrefs({ ...o, ...patch });
    void dash.update((s) => ({ ...s, prefs: { ...s.prefs, overlay: next } }));
  };
  const svg = overlayIconSvg(o.icon);
  const label = overlayIconLabel(o.icon, o.customIcon, 3, false);

  return html`<${Card}
    title="页面路由浮窗"
    subtitle="选定默认路由器后，访问网页时在右上角显示该页面所有 IP / 域名的网络连接路径（含主连接与加载的活动连接），并在数秒后缩小为小圆形按钮"
    actions=${html`<${Btn} size="sm" kind="ghost" onClick=${() => setOverlay(DEFAULT_OVERLAY)}>恢复默认</${Btn}>`}
  >
    <div class="row between mb">
      <label class="checkbox">
        <input type="checkbox" checked=${o.enabled} onChange=${(e: Event) => setOverlay({ enabled: (e.currentTarget as HTMLInputElement).checked })} />
        <strong>访问网页时显示网络连接路径浮窗</strong>
      </label>
      <div class="orb-preview-box" title="缩小后的圆形按钮预览（浅色/深色背景）">
        <span class="small muted">预览</span>
        <span class="orb-preview-bg light">
          <span class="orb-preview" style=${{ background: o.color, opacity: o.opacity }}>
            ${svg ? html`<span class="orb-svg" dangerouslySetInnerHTML=${{ __html: svg }} />` : label}
          </span>
        </span>
        <span class="orb-preview-bg dark">
          <span class="orb-preview" style=${{ background: o.color, opacity: o.opacity }}>
            ${svg ? html`<span class="orb-svg" dangerouslySetInnerHTML=${{ __html: svg }} />` : label}
          </span>
        </span>
      </div>
    </div>
    <div class="form-grid" style=${o.enabled ? '' : 'opacity:0.55'}>
      <${Field} label="加载后展开时长（秒）" hint="0 = 直接以小圆形显示；悬停时暂停倒计时">
        <input type="number" min="0" max="60" step="1" class="mono" value=${String(o.displaySeconds)} onInput=${(e: InputEvent) => setOverlay({ displaySeconds: Number(e.currentTarget.value) })} />
      </${Field}>
      <${Field} label="缩小后圆形图案">
        <select value=${o.icon} onChange=${(e: SelectEvent) => setOverlay({ icon: e.currentTarget.value as OverlayIcon })}>
          ${OVERLAY_ICON_OPTIONS.map((opt) => html`<option key=${opt.value} value=${opt.value}>${opt.label}</option>`)}
        </select>
      </${Field}>
      ${o.icon === 'custom' && html`<${Field} label="自定义文字 / 符号" hint="最多 2 个字符">
        <input value=${o.customIcon} maxLength=${4} onInput=${(e: InputEvent) => setOverlay({ customIcon: e.currentTarget.value })} />
      </${Field}>`}
      <${Field} label="圆形颜色" hint=${o.color}>
        <div class="row">
          <input type="color" class="color-input" value=${o.color} onInput=${(e: InputEvent) => setOverlay({ color: e.currentTarget.value })} />
          ${COLOR_PRESETS.map((c) => html`<button type="button" key=${c} class=${`swatch ${o.color.toLowerCase() === c ? 'active' : ''}`} style=${{ background: c }} title=${c} onClick=${() => setOverlay({ color: c })}></button>`)}
        </div>
      </${Field}>
      <${Field} label=${`圆形透明度（${Math.round(o.opacity * 100)}%）`} hint="默认 45%，不影响浏览；悬停自动变清晰">
        <input type="range" min="0.1" max="1" step="0.05" value=${String(o.opacity)} onInput=${(e: InputEvent) => setOverlay({ opacity: Number(e.currentTarget.value) })} />
      </${Field}>
    </div>
    <div class="muted small mt">仅在默认路由器的 Clash API 可达时展示；右键圆形图标可隐藏当前站点或全局关闭；点击浮窗内任意域名 / IP 可直接打开网页内规则窗口。修改后实时生效。</div>
    ${o.hiddenHosts.length > 0 && html`<div class="mt">
      <div class="row between small mb">
        <span class="muted">已通过右键隐藏的站点（${o.hiddenHosts.length}）</span>
        <${Btn} size="sm" kind="ghost" onClick=${() => setOverlay({ hiddenHosts: [] })}>全部恢复</${Btn}>
      </div>
      <div class="row">${o.hiddenHosts.map((h) => html`<span key=${h} class="badge">${h} <button type="button" class="btn-ghost" style="border:0;background:transparent;cursor:pointer;padding:0 2px;color:inherit" title="恢复显示" onClick=${() => setOverlay({ hiddenHosts: o.hiddenHosts.filter((x) => x !== h) })}>×</button></span>`)}</div>
    </div>`}
  </${Card}>`;
}

function PrefsSection({ dash }: { dash: DashProps }) {
  const p = dash.settings.prefs;
  return html`<${Card} title="偏好">
    <div class="form-grid">
      <${Field} label="主题"><select value=${p.theme} onChange=${(e: SelectEvent) => void dash.update((s) => ({ ...s, prefs: { ...s.prefs, theme: e.currentTarget.value as Theme } }))}><option value="auto">跟随系统</option><option value="dark">深色</option><option value="light">浅色</option></select></${Field}>
      <${Field} label="总览自动刷新"><select value=${String(p.refreshInterval)} onChange=${(e: SelectEvent) => void dash.update((s) => ({ ...s, prefs: { ...s.prefs, refreshInterval: Number(e.currentTarget.value) } }))}><option value="5">5 秒</option><option value="10">10 秒</option><option value="30">30 秒</option><option value="60">60 秒</option><option value="0">关闭</option></select></${Field}>
      <${Field} label="默认规则模式"><select value=${p.defaultRuleMode} onChange=${(e: SelectEvent) => void dash.update((s) => ({ ...s, prefs: { ...s.prefs, defaultRuleMode: e.currentTarget.value as RuleMode } }))}><option value="local">本地自定义规则（重启 OpenClash）</option><option value="miao">miaomiaowuX 覆写（更新订阅）</option></select></${Field}>
    </div>
  </${Card}>`;
}
