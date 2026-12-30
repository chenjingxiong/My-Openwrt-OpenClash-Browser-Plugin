import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { errMsg } from '../lib/util';
import { hasSyncableChange, loadSettings, saveSettings, type Settings } from '../lib/settings';

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
}

/** 加载异步数据；interval（秒）> 0 时静默轮询（出错时保留旧数据）。 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], opts: { interval?: number; enabled?: boolean } = {}) {
  const [state, setState] = useState<AsyncState<T>>({ data: null, error: null, loading: true });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (quiet: boolean) => {
    if (!quiet) setState((s) => ({ ...s, loading: true }));
    try {
      const data = await fnRef.current();
      setState({ data, error: null, loading: false });
    } catch (e) {
      setState((s) => ({ data: quiet ? s.data : null, error: errMsg(e), loading: false }));
    }
  }, []);
  const { interval, enabled } = opts;
  useEffect(() => {
    if (enabled === false) {
      // 停用时清空旧数据，避免切换路由器后显示上一台的数据
      setState({ data: null, error: null, loading: false });
      return;
    }
    void run(false);
    if (!interval) return;
    const t = setInterval(() => void run(true), interval * 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, interval, enabled]);
  const refresh = useCallback(() => run(false), [run]);
  return { ...state, refresh };
}

export interface SettingsState {
  settings: Settings | null;
  error: string | null;
  /** 函数式更新并持久化（fn 可为异步，用于加密切面）；preserveTimestamp = true 时不自动刷新 configUpdatedAt */
  update: (fn: (s: Settings) => Settings | Promise<Settings>, opts?: { preserveTimestamp?: boolean }) => Promise<Settings>;
}

export function useSettingsState(): SettingsState {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    loadSettings().then(setSettings, (e) => setError(errMsg(e)));
  }, []);
  const update = useCallback(async (fn: (s: Settings) => Settings | Promise<Settings>, opts?: { preserveTimestamp?: boolean }) => {
    const prev = await loadSettings();
    const rawNext = await fn(prev);
    const next = !opts?.preserveTimestamp && hasSyncableChange(prev, rawNext) ? { ...rawNext, configUpdatedAt: new Date().toISOString() } : rawNext;
    await saveSettings(next);
    setSettings(next);
    return next;
  }, []);
  return { settings, error, update };
}

/** 把主题写到 <html data-theme>；auto 跟随系统。 */
export function useTheme(theme: string): void {
  useEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const dark = theme === 'dark' || (theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
      root.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    const mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [theme]);
}

/** 轮询采样形成的时间序列（最多 max 个点）。 */
export function useSeries<T>(max = 60): { series: T[]; push: (v: T) => void; reset: () => void } {
  const [series, setSeries] = useState<T[]>([]);
  const push = useCallback((v: T) => setSeries((s) => [...s, v].slice(-max)), [max]);
  const reset = useCallback(() => setSeries([]), []);
  return { series, push, reset };
}

export interface Toast {
  id: number;
  kind: 'ok' | 'error' | 'info';
  text: string;
}

type ToastEvent = { type: 'add'; toast: Toast } | { type: 'remove'; id: number };

let toastSeq = 0;
const toastListeners = new Set<(e: ToastEvent) => void>();

const emitToast = (e: ToastEvent) => toastListeners.forEach((l) => l(e));

export function toast(kind: Toast['kind'], text: string, ttl = 5000): void {
  const id = ++toastSeq;
  emitToast({ type: 'add', toast: { id, kind, text } });
  setTimeout(() => emitToast({ type: 'remove', id }), ttl);
}

export function useToasts(): Toast[] {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    const listener = (e: ToastEvent) =>
      setList((s) =>
        e.type === 'remove'
          ? s.filter((x) => x.id !== e.id)
          : e.toast.kind === 'info' && s.some((x) => x.text === e.toast.text)
            ? s
            : [...s, e.toast],
      );
    toastListeners.add(listener);
    return () => {
      toastListeners.delete(listener);
    };
  }, []);
  return list;
}
