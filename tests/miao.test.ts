import { describe, expect, it } from 'vitest';
import { ClashClient } from '../src/lib/clash/client';
import { MiaoClient, MANAGED_RULE_MODE, createCustomRule, deleteCustomRule, listCustomRules, ping, updateCustomRule } from '../src/lib/miao/client';
import { addManagedLine, findManaged, formatManagedLines, parseManagedLines, removeManagedLine } from '../src/lib/miao/managedRule';

const RULES = [
  { id: 7, name: '我的过滤规则', type: 'rules', mode: 'prepend', content: '- IP-CIDR,38.99.243.168/32,DIRECT\n- DOMAIN-SUFFIX,uecast.cn,DIRECT', enabled: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', shared: false },
  { id: 9, name: 'dns-override', type: 'dns', mode: 'replace', content: 'enable: true', enabled: false },
];

function fakeMiao(handler: (name: string, args: Record<string, unknown>) => { status?: number; body: unknown; sse?: boolean }) {
  const seen: { name: string; args: Record<string, unknown>; auth: string | null }[] = [];
  const client = new MiaoClient('https://miao.example.com/', 'tok', async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { params: { name: string; arguments: Record<string, unknown> } };
    seen.push({ name: body.params.name, args: body.params.arguments, auth: (init?.headers as Record<string, string>).authorization ?? null });
    const r = handler(body.params.name, body.params.arguments);
    const payload = { jsonrpc: '2.0', id: 1, ...((r.body as object) ?? {}) };
    if (r.sse) return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, { status: r.status ?? 200, headers: { 'content-type': 'text/event-stream' } });
    return new Response(JSON.stringify(payload), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  });
  return { client, seen };
}

describe('MiaoClient', () => {
  it('sends bearer token and parses JSON tool text', async () => {
    const f = fakeMiao(() => ({ body: { result: { content: [{ type: 'text', text: JSON.stringify(RULES) }] } } }));
    const rules = await listCustomRules(f.client);
    expect(rules.map((r) => r.id)).toEqual([7, 9]);
    expect(rules[0]).toMatchObject({ type: 'rules', mode: 'prepend', enabled: true });
    expect(f.seen[0]).toEqual({ name: 'custom_rule_list', args: {}, auth: 'Bearer tok' });
    expect(await ping(f.client)).toBe(2);
  });

  it('accepts SSE responses', async () => {
    const f = fakeMiao(() => ({ sse: true, body: { result: { content: [{ type: 'text', text: '3' }] } } }));
    expect(await f.client.callTool('license_status')).toBe(3);
  });

  it('maps auth / tool / rpc errors', async () => {
    const unauth = fakeMiao(() => ({ body: { result: { content: [{ type: 'text', text: 'HTTP 401: {"code":401,"msg":"无效凭据"}' }], isError: true } } }));
    await expect(listCustomRules(unauth.client)).rejects.toMatchObject({ name: 'MiaoError', kind: 'auth', message: 'API 令牌无效或已吊销' });
    const http401 = fakeMiao(() => ({ status: 401, body: {} }));
    await expect(listCustomRules(http401.client)).rejects.toMatchObject({ kind: 'auth' });
    const toolErr = fakeMiao(() => ({ body: { result: { content: [{ type: 'text', text: 'confirm required' }], isError: true } } }));
    await expect(deleteCustomRule(toolErr.client, 7)).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('custom_rule_delete') });
    const rpcErr = fakeMiao(() => ({ body: { error: { code: -32602, message: 'bad params' } } }));
    await expect(listCustomRules(rpcErr.client)).rejects.toMatchObject({ kind: 'api', message: 'miaomiaowuX: bad params' });
    const badShape = fakeMiao(() => ({ body: { result: { content: [{ type: 'text', text: '{"oops":1}' }] } } }));
    await expect(listCustomRules(badShape.client)).rejects.toMatchObject({ kind: 'format' });
    await expect(new MiaoClient('https://x', 't', async () => { throw new TypeError('Failed to fetch'); }).callTool('x')).rejects.toMatchObject({ kind: 'network' });
    await expect(new MiaoClient('https://x', 't', async () => new Response('<html>', { status: 200 })).callTool('x')).rejects.toMatchObject({ kind: 'format' });
  });

  it('create / update / delete send the documented arguments', async () => {
    const f = fakeMiao(() => ({ body: { result: { content: [{ type: 'text', text: JSON.stringify(RULES[0]) }] } } }));
    await createCustomRule(f.client, { name: 'n', type: 'rules', mode: 'prepend', content: '- MATCH,DIRECT' });
    await updateCustomRule(f.client, 7, { content: 'x', enabled: false });
    await deleteCustomRule(f.client, 7);
    expect(f.seen.map((s) => s.name)).toEqual(['custom_rule_create', 'custom_rule_update', 'custom_rule_delete']);
    expect(f.seen[0]?.args).toEqual({ name: 'n', type: 'rules', mode: 'prepend', content: '- MATCH,DIRECT', enabled: true });
    expect(f.seen[1]?.args).toEqual({ id: 7, content: 'x', enabled: false });
    expect(f.seen[2]?.args).toEqual({ id: 7, confirm: true });
    expect(MANAGED_RULE_MODE).toBe('prepend');
  });
});

describe('managed rule lines', () => {
  it('parses, adds and removes rule lines', () => {
    const lines = parseManagedLines('# comment\n- DOMAIN-SUFFIX,uecast.cn,DIRECT\n- bogus\n');
    expect(lines).toEqual(['DOMAIN-SUFFIX,uecast.cn,DIRECT']);
    expect(addManagedLine(lines, 'DOMAIN,api.openai.com,AI 服务')).toEqual(['DOMAIN-SUFFIX,uecast.cn,DIRECT', 'DOMAIN,api.openai.com,AI 服务']);
    expect(addManagedLine(lines, 'DOMAIN-SUFFIX,uecast.cn,DIRECT')).toBeNull();
    expect(() => addManagedLine(lines, 'bad')).toThrow('规则格式无效');
    expect(removeManagedLine(lines, 'DOMAIN-SUFFIX,uecast.cn,DIRECT')).toEqual([]);
    expect(formatManagedLines(['MATCH,DIRECT'])).toBe('- MATCH,DIRECT');
    expect(findManaged(RULES, '我的过滤规则')?.id).toBe(7);
    expect(findManaged(RULES, 'dns-override')).toBeUndefined();
  });
});

describe('ClashClient', () => {
  it('talks to the RESTful API with bearer secret and maps failures', async () => {
    const seen: { url: string; method: string; body?: string; auth?: string }[] = [];
    const client = new ClashClient('http://192.168.1.1:9090/', 's3', async (input, init) => {
      const url = String(input);
      seen.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : undefined, auth: (init?.headers as Record<string, string>).authorization });
      if (url.endsWith('/version')) return new Response('{"meta":true,"version":"alpha"}');
      if (url.includes('/delay')) return new Response('{"message":"An error occurred in the delay test"}', { status: 504 });
      if (url.endsWith('/nope')) return new Response('', { status: 404 });
      if (url.includes('secret-bad')) return new Response('', { status: 401 });
      return new Response('{}');
    });
    expect(await client.version()).toEqual({ meta: true, version: 'alpha' });
    await client.select('🚀 节点选择', 'A');
    await client.setMode('global');
    await client.closeConnection('id/1');
    expect(seen.map((s) => `${s.method} ${s.url}${s.body ? ' ' + s.body : ''}`)).toEqual([
      'GET http://192.168.1.1:9090/version',
      'PUT http://192.168.1.1:9090/proxies/%F0%9F%9A%80%20%E8%8A%82%E7%82%B9%E9%80%89%E6%8B%A9 {"name":"A"}',
      'PATCH http://192.168.1.1:9090/configs {"mode":"global"}',
      'DELETE http://192.168.1.1:9090/connections/id%2F1',
    ]);
    expect(seen[0]?.auth).toBe('Bearer s3');
    await expect(client.delay('x')).rejects.toMatchObject({ kind: 'api', message: expect.stringContaining('An error occurred in the delay test') });
    await expect(new ClashClient('http://h', '', async () => new Response('', { status: 404 })).version()).rejects.toMatchObject({ kind: 'notfound' });
    await expect(new ClashClient('http://h/secret-bad', '', async () => new Response('', { status: 401 })).version()).rejects.toMatchObject({ kind: 'auth' });
    await expect(new ClashClient('http://h', '', async () => { throw new TypeError('Failed to fetch'); }).version()).rejects.toMatchObject({ kind: 'network' });
    expect(await new ClashClient('http://h', '', async () => new Response('{"rules":[{"index":0,"type":"Match","payload":"","proxy":"DIRECT"}]}')).rules()).toHaveLength(1);
    expect(await new ClashClient('http://h', '', async () => new Response('{}')).rules()).toEqual([]);
  });
});
