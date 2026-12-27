// miaomiaowuX 主控的 MCP 客户端（/mcp，Streamable HTTP，无状态）。
// 开启「网页加密通道保护」的主控会拒绝明文 REST API，MCP 是唯一可用的自动化通道；覆写管理对应 custom_rule_* 工具。
import { asString, isRecord } from '../guards';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface MiaoCustomRule {
  id: number;
  name: string;
  type: 'rules' | 'dns' | 'rule-providers' | string;
  mode: 'replace' | 'prepend' | 'append' | string;
  content: string;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
  shared?: unknown;
}

export interface MiaoCustomRuleInput {
  name: string;
  type: 'rules' | 'dns' | 'rule-providers';
  mode: 'replace' | 'prepend' | 'append';
  content: string;
  enabled?: boolean;
}

export type MiaoCustomRulePatch = Partial<Omit<MiaoCustomRuleInput, 'enabled'>> & { enabled?: boolean };

export class MiaoError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'api' | 'network' | 'format',
  ) {
    super(message);
    this.name = 'MiaoError';
  }
}

interface RpcError {
  code: number;
  message: string;
}

interface RpcResponse {
  jsonrpc?: string;
  id?: number | null;
  result?: { content?: { type?: string; text?: string }[]; isError?: boolean };
  error?: RpcError;
}

export const MANAGED_RULE_TYPE = 'rules' as const;
export const MANAGED_RULE_MODE = 'prepend' as const;

export class MiaoClient {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private reqId = 0;

  constructor(
    baseUrl: string,
    readonly token: string,
    fetchImpl?: FetchLike,
    private readonly timeoutMs = 30_000,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** 调用 MCP 工具；工具返回的文本若是 JSON 则解析后返回，否则返回文本。 */
  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.reqId, method: 'tools/call', params: { name, arguments: args } }),
        signal: ctrl.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const aborted = e instanceof Error && e.name === 'AbortError';
      throw new MiaoError(aborted ? '连接超时' : `无法连接 miaomiaowuX: ${e instanceof Error ? e.message : String(e)}`, 'network');
    }
    let text: string;
    try {
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401) throw new MiaoError('API 令牌无效或已吊销', 'auth');
    if (res.status === 403) throw new MiaoError('令牌权限不足（需要管理员令牌）', 'auth');
    if (!res.ok) throw new MiaoError(`miaomiaowuX HTTP ${res.status}: ${text.slice(0, 200)}`, 'api');
    const msg = this.parseRpc(res.headers.get('content-type') ?? '', text);
    if (msg.error) {
      const unauthorized = /401|无效凭据|unauthorized/i.test(msg.error.message);
      throw new MiaoError(unauthorized ? 'API 令牌无效或已吊销' : `miaomiaowuX: ${msg.error.message}`, unauthorized ? 'auth' : 'api');
    }
    const content = msg.result?.content ?? [];
    const first = content[0]?.text ?? '';
    const parsed = this.parseToolText(first);
    if (msg.result?.isError) {
      const unauthorized = /HTTP 401/.test(first);
      throw new MiaoError(unauthorized ? 'API 令牌无效或已吊销' : `miaomiaowuX 工具 ${name} 失败: ${first.slice(0, 300)}`, unauthorized ? 'auth' : 'api');
    }
    return parsed as T;
  }

  // ---------- 内部 ----------

  /** 响应可能是 JSON，也可能是 SSE（取最后一个 data: 行）。 */
  private parseRpc(contentType: string, text: string): RpcResponse {
    if (contentType.includes('text/event-stream')) {
      const last = text
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .at(-1);
      if (!last) throw new MiaoError('miaomiaowuX 返回了空的 SSE 流', 'format');
      return JSON.parse(last.slice(5).trim()) as RpcResponse;
    }
    try {
      return JSON.parse(text) as RpcResponse;
    } catch {
      throw new MiaoError('miaomiaowuX 响应不是 JSON（地址是否指向主控？）', 'format');
    }
  }

  private parseToolText(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

function parseRule(data: unknown): MiaoCustomRule | null {
  if (!isRecord(data) || typeof data.id !== 'number') return null;
  return {
    id: data.id,
    name: asString(data.name) ?? '',
    type: asString(data.type) ?? 'rules',
    mode: asString(data.mode) ?? 'prepend',
    content: asString(data.content) ?? '',
    enabled: data.enabled !== false,
    created_at: asString(data.created_at),
    updated_at: asString(data.updated_at),
    shared: data.shared,
  };
}

function asRuleList(data: unknown): MiaoCustomRule[] {
  if (!Array.isArray(data)) throw new MiaoError('custom_rule_list 返回格式异常', 'format');
  return data.flatMap((r) => {
    const rule = parseRule(r);
    return rule ? [rule] : [];
  });
}

function asRule(data: unknown): MiaoCustomRule {
  const rule = parseRule(data);
  if (!rule) throw new MiaoError('覆写规则返回格式异常', 'format');
  return rule;
}

export const listCustomRules = async (c: MiaoClient): Promise<MiaoCustomRule[]> => asRuleList(await c.callTool('custom_rule_list'));

export const getCustomRule = async (c: MiaoClient, id: number): Promise<MiaoCustomRule> => asRule(await c.callTool('custom_rule_get', { id }));

export const createCustomRule = async (c: MiaoClient, input: MiaoCustomRuleInput): Promise<MiaoCustomRule> =>
  asRule(await c.callTool('custom_rule_create', { ...input, enabled: input.enabled ?? true }));

export const updateCustomRule = async (c: MiaoClient, id: number, patch: MiaoCustomRulePatch): Promise<unknown> =>
  c.callTool('custom_rule_update', { id, ...patch });

export const deleteCustomRule = async (c: MiaoClient, id: number): Promise<unknown> => c.callTool('custom_rule_delete', { id, confirm: true });

/** 连接测试：列出覆写规则即视为令牌有效。 */
export const ping = async (c: MiaoClient): Promise<number> => (await listCustomRules(c)).length;
