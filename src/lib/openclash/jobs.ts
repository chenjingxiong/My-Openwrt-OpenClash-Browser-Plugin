// OpenClash 长任务：重启（应用本地自定义规则）与订阅更新（miaomiaowuX 覆写生效）。
import { ClashClient } from '../clash/client';
import { sleep } from '../util';
import { CUSTOM_RULES_FILE, OpenWrtApi } from '../openwrt/api';

export interface JobProgress {
  elapsedMs: number;
  running: boolean;
  pid: number | null;
  /** /tmp/openclash.log 尾部 */
  log: string[];
}

export interface JobResult {
  elapsedMs: number;
  pid: number | null;
  log: string[];
}

export class OpenClashJobError extends Error {
  constructor(
    message: string,
    readonly log: string[] = [],
  ) {
    super(message);
    this.name = 'OpenClashJobError';
  }
}

export interface JobsOptions {
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export const RESTART_PID_FILE = '/tmp/openwrt-plugin-restart.pid';
export const UPDATE_PID_FILE = '/tmp/openwrt-plugin-update.pid';

export class OpenClashJobs {
  private readonly pause: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly api: OpenWrtApi,
    private readonly clash: ClashClient,
    private readonly opts: JobsOptions = {},
  ) {
    this.pause = opts.sleep ?? sleep;
    this.now = opts.now ?? (() => Date.now());
  }

  /** `/etc/init.d/openclash restart`：由现有订阅配置 + 自定义规则重新生成运行配置并启动（不下载订阅）。 */
  restart(onProgress?: (p: JobProgress) => void): Promise<JobResult> {
    return this.run('/etc/init.d/openclash restart', RESTART_PID_FILE, onProgress);
  }

  /** OpenClash 自己的订阅更新入口 `openclash.sh <配置文件名>`：下载订阅后重启。 */
  updateSubscription(configFile: string, onProgress?: (p: JobProgress) => void): Promise<JobResult> {
    if (!/^[\w.-]+\.ya?ml$/i.test(configFile)) return Promise.reject(new Error(`配置文件名不合法: ${configFile}`));
    return this.run(`/usr/share/openclash/openclash.sh '${configFile}'`, UPDATE_PID_FILE, onProgress);
  }

  /** 自定义规则文件是否已存在且包含 `rules:` 键；不存在时返回 null。 */
  async customRulesFileState(): Promise<{ size: number; mtime: number } | null> {
    return this.api.statFile(CUSTOM_RULES_FILE);
  }

  private async run(command: string, pidFile: string, onProgress?: (p: JobProgress) => void): Promise<JobResult> {
    const timeoutMs = this.opts.timeoutMs ?? 240_000;
    const pollMs = this.opts.pollMs ?? 2000;
    const started = this.now();
    const before = await this.api.openClashService();
    await this.api.startDetached(command, pidFile);
    let log: string[] = [];
    while (this.now() - started < timeoutMs) {
      await this.pause(pollMs);
      const svc = await this.api.openClashService().catch(() => ({ running: false, pid: null }));
      log = await this.api.openClashLog(6).catch(() => log);
      const pidChanged = svc.running && (before.pid == null || svc.pid !== before.pid);
      let apiUp = false;
      if (pidChanged) {
        apiUp = await this.clash.version().then(
          () => true,
          () => false,
        );
      }
      onProgress?.({ elapsedMs: this.now() - started, running: svc.running, pid: svc.pid, log });
      if (apiUp) {
        await this.api.removeFile(pidFile).catch(() => undefined);
        return { elapsedMs: this.now() - started, pid: svc.pid, log };
      }
    }
    throw new OpenClashJobError(`OpenClash 在 ${Math.round(timeoutMs / 1000)} 秒内未恢复运行，请查看日志`, log);
  }
}
