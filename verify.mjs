/* Verification pass for the Studio Builder rewrite.
 *
 * Setup (once):   npm install --no-save playwright@1.56.0
 * Run:            node verify.mjs
 * Requires:       the site served on http://localhost:5500
 *
 * Pin 1.56.0 — a newer Playwright expects a browser build that is not
 * in this machine's cache, and the bundled download is unavailable.
 * findChrome() below resolves whatever chromium IS cached under
 * %LOCALAPPDATA%\ms-playwright, so no download is needed.
 *
 * Two other environment quirks are handled here, both of which cost
 * real debugging time to find:
 *  - script.js declares its globals with let/const at top level, so
 *    they are NOT properties of window. page.evaluate must reference
 *    them as bare identifiers (paintTarget, surface, …), never
 *    window.paintTarget — that silently reads undefined.
 *  - a live-reload script can re-navigate the page mid-run, so every
 *    wait is a waitForFunction poll rather than a fixed sleep.
 */
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';

const OUT = path.join(process.cwd(), 'verify-out');
fs.mkdirSync(OUT, { recursive: true });

function findChrome() {
  const root = path.join(process.env.LOCALAPPDATA, 'ms-playwright');
  for (const d of fs.readdirSync(root).filter(x => x.startsWith('chromium-')).sort().reverse()) {
    const p = path.join(root, d, 'chrome-win64', 'chrome.exe');
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

const browser = await chromium.launch({
  executablePath: findChrome(),
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });

const consoleErrors = [];
page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') consoleErrors.push('console.error: ' + m.text().slice(0, 200)); });

await page.goto('http://localhost:5500/', { waitUntil: 'load' });

// ---- 1. boots and loads the tee ----
await page.waitForFunction(
  () => typeof paintTarget !== 'undefined' && !!paintTarget,
  null, { timeout: 60000 }
);
record('tee loads and sets a paint target', true,
  await page.evaluate(() => paintTarget.name));

// ---- 2. exactly ONE paint texture on the tee ----
let tex = await page.evaluate(() => {
  const ids = new Set();
  currentModelInstance.traverse(o => { if (o.isMesh && o.material && o.material.map) ids.add(o.material.map.uuid); });
  return { distinct: ids.size, target: paintTarget.name };
});
record('tee: single paint texture', tex.distinct === 1, `distinct=${tex.distinct}`);

// ---- 3. paint a stroke on the tee ----
const drag = async (x1, y1, x2, y2, steps = 24) => {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps);
    await page.waitForTimeout(12);
  }
  await page.mouse.up();
};

await page.click('.mode-btn[data-mode="paint"]');
await page.fill('#brushOpacity', '50').catch(() => {});
await page.$eval('#brushOpacity', el => { el.value = 50; el.dispatchEvent(new Event('input', { bubbles: true })); });
await drag(560, 420, 760, 470);
await page.waitForTimeout(600);
const strokeOps = await page.evaluate(() => surface.ops.filter(o => o.kind === 'stroke').length);
record('tee: stroke committed as a vector op', strokeOps > 0, `ops=${strokeOps}`);
await page.screenshot({ path: path.join(OUT, '01-tee-stroke.png') });

// ---- 4. text with a non-default font ----
await page.click('.mode-btn[data-mode="place"]');
await page.click('#textToolBtn');
await page.fill('#textInput', 'FORM CO');
await page.waitForTimeout(1200);
await page.click('#fontPickerBtn');
await page.waitForTimeout(400);
await page.click('.font-row[data-font="Permanent Marker"]');
await page.waitForTimeout(1600);
const textState = await page.evaluate(() => ({
  hasPending: !!pendingOp && pendingOp.kind === 'text',
  font: pendingOp && pendingOp.font,
  fontReady: document.fonts.check("400 32px 'Permanent Marker'"),
}));
record('text places on garment', textState.hasPending, `font=${textState.font}`);
record('selected webfont actually loaded', textState.fontReady, `check=${textState.fontReady}`);
await page.screenshot({ path: path.join(OUT, '02-tee-text.png') });

await page.click('#applyTextBtn');
await page.waitForTimeout(400);

// ---- 5. switch to hoodie: the real regression ----
await page.click('#garmentRow .chip[data-garment="hoodie"]');
await page.waitForFunction(() => {
  if (typeof currentModelInstance === 'undefined' || !currentModelInstance) return false;
  let n = 0; currentModelInstance.traverse(o => { if (o.isMesh) n++; });
  return n > 1 && typeof paintTarget !== 'undefined' && paintTarget && /hoodie/i.test(paintTarget.name);
}, null, { timeout: 180000 });

const hoodie = await page.evaluate(() => {
  const ids = new Set();
  const stitchesWithPaint = [];
  let meshes = 0;
  currentModelInstance.traverse(o => {
    if (!o.isMesh) return;
    meshes++;
    if (o.material && o.material.map) {
      ids.add(o.material.map.uuid);
      if (/stitches/i.test(o.name)) stitchesWithPaint.push(o.name);
    }
  });
  return {
    meshes,
    distinctTextures: ids.size,
    paintTarget: paintTarget.name,
    stitchesWithPaint: stitchesWithPaint.length,
    isSurfaceTexture: paintTarget.material.map === surface.texture,
  };
});
record('hoodie: paint target is the hoodie body (was "shirt")',
  /hoodie/i.test(hoodie.paintTarget), hoodie.paintTarget);
record('hoodie: ONE paint texture, not 14 (ghosting fix)',
  hoodie.distinctTextures === 1, `distinct=${hoodie.distinctTextures} of ${hoodie.meshes} meshes`);
record('hoodie: stitch meshes carry no paint map (outline fix)',
  hoodie.stitchesWithPaint === 0, `stitches with paint=${hoodie.stitchesWithPaint}`);
record('hoodie: body uses the shared surface texture', hoodie.isSurfaceTexture);

// ---- 6. paint on the hoodie ----
await page.click('.mode-btn[data-mode="paint"]');
await drag(600, 400, 780, 440);
await page.waitForTimeout(600);
const hoodieOps = await page.evaluate(() => surface.ops.length);
record('hoodie: painting works', hoodieOps > 0, `ops=${hoodieOps}`);
await page.screenshot({ path: path.join(OUT, '03-hoodie-paint.png') });

// ---- 7. per-garment designs persist ----
await page.click('#garmentRow .chip[data-garment="tee"]');
await page.waitForFunction(() => typeof paintTarget !== 'undefined' && paintTarget && !/hoodie/i.test(paintTarget.name),
  null, { timeout: 120000 });
const teeOpsAfter = await page.evaluate(() => surface.ops.length);
record('tee design survived the round trip', teeOpsAfter >= 2, `ops=${teeOpsAfter}`);

// ---- 8. SVG export ----
const svg = await page.evaluate(() => VectorExport.buildSVG({
  garment: Studio.state.garment,
  spec: GARMENTS[Studio.state.garment],
  ops: surface.ops,
  assets: Studio.state.assets,
  baseColor: Studio.state.baseColor,
  res: PAINT_RES,
  geometry: paintTarget.geometry,
}));
fs.writeFileSync(path.join(OUT, 'production.svg'), svg);

const parsed = await page.evaluate(s => {
  const doc = new DOMParser().parseFromString(s, 'image/svg+xml');
  const err = doc.querySelector('parsererror');
  return {
    ok: !err,
    error: err ? err.textContent.slice(0, 200) : null,
    width: doc.documentElement.getAttribute('width'),
    texts: doc.querySelectorAll('text').length,
    paths: doc.querySelectorAll('#artwork path').length,
    panelSource: (/"panelSource":"([^"]+)"/.exec(s) || [])[1],
    panelCount: (/"panelCount":(\d+)/.exec(s) || [])[1],
  };
}, svg);

record('SVG parses', parsed.ok, parsed.error || '');
record('SVG is in millimetres', /mm$/.test(parsed.width || ''), `width=${parsed.width}`);
record('SVG contains real <text> (vector, not a picture)', parsed.texts >= 1, `count=${parsed.texts}`);
record('SVG contains stroke <path>', parsed.paths >= 1, `count=${parsed.paths}`);
console.log(`      panel source: ${parsed.panelSource}, panels: ${parsed.panelCount}, bytes: ${svg.length}`);

// ---- 9. non-blank cart thumbnail (preserveDrawingBuffer bug) ----
const thumb = await page.evaluate(() => {
  renderer.render(scene, camera);
  const url = renderer.domElement.toDataURL('image/jpeg', 0.72);
  return { len: url.length, head: url.slice(0, 30) };
});
record('cart thumbnail is non-blank', thumb.len > 5000, `bytes=${thumb.len}`);

// ---- 10. console clean ----
record('no uncaught console errors', consoleErrors.length === 0,
  consoleErrors.slice(0, 5).join(' | '));

await page.screenshot({ path: path.join(OUT, '04-final.png') });
await browser.close();

const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
console.log(`artifacts in ${OUT}`);
process.exit(failed.length ? 1 : 0);
