// 插件本地凭据加密：AES-GCM (WebCrypto)。
// 密钥为设备级随机密钥，与密文一同保存在 chrome.storage.local —— 防止明文落盘/被一眼看到，
// 不防御整个浏览器配置目录被完整拷贝的情况（扩展没有可用的系统密钥库）。
const enc = new TextEncoder();
const dec = new TextDecoder();
const keyCache = new Map<string, CryptoKey>();

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function generateKey(): Promise<JsonWebKey> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  return crypto.subtle.exportKey('jwk', key);
}

async function importKey(jwk: JsonWebKey): Promise<CryptoKey> {
  let key = keyCache.get(jwk.k ?? '');
  if (!key) {
    key = await crypto.subtle.importKey('jwk', jwk, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    keyCache.set(jwk.k ?? '', key);
  }
  return key;
}

export async function encryptText(plain: string, jwk: JsonWebKey): Promise<string> {
  const key = await importKey(jwk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain)));
  return `${toB64(iv)}.${toB64(ct)}`;
}

export async function decryptText(sealed: string, jwk: JsonWebKey): Promise<string> {
  const [ivB64, ctB64] = sealed.split('.');
  if (!ivB64 || !ctB64) throw new Error('密文格式错误');
  const key = await importKey(jwk);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(ivB64) }, key, fromB64(ctB64));
  return dec.decode(pt);
}

export function randomId(bytes = 8): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}
