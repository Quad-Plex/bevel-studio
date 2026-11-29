/**
 * Drives the app the way a person does, on any STL, and takes screenshots:
 * drop the file, press "All outside" / "All inside", type a width, pick segments,
 * wait for the preview, zoom in with the wheel, compare with the original.
 * Prints what the inspector says (checks, notes, triangle count, volume change).
 *
 *   node tools/e2e-survey.mjs '{"stl":"/abs/part.stl","out":"/abs/shot.png","select":["outside"],"width":0.5}'
 *   node tools/e2e-survey.mjs spec.json
 *
 * Spec fields (all optional but `stl`):
 *   select      ["outside", "inside"]  buttons to press (default: outside)
 *   width, segments, profile, autolimit   typed into the inspector
 *   wireframe   true to press W
 *   original    true to press C (shows the unbevelled model)
 *   shots       [{ out, zoom: [{ x, y, dy }], orbit: [[dx, dy]], fit: true, clip: {x,y,width,height}, original, wireframe }]
 *               one screenshot each; `zoom` wheels at (x, y), `orbit` drags with the orbit tool
 *   url         app address (default http://localhost:4173/)
 *   size        [width, height] of the window (default 1440 x 900)
 *
 * Needs `npm run build` and `npm run preview -- --port 4173`.
 */
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { chromePath } from './browser.mjs';

const arg = process.argv[2];
if (!arg) {
  console.error('usage: node tools/e2e-survey.mjs <json | file.json>');
  process.exit(1);
}
const spec = JSON.parse(arg.trim().startsWith('{') ? arg : readFileSync(arg, 'utf8'));
const [width, height] = spec.size ?? [1440, 900];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--hide-scrollbars', '--no-first-run'],
});

const errors = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: spec.scale ?? 1 });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });

  await page.goto(spec.url ?? 'http://localhost:4173/', { waitUntil: 'networkidle0' });
  await page.waitForSelector('.vp-card', { timeout: 30000 });

  const bytes = readFileSync(spec.stl).toString('base64');
  const name = spec.stl.split('/').pop();
  await page.evaluate(
    async (b64, fileName) => {
      const raw = atob(b64);
      const buffer = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) buffer[i] = raw.charCodeAt(i);
      const file = new File([buffer], fileName, { type: 'model/stl' });
      const data = new DataTransfer();
      data.items.add(file);
      const target = document.querySelector('.vp');
      target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, dataTransfer: data }));
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data }));
    },
    bytes,
    name,
  );
  await page.waitForSelector('.inspector', { timeout: 60000 });
  await sleep(500);

  const clickText = async (text) => {
    const ok = await page.evaluate((t) => {
      const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t && !b.disabled);
      if (!button) return false;
      button.click();
      return true;
    }, text);
    if (!ok) errors.push(`no enabled button "${text}"`);
    return ok;
  };
  const typeInto = async (label, value) => {
    const input = await page.$(`input[aria-label^="${label}"]`);
    if (!input) {
      errors.push(`no field ${label}`);
      return;
    }
    await input.click({ clickCount: 3 });
    await page.keyboard.type(String(value));
    await page.keyboard.press('Enter');
  };
  const settle = async () => {
    // The preview is done when the spinner is gone and stays gone.
    let calm = 0;
    for (let i = 0; i < 600 && calm < 4; i++) {
      await sleep(150);
      const busy = await page.evaluate(() => !!document.querySelector('.busy') || !!document.querySelector('.stats.is-stale'));
      calm = busy ? 0 : calm + 1;
    }
  };

  if (spec.width !== undefined) await typeInto('Width', spec.width);
  if (spec.profile !== undefined) await typeInto('Profile', spec.profile);
  if (spec.segments !== undefined) await page.evaluate((n) => {
    const group = document.querySelector('[role="group"][aria-label="Segments"]');
    [...group.querySelectorAll('button')].find((b) => b.textContent.trim() === String(n))?.click();
  }, spec.segments);
  if (spec.autolimit === false) {
    await page.evaluate(() => {
      const sw = document.querySelector('button[role="switch"]');
      if (sw?.getAttribute('aria-checked') === 'true') sw.click();
    });
  }
  for (const kind of spec.select ?? ['outside']) await clickText(kind === 'inside' ? 'All inside' : 'All outside');
  await sleep(300);
  await settle();
  if (spec.wireframe) {
    await page.keyboard.press('w');
    await sleep(200);
  }

  const readInspector = () =>
    page.evaluate(() => {
      const text = (sel) => document.querySelector(sel)?.textContent?.trim() ?? null;
      document.querySelectorAll('details.notes-more').forEach((d) => (d.open = true));
      return {
        model: text('.model-text'),
        edges: text('.edge-count'),
        status: text('.mesh-status'),
        notes: [...new Set([...document.querySelectorAll('.notes li')].map((n) => n.textContent.trim()))],
        stats: text('.stats'),
        exportNote: text('.inspector-note'),
        exportDisabled: [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Export STL'))?.disabled,
      };
    });

  const info = await readInspector();
  console.log(JSON.stringify({ stl: name, ...info }, null, 2));

  const shots = spec.shots ?? (spec.out ? [{ out: spec.out }] : []);
  let toggledOriginal = false;
  for (const shot of shots) {
    if (shot.fit !== false) {
      await page.mouse.move(width * 0.35, height * 0.5);
      await page.keyboard.press('f');
      await sleep(250);
    }
    const wantOriginal = !!(shot.original ?? spec.original);
    if (wantOriginal !== toggledOriginal) {
      await page.keyboard.press('c');
      toggledOriginal = wantOriginal;
      await sleep(250);
    }
    for (const step of shot.orbit ?? []) {
      await page.keyboard.press('r');
      await page.mouse.move(width * 0.35, height * 0.5);
      await page.mouse.down();
      await page.mouse.move(width * 0.35 + step[0], height * 0.5 + step[1], { steps: 12 });
      await page.mouse.up();
      await page.keyboard.press('s');
      await sleep(200);
    }
    for (const z of shot.zoom ?? []) {
      await page.mouse.move(z.x, z.y);
      for (let i = 0; i < (z.times ?? 1); i++) {
        await page.mouse.wheel({ deltaY: z.dy ?? -500 });
        await sleep(120);
      }
      await sleep(250);
    }
    if (shot.pan) {
      await page.mouse.move(shot.pan.from[0], shot.pan.from[1]);
      await page.mouse.down({ button: 'middle' });
      await page.mouse.move(shot.pan.to[0], shot.pan.to[1], { steps: 8 });
      await page.mouse.up({ button: 'middle' });
      await sleep(200);
    }
    // park the pointer away from the part so the brush ring is not in the picture
    await page.mouse.move(width - 40, height - 40);
    await sleep(300);
    await page.screenshot({ path: shot.out, clip: shot.clip });
    console.log('saved', shot.out);
  }
  if (errors.length) console.log('ERRORS', JSON.stringify(errors));
} finally {
  await browser.close();
}
