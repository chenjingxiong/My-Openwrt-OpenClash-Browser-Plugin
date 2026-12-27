// chrome.* 适配层：会话缓存存储与 LuCI cookie 读取。其余模块不直接触碰 chrome API，便于单测。
import type { SessionStore } from './openwrt/ubus';

export const sessionStore: SessionStore = {
  get: async (key) => (await chrome.storage.session.get(key))[key] as string | undefined,
  set: async (key, value) => chrome.storage.session.set({ [key]: value }),
  delete: async (key) => chrome.storage.session.remove(key),
};

/** LuCI 表单登录后由浏览器自动保存的 sysauth cookie（其值即 ubus 会话 id）。 */
export async function getLuciCookie(baseUrl: string, names: string[]): Promise<string | undefined> {
  for (const name of names) {
    const c = await chrome.cookies.get({ url: baseUrl + '/', name });
    if (c?.value) return c.value;
  }
  return undefined;
}
