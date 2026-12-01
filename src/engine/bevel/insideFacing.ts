import type { MeshData } from '../types';
import { buildBvh, raycast } from './bvh';

/**
 * How far in front of a triangle (mm) the test point is put. A triangle faces into the part when the
 * parity is wrong at each of them: at the larger one alone, the point of a triangle lining a crevice
 * thinner than that (the seam where a rod sunk 0.02 mm into a plate meets it: the rod's facet is 1.8 µm
 * above the plate there) is inside the other wall.
 */
const FRONT_OFFSETS = [2e-3, 2e-4];

/**
 * A triangle with another surface this close (mm) in front of it, through the solid it is taken to face
 * into, or behind it, lines a skin or a crevice with no volume (no nozzle prints 25 µm), not a membrane
 * facing into the part. Two surfaces that all but coincide leave them, as where a rod rests exactly
 * tangent on a plate and the bevels of the rod's rim and the plate's edge meet at the point of contact:
 * a skin 6 µm thick against a gap of 2 µm (or one 8 to 22 µm thick over open air), a few triangles a
 * third of a millimetre across, which the parity test took for inward-facing at every ray direction.
 */
const THIN_SHEET = 2.5e-2;

interface Shells {
  /** shell of each triangle */
  of: Int32Array;
  /** 1 when the shell is closed: every edge has two triangles */
  closed: Uint8Array;
  /** 1 when a ray from the front of one of its triangles should cross it an odd number of times */
  odd: Uint8Array;
}

/**
 * The shells of a mesh: triangles joined across shared edges. A closed shell is judged by its own
 * triangles only, because a body that touches it (a rod resting on a plate, two blocks that share
 * a face) puts the test point of a triangle at the contact inside the other body: the ray crossed
 * that body's wall once and the triangle read as facing into the part. A shell of negative volume
 * (the wall of a cavity, wound inward) has the part's inside on its front, so a ray from there
 * crosses its own shell an odd number of times. An open shell (a loose sheet) has no inside to
 * speak of and is judged against everything, as before.
 */
function shellsOf(m: MeshData): Shells {
  const T = m.indices.length / 3;
  const parent = new Int32Array(T);
  for (let t = 0; t < T; t++) parent[t] = t;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const V = m.positions.length / 3;
  const edge = new Map<number, number>(); // edge key -> the first triangle seen on it
  const incidence = new Map<number, number>();
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const a = m.indices[t * 3 + k];
      const b = m.indices[t * 3 + ((k + 1) % 3)];
      const key = a < b ? a * V + b : b * V + a;
      const seen = edge.get(key);
      if (seen === undefined) edge.set(key, t);
      else parent[find(t)] = find(seen);
      incidence.set(key, (incidence.get(key) ?? 0) + 1);
    }
  }
  const id = new Map<number, number>();
  const of = new Int32Array(T);
  for (let t = 0; t < T; t++) {
    const root = find(t);
    let s = id.get(root);
    if (s === undefined) id.set(root, (s = id.size));
    of[t] = s;
  }
  const closed = new Uint8Array(id.size).fill(1);
  for (const [key, count] of incidence) {
    if (count === 2) continue;
    closed[of[edge.get(key)!]] = 0;
  }
  // the sign of each shell's volume, from the coordinates about the part's own centre
  const centre = [0, 0, 0];
  for (let i = 0; i < m.positions.length; i += 3) for (let c = 0; c < 3; c++) centre[c] += m.positions[i + c] / Math.max(1, V);
  const volume = new Float64Array(id.size);
  const p = m.positions;
  for (let t = 0; t < T; t++) {
    const at = (k: number, c: number) => p[m.indices[t * 3 + k] * 3 + c] - centre[c];
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = [at(0, 0), at(0, 1), at(0, 2), at(1, 0), at(1, 1), at(1, 2), at(2, 0), at(2, 1), at(2, 2)];
    volume[of[t]] += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  const odd = new Uint8Array(id.size);
  for (let s = 0; s < id.size; s++) odd[s] = closed[s] && volume[s] < 0 ? 1 : 0;
  return { of, closed, odd };
}

/**
 * Triangles whose front side faces into the solid, found by ray parity: a ray
 * from just in front of the triangle must cross an even number of other
 * triangles to leave the solid. A membrane of base material left between two
 * cutters, or a coplanar skin, shows up here although the mesh is manifold and
 * has no crossing triangles. O(n²): returns -1 above `maxTriangles`, and skips
 * slivers (under 1e-2 mm², or thinner than 10 µm), which sit too close to their neighbours to test.
 */
export function countInsideFacing(m: MeshData, maxTriangles = 2500, onBad?: (triangle: number) => void): number {
  const T = m.indices.length / 3;
  if (T > maxTriangles) return -1;
  const V: number[][][] = [];
  for (let i = 0; i < T; i++) V.push([0, 1, 2].map((k) => [0, 1, 2].map((c) => m.positions[m.indices[i * 3 + k] * 3 + c])));
  const shells = shellsOf(m);
  let bad = 0;
  for (let i = 0; i < T; i++) {
    const own = shells.of[i];
    const [p0, p1, p2] = V[i];
    const e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l / 2 < 1e-2) continue; // slivers sit too close to their neighbours for a parity test
    // so do long thin ones (a wall's triangle 0.7 µm wide and 35 mm tall has a fair area)
    const longest = Math.max(Math.hypot(...e1), Math.hypot(...e2), Math.hypot(e2[0] - e1[0], e2[1] - e1[1], e2[2] - e1[2]));
    if (l / longest < 1e-2) continue;
    const nn = n.map((x) => x / l);
    const d0 = [nn[0] + 0.0131, nn[1] - 0.0097, nn[2] + 0.0073];
    const dl = Math.hypot(d0[0], d0[1], d0[2]);
    const d = d0.map((x) => x / dl);
    // wrong at every distance in front of the triangle, or it is a crevice thinner than that distance
    const wrong = FRONT_OFFSETS.every((offset) => {
      const o = [0, 1, 2].map((k) => (p0[k] + p1[k] + p2[k]) / 3 + nn[k] * offset);
      let hits = 0;
      for (let s = 0; s < T; s++) {
        if (s === i) continue;
        if (shells.closed[own] && shells.of[s] !== own) continue;
        const [q0, q1, q2] = V[s];
        const f1 = [q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]];
        const f2 = [q2[0] - q0[0], q2[1] - q0[1], q2[2] - q0[2]];
        const h = [d[1] * f2[2] - d[2] * f2[1], d[2] * f2[0] - d[0] * f2[2], d[0] * f2[1] - d[1] * f2[0]];
        const det = f1[0] * h[0] + f1[1] * h[1] + f1[2] * h[2];
        if (Math.abs(det) < 1e-12) continue;
        const sv = [o[0] - q0[0], o[1] - q0[1], o[2] - q0[2]];
        const u = (sv[0] * h[0] + sv[1] * h[1] + sv[2] * h[2]) / det;
        if (u < 0 || u > 1) continue;
        const q = [sv[1] * f1[2] - sv[2] * f1[1], sv[2] * f1[0] - sv[0] * f1[2], sv[0] * f1[1] - sv[1] * f1[0]];
        const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
        if (v < 0 || u + v > 1) continue;
        if ((f2[0] * q[0] + f2[1] * q[1] + f2[2] * q[2]) / det > 1e-9) hits++;
      }
      return hits % 2 !== shells.odd[own];
    });
    if (wrong) {
      const centre = [0, 1, 2].map((k) => (p0[k] + p1[k] + p2[k]) / 3);
      const along = (sign: number): number => nearestAlong(V, i, centre.map((x, k) => x + sign * nn[k] * 1e-6), nn.map((x) => sign * x), THIN_SHEET);
      if (Number.isFinite(along(1)) || Number.isFinite(along(-1))) continue;
      bad++;
      onBad?.(i);
    }
  }
  return bad;
}

/**
 * `countInsideFacing` with a BVH, so it costs about as little as the boolean did
 * and has no triangle limit worth speaking of: each triangle's ray asks the tree
 * for its hits one after another (a triangle already hit is skipped) instead of
 * testing every other triangle. The same triangles are skipped as slivers.
 */
export function countInsideFacingFast(m: MeshData, onBad?: (triangle: number) => void): number {
  const T = m.indices.length / 3;
  if (T === 0) return 0;
  const bvh = buildBvh(m);
  const { positions: p, indices: idx } = m;
  let reach = 0;
  for (let i = 0; i < p.length; i++) reach = Math.max(reach, Math.abs(p[i]));
  const tMax = 8 * reach + 1;
  const hit = { tri: -1 };
  const shells = shellsOf(m);
  let bad = 0;
  for (let i = 0; i < T; i++) {
    const own = shells.of[i];
    const a = idx[i * 3] * 3;
    const b = idx[i * 3 + 1] * 3;
    const c = idx[i * 3 + 2] * 3;
    const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l / 2 < 1e-2) continue;
    const longest = Math.max(Math.hypot(e1[0], e1[1], e1[2]), Math.hypot(e2[0], e2[1], e2[2]), Math.hypot(e2[0] - e1[0], e2[1] - e1[1], e2[2] - e1[2]));
    if (l / longest < 1e-2) continue;
    const nn = n.map((x) => x / l);
    const d0 = [nn[0] + 0.0131, nn[1] - 0.0097, nn[2] + 0.0073];
    const dl = Math.hypot(d0[0], d0[1], d0[2]);
    // wrong at every distance in front of the triangle, or it is a crevice thinner than that distance
    let wrong = true;
    for (const offset of FRONT_OFFSETS) {
      const ox = (p[a] + p[b] + p[c]) / 3 + nn[0] * offset;
      const oy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3 + nn[1] * offset;
      const oz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3 + nn[2] * offset;
      const skip = new Set<number>([i]);
      let hits = 0;
      for (;;) {
        const t = raycast(bvh, ox, oy, oz, d0[0] / dl, d0[1] / dl, d0[2] / dl, tMax, skip, hit);
        if (!Number.isFinite(t) || hit.tri < 0) break;
        skip.add(hit.tri);
        // a body that touches this one is not part of its inside
        if (shells.closed[own] && shells.of[hit.tri] !== own) continue;
        hits++;
        if (hits > 256) break;
      }
      if (hits % 2 === shells.odd[own]) {
        wrong = false;
        break;
      }
    }
    if (wrong) {
      const cx = (p[a] + p[b] + p[c]) / 3;
      const cy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3;
      const cz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3;
      const near = (sign: number): boolean =>
        Number.isFinite(raycast(bvh, cx + sign * nn[0] * 1e-6, cy + sign * nn[1] * 1e-6, cz + sign * nn[2] * 1e-6, sign * nn[0], sign * nn[1], sign * nn[2], THIN_SHEET, new Set<number>([i]), hit)) && hit.tri >= 0;
      if (near(1) || near(-1)) continue;
      bad++;
      onBad?.(i);
    }
  }
  return bad;
}

/** Distance along `d` from `o` to the nearest of the triangles `V` except `skip` (Infinity beyond `limit`). */
function nearestAlong(V: number[][][], skip: number, o: number[], d: number[], limit: number): number {
  let best = Infinity;
  for (let s = 0; s < V.length; s++) {
    if (s === skip) continue;
    const [q0, q1, q2] = V[s];
    const f1 = [q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2]];
    const f2 = [q2[0] - q0[0], q2[1] - q0[1], q2[2] - q0[2]];
    const h = [d[1] * f2[2] - d[2] * f2[1], d[2] * f2[0] - d[0] * f2[2], d[0] * f2[1] - d[1] * f2[0]];
    const det = f1[0] * h[0] + f1[1] * h[1] + f1[2] * h[2];
    if (Math.abs(det) < 1e-12) continue;
    const sv = [o[0] - q0[0], o[1] - q0[1], o[2] - q0[2]];
    const u = (sv[0] * h[0] + sv[1] * h[1] + sv[2] * h[2]) / det;
    if (u < 0 || u > 1) continue;
    const q = [sv[1] * f1[2] - sv[2] * f1[1], sv[2] * f1[0] - sv[0] * f1[2], sv[0] * f1[1] - sv[1] * f1[0]];
    const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
    if (v < 0 || u + v > 1) continue;
    const t = (f2[0] * q[0] + f2[1] * q[1] + f2[2] * q[2]) / det;
    if (t > 1e-9 && t < best) best = t;
  }
  return best < limit ? best : Infinity;
}
