/**
 * Hostile-input survey: shapes the stress harness does not cover (fine tessellation,
 * thin walls, knife edges, near-flat creases, tiny steps and bumps, jittered vertices,
 * collinear chains, far-from-origin and tiny parts) and half-broken files (holes,
 * flipped and duplicate triangles, T-junctions, non-manifold fins, overlapping and
 * touching shells, inner voids, unwelded soups). Every case goes through the app's own
 * path (binary STL -> parseStl -> analyzeParsedStl -> bevelMesh) and is scored on
 * more than watertightness:
 *
 *   collateral  furthest a result vertex far from every selected edge lies from the source
 *   missing     furthest a source vertex far from every selected edge lies from the result
 *   stray       result edges that crease sharply nowhere near a source feature
 *   slivers     result triangles thinner than 0.5 µm / degenerate ones
 *   thin        area of result triangles with under a fifth of the width of solid behind them,
 *               beyond what the source had: fins, blades and thorns the cuts left standing, which a
 *               watertight, crossing-free result can carry (a field of pits at 0.8 mm had 143 mm²)
 *   monotone    removed volume must not fall when the width grows
 *
 *   npx tsx tools/hostile.ts                       everything
 *   ONLY=gear,tee npx tsx tools/hostile.ts         a subset (substring match)
 *   WIDTHS=0.5,1,1.5                               widths to try, as multiples of each shape's scale (default 0.1,0.35,0.9)
 *   SET=extra|all                                  the second shape set (tools/shapes-extra.ts) alone, or with the first
 *   WRITE=dir                                      write source and result STLs of every flagged run (WRITE_ALL=1: of every run)
 *   VERBOSE=1                                      print every run, not just the flagged ones
 *   NOSLIVERS=1                                    keep the sliver triangles the cuts leave (the cleanup is the default)
 *   JSON=file                                      machine-readable results
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Module from 'manifold-3d';
import { parseStl } from '../src/engine/io/stl';
import { analyzeMesh, analyzeParsedStl } from '../src/engine/analyze';
import { initKernel, bevelMesh, mergeShells, meshToStl } from '../src/engine/bevel/kernel';
import { countInsideFacing } from '../src/engine/bevel/insideFacing';
import { buildBvh, raycast } from '../src/engine/bevel/bvh';
import { DEFAULT_BEVEL, EDGE_CONCAVE, EDGE_CONVEX, type MeshData } from '../src/engine/types';
import { extraShapes } from './shapes-extra';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const wasm = await Module();
wasm.setup();
const { Manifold } = wasm;
type V3 = [number, number, number];
type V2 = [number, number];
type M = ReturnType<typeof Manifold.cube>;

// --- soup helpers -------------------------------------------------------------------

/** 9 floats per triangle, the way an STL carries them. */
type Soup = Float32Array;

function soupOf(m: M): Soup {
  const out = m.getMesh();
  const stride = out.numProp;
  const tris = out.triVerts.length / 3;
  const s = new Float32Array(tris * 9);
  for (let t = 0; t < tris; t++)
    for (let k = 0; k < 3; k++)
      for (let c = 0; c < 3; c++) s[t * 9 + k * 3 + c] = out.vertProperties[out.triVerts[t * 3 + k] * stride + c];
  (out as { delete?: () => void }).delete?.();
  return s;
}

function concat(...parts: Soup[]): Soup {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const s = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    s.set(p, o);
    o += p.length;
  }
  return s;
}

function dropTriangles(s: Soup, ids: number[]): Soup {
  const drop = new Set(ids);
  const keep: number[] = [];
  for (let t = 0; t < s.length / 9; t++) if (!drop.has(t)) for (let i = 0; i < 9; i++) keep.push(s[t * 9 + i]);
  return Float32Array.from(keep);
}

function flipTriangles(s: Soup, ids: number[]): Soup {
  const out = Float32Array.from(s);
  for (const t of ids)
    for (let c = 0; c < 3; c++) {
      const a = out[t * 9 + 3 + c];
      out[t * 9 + 3 + c] = out[t * 9 + 6 + c];
      out[t * 9 + 6 + c] = a;
    }
  return out;
}

function translateSoup(s: Soup, d: V3): Soup {
  const out = Float32Array.from(s);
  for (let i = 0; i < out.length; i += 3) for (let c = 0; c < 3; c++) out[i + c] += d[c];
  return out;
}

function stlOf(s: Soup): ArrayBuffer {
  const tris = s.length / 9;
  const buf = new ArrayBuffer(84 + tris * 50);
  const dv = new DataView(buf);
  dv.setUint32(80, tris, true);
  let o = 84;
  for (let t = 0; t < tris; t++) {
    o += 12; // normal left zero, like several exporters
    for (let i = 0; i < 9; i++) {
      dv.setFloat32(o, s[t * 9 + i], true);
      o += 4;
    }
    o += 2;
  }
  return buf;
}

function asciiOf(s: Soup, fmt: (x: number, index: number) => string): ArrayBuffer {
  const lines = ['solid test'];
  for (let t = 0; t < s.length / 9; t++) {
    lines.push('  facet normal 0 0 0', '    outer loop');
    for (let k = 0; k < 3; k++) {
      const i = t * 9 + k * 3;
      lines.push(`      vertex ${fmt(s[i], i)} ${fmt(s[i + 1], i + 1)} ${fmt(s[i + 2], i + 2)}`);
    }
    lines.push('    endloop', '  endfacet');
  }
  lines.push('endsolid test');
  return new TextEncoder().encode(lines.join('\r\n')).buffer as ArrayBuffer;
}

// --- rng ------------------------------------------------------------------------------

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// --- shape building -------------------------------------------------------------------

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
const cyl = (h: number, r: number, n: number) => Manifold.cylinder(h, r, r, n);

/** A box with every face cut into n x n cells (two triangles each), vertices optionally jittered. */
function gridBox(sx: number, sy: number, sz: number, n: number, jitter = 0, seed = 1): Soup {
  const r = rng(seed);
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const verts = new Map<string, V3>();
  const at = (i: number, j: number, k: number): V3 => {
    const kk = key(i, j, k);
    let v = verts.get(kk);
    if (!v) {
      const onSurface = i === 0 || i === n || j === 0 || j === n || k === 0 || k === n;
      v = [(i / n) * sx, (j / n) * sy, (k / n) * sz];
      if (jitter > 0 && onSurface) v = v.map((x) => x + (r() - 0.5) * 2 * jitter) as V3;
      verts.set(kk, v);
    }
    return v;
  };
  const tris: number[] = [];
  const quad = (a: V3, b: V3, c: V3, d: V3) => tris.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let u = 0; u < n; u++)
    for (let v = 0; v < n; v++) {
      quad(at(u, v, 0), at(u, v + 1, 0), at(u + 1, v + 1, 0), at(u + 1, v, 0)); // z=0, faces -z
      quad(at(u, v, n), at(u + 1, v, n), at(u + 1, v + 1, n), at(u, v + 1, n)); // z=n
      quad(at(u, 0, v), at(u + 1, 0, v), at(u + 1, 0, v + 1), at(u, 0, v + 1)); // y=0
      quad(at(u, n, v), at(u, n, v + 1), at(u + 1, n, v + 1), at(u + 1, n, v)); // y=n
      quad(at(0, u, v), at(0, u, v + 1), at(0, u + 1, v + 1), at(0, u + 1, v)); // x=0
      quad(at(n, u, v), at(n, u + 1, v), at(n, u + 1, v + 1), at(n, u, v + 1)); // x=n
    }
  return Float32Array.from(tris);
}

/** A cube whose edges carry extra collinear vertices (CAD tessellation of long edges). */
function collinearCube(s: number, pieces: number, uneven: boolean): Soup {
  // Build from a grid box in 1 x pieces form: split each face into strips along both axes.
  const r = rng(7);
  const cuts = (len: number) => {
    const c = [0];
    for (let i = 1; i < pieces; i++) c.push((i / pieces) * len + (uneven ? (r() - 0.5) * 0.8 * (len / pieces) : 0));
    c.push(len);
    return c.sort((a, b) => a - b);
  };
  const cx = cuts(s);
  const cy = cuts(s);
  const cz = cuts(s);
  const tris: number[] = [];
  const quad = (a: V3, b: V3, c: V3, d: V3) => tris.push(...a, ...b, ...c, ...a, ...c, ...d);
  const nx = cx.length - 1;
  for (let u = 0; u < nx; u++)
    for (let v = 0; v < nx; v++) {
      quad([cx[u], cy[v], 0], [cx[u], cy[v + 1], 0], [cx[u + 1], cy[v + 1], 0], [cx[u + 1], cy[v], 0]);
      quad([cx[u], cy[v], s], [cx[u + 1], cy[v], s], [cx[u + 1], cy[v + 1], s], [cx[u], cy[v + 1], s]);
      quad([cx[u], 0, cz[v]], [cx[u + 1], 0, cz[v]], [cx[u + 1], 0, cz[v + 1]], [cx[u], 0, cz[v + 1]]);
      quad([cx[u], s, cz[v]], [cx[u], s, cz[v + 1]], [cx[u + 1], s, cz[v + 1]], [cx[u + 1], s, cz[v]]);
      quad([0, cy[u], cz[v]], [0, cy[u], cz[v + 1]], [0, cy[u + 1], cz[v + 1]], [0, cy[u + 1], cz[v]]);
      quad([s, cy[u], cz[v]], [s, cy[u + 1], cz[v]], [s, cy[u + 1], cz[v + 1]], [s, cy[u], cz[v + 1]]);
    }
  return Float32Array.from(tris);
}

function icosphere(radius: number, subdiv: number, noise = 0, seed = 3): Soup {
  const r = rng(seed);
  const t = (1 + Math.sqrt(5)) / 2;
  let v: V3[] = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
  v = v.map((p) => {
    const l = Math.hypot(...p);
    return p.map((x) => x / l) as V3;
  });
  let f: number[][] = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let s = 0; s < subdiv; s++) {
    const mid = new Map<string, number>();
    const m = (a: number, b: number) => {
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      let i = mid.get(k);
      if (i === undefined) {
        const p = v[a].map((x, c) => (x + v[b][c]) / 2) as V3;
        const l = Math.hypot(...p);
        v.push(p.map((x) => x / l) as V3);
        i = v.length - 1;
        mid.set(k, i);
      }
      return i;
    };
    const nf: number[][] = [];
    for (const [a, b, c] of f) {
      const ab = m(a, b), bc = m(b, c), ca = m(c, a);
      nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    f = nf;
  }
  const radial = v.map(() => radius * (1 + noise * (r() - 0.5) * 2));
  const tris: number[] = [];
  for (const tri of f) for (const i of tri) tris.push(...v[i].map((x) => x * radial[i]));
  return Float32Array.from(tris);
}

// --- shapes ---------------------------------------------------------------------------

interface Shape {
  name: string;
  /** typical feature size (mm); widths are fractions of it */
  scale: number;
  soup: () => Soup;
  /** also try inside edges / the mixed selection */
  note?: string;
  /** also select the shallow creases between facets, which a person does on a faceted curve */
  creases?: boolean;
}

const m = (build: () => M) => () => soupOf(build());

const gearProfile = (teeth: number, ro: number, ri: number): V2[] => {
  const pts: V2[] = [];
  const step = (2 * Math.PI) / teeth;
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    for (const [da, r] of [[0.0, ri], [0.15, ro], [0.45, ro], [0.6, ri]] as [number, number][]) {
      const ang = a + da * step * 1.6;
      pts.push([r * Math.cos(ang), r * Math.sin(ang)]);
    }
  }
  return pts;
};

const comb = (teeth: number, tooth: number, gap: number, h: number): V2[] => {
  // a base 3 mm high with `teeth` fingers of `h` above the bottom, walked counter-clockwise
  const w = teeth * (tooth + gap) - gap;
  const pts: V2[] = [[0, 0], [w, 0]];
  for (let i = teeth - 1; i >= 0; i--) {
    const x = i * (tooth + gap);
    pts.push([x + tooth, 3], [x + tooth, h], [x, h], [x, 3]);
  }
  return pts;
};

const SHAPES: Shape[] = [
  { name: 'cube1', scale: 1, soup: m(() => cube(1, 1, 1)) },
  { name: 'cube-micro', scale: 0.3, soup: m(() => cube(0.3, 0.3, 0.3)) },
  { name: 'cube500', scale: 100, soup: m(() => cube(500, 500, 500)) },
  { name: 'cube-far1e3', scale: 10, soup: () => translateSoup(soupOf(cube(20, 20, 20)), [1000, -2000, 500]) },
  { name: 'cube-far1e5', scale: 10, soup: () => translateSoup(soupOf(cube(20, 20, 20).rotate([5, 8, 13])), [100000, 100000, 100000]) },
  { name: 'cube-rot3', scale: 10, soup: m(() => cube(20, 14, 9).rotate([13.7, 41.3, 77.1])) },
  { name: 'cyl128', scale: 8, soup: m(() => cyl(20, 10, 128)) },
  { name: 'cyl360-cap', scale: 8, soup: m(() => cyl(10, 10, 360)) },
  { name: 'dome-cap', scale: 6, soup: m(() => cyl(10, 10, 48).add(Manifold.sphere(10, 48).translate([0, 0, 10]).intersect(cube(40, 40, 10).translate([-20, -20, 10])))) },
  { name: 'capsule', scale: 6, soup: m(() => cyl(20, 6, 32).add(Manifold.sphere(6, 32).translate([0, 0, 20])).add(Manifold.sphere(6, 32))) },
  { name: 'bolt', scale: 1, soup: m(() => {
      const shank: V2[] = [[0, 0], [3, 0]];
      for (let i = 0; i < 12; i++) shank.push([3, 2 + i * 1.5], [3.9, 2.75 + i * 1.5]);
      shank.push([3, 20.5], [3, 22], [0, 22]);
      return Manifold.revolve([shank], 32).add(prism(ngon(6, 6), 4).translate([0, 0, 22]));
    }) },
  { name: 'gear20', scale: 1.2, soup: m(() => prism(gearProfile(20, 14, 11), 6).subtract(cyl(8, 4, 32).translate([0, 0, -1])).subtract(cube(2, 10, 8).translate([-1, 0, -1]))) },
  { name: 'knurled', scale: 0.4, soup: m(() => prism(star(40, 10, 9.4), 12)) },
  { name: 'honeycomb', scale: 2, soup: () => {
      let p = cube(60, 52, 6);
      for (const [x, y] of [[30, 26], [15, 26], [45, 26], [22.5, 13], [37.5, 13], [22.5, 39], [37.5, 39]]) p = p.subtract(prism(ngon(6, 5.5), 8).translate([x, y, -1]));
      return soupOf(p);
    } },
  { name: 'countersunk', scale: 2, soup: m(() => cube(40, 40, 8).subtract(cyl(10, 3, 32).translate([20, 20, -1])).subtract(Manifold.cylinder(4, 3, 7, 32).translate([20, 20, 4]))) },
  { name: 'elbow', scale: 2, soup: m(() => Manifold.revolve([ngon(16, 5).map(([x, y]) => [x + 15, y] as V2)], 24, 90)) },
  { name: 'tee-pipes', scale: 3, soup: m(() => cyl(40, 6, 32).translate([0, 0, -20]).add(cyl(30, 4, 24).rotate([0, 90, 0]))) },
  { name: 'cross-cyl', scale: 3, soup: m(() => cyl(30, 5, 32).translate([0, 0, -15]).add(cyl(30, 5, 32).rotate([90, 0, 0]).translate([0, 15, 0])).add(cyl(30, 5, 32).rotate([0, 90, 0]).translate([-15, 0, 0]))) },
  { name: 'comb', scale: 0.6, soup: m(() => prism(comb(6, 1.2, 1.2, 14), 8)) },
  { name: 'E-letter', scale: 1.5, soup: m(() => prism([[0, 0], [20, 0], [20, 4], [6, 4], [6, 8], [16, 8], [16, 12], [6, 12], [6, 16], [20, 16], [20, 20], [0, 20]], 4)) },
  { name: 'spiral-bar', scale: 1, soup: m(() => prism([[0, 0], [30, 0], [30, 30], [4, 30], [4, 8], [24, 8], [24, 24], [10, 24], [10, 14], [18, 14], [18, 18], [12, 18], [12, 16], [16, 16], [16, 16.8], [11, 16.8], [11, 22], [22, 22], [22, 10], [6, 10], [6, 28], [28, 28], [28, 2], [0, 2]], 3)) },
  { name: 'thin-box-0.4', scale: 0.4, soup: m(() => cube(30, 20, 12).subtract(cube(29.2, 19.2, 12).translate([0.4, 0.4, 0.4]))) },
  { name: 'thin-box-0.8', scale: 0.8, soup: m(() => cube(30, 20, 12).subtract(cube(28.4, 18.4, 12).translate([0.8, 0.8, 0.8]))) },
  { name: 'hollow-closed', scale: 1.5, soup: m(() => cube(24, 24, 24).subtract(cube(20, 20, 20).translate([2, 2, 2]))) },
  { name: 'wedge5', scale: 4, soup: m(() => prism([[0, 0], [30, 0], [30, 30 * Math.tan((5 * Math.PI) / 180)]], 12)) },
  { name: 'wedge12', scale: 4, soup: m(() => prism([[0, 0], [30, 0], [30, 30 * Math.tan((12 * Math.PI) / 180)]], 12)) },
  { name: 'razor', scale: 0.05, soup: m(() => cube(30, 12, 0.1)) },
  { name: 'needle', scale: 1, soup: m(() => Manifold.cylinder(40, 2, 0.05, 16)) },
  { name: 'roof2', scale: 8, soup: m(() => prism([[0, 0], [20, 0], [20, 1], [10, 1 + 10 * Math.tan((2 * Math.PI) / 180)], [0, 1]], 20)) },
  { name: 'roof8', scale: 8, soup: m(() => prism([[0, 0], [20, 0], [20, 1], [10, 1 + 10 * Math.tan((8 * Math.PI) / 180)], [0, 1]], 20)) },
  { name: 'subdiv-cube', scale: 8, soup: () => gridBox(20, 20, 20, 8) },
  { name: 'subdiv-slab', scale: 3, soup: () => gridBox(40, 20, 6, 10) },
  { name: 'collinear-cube', scale: 8, soup: () => collinearCube(20, 20, false) },
  { name: 'collinear-uneven', scale: 8, soup: () => collinearCube(20, 14, true) },
  { name: 'jitter-2e-5', scale: 8, soup: () => gridBox(20, 20, 20, 4, 2e-5, 5) },
  { name: 'jitter-3e-4', scale: 8, soup: () => gridBox(20, 20, 20, 4, 3e-4, 5) },
  { name: 'jitter-3e-3', scale: 8, soup: () => gridBox(20, 20, 20, 4, 3e-3, 5) },
  { name: 'jitter-3e-2', scale: 8, soup: () => gridBox(20, 20, 20, 4, 3e-2, 5) },
  { name: 'micro-step', scale: 4, soup: m(() => prism([[0, 0], [30, 0], [30, 8], [8, 8], [8, 8.03], [0, 8.03]], 20)) },
  { name: 'micro-bumps', scale: 4, soup: () => {
      let p = cube(20, 20, 8);
      for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) p = p.add(hull([[2 + i * 3, 2 + j * 3, 7.9], [3 + i * 3, 2 + j * 3, 7.9], [3 + i * 3, 3 + j * 3, 7.9], [2 + i * 3, 3 + j * 3, 7.9], [2.5 + i * 3, 2.5 + j * 3, 8.04]]));
      return soupOf(p);
    } },
  { name: 'micro-notch', scale: 4, soup: m(() => cube(20, 20, 8).subtract(cube(0.02, 20, 0.5).translate([10, 0, 7.6])).subtract(cube(0.5, 0.01, 3).translate([4, 10, 5.5]))) },
  { name: 'narrow-slot', scale: 0.25, soup: m(() => cube(30, 20, 10).subtract(cube(0.5, 30, 8).translate([14.75, -5, 2]))) },
  { name: 'stairs', scale: 1, soup: m(() => {
      let p = cube(30, 10, 1);
      for (let i = 1; i < 10; i++) p = p.add(cube(30 - i * 3, 10, 1).translate([0, 0, i]));
      return p;
    }) },
  { name: 'lattice', scale: 1, soup: m(() => {
      let p = cube(2, 2, 22);
      for (const x of [0, 10, 20]) for (const y of [0, 10, 20]) {
        p = p.add(cube(2, 2, 22).translate([x, y, 0]));
        p = p.add(cube(22, 2, 2).translate([0, y, x]));
        p = p.add(cube(2, 22, 2).translate([x, 0, y]));
      }
      return p;
    }) },
  { name: 'fan-top', scale: 5, soup: () => {
      // a box whose top face is a fan of triangles around a centre vertex
      const s = 20;
      const t: number[] = [];
      const top: V3[] = [[0, 0, s], [s, 0, s], [s, s, s], [0, s, s]];
      const c: V3 = [s / 2, s / 2, s];
      for (let i = 0; i < 4; i++) t.push(...top[i], ...top[(i + 1) % 4], ...c);
      const b = soupOf(cube(s, s, s));
      const keep: number[] = [];
      for (let q = 0; q < b.length / 9; q++) {
        if ([0, 1, 2].every((k) => b[q * 9 + k * 3 + 2] > s - 1e-6)) continue;
        for (let i = 0; i < 9; i++) keep.push(b[q * 9 + i]);
      }
      return Float32Array.from([...keep, ...t]);
    } },
  { name: 'ico-noise', scale: 3, soup: () => icosphere(10, 3, 0.002) },
  { name: 'ico2', scale: 3, soup: () => icosphere(10, 2) },
  { name: 'ico3-twin', scale: 3, soup: () => concat(icosphere(10, 3), translateSoup(icosphere(6, 3), [12, 0, 0])) },
  { name: 'dovetail', scale: 2, soup: m(() => cube(30, 20, 10).subtract(prism([[8, 10], [11, 4], [19, 4], [22, 10]], 24).rotate([90, 0, 0]).translate([0, 22, 0]))) },
  { name: 'cup', scale: 1.2, soup: m(() => Manifold.revolve([[[0, 0], [14, 0], [16, 20], [14.8, 20], [13, 1.2], [0, 1.2]]], 64)) },
  { name: 'vase-facets', scale: 3, soup: m(() => Manifold.revolve([[[0, 0], [8, 0], [10, 6], [11, 14], [8, 22], [4, 28], [4.5, 34], [0, 34]]], 96)) },
];

const SET = process.env.SET ?? 'base';
if (SET !== 'base') {
  const extra: Shape[] = extraShapes(wasm).map((x) => ({ name: x.name, scale: x.scale, creases: x.creases, soup: m(x.build) }));
  if (SET === 'extra') SHAPES.length = 0;
  SHAPES.push(...extra);
}

// --- damage operators ---------------------------------------------------------------

interface Damaged {
  name: string;
  scale: number;
  soup: () => Soup;
  /** volume of the undamaged part, to see what the repair did */
  intact: () => Soup;
  /** the file as bytes, when it is not the plain binary STL of `soup` (ASCII, odd formatting) */
  bytes?: (soup: Soup) => ArrayBuffer;
}

function base(name: string): Shape {
  const s = SHAPES.find((x) => x.name === name);
  if (s) return s;
  return { name, scale: 8, soup: m(() => cube(20, 20, 20)) };
}

const damaged: Damaged[] = [];
function damage(label: string, from: Shape, f: (s: Soup) => Soup, bytes?: (s: Soup) => ArrayBuffer) {
  damaged.push({ name: `${from.name}~${label}`, scale: from.scale, soup: () => f(from.soup()), intact: from.soup, bytes });
}
const CUBE: Shape = { name: 'cube20', scale: 8, soup: m(() => cube(20, 20, 20)) };
const BRACKET: Shape = {
  name: 'bracket',
  scale: 3,
  soup: m(() => prism([[0, 0], [40, 0], [40, 4], [4, 4], [4, 30], [0, 30]], 20).subtract(cyl(30, 3, 20).rotate([0, 90, 0]).translate([-5, 10, 14]))),
};
const CYL: Shape = { name: 'cyl24', scale: 8, soup: m(() => cyl(20, 10, 24)) };
const HOLED: Shape = { name: 'holed', scale: 6, soup: m(() => cube(30, 30, 10).subtract(cyl(14, 6, 24).translate([15, 15, -2]))) };

for (const s of [CUBE, BRACKET, CYL, HOLED]) {
  damage('hole1', s, (x) => dropTriangles(x, [3]));
  damage('hole3', s, (x) => dropTriangles(x, [2, 3, 4]));
  damage('holeBig', s, (x) => dropTriangles(x, Array.from({ length: Math.min(8, x.length / 9 / 3) }, (_, i) => i + 6)));
  damage('dup', s, (x) => concat(x, x.subarray(0, 9 * 5)));
  damage('flip3', s, (x) => flipTriangles(x, [0, 5, 7]));
  damage('flipHalf', s, (x) => flipTriangles(x, Array.from({ length: x.length / 18 }, (_, i) => i * 2)));
  damage('inside-out', s, (x) => flipTriangles(x, Array.from({ length: x.length / 9 }, (_, i) => i)));
  damage('zero-area', s, (x) => concat(x, Float32Array.from([1, 1, 1, 1, 1, 1, 2, 2, 2]), Float32Array.from([3, 3, 3, 3, 3, 3, 3, 3, 3])));
  damage('floating-tri', s, (x) => concat(x, Float32Array.from([50, 50, 50, 51, 50, 50, 50, 51, 50])));
  damage('floating-cube', s, (x) => concat(x, translateSoup(soupOf(cube(0.4, 0.4, 0.4)), [60, 0, 0])));
  damage('noise-5e-5', s, (x) => x.map((v, i) => v + ((rng(i + 11)() - 0.5) * 1e-4)) as Soup);
  damage('ascii-low-precision', s, (x) => x.map((v) => Math.round(v * 1000) / 1000) as Soup);
  damage('ascii-1dec', s, (x) => x.map((v) => Math.round(v * 10) / 10) as Soup);
}
// ASCII files: CRLF line ends and three decimals, and one facet written with `nan` in it
damage('ascii-crlf', CUBE, (x) => x, (x) => asciiOf(x, (v) => v.toFixed(3)));
damage('ascii-nan', CUBE, (x) => x, (x) => asciiOf(x, (v, i) => (i === 40 ? 'nan' : v.toFixed(3))));
// T-junctions: one triangle of a cube face is replaced by its two halves, the neighbour keeps the long edge
damage('t-junction', CUBE, (x) => {
  const out: number[] = [];
  for (let t = 0; t < x.length / 9; t++) {
    if (t === 4) {
      const p = [0, 1, 2].map((k) => [x[t * 9 + k * 3], x[t * 9 + k * 3 + 1], x[t * 9 + k * 3 + 2]] as V3);
      const mid = p[0].map((v, c) => (v + p[1][c]) / 2) as V3;
      out.push(...p[0], ...mid, ...p[2], ...mid, ...p[1], ...p[2]);
    } else for (let i = 0; i < 9; i++) out.push(x[t * 9 + i]);
  }
  return Float32Array.from(out);
});
damage('unwelded-1e-3', CUBE, (x) => x.map((v, i) => v + (rng(i * 3 + 1)() - 0.5) * 2e-3) as Soup);
damage('fin', CUBE, (x) => concat(x, Float32Array.from([20, 0, 20, 20, 0, 0, 30, 0, 10]))); // a fin on an edge: 3 faces on one edge
damage('edge-touch', CUBE, (x) => concat(x, translateSoup(soupOf(cube(20, 20, 20)), [20, 20, 0])));
damage('vertex-touch', CUBE, (x) => concat(x, translateSoup(soupOf(cube(20, 20, 20)), [20, 20, 20])));
damage('overlap', CUBE, (x) => concat(x, translateSoup(soupOf(cube(20, 20, 20)), [10, 6, 4])));
damage('stacked-blocks', CUBE, (x) => concat(x, translateSoup(soupOf(cube(12, 12, 8)), [4, 4, 20])));
damage('shared-face', CUBE, (x) => concat(x, translateSoup(soupOf(cube(20, 20, 20)), [20, 0, 0])));
damage('nested-cube', CUBE, (x) => concat(x, translateSoup(soupOf(cube(8, 8, 8)), [6, 6, 6])));
damage('inner-void', CUBE, (x) => concat(x, flipTriangles(translateSoup(soupOf(cube(8, 8, 8)), [6, 6, 6]), Array.from({ length: 12 }, (_, i) => i))));
damage('sliver-vertex', CUBE, (x) => {
  // a vertex 0.01 mm from a corner on the top face, joined to the opposite corners
  const out: number[] = [];
  for (let t = 0; t < x.length / 9; t++) {
    const zs = [x[t * 9 + 2], x[t * 9 + 5], x[t * 9 + 8]];
    if (zs.every((z) => z > 19.99) && t % 2 === 0) {
      const c = [x[t * 9], x[t * 9 + 1], x[t * 9 + 2]];
      const d = [x[t * 9 + 3], x[t * 9 + 4], x[t * 9 + 5]];
      const e = [x[t * 9 + 6], x[t * 9 + 7], x[t * 9 + 8]];
      const mid = c.map((v, k) => v + (d[k] - v) * 0.0005);
      out.push(...c, ...mid, ...e, ...mid, ...d, ...e);
    } else for (let i = 0; i < 9; i++) out.push(x[t * 9 + i]);
  }
  return Float32Array.from(out);
});

// --- analysis helpers ------------------------------------------------------------------

type Analyzed = ReturnType<typeof analyzeParsedStl>;

function sub(a: V3, b: V3): V3 { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a: V3, b: V3) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

/** Closest distance from p to triangle abc (Ericson, Real-Time Collision Detection). */
function pointTri(p: V3, a: V3, b: V3, c: V3): number {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  const len = (q: V3) => Math.hypot(q[0], q[1], q[2]);
  if (d1 <= 0 && d2 <= 0) return len(ap);
  const bp = sub(p, b);
  const d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return len(bp);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return len([ap[0] - ab[0] * v, ap[1] - ab[1] * v, ap[2] - ab[2] * v]); }
  const cp = sub(p, c);
  const d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return len(cp);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return len([ap[0] - ac[0] * w, ap[1] - ac[1] * w, ap[2] - ac[2] * w]); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + d5 - d6); return len([bp[0] - (c[0] - b[0]) * w, bp[1] - (c[1] - b[1]) * w, bp[2] - (c[2] - b[2]) * w]); }
  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  return len([ap[0] - ab[0] * v - ac[0] * w, ap[1] - ab[1] * v - ac[1] * w, ap[2] - ab[2] * v - ac[2] * w]);
}

function pointSeg(p: V3, a: V3, b: V3): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  const t = l2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - ab[0] * t, p[1] - a[1] - ab[1] * t, p[2] - a[2] - ab[2] * t);
}

interface Grid {
  tris: Float64Array; // 9 per triangle
  cell: number;
  min: V3;
  dims: V3;
  cells: Map<number, number[]>;
}

/** Uniform grid for closest-triangle queries within a search radius. */
function gridOf(mesh: MeshData, cell: number): Grid {
  const T = mesh.indices.length / 3;
  const tris = new Float64Array(T * 9);
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (let t = 0; t < T; t++)
    for (let k = 0; k < 3; k++)
      for (let c = 0; c < 3; c++) {
        const v = mesh.positions[mesh.indices[t * 3 + k] * 3 + c];
        tris[t * 9 + k * 3 + c] = v;
        lo[c] = Math.min(lo[c], v);
        hi[c] = Math.max(hi[c], v);
      }
  const dims: V3 = [Math.max(1, Math.ceil((hi[0] - lo[0]) / cell) + 1), Math.max(1, Math.ceil((hi[1] - lo[1]) / cell) + 1), Math.max(1, Math.ceil((hi[2] - lo[2]) / cell) + 1)];
  const cells = new Map<number, number[]>();
  const idx = (i: number, j: number, k: number) => (i * dims[1] + j) * dims[2] + k;
  for (let t = 0; t < T; t++) {
    const tl = [Infinity, Infinity, Infinity];
    const th = [-Infinity, -Infinity, -Infinity];
    for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) { tl[c] = Math.min(tl[c], tris[t * 9 + k * 3 + c]); th[c] = Math.max(th[c], tris[t * 9 + k * 3 + c]); }
    const i0 = Math.floor((tl[0] - lo[0]) / cell), i1 = Math.floor((th[0] - lo[0]) / cell);
    const j0 = Math.floor((tl[1] - lo[1]) / cell), j1 = Math.floor((th[1] - lo[1]) / cell);
    const k0 = Math.floor((tl[2] - lo[2]) / cell), k1 = Math.floor((th[2] - lo[2]) / cell);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (let k = k0; k <= k1; k++) {
      const key = idx(i, j, k);
      let l = cells.get(key);
      if (!l) cells.set(key, (l = []));
      l.push(t);
    }
  }
  return { tris, cell, min: lo, dims, cells };
}

/** Distance from p to the nearest triangle, searched out to `limit` (returns limit when nothing is nearer). */
function nearest(g: Grid, p: V3, limit: number): number {
  const r = Math.ceil(limit / g.cell);
  const ci = Math.floor((p[0] - g.min[0]) / g.cell);
  const cj = Math.floor((p[1] - g.min[1]) / g.cell);
  const ck = Math.floor((p[2] - g.min[2]) / g.cell);
  let best = limit;
  const seen = new Set<number>();
  for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) for (let k = ck - r; k <= ck + r; k++) {
    if (i < 0 || j < 0 || k < 0 || i >= g.dims[0] || j >= g.dims[1] || k >= g.dims[2]) continue;
    const l = g.cells.get((i * g.dims[1] + j) * g.dims[2] + k);
    if (!l) continue;
    for (const t of l) {
      if (seen.has(t)) continue;
      seen.add(t);
      const o = t * 9;
      const d = pointTri(p, [g.tris[o], g.tris[o + 1], g.tris[o + 2]], [g.tris[o + 3], g.tris[o + 4], g.tris[o + 5]], [g.tris[o + 6], g.tris[o + 7], g.tris[o + 8]]);
      if (d < best) best = d;
    }
  }
  return best;
}

function volume(mesh: MeshData): number {
  const { positions: p, indices: idx } = mesh;
  let v = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    v += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  return v;
}

function triQuality(mesh: MeshData): { slivers: number; degenerate: number } {
  let slivers = 0;
  let degenerate = 0;
  const { positions: p, indices: idx } = mesh;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    const e1: V3 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2: V3 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const e3: V3 = [p[c] - p[b], p[c + 1] - p[b + 1], p[c + 2] - p[b + 2]];
    const n: V3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const area2 = Math.hypot(...n);
    const longest = Math.max(Math.hypot(...e1), Math.hypot(...e2), Math.hypot(...e3));
    if (area2 < 1e-9) degenerate++;
    else if (area2 / longest < 5e-4) slivers++;
  }
  return { slivers, degenerate };
}

/**
 * Area (mm²) of the triangles with less than `limit` mm of solid behind them, and of the whole mesh: a
 * ray from just inside each triangle, along its inward normal, to the next surface. A fin or a thorn is
 * all of it; the wedge under a rounded knife ridge is some, which is why the flag is on what the source
 * did not have.
 */
function thinSheets(mesh: MeshData, limit: number): { thin: number; total: number } {
  const bvh = buildBvh(mesh);
  const { positions: p, indices: idx } = mesh;
  const hit = { tri: -1 };
  let thin = 0;
  let total = 0;
  for (let t = 0; t < idx.length / 3; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const e1: V3 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2: V3 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const n: V3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...n);
    if (l < 1e-9) continue;
    total += l / 2;
    const u: V3 = [n[0] / l, n[1] / l, n[2] / l];
    const ox = (p[a] + p[b] + p[c]) / 3 - u[0] * 1e-3;
    const oy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3 - u[1] * 1e-3;
    const oz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3 - u[2] * 1e-3;
    const d = raycast(bvh, ox, oy, oz, -u[0], -u[1], -u[2], 1e3, new Set([t]), hit);
    if (Number.isFinite(d) && d < limit) thin += l / 2;
  }
  return { thin, total };
}

/** Sharp interior edges of the result that sit nowhere near a source feature. */
function strayCreases(mesh: MeshData, features: [V3, V3][], thresholdDeg: number, source: Grid): number {
  const { positions: p, indices: idx } = mesh;
  const T = idx.length / 3;
  const normals = new Float64Array(T * 3);
  for (let t = 0; t < T; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const e1: V3 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2: V3 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const n: V3 = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(...n) || 1;
    normals[t * 3] = n[0] / l; normals[t * 3 + 1] = n[1] / l; normals[t * 3 + 2] = n[2] / l;
  }
  const edge = new Map<string, number>();
  let stray = 0;
  const cos = Math.cos((thresholdDeg * Math.PI) / 180);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t * 3 + k], b = idx[t * 3 + ((k + 1) % 3)];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const other = edge.get(key);
      if (other === undefined) { edge.set(key, t); continue; }
      const d = normals[t * 3] * normals[other * 3] + normals[t * 3 + 1] * normals[other * 3 + 1] + normals[t * 3 + 2] * normals[other * 3 + 2];
      if (d < cos) {
        const mid: V3 = [(p[a * 3] + p[b * 3]) / 2, (p[a * 3 + 1] + p[b * 3 + 1]) / 2, (p[a * 3 + 2] + p[b * 3 + 2]) / 2];
        // a crease on the source surface is where a cut meets a face it did not touch; only
        // one off the surface, away from every untouched feature, is a defect of the bevel itself
        if (nearest(source, mid, 0.01) >= 0.01 && !features.some(([f0, f1]) => pointSeg(mid, f0, f1) < 0.06)) stray++;
      }
    }
  }
  return stray;
}

// --- cases -----------------------------------------------------------------------------

interface Selection { kind: string; ids: number[] }

function selections(a: Analyzed, creases = false): Selection[] {
  const e = a.edges;
  const convex: number[] = [];
  const concave: number[] = [];
  let longest = -1, longestLen = 0;
  for (let i = 0; i < e.count; i++) {
    if (e.dihedral[i] < 20) continue;
    const o = i * 6;
    const len = Math.hypot(e.position[o + 3] - e.position[o], e.position[o + 4] - e.position[o + 1], e.position[o + 5] - e.position[o + 2]);
    if (e.flags[i] & EDGE_CONVEX) {
      convex.push(i);
      if (len > longestLen) { longestLen = len; longest = i; }
    } else if (e.flags[i] & EDGE_CONCAVE) concave.push(i);
  }
  const out: Selection[] = [];
  if (convex.length) out.push({ kind: 'convex', ids: convex });
  if (convex.length || concave.length) out.push({ kind: 'sharp', ids: [...convex, ...concave] });
  if (longest >= 0) out.push({ kind: 'single', ids: [longest] });
  const r = rng(convex.length * 31 + concave.length);
  const subset = [...convex, ...concave].filter(() => r() < 0.4);
  if (subset.length) out.push({ kind: 'subset', ids: subset });
  if (creases) {
    // every outside edge that turns at all, the shallow facet creases included
    const shallow: number[] = [];
    for (let i = 0; i < e.count; i++) if (e.dihedral[i] >= 6 && e.flags[i] & EDGE_CONVEX) shallow.push(i);
    if (shallow.length > convex.length) out.push({ kind: 'creases', ids: shallow });
  }
  return out;
}

interface RunRow {
  shape: string;
  sel: string;
  width: number;
  segments: number;
  profile: number;
  clamp: boolean;
  trisIn: number;
  trisOut: number;
  ms: number;
  flags: string[];
  note: string;
  ids: number[];
}

const only = process.env.ONLY?.split(',');
const rows: RunRow[] = [];
const intakeIssues: string[] = [];
const mergedShells: string[] = [];
await initKernel();

const writeDir = process.env.WRITE ? resolve(process.env.WRITE) : null;
if (writeDir) mkdirSync(writeDir, { recursive: true });

function ingest(name: string, soup: Soup, bytes?: ArrayBuffer): Analyzed | null {
  try {
    // the same path as the worker's import: parse, repair, and merge shells that share space
    let a = analyzeParsedStl(parseStl(bytes ?? stlOf(soup), 1e-4), name);
    if (a.meta.watertight && a.meta.shells > 1) {
      const merged = mergeShells(a.mesh);
      if (merged) {
        const again = analyzeMesh(merged.mesh, name);
        a = { ...again, repairs: [...a.repairs, ...again.repairs], warnings: again.warnings };
        mergedShells.push(`${name}: merged ${merged.merged + 1} shells`);
      }
    }
    return a;
  } catch (error) {
    intakeIssues.push(`${name}: import threw ${(error as Error).message}`);
    return null;
  }
}

/** The thin-sheet check (see the header) skips results bigger than this (a ray per triangle) and flags a share of the surface above this. */
const THIN_MAX_TRIANGLES = 40_000;
const THIN_FRACTION = Number(process.env.THIN_FRACTION ?? 0.03);

function widthsFor(scale: number): number[] {
  const fractions = process.env.WIDTHS?.split(',').map(Number) ?? [0.1, 0.35, 0.9];
  return fractions.map((k) => +(k * scale).toFixed(4));
}

function survey(name: string, scale: number, a: Analyzed, intactVolume: number | null, creases = false) {
  const intake: string[] = [];
  if (!a.meta.watertight) intake.push(`NOT-WATERTIGHT(b=${a.meta.boundaryEdges},nm=${a.meta.nonManifoldEdges})`);
  if (intactVolume !== null && Math.abs(a.meta.volume - intactVolume) > 0.02 * Math.abs(intactVolume) + 1e-3) intake.push(`REPAIR-VOLUME(${a.meta.volume.toFixed(3)} vs ${intactVolume.toFixed(3)})`);
  if (a.meta.triangles === 0) intake.push('EMPTY');
  if (intake.length) intakeIssues.push(`${name}: ${intake.join(' ')} [${a.repairs.map((r) => `${r.code}×${r.count}`).join(' ')}]`);
  else if (process.env.VERBOSE) console.log(`${name}: imported, ${a.meta.triangles} tris, ${a.repairs.map((r) => `${r.code}×${r.count}`).join(' ') || 'no repairs'}`);
  if (!a.meta.watertight && !process.env.FORCE) return; // the app disables beveling for these
  const grid = gridOf(a.mesh, Math.max(scale * 2, 0.5));
  const e = a.edges;
  const featureAll: [V3, V3][] = [];
  for (let i = 0; i < e.count; i++) if (e.dihedral[i] >= 20 && (e.flags[i] & (EDGE_CONVEX | EDGE_CONCAVE))) featureAll.push([[e.position[i * 6], e.position[i * 6 + 1], e.position[i * 6 + 2]], [e.position[i * 6 + 3], e.position[i * 6 + 4], e.position[i * 6 + 5]]]);

  for (const sel of selections(a, creases)) {
    let lastVolumeRemoved = -1;
    for (const width of widthsFor(scale)) {
      const segments = 4;
      const profile = 0.5;
      const clamp = true;
      const flags: string[] = [];
      let r;
      const t0 = performance.now();
      try {
        r = bevelMesh(a.mesh, Uint32Array.from(sel.ids), { ...DEFAULT_BEVEL, width, segments, profile, clampOverlap: clamp }, a.edges.maxWidth, process.env.NOSLIVERS ? { slivers: false } : {});
      } catch (error) {
        rows.push({ shape: name, sel: sel.kind, width, segments, profile, clamp, trisIn: a.meta.triangles, trisOut: 0, ms: performance.now() - t0, flags: [`EXCEPTION:${(error as Error).message.slice(0, 80)}`], note: '', ids: sel.ids });
        continue;
      }
      const ms = performance.now() - t0;
      if (!r.manifold) flags.push('notWatertight');
      if (r.status !== 'NoError') flags.push(`status:${r.status}`);
      if ((r.selfIntersections ?? 0) > 0) flags.push(`SI:${r.selfIntersections}`);
      for (const w of r.warnings) if (w.severity === 'error' && w.code !== 'bevel.selfIntersection' && w.code !== 'bevel.nonManifold') flags.push(w.code);
      const narrowed = r.warnings.some((w) => w.code === 'bevel.narrowed');
      const outsideOnly = sel.ids.every((id) => e.flags[id] & EDGE_CONVEX);
      const removed = r.volumeBefore - r.volumeAfter;
      if (outsideOnly && removed < -1e-6 - 1e-6 * r.volumeBefore) flags.push('volumeGain');
      if (outsideOnly && lastVolumeRemoved > 0 && removed < lastVolumeRemoved - 1e-3 * Math.abs(r.volumeBefore) && !narrowed) flags.push(`notMonotone(${lastVolumeRemoved.toFixed(2)}->${removed.toFixed(2)})`);
      if (outsideOnly && !narrowed) lastVolumeRemoved = removed;
      if (narrowed) flags.push('narrowed');

      if (r.manifold && r.mesh.indices.length > 0) {
        const selSegs: [V3, V3][] = sel.ids.map((id) => [[e.position[id * 6], e.position[id * 6 + 1], e.position[id * 6 + 2]], [e.position[id * 6 + 3], e.position[id * 6 + 4], e.position[id * 6 + 5]]]);
        const far = 4 * width + 0.05;
        // collateral damage: result vertices far from every selected edge must lie on the source
        const rg = gridOf(r.mesh, Math.max(scale * 2, 0.5));
        let collateral = 0;
        let missing = 0;
        const rp = r.mesh.positions;
        const lookupLimit = 2;
        const farFrom = (pt: V3) => selSegs.every(([s0, s1]) => pointSeg(pt, s0, s1) > far);
        for (let i = 0; i < rp.length; i += 3) {
          const pt: V3 = [rp[i], rp[i + 1], rp[i + 2]];
          if (!farFrom(pt)) continue;
          collateral = Math.max(collateral, nearest(grid, pt, lookupLimit));
        }
        const sp = a.mesh.positions;
        for (let i = 0; i < sp.length; i += 3) {
          const pt: V3 = [sp[i], sp[i + 1], sp[i + 2]];
          if (!farFrom(pt)) continue;
          missing = Math.max(missing, nearest(rg, pt, lookupLimit));
        }
        const tol = Math.max(2e-3, 2e-5 * scale);
        if (collateral > tol) flags.push(`collateral=${collateral.toFixed(3)}`);
        if (missing > tol) flags.push(`missing=${missing.toFixed(3)}`);
        const q = triQuality(r.mesh);
        if (q.degenerate > 0) flags.push(`degenerate×${q.degenerate}`);
        if (q.slivers > 0) flags.push(`slivers×${q.slivers}`);
        if (r.mesh.indices.length / 3 <= THIN_MAX_TRIANGLES && !process.env.NOTHIN) {
          const limit = 0.2 * width;
          const out = thinSheets(r.mesh, limit);
          if (out.thin > THIN_FRACTION * out.total) {
            const extra = out.thin - thinSheets(a.mesh, limit).thin;
            if (extra > THIN_FRACTION * out.total) flags.push(`thin×${extra.toFixed(0)}mm²(${((100 * extra) / out.total).toFixed(1)}%)`);
          }
        }
        const maxTurn = Math.max(0, ...sel.ids.map((id) => e.dihedral[id]));
        const threshold = Math.max(28, (2.4 * maxTurn) / segments);
        const unselectedFeatures = featureAll.filter(([f0, f1]) => !selSegs.some(([s0, s1]) => pointSeg(f0, s0, s1) < 1e-4 && pointSeg(f1, s0, s1) < 1e-4));
        const stray = strayCreases(r.mesh, unselectedFeatures, threshold, grid);
        if (stray > 0) flags.push(`stray×${stray}`);
        if (r.mesh.indices.length / 3 <= 3000) {
          const inv = countInsideFacing(r.mesh);
          if (inv > 0) flags.push(`inverted×${inv}`);
        }
      }
      if (ms > 8000) flags.push(`slow:${(ms / 1000).toFixed(1)}s`);

      const bad = flags.filter((f) => f !== 'narrowed');
      const row: RunRow = { shape: name, sel: sel.kind, width, segments, profile, clamp, trisIn: a.meta.triangles, trisOut: r.mesh.indices.length / 3, ms, flags, note: '', ids: sel.ids };
      rows.push(row);
      if (bad.length || process.env.VERBOSE) {
        console.log(`${bad.length ? 'FLAG' : 'ok  '} ${name.padEnd(22)} ${sel.kind.padEnd(7)} n=${String(sel.ids.length).padStart(3)} w=${String(width).padEnd(6)} ${String(a.meta.triangles).padStart(5)}→${String(row.trisOut).padStart(6)} tri ${ms.toFixed(0).padStart(5)} ms  ${flags.join(' ')}`);
      }
      if (writeDir && (bad.length || process.env.WRITE_ALL)) {
        const tag = `${name}_${sel.kind}_w${width}`.replace(/[^\w.~-]/g, '_');
        writeFileSync(resolve(writeDir, `${tag}.src.stl`), Buffer.from(meshToStl(a.mesh)));
        writeFileSync(resolve(writeDir, `${tag}.out.stl`), Buffer.from(meshToStl(r.mesh)));
        writeFileSync(resolve(writeDir, `${tag}.json`), JSON.stringify({ ids: sel.ids, width, segments, profile, clamp }));
      }
    }
  }
}

for (const s of SHAPES) {
  if (only && !only.some((o) => s.name.includes(o))) continue;
  const soup = s.soup();
  const a = ingest(s.name, soup);
  if (a) survey(s.name, s.scale, a, null, s.creases);
}
for (const d of damaged) {
  if (only && !only.some((o) => d.name.includes(o))) continue;
  const soup = d.soup();
  const a = ingest(d.name, soup, d.bytes?.(soup));
  const intact = ingest(`${d.name}(intact)`, d.intact());
  if (a) survey(d.name, d.scale, a, intact ? intact.meta.volume : null);
}

console.log('\n--- intake -------------------------------------------------------------');
for (const line of intakeIssues) console.log(line);
for (const line of mergedShells) console.log(line);
const flagged = rows.filter((r) => r.flags.some((f) => f !== 'narrowed'));
const byFlag = new Map<string, number>();
for (const r of rows) for (const f of r.flags) byFlag.set(f.split(/[=:(×]/)[0], (byFlag.get(f.split(/[=:(×]/)[0]) ?? 0) + 1);
console.log(`\nTOTAL ${rows.length} runs, ${flagged.length} flagged  ${[...byFlag].map(([k, v]) => `${k}×${v}`).join(' ')}`);
if (process.env.JSON) writeFileSync(resolve(process.env.JSON), JSON.stringify({ rows, intakeIssues }));
