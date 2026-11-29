/**
 * Headless render of one or more STL files with three.js (no Blender needed): a close
 * look at a mesh, side by side with another, from any angle, creased-shaded with the
 * triangle edges drawn over it. For visual QA of a bevel; the app itself is the check
 * that what a person sees matches (tools/e2e-survey.mjs).
 *
 *   node tools/render-stl.mjs '{"out":"a.png","stls":["src.stl","out.stl"],"view":{"az":35,"el":28}}'
 *
 * Spec:
 *   stls    [path | { path, color, dx }]  placed left to right with a gap, or `dx` apart
 *   out     PNG path
 *   view    { az, el }  degrees around the part (Z up); { target:[x,y,z], dist } to look
 *           at a point from a distance (mm), otherwise the part is framed
 *   wire    true to draw triangle edges (default true)
 *   crease  smoothing angle in degrees (default 30, the app's), 0 for flat
 *   size    [w, h] of the image (default 1200 x 800 per part, 1 part)
 *   ortho   true for an orthographic camera
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { chromePath } from './browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = process.argv[2];
if (!arg) {
  console.error('usage: node tools/render-stl.mjs <json | file.json>');
  process.exit(1);
}
const spec = JSON.parse(arg.trim().startsWith('{') ? arg : readFileSync(arg, 'utf8'));
const stls = (spec.stls ?? []).map((s) => (typeof s === 'string' ? { path: s } : s));
const [width, height] = spec.size ?? [1200, 800];

const PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#15181f">
<script type="importmap">{"imports":{"three":"/three/build/three.module.js"}}</script>
<script type="module">
import * as THREE from 'three';
import { STLLoader } from '/three/examples/jsm/loaders/STLLoader.js';
import { toCreasedNormals } from '/three/examples/jsm/utils/BufferGeometryUtils.js';
const spec = await (await fetch('/spec.json')).json();
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setSize(spec.width, spec.height);
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15181f);
scene.add(new THREE.HemisphereLight(0xffffff, 0x303844, 1.5));
const key = new THREE.DirectionalLight(0xffffff, 2.4); key.position.set(-60, -80, 120); scene.add(key);
const fill = new THREE.DirectionalLight(0x9fb4ff, 0.8); fill.position.set(90, 40, 20); scene.add(fill);
const loader = new STLLoader();
const box = new THREE.Box3();
const colors = [0xb9c0c8, 0xc9b8ee, 0xb6e3c2];
let cursor = 0;
for (let i = 0; i < spec.stls.length; i++) {
  const s = spec.stls[i];
  let g = loader.parse(await (await fetch('/file/' + i)).arrayBuffer());
  g.deleteAttribute('normal');
  g = g.index ? g : g;
  const smooth = spec.crease > 0 ? toCreasedNormals(g, spec.crease * Math.PI / 180) : (g.computeVertexNormals(), g);
  smooth.computeBoundingBox();
  const bb = smooth.boundingBox;
  const dx = s.dx !== undefined ? s.dx : (i === 0 ? 0 : cursor + (bb.max.x - bb.min.x) * 0.15 - bb.min.x);
  const mesh = new THREE.Mesh(smooth, new THREE.MeshStandardMaterial({ color: s.color ?? colors[i % 3], roughness: 0.55, metalness: 0.05, flatShading: spec.crease === 0, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 }));
  mesh.position.x = dx;
  scene.add(mesh);
  if (spec.wire) {
    const wf = new THREE.LineSegments(new THREE.WireframeGeometry(smooth), new THREE.LineBasicMaterial({ color: 0x0b0e14, transparent: true, opacity: 0.55 }));
    wf.position.x = dx;
    scene.add(wf);
  }
  box.expandByObject(mesh);
  cursor = box.max.x;
}
const center = box.getCenter(new THREE.Vector3());
const size = box.getSize(new THREE.Vector3());
const view = spec.view ?? {};
const target = view.target ? new THREE.Vector3(...view.target) : center;
const radius = Math.max(size.x, size.y, size.z) * 0.5;
const aspect = spec.width / spec.height;
const fov = 35;
const camera = spec.ortho ? new THREE.OrthographicCamera(-1, 1, 1, -1, -1e5, 1e5) : new THREE.PerspectiveCamera(fov, aspect, 0.01, 1e6);
camera.up.set(0, 0, 1);
const az = (view.az ?? 35) * Math.PI / 180, el = (view.el ?? 28) * Math.PI / 180;
const fitDist = Math.max(size.y, size.z, size.x / aspect) * 0.9 / Math.tan(fov * Math.PI / 360) * 0.75 + radius;
const dist = view.dist ?? fitDist;
camera.position.set(target.x + dist * Math.cos(el) * Math.sin(az) , target.y - dist * Math.cos(el) * Math.cos(az), target.z + dist * Math.sin(el));
camera.lookAt(target);
if (spec.ortho) { const h = (view.dist ?? radius * 2.2) * 0.5; camera.left = -h * aspect; camera.right = h * aspect; camera.top = h; camera.bottom = -h; camera.updateProjectionMatrix(); }
renderer.render(scene, camera);
window.__done = true;
</script>`;

const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (url === '/') {
    res.setHeader('content-type', 'text/html');
    res.end(PAGE);
  } else if (url === '/spec.json') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ stls, width, height, crease: spec.crease ?? 30, wire: spec.wire ?? true, view: spec.view, ortho: spec.ortho }));
  } else if (url.startsWith('/file/')) {
    res.end(readFileSync(stls[Number(url.slice(6))].path));
  } else if (url.startsWith('/three/')) {
    const file = join(root, 'node_modules/three', url.slice(7));
    if (!existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream');
    res.end(readFileSync(file));
  } else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const port = server.address().port;

const browser = await puppeteer.launch({
  executablePath: chromePath(),
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--hide-scrollbars', '--no-first-run'],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width, height });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction('window.__done === true', { timeout: 60000 }).catch(() => {});
  await page.screenshot({ path: spec.out });
  console.log('saved', spec.out, errors.length ? JSON.stringify(errors) : '');
} finally {
  await browser.close();
  server.close();
}
