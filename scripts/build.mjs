// 构建脚本：esbuild 打包 → dist/（浏览器可直接「加载已解压的扩展程序」）
//
// 默认配置注入规则（见 README「默认配置与私密配置」）：
//   - 仓库根目录存在 local.config.json（已 gitignore）→ 其内容作为本地构建的默认配置；
//   - 不存在（例如 GitHub Actions）→ 使用通用默认值（192.168.1.1 / root / password）。
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

const GENERIC_DEFAULTS = {
  routers: [{ name: '路由器 1', host: 'http://192.168.1.1', username: 'root', password: 'password' }],
  miaomiaowuX: { baseUrl: '', apiToken: '' },
  onePanel: [],
};

function normalizeHost(host) {
  const s = String(host).trim();
  return /^https?:\/\//i.test(s) ? s.replace(/\/+$/, '') : 'http://' + s.replace(/\/+$/, '');
}

async function loadDefaults() {
  const file = path.join(root, 'local.config.json');
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { source: 'generic', value: GENERIC_DEFAULTS };
    throw err;
  }
  const local = JSON.parse(raw);
  if (!Array.isArray(local.routers) || local.routers.length === 0) {
    throw new Error('local.config.json: routers 必须是非空数组');
  }
  const routers = local.routers.map((r, i) => {
    for (const k of ['host', 'username', 'password']) {
      if (typeof r[k] !== 'string' || !r[k]) throw new Error(`local.config.json: routers[${i}].${k} 缺失`);
    }
    return { name: String(r.name || `路由器 ${i + 1}`), host: normalizeHost(r.host), username: r.username, password: r.password };
  });
  const m = local.miaomiaowuX || {};
  // onePanel 为可选数组：[{ name, baseUrl, apiKey }]
  const panels = (Array.isArray(local.onePanel) ? local.onePanel : []).map((p, i) => {
    if (typeof p.baseUrl !== 'string' || !p.baseUrl) throw new Error(`local.config.json: onePanel[${i}].baseUrl 缺失`);
    if (typeof p.apiKey !== 'string' || !p.apiKey) throw new Error(`local.config.json: onePanel[${i}].apiKey 缺失`);
    return { name: String(p.name || `1Panel ${i + 1}`), baseUrl: normalizeHost(p.baseUrl), apiKey: p.apiKey };
  });
  return {
    source: 'local',
    value: {
      routers,
      miaomiaowuX: {
        baseUrl: m.baseUrl ? normalizeHost(m.baseUrl) : '',
        apiToken: typeof m.apiToken === 'string' ? m.apiToken : '',
      },
      onePanel: panels,
    },
  };
}

const defaults = await loadDefaults();
const buildTime = new Date().toISOString();
console.log(`defaults: ${defaults.source === 'local' ? 'local.config.json' : 'generic (192.168.1.1)'} — ${defaults.value.routers.length} router(s), miaomiaowuX ${defaults.value.miaomiaowuX.baseUrl ? 'configured' : 'empty'}, ${defaults.value.onePanel.length} 1Panel instance(s)`);

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

await build({
  entryPoints: {
    background: 'src/background.ts',
    dashboard: 'src/pages/dashboard.ts',
    popup: 'src/pages/popup.ts',
    quick: 'src/pages/quick.ts',
    styles: 'src/ui/styles.css',
  },
  outdir: dist,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_TIME__: JSON.stringify(buildTime),
    __BUILD_DEFAULTS__: JSON.stringify(defaults.value),
  },
});

// Content script 必须为 IIFE 格式（MV3 不直接支持 ESM content_scripts）
await build({
  entryPoints: ['src/content/overlay.ts'],
  outfile: path.join(dist, 'content.js'),
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
});

const manifest = (await readFile(path.join(root, 'static/manifest.json'), 'utf8')).replaceAll('__VERSION__', pkg.version);
await writeFile(path.join(dist, 'manifest.json'), manifest);
for (const f of ['popup.html', 'dashboard.html', 'quick.html']) await cp(path.join(root, 'static', f), path.join(dist, f));
await cp(path.join(root, 'static/icons'), path.join(dist, 'icons'), { recursive: true });

console.log(`built v${pkg.version} → dist/`);
