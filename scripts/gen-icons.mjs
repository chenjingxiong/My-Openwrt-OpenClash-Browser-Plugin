// 生成插件图标 PNG（16/32/48/128），纯 Node 实现，无外部依赖。运行：npm run icons
import { deflateSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const outDir = path.resolve(import.meta.dirname, '../static/icons');
const SIZES = [16, 32, 48, 128];

// ---------- PNG 编码 ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: none
    Buffer.from(rgba.buffer, y * width * 4, width * 4).copy(raw, y * stride + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 图形：深蓝圆角方块 + 白色经纬圆环 + 绿色状态灯 ----------
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (d, px) => {
  // d: 有符号距离（像素，负数在内），px: 半像素宽度
  const t = Math.max(0, Math.min(1, 0.5 - d / (2 * px)));
  return t * t * (3 - 2 * t);
};
const mix = (c1, a1, c2, a2) => {
  const out = a1 + a2 * (1 - a1);
  return [lerp(c2[0], c1[0], out ? a1 / out : 0), lerp(c2[1], c1[1], out ? a1 / out : 0), lerp(c2[2], c1[2], out ? a1 / out : 0), out];
};
function sample(x, y, size) {
  const px = 1;
  const cx = x - size / 2;
  const cy = y - size / 2;
  const half = size / 2;
  const r = size * 0.2;
  const qx = Math.abs(cx) - (half - r);
  const qy = Math.abs(cy) - (half - r);
  const dBox = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  const aBox = smooth(dBox, px);
  if (aBox <= 0) return [0, 0, 0, 0];
  const t = y / size;
  let col = [lerp(0x1e, 0x0b, t), lerp(0x3a, 0x1f, t), lerp(0x8a, 0x44, t)]; // #1e3a8a → #0b1f44
  const rad = Math.hypot(cx, cy);
  const ringR = size * 0.27;
  const ringW = size * 0.055;
  const aRing = smooth(Math.abs(rad - ringR) - ringW, px);
  const aEquator = smooth(Math.abs(cy) - size * 0.018, px) * smooth(rad - ringR - ringW, px);
  const aMeridian = smooth(Math.abs(Math.abs(cx) * 1.9 - rad) - size * 0.016, px) * smooth(rad - ringR - ringW, px);
  const aGlobe = Math.max(aRing, aEquator * 0.9, aMeridian * 0.9);
  const white = [0xf8, 0xfa, 0xfc];
  col = mix(white, aGlobe, col, aBox);
  // 状态灯：右下角，先用背景色描边再填绿色
  const lx = cx - size * 0.2;
  const ly = cy - size * 0.2;
  const dLed = Math.hypot(lx, ly);
  const aLedCut = smooth(dLed - size * 0.115, px);
  const aLed = smooth(dLed - size * 0.08, px);
  const bg = [0x0f, 0x25, 0x50];
  col = mix(bg, aLedCut, col, aBox);
  col = mix([0x4a, 0xde, 0x80], aLed, col, aBox);
  const alpha = Math.max(aBox, aLed);
  return [col[0], col[1], col[2], Math.round(alpha * 255)];
}

function render(size) {
  const SS = 4;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          const s = sample(px, py, size);
          r += s[0] * s[3];
          g += s[1] * s[3];
          b += s[2] * s[3];
          a += s[3];
        }
      }
      const i = (y * size + x) * 4;
      rgba[i] = a ? Math.round(r / a) : 0;
      rgba[i + 1] = a ? Math.round(g / a) : 0;
      rgba[i + 2] = a ? Math.round(b / a) : 0;
      rgba[i + 3] = Math.round(a / (SS * SS));
    }
  }
  return encodePng(size, size, rgba);
}

await mkdir(outDir, { recursive: true });
for (const size of SIZES) {
  const buf = render(size);
  await writeFile(path.join(outDir, `icon-${size}.png`), buf);
  console.log(`icon-${size}.png (${buf.length} bytes)`);
}
