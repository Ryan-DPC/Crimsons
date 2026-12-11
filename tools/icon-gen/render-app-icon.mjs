/**
 * Rasterizes the CRIMSONS app icon source (brand/crimsons-app-icon.svg) into
 * crimson/app-icon.png, the 1024x1024 input for `tauri icon`.
 *
 * The SVG already contains the safe margin (~8%) so Windows and macOS never clip the mark.
 *
 * Usage:  cd tools/icon-gen && npm install && node render-app-icon.mjs
 * Then:   cd crimson && npx tauri icon app-icon.png
 */
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Resvg } from '@resvg/resvg-js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'brand/crimsons-app-icon.svg');
const APP_ICON_OUT = path.join(ROOT, 'crimson/app-icon.png');
const CANVAS = 1024;

const resvg = new Resvg(readFileSync(SRC, 'utf8'), {
  fitTo: { mode: 'width', value: CANVAS },
  background: 'rgba(0, 0, 0, 0)',
});
writeFileSync(APP_ICON_OUT, resvg.render().asPng());

console.log(`Wrote ${path.relative(ROOT, APP_ICON_OUT)} (${CANVAS}x${CANVAS})`);
