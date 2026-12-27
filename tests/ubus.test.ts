import { describe, expect, it } from 'vitest';
import { UbusClient, UbusError, type FetchLike, type SessionStore } from '../src/lib/openwrt/ubus';

interface Call {
  sid: string;
  obj: string;
  method: string;
  args: Record<string, unknown>;
}
type Reply = unknown | 'denied' | 'timeout';
type Handler = (call: Call) => Reply;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeUbus(handler: Handler, opts: { login?: 'ok' | 'denied'; luci?: () => Response } = {}) {
  const calls: Call[] = [];
  let logins = 0;
  const fetchImpl: FetchLike = async (input, init) => {
    if (String(input).endsWith('/cgi-bin/luci/')) return opts.luci ? opts.luci() : new Response('ok');
    const body = JSON.parse(String(init?.body)) as { id: number; params: [string, string, string, Record<string, unknown>] };
    const [sid, obj, method, args] = body.params;
    if (obj === 'session' && method === 'login') {
      logins++;
      if (opts.login === 'denied') return json({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'Access denied' } });
      return json({ jsonrpc: '2.0', id: body.id, result: [0, { ubus_rpc_session: `sid${logins}`, expires: 300 }] });
    }
    calls.push({ sid, obj, method, args });
    const r = handler({ sid, obj, method, args });
    if (r === 'denied') return json({ jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'Access denied' } });
    if (r === 'timeout') return json({ jsonrpc: '2.0', id: body.id });
    return json({ jsonrpc: '2.0', id: body.id, result: Array.isArray(r) ? r : [0, r] });
  };
  const memory = new Map<string, string>();
  const store: SessionStore = {
    get: async (k) => memory.get(k),
    set: async (k, v) => void memory.set(k, v),
    delete: async (k) => void memory.delete(k),
  };
  return { fetchImpl, store, calls, logins: () => logins };
}

const auth = { baseUrl: 'http://192.168.1.1/', username: 'root', password: 'pw' };

describe('UbusClient', () => {
  it('logs in once, reuses the session and stores it', async () => {
    const f = fakeUbus(() => ({ kernel: '6.12' }));
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl, sessionStore: f.store });
    const r = await c.call<{ kernel: string }>('system', 'board');
    expect(r.kernel).toBe('6.12');
    expect(f.calls[0]?.sid).toBe('sid1');
    await c.call('system', 'info');
    expect(f.logins()).toBe(1);
    expect(JSON.parse((await f.store.get('ubus:http://192.168.1.1:root')) ?? '{}').sid).toBe('sid1');
    // 新实例复用缓存会话，不再登录
    const c2 = new UbusClient(auth, { fetchImpl: f.fetchImpl, sessionStore: f.store });
    await c2.call('system', 'info');
    expect(f.logins()).toBe(1);
    await c2.logout();
    expect(await f.store.get('ubus:http://192.168.1.1:root')).toBeUndefined();
  });

  it('maps error kinds', async () => {
    const f = fakeUbus((c) => {
      if (c.obj === 'luci') return [0, { error: 'Invalid mode' }];
      if (c.obj === 'file') return [4];
      if (c.obj === 'system') return 'timeout';
      return [7];
    });
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl });
    await expect(c.call('luci', 'x')).rejects.toMatchObject({ kind: 'ubus', message: 'luci.x: Invalid mode' });
    await expect(c.call('file', 'read')).rejects.toMatchObject({ kind: 'notfound' });
    await expect(c.call('system', 'info')).rejects.toMatchObject({ kind: 'timeout' });
    await expect(c.call('network', 'x')).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('reports wrong credentials as auth error', async () => {
    const f = fakeUbus(() => ({}), { login: 'denied' });
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl });
    await expect(c.call('system', 'board')).rejects.toMatchObject({ kind: 'auth', message: '用户名或密码错误' });
  });

  it('re-logins once on denial, then remembers the denied method', async () => {
    const f = fakeUbus(() => 'denied');
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl });
    await expect(c.call('file', 'write')).rejects.toMatchObject({ kind: 'denied' });
    expect(f.logins()).toBe(2);
    await expect(c.call('file', 'write')).rejects.toMatchObject({ kind: 'denied' });
    expect(f.logins()).toBe(2);
  });

  it('surfaces HTTP / transport failures', async () => {
    const c = new UbusClient(auth, { fetchImpl: async () => new Response('nope', { status: 404 }) });
    await expect(c.call('system', 'board')).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('/ubus 不存在') });
    const c2 = new UbusClient(auth, { fetchImpl: async () => new Response('<html>', { status: 200 }) });
    await expect(c2.call('system', 'board')).rejects.toMatchObject({ kind: 'network', message: expect.stringContaining('不是 JSON') });
    const c3 = new UbusClient(auth, { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    await expect(c3.call('system', 'board')).rejects.toMatchObject({ kind: 'network', message: '无法连接路由器: Failed to fetch' });
    const c4 = new UbusClient(auth, { fetchImpl: async () => new Response('', { status: 200 }) });
    await expect(c4.call('system', 'board')).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('probe() derives capabilities from real calls', async () => {
    const f = fakeUbus((c) => (c.obj === 'system' || (c.obj === 'uci' && c.args.config === 'dhcp') ? {} : 'denied'));
    const caps = await new UbusClient(auth, { fetchImpl: f.fetchImpl }).probe();
    expect(caps).toEqual({ system: true, network: false, dhcp: true, openclash: false, file: false, exec: false, luci: false, service: false });
    expect(f.calls.find((c) => c.obj === 'file' && c.method === 'exec')?.args).toEqual({ command: '/bin/true' });
  });

  it('falls back to LuCI form login when the ubus session is powerless', async () => {
    const f = fakeUbus((c) => (c.sid === 'luci-sid' && (c.obj === 'system' || (c.obj === 'uci' && c.args.config === 'dhcp')) ? {} : 'denied'), { luci: () => new Response('<html>', { status: 200 }) });
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl, getCookie: async () => 'luci-sid' });
    const caps = await c.connect();
    expect(caps.system).toBe(true);
    expect(caps.dhcp).toBe(true);
    expect(c.sessionSource).toBe('luci');
    expect(f.logins()).toBe(1);
  });

  it('keeps the ubus session when LuCI login yields no cookie', async () => {
    const f = fakeUbus(() => 'denied', { luci: () => new Response('denied', { status: 403 }) });
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl, getCookie: async () => undefined });
    const caps = await c.connect();
    expect(c.sessionSource).toBe('ubus');
    expect(caps.system).toBe(false);
  });

  it('expired stored session triggers a fresh login', async () => {
    const f = fakeUbus(() => ({}));
    await f.store.set('ubus:http://192.168.1.1:root', JSON.stringify({ sid: 'stale', via: 'ubus', expiresAt: Date.now() - 1000 }));
    const c = new UbusClient(auth, { fetchImpl: f.fetchImpl, sessionStore: f.store });
    await c.call('system', 'board');
    expect(f.logins()).toBe(1);
    expect(f.calls[0]?.sid).toBe('sid1');
    expect(new UbusClient(auth, { fetchImpl: f.fetchImpl }).baseUrl).toBe('http://192.168.1.1');
    expect(new UbusError('denied', 'x') instanceof UbusError).toBe(true);
  });
});
