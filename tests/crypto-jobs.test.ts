import { describe, expect, it } from 'vitest';
import { ClashClient } from '../src/lib/clash/client';
import { decryptText, encryptText, generateKey } from '../src/lib/crypto';
import { OpenWrtApi } from '../src/lib/openwrt/api';
import { UbusClient, type FetchLike } from '../src/lib/openwrt/ubus';
import { OpenClashJobs } from '../src/lib/openclash/jobs';

describe('crypto', () => {
  it('round-trips text with a fresh IV per message', async () => {
    const key = await generateKey();
    const a = await encryptText('sample-secret-123', key);
    const b = await encryptText('sample-secret-123', key);
    expect(a).not.toBe(b);
    expect(await decryptText(a, key)).toBe('sample-secret-123');
    expect(await decryptText(b, key)).toBe('sample-secret-123');
    const other = await generateKey();
    await expect(decryptText(a, other)).rejects.toThrow();
    await expect(decryptText('garbage', key)).rejects.toThrow('密文格式错误');
    expect(JSON.stringify(key)).not.toContain('sample-secret');
  });
});

function fakeRouter(state: { pollsUntilRunning: number; forever?: boolean }) {
  let polls = 0;
  const execs: string[] = [];
  const removed: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const ready = () => polls >= state.pollsUntilRunning && !state.forever;
    if (String(input).endsWith('/version')) return ready() ? new Response('{"version":"v"}') : new Response('', { status: 503 });
    const body = JSON.parse(String(init?.body)) as { id: number; params: [string, string, string, Record<string, unknown>] };
    const [, obj, method, args] = body.params;
    let result: unknown[] = [0, {}];
    if (obj === 'session') result = [0, { ubus_rpc_session: 's', expires: 300 }];
    else if (obj === 'service') {
      polls++;
      result = [0, { openclash: { instances: { openclash: ready() ? { running: true, pid: 222 } : { running: false } } } }];
    } else if (obj === 'file' && method === 'exec') {
      execs.push(JSON.stringify(args));
      result = [0, { code: 0, stdout: '', stderr: '' }];
    } else if (obj === 'file' && method === 'read') {
      result = [0, { data: 'OpenClash Start Successful\n' }];
    } else if (obj === 'file' && method === 'remove') {
      removed.push(String(args.path));
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });
  };
  const api = new OpenWrtApi(new UbusClient({ baseUrl: 'http://r', username: 'root', password: 'p' }, { fetchImpl }));
  const clash = new ClashClient('http://r:9090', '', fetchImpl);
  return { api, clash, execs, removed };
}

describe('OpenClashJobs', () => {
  it('restarts via start-stop-daemon, waits for a new pid and a live API, then cleans the pidfile', async () => {
    const f = fakeRouter({ pollsUntilRunning: 3 });
    const progress: number[] = [];
    let clock = 0;
    const jobs = new OpenClashJobs(f.api, f.clash, { sleep: async () => {}, now: () => (clock += 2000) });
    const r = await jobs.restart((p) => progress.push(p.running ? 1 : 0));
    expect(r.pid).toBe(222);
    expect(f.execs).toEqual([JSON.stringify({ command: '/sbin/start-stop-daemon', params: ['-b', '-S', '-m', '-p', '/tmp/openwrt-plugin-restart.pid', '-x', '/bin/sh', '--', '-c', '/etc/init.d/openclash restart'] })]);
    expect(f.removed).toEqual(['/tmp/openwrt-plugin-restart.pid']);
    expect(progress).toEqual([0, 1]);
  });

  it('rejects invalid subscription file names and times out with the log', async () => {
    const f = fakeRouter({ pollsUntilRunning: 99, forever: true });
    const jobs = new OpenClashJobs(f.api, f.clash, { sleep: async () => {}, now: () => Date.now(), timeoutMs: 0 });
    await expect(jobs.updateSubscription('../etc/passwd')).rejects.toThrow('配置文件名不合法');
    await expect(jobs.updateSubscription("config.yaml'; rm -rf /")).rejects.toThrow('配置文件名不合法');
    await jobs.updateSubscription('config.yaml').catch((e: Error & { log: string[] }) => {
      expect(e.name).toBe('OpenClashJobError');
      expect(e.message).toContain('未恢复运行');
    });
  });
});
