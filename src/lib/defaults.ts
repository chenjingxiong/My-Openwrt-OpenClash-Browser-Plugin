// 运行时默认配置：由 scripts/build.mjs 在构建时注入（本地 local.config.json 或通用默认值）。
export interface BuildDefaults {
  routers: { name: string; host: string; username: string; password: string }[];
  miaomiaowuX: { baseUrl: string; apiToken: string };
  onePanel: { name: string; baseUrl: string; apiKey: string }[];
}

export const GENERIC_DEFAULTS: BuildDefaults = {
  routers: [{ name: '路由器 1', host: 'http://192.168.1.1', username: 'root', password: 'password' }],
  miaomiaowuX: { baseUrl: '', apiToken: '' },
  onePanel: [],
};

declare const __BUILD_DEFAULTS__: BuildDefaults | undefined;
declare const __APP_VERSION__: string | undefined;

export const BUILD_DEFAULTS: BuildDefaults = typeof __BUILD_DEFAULTS__ !== 'undefined' ? __BUILD_DEFAULTS__ : GENERIC_DEFAULTS;
export const APP_VERSION: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev';
