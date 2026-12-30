// WebDAV 客户端：基于 fetch 的轻量读写（支持 Basic Auth UTF-8、目录自动 MKCOL、清晰错误提示）。
import type { FetchLike } from '../miao/client';

export const DEFAULT_SYNC_FILENAME = 'openwrt-assistant-config.json';

export class WebDavError extends Error {
  constructor(
    message: string,
    readonly kind: 'config' | 'auth' | 'not_found' | 'http' | 'network' | 'format',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'WebDavError';
  }
}

export interface WebDavConfig {
  url: string;
  username: string;
  password: string;
}

/**
 * 将用户输入解析为实际同步的 JSON 文件 URL：
 * - 必须以 http:// 或 https:// 开头；
 * - 若路径以 .json 结尾则直接使用，否则视为目录并自动拼接默认文件名。
 */
export function resolveWebDavFileUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new WebDavError('请填写 WebDAV 路径', 'config');
  if (!/^https?:\/\//i.test(raw)) {
    throw new WebDavError('WebDAV 路径需以 http:// 或 https:// 开头', 'config');
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new WebDavError('WebDAV 路径格式不正确', 'config');
  }
  u.hash = '';
  u.search = '';
  if (u.pathname.endsWith('/')) {
    u.pathname += DEFAULT_SYNC_FILENAME;
  } else if (!/\.json$/i.test(u.pathname)) {
    u.pathname += `/${DEFAULT_SYNC_FILENAME}`;
  }
  return u.toString();
}

/** UTF-8 安全的 Base64 编码（避免用户名/密码含中文时 btoa 报错）。 */
function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `Basic ${btoa(bin)}`;
}

/** 根据文件 URL 列出所有需要确保存在的父级目录 URL（由浅到深）。 */
function parentDirUrls(fileUrl: string): string[] {
  const u = new URL(fileUrl);
  const parts = u.pathname.split('/').filter(Boolean);
  parts.pop(); // 去掉文件名
  const dirs: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    dirs.push(`${u.origin}/${parts.slice(0, i + 1).join('/')}/`);
  }
  return dirs;
}

function statusMessage(status: number, action: string): string {
  if (status === 401) return '认证失败（HTTP 401），请检查 WebDAV 用户名、密码或应用专用密码';
  if (status === 403) return '无权访问（HTTP 403），请确认账户权限及 WebDAV 路径是否正确';
  if (status === 404) return `${action}失败（HTTP 404），路径不存在`;
  if (status === 405) return `${action}被服务器拒绝（HTTP 405），请确认该地址支持 WebDAV 写入`;
  if (status === 409) return `${action}失败（HTTP 409），父目录可能不存在或存在冲突`;
  if (status === 423) return `${action}失败（HTTP 423），远端文件被锁定`;
  if (status === 507) return `${action}失败（HTTP 507），WebDAV 存储空间不足`;
  return `${action}失败（HTTP ${status}）`;
}

export class WebDavClient {
  readonly fileUrl: string;
  private readonly authHeader: string | null;
  private readonly fetchImpl: FetchLike;

  constructor(
    config: WebDavConfig,
    fetchImpl?: FetchLike,
    private readonly timeoutMs = 15_000,
  ) {
    this.fileUrl = resolveWebDavFileUrl(config.url);
    this.authHeader = config.username || config.password ? encodeBasicAuth(config.username, config.password) : null;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.authHeader ? { authorization: this.authHeader, ...extra } : { ...extra };
  }

  private async request(url: string, init: RequestInit, action: string): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...init,
        headers: this.headers((init.headers as Record<string, string> | undefined) ?? {}),
        cache: 'no-store',
        signal: ctrl.signal,
      });
    } catch (e) {
      const aborted = e instanceof Error && e.name === 'AbortError';
      throw new WebDavError(aborted ? `${action}超时，请检查 WebDAV 地址和网络` : `无法连接 WebDAV：${e instanceof Error ? e.message : String(e)}`, 'network');
    } finally {
      clearTimeout(timer);
    }
  }

  /** 读取远端 JSON 文本；文件不存在（404）返回 null。 */
  async getText(): Promise<{ text: string; etag: string | null } | null> {
    const res = await this.request(this.fileUrl, { method: 'GET' }, '读取云端配置');
    if (res.status === 404) return null;
    if (res.status === 401 || res.status === 403) {
      throw new WebDavError(statusMessage(res.status, '读取云端配置'), 'auth', res.status);
    }
    if (!res.ok) {
      throw new WebDavError(statusMessage(res.status, '读取云端配置'), 'http', res.status);
    }
    return { text: await res.text(), etag: res.headers.get('etag') };
  }

  /** 逐级尝试创建父目录；已存在或部分服务虚拟根目录返回 403/405 时继续，由后续 PUT 判定最终结果。 */
  private async ensureParentDirs(): Promise<void> {
    for (const dir of parentDirUrls(this.fileUrl)) {
      const res = await this.request(dir, { method: 'MKCOL' }, '创建目录');
      if (res.status === 401) {
        throw new WebDavError(statusMessage(res.status, '创建目录'), 'auth', res.status);
      }
    }
  }

  /** 上传 JSON 文本；若首次因目录不存在返回 404/409，自动尝试 MKCOL 后重试一次。 */
  async putText(text: string): Promise<{ etag: string | null }> {
    const put = () =>
      this.request(
        this.fileUrl,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: text,
        },
        '上传配置',
      );
    let res = await put();
    if (res.status === 404 || res.status === 409) {
      await this.ensureParentDirs();
      res = await put();
    }
    if (res.status === 401 || res.status === 403) {
      throw new WebDavError(statusMessage(res.status, '上传配置'), 'auth', res.status);
    }
    if (!res.ok) {
      throw new WebDavError(statusMessage(res.status, '上传配置'), 'http', res.status);
    }
    return { etag: res.headers.get('etag') };
  }
}
