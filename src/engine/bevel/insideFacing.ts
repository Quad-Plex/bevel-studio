import type { MeshData } from '../types';
import { buildBvh, raycast } from './bvh';

/**
 * Triangles whose front side faces into the solid, found by ray parity: a ray
 * from just in front of the triangle must cross an even number of other
 * triangles to leave the solid. A membrane of base material left between two
 * cutters, or a coplanar skin, shows up here although the mesh is manifold and
 * has no crossing triangles. O(n²): returns -1 above `maxTriangles`, and skips
 * slivers (under 1e-2 mm², or thinner than 10 µm), which sit too close to their neighbours to test.
 */
export function countInsideFacing(m: MeshData, maxTriangles = 2500): number {
  const T = m.indices.length / 3;
  if (T > maxTriangles) return -1;
  const V: number[][][] = [];
  for (let i = 0; i < T; i++) V.push([0, 1, 2].map((k) => [0, 1, 2].map((c) => m.positions[m.indices[i * 3 + k] * 3 + c])));
  let bad = 0;
  for (let i = 0; i < T; i++) {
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
    const o = [0, 1, 2].map((k) => (p0[k] + p1[k] + p2[k]) / 3 + nn[k] * 2e-3);
    const d0 = [nn[0] + 0.0131, nn[1] - 0.0097, nn[2] + 0.0073];
    const dl = Math.hypot(d0[0], d0[1], d0[2]);
    const d = d0.map((x) => x / dl);
    let hits = 0;
    for (let s = 0; s < T; s++) {
      if (s === i) continue;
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
    if (hits % 2 === 1) bad++;
  }
  return bad;
}

/**
 * `countInsideFacing` with a BVH, so it costs about as little as the boolean did
 * and has no triangle limit worth speaking of: each triangle's ray asks the tree
 * for its hits one after another (a triangle already hit is skipped) instead of
 * testing every other triangle. The same triangles are skipped as slivers.
 */
export function countInsideFacingFast(m: MeshData): number {
  const T = m.indices.length / 3;
  if (T === 0) return 0;
  const bvh = buildBvh(m);
  const { positions: p, indices: idx } = m;
  let reach = 0;
  for (let i = 0; i < p.length; i++) reach = Math.max(reach, Math.abs(p[i]));
  const tMax = 8 * reach + 1;
  const hit = { tri: -1 };
  let bad = 0;
  for (let i = 0; i < T; i++) {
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
    const ox = (p[a] + p[b] + p[c]) / 3 + nn[0] * 2e-3;
    const oy = (p[a + 1] + p[b + 1] + p[c + 1]) / 3 + nn[1] * 2e-3;
    const oz = (p[a + 2] + p[b + 2] + p[c + 2]) / 3 + nn[2] * 2e-3;
    const d0 = [nn[0] + 0.0131, nn[1] - 0.0097, nn[2] + 0.0073];
    const dl = Math.hypot(d0[0], d0[1], d0[2]);
    const skip = new Set<number>([i]);
    let hits = 0;
    for (;;) {
      const t = raycast(bvh, ox, oy, oz, d0[0] / dl, d0[1] / dl, d0[2] / dl, tMax, skip, hit);
      if (!Number.isFinite(t) || hit.tri < 0) break;
      hits++;
      skip.add(hit.tri);
      if (hits > 256) break;
    }
    if (hits % 2 === 1) bad++;
  }
  return bad;
}
