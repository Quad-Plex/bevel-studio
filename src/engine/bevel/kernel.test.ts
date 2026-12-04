import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Module from 'manifold-3d';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseStl } from '../io/stl';
import { edgeKey, keyA, keyB, orderEdges } from '../topo/edgeOrder';
import { analyzeParsedStl } from '../analyze';
import { DEFAULT_BEVEL, EDGE_CONCAVE, EDGE_CONVEX, type MeshData } from '../types';
import { bevelMesh, initKernel, manifoldToMesh, meshToManifold, meshToStl } from './kernel';
import { countInsideFacing, countInsideFacingFast } from './insideFacing';
import { buildBvh, raycast } from './bvh';
import { planBevel } from './plan';
import { extraShapes } from '../../../tools/shapes-extra';
import { arcPoints, blendFrame, ringAlong, section, sectionFrame } from './sweep';
import { buildTopology } from './topology';

/**
 * Test-only edge table. Production receives ids from the analyzer; the kernel
 * rebuilds the same canonical table internally. This helper proves the ids
 * agree with `edgeOrder.ts` and gives the tests their selection sets.
 */
interface TestEdgeTable {
  count: number;
  v: Uint32Array;
  tris: Uint32Array;
  dihedral: Float32Array;
  convex: Uint8Array;
  length: Float32Array;
}

const ABSENT = 0xffffffff;
const THIRD = 0x80000000;
const FLAT_DEG = 0.5;

function buildTestEdgeTable(mesh: MeshData): TestEdgeTable {
  const { positions: p, indices: idx } = mesh;
  const vertexCount = p.length / 3;
  const triCount = idx.length / 3;
  const order = orderEdges(idx, vertexCount);
  const count = order.count;

  const idOf = new Map<number, number>();
  for (let e = 0; e < count; e++) idOf.set(order.keys[e], e);

  const v = new Uint32Array(count * 2);
  for (let e = 0; e < count; e++) {
    v[e * 2] = keyA(order.keys[e]);
    v[e * 2 + 1] = keyB(order.keys[e]);
  }

  const tris = new Uint32Array(count * 2).fill(ABSENT);
  const faceNormals = new Float32Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const a = idx[t * 3] * 3;
    const b = idx[t * 3 + 1] * 3;
    const c = idx[t * 3 + 2] * 3;
    const ux = p[b] - p[a];
    const uy = p[b + 1] - p[a + 1];
    const uz = p[b + 2] - p[a + 2];
    const wx = p[c] - p[a];
    const wy = p[c + 1] - p[a + 1];
    const wz = p[c + 2] - p[a + 2];
    let nx = uy * wz - uz * wy;
    let ny = uz * wx - ux * wz;
    let nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) {
      nx /= l;
      ny /= l;
      nz /= l;
    }
    faceNormals[t * 3] = nx;
    faceNormals[t * 3 + 1] = ny;
    faceNormals[t * 3 + 2] = nz;
  }

  for (let t = 0; t < triCount; t++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t * 3 + k];
      const b = idx[t * 3 + ((k + 1) % 3)];
      if (a === b) continue;
      const e = idOf.get(edgeKey(a, b));
      if (e === undefined) throw new Error('edge id missing');
      if (tris[e * 2] === ABSENT) tris[e * 2] = t;
      else if (tris[e * 2 + 1] === ABSENT) tris[e * 2 + 1] = t;
      else tris[e * 2 + 1] = THIRD;
    }
  }

  const dihedral = new Float32Array(count);
  const convex = new Uint8Array(count);
  const length = new Float32Array(count);

  for (let e = 0; e < count; e++) {
    const a = v[e * 2];
    const b = v[e * 2 + 1];
    length[e] = Math.hypot(
      p[b * 3] - p[a * 3],
      p[b * 3 + 1] - p[a * 3 + 1],
      p[b * 3 + 2] - p[a * 3 + 2],
    );
    const t1 = tris[e * 2];
    const t2 = tris[e * 2 + 1];
    if (t2 === ABSENT || t2 === THIRD) {
      convex[e] = 2;
      continue;
    }
    const n1x = faceNormals[t1 * 3];
    const n1y = faceNormals[t1 * 3 + 1];
    const n1z = faceNormals[t1 * 3 + 2];
    const n2x = faceNormals[t2 * 3];
    const n2y = faceNormals[t2 * 3 + 1];
    const n2z = faceNormals[t2 * 3 + 2];
    const dot = Math.min(1, Math.max(-1, n1x * n2x + n1y * n2y + n1z * n2z));
    const deg = (Math.acos(dot) * 180) / Math.PI;
    dihedral[e] = deg;
    if (deg < FLAT_DEG) {
      convex[e] = 2;
      continue;
    }
    const c1 = oppositeVertex(idx, t1, a, b);
    const c2 = oppositeVertex(idx, t2, a, b);
    const dx = p[c2 * 3] - p[c1 * 3];
    const dy = p[c2 * 3 + 1] - p[c1 * 3 + 1];
    const dz = p[c2 * 3 + 2] - p[c1 * 3 + 2];
    convex[e] = n1x * dx + n1y * dy + n1z * dz < 0 ? 1 : 0;
  }

  return { count, v, tris, dihedral, convex, length };
}

function oppositeVertex(idx: Uint32Array, t: number, a: number, b: number): number {
  for (let k = 0; k < 3; k++) {
    const x = idx[t * 3 + k];
    if (x !== a && x !== b) return x;
  }
  return idx[t * 3];
}

function convexAtLeast(table: TestEdgeTable, degrees: number): Uint32Array {
  const out: number[] = [];
  for (let e = 0; e < table.count; e++) {
    if (table.convex[e] === 1 && table.dihedral[e] >= degrees) out.push(e);
  }
  return Uint32Array.from(out);
}

/**
 * An L-shaped prism: [0,6]×[0,3] ∪ [0,3]×[0,6] extruded 10 mm. Its only
 * concave edge is the vertical at (3, 3), 10 mm long, with a 90° air wedge.
 * Volume = 27 mm² × 10 mm = 270 mm³.
 */
function lPrismMesh(): MeshData {
  const outline = [[0, 0], [6, 0], [6, 3], [3, 3], [3, 6], [0, 6]];
  const z0 = 0;
  const z1 = 10;
  const positions: number[] = [];
  for (const [x, y] of outline) positions.push(x, y, z0);
  for (const [x, y] of outline) positions.push(x, y, z1);
  const indices: number[] = [];
  const n = outline.length;
  // two quads split at the (0,0)-(3,3) diagonal, shared by both caps
  const top = [0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5];
  for (let t = 0; t < top.length; t += 3) {
    indices.push(top[t] + n, top[t + 1] + n, top[t + 2] + n);
    indices.push(top[t], top[t + 2], top[t + 1]);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    indices.push(i, j, j + n, i, j + n, i + n);
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/**
 * A 20 mm cube whose top-front edge (y = z = 20) is split at x = 5, 10, 15.
 * The extra vertices are shared by the top and front faces, so the edge is a
 * real four-segment chain, not four independent edges.
 */
function segmentedBoxMesh(): MeshData {
  const s = 20;
  const p: number[] = [];
  const v = (x: number, y: number, z: number) => {
    p.push(x, y, z);
    return p.length / 3 - 1;
  };
  const b00 = v(0, 0, 0);
  const b10 = v(s, 0, 0);
  const b11 = v(s, s, 0);
  const b01 = v(0, s, 0);
  const t00 = v(0, 0, s);
  const t10 = v(s, 0, s);
  const t11 = v(s, s, s);
  const t01 = v(0, s, s);
  const topFront = [v(5, s, s), v(10, s, s), v(15, s, s)];
  const indices: number[] = [];
  const tri = (a: number, b: number, c: number) => indices.push(a, b, c);

  tri(b00, b01, b11);
  tri(b00, b11, b10);
  const topRing = [t00, t10, t11, ...topFront.slice().reverse(), t01];
  for (let i = 1; i < topRing.length - 1; i++) tri(topRing[0], topRing[i], topRing[i + 1]);
  const frontRing = [b01, t01, ...topFront, t11, b11];
  for (let i = 1; i < frontRing.length - 1; i++) tri(frontRing[0], frontRing[i], frontRing[i + 1]);
  tri(b00, b10, t10);
  tri(b00, t10, t00);
  tri(b00, t00, t01);
  tri(b00, t01, b01);
  tri(b10, b11, t11);
  tri(b10, t11, t10);
  return { positions: new Float32Array(p), indices: new Uint32Array(indices) };
}

function volumeOf(mesh: MeshData): number {
  const { positions: p, indices: idx } = mesh;
  let v = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3;
    const b = idx[i + 1] * 3;
    const c = idx[i + 2] * 3;
    v +=
      (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) -
        p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) +
        p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) /
      6;
  }
  return Math.abs(v);
}

/** Distance from the mesh's nearest vertex to `point`. */
function nearestVertex(mesh: MeshData, point: number[]): number {
  let best = Infinity;
  for (let i = 0; i < mesh.positions.length; i += 3) {
    best = Math.min(
      best,
      Math.hypot(
        mesh.positions[i] - point[0],
        mesh.positions[i + 1] - point[1],
        mesh.positions[i + 2] - point[2],
      ),
    );
  }
  return best;
}

function cubeMesh(size = 20): MeshData {
  const s = size;
  const positions = new Float32Array([
    0, 0, 0, s, 0, 0, s, s, 0, 0, s, 0,
    0, 0, s, s, 0, s, s, s, s, 0, s, s,
  ]);
  const indices = new Uint32Array([
    0, 3, 2, 0, 2, 1,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ]);
  return { positions, indices };
}

/** The 20 mm cube turned by `degrees` about the axis (1, 2, 3), so no face is axis-aligned. */
function rotatedCubeMesh(degrees: number): MeshData {
  const cube = cubeMesh(20);
  const a = (degrees * Math.PI) / 180;
  const k = [1, 2, 3].map((x) => x / Math.hypot(1, 2, 3));
  const c = Math.cos(a);
  const s = Math.sin(a);
  const positions = new Float32Array(cube.positions.length);
  for (let i = 0; i < cube.positions.length; i += 3) {
    const p = [cube.positions[i], cube.positions[i + 1], cube.positions[i + 2]];
    const kv = k[0] * p[0] + k[1] * p[1] + k[2] * p[2];
    const cr = [k[1] * p[2] - k[2] * p[1], k[2] * p[0] - k[0] * p[2], k[0] * p[1] - k[1] * p[0]];
    for (let j = 0; j < 3; j++) positions[i + j] = p[j] * c + cr[j] * s + k[j] * kv * (1 - c);
  }
  return { positions, indices: cube.indices };
}

/** Triangles of the result that no cutter touched (still base surface) inside `inside`. */
function baseTrianglesWhere(
  result: { mesh: MeshData; bevelFaces?: Uint8Array },
  inside: (p: number[]) => boolean,
  minArea = 1e-3,
): number {
  const { positions: p, indices } = result.mesh;
  const faces = result.bevelFaces;
  if (!faces) throw new Error('the kernel attributed no faces');
  let count = 0;
  for (let t = 0; t < indices.length / 3; t++) {
    if (faces[t] === 1) continue;
    const v = [0, 1, 2].map((k) => [p[indices[t * 3 + k] * 3], p[indices[t * 3 + k] * 3 + 1], p[indices[t * 3 + k] * 3 + 2]]);
    if (!v.every(inside)) continue;
    const u = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]];
    const w = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
    const area = Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2;
    if (area > minArea) count++;
  }
  return count;
}

function edgeBetween(table: TestEdgeTable, mesh: MeshData, p0: number[], p1: number[]): number {
  const near = (a: number[], b: number[]) =>
    Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(a[2] - b[2]) < 1e-6;
  for (let e = 0; e < table.count; e++) {
    const a = [mesh.positions[table.v[e * 2] * 3], mesh.positions[table.v[e * 2] * 3 + 1], mesh.positions[table.v[e * 2] * 3 + 2]];
    const b = [mesh.positions[table.v[e * 2 + 1] * 3], mesh.positions[table.v[e * 2 + 1] * 3 + 1], mesh.positions[table.v[e * 2 + 1] * 3 + 2]];
    if ((near(a, p0) && near(b, p1)) || (near(a, p1) && near(b, p0))) return e;
  }
  throw new Error('edge not found');
}

/** The vertex of `mesh` closest to `p`, as stored (for `edgeBetween`). */
function vertexNear(mesh: MeshData, p: number[]): number[] {
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    const d = Math.hypot(mesh.positions[i * 3] - p[0], mesh.positions[i * 3 + 1] - p[1], mesh.positions[i * 3 + 2] - p[2]);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  if (bestD > 0.05) throw new Error('no vertex near the point');
  return [mesh.positions[best * 3], mesh.positions[best * 3 + 1], mesh.positions[best * 3 + 2]];
}

/**
 * Pyramid on a regular `sides`-gon of circumradius `radius`, apex at (0, 0, height).
 * Three sides make a tetrahedron. The apex is the last vertex.
 */
function pyramidMesh(sides: number, radius: number, height: number): MeshData {
  const positions: number[] = [];
  for (let i = 0; i < sides; i++) {
    const a = (2 * Math.PI * i) / sides;
    positions.push(radius * Math.cos(a), radius * Math.sin(a), 0);
  }
  positions.push(0, 0, height);
  const indices: number[] = [];
  for (let i = 0; i < sides; i++) indices.push(i, (i + 1) % sides, sides);
  for (let j = 1; j < sides - 1; j++) indices.push(0, j + 1, j); // base, facing down
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** The hook as the app sees it: parsed and repaired. */
function loadHook(): MeshData {
  return loadAnalyzedHook().mesh;
}

/** Closed prism over a star-shaped, counter-clockwise polygon, z from 0 to h. */
function extrudeProfile(profile: number[][], h: number): MeshData {
  const n = profile.length;
  const positions: number[] = [];
  for (const [x, y] of profile) positions.push(x, y, 0);
  for (const [x, y] of profile) positions.push(x, y, h);
  let cx = 0;
  let cy = 0;
  for (const [x, y] of profile) {
    cx += x / n;
    cy += y / n;
  }
  const c0 = positions.length / 3;
  positions.push(cx, cy, 0);
  const c1 = positions.length / 3;
  positions.push(cx, cy, h);
  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    indices.push(c0, j, i); // bottom, facing down
    indices.push(c1, n + i, n + j); // top, facing up
    indices.push(i, j, n + j, i, n + j, n + i); // side
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** Boolean union through the kernel's own Manifold instance. */
function unionMeshes(a: MeshData, b: MeshData): MeshData {
  return manifoldToMesh(meshToManifold(a).add(meshToManifold(b)));
}

/** Boolean difference through the kernel's own Manifold instance. */
function subtractMeshes(a: MeshData, b: MeshData): MeshData {
  return manifoldToMesh(meshToManifold(a).subtract(meshToManifold(b)));
}

/** The mesh turned by `degrees` about the z axis, so no wall is axis-aligned and coordinates stop being exact. */
function turnedAboutZ(mesh: MeshData, degrees: number): MeshData {
  const a = (degrees * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const positions = new Float32Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = mesh.positions[i] * c - mesh.positions[i + 1] * s;
    positions[i + 1] = mesh.positions[i] * s + mesh.positions[i + 1] * c;
    positions[i + 2] = mesh.positions[i + 2];
  }
  return { positions, indices: mesh.indices };
}

/** True when no two non-adjacent edges of the closed 2-D polygon cross. */
/**
 * Total length (mm) of the edges where a bevel triangle meets an original one at
 * more than 45°: a step, not the few degrees of a polygon's facet. Sliver
 * triangles (area under 1e-3 mm²) and short edges (blend ends) do not count.
 */
function ledgeLength(mesh: MeshData, bevel: Uint8Array): number {
  const { positions: p, indices: idx } = mesh;
  const normal = (t: number): { n: number[]; area: number } => {
    const v = [0, 1, 2].map((k) => [0, 1, 2].map((j) => p[idx[t * 3 + k] * 3 + j]));
    const a = [0, 1, 2].map((j) => v[1][j] - v[0][j]);
    const b = [0, 1, 2].map((j) => v[2][j] - v[0][j]);
    const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const l = Math.hypot(c[0], c[1], c[2]);
    // a triangle thinner than 3 µm (three nearly collinear vertices) has no normal worth the name
    const longest = Math.max(Math.hypot(a[0], a[1], a[2]), Math.hypot(b[0], b[1], b[2]), Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    return { n: l > 0 ? c.map((x) => x / l) : [0, 0, 0], area: l / longest < 0.003 ? 0 : l / 2 };
  };
  const owners = new Map<string, number[]>();
  for (let t = 0; t < idx.length / 3; t++) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t * 3 + k];
      const b = idx[t * 3 + ((k + 1) % 3)];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const list = owners.get(key);
      if (list) list.push(t);
      else owners.set(key, [t]);
    }
  }
  let total = 0;
  for (const [key, tris] of owners) {
    if (tris.length !== 2 || bevel[tris[0]] === bevel[tris[1]]) continue;
    const first = normal(tris[0]);
    const second = normal(tris[1]);
    if (Math.min(first.area, second.area) < 1e-3) continue;
    const cos = first.n[0] * second.n[0] + first.n[1] * second.n[1] + first.n[2] * second.n[2];
    if (cos > Math.cos((45 * Math.PI) / 180)) continue;
    const [a, b] = key.split('_').map(Number);
    const length = Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
    if (length > 0.5) total += length;
  }
  return total;
}

/**
 * Height (mm) of the tallest hairline wall: a thin triangle (altitude under 0.1 mm,
 * at least 8 µm and 0.15 mm long) whose normal is over 60° from the area-weighted
 * surface around at least two of its corners, the step where two surfaces that
 * should meet are a little apart. A tab 0.06 mm wide at the hook tip's corner
 * (2.4 mm) was 90 µm; the bevels' own facets are never such walls.
 */
function tallestWall(mesh: MeshData): number {
  const { positions: p, indices: idx } = mesh;
  const T = idx.length / 3;
  const normal: number[][] = [];
  const twice: number[] = [];
  const altitude: number[] = [];
  const longest: number[] = [];
  for (let t = 0; t < T; t++) {
    const v = [0, 1, 2].map((k) => [0, 1, 2].map((j) => p[idx[t * 3 + k] * 3 + j]));
    const e = [[0, 1], [1, 2], [2, 0]].map(([a, b]) => [0, 1, 2].map((j) => v[b][j] - v[a][j]));
    const c = [e[0][1] * e[2][2] - e[0][2] * e[2][1], e[0][2] * e[2][0] - e[0][0] * e[2][2], e[0][0] * e[2][1] - e[0][1] * e[2][0]];
    const l = Math.hypot(c[0], c[1], c[2]);
    const long = Math.max(...e.map((x) => Math.hypot(x[0], x[1], x[2])));
    normal.push(l > 0 ? c.map((x) => x / l) : [0, 0, 0]);
    twice.push(l);
    longest.push(long);
    altitude.push(l / (long || 1));
  }
  const around = new Map<number, number[]>();
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const list = around.get(idx[t * 3 + k]);
      if (list) list.push(t);
      else around.set(idx[t * 3 + k], [t]);
    }
  }
  let tallest = 0;
  for (let t = 0; t < T; t++) {
    if (altitude[t] >= 0.1 || altitude[t] < 0.008 || longest[t] < 0.15) continue;
    let far = 0;
    for (let k = 0; k < 3; k++) {
      const sum = [0, 0, 0];
      for (const g of around.get(idx[t * 3 + k])!) for (let j = 0; j < 3; j++) sum[j] += normal[g][j] * twice[g];
      const l = Math.hypot(sum[0], sum[1], sum[2]);
      if (l > 1e-12 && (normal[t][0] * sum[0] + normal[t][1] * sum[1] + normal[t][2] * sum[2]) / l < 0.5) far++;
    }
    if (far >= 2) tallest = Math.max(tallest, altitude[t]);
  }
  return tallest;
}

function isSimplePolygon(poly: number[][]): boolean {
  const cross = (a: number[], b: number[], c: number[]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const c = poly[j];
      const d = poly[(j + 1) % n];
      if (cross(a, b, c) * cross(a, b, d) < -1e-12 && cross(c, d, a) * cross(c, d, b) < -1e-12) return false;
    }
  }
  return true;
}

/**
 * 20 mm cube with a 10 mm cube removed at its (20, 20, 20) corner: three
 * concave edges meet at the inside corner (10, 10, 10).
 */
function notchedCubeMesh(): MeshData {
  const slab = extrudeProfile(
    [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
    10,
  );
  const ell = extrudeProfile(
    [
      [0, 0],
      [20, 0],
      [20, 10],
      [10, 10],
      [10, 20],
      [0, 20],
    ],
    10,
  );
  for (let i = 2; i < ell.positions.length; i += 3) ell.positions[i] += 10;
  return unionMeshes(slab, ell);
}

function loadAnalyzedHook() {
  const file = readFileSync(resolve(process.cwd(), 'public/fixtures/hook-base.stl'));
  const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
  return analyzeParsedStl(parseStl(buffer, 1e-4), 'hook-base.stl');
}

const PARAMS = { ...DEFAULT_BEVEL, width: 2, segments: 4, profile: 0.5, clampOverlap: false };
const HOOK_PARAMS = { ...DEFAULT_BEVEL, width: 0.5, segments: 4, profile: 0.5, clampOverlap: false };

/**
 * Smoke guard, not a benchmark: a loaded machine can be many times slower
 * than an idle one. Tighten this on a known-fast box; `npm run bench` is the
 * real performance measurement.
 */
const CONFIGURED_HOOK_BUDGET_MS = Number(process.env.BEVEL_HOOK_BUDGET_MS);
const HOOK_BUDGET_MS =
  Number.isFinite(CONFIGURED_HOOK_BUDGET_MS) && CONFIGURED_HOOK_BUDGET_MS > 0
    ? CONFIGURED_HOOK_BUDGET_MS
    : 2000;


/** Convex hull of the points as a mesh, through a Manifold instance of the test's own. */
let hullOf: (points: number[][]) => MeshData;
/** A 14 mm square bar, 30 mm long, twisted 90° over the given number of slices. */
let twistedBar: (slices: number) => MeshData;
/** Two 20 × 30 × 6 mm blocks joined by a 0.4 mm web 4 mm wide (a living hinge). */
let livingHinge: () => MeshData;
/** A 30 × 20 × 4 mm plate with a 32-sided rod (radius 4, 30 mm) lying along it, its axis `sink` mm lower than tangent. */
let rodOnPlate: (sink: number) => MeshData;
/** A 64-sided cylinder (radius 10, 30 mm) with its top cut by a plane tilted 35°. */
let slicedCylinder: () => MeshData;
/** A 10 mm block with a 1.8 µm slit cut down into it from the top, along its whole length. */
let slitBlock: () => MeshData;
/**
 * A square field of n x n cells of 5 mm: pits (inverted pyramids 3 mm deep whose rims meet on knife
 * ridges, 6 mm block) or peaks (pyramids 3 mm high on a 2 mm plate). Where four cells meet, four
 * outside and four inside edges alternate.
 */
let pitField: (n: number, kind: 'pits' | 'peaks') => MeshData;
/** The 76 shapes of tools/shapes-extra.ts, built with the test's own Manifold instance. */
let extra: (name: string) => MeshData;
/** A 40 mm tube (outer radius 8, wall 1.4, 48 sides) with its ends cut by two parallel planes 30° off square. */
let obliqueTube: () => MeshData;

/**
 * Largest distance (mm) of a result vertex from the surface a ball of `radius` rolls over a
 * convex part: the part's face planes moved in by the radius bound K, and that surface is every
 * point at exactly the radius from K. The ball is the one a rolling-ball bevel of every outside
 * edge is meant to be, so a thorn of the original left standing, or a ledge where a corner's
 * blend and a sweep meet off each other, shows as a vertex that far from where it belongs.
 */
function rollingBallDeviation(source: MeshData, result: MeshData, radius: number): number {
  type V3 = [number, number, number];
  const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const planes: { n: V3; d: number }[] = [];
  for (let t = 0; t < source.indices.length / 3; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => [0, 1, 2].map((j) => source.positions[source.indices[t * 3 + k] * 3 + j]) as V3);
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const m = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const l = Math.hypot(m[0], m[1], m[2]);
    const n: V3 = [m[0] / l, m[1] / l, m[2] / l];
    const d = dot(n, a) - radius;
    if (!planes.some((q) => dot(q.n, n) > 0.99999 && Math.abs(q.d - d) < 1e-4)) planes.push({ n, d });
  }
  // distance to { n·x <= d for every plane } by Dykstra's alternating projections
  const distanceToK = (x: V3): number => {
    let y: V3 = [x[0], x[1], x[2]];
    const carry = planes.map((): V3 => [0, 0, 0]);
    for (let round = 0; round < 400; round++) {
      let moved = 0;
      planes.forEach((plane, i) => {
        const z: V3 = [y[0] + carry[i][0], y[1] + carry[i][1], y[2] + carry[i][2]];
        const over = dot(plane.n, z) - plane.d;
        const w: V3 = over > 0 ? [z[0] - over * plane.n[0], z[1] - over * plane.n[1], z[2] - over * plane.n[2]] : z;
        carry[i] = [z[0] - w[0], z[1] - w[1], z[2] - w[2]];
        moved += Math.abs(w[0] - y[0]) + Math.abs(w[1] - y[1]) + Math.abs(w[2] - y[2]);
        y = w;
      });
      if (moved < 1e-10) break;
    }
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  let worst = 0;
  for (let i = 0; i < result.positions.length; i += 3) {
    worst = Math.max(worst, Math.abs(distanceToK([result.positions[i], result.positions[i + 1], result.positions[i + 2]]) - radius));
  }
  return worst;
}

/**
 * Area (mm²) of the triangles with less than `limit` mm of solid behind them: a ray from just inside
 * each triangle, along its inward normal, to the next surface. A sheet the cutters left standing, or
 * a slit, is all of it; a bevel on a part thicker than the limit has none.
 */
function thinSheetArea(mesh: MeshData, limit: number): number {
  const bvh = buildBvh(mesh);
  const { positions: p, indices: idx } = mesh;
  let area = 0;
  for (let t = 0; t < idx.length / 3; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => idx[t * 3 + k] * 3);
    const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-9) continue;
    const u = n.map((x) => x / l);
    const hit = { tri: -1 };
    const d = raycast(bvh, (p[a] + p[b] + p[c]) / 3 - u[0] * 1e-3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3 - u[1] * 1e-3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3 - u[2] * 1e-3, -u[0], -u[1], -u[2], 1e3, new Set([t]), hit);
    if (Number.isFinite(d) && d < limit) area += l / 2;
  }
  return area;
}

describe('bevel kernel', () => {
  beforeAll(async () => {
    await initKernel();
    const wasm = await Module();
    wasm.setup();
    hullOf = (points) => {
      const hull = wasm.Manifold.hull(points as [number, number, number][]);
      const out = hull.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    livingHinge = () => {
      const { Manifold } = wasm;
      const hinge = Manifold.cube([20, 30, 6], false)
        .add(Manifold.cube([20, 30, 6], false).translate([23, 0, 0]))
        .add(Manifold.cube([4, 30, 0.4], false).translate([19, 0, 2.8]));
      const out = hinge.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    rodOnPlate = (sink) => {
      const { Manifold } = wasm;
      const part = Manifold.cube([30, 20, 4], false).add(Manifold.cylinder(30, 4, 4, 32).rotate([0, 90, 0]).translate([0, 10, 8 - sink]));
      const out = part.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    slicedCylinder = () => {
      const { Manifold } = wasm;
      const part = Manifold.cylinder(30, 10, 10, 64).intersect(Manifold.cube([60, 60, 60], false).translate([-30, -30, -60]).rotate([35, 0, 0]).translate([0, 0, 18]));
      const out = part.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    slitBlock = () => {
      const { Manifold } = wasm;
      const part = Manifold.cube([10, 10, 10], false).subtract(Manifold.cube([0.0018, 12, 8], false).translate([5, -1, 4]));
      const out = part.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    pitField = (n, kind) => {
      const { Manifold } = wasm;
      let part = Manifold.cube([5 * n, 5 * n, kind === 'pits' ? 6 : 2], false);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const [x, y, k] = [i * 5, j * 5, 2.5 / 3];
          part =
            kind === 'pits'
              ? part.subtract(Manifold.hull([[x + 2.5, y + 2.5, 3], [x - k, y - k, 7], [x + 5 + k, y - k, 7], [x + 5 + k, y + 5 + k, 7], [x - k, y + 5 + k, 7]]))
              : part.add(Manifold.hull([[x, y, 2], [x + 5, y, 2], [x + 5, y + 5, 2], [x, y + 5, 2], [x + 2.5, y + 2.5, 5]]));
        }
      }
      const out = part.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    extra = (name) => {
      const shape = extraShapes(wasm).find((x) => x.name === name)!;
      const out = shape.build().getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    obliqueTube = () => {
      const { Manifold } = wasm;
      const tube = Manifold.cylinder(40, 8, 8, 48).subtract(Manifold.cylinder(44, 6.6, 6.6, 48).translate([0, 0, -2]));
      const cut = tube.intersect(Manifold.cube([60, 60, 30], false).translate([-30, -30, -15]).rotate([30, 0, 0]).translate([0, 0, 20]));
      const out = cut.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
    twistedBar = (slices) => {
      const bar = wasm.Manifold.extrude([[[-7, -7], [7, -7], [7, 7], [-7, 7]]], 30, slices, 90);
      const out = bar.getMesh();
      const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
      for (let i = 0; i < positions.length / 3; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = out.vertProperties[i * out.numProp + k];
      return { positions, indices: new Uint32Array(out.triVerts) };
    };
  }, 60_000);

  it('rounds one cube edge at full length (7981.23 mm³)', () => {
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const edge = edgeBetween(table, cube, [20, 20, 0], [20, 20, 20]);
    const result = bevelMesh(cube, Uint32Array.of(edge), PARAMS, undefined, { taper: 'none' });

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    expect(Math.abs(result.volumeAfter - 7981.23)).toBeLessThan(0.5);
    expect(result.appliedWidth[0]).toBeCloseTo(2, 5);

    // A bevel that ends at a corner runs into the end faces at full radius
    // (the CAD result), so the default rule matches the untapered volume.
    const ended = bevelMesh(cube, Uint32Array.of(edge), PARAMS);
    expect(ended.status).toBe('NoError');
    expect(Math.abs(ended.volumeAfter - 7981.23)).toBeLessThan(0.5);
    expect(Array.from(ended.endTapers!)).toEqual([0, 0]);
  });

  it('returns the mesh untouched when the selection has no usable edge', () => {
    // A flat edge (a triangulation diagonal) has no bevel to make. The empty plan
    // used to enter the narrower retry, accept the next empty result and report a
    // bogus bevel.narrowed at zero applied width.
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    let flat = -1;
    for (let e = 0; e < table.count; e++) {
      if (table.convex[e] === 2 && table.dihedral[e] < 0.5) {
        flat = e;
        break;
      }
    }
    expect(flat).toBeGreaterThanOrEqual(0);

    const result = bevelMesh(cube, Uint32Array.of(flat), { ...PARAMS, width: 1 });
    expect(result.mesh).toBe(cube);
    expect(result.selfIntersections).toBe(0);
    expect(result.crossingsChecked).toBe(false);
    expect(result.warnings.some((w) => w.code === 'bevel.unusable')).toBe(true);
    expect(result.warnings.some((w) => w.code === 'bevel.narrowed')).toBe(false);
  });

  it('attributes bevel-band triangles through the boolean', () => {
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const edge = edgeBetween(table, cube, [20, 20, 0], [20, 20, 20]);
    const result = bevelMesh(cube, Uint32Array.of(edge), PARAMS, undefined, { taper: 'none' });

    const triangles = result.mesh.indices.length / 3;
    const mask = result.bevelFaces;
    expect(mask).toBeDefined();
    expect(mask!.length).toBe(triangles);

    let band = 0;
    for (const value of mask!) band += value;
    expect(band).toBeGreaterThan(0);
    // One edge cannot tint the whole cube; the untouched faces stay unmarked.
    expect(band).toBeLessThan(triangles * 0.5);

    // The tint must follow the vertex count of the returned mesh.
    expect(result.mesh.positions.length).toBeGreaterThan(0);
  });

  it('rounds all 12 cube edges with spherical corners (7786.44 mm³)', () => {
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const all = convexAtLeast(table, 20);
    expect(all.length).toBe(12);

    const result = bevelMesh(cube, all, PARAMS);

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    expect(Math.abs(result.volumeAfter - 7786.44)).toBeLessThan(2);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);
  });

  it('bevels every convex hook candidate at the full requested width', () => {
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    expect(edges.length).toBe(68);

    const result = bevelMesh(hook, edges, HOOK_PARAMS);

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);
    // No tessellation-driven clamp: a 0.1 mm sliver triangle next to a 45 mm
    // edge used to limit it to 0.05 mm.
    for (const width of result.appliedWidth) expect(width).toBeCloseTo(HOOK_PARAMS.width, 5);
    // Every fully selected corner gets a rolling-ball blend, including the
    // irregular plate/hook corner with its 3.3° extra crease.
    expect(result.corners).toBeGreaterThanOrEqual(14);
    // The hand-made Blender reference is 12 788.47 mm³.
    expect(Math.abs(result.volumeAfter - 12788.47)).toBeLessThan(40);
  });

  it('runs the outer hook rim through the plate corner without thinning', () => {
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const result = bevelMesh(hook, convexAtLeast(table, 20), {
      ...HOOK_PARAMS,
      width: 1,
      clampOverlap: true,
    });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);

    // Original vertices of the top outer rim from the plate corner around the
    // bend. Each one is a sharp rim point that a continuous bevel removes.
    const rim = [
      [-32.735, -0.071, 35],
      [-32.712, -3.071, 35],
      [-32.507, -6.228, 35],
      [-31.946, -9.436, 35],
      [-31.022, -12.534, 35],
    ];
    for (const point of rim) expect(nearestVertex(result.mesh, point)).toBeGreaterThan(0.2);
    // The three-way corner is a round blend, not a point: a sphere of radius 1
    // keeps (√3 − 1) ≈ 0.73 mm away from a cube-like corner.
    expect(nearestVertex(result.mesh, [-32.735, -0.071, 35])).toBeGreaterThan(0.5);
  });

  it('bevels every sharp hook edge, inside and outside, at any width', () => {
    const analyzed = loadAnalyzedHook();
    const ids: number[] = [];
    for (let i = 0; i < analyzed.edges.count; i++) {
      if (analyzed.edges.dihedral[i] >= 20 && analyzed.edges.flags[i] & (EDGE_CONVEX | EDGE_CONCAVE)) ids.push(i);
    }
    expect(ids.length).toBe(71);
    for (const width of [0.3, 1, 2]) {
      const result = bevelMesh(analyzed.mesh, Uint32Array.from(ids), {
        ...HOOK_PARAMS,
        width,
        clampOverlap: true,
      });
      expect(result.manifold, "width " + width).toBe(true);
      expect(result.shells, "width " + width).toBe(1);
      expect(result.selfIntersections, "width " + width).toBe(0);
      expect(result.warnings.some((w) => w.code === 'bevel.fillet')).toBe(true);
    }
  });

  it('wraps the rim around an inside fillet at the wall junction', () => {
    const analyzed = loadAnalyzedHook();
    const ids: number[] = [];
    for (let i = 0; i < analyzed.edges.count; i++) {
      if (analyzed.edges.dihedral[i] >= 20 && analyzed.edges.flags[i] & (EDGE_CONVEX | EDGE_CONCAVE)) ids.push(i);
    }
    const result = bevelMesh(analyzed.mesh, Uint32Array.from(ids), { ...HOOK_PARAMS, width: 1, clampOverlap: true });
    expect(result.manifold).toBe(true);
    // The reflex top corner where the plate meets the wall: the fillet fills
    // it and the rim bevel follows the fillet, so no material is left at the
    // old sharp point and nothing sticks up above the cap.
    // With equal fillet and rim radii the rim's ball centre sits behind the
    // old corner, which therefore ends ≈ 0.2 mm below the rounded surface.
    const corner = [12.265, -0.071, 35];
    expect(nearestVertex(result.mesh, corner)).toBeGreaterThan(0.15);
    let maxZ = -Infinity;
    for (let i = 2; i < result.mesh.positions.length; i += 3) maxZ = Math.max(maxZ, result.mesh.positions[i]);
    expect(maxZ).toBeLessThan(35.01);
  });

  it('removes the 1 µm cap step at the wall junction during repair', () => {
    const analyzed = loadAnalyzedHook();
    const { edges } = analyzed;
    // The wall cap sits 0.001 mm above the plate cap. A sliver triangle used
    // to fill the step and read as a 90° concave edge across the flat top.
    for (let i = 0; i < edges.count; i++) {
      if (!(edges.flags[i] & EDGE_CONCAVE) || edges.dihedral[i] < 20) continue;
      const z0 = edges.position[i * 6 + 2];
      const z1 = edges.position[i * 6 + 5];
      const onTop = Math.abs(z0 - 35) < 0.01 && Math.abs(z1 - 35) < 0.01;
      const onBottom = Math.abs(z0) < 0.01 && Math.abs(z1) < 0.01;
      expect(onTop || onBottom).toBe(false);
    }
  });

  it('keeps the bevel band connected across the hook notch', () => {
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    const result = bevelMesh(hook, edges, HOOK_PARAMS);
    const mask = result.bevelFaces;
    expect(mask).toBeDefined();

    const p = result.mesh.positions;
    const idx = result.mesh.indices;
    const center = [12.1, 31.9, 34.8];
    const local = new Set<number>();
    for (let t = 0; t < idx.length / 3; t++) {
      if (mask![t] !== 1) continue;
      for (let k = 0; k < 3; k++) {
        const v = idx[t * 3 + k] * 3;
        if (Math.hypot(p[v] - center[0], p[v + 1] - center[1], p[v + 2] - center[2]) < 2) {
          local.add(t);
          break;
        }
      }
    }
    // The bend chain, the short V and the long vertical edge all meet here.
    expect(local.size).toBeGreaterThan(50);

    const edgesOf = new Map<string, number[]>();
    for (const t of local) {
      for (let k = 0; k < 3; k++) {
        const a = idx[t * 3 + k];
        const b = idx[t * 3 + ((k + 1) % 3)];
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const list = edgesOf.get(key);
        if (list) list.push(t);
        else edgesOf.set(key, [t]);
      }
    }
    const adj = new Map<number, number[]>();
    for (const list of edgesOf.values()) {
      if (list.length < 2) continue;
      for (const a of list) {
        for (const b of list) {
          if (a === b) continue;
          const next = adj.get(a);
          if (next) next.push(b);
          else adj.set(a, [b]);
        }
      }
    }
    const seen = new Set<number>();
    let components = 0;
    for (const start of local) {
      if (seen.has(start)) continue;
      components++;
      const stack = [start];
      seen.add(start);
      while (stack.length > 0) {
        const t = stack.pop()!;
        for (const next of adj.get(t) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            stack.push(next);
          }
        }
      }
    }
    expect(components).toBe(1);
  });

  it('bevels a chain of four short edges continuously without dropping a segment', () => {
    const mesh = segmentedBoxMesh();
    const table = buildTestEdgeTable(mesh);
    const chain: number[] = [];
    for (let e = 0; e < table.count; e++) {
      const a = table.v[e * 2];
      const b = table.v[e * 2 + 1];
      if (
        Math.abs(mesh.positions[a * 3 + 1] - 20) < 1e-6 &&
        Math.abs(mesh.positions[b * 3 + 1] - 20) < 1e-6 &&
        Math.abs(mesh.positions[a * 3 + 2] - 20) < 1e-6 &&
        Math.abs(mesh.positions[b * 3 + 2] - 20) < 1e-6 &&
        table.dihedral[e] > 20
      ) {
        chain.push(e);
      }
    }
    // Four 5 mm segments; each is shorter than 4 × width = 8 mm.
    expect(chain.length).toBe(4);

    const result = bevelMesh(mesh, Uint32Array.from(chain), PARAMS, undefined, { taper: 'none' });

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    for (const width of result.appliedWidth) expect(width).toBeCloseTo(2, 5);
    // A continuous 20 mm bevel removes the same material as one long edge; a
    // chain with gaps would remove less and leave the sharp line in place.
    expect(Math.abs(volumeOf(result.mesh) - 7981.23)).toBeLessThan(0.5);

    for (let i = 0; i < result.mesh.positions.length; i += 3) {
      const x = result.mesh.positions[i];
      const y = result.mesh.positions[i + 1];
      const z = result.mesh.positions[i + 2];
      if (x > 1e-3 && x < 20 - 1e-3) {
        expect(Math.abs(y - 20) < 1e-3 && Math.abs(z - 20) < 1e-3).toBe(false);
      }
    }
  });

  it('joins two 90° bevels at a corner instead of tapering to a sharp ridge', () => {
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const e1 = edgeBetween(table, cube, [20, 20, 20], [0, 20, 20]);
    const e2 = edgeBetween(table, cube, [20, 20, 20], [20, 0, 20]);

    const result = bevelMesh(cube, Uint32Array.of(e1, e2), PARAMS);

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);

    // With the old per-edge taper both sweeps vanished at the shared vertex and
    // that sharp corner survived. A joined bevel removes it.
    expect(nearestVertex(result.mesh, [20, 20, 20])).toBeGreaterThan(0.5);
    let onRim = 0;
    for (let i = 0; i < result.mesh.positions.length; i += 3) {
      const x = result.mesh.positions[i];
      const y = result.mesh.positions[i + 1];
      const z = result.mesh.positions[i + 2];
      if (x > 0.5 && x < 19.5 && Math.abs(y - 20) < 1e-3 && Math.abs(z - 20) < 1e-3) onRim++;
      if (y > 0.5 && y < 19.5 && Math.abs(x - 20) < 1e-3 && Math.abs(z - 20) < 1e-3) onRim++;
    }
    expect(onRim).toBe(0);
  });

  it('adds the analytic fillet volume on a concave 90° edge', () => {
    const mesh = lPrismMesh();
    const table = buildTestEdgeTable(mesh);
    let concave = -1;
    for (let e = 0; e < table.count; e++) {
      if (table.convex[e] === 0) concave = e;
    }
    expect(concave).toBeGreaterThanOrEqual(0);

    const baseVolume = volumeOf(mesh);
    expect(baseVolume).toBeCloseTo(270, 6);
    const result = bevelMesh(
      mesh,
      Uint32Array.of(concave),
      { ...PARAMS, width: 1, segments: 8 },
      undefined,
      { taper: 'none' },
    );

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.shells).toBe(1);
    expect(result.warnings.some((w) => w.code === 'bevel.fillet')).toBe(true);
    expect(result.volumeAfter).toBeGreaterThan(result.volumeBefore);

    // r²(1 − π/4)·L = 2.146 mm³; the 8-chord arc approximates the quarter
    // circle from the material side, so the fill is ~2.3 % larger.
    const analytic = 1 * (1 - Math.PI / 4) * 10;
    const added = volumeOf(result.mesh) - baseVolume;
    expect(Math.abs(added - analytic)).toBeLessThan(analytic * 0.05);
  });

  it('marks added concave fillet faces in bevelFaces', () => {
    const mesh = lPrismMesh();
    const table = buildTestEdgeTable(mesh);
    let concave = -1;
    for (let e = 0; e < table.count; e++) {
      if (table.convex[e] === 0) concave = e;
    }
    const result = bevelMesh(
      mesh,
      Uint32Array.of(concave),
      { ...PARAMS, width: 1, segments: 8 },
      undefined,
      { taper: 'none' },
    );

    const triangles = result.mesh.indices.length / 3;
    const mask = result.bevelFaces;
    expect(mask).toBeDefined();
    expect(mask!.length).toBe(triangles);

    let band = 0;
    let base = 0;
    for (let t = 0; t < triangles; t++) {
      const a = result.mesh.indices[t * 3] * 3;
      const b = result.mesh.indices[t * 3 + 1] * 3;
      const c = result.mesh.indices[t * 3 + 2] * 3;
      const x = (result.mesh.positions[a] + result.mesh.positions[b] + result.mesh.positions[c]) / 3;
      const y =
        (result.mesh.positions[a + 1] + result.mesh.positions[b + 1] + result.mesh.positions[c + 1]) /
        3;
      if (mask![t] === 1) {
        band++;
        // The added fillet lives in the 1 mm × 1 mm corner at (3,3).
        expect(Math.hypot(x - 3, y - 3)).toBeLessThan(1.5);
      } else {
        base++;
      }
    }
    expect(band).toBeGreaterThan(0);
    expect(base).toBeGreaterThan(0);
  });

  it('mitres two rims at an inside corner without a spike', () => {
    // L-shaped prism: the top rims of the two inner walls meet at the reflex
    // corner (3, 3, 10). The inside vertical edge stays unselected. Each wall
    // is two triangles, so the wall the other rim runs along must still be
    // recognised as that rim's face, not as an end face that cuts this rim.
    const mesh = lPrismMesh();
    const table = buildTestEdgeTable(mesh);
    const rims = [
      edgeBetween(table, mesh, [6, 3, 10], [3, 3, 10]),
      edgeBetween(table, mesh, [3, 3, 10], [3, 6, 10]),
    ];
    const result = bevelMesh(mesh, Uint32Array.from(rims), { ...PARAMS, width: 1 });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    // A clean miter removes the corner point; the old flat end cuts left it
    // standing as a spike between the two fillets.
    expect(nearestVertex(result.mesh, [3, 3, 10])).toBeGreaterThan(0.3);
  });

  it('limits one edge without shrinking the rest of the selection', () => {
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const all = convexAtLeast(table, 20);
    const limits = new Float32Array(table.count).fill(10);
    limits[all[0]] = 1; // only this edge is narrow

    const result = bevelMesh(cube, all, { ...PARAMS, width: 1.5, clampOverlap: true }, limits);
    expect(result.manifold).toBe(true);
    expect(result.appliedWidth[0]).toBeCloseTo(0.98, 5);
    const a = table.v[all[0] * 2];
    const b = table.v[all[0] * 2 + 1];
    for (let i = 1; i < all.length; i++) {
      const ends = [result.endWidths![i * 2], result.endWidths![i * 2 + 1]];
      const touches = [a, b].includes(table.v[all[i] * 2]) || [a, b].includes(table.v[all[i] * 2 + 1]);
      if (touches) {
        // a neighbour ramps from the narrow corner back up to the full width
        expect(Math.min(...ends)).toBeCloseTo(0.98, 5);
        expect(Math.max(...ends)).toBeCloseTo(1.5, 5);
      } else {
        expect(result.appliedWidth[i]).toBeCloseTo(1.5, 5);
      }
    }
  });

  it('bridges a 0.02 mm step in a rim instead of interrupting the bevel', () => {
    // 20 × 10 profile whose front face jogs out by 0.02 mm halfway along
    const mesh = extrudeProfile(
      [
        [0, 0],
        [10, 0],
        [10, -0.02],
        [20, -0.02],
        [20, 10],
        [0, 10],
      ],
      10,
    );
    const table = buildTestEdgeTable(mesh);
    const p = mesh.positions;
    const rim: number[] = [];
    for (let e = 0; e < table.count; e++) {
      const pa = table.v[e * 2] * 3;
      const pb = table.v[e * 2 + 1] * 3;
      if (p[pa + 2] === 10 && p[pb + 2] === 10 && p[pa + 1] <= 0 && p[pb + 1] <= 0 && table.dihedral[e] > 20) {
        rim.push(e);
      }
    }
    expect(rim.length).toBe(3);
    const result = bevelMesh(mesh, Uint32Array.from(rim), { ...PARAMS, width: 1, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.code === 'bevel.short')).toBe(true);
    // no sharp rim point survives along the front top edge
    const q = result.mesh.positions;
    for (let i = 0; i < q.length; i += 3) {
      if (q[i] > 0.5 && q[i] < 19.5 && Math.abs(q[i + 2] - 10) < 1e-3) expect(q[i + 1]).toBeGreaterThan(0.5);
    }
  });

  it('fades a chain that stops in the middle of a crease', () => {
    const mesh = segmentedBoxMesh();
    const table = buildTestEdgeTable(mesh);
    const p = mesh.positions;
    const chain: { e: number; x: number }[] = [];
    for (let e = 0; e < table.count; e++) {
      const a = table.v[e * 2] * 3;
      const b = table.v[e * 2 + 1] * 3;
      if (
        Math.abs(p[a + 1] - 20) < 1e-6 &&
        Math.abs(p[b + 1] - 20) < 1e-6 &&
        Math.abs(p[a + 2] - 20) < 1e-6 &&
        Math.abs(p[b + 2] - 20) < 1e-6 &&
        table.dihedral[e] > 20
      ) {
        chain.push({ e, x: (p[a] + p[b]) / 2 });
      }
    }
    chain.sort((u, v) => u.x - v.x);
    const result = bevelMesh(mesh, Uint32Array.of(chain[1].e, chain[2].e), { ...PARAMS, width: 1 });
    expect(result.manifold).toBe(true);
    // the outer ends fade out (the crease goes on unselected); the joint does not
    expect(Array.from(result.endTapers!).filter((t) => t === 1).length).toBe(2);
  });

  it('blends a concave three-face corner with an inside sphere', () => {
    const mesh = notchedCubeMesh();
    const table = buildTestEdgeTable(mesh);
    const concave: number[] = [];
    for (let e = 0; e < table.count; e++) if (table.convex[e] === 0) concave.push(e);
    expect(concave.length).toBe(3);

    const result = bevelMesh(mesh, Uint32Array.from(concave), { ...PARAMS, width: 2 });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.corners).toBe(1);
    expect(result.volumeAfter).toBeGreaterThan(result.volumeBefore);
    // the inside corner point is buried under the fillet
    expect(nearestVertex(result.mesh, [10, 10, 10])).toBeGreaterThan(0.5);
  });

  it('bevels every edge of a notched cube, mixing inside and outside', () => {
    const mesh = notchedCubeMesh();
    const table = buildTestEdgeTable(mesh);
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) if (table.convex[e] === 0 || table.convex[e] === 1) sharp.push(e);
    for (const width of [0.5, 2]) {
      const result = bevelMesh(mesh, Uint32Array.from(sharp), { ...PARAMS, width, clampOverlap: true });
      expect(result.manifold, 'width ' + width).toBe(true);
      expect(result.shells, 'width ' + width).toBe(1);
      expect(result.selfIntersections, 'width ' + width).toBe(0);
    }
  });

  it('is deterministic', () => {
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);

    const a = bevelMesh(hook, edges, HOOK_PARAMS);
    const b = bevelMesh(hook, edges, HOOK_PARAMS);

    expect(b.meta.triangles).toBe(a.meta.triangles);
    expect(b.volumeAfter).toBe(a.volumeAfter);
    expect(b.mesh.indices).toEqual(a.mesh.indices);
    expect(b.mesh.positions).toEqual(a.mesh.positions);
  });

  it(`bevels the hook within ${HOOK_BUDGET_MS} ms after init`, () => {
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);

    bevelMesh(hook, edges, HOOK_PARAMS); // warm the wasm/JIT path
    const start = performance.now();
    const result = bevelMesh(hook, edges, HOOK_PARAMS);
    const ms = performance.now() - start;
    if (process.env.VERBOSE) console.log(`[bevel] hook 77 edges: ${ms.toFixed(1)} ms`, result.timings);

    expect(result.status).toBe('NoError');
    expect(ms, `hook bevel took ${ms.toFixed(1)} ms`).toBeLessThan(HOOK_BUDGET_MS);
  });

  it('trims each end of a long chain only near that end (hook, 2.5 mm)', () => {
    // The rim chain wraps around the rounded end of the hook. Its tail trim used
    // to act in a cube that grows with the width and, at 2.5 mm, reached the
    // chain's head and deleted cutter there, leaving base surface in the band.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const result = bevelMesh(hook, convexAtLeast(table, 20), { ...HOOK_PARAMS, width: 2.5 });
    expect(result.manifold).toBe(true);
    expect(
      baseTrianglesWhere(result, (p) => p[0] <= -29.5 && p[1] <= -3.0 && p[1] >= -6.3 && p[2] >= 32.4),
    ).toBe(0);
  });

  it('meets sweeps and blends cleanly on a model that is not axis-aligned', () => {
    // Blend spheres were laid out along the world axes while every sweep lays
    // its arc along its own faces, so a turned cube got ~1 500 triangles, most of
    // them slivers where the two met. Aligned, the same cube is 308 triangles.
    const cube = rotatedCubeMesh(17);
    const table = buildTestEdgeTable(cube);
    const edges = convexAtLeast(table, 20);
    expect(edges.length).toBe(12);
    const result = bevelMesh(cube, edges, PARAMS);

    expect(result.status).toBe('NoError');
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(Math.abs(result.volumeAfter - 7786.44)).toBeLessThan(0.5);
    expect(result.mesh.indices.length / 3).toBeLessThan(750);

    // Every vertex lies on the ideal rolling-ball surface (distance r from the
    // inner cube) to within the chord sag of a four-segment arc, ~2 % of r.
    const a = (-17 * Math.PI) / 180;
    const k = [1, 2, 3].map((x) => x / Math.hypot(1, 2, 3));
    const turn = (p: number[]) => {
      const kv = k[0] * p[0] + k[1] * p[1] + k[2] * p[2];
      const cr = [k[1] * p[2] - k[2] * p[1], k[2] * p[0] - k[0] * p[2], k[0] * p[1] - k[1] * p[0]];
      return [0, 1, 2].map((j) => p[j] * Math.cos(a) + cr[j] * Math.sin(a) + k[j] * kv * (1 - Math.cos(a)));
    };
    const r = PARAMS.width;
    const pos = result.mesh.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const q = turn([pos[i], pos[i + 1], pos[i + 2]]);
      const inner = q.map((x) => Math.min(Math.max(x, r), 20 - r));
      const d = Math.hypot(q[0] - inner[0], q[1] - inner[1], q[2] - inner[2]);
      if (d < 1e-6) continue;
      expect(Math.abs(d - r)).toBeLessThan(0.04 * r);
    }
  });

  it('turns a reflex corner on a circle instead of a mitre ridge', () => {
    // Two beveled rims meet over the L-prism's inside edge at (3, 3). The rolling
    // ball goes round that edge on a circle of radius r, so the bevel's footprint
    // on the top face is a quarter disc about it. A mitre would end the footprint
    // in a square corner, whose nearest vertices are ~1.41 r away.
    const prism = lPrismMesh();
    const table = buildTestEdgeTable(prism);
    const a = edgeBetween(table, prism, [3, 3, 10], [6, 3, 10]);
    const b = edgeBetween(table, prism, [3, 3, 10], [3, 6, 10]);
    const r = 1;
    const result = bevelMesh(prism, Uint32Array.of(a, b), { ...PARAMS, width: r });

    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);

    let nearest = Infinity;
    const pos = result.mesh.positions;
    for (let i = 0; i < pos.length; i += 3) {
      if (Math.abs(pos[i + 2] - 10) > 1e-3 || pos[i] >= 3 || pos[i + 1] >= 3) continue;
      const dx = 3 - pos[i];
      const dy = 3 - pos[i + 1];
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      if (Math.abs(angle - 45) > 10) continue;
      nearest = Math.min(nearest, Math.abs(Math.hypot(dx, dy) - r));
    }
    expect(nearest).toBeLessThan(0.08 * r);
  });

  it('rounds a partial corner into the unselected edge without breaking the solid', () => {
    // Two edges of a corner are selected, the third is not. Mitred, the two
    // rounded rims meet in a ridge; blended, the rounding runs out along the
    // third edge. Checked on a turned cube too, so no face is axis-aligned.
    for (const degrees of [0, 23]) {
      const cube = degrees === 0 ? cubeMesh(20) : rotatedCubeMesh(degrees);
      const table = buildTestEdgeTable(cube);
      const incident = new Map<number, number[]>();
      for (const e of convexAtLeast(table, 20)) {
        for (const v of [table.v[e * 2], table.v[e * 2 + 1]]) incident.set(v, [...(incident.get(v) ?? []), e]);
      }
      const corner = [...incident.values()].find((edges) => edges.length === 3)!;
      const result = bevelMesh(cube, Uint32Array.from(corner.slice(0, 2)), PARAMS);

      expect(result.status).toBe('NoError');
      expect(result.manifold).toBe(true);
      expect(result.selfIntersections).toBe(0);
      expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);
      expect(result.volumeAfter).toBeLessThan(8000);
      expect(result.volumeAfter).toBeGreaterThan(7800);
    }
  });

  it('runs a groove out through an end wall without leaving a skin of the wall (hook)', () => {
    // The hook's top rim edge ends on the arm's left wall. A cutter that stops
    // exactly in the wall's plane leaves the two faces coplanar, and the boolean
    // then kept a flat triangle of the wall across the groove's end, reaching
    // out to the original corner vertex.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const corner = vertexNear(hook, [-32.74, -0.07, 35]);
    const other = vertexNear(hook, [12.27, -0.07, 35]);
    const edge = edgeBetween(table, hook, corner, other);
    for (const width of [1.5, 2]) {
      const result = bevelMesh(hook, Uint32Array.of(edge), { ...HOOK_PARAMS, width });
      expect(result.manifold).toBe(true);
      expect(result.selfIntersections).toBe(0);
      expect(nearestVertex(result.mesh, corner)).toBeGreaterThan(0.05);
    }
  });

  it('keeps a blend and the sweep it meets the same size when the clamp ramps the radius (hook)', () => {
    // Auto-limit lets the radius grow along an edge from a narrow node. The sweep
    // used to be cut at the blend's ring plane with the radius it had reached by
    // then, larger than the blend's, so the two met in a flat step across the
    // corner. It now starts at that plane with the blend's own radius.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const top = vertexNear(hook, [-32.74, -0.07, 35]);
    const edges = [
      edgeBetween(table, hook, top, vertexNear(hook, [-32.74, -0.07, 0])),
      edgeBetween(table, hook, top, vertexNear(hook, [-32.71, -3.07, 35])),
      edgeBetween(table, hook, top, vertexNear(hook, [12.27, -0.07, 35])),
    ];
    const result = bevelMesh(hook, Uint32Array.from(edges), { ...HOOK_PARAMS, width: 2, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);

    // a flat face across the corner, facing along the edge that leaves it
    const { positions: p, indices } = result.mesh;
    let steps = 0;
    for (let t = 0; t < indices.length / 3; t++) {
      const v = [0, 1, 2].map((k) => [p[indices[t * 3 + k] * 3], p[indices[t * 3 + k] * 3 + 1], p[indices[t * 3 + k] * 3 + 2]]);
      const u = [v[1][0] - v[0][0], v[1][1] - v[0][1], v[1][2] - v[0][2]];
      const w = [v[2][0] - v[0][0], v[2][1] - v[0][1], v[2][2] - v[0][2]];
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const area = Math.hypot(n[0], n[1], n[2]) / 2;
      if (area < 0.005 || Math.abs(n[1]) / (2 * area) < 0.99) continue;
      const c = [0, 1, 2].map((k) => (v[0][k] + v[1][k] + v[2][k]) / 3);
      if (c[0] > -31.2 || c[0] < -33 || c[1] > -0.5 || c[1] < -3 || c[2] < 33) continue;
      steps++;
    }
    expect(steps).toBe(0);
  });

  it('bevels a closed rim loop (a faceted circle) over its whole length', () => {
    // A circle cut into 48 facets is one closed chain. Built as an open chain
    // with its two ends trimmed against each other, its long extension stubs cut
    // most of the cutter away once the width passed ~1 mm and the rim was barely
    // beveled. By Pappus, one rim removes 2π(ρ − 0.223 r)·(1 − π/4) r².
    const cylinder = extrudeProfile(
      Array.from({ length: 48 }, (_, i) => [10 * Math.cos((2 * Math.PI * i) / 48), 10 * Math.sin((2 * Math.PI * i) / 48)]),
      20,
    );
    const table = buildTestEdgeTable(cylinder);
    const edges = convexAtLeast(table, 20);
    expect(edges.length).toBe(96);
    for (const r of [0.8, 2, 4]) {
      const result = bevelMesh(cylinder, edges, { ...PARAMS, width: r, clampOverlap: true });
      expect(result.status).toBe('NoError');
      expect(result.manifold, `r=${r}`).toBe(true);
      expect(result.selfIntersections, `r=${r}`).toBe(0);
      const removed = result.volumeBefore - result.volumeAfter;
      const expected = 2 * 2 * Math.PI * (10 - 0.223 * r) * (1 - Math.PI / 4) * r * r;
      expect(removed / expected, `r=${r}`).toBeGreaterThan(0.95);
      expect(removed / expected, `r=${r}`).toBeLessThan(1.15);
      expect(result.mesh.indices.length / 3).toBeLessThan(1500);
    }
  });

  it('rounds the apex of a sharp spike (blend frame far from the corner)', () => {
    // 8 × 8 base, 40 mm tall: the ball touching the four faces sits ~7 radii
    // below the tip, outside the search box the blend used to allow, so the apex
    // got no blend and the four sweeps crossed there.
    const spike = pyramidMesh(4, 8, 40);
    const table = buildTestEdgeTable(spike);
    const edges = convexAtLeast(table, 20);
    expect(edges.length).toBe(8);
    for (const width of [0.5, 1]) {
      const result = bevelMesh(spike, edges, { ...PARAMS, width, clampOverlap: false });
      expect(result.manifold, `width ${width}`).toBe(true);
      expect(result.selfIntersections, `width ${width}`).toBe(0);
      expect(result.warnings.some((w) => w.code === 'bevel.corner')).toBe(false);
      expect(nearestVertex(result.mesh, [0, 0, 40])).toBeGreaterThan(0.5);
    }
  });

  it('gives every edge at a corner its ring plane, also where the ball centres do not meet in one point (cuboctahedron)', () => {
    // Vertex (8, 8, 0) of a cuboctahedron: two squares and two triangles around it. The
    // four offset planes do not meet in one point (the triangles' normals lean 35° from the
    // vertex axis, the squares' 45°), so the ball centres form a ridge between two points,
    // and each edge's line of centres ends at the one that lies on both its faces. With one
    // apex only, the fourth edge had no ring plane and its sweep stopped a hair short of the
    // blend, a slab of the corner left standing.
    const sq = Math.SQRT1_2;
    const tri = 1 / Math.sqrt(3);
    const planes = [
      { n: [1, 0, 0] as [number, number, number], d: 8 },
      { n: [0, 1, 0] as [number, number, number], d: 8 },
      { n: [tri, tri, tri] as [number, number, number], d: 16 * tri },
      { n: [tri, tri, -tri] as [number, number, number], d: 16 * tri },
    ];
    const node: [number, number, number] = [8, 8, 0];
    const frame = blendFrame(planes, node, 1.75, false)!;
    expect(frame).not.toBeNull();
    const along = ([[0, -sq, sq], [0, -sq, -sq], [-sq, 0, sq], [-sq, 0, -sq]] as [number, number, number][]).map((d) => ringAlong(frame, node, d));
    for (const offset of along) {
      expect(offset).not.toBeNull();
      expect(offset!).toBeGreaterThan(0);
      expect(offset!).toBeCloseTo(along[0]!, 6);
    }
    // two distinct apexes: the ridge
    const distinct = frame.rings.filter((r, i) => frame.rings.findIndex((o) => Math.hypot(o[0] - r[0], o[1] - r[1], o[2] - r[2]) < 1e-6) === i);
    expect(distinct.length).toBe(2);
  });

  it('gives no ring point more than a ridge-length from the apex (nearly parallel faces, as on a twisted bar)', () => {
    // Two faces 3° apart whose offset planes meet 4.1 radii from the corner: a K vertex that is
    // not a ridge end. A ring plane there is a blend cell reaching far from the corner, and the
    // twisted bar's 166-edge selection had a lump of the result 0.064 mm off its surface.
    const t = (3 * Math.PI) / 180;
    const planes = [
      { n: [1, 0, 0] as [number, number, number], d: 0 },
      { n: [0, 1, 0] as [number, number, number], d: 0 },
      { n: [0, 0, 1] as [number, number, number], d: 0 },
      { n: [-Math.sin(t), 0, Math.cos(t)] as [number, number, number], d: 0.27 },
    ];
    const frame = blendFrame(planes, [0, 0, 0], 1, false)!;
    expect(frame).not.toBeNull();
    for (const ring of frame.rings) expect(Math.hypot(ring[0] - frame.apex[0], ring[1] - frame.apex[1], ring[2] - frame.apex[2])).toBeLessThanOrEqual(4 + 1e-9);
  });

  it('follows the rolling ball over every corner of a convex polyhedron, at the default 4 segments (truncated cube, cuboctahedron, rhombic dodecahedron, bipyramid, antiprism)', () => {
    // At a vertex of a truncated cube the 90° edge between two octagons ends on the triangle
    // that cuts the corner off, and the ball touching all three faces lies 0.27 radii past the
    // end of that edge. Its ring plane is behind the node, the sweep was mitre-joined at the
    // node and stopped 0.36 mm short of the blend, and a thorn of the corner stood at every
    // vertex (up to 0.7 mm, 41 % of the radius, off the ball's surface; the same at the
    // vertices of a cuboctahedron and an antiprism). Where four or more faces meet, the blend's
    // sphere is bent onto three of their normals only: the fourth face's tangent point and the
    // arcs of the edges outside those three fell between its vertices, a ledge of a tenth of a
    // radius (rhombic dodecahedron 11 %, bipyramid 9 %, cuboctahedron 10 %).
    const k = Math.SQRT2 - 1;
    const perms = (a: number, b: number, c: number): number[][] => {
      const out = new Map<string, number[]>();
      for (const t of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]])
        for (const sa of [-1, 1]) for (const sb of [-1, 1]) for (const sc of [-1, 1]) out.set([sa * t[0], sb * t[1], sc * t[2]].join(','), [sa * t[0], sb * t[1], sc * t[2]]);
      return [...out.values()];
    };
    const ring = (n: number, z: number, turn: number): number[][] =>
      Array.from({ length: n }, (_, i) => [10 * Math.cos(((i + turn) * 2 * Math.PI) / n), 10 * Math.sin(((i + turn) * 2 * Math.PI) / n), z]);
    const cases: [string, number[][], number][] = [
      ['truncated cube', perms(k * 10, 10, 10), 1.75],
      ['cuboctahedron', perms(8, 8, 0), 1.75],
      ['rhombic dodecahedron', [...perms(6, 6, 6), [12, 0, 0], [-12, 0, 0], [0, 12, 0], [0, -12, 0], [0, 0, 12], [0, 0, -12]], 1.75],
      ['bipyramid', [...ring(6, 0, 0), [0, 0, 14], [0, 0, -14]], 1.4],
      ['antiprism', [...ring(8, 0, 0), ...ring(8, 8, 0.5)], 1.4],
    ];
    for (const [name, points, width] of cases) {
      const mesh = hullOf(points);
      const table = buildTestEdgeTable(mesh);
      const edges = convexAtLeast(table, 20);
      const result = bevelMesh(mesh, edges, { ...PARAMS, width, segments: 4, clampOverlap: false });
      expect(result.manifold, name).toBe(true);
      expect(result.selfIntersections, name).toBe(0);
      const radius = Math.max(...Array.from(result.appliedWidth));
      expect(radius, name).toBeCloseTo(width, 2);
      expect(rollingBallDeviation(mesh, result.mesh, radius), name).toBeLessThan(0.05 * radius);
    }
  });

  it('leaves no loose fragment of the part floating in the result (a twisted bar, some of its creases selected)', () => {
    // The faces of a twisted bar are warped quads, two triangles each, so every slice has creases
    // of 20° and more between them. Bevelling a share of them (inside and outside) leaves thin
    // laminae and lumps of the part between the cutters, detached: five shells of a bar, four of
    // them a thousandth of a cubic millimetre, which went into the file as they were.
    const bar = twistedBar(6);
    const table = buildTestEdgeTable(bar);
    const sharp = Array.from({ length: table.count }, (_, e) => e).filter((e) => table.dihedral[e] >= 20 && table.convex[e] !== 2);
    const chosen = Uint32Array.from(sharp.filter((_, i) => i % 5 < 2));
    for (const width of [0.7, 1.4]) {
      const result = bevelMesh(bar, chosen, { ...PARAMS, width, clampOverlap: true });
      expect(result.manifold, `width ${width}`).toBe(true);
      expect(result.shells, `width ${width}`).toBe(1);
      expect(result.warnings.some((w) => w.code === 'bevel.shells'), `width ${width}`).toBe(false);
    }
  });

  it('does not run a sweep on past a corner where a rim carries on through it (a thin tube cut at 30°)', () => {
    // Each rim node of the tube is a corner of three selected edges: the flat end, the slanted
    // cut and the wall, with a 30° crease. The ball centre lies 0.5 to 0.75 radii behind the
    // node, and the rim turns only 25° there: extending the sweeps on past it ran each along
    // the path of the next, and eight of them left 139 slivers and a crossing in a 1.4 mm wall
    // that no retry cleared (export blocked). The mitre it had before is what the corner wants.
    // as the app takes a file in: written as an STL, parsed, repaired and analysed
    const part = analyzeParsedStl(parseStl(meshToStl(obliqueTube()), 1e-4), 'tube');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & EDGE_CONVEX) edges.push(e);
    expect(edges.length).toBe(200);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width: 0.07, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
  });

  it('leaves no triangle of no area, however narrow the bevel (a living hinge, 0.02 mm on a 0.4 mm web)', () => {
    // The strip of a 0.02 mm bevel is made of triangles a millimetre or less wide, as thin as the
    // limits of the sliver cleanup, which took the bevel off with them and was refused; the four
    // triangles of no area the cuts left (corners in a line, where the boolean closed a T-junction)
    // stayed. The limits now shrink with the bevel and the zero-area triangles are merged away.
    const part = analyzeParsedStl(parseStl(meshToStl(livingHinge()), 1e-4), 'hinge');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & EDGE_CONVEX) edges.push(e);
    expect(edges.length).toBe(32);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width: 0.02, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    const { positions: p, indices: idx } = result.mesh;
    let flat = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => idx[t + k] * 3);
      const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      if (Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) < 1e-9) flat++;
    }
    expect(flat).toBe(0);
  });

  it('does not read the wall of a crevice thinner than the test distance as facing into the part (a 1.8 µm slit)', () => {
    // The test point 2 µm in front of a triangle on the wall of a slit 1.8 µm wide is inside the
    // opposite wall: where a rod sunk into a plate meets it the rod's facet is 1.8 µm above the plate.
    const block = slitBlock();
    expect(countInsideFacing(block, 6000)).toBe(0);
    expect(countInsideFacingFast(block)).toBe(0);
  });

  it('leaves a rod sunk 0.02 mm into a plate bevelled sound where its rim meets the plate, narrowing only the edges there (12 segments, 0.1 mm, no global fallback)', { timeout: 60_000 }, () => {
    // The rod's end rim leaves the plate's end edge at 5.6°: two convex edges at that angle make
    // strips that overlap for a couple of millimetres, and the boolean leaves slivers that cross
    // (37 crossing pairs). Only the edges near them are narrowed, whatever `narrowing` says.
    const part = analyzeParsedStl(parseStl(meshToStl(rodOnPlate(0.02)), 1e-4), 'rod');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & EDGE_CONVEX) edges.push(e);
    expect(edges.length).toBe(78);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width: 0.1, segments: 12, profile: 0.75, clampOverlap: true }, undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.code === 'bevel.insideFacing')).toBe(false);
    const narrowed = result.warnings.find((w) => w.code === 'bevel.narrowed');
    expect(narrowed?.message).toContain('around it');
    // most of the bevel keeps its width
    const full = Array.from(result.appliedWidth).filter((w) => w > 0.0999).length;
    expect(full).toBeGreaterThan(50);
  });

  it.each([
    // width, segments, profile, whether the analyzer's limits are given: three of the stress seeds (`SET=extra`,
    // which does not give them) that failed
    [1.2, 1, 0, true],
    [0.8, 4, 0.25, true],
    [1.2, 1, 0, false],
  ])('does not count the sheet a tangent contact leaves as facing into the part (rod resting on a plate, all convex edges, %s mm, %s segments, profile %s, limits %s)', (width, segments, profile, limits) => {
    // Where the rod's end rim touches the plate's end edge at a point, the bevels of the two all but coincide
    // there: a skin 6 µm thick next to a gap of 2 µm, or one 8 to 22 µm thick over open air, one to three
    // triangles a third of a millimetre across which the test took for inward-facing at every ray direction.
    // They have no volume; a nozzle is 400 µm.
    const part = analyzeParsedStl(parseStl(meshToStl(rodOnPlate(0)), 1e-4), 'rod');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & EDGE_CONVEX) edges.push(e);
    expect(edges.length).toBe(77);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width, segments, profile, clampOverlap: true }, limits ? part.edges.maxWidth : undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.code === 'bevel.insideFacing')).toBe(false);
    expect(countInsideFacing(result.mesh, 6000)).toBe(0);
    expect(countInsideFacingFast(result.mesh)).toBe(0);
  });

  it('gives the whole rim of a sliced cylinder one width, not a notch where a triangulation diagonal passes (35° cut, 1.05 mm)', () => {
    // The analyzer's per-edge limit was half the distance to the nearest other edge's midpoint, and
    // the midpoint of a 3 mm diagonal across the cut face lay 0.12 mm from one rim edge: 0.059 mm
    // for that edge against 0.49 for its neighbours, and the planner ramped between them, a step
    // of 0.2 mm in the bevel. A diagonal of a flat face is no obstacle.
    const part = analyzeParsedStl(parseStl(meshToStl(slicedCylinder()), 1e-4), 'sliced');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & EDGE_CONVEX) edges.push(e);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width: 1.05, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    const rim: number[] = [];
    edges.forEach((e, i) => {
      const z = (part.edges.position[e * 6 + 2] + part.edges.position[e * 6 + 5]) / 2;
      if (z > 10 && result.appliedWidth[i] > 0) rim.push(result.appliedWidth[i]);
    });
    expect(rim.length).toBe(64);
    expect(Math.min(...rim)).toBeGreaterThan(0.7 * Math.max(...rim)); // it varies smoothly with the cut (0.48 to 0.58); the notch was a tenth
  });

  it('leaves no sheet or slit where four outside and four inside edges meet (a stella octangula, every edge, 1.4 mm)', () => {
    // The inner vertices of the star have four ridges and four valleys. The outside cuts are
    // subtracted last, so near such a vertex they bit the inside fillets, which were left as slits and
    // blades 0.08 mm thick (162 triangles, 32 mm²). The fillets now fade out 2 radii short of it.
    const tip = (s: number) => [[10, 10, 10], [10, -10, -10], [-10, 10, -10], [-10, -10, 10]].map((v) => v.map((x) => x * s));
    const star = unionMeshes(hullOf(tip(1)), hullOf(tip(-1)));
    const table = buildTestEdgeTable(star);
    const edges = Uint32Array.from(Array.from({ length: table.count }, (_, e) => e).filter((e) => table.dihedral[e] >= 20 && table.convex[e] !== 2));
    expect(edges.length).toBe(36);
    const result = bevelMesh(star, edges, { ...PARAMS, width: 1.4, segments: 4, clampOverlap: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(thinSheetArea(result.mesh, 0.3)).toBe(0);
  });

  it.each([
    // width, the most area (mm²) with under a fifth of the width of solid behind it; the guard that dropped the setback
    // for a short edge left 23.6, 46.3 and 85 of it (thorns and fins along the ridges, blocks standing in the pits)
    [0.8, 19],
    [1.08, 33],
    [1.5, 60],
  ])('fades the inside fillets out before every vertex of a field of pits, however wide the bevel (3 x 3 pits, %s mm)', (width, most) => {
    // Two edges meeting at each grid vertex are 4.6 mm long and the setback is 2 radii: from a radius of
    // 0.74 mm it was more than the 0.4 of the edge the setback was allowed, and was dropped altogether, so
    // the outside cuts bit the fillets there as at the vertices of a stella octangula.
    const part = analyzeParsedStl(parseStl(meshToStl(pitField(3, 'pits')), 1e-4), 'pits');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & (EDGE_CONVEX | EDGE_CONCAVE)) edges.push(e);
    expect(edges.length).toBe(68);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.find((w) => w.code === 'bevel.mixedCorner')?.message).toContain('At 4 of them the inside fillets fade out');
    expect(thinSheetArea(result.mesh, 0.2 * width)).toBeLessThan(most);
  });

  it.each([
    [0.8, 9],
    [1.08, 15],
  ])('and before every vertex of a field of peaks (3 x 3 pyramids, %s mm)', (width, most) => {
    // the same four and four edges, the other way up: the fillets run along the foot of each pyramid
    const part = analyzeParsedStl(parseStl(meshToStl(pitField(3, 'peaks')), 1e-4), 'peaks');
    const edges: number[] = [];
    for (let e = 0; e < part.edges.count; e++) if (part.edges.dihedral[e] >= 20 && part.edges.flags[e] & (EDGE_CONVEX | EDGE_CONCAVE)) edges.push(e);
    const result = bevelMesh(part.mesh, Uint32Array.from(edges), { ...DEFAULT_BEVEL, width, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.find((w) => w.code === 'bevel.mixedCorner')?.message).toContain('At 4 of them the inside fillets fade out');
    expect(thinSheetArea(result.mesh, 0.2 * width)).toBeLessThan(most);
  });

  it('leaves no triangle of no area where a whole line of corners has them (a hex nut, 107 of its edges, 0.28 mm)', () => {
    // Seven corners on one line, each the middle of a triangle of no area: the nudge moved all of them
    // by the same vector, so the line stayed a line and four of the triangles stayed flat. Each corner
    // now moves by a distance of its own.
    const part = analyzeParsedStl(parseStl(meshToStl(extra('hex-nut')), 1e-4), 'nut');
    const rng = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let x = Math.imul(a ^ (a >>> 15), 1 | a);
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
        return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
      };
    };
    const sharp: number[] = [];
    let convex = 0;
    let concave = 0;
    for (let e = 0; e < part.edges.count; e++) {
      if (part.edges.dihedral[e] < 20) continue;
      if (part.edges.flags[e] & EDGE_CONVEX) {
        convex++;
        sharp.push(e);
      } else if (part.edges.flags[e] & EDGE_CONCAVE) {
        concave++;
        sharp.push(e);
      }
    }
    // the survey's subset: the sharp edges (outside ones first), each kept with a chance of 0.4
    const pick = rng(convex * 31 + concave);
    const chosen = Uint32Array.from([...sharp.filter((e) => part.edges.flags[e] & EDGE_CONVEX), ...sharp.filter((e) => part.edges.flags[e] & EDGE_CONCAVE)].filter(() => pick() < 0.4));
    expect(chosen.length).toBe(107);
    const result = bevelMesh(part.mesh, chosen, { ...DEFAULT_BEVEL, width: 0.28, segments: 4, profile: 0.5, clampOverlap: true }, part.edges.maxWidth);
    expect(result.manifold).toBe(true);
    const { positions: p, indices: idx } = result.mesh;
    let flat = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => idx[t + k] * 3);
      const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
      if (Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) < 1e-9) flat++;
    }
    expect(flat).toBe(0);
  });

  it('keeps the corner ball inside a small part (tetrahedron, width above its inscribed radius)', () => {
    // Edge 20 mm: the inscribed ball has radius 4.08. The ball in the corner
    // where three faces meet at the tip is tangent to those three faces only,
    // and at 5.6 mm its centre lies outside the part, on the far side of the
    // fourth face. The corner is limited to what fits.
    const tetra = pyramidMesh(3, 20 / Math.sqrt(3), (20 * Math.sqrt(2)) / Math.sqrt(3));
    const table = buildTestEdgeTable(tetra);
    const apex = 3;
    const edges = Array.from(convexAtLeast(table, 20)).filter((e) => table.v[e * 2] === apex || table.v[e * 2 + 1] === apex);
    expect(edges.length).toBe(3);
    const result = bevelMesh(tetra, Uint32Array.from(edges), { ...PARAMS, width: 8, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(Math.max(...Array.from(result.appliedWidth))).toBeLessThan(4.2);
  });

  it('rounds a corner where four selected edges meet an unselected fifth', () => {
    // The apex of a pentagonal pyramid with one apex edge left out. With an
    // unselected edge there the four sweeps used to be mitred against each
    // other, which crossed at the tip; now they meet in the corner blend.
    const pyramid = pyramidMesh(5, 12, 22);
    const table = buildTestEdgeTable(pyramid);
    const apex = 5;
    const edges = Array.from(convexAtLeast(table, 20)).filter((e) => table.v[e * 2] === apex || table.v[e * 2 + 1] === apex);
    expect(edges.length).toBe(5);
    const result = bevelMesh(pyramid, Uint32Array.from(edges.slice(0, 4)), { ...PARAMS, width: 1.6, clampOverlap: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);
  });

  it('lets the hook tip take a broad bevel instead of shrinking to a sliver', () => {
    // The tip is a 69° wedge next to a 0.45 mm facet. Measured from the stations
    // beside its corners, its faces looked a few tenths of a mm wide and the clamp
    // took the radius down to 0.35 mm; measured along the surface (over the
    // creases between facets, not counting the wedge's own corner) it keeps >1 mm.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    const result = bevelMesh(hook, edges, { ...HOOK_PARAMS, width: 2, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    const tip = edgeBetween(table, hook, vertexNear(hook, [-16.98, -26.89, 0]), vertexNear(hook, [-16.98, -26.89, 35]));
    const far = edgeBetween(table, hook, vertexNear(hook, [-16.98, -21.63, 0]), vertexNear(hook, [-16.98, -21.63, 35]));
    expect(result.appliedWidth[Array.from(edges).indexOf(tip)]).toBeGreaterThan(1);
    expect(result.appliedWidth[Array.from(edges).indexOf(far)]).toBeGreaterThan(1);
  });

  it('keeps the cutter section a simple polygon at any dihedral, profile and segment count', () => {
    // The boxy profile used to push the arc away from its chord, which on a
    // sharp wedge (dihedral above ~110°) carried it out through the faces and
    // folded the section over itself: the cutter then crossed itself.
    for (let dihedral = 20; dihedral <= 170; dihedral += 10) {
      const t = (dihedral * Math.PI) / 180;
      for (const concave of [false, true]) {
        const frame = sectionFrame([1, 0, 0], [Math.cos(t), Math.sin(t), 0], [0, 0, 1], concave);
        if (!frame) continue;
        for (const profile of [0, 0.25, 0.5, 0.75, 1]) {
          for (const segments of [1, 2, 3, 4, 6, 8, 12]) {
            for (const lead of [0, (20 * Math.PI) / 180]) {
              const pts = section(1, frame, segments, profile, 0, 0.12, lead);
              const poly: number[][] = [];
              for (let k = 0; k < pts.length; k += 2) poly.push([pts[k], pts[k + 1]]);
              expect(isSimplePolygon(poly), `${dihedral}° ${concave ? 'concave' : 'convex'} profile ${profile} × ${segments} lead ${lead}`).toBe(true);
            }
          }
        }
      }
    }
    // the boxy arc still ends at the same tangent points and bulges toward the corner
    const frame = sectionFrame([1, 0, 0], [0, 1, 0], [0, 0, 1], false)!;
    const round = arcPoints(1, frame, 4, 0.5, 0);
    const boxy = arcPoints(1, frame, 4, 1, 0);
    expect(boxy[0]).toBeCloseTo(round[0], 9);
    expect(boxy[1]).toBeCloseTo(round[1], 9);
    expect(boxy[4]).toBeLessThan(round[4]);
  });

  it('turns the rims round an inside fillet at every profile and segment count (L prism)', () => {
    // The fillet's arc on the cap is one straight chord at profile 0 (not several
    // that touch end to end), and the rim and the arc reach a hair past the
    // plane they meet on: trimmed to exactly it they left a membrane of the base.
    const mesh = lPrismMesh();
    const table = buildTestEdgeTable(mesh);
    const ids = Uint32Array.from([
      edgeBetween(table, mesh, [3, 3, 0], [3, 3, 10]),
      edgeBetween(table, mesh, [6, 3, 10], [3, 3, 10]),
      edgeBetween(table, mesh, [3, 3, 10], [3, 6, 10]),
      edgeBetween(table, mesh, [6, 3, 0], [3, 3, 0]),
      edgeBetween(table, mesh, [3, 3, 0], [3, 6, 0]),
    ]);
    for (const profile of [0, 0.5, 1]) {
      for (const segments of [1, 3, 4, 8]) {
        for (const width of [0.2, 0.5]) {
          const label = `profile ${profile}, ${segments} segments, width ${width}`;
          const result = bevelMesh(mesh, ids, { ...PARAMS, width, segments, profile, clampOverlap: true });
          expect(result.manifold, label).toBe(true);
          expect(result.selfIntersections, label).toBe(0);
          expect(countInsideFacing(result.mesh, 6000), label).toBe(0);
        }
      }
    }
  });

  it('rounds the fillets round the foot of a boss without a membrane at the outside corner', { timeout: 30_000 }, () => {
    // Two fillets along the base of a block meet at its (unselected) vertical edge.
    // Neither is a chain with the other, so they are separate solids that meet on
    // a mitre plane; trimmed to exactly it they left a zero-thickness fin there.
    const plate = extrudeProfile([[0, 0], [30, 0], [30, 30], [0, 30]], 5);
    const boss = extrudeProfile([[10, 10], [20, 10], [20, 20], [10, 20]], 10);
    for (let i = 2; i < boss.positions.length; i += 3) boss.positions[i] += 5;
    // turned off the axes: two walls that meet at 90° on a mitre plane share exact
    // coordinates only when they are axis-aligned
    const mesh = turnedAboutZ(unionMeshes(plate, boss), 33);
    const table = buildTestEdgeTable(mesh);
    const foot: number[] = [];
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) {
      if (table.dihedral[e] < 20 || table.convex[e] === 2) continue;
      sharp.push(e);
      if (table.convex[e] === 0) foot.push(e);
    }
    expect(foot.length).toBe(4);
    for (const [name, ids] of [['foot only', foot], ['every edge', sharp]] as const) {
      for (const profile of [0, 0.5, 1]) {
        for (const segments of [1, 4]) {
          for (const width of [0.5, 1.5]) {
            const label = `${name}, profile ${profile}, ${segments} segments, width ${width}`;
            const result = bevelMesh(mesh, Uint32Array.from(ids), { ...PARAMS, width, segments, profile, clampOverlap: true });
            expect(result.manifold, label).toBe(true);
            expect(result.selfIntersections, label).toBe(0);
            expect(countInsideFacing(result.mesh, 6000), label).toBe(0);
          }
        }
      }
    }
  });

  it('ends an inside fillet at a slanted wall without leaving a skin of the wall', () => {
    // A 45° notch cut into a block: the fillet along its floor ends against the
    // notch's slanted end wall with material behind it. Its end face is coplanar
    // with that wall unless it reaches a hair into the material, and the boolean
    // then leaves a triangle of the end face standing inside the solid.
    const block = extrudeProfile([[0, 0], [24, 0], [24, 24], [0, 24]], 12);
    const c = Math.SQRT1_2;
    const corner = (x: number, y: number) => [12 + x * c - y * c, -2 + x * c + y * c];
    const notch = extrudeProfile([corner(0, 0), corner(40, 0), corner(40, 10), corner(0, 10)], 10);
    for (let i = 2; i < notch.positions.length; i += 3) notch.positions[i] += 8;
    const mesh = subtractMeshes(block, notch);
    const table = buildTestEdgeTable(mesh);
    const floor = edgeBetween(table, mesh, vertexNear(mesh, [10, 0, 8]), vertexNear(mesh, [4.93, 5.07, 8]));
    expect(table.convex[floor]).toBe(0);
    const result = bevelMesh(mesh, Uint32Array.of(floor), { ...PARAMS, width: 0.32, segments: 4, profile: 0, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(countInsideFacing(result.mesh)).toBe(0);
  });

  it('turns the fillets round the foot of a block on a revolved section, plain or beveled corner (boss on a plate)', () => {
    // Two inside fillets along the foot of a block meet at its vertical edge. The
    // rolling ball goes round that edge (or round its rounding, when the edge is
    // beveled too) instead of the two fillets meeting in a mitred ridge, and the
    // rounding of the edge must not cut the fillet back.
    const plate = extrudeProfile([[0, 0], [30, 0], [30, 30], [0, 30]], 5);
    const boss = extrudeProfile([[10, 10], [20, 10], [20, 20], [10, 20]], 10);
    for (let i = 2; i < boss.positions.length; i += 3) boss.positions[i] += 5;
    const mesh = turnedAboutZ(unionMeshes(plate, boss), 21);
    const table = buildTestEdgeTable(mesh);
    const foot: number[] = [];
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) {
      if (table.dihedral[e] < 20 || table.convex[e] === 2) continue;
      sharp.push(e);
      if (table.convex[e] === 0) foot.push(e);
    }
    for (const [name, ids] of [['foot only', foot], ['every edge', sharp]] as const) {
      const labels: string[] = [];
      const result = bevelMesh(mesh, Uint32Array.from(ids), { ...PARAMS, width: 1, segments: 4, profile: 0.5, clampOverlap: true }, undefined, {
        onCutter: (label) => labels.push(label),
      });
      expect(result.manifold, name).toBe(true);
      expect(result.selfIntersections, name).toBe(0);
      expect(countInsideFacing(result.mesh, 6000), name).toBe(0);
      expect(labels.filter((l) => l.startsWith('wrap')).length, name).toBe(4);
      expect(result.warnings.some((w) => w.code === 'bevel.mixedCorner'), name).toBe(false);
    }
  });

  it('follows an inside fillet round its arc and fades out along the rim that is not selected (L prism)', () => {
    // The vertical inside edge and one of the two top rims at its corner. The
    // other rim stays sharp, but the bevel does not stop dead at the arc: it runs
    // out along that rim, as at a partial corner.
    const mesh = lPrismMesh();
    const table = buildTestEdgeTable(mesh);
    const inside = edgeBetween(table, mesh, [3, 3, 0], [3, 3, 10]);
    const chosen = edgeBetween(table, mesh, [6, 3, 10], [3, 3, 10]);
    const idle = edgeBetween(table, mesh, [3, 3, 10], [3, 6, 10]);
    for (const profile of [0, 0.5, 1]) {
      for (const segments of [1, 4, 8]) {
        const label = `profile ${profile}, ${segments} segments`;
        const labels: string[] = [];
        const result = bevelMesh(
          mesh,
          Uint32Array.of(inside, chosen),
          { ...PARAMS, width: 0.5, segments, profile, clampOverlap: true },
          undefined,
          { onCutter: (l) => labels.push(l) },
        );
        expect(result.manifold, label).toBe(true);
        expect(result.selfIntersections, label).toBe(0);
        expect(countInsideFacing(result.mesh, 6000), label).toBe(0);
        expect(result.warnings.some((w) => w.code === 'bevel.mixedCorner'), label).toBe(false);
        expect(labels.some((l) => l.split(/[ >]/).includes(String(idle))), label).toBe(true);
      }
    }
  });

  it('offers a slightly narrower bevel when a corner still crosses itself (hook tip, 2 segments)', () => {
    // At this width and two segments the rounding of the tip's 69° wedge grazes
    // the crease next to it and leaves a sliver pair that crosses. The kernel
    // tries the whole bevel a little narrower and says so.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const at = (x: number, y: number, z: number) => vertexNear(hook, [x, y, z]);
    const edges = Uint32Array.from([
      edgeBetween(table, hook, at(-16.98, -21.63, 0), at(-16.98, -26.89, 0)),
      edgeBetween(table, hook, at(-17.44, -21.45, 0), at(-16.98, -21.63, 0)),
      edgeBetween(table, hook, at(-16.98, -26.89, 35), at(-16.98, -21.63, 35)),
      edgeBetween(table, hook, at(-16.98, -21.63, 0), at(-16.98, -21.63, 35)),
      edgeBetween(table, hook, at(-16.98, -21.63, 35), at(-17.44, -21.45, 35)),
    ]);
    const params = { ...HOOK_PARAMS, width: 2.4, segments: 2, clampOverlap: true };
    const result = bevelMesh(hook, edges, params);
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.severity === 'error')).toBe(false);
    // the safety net can be switched off, and the kernel's own result is then reported as it is
    const raw = bevelMesh(hook, edges, params, undefined, { narrowing: false });
    expect(raw.warnings.some((w) => w.code === 'bevel.narrowed')).toBe(false);
  });

  it('eases a non-circular profile back to circular where it meets a corner blend (cube)', { timeout: 20000 }, () => {
    // The corner blend is a sphere, so a boxy or chamfer-ish sweep met it in a
    // step: a dome standing in the corner with the profile's edges running off it.
    // The sweep now reaches the blend with the circle's section, and the profile
    // returns over the radius that follows.
    const cube = cubeMesh(20);
    const table = buildTestEdgeTable(cube);
    const edges = convexAtLeast(table, 20);
    expect(edges.length).toBe(12);
    for (const profile of [0, 0.25, 0.75, 1]) {
      for (const segments of [1, 4, 6]) {
        const label = `profile ${profile}, ${segments} segments`;
        const result = bevelMesh(cube, edges, { ...PARAMS, width: 3, segments, profile, clampOverlap: true }, undefined, { narrowing: false });
        expect(result.manifold, label).toBe(true);
        expect(result.selfIntersections, label).toBe(0);
        expect(countInsideFacing(result.mesh, 6000), label).toBe(0);
        // the middle of an edge keeps the profile: the boxy one removes less than the circle, the chamfer more
        const round = bevelMesh(cube, edges, { ...PARAMS, width: 3, segments, profile: 0.5, clampOverlap: true }, undefined, { narrowing: false });
        if (profile === 1 && segments > 1) expect(result.volumeAfter).toBeGreaterThan(round.volumeAfter);
        if (profile === 0 && segments > 1) expect(result.volumeAfter).toBeLessThan(round.volumeAfter);
      }
    }
  });

  it('turns the foot fillets round a beveled corner edge at the boxy profiles too (boss on a plate)', () => {
    const plate = extrudeProfile([[0, 0], [30, 0], [30, 30], [0, 30]], 5);
    const boss = extrudeProfile([[10, 10], [20, 10], [20, 20], [10, 20]], 10);
    for (let i = 2; i < boss.positions.length; i += 3) boss.positions[i] += 5;
    const mesh = turnedAboutZ(unionMeshes(plate, boss), 14);
    const table = buildTestEdgeTable(mesh);
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) if (table.dihedral[e] >= 20 && table.convex[e] !== 2) sharp.push(e);
    for (const profile of [0.5, 0.75, 1]) {
      const result = bevelMesh(mesh, Uint32Array.from(sharp), { ...PARAMS, width: 1, segments: 4, profile, clampOverlap: true }, undefined, { narrowing: false });
      expect(result.manifold, `profile ${profile}`).toBe(true);
      expect(result.selfIntersections, `profile ${profile}`).toBe(0);
      expect(result.warnings.some((w) => w.code === 'bevel.mixedCorner'), `profile ${profile}`).toBe(false);
    }
  });

  it('never gives an edge a narrower bevel when a wider one is asked for (hook tip, polyhedra, L prism)', () => {
    // At 2.00 mm the hook's tip took 1.14 mm; at 2.05 mm it took 0.53. The limits
    // each had a threshold in the width asked for: a wedge exception that switched
    // off past L / k, rays that reached only 2·k·width, a ball-fit search from the
    // request, a second planning pass that only ran when something narrowed, and
    // a room-sharing rule that shrank one end as the other was asked for more.
    const cases: [string, MeshData, (t: TestEdgeTable) => Uint32Array, number][] = [
      ['hook', loadHook(), (t) => convexAtLeast(t, 20), 3],
      ['octahedron', pyramidMesh(4, 12, 12), (t) => convexAtLeast(t, 20), 12],
      ['tetrahedron', pyramidMesh(3, 20 / Math.sqrt(3), (20 * Math.sqrt(2)) / Math.sqrt(3)), (t) => convexAtLeast(t, 20), 10],
      ['L prism', lPrismMesh(), (t) => convexAtLeast(t, 20), 3],
    ];
    for (const [name, mesh, pick, scale] of cases) {
      const table = buildTestEdgeTable(mesh);
      const edges = pick(table);
      const topo = buildTopology(mesh);
      const bvh = buildBvh(mesh);
      let previous: Float32Array | null = null;
      for (let step = 1; step <= 40; step++) {
        const width = (2 * scale * step) / 40;
        const plan = planBevel(mesh, topo, edges, { ...PARAMS, width, clampOverlap: true }, width, bvh);
        if (previous) {
          for (let k = 0; k < edges.length; k++) {
            expect(plan.appliedWidth[k], `${name}: edge ${edges[k]} at ${width.toFixed(2)} mm`).toBeGreaterThanOrEqual(previous[k] - 1e-4);
          }
        }
        previous = plan.appliedWidth;
      }
    }
  });

  it('spaces the arc of a sweep like the great circle of its corner blend, on any dihedral', () => {
    // The blend's sphere is bent from a quarter circle onto the two face normals,
    // so its points on the circle between them are at a·cos(90° f) + b·sin(90° f).
    // An even angular spacing agrees at 90° only; at 111° (the hook tip) the two
    // differed by 0.07 radii, and sweep and blend met in slivers and a hairline.
    for (const degrees of [60, 90, 111, 150]) {
      const t = (degrees * Math.PI) / 180;
      const frame = sectionFrame([1, 0, 0], [Math.cos(t), Math.sin(t), 0], [0, 0, 1], false)!;
      const rho = 1.5;
      const arc = arcPoints(rho, frame, 6, 0.5, 0);
      const cx = rho / frame.cosHalf;
      const a = [-frame.cosHalf, -frame.sinHalf];
      const b = [-frame.cosHalf, frame.sinHalf];
      for (let j = 0; j <= 6; j++) {
        const phi = (Math.PI / 2) * (j / 6);
        const d = [a[0] * Math.cos(phi) + b[0] * Math.sin(phi), a[1] * Math.cos(phi) + b[1] * Math.sin(phi)];
        const l = Math.hypot(d[0], d[1]);
        expect(arc[j * 2], `${degrees}° point ${j} x`).toBeCloseTo(cx + (rho * d[0]) / l, 9);
        expect(arc[j * 2 + 1], `${degrees}° point ${j} y`).toBeCloseTo((rho * d[1]) / l, 9);
        // still on the circle
        expect(Math.hypot(arc[j * 2] - cx, arc[j * 2 + 1])).toBeCloseTo(rho, 9);
      }
    }
  });

  it('leaves no step where a corner blend meets the next facet past a short one (hook tip, 2 mm, Auto-limit off)', () => {
    // The tip's 69° corner is followed by a 0.49 mm facet and then a longer one that
    // turns slightly away. At 2 mm and more the corner's sphere reached 1 mm past the
    // short facet and ended against the next facet's sweep in a 0.18 mm step (a dark
    // ledge across the bevel). The corner's radius is now capped so that stays small.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    const result = bevelMesh(hook, edges, { ...HOOK_PARAMS, width: 2, clampOverlap: false }, undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    const m = result.mesh;
    const heightAt = (x: number, y: number): number => {
      let best = -Infinity;
      for (let t = 0; t < m.indices.length / 3; t++) {
        const v = [0, 1, 2].map((k) => [m.positions[m.indices[t * 3 + k] * 3], m.positions[m.indices[t * 3 + k] * 3 + 1], m.positions[m.indices[t * 3 + k] * 3 + 2]]);
        const d = (v[1][1] - v[2][1]) * (v[0][0] - v[2][0]) + (v[2][0] - v[1][0]) * (v[0][1] - v[2][1]);
        if (Math.abs(d) < 1e-12) continue;
        const l1 = ((v[1][1] - v[2][1]) * (x - v[2][0]) + (v[2][0] - v[1][0]) * (y - v[2][1])) / d;
        const l2 = ((v[2][1] - v[0][1]) * (x - v[2][0]) + (v[0][0] - v[2][0]) * (y - v[2][1])) / d;
        if (l1 < -1e-9 || l2 < -1e-9 || 1 - l1 - l2 < -1e-9) continue;
        best = Math.max(best, l1 * v[0][2] + l2 * v[1][2] + (1 - l1 - l2) * v[2][2]);
      }
      return best;
    };
    // across the bevel next to the tip's corner, 0.05 mm apart; the surface slopes, but it does not jump
    let previous = heightAt(-19.6, -20.8);
    for (let i = 1; i <= 44; i++) {
      const s = i / 44;
      const z = heightAt(-19.6 + s * 2.2, -20.8 - s * 1.4);
      expect(Math.abs(z - previous), `sample ${i}`).toBeLessThan(0.1);
      previous = z;
    }
  });

  it('leaves no ledge where a bevel ties back into a faceted curve (hook tip, any width)', () => {
    // The tip's wall is a curve cut into facets that bends away from the bevel's
    // face by 8° after 0.47 mm. A bevel wider than that ends on the first facet's
    // plane, a hair below the next facet, and its cutter used to stand there as a
    // wall: a dark hairline the whole height of the part, 22 µm wide at 0.85 mm
    // and 49 µm at 2.65 mm. The cutter's feet now lean along the face and the cut
    // ends in a point on the surface instead.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    for (const width of [0.5, 0.85, 1.5, 2.4, 2.65]) {
      const result = bevelMesh(hook, edges, { ...HOOK_PARAMS, width, clampOverlap: true }, undefined, { narrowing: false });
      expect(result.manifold).toBe(true);
      expect(result.selfIntersections).toBe(0);
      expect(ledgeLength(result.mesh, result.bevelFaces!), `width ${width}`).toBeLessThan(1);
      expect(tallestWall(result.mesh), `width ${width}`).toBeLessThan(0.04);
    }
  });

  it('closes the hairline step between a corner sphere and the sweep beside it (hook tip, 8 segments, profile 0.75)', () => {
    // Past a short facet the corner's sphere and the next facet's sweep meet a few
    // tens of microns apart; the boolean left a wall of that height between them, a
    // thin dark slit at the tip. The kernel collapses it, and the result stays a
    // valid solid with the same volume to within the step's own.
    const hook = loadHook();
    const table = buildTestEdgeTable(hook);
    const edges = convexAtLeast(table, 20);
    const params = { ...HOOK_PARAMS, width: 1.5, segments: 8, profile: 0.75, clampOverlap: false };
    const plain = bevelMesh(hook, edges, params, undefined, { narrowing: false, stitch: false });
    const result = bevelMesh(hook, edges, params, undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.insideFacing ?? 0).toBe(0);
    expect(result.stitched ?? 0).toBeGreaterThan(20);
    expect(result.mesh.indices.length).toBeLessThan(plain.mesh.indices.length);
    expect(Math.abs(result.volumeAfter - plain.volumeAfter)).toBeLessThan(0.0005 * plain.volumeAfter);
    // the wall (its plane faces (0.93, -0.36, 0)) stood along the whole arc of the
    // joint as a strip of thin triangles
    const wallFacing = (mesh: MeshData): number => {
      let count = 0;
      for (let t = 0; t < mesh.indices.length / 3; t++) {
        const v = [0, 1, 2].map((k) => [0, 1, 2].map((j) => mesh.positions[mesh.indices[t * 3 + k] * 3 + j]));
        if (!v.every((p) => p[0] > -18.4 && p[0] < -17.4 && p[1] > -22.2 && p[1] < -21 && p[2] > 33.6 && p[2] < 34.9)) continue;
        const a = [0, 1, 2].map((j) => v[1][j] - v[0][j]);
        const b = [0, 1, 2].map((j) => v[2][j] - v[0][j]);
        const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const l = Math.hypot(n[0], n[1], n[2]);
        if (l > 0 && Math.abs(n[0] * 0.93 - n[1] * 0.36) / l > 0.9) count++;
      }
      return count;
    };
    expect(wallFacing(plain.mesh)).toBeGreaterThanOrEqual(10);
    expect(wallFacing(result.mesh)).toBeLessThanOrEqual(4);
  });

  it('builds a valid result for a bevel wider than the cylinder is round, with or without Auto-limit', () => {
    // Two neighbouring edges of the top rim of a 16-sided cylinder of radius 10,
    // beveled 12 and 30 mm wide, Auto-limit off: the chain turns by 22.5° at the
    // joint, and the inside of the sweep folded over itself (that limit only held
    // for turns under 20° and with Auto-limit on), sending the two sweeps through
    // each other.
    const ring = Array.from({ length: 16 }, (_, i) => [10 * Math.cos((2 * Math.PI * i) / 16), 10 * Math.sin((2 * Math.PI * i) / 16)]);
    const cylinder = extrudeProfile(ring, 20);
    const table = buildTestEdgeTable(cylinder);
    const top: number[] = [];
    for (let e = 0; e < table.count; e++) {
      const a = table.v[e * 2];
      const b = table.v[e * 2 + 1];
      if (table.convex[e] === 1 && Math.abs(cylinder.positions[a * 3 + 2] - 20) < 1e-3 && Math.abs(cylinder.positions[b * 3 + 2] - 20) < 1e-3) top.push(e);
    }
    expect(top.length).toBe(16);
    const first = top[0];
    const next = top.find((e) => e !== first && [table.v[e * 2], table.v[e * 2 + 1]].some((v) => v === table.v[first * 2] || v === table.v[first * 2 + 1]))!;
    for (const width of [12, 30]) {
      for (const clampOverlap of [false, true]) {
        const raw = bevelMesh(cylinder, Uint32Array.from([first, next]), { ...PARAMS, width, segments: 2, profile: 0, clampOverlap }, undefined, { narrowing: false });
        expect(raw.manifold, `width ${width}, Auto-limit ${clampOverlap}`).toBe(true);
        expect(raw.selfIntersections, `width ${width}, Auto-limit ${clampOverlap}`).toBe(0);
        expect(raw.insideFacing ?? 0, `width ${width}, Auto-limit ${clampOverlap}`).toBe(0);
        expect(Math.max(...raw.appliedWidth), `width ${width}`).toBeLessThan(10);
      }
    }
  });

  it('narrows the whole bevel with Auto-limit off when the planner already held its edges down', () => {
    // The narrower attempts scale the width each edge got. With Auto-limit off those
    // caps were ignored, so a plan whose widths came from the planner's own limits
    // repeated the same failing result at every factor.
    const ring = Array.from({ length: 16 }, (_, i) => [10 * Math.cos((2 * Math.PI * i) / 16), 10 * Math.sin((2 * Math.PI * i) / 16)]);
    const cylinder = extrudeProfile(ring, 20);
    const rims = convexAtLeast(buildTestEdgeTable(cylinder), 20);
    const result = bevelMesh(cylinder, rims, { ...PARAMS, width: 50, clampOverlap: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
  });

  it('never adds material outside the part: inside fillets of two boxes that meet in a narrow crack', () => {
    // Two boxes turned 33° and −20° meet in a crack of 37° (the vertical concave
    // edge, 143° dihedral) whose fillet reaches 2.4 mm along each wall. At its foot
    // the fill ran on past the end of its faces, 8 mm of extension, and left a wedge
    // 0.4 mm below the part. Material is only ever added inside the convex hull.
    const lower = turnedAboutZ(extrudeProfile([[0, 0], [20, 0], [20, 12], [0, 12]], 10), 33);
    const upper = turnedAboutZ(extrudeProfile([[4, -2], [16, -2], [16, 18], [4, 18]], 8), -20);
    for (let i = 2; i < upper.positions.length; i += 3) upper.positions[i] += 2;
    const part = unionMeshes(lower, upper);
    const table = buildTestEdgeTable(part);
    const concave: number[] = [];
    for (let e = 0; e < table.count; e++) if (table.convex[e] === 0 && table.dihedral[e] >= 20) concave.push(e);
    expect(concave.length).toBeGreaterThan(1);
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < part.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], part.positions[i + k]);
        hi[k] = Math.max(hi[k], part.positions[i + k]);
      }
    }
    for (const width of [0.8, 1.5]) {
      const result = bevelMesh(part, Uint32Array.from(concave), { ...PARAMS, width, clampOverlap: true }, undefined, { narrowing: false });
      expect(result.manifold, `width ${width}`).toBe(true);
      const out = result.mesh.positions;
      for (let i = 0; i < out.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          expect(out[i + k], `width ${width} vertex ${i / 3} axis ${k}`).toBeGreaterThan(lo[k] - 1e-3);
          expect(out[i + k], `width ${width} vertex ${i / 3} axis ${k}`).toBeLessThan(hi[k] + 1e-3);
        }
      }
    }
  });

  it('ends an inside fillet flush where it runs out through a wall at a slant', () => {
    // A groove cut through a block at 20° to its sides: the fillet along the groove's
    // floor and wall runs out through the left face obliquely. Its extension, cut by
    // that face alone, left a wedge of material that reached past the block's far
    // side (0.5 mm beyond it, and below its floor): the fill is cut to the part.
    const block = extrudeProfile([[0, 0], [24, 0], [24, 24], [0, 24]], 12);
    const turn = (20 * Math.PI) / 180;
    const groove = [[0, 0], [10, 0], [10, 40], [0, 40]].map(([x, y]) => [x * Math.cos(turn) - y * Math.sin(turn) + 10, x * Math.sin(turn) + y * Math.cos(turn) - 4]);
    const cutter = extrudeProfile(groove, 10);
    for (let i = 2; i < cutter.positions.length; i += 3) cutter.positions[i] += 8;
    const part = subtractMeshes(block, cutter);
    const table = buildTestEdgeTable(part);
    // the floor edge that ends on the left face (x = 0)
    let floorEdge = -1;
    for (let e = 0; e < table.count; e++) {
      if (table.convex[e] !== 0 || Math.abs(table.dihedral[e] - 90) > 1 || !(table.length[e] > 20)) continue;
      const ends = [table.v[e * 2], table.v[e * 2 + 1]];
      if (ends.some((v) => Math.abs(part.positions[v * 3]) < 1e-3)) floorEdge = e;
    }
    expect(floorEdge).toBeGreaterThanOrEqual(0);
    const result = bevelMesh(part, Uint32Array.from([floorEdge]), { ...PARAMS, width: 0.36, clampOverlap: true }, undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    const out = result.mesh.positions;
    for (let i = 0; i < out.length; i += 3) {
      const at = Array.from(out.slice(i, i + 3)).map((v) => v.toFixed(2));
      expect(out[i], `vertex ${i / 3} at ${at}`).toBeGreaterThan(-1e-3);
      expect(out[i + 1], `vertex ${i / 3} at ${at}`).toBeLessThan(24 + 1e-3);
      expect(out[i + 2], `vertex ${i / 3} at ${at}`).toBeGreaterThan(-1e-3);
    }
  });

  it('runs an inside fillet out through the front of a slanted groove without a notch', () => {
    // The groove's fillet runs out through the front face at 20°. Held back by a
    // plane through the wall's end line, it stopped a fifth of a millimetre short
    // of the floor and ended in a step, and the rounded rims around it tore.
    const block = extrudeProfile([[0, 0], [24, 0], [24, 24], [0, 24]], 12);
    const turn = (20 * Math.PI) / 180;
    const groove = [[0, 0], [10, 0], [10, 40], [0, 40]].map(([x, y]) => [x * Math.cos(turn) - y * Math.sin(turn) + 10, x * Math.sin(turn) + y * Math.cos(turn) - 4]);
    const cutter = extrudeProfile(groove, 10);
    for (let i = 2; i < cutter.positions.length; i += 3) cutter.positions[i] += 8;
    const part = subtractMeshes(block, cutter);
    const table = buildTestEdgeTable(part);
    // the groove's front face is y = 0; its floor-wall edge starts on it
    let floorEdge = -1;
    for (let e = 0; e < table.count; e++) {
      if (table.convex[e] !== 0 || Math.abs(table.dihedral[e] - 90) > 1 || !(table.length[e] > 20)) continue;
      const ends = [table.v[e * 2], table.v[e * 2 + 1]];
      if (ends.some((v) => Math.abs(part.positions[v * 3 + 1]) < 1e-3 && part.positions[v * 3] < 12)) floorEdge = e;
    }
    expect(floorEdge).toBeGreaterThanOrEqual(0);
    const width = 1.2;
    const result = bevelMesh(part, Uint32Array.from([floorEdge]), { ...PARAMS, width, segments: 8, clampOverlap: false }, undefined, { narrowing: false });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    // On the front face (y = 0) the fillet's section is an arc from the wall
    // (x = 8.54) to the floor (z = 8): its profile reaches both, with no vertical
    // step between the arc and the floor.
    const p = result.mesh.positions;
    let farthest = [-Infinity, 0, 0];
    for (let i = 0; i < p.length; i += 3) {
      if (Math.abs(p[i + 1]) > 1e-3 || p[i] < 8.5 || p[i] > 11 || p[i + 2] < 7.99 || p[i + 2] > 9.5) continue;
      if (p[i] > farthest[0]) farthest = [p[i], p[i + 1], p[i + 2]];
    }
    // the arc ends tangent to the floor, a fillet width (stretched by the slant) from the wall
    expect(farthest[0]).toBeGreaterThan(8.54 + 0.95 * width);
    expect(farthest[2]).toBeLessThan(8.0 + 1e-3);
  });

  it('rounds the arc a fillet leaves on a face it runs out through at 45° with a rolling ball, smoothly', () => {
    // A groove cut across a block at 45°: its fillet runs out through the front face, and
    // the rims on either side of the fillet's arc meet it in a wedge of 45° to 90°. The
    // ball rounding that edge touches the fillet 1.2 to 2.9 radii from it, past the facet
    // the edge is on, so a chain of sweeps along the facets dug a ledge into the floor and
    // left a jagged boundary (12 mm of steep creases here); the ball is rolled over the
    // fillet's whole profile instead.
    const block = extrudeProfile([[0, 0], [24, 0], [24, 24], [0, 24]], 12);
    const turn = Math.PI / 4;
    const groove = [[0, 0], [10, 0], [10, 40], [0, 40]].map(([x, y]) => [x * Math.cos(turn) - y * Math.sin(turn) + 14, x * Math.sin(turn) + y * Math.cos(turn) - 2]);
    const cutter = extrudeProfile(groove, 10);
    for (let i = 2; i < cutter.positions.length; i += 3) cutter.positions[i] += 8;
    const part = subtractMeshes(block, cutter);
    const table = buildTestEdgeTable(part);
    // the three edges that meet at the groove's front corner (12, 0, 8)
    const at = (v: number) => [part.positions[v * 3], part.positions[v * 3 + 1], part.positions[v * 3 + 2]];
    const corner = (v: number) => Math.hypot(at(v)[0] - 12, at(v)[1], at(v)[2] - 8) < 1e-3;
    const edges: number[] = [];
    for (let e = 0; e < table.count; e++) {
      if (table.dihedral[e] < 20) continue;
      if (corner(table.v[e * 2]) || corner(table.v[e * 2 + 1])) edges.push(e);
    }
    expect(edges.length).toBe(3);
    /** length of the edges where two bevel triangles meet at more than 60° */
    const creases = (result: ReturnType<typeof bevelMesh>): number => {
      const { positions: q, indices: idx } = result.mesh;
      const bevel = result.bevelFaces!;
      const normal = (t: number) => {
        const v = [0, 1, 2].map((k) => [0, 1, 2].map((j) => q[idx[t * 3 + k] * 3 + j]));
        const a = [0, 1, 2].map((j) => v[1][j] - v[0][j]);
        const b = [0, 1, 2].map((j) => v[2][j] - v[0][j]);
        const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const l = Math.hypot(c[0], c[1], c[2]);
        return { n: c.map((x) => x / (l || 1)), area: l / 2 };
      };
      const owners = new Map<string, number[]>();
      for (let t = 0; t < idx.length / 3; t++) {
        for (let k = 0; k < 3; k++) {
          const a = idx[t * 3 + k];
          const b = idx[t * 3 + ((k + 1) % 3)];
          const key = a < b ? `${a}_${b}` : `${b}_${a}`;
          const list = owners.get(key);
          if (list) list.push(t);
          else owners.set(key, [t]);
        }
      }
      let total = 0;
      for (const [key, tris] of owners) {
        if (tris.length !== 2 || !bevel[tris[0]] || !bevel[tris[1]]) continue;
        const x = normal(tris[0]);
        const y = normal(tris[1]);
        if (Math.min(x.area, y.area) < 1e-3) continue;
        const cos = x.n[0] * y.n[0] + x.n[1] * y.n[1] + x.n[2] * y.n[2];
        if (cos > Math.cos((60 * Math.PI) / 180)) continue;
        const [a, b] = key.split('_').map(Number);
        total += Math.hypot(q[a * 3] - q[b * 3], q[a * 3 + 1] - q[b * 3 + 1], q[a * 3 + 2] - q[b * 3 + 2]);
      }
      return total;
    };
    const params = { ...PARAMS, width: 1.2, segments: 8, clampOverlap: false };
    const chain = bevelMesh(part, Uint32Array.from(edges), params, undefined, { narrowing: false, rimCanal: false });
    const ball = bevelMesh(part, Uint32Array.from(edges), params, undefined, { narrowing: false });
    expect(chain.rimArcs).toBe(0);
    expect(ball.rimArcs).toBe(1);
    expect(ball.manifold).toBe(true);
    expect(ball.selfIntersections).toBe(0);
    expect(ball.insideFacing ?? 0).toBe(0);
    expect(creases(ball)).toBeLessThan(0.6 * creases(chain));
    // and it takes what the arc's rim takes, no more: about the volume of the chain's
    expect(Math.abs(ball.volumeAfter - chain.volumeAfter)).toBeLessThan(0.002 * ball.volumeBefore);
  });

  it('bevels both inner edges of a narrow slot over their whole length (U channel, arms of different length, width 1.35)', () => {
    // The two inner top edges of a slot and the rims of the fillets in its root are one
    // chain that doubles back on itself. The plane that ends the short arm's leg at its
    // tip acted in a region 8 mm wide around that leg, so it also cut the long arm's
    // cutter away from there on: a flap of the unbeveled edge, 3 mm long, stood above
    // the rounded arm. (With arms of equal length the two end planes coincide.)
    const lowered = (m: MeshData): MeshData => {
      const positions = Float32Array.from(m.positions);
      for (let i = 2; i < positions.length; i += 3) positions[i] -= 2;
      return { positions, indices: m.indices };
    };
    const block = extrudeProfile([[0, 0], [14, 0], [14, 12], [0, 12]], 10);
    const slot = lowered(extrudeProfile([[4, 4], [10, 4], [10, 14], [4, 14]], 14));
    const trimmed = lowered(extrudeProfile([[10, 9], [14.5, 9], [14.5, 12.5], [10, 12.5]], 14));
    const part = subtractMeshes(subtractMeshes(block, slot), trimmed);
    const table = buildTestEdgeTable(part);
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) if ((table.convex[e] === 0 || table.convex[e] === 1) && table.dihedral[e] >= 20) sharp.push(e);
    const width = 1.35;
    const result = bevelMesh(part, Uint32Array.from(sharp), { ...PARAMS, width, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    // The sharp top edge must be gone: no vertex of the result lies on it. At the long
    // arm (x = 4) beyond the short arm's tip plane and beside it, and at the short arm
    // (x = 10) up to the plane.
    const leftOnEdge = (wall: number, y0: number, y1: number) => {
      const p = result.mesh.positions;
      let count = 0;
      for (let i = 0; i < p.length; i += 3) {
        if (Math.abs(p[i] - wall) < 1e-3 && Math.abs(p[i + 2] - 10) < 1e-3 && p[i + 1] > y0 && p[i + 1] < y1) count++;
      }
      return count;
    };
    expect(leftOnEdge(4, 8.5, 10.5), 'long arm, beyond the short arm\'s tip').toBe(0);
    expect(leftOnEdge(4, 5.5, 8.5), 'long arm, beside the short arm').toBe(0);
    expect(leftOnEdge(10, 5.5, 7.5), 'short arm').toBe(0);
  });

  it('keeps the cavity of a hollow part when its outside edges are beveled (24 mm cube, 20 mm void)', () => {
    // The kernel put the result's shells back together with a union, and the union of
    // a solid with the shell of a cavity inside it (a shell of negative volume) is the
    // solid alone: every bevel of a hollow part came back solid.
    const inner = cubeMesh(20);
    for (let i = 0; i < inner.positions.length; i++) inner.positions[i] += 2;
    const hollow = subtractMeshes(cubeMesh(24), inner);
    const rims = convexAtLeast(buildTestEdgeTable(hollow), 20);
    expect(rims.length).toBe(12);
    const solid = 24 ** 3 - 20 ** 3;
    for (const width of [0.5, 1.5]) {
      const result = bevelMesh(hollow, rims, { ...PARAMS, width, clampOverlap: true });
      expect(result.manifold, `width ${width}`).toBe(true);
      expect(result.selfIntersections, `width ${width}`).toBe(0);
      expect(result.shells, `width ${width}`).toBe(2);
      expect(result.volumeBefore).toBeCloseTo(solid, 3);
      // 12 rounded edges take about 12 x 24 x (1 - pi/4) x r^2 off the outside, nothing off the void
      expect(result.volumeAfter, `width ${width}`).toBeLessThan(solid - 1);
      expect(result.volumeAfter, `width ${width}`).toBeGreaterThan(solid - 12 * 24 * 0.2146 * width * width * 1.1);
    }
  });

  it('imports a block with a blind slit 0.02 mm wide as the clean solid it is', () => {
    // The sliver collapse took the slit's walls for tessellation slivers and merged them,
    // which left a non-manifold edge where the slit ends: "not watertight", and 13 mm3 too
    // much volume. The edge is now pulled apart (and, failing that, the repair is made again
    // without the collapse), so the file is a closed solid whichever way it ends.
    const lowered = (m: MeshData, dz: number): MeshData => {
      const positions = Float32Array.from(m.positions);
      for (let i = 2; i < positions.length; i += 3) positions[i] += dz;
      return { positions, indices: m.indices };
    };
    const block = extrudeProfile([[0, 0], [20, 0], [20, 20], [0, 20]], 8);
    const slit = lowered(extrudeProfile([[10, 5], [10.02, 5], [10.02, 15], [10, 15]], 0.5), 7.6);
    const part = subtractMeshes(block, slit);
    const analyzed = analyzeParsedStl(parseStl(meshToStl(part), 1e-4), 'slit');
    expect(analyzed.meta.watertight).toBe(true);
    // The slit holds 0.08 mm3; whether it is kept or closed, not 13 mm3 more than the block.
    expect(analyzed.meta.volume).toBeGreaterThan(3199.9);
    expect(analyzed.meta.volume).toBeLessThan(3200.001);
    const ids = convexAtLeast(buildTestEdgeTable(analyzed.mesh), 20);
    const result = bevelMesh(analyzed.mesh, ids, { ...PARAMS, width: 0.8, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
  });

  it('rounds both corners at the root of a slot barely wider than two bevels (no pimple of the fillet left at one)', () => {
    // 1.2 mm slot, bevels held to 0.6 mm by Auto-limit: the arcs of the two inside fillets take
    // 1.08 of the floor edge's 1.2 mm. The second corner was refused its arc (the edge would
    // have been left shorter than a quarter of what remained) and mitred, and the top of its
    // fillet, uncut, stood as a pimple 0.1 mm across on the top face.
    const lowered = (m: MeshData, dz: number): MeshData => {
      const positions = Float32Array.from(m.positions);
      for (let i = 2; i < positions.length; i += 3) positions[i] += dz;
      return { positions, indices: m.indices };
    };
    const block = extrudeProfile([[0, 0], [3.6, 0], [3.6, 14], [0, 14]], 8);
    const slot = lowered(extrudeProfile([[1.2, 3], [2.4, 3], [2.4, 15], [1.2, 15]], 12), -2);
    const part = subtractMeshes(block, slot);
    const table = buildTestEdgeTable(part);
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) if ((table.convex[e] === 0 || table.convex[e] === 1) && table.dihedral[e] >= 20) sharp.push(e);
    const result = bevelMesh(part, Uint32Array.from(sharp), { ...PARAMS, width: 0.7, clampOverlap: true });
    expect(result.manifold).toBe(true);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.some((w) => w.code === 'bevel.mixedCorner')).toBe(false);
    // no vertex of the result on the top face inside the mouth of the slot, near its root
    const p = result.mesh.positions;
    let onTop = 0;
    for (let i = 0; i < p.length; i += 3) {
      if (Math.abs(p[i + 2] - 8) < 1e-3 && p[i] > 1.21 && p[i] < 2.39 && p[i + 1] > 3 && p[i + 1] < 3.8) onTop++;
    }
    expect(onTop).toBe(0);
  });

  it('leaves no sliver triangle in a thin-walled box bevelled 0.04 mm (it had eight)', () => {
    // The boolean leaves triangles whose three corners all but lie on one line, 20 mm long and a
    // fraction of a micron tall (some read as zero-area once rounded to single precision): the
    // kind of triangle a slicer reports. Flipped or collapsed away (see slivers.ts).
    const outer = extrudeProfile([[0, 0], [30, 0], [30, 20], [0, 20]], 12);
    const inner = extrudeProfile([[0.4, 0.4], [29.6, 0.4], [29.6, 19.6], [0.4, 19.6]], 12);
    for (let i = 2; i < inner.positions.length; i += 3) inner.positions[i] += 0.4;
    const part = subtractMeshes(outer, inner);
    const table = buildTestEdgeTable(part);
    const sharp: number[] = [];
    for (let e = 0; e < table.count; e++) if ((table.convex[e] === 0 || table.convex[e] === 1) && table.dihedral[e] >= 20) sharp.push(e);
    const slivers = (mesh: MeshData): number => {
      const p = mesh.positions;
      let count = 0;
      for (let t = 0; t < mesh.indices.length; t += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => mesh.indices[t + k] * 3);
        const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
        const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
        const w = [p[c] - p[b], p[c + 1] - p[b + 1], p[c + 2] - p[b + 2]];
        const n = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
        if (n / Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(...w)) < 5e-4) count++;
      }
      return count;
    };
    const params = { ...PARAMS, width: 0.04, clampOverlap: true };
    const kept = bevelMesh(part, Uint32Array.from(sharp), params, undefined, { slivers: false });
    const tidied = bevelMesh(part, Uint32Array.from(sharp), params);
    expect(tidied.manifold).toBe(true);
    expect(tidied.selfIntersections).toBe(0);
    expect(slivers(tidied.mesh)).toBe(0);
    expect(slivers(kept.mesh)).toBeGreaterThan(0);
    expect(Math.abs(tidied.volumeAfter - kept.volumeAfter)).toBeLessThan(1e-3);
  });

  it('writes binary STL in millimetres without recentring', () => {
    const cube = cubeMesh(20);
    const buffer = meshToStl(cube);
    expect(buffer.byteLength).toBe(84 + 12 * 50);
    const view = new DataView(buffer);
    expect(view.getUint32(80, true)).toBe(12);
    // first vertex of the first triangle is (0,0,0), not the bbox centre
    expect(view.getFloat32(84 + 12, true)).toBe(0);
    expect(view.getFloat32(84 + 16, true)).toBe(0);
    expect(view.getFloat32(84 + 20, true)).toBe(0);
    // and it round-trips through the production STL reader
    const parsed = parseStl(buffer, 1e-4);
    expect(parsed.triangles).toBe(12);
    expect(parsed.mesh.positions.length / 3).toBe(8);
  });
});
