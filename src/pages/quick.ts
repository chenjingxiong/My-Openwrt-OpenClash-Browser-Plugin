import { render } from 'preact';
import { html } from 'htm/preact';
import { Popup } from '../ui/popup';

// quick.html?host=example.com：由右键菜单或浮窗打开，站点锁定，窗口高度随内容自适应。
const params = new URLSearchParams(location.search);
const host = params.get('host') || null;
const app = document.getElementById('app')!;

render(html`<${Popup} host=${host} />`, app);

// 自适应弹窗高度以贴合页面实际内容，避免过大留白或遮挡底部按钮
let lastHeight = 0;
let resizeTimer: number | null = null;
const fitWindow = () => {
  const wrap = app.firstElementChild as HTMLElement | null;
  if (!wrap || !chrome.windows?.getCurrent) return;
  const contentH = Math.ceil(wrap.getBoundingClientRect().height);
  if (contentH < 120) return;
  const frameH = Math.max(28, window.outerHeight - window.innerHeight);
  const maxH = Math.max(360, window.screen.availHeight - 40);
  const targetH = Math.min(maxH, Math.max(260, contentH + frameH + 2));
  if (Math.abs(targetH - lastHeight) <= 6) return;
  lastHeight = targetH;
  chrome.windows.getCurrent((win) => {
    if (typeof win?.id !== 'number') return;
    const scr = window.screen as Screen & { availTop?: number; availHeight: number };
    const availTop = scr.availTop ?? 0;
    const maxBottom = availTop + scr.availHeight - 8;
    const top = typeof win.top === 'number' && win.top + targetH > maxBottom ? Math.max(availTop + 8, maxBottom - targetH) : win.top;
    void chrome.windows.update(win.id, { height: targetH, ...(top !== win.top ? { top } : {}) });
  });
};

const scheduleFit = () => {
  if (resizeTimer !== null) clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(fitWindow, 60);
};

if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(scheduleFit);
  ro.observe(app);
}
scheduleFit();
