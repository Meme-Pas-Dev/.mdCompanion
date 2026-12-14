// Génère les icônes à partir de tools/icon.svg (« md » italique, crème sur bleu encre) :
//   tauri/src-tauri/icons/icon.ico (DIB 32 bits jusqu'à 128 px + PNG 256), icon.png et 32x32 / 128x128 / 256x256.png,
//   tauri/ui/logo.png, src/MdCompanion/Assets/app.ico et logo.png (version WPF).
// Usage : node tools/make-icon.mjs   (nécessite Playwright et Chromium : npm i -g playwright && npx playwright install chromium)
import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// require() suit NODE_PATH, ce qui permet d'utiliser un Playwright installé globalement.
const { chromium } = createRequire(import.meta.url)('playwright');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(join(root, 'tools/icon.svg'), 'utf8');

const browser = await chromium.launch();
const page = await browser.newPage();
const cache = new Map();
async function render(size) {
  if (cache.has(size)) return cache.get(size);
  await page.setViewportSize({ width: size, height: size });
  const s = svg.replace(/width="\d+" height="\d+"/, `width="${size}" height="${size}"`);
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${s}`);
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
  // Pixels RGBA, lus dans le navigateur pour construire les entrées DIB de l'ICO.
  const rgba = await page.evaluate(async ({ b64, size }) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = size;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    return Array.from(g.getImageData(0, 0, size, size).data);
  }, { b64: png.toString('base64'), size });
  const r = { png, rgba: Buffer.from(rgba) };
  cache.set(size, r);
  return r;
}

function dib(size, rgba) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0); head.writeInt32LE(size, 4); head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12); head.writeUInt16LE(32, 14);
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = ((size - 1 - y) * size + x) * 4, j = (y * size + x) * 4;
    px[i] = rgba[j + 2]; px[i + 1] = rgba[j + 1]; px[i + 2] = rgba[j]; px[i + 3] = rgba[j + 3];
  }
  return Buffer.concat([head, px, Buffer.alloc(Math.ceil(size / 32) * 4 * size)]);
}

async function writeIco(path) {
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  const images = [];
  for (const s of sizes) { const r = await render(s); images.push(s >= 256 ? r.png : dib(s, r.rgba)); }
  const dir = Buffer.alloc(6 + 16 * sizes.length);
  dir.writeUInt16LE(1, 2); dir.writeUInt16LE(sizes.length, 4);
  let offset = dir.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i, d = s >= 256 ? 0 : s;
    dir[e] = d; dir[e + 1] = d; dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(images[i].length, e + 8); dir.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  writeFileSync(path, Buffer.concat([dir, ...images]));
}
const writePng = async (path, size) => writeFileSync(path, (await render(size)).png);

const icons = join(root, 'tauri/src-tauri/icons');
const wpf = join(root, 'src/MdCompanion/Assets');
await writeIco(join(icons, 'icon.ico'));
await writePng(join(icons, 'icon.png'), 512);
for (const s of [32, 128, 256]) await writePng(join(icons, `${s}x${s}.png`), s);
await writePng(join(root, 'tauri/ui/logo.png'), 256);
if (existsSync(wpf)) {
  await writeIco(join(wpf, 'app.ico'));
  await writePng(join(wpf, 'logo.png'), 256);
}
await browser.close();
console.log('Icônes générées.');
