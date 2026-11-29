/**
 * A whole session the way a person has it, on any STL: open the file, clear the
 * selection, paint edges with the brush (drag along a polyline), rub one out again
 * (right-click), change the width and segments, flip between Original and Bevel,
 * export with Ctrl+S, and check what was written. Prints each step's readout and
 * saves a screenshot after each.
 *
 *   node tools/e2e-flow.mjs '{"stl":"/abs/part.stl","dir":"/abs/out","strokes":[[[118,382],[498,628]]],"width":0.8}'
 *
 * Spec: stl, dir (screenshots and the download go here), strokes ([[x,y],...] each,
 * in window pixels, a drag along them), select (['outside', 'inside']: the All outside / All
 * inside buttons, pressed after Clear), erase ([x,y] to right-click), width, segments,
 * url (default http://localhost:4173/). Needs `npm run build` and `npm run preview -- --port 4173`.
 */
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { chromePath } from './browser.mjs';

const spec = JSON.parse(process.argv[2]);
mkdirSync(spec.dir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--hide-scrollbars', '--no-first-run'],
});
const log = [];
const errors = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', (error) => errors.push(error.message));
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: spec.dir });

  await page.goto(spec.url ?? 'http://localhost:4173/', { waitUntil: 'networkidle0' });
  await page.waitForSelector('.vp-card', { timeout: 30000 });
  const bytes = readFileSync(spec.stl).toString('base64');
  await page.evaluate(
    async (b64, name) => {
      const raw = atob(b64);
      const buffer = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) buffer[i] = raw.charCodeAt(i);
      const data = new DataTransfer();
      data.items.add(new File([buffer], name, { type: 'model/stl' }));
      const target = document.querySelector('.vp');
      target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: data }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
    },
    bytes,
    spec.stl.split('/').pop(),
  );
  await page.waitForSelector('.inspector', { timeout: 60000 });
  await sleep(600);

  const settle = async () => {
    let calm = 0;
    for (let i = 0; i < 600 && calm < 4; i++) {
      await sleep(150);
      const busy = await page.evaluate(() => !!document.querySelector('.busy') || !!document.querySelector('.stats.is-stale'));
      calm = busy ? 0 : calm + 1;
    }
  };
  const read = (step) =>
    page.evaluate(
      (label) => ({
        step: label,
        edges: document.querySelector('.edge-count')?.textContent?.trim(),
        status: document.querySelector('.mesh-status')?.textContent?.trim(),
        stats: document.querySelector('.stats')?.textContent?.trim(),
        notes: [...new Set([...document.querySelectorAll('.notes li')].map((n) => n.textContent.trim()))],
        exportNote: document.querySelector('.inspector-note')?.textContent?.trim(),
      }),
      step,
    );
  const snap = async (step) => {
    await settle();
    await page.mouse.move(1400, 880);
    await sleep(200);
    await page.screenshot({ path: join(spec.dir, `${step}.png`) });
    log.push(await read(step));
  };

  await snap('1-opened');
  await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Clear')?.click());
  await snap('2-cleared');

  let n = 3;
  for (const kind of spec.select ?? []) {
    await page.evaluate((text) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)?.click(), kind === 'inside' ? 'All inside' : 'All outside');
    await snap(`${n++}-selected-${kind}`);
  }
  for (const stroke of spec.strokes ?? []) {
    await page.mouse.move(stroke[0][0], stroke[0][1]);
    await page.mouse.down();
    for (const [x, y] of stroke.slice(1)) await page.mouse.move(x, y, { steps: 12 });
    await page.mouse.up();
    await snap(`${n++}-painted`);
  }
  if (spec.erase) {
    await page.mouse.click(spec.erase[0], spec.erase[1], { button: 'right' });
    await snap(`${n++}-erased`);
  }
  if (spec.width !== undefined) {
    const input = await page.$('input[aria-label^="Width"]');
    await input.click({ clickCount: 3 });
    await page.keyboard.type(String(spec.width));
    await page.keyboard.press('Enter');
    await snap(`${n++}-width`);
  }
  if (spec.segments !== undefined) {
    await page.evaluate((k) => {
      const group = document.querySelector('[role="group"][aria-label="Segments"]');
      [...group.querySelectorAll('button')].find((b) => b.textContent.trim() === String(k))?.click();
    }, spec.segments);
    await snap(`${n++}-segments`);
  }
  await page.keyboard.press('c');
  await snap(`${n++}-original`);
  await page.keyboard.press('c');
  await snap(`${n++}-bevel`);

  await page.keyboard.down('Control');
  await page.keyboard.press('s');
  await page.keyboard.up('Control');
  await sleep(3000);
  await settle();
  const written = readdirSync(spec.dir).filter((f) => f.endsWith('.stl'));
  log.push({
    step: 'exported',
    files: written.map((f) => ({ file: f, bytes: statSync(join(spec.dir, f)).size })),
    toast: await page.evaluate(() => [...document.querySelectorAll('[role="status"], .notice, .toast')].map((e) => e.textContent.trim()).filter(Boolean)),
  });
  console.log(JSON.stringify({ log, errors }, null, 2));
} finally {
  await browser.close();
}
