/**
 * Robustness stress test: random selections, widths, segment counts and
 * profiles on a set of procedural shapes and the reference hook, each result
 * checked for watertightness, crossing triangles, inverted faces and volume
 * gain. Shapes cover what the kernel meets in practice: boxes, thin plates,
 * faceted cylinders and cones, prisms with reflex corners (L, T, U), slots,
 * steps, chamfers, grooves cut through a block (square and at 20° / 45°), polyhedra (tetra, octa, icosa), pyramids and a sharp spike,
 * faceted sphere and torus, and a gear-like ring.
 *
 *   npm run stress                                  every shape, 20 seeds each
 *   MODELS=cyl48,spike SEEDS=60 npm run stress      a subset, more cases
 *   SET=extra|all                                   the second shape set (tools/shapes-extra.ts: twisted extrusions,
 *                                                   polyhedra, mechanical parts, contacts) alone, or with the first
 *   CLAMP=on|off|mix                                Auto-limit (default mix, 75 % on)
 *   FIXSEG=4 FIXPROF=0.5                            pin segments / profile
 *   WIDTHS=1.2,2,3                                  widths to draw from, as multiples of each shape's scale
 *   NARROWING=on                                    keep the kernel's narrower-width fallback (off by
 *                                                   default: the harness measures the kernel itself)
 *   KINDS=mixed,sharp                               restrict the selection kinds (convex, sharp,
 *                                                   subset, single, path, mixed = outside and inside edges)
 *   VERBOSE=1                                       print every failing case
 *   OUT=renders/stress-failures.json                where failing cases go
 *
 * A failing case is printed with everything needed to reproduce it (model,
 * edge ids, width, segments, profile, Auto-limit). Exits non-zero when more
 * than MAX_FAIL_PERCENT (default 100, i.e. never) of the runs fail, so it can
 * gate a release once the rate is low enough.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'manifold-3d';
import { parseStl } from '../src/engine/io/stl';
import { analyzeParsedStl } from '../src/engine/analyze';
import { initKernel, bevelMesh, meshToStl } from '../src/engine/bevel/kernel';
import { countInsideFacing } from '../src/engine/bevel/insideFacing';
import { DEFAULT_BEVEL, EDGE_CONCAVE, EDGE_CONVEX, type MeshData } from '../src/engine/types';
import { extraShapes } from './shapes-extra';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- shapes -----------------------------------------------------------------

// The shapes are built with this script's own manifold-3d instance and handed
// to the kernel as plain arrays, like an imported STL.
const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;
type V3 = [number, number, number];
type V2 = [number, number];

function toMesh(m: { getMesh(): { numProp: number; vertProperties: Float32Array; triVerts: Uint32Array; delete?: () => void } }): MeshData {
  const out = m.getMesh();
  const n = out.vertProperties.length / out.numProp;
  const positions = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
  const indices = new Uint32Array(out.triVerts);
  out.delete?.();
  return { positions, indices };
}

const prism = (profile: V2[], h: number) => Manifold.extrude([profile], h);
const cube = (x: number, y: number, z: number) => Manifold.cube([x, y, z], false);
const hull = (points: V3[]) => Manifold.hull(points);
const ngon = (n: number, r: number): V2[] =>
  Array.from({ length: n }, (_, i) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n)]);
const star = (points: number, ro: number, ri: number): V2[] =>
  Array.from({ length: points * 2 }, (_, i) => {
    const r = i % 2 === 0 ? ro : ri;
    const a = (Math.PI * i) / points;
    return [r * Math.cos(a), r * Math.sin(a)];
  });

interface Shape {
  name: string;
  /** typical feature size (mm); widths are chosen as fractions of it */
  scale: number;
  build: () => ReturnType<typeof cube>;
}

const t = (1 + Math.sqrt(5)) / 2;
const SHAPES: Shape[] = [
  { name: 'cube20', scale: 20, build: () => cube(20, 20, 20) },
  { name: 'cube-rot', scale: 20, build: () => cube(20, 20, 20).rotate([17, 29, 41]) },
  { name: 'slab', scale: 3, build: () => cube(40, 12, 3) },
  { name: 'thin-plate', scale: 1, build: () => cube(30, 20, 1) },
  { name: 'bar', scale: 4, build: () => cube(60, 4, 4) },
  { name: 'cyl16', scale: 10, build: () => Manifold.cylinder(20, 10, 10, 16) },
  { name: 'cyl48', scale: 10, build: () => Manifold.cylinder(20, 10, 10, 48) },
  { name: 'cone24', scale: 8, build: () => Manifold.cylinder(24, 10, 0.0001, 24) },
  { name: 'frustum', scale: 6, build: () => Manifold.cylinder(14, 12, 5, 12) },
  { name: 'hex-prism', scale: 8, build: () => prism(ngon(6, 10), 16) },
  { name: 'tri-prism', scale: 8, build: () => prism(ngon(3, 12), 16) },
  { name: 'star5', scale: 6, build: () => prism(star(5, 14, 6), 8) },
  { name: 'wedge30', scale: 6, build: () => prism([[0, 0], [30, 0], [30, 30 * Math.tan(Math.PI / 6)]], 12) },
  { name: 'wedge60', scale: 6, build: () => prism([[0, 0], [20, 0], [20, 20 * Math.tan(Math.PI / 3)]], 12) },
  { name: 'l-prism', scale: 5, build: () => prism([[0, 0], [30, 0], [30, 8], [8, 8], [8, 30], [0, 30]], 10) },
  { name: 't-prism', scale: 5, build: () => prism([[0, 0], [30, 0], [30, 8], [19, 8], [19, 30], [11, 30], [11, 8], [0, 8]], 10) },
  { name: 'u-channel', scale: 3, build: () => prism([[0, 0], [30, 0], [30, 20], [27, 20], [27, 3], [3, 3], [3, 20], [0, 20]], 25) },
  { name: 'notched', scale: 8, build: () => cube(20, 20, 20).subtract(cube(10, 10, 10).translate([10, 10, 10])) },
  { name: 'holed', scale: 6, build: () => cube(30, 30, 10).subtract(Manifold.cylinder(14, 6, 6, 24).translate([15, 15, -2])) },
  { name: 'slotted', scale: 3, build: () => cube(40, 20, 10).subtract(cube(24, 4, 12).translate([8, 8, -1])) },
  { name: 'stepped', scale: 5, build: () => cube(30, 30, 6).add(cube(18, 18, 6).translate([6, 6, 6])).add(cube(8, 8, 6).translate([11, 11, 12])) },
  { name: 'tetra', scale: 10, build: () => hull([[0, 0, 0], [20, 0, 0], [10, 17.3, 0], [10, 5.8, 16.3]]) },
  { name: 'octa', scale: 10, build: () => hull([[12, 0, 0], [-12, 0, 0], [0, 12, 0], [0, -12, 0], [0, 0, 12], [0, 0, -12]]) },
  {
    name: 'icosa',
    scale: 8,
    build: () => {
      const pts: V3[] = [];
      for (const a of [-1, 1]) for (const b of [-t, t]) pts.push([0, a * 8, b * 8], [a * 8, b * 8, 0], [b * 8, 0, a * 8]);
      return hull(pts);
    },
  },
  { name: 'pyramid4', scale: 8, build: () => hull([[0, 0, 0], [24, 0, 0], [24, 24, 0], [0, 24, 0], [12, 12, 18]]) },
  { name: 'pyramid5', scale: 8, build: () => hull([...ngon(5, 12).map((p) => [p[0], p[1], 0] as V3), [0, 0, 22]]) },
  { name: 'spike', scale: 5, build: () => hull([...ngon(4, 8).map((p) => [p[0], p[1], 0] as V3), [0, 0, 40]]) },
  { name: 'truncated', scale: 6, build: () => hull([[0, 0, 0], [30, 0, 0], [30, 30, 0], [0, 30, 0], [8, 8, 14], [22, 8, 14], [22, 22, 14], [8, 22, 14]]) },
  { name: 'torus16', scale: 3, build: () => Manifold.revolve([ngon(8, 3).map(([x, y]) => [x + 10, y])], 16) },
  { name: 'sphere12', scale: 10, build: () => Manifold.sphere(10, 12) },
  { name: 'bracket', scale: 3, build: () => prism([[0, 0], [40, 0], [40, 4], [4, 4], [4, 30], [0, 30]], 20).subtract(Manifold.cylinder(30, 3, 3, 20).rotate([0, 90, 0]).translate([-5, 10, 14])) },
  { name: 'chamfered', scale: 8, build: () => cube(24, 24, 12).subtract(cube(40, 10, 10).rotate([0, 0, 45]).translate([12, -2, 8])) },
  { name: 'groove0', scale: 8, build: () => cube(24, 24, 12).subtract(cube(10, 40, 10).translate([7, -2, 8])) },
  { name: 'groove20', scale: 8, build: () => cube(24, 24, 12).subtract(cube(10, 40, 10).rotate([0, 0, 20]).translate([10, -4, 8])) },
  { name: 'groove45', scale: 8, build: () => cube(24, 24, 12).subtract(cube(10, 40, 10).rotate([0, 0, 45]).translate([14, -2, 8])) },
  { name: 'step-corner', scale: 8, build: () => cube(24, 24, 12).subtract(cube(12, 12, 6).translate([12, 12, 6])) },
  { name: 'twist-box', scale: 8, build: () => cube(20, 12, 10).rotate([0, 0, 33]).add(cube(12, 20, 8).rotate([0, 0, -20]).translate([4, -2, 2])) },
  { name: 'ring-gear', scale: 3, build: () => prism(star(12, 14, 11), 6).subtract(Manifold.cylinder(8, 6, 6, 24).translate([0, 0, -1])) },
];

const SET = process.env.SET ?? 'base';
if (SET !== 'base') {
  if (SET === 'extra') SHAPES.length = 0;
  SHAPES.push(...extraShapes(wasm).map((x) => ({ name: x.name, scale: x.scale, build: x.build })));
}

type Analyzed = ReturnType<typeof analyzeParsedStl>;

function analyze(mesh: MeshData, name: string): Analyzed {
  return analyzeParsedStl(parseStl(meshToStl(mesh), 1e-4), name);
}

function loadHook(): Analyzed {
  const file = readFileSync(resolve(root, 'public/fixtures/hook-base.stl'));
  const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
  return analyzeParsedStl(parseStl(buffer, 1e-4), 'hook-base.stl');
}

// --- cases --------------------------------------------------------------------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)];

interface Case {
  model: string;
  ids: number[];
  kind: string;
  width: number;
  segments: number;
  profile: number;
  clamp: boolean;
}

/** One of: all outside edges, all sharp edges, a random subset, one edge, a connected path. */
function selection(a: Analyzed, r: () => number): { kind: string; ids: number[] } {
  const e = a.edges;
  const convex: number[] = [];
  const sharp: number[] = [];
  for (let i = 0; i < e.count; i++) {
    if (e.dihedral[i] < 20) continue;
    if (e.flags[i] & EDGE_CONVEX) {
      convex.push(i);
      sharp.push(i);
    } else if (e.flags[i] & EDGE_CONCAVE) sharp.push(i);
  }
  const kind = pick(r, process.env.KINDS?.split(',') ?? ['convex', 'convex', 'sharp', 'subset', 'subset', 'single', 'path']);
  if (kind === 'convex') return { kind, ids: convex };
  if (kind === 'mixed') {
    // outside and inside edges together, at a random density: the corners where
    // both kinds meet are the hardest ones
    const inside = sharp.filter((i) => e.flags[i] & EDGE_CONCAVE);
    const p = 0.3 + 0.6 * r();
    const ids = sharp.filter(() => r() < p);
    if (inside.length > 0 && convex.length > 0) {
      if (!ids.some((i) => e.flags[i] & EDGE_CONCAVE)) ids.push(pick(r, inside));
      if (!ids.some((i) => e.flags[i] & EDGE_CONVEX)) ids.push(pick(r, convex));
    }
    return { kind: `mixed${p.toFixed(2)}`, ids: ids.length ? ids : sharp.slice(0, 1) };
  }
  if (kind === 'sharp') return { kind, ids: sharp };
  if (kind === 'single') return { kind, ids: sharp.length ? [pick(r, sharp)] : [] };
  if (kind === 'subset') {
    const p = 0.15 + 0.7 * r();
    const ids = sharp.filter(() => r() < p);
    return { kind: `subset${p.toFixed(2)}`, ids: ids.length ? ids : sharp.slice(0, 1) };
  }
  const byVertex = new Map<number, number[]>();
  for (const id of sharp) for (const v of [e.v[id * 2], e.v[id * 2 + 1]]) (byVertex.get(v) ?? byVertex.set(v, []).get(v)!).push(id);
  const start = pick(r, sharp);
  const ids = [start];
  let v = e.v[start * 2 + 1];
  const length = 2 + Math.floor(r() * 12);
  for (let k = 0; k < length; k++) {
    const next = (byVertex.get(v) ?? []).filter((x) => !ids.includes(x));
    if (next.length === 0) break;
    const n = pick(r, next);
    ids.push(n);
    v = e.v[n * 2] === v ? e.v[n * 2 + 1] : e.v[n * 2];
  }
  return { kind: 'path', ids };
}

// --- checks -------------------------------------------------------------------

let mitredMixed = 0;
let rolled = 0;

function runCase(a: Analyzed, c: Case): string[] {
  const reasons: string[] = [];
  let r;
  try {
    r = bevelMesh(a.mesh, Uint32Array.from(c.ids), {
      ...DEFAULT_BEVEL,
      width: c.width,
      segments: c.segments,
      profile: c.profile,
      clampOverlap: c.clamp,
    }, undefined, { narrowing: process.env.NARROWING === 'on' });
  } catch (error) {
    return [`EXCEPTION:${(error as Error).message.slice(0, 60)}`];
  }
  if (r.warnings.some((w) => w.code === 'bevel.mixedCorner')) mitredMixed++;
  if ((r as { rimArcs?: number }).rimArcs) rolled++;
  if (!r.manifold) reasons.push('notWatertight');
  if (r.status !== 'NoError') reasons.push(`status:${r.status}`);
  if ((r.selfIntersections ?? 0) > 0) reasons.push('SI');
  for (const w of r.warnings) {
    if (w.severity === 'error' && w.code !== 'bevel.selfIntersection' && w.code !== 'bevel.nonManifold') reasons.push(w.code);
  }
  const outsideOnly = c.ids.every((id) => a.edges.flags[id] & EDGE_CONVEX);
  if (outsideOnly && r.volumeAfter > r.volumeBefore * (1 + 1e-6) + 1e-6) reasons.push('volumeGain');
  // A bevel only removes material, an inside fillet only fills a concave corner:
  // nothing of the result can lie outside the part's bounding box. A fill that
  // ran on past the end of its faces (a wedge hanging over a floor, out of the
  // part's far side) did, by half a millimetre.
  {
    const src = a.mesh.positions;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < src.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], src[i + k]); hi[k] = Math.max(hi[k], src[i + k]); }
    const out = r.mesh.positions;
    for (let i = 0; i < out.length; i += 3) {
      if ([0, 1, 2].some((k) => out[i + k] < lo[k] - 1e-3 || out[i + k] > hi[k] + 1e-3)) { reasons.push('poke'); break; }
    }
  }
  if (reasons.length === 0) {
    const inverted = countInsideFacing(r.mesh);
    if (inverted > 0) reasons.push(`inverted:${inverted}`);
  }
  return reasons;
}

// --- main ---------------------------------------------------------------------

await initKernel();
const only = process.env.MODELS?.split(',');
const seeds = Number(process.env.SEEDS ?? 20);
const seed0 = Number(process.env.SEED0 ?? 1);
const clampMode = process.env.CLAMP ?? 'mix';
const list: { name: string; scale: number; a: Analyzed }[] = [];
if (SET !== 'extra' && (!only || only.includes('hook'))) list.push({ name: 'hook', scale: 3, a: loadHook() });
for (const s of SHAPES) if (!only || only.includes(s.name)) list.push({ name: s.name, scale: s.scale, a: analyze(toMesh(s.build()), s.name) });

const failures: Case[] = [];
const byReason = new Map<string, number>();
let total = 0;
for (const { name, scale, a } of list) {
  let runs = 0;
  let bad = 0;
  for (let s = 0; s < seeds; s++) {
    const r = rng(seed0 * 1000 + s * 7919 + name.length);
    const sel = selection(a, r);
    if (sel.ids.length === 0) continue;
    const c: Case = {
      model: name,
      ids: sel.ids,
      kind: sel.kind,
      width: +(pick(r, process.env.WIDTHS?.split(',').map(Number) ?? [0.04, 0.1, 0.2, 0.35, 0.5, 0.8, 1.2, 2]) * scale).toFixed(3),
      segments: process.env.FIXSEG ? Number(process.env.FIXSEG) : pick(r, [1, 2, 3, 4, 4, 6, 8, 12]),
      profile: process.env.FIXPROF ? Number(process.env.FIXPROF) : pick(r, [0, 0.25, 0.5, 0.5, 0.75, 1]),
      clamp: clampMode === 'on' ? true : clampMode === 'off' ? false : r() < 0.75,
    };
    runs++;
    total++;
    const reasons = runCase(a, c);
    if (reasons.length === 0) continue;
    bad++;
    failures.push(c);
    for (const x of reasons) byReason.set(x.split(':')[0], (byReason.get(x.split(':')[0]) ?? 0) + 1);
    if (process.env.VERBOSE) {
      console.log(`FAIL ${name} ${sel.kind} n=${c.ids.length} w=${c.width} seg=${c.segments} prof=${c.profile} clamp=${c.clamp}: ${reasons.join(',')}`);
    }
  }
  console.log(`${name.padEnd(12)} ${String(runs).padStart(3)} runs  ${String(bad).padStart(3)} failing`);
}
const percent = total ? (100 * failures.length) / total : 0;
console.log(`${rolled} of ${total} runs round a fillet's arc on a slanted face with a rolling ball`);
console.log(`${mitredMixed} of ${total} runs still mitre at least one corner where inside and outside bevels meet`);
console.log(
  `TOTAL ${total} runs, ${failures.length} failing (${percent.toFixed(1)} %)${[...byReason].map(([k, v]) => `  ${k}×${v}`).join('')}`,
);
const out = resolve(root, process.env.OUT ?? 'renders/stress-failures.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(failures));
if (failures.length) console.log(`failing cases written to ${out}`);
process.exit(percent > Number(process.env.MAX_FAIL_PERCENT ?? 100) ? 1 : 0);
