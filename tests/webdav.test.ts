import { describe, expect, it } from 'vitest';
import { decryptText, encryptText, generateKey } from '../src/lib/crypto';
import type { FetchLike } from '../src/lib/miao/client';
import { DEFAULT_OVERLAY, DEFAULT_PREFS, DEFAULT_WEBDAV, type Settings } from '../src/lib/settings';
import { DEFAULT_SYNC_FILENAME, WebDavClient, resolveWebDavFileUrl } from '../src/lib/webdav/client';
import {
  SYNC_FORMAT,
  SYNC_VERSION,
  applySnapshot,
  executeSync,
  exportSnapshot,
  mergeSnapshots,
  parseSnapshot,
  type SyncSnapshot,
} from '../src/lib/webdav/sync';

async function makeSettings(patch?: {
  routers?: { id: string; name: string; baseUrl: string; username: string; password: string; clashPort?: number | null; clashSecret?: string | null }[];
  activeRouterId?: string | null;
  miao?: { baseUrl: string; apiToken: string; managedRuleName: string };
  panels?: { id: string; name: string; baseUrl: string; apiKey: string }[];
  prefs?: Partial<Settings['prefs']>;
  webdav?: Partial<Settings['webdav']>;
  configUpdatedAt?: string | null;
}): Promise<Settings> {
  const key = await generateKey();
  const routers = [];
  for (const r of patch?.routers ?? []) {
    routers.push({
      id: r.id,
      name: r.name,
      baseUrl: r.baseUrl,
      username: r.username,
      passwordEnc: await encryptText(r.password, key),
      clashPort: r.clashPort ?? null,
      clashSecretEnc: r.clashSecret ? await encryptText(r.clashSecret, key) : null,
    });
  }
  const panels = [];
  for (const p of patch?.panels ?? []) {
    panels.push({
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      apiKeyEnc: await encryptText(p.apiKey, key),
    });
  }
  const m = patch?.miao ?? { baseUrl: '', apiToken: '', managedRuleName: '插件托管规则' };
  return {
    key,
    routers,
    activeRouterId: patch?.activeRouterId ?? routers[0]?.id ?? null,
    miao: {
      baseUrl: m.baseUrl,
      apiTokenEnc: m.apiToken ? await encryptText(m.apiToken, key) : '',
      managedRuleName: m.managedRuleName,
    },
    panels,
    prefs: {
      ...DEFAULT_PREFS,
      overlay: { ...DEFAULT_OVERLAY },
      ...patch?.prefs,
    },
    webdav: {
      ...DEFAULT_WEBDAV,
      ...patch?.webdav,
    },
    configUpdatedAt: patch?.configUpdatedAt ?? null,
  };
}

function makeFakeWebDav(initial?: { status?: number; body?: string; mkcolStatus?: number; failFirstPut?: number }) {
  const files = new Map<string, string>();
  const calls: { method: string; url: string; auth: string | null; body?: string }[] = [];
  let putAttempts = 0;

  if (initial?.body !== undefined) {
    files.set('https://dav.example.com/dav/sync/' + DEFAULT_SYNC_FILENAME, initial.body);
  }

  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      url,
      auth: headers.get('authorization'),
      body: init?.body ? String(init.body) : undefined,
    });

    if (initial?.status) {
      return new Response('err', { status: initial.status });
    }
    if (method === 'GET') {
      const text = files.get(url);
      if (text === undefined) return new Response('Not Found', { status: 404 });
      return new Response(text, { status: 200, headers: { 'content-type': 'application/json', etag: '"v1"' } });
    }
    if (method === 'MKCOL') {
      return new Response('', { status: initial?.mkcolStatus ?? 201 });
    }
    if (method === 'PUT') {
      putAttempts++;
      if (initial?.failFirstPut && putAttempts === 1) {
        return new Response('Conflict', { status: initial.failFirstPut });
      }
      files.set(url, String(init?.body ?? ''));
      return new Response('', { status: 201, headers: { etag: '"v2"' } });
    }
    return new Response('Method Not Allowed', { status: 405 });
  };

  return { files, calls, fetchImpl };
}

describe('resolveWebDavFileUrl', () => {
  it('appends default filename for directory URLs and preserves explicit .json URLs', () => {
    expect(resolveWebDavFileUrl('https://dav.example.com/dav/sync/')).toBe(`https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`);
    expect(resolveWebDavFileUrl('https://dav.example.com/dav/sync')).toBe(`https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`);
    expect(resolveWebDavFileUrl('https://dav.example.com/dav/custom.json')).toBe('https://dav.example.com/dav/custom.json');
    expect(resolveWebDavFileUrl('http://192.168.1.20:5244/dav?foo=1#bar')).toBe(`http://192.168.1.20:5244/dav/${DEFAULT_SYNC_FILENAME}`);
    expect(() => resolveWebDavFileUrl('')).toThrow('请填写 WebDAV 路径');
    expect(() => resolveWebDavFileUrl('dav.example.com/sync')).toThrow('http:// 或 https://');
  });
});

describe('WebDavClient', () => {
  it('encodes UTF-8 Basic auth, handles 404 on GET, and creates parent dirs on PUT 409', async () => {
    const fake = makeFakeWebDav({ failFirstPut: 409 });
    const client = new WebDavClient({ url: 'https://dav.example.com/dav/sync', username: '用户', password: '密码!' }, fake.fetchImpl);

    expect(await client.getText()).toBeNull();
    const expectedAuth = `Basic ${Buffer.from('用户:密码!', 'utf8').toString('base64')}`;
    expect(fake.calls[0]?.auth).toBe(expectedAuth);

    await client.putText('{"ok":true}');
    const methods = fake.calls.map((c) => `${c.method} ${c.url}`);
    expect(methods).toEqual([
      `GET https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`,
      `PUT https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`,
      'MKCOL https://dav.example.com/dav/',
      'MKCOL https://dav.example.com/dav/sync/',
      `PUT https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`,
    ]);
    expect(fake.files.get(`https://dav.example.com/dav/sync/${DEFAULT_SYNC_FILENAME}`)).toBe('{"ok":true}');
  });

  it('reports friendly Chinese error messages on 401 and invalid JSON', async () => {
    const fake = makeFakeWebDav({ status: 401 });
    const client = new WebDavClient({ url: 'https://dav.example.com/dav/sync', username: 'u', password: 'p' }, fake.fetchImpl);
    await expect(client.getText()).rejects.toThrow('认证失败（HTTP 401）');
    expect(() => parseSnapshot('<html>login</html>')).toThrow('不是有效的 JSON');
    expect(() => parseSnapshot(JSON.stringify({ format: 'other', version: 1 }))).toThrow('format 不匹配');
    expect(() => parseSnapshot(JSON.stringify({ format: SYNC_FORMAT, version: 99, data: { routers: [] } }))).toThrow('不支持的同步文件版本');
  });
});

describe('WebDAV sync export / apply / merge', () => {
  it('re-encrypts credentials with the target device key and excludes WebDAV settings', async () => {
    const deviceA = await makeSettings({
      routers: [{ id: 'r1', name: '主路由', baseUrl: 'http://192.168.1.1', username: 'root', password: 'pw1', clashPort: 9090, clashSecret: 'sec1' }],
      miao: { baseUrl: 'https://miao.example.com', apiToken: 'mmwx_tok', managedRuleName: '自定义覆写' },
      panels: [{ id: 'p1', name: '内网面板', baseUrl: 'http://192.168.1.10:10086', apiKey: 'key1' }],
      webdav: { url: 'https://dav.local/a/', username: 'alice', passwordEnc: 'local-only-enc' },
      configUpdatedAt: '2026-12-30T10:00:00.000Z',
    });
    const deviceB = await makeSettings({
      webdav: { url: 'https://dav.local/b/', username: 'bob', passwordEnc: 'bob-only-enc' },
    });

    const snap = await exportSnapshot(deviceA);
    expect(JSON.stringify(snap)).not.toContain('alice');
    expect(JSON.stringify(snap)).not.toContain('local-only-enc');
    expect(JSON.stringify(snap)).not.toContain(deviceA.key.k ?? 'MISSING');

    const parsed = parseSnapshot(JSON.stringify(snap));
    const applied = await applySnapshot(deviceB, parsed, 'pull', '2026-12-30T10:05:00.000Z');
    expect(applied.key).toEqual(deviceB.key);
    expect(applied.webdav.url).toBe('https://dav.local/b/');
    expect(applied.webdav.username).toBe('bob');
    expect(applied.webdav.passwordEnc).toBe('bob-only-enc');
    expect(applied.webdav.lastSyncAction).toBe('pull');
    expect(applied.webdav.lastSyncAt).toBe('2026-12-30T10:05:00.000Z');
    expect(applied.configUpdatedAt).toBe('2026-12-30T10:00:00.000Z');
    expect(await decryptText(applied.routers[0]!.passwordEnc, deviceB.key)).toBe('pw1');
    expect(await decryptText(applied.routers[0]!.clashSecretEnc!, deviceB.key)).toBe('sec1');
    expect(await decryptText(applied.panels[0]!.apiKeyEnc, deviceB.key)).toBe('key1');
    expect(await decryptText(applied.miao.apiTokenEnc, deviceB.key)).toBe('mmwx_tok');
    expect(applied.routers[0]!.passwordEnc).not.toBe(deviceA.routers[0]!.passwordEnc);
  });

  it('merges routers/panels by id and baseUrl, keeps newer fields, fills empty ones, and unions hiddenHosts', () => {
    const local: SyncSnapshot = {
      format: SYNC_FORMAT,
      version: SYNC_VERSION,
      updatedAt: '2026-12-30T10:00:00.000Z',
      data: {
        routers: [
          { id: 'r1', name: '本地主路由', baseUrl: 'http://192.168.1.1', username: 'root', password: 'old', clashPort: 9090, clashSecret: 'local-sec' },
          { id: 'r-local', name: '本地独有', baseUrl: 'http://192.168.2.1', username: 'root', password: 'pw2', clashPort: null, clashSecret: null },
        ],
        activeRouterId: 'r-local',
        miao: { baseUrl: '', apiToken: '', managedRuleName: '插件托管规则' },
        panels: [{ id: 'p-local', name: '内网', baseUrl: 'http://192.168.1.10:10086', apiKey: 'k-local' }],
        prefs: { ...DEFAULT_PREFS, theme: 'light', overlay: { ...DEFAULT_OVERLAY, hiddenHosts: ['a.com', 'b.com'] } },
      },
    };
    const remote: SyncSnapshot = {
      format: SYNC_FORMAT,
      version: SYNC_VERSION,
      updatedAt: '2026-12-30T11:00:00.000Z',
      data: {
        routers: [
          { id: 'r-rem-dup', name: '云端主路由', baseUrl: 'http://192.168.1.1/', username: 'root', password: 'new', clashPort: null, clashSecret: null },
          { id: 'r-rem', name: '云端独有', baseUrl: 'http://192.168.3.1', username: 'root', password: 'pw3', clashPort: 9091, clashSecret: 's3' },
        ],
        activeRouterId: 'r-rem-dup',
        miao: { baseUrl: 'https://miao.example.com', apiToken: 'tok', managedRuleName: '云端覆写' },
        panels: [
          { id: 'p-dup', name: '内网面板（新）', baseUrl: 'http://192.168.1.10:10086/', apiKey: '' },
          { id: 'p-rem', name: '公网', baseUrl: 'https://panel.example.com', apiKey: 'k-rem' },
        ],
        prefs: { ...DEFAULT_PREFS, theme: 'dark', overlay: { ...DEFAULT_OVERLAY, hiddenHosts: ['B.com', 'c.com'] } },
      },
    };

    const { snapshot, stats } = mergeSnapshots(local, remote, '2026-12-30T10:00:00.000Z', '2026-12-30T12:00:00.000Z');
    expect(stats).toEqual({ routersAdded: 1, routersMerged: 1, panelsAdded: 1, panelsMerged: 1 });
    expect(snapshot.data.routers).toHaveLength(3);
    const r1 = snapshot.data.routers.find((r) => r.id === 'r1')!;
    expect(r1.name).toBe('云端主路由');
    expect(r1.password).toBe('new');
    // 云端为空的字段用本地值补全
    expect(r1.clashPort).toBe(9090);
    expect(r1.clashSecret).toBe('local-sec');
    expect(snapshot.data.activeRouterId).toBe('r-local');
    expect(snapshot.data.miao).toEqual({ baseUrl: 'https://miao.example.com', apiToken: 'tok', managedRuleName: '云端覆写' });
    expect(snapshot.data.panels).toHaveLength(2);
    const p1 = snapshot.data.panels.find((p) => p.id === 'p-local')!;
    expect(p1.name).toBe('内网面板（新）');
    expect(p1.apiKey).toBe('k-local');
    expect(snapshot.data.prefs.theme).toBe('dark');
    expect(snapshot.data.prefs.overlay.hiddenHosts).toEqual(['a.com', 'b.com', 'c.com']);
  });

  it('prefers remote when local configUpdatedAt is null and runs full push/pull/merge flows', async () => {
    const fake = makeFakeWebDav();
    const client = new WebDavClient({ url: 'https://dav.example.com/dav/sync', username: 'u', password: 'p' }, fake.fetchImpl);

    const a = await makeSettings({
      routers: [{ id: 'ra', name: 'A 路由', baseUrl: 'http://10.0.0.1', username: 'root', password: 'pwa' }],
      prefs: { ...DEFAULT_PREFS, theme: 'dark' },
    });
    const pushed = await executeSync(a, client, 'push', '2026-12-30T10:00:00.000Z');
    expect(pushed.settings.webdav.lastSyncAction).toBe('push');
    expect(pushed.settings.configUpdatedAt).toBe('2026-12-30T10:00:00.000Z');

    const b = await makeSettings({
      routers: [{ id: 'rb', name: 'B 路由', baseUrl: 'http://10.0.0.2', username: 'root', password: 'pwb' }],
      prefs: { ...DEFAULT_PREFS, theme: 'light' },
      configUpdatedAt: null,
    });
    const merged = await executeSync(b, client, 'merge', '2026-12-30T11:00:00.000Z');
    expect(merged.settings.routers).toHaveLength(2);
    // b 从未修改过（configUpdatedAt === null），合并时以云端主题为准
    expect(merged.settings.prefs.theme).toBe('dark');
    expect(merged.settings.webdav.lastSyncAction).toBe('merge');

    const c = await makeSettings();
    const pulled = await executeSync(c, client, 'pull', '2026-12-30T12:00:00.000Z');
    expect(pulled.settings.routers).toHaveLength(2);
    expect(pulled.settings.webdav.lastSyncAction).toBe('pull');
    expect(await decryptText(pulled.settings.routers.find((r) => r.baseUrl === 'http://10.0.0.1')!.passwordEnc, c.key)).toBe('pwa');

    const emptyFake = makeFakeWebDav();
    const emptyClient = new WebDavClient({ url: 'https://dav.example.com/dav/sync', username: 'u', password: 'p' }, emptyFake.fetchImpl);
    await expect(executeSync(c, emptyClient, 'pull')).rejects.toThrow('云端暂无同步文件');
  });
});
