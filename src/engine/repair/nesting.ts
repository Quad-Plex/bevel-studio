import type { MeshData } from '../types';

/**
 * Which closed shell holds which. A shell whose normals point into the volume it
 * encloses has a negative signed volume, and that is two different things: a part
 * that was exported inside out, and the wall of a cavity inside a solid (a hollowed
 * part, an enclosed void), which is *correctly* wound that way. Only containment
 * tells them apart, so repair needs to know it before it decides to turn a shell
 * round.
 */

export interface ShellTriangles {
  /** Triangles of shell `c` are `triangles[offset[c] .. offset[c + 1]]`. */
  offset: Uint32Array;
  triangles: Uint32Array;
}

type V3 = [number, number, number];

/** Three directions no axis-aligned part has an edge or a face along. */
const RAYS: V3[] = [
  [0.5345224838, 0.8017837257, 0.2672612419],
  [-0.6359987, 0.3, 0.7108979],
  [0.2, -0.9165151, 0.3464102],
];

/** Sample points tried per shell, and the work (point × ray × triangle tests) given to the whole search. */
const SAMPLES = 6;
const MAX_WORK = 120_000_000;

/**
 * For each candidate shell, the smallest other candidate shell that contains it, or -1.
 * `volume[c]` is the shell's signed volume (its size orders the candidates: a shell can
 * only sit inside a larger one). Returns null when the search would take too long, so
 * the caller can fall back on what it did before.
 */
export function containingShells(
  mesh: MeshData,
  shells: ShellTriangles,
  candidates: number[],
  volume: Float64Array,
): Int32Array | null {
  const { positions, indices } = mesh;
  const count = shells.offset.length - 1;
  const parent = new Int32Array(count).fill(-1);
  if (candidates.length < 2) return parent;

  const lo = new Float64Array(count * 3).fill(Infinity);
  const hi = new Float64Array(count * 3).fill(-Infinity);
  for (const c of candidates) {
    for (let i = shells.offset[c]; i < shells.offset[c + 1]; i++) {
      const t = shells.triangles[i];
      for (let k = 0; k < 3; k++) {
        const v = indices[t * 3 + k] * 3;
        for (let a = 0; a < 3; a++) {
          const x = positions[v + a];
          if (x < lo[c * 3 + a]) lo[c * 3 + a] = x;
          if (x > hi[c * 3 + a]) hi[c * 3 + a] = x;
        }
      }
    }
  }

  const holds = (d: number, c: number): boolean => {
    for (let a = 0; a < 3; a++) {
      if (lo[c * 3 + a] < lo[d * 3 + a] - 1e-6 || hi[c * 3 + a] > hi[d * 3 + a] + 1e-6) return false;
    }
    return true;
  };

  // work estimate first: bail out rather than stall an import
  let work = 0;
  for (const c of candidates) {
    for (const d of candidates) {
      if (d !== c && Math.abs(volume[d]) > Math.abs(volume[c]) && holds(d, c)) {
        work += SAMPLES * RAYS.length * (shells.offset[d + 1] - shells.offset[d]);
      }
    }
  }
  if (work > MAX_WORK) return null;

  for (const c of candidates) {
    const points = samplePoints(mesh, shells, c);
    let best = -1;
    for (const d of candidates) {
      if (d === c || !(Math.abs(volume[d]) > Math.abs(volume[c])) || !holds(d, c)) continue;
      if (best >= 0 && Math.abs(volume[d]) >= Math.abs(volume[best])) continue;
      if (points.every((p) => inside(mesh, shells, d, p))) best = d;
    }
    parent[c] = best;
  }
  return parent;
}

/** Centroids of a few triangles of shell `c`, spread over it. */
function samplePoints(mesh: MeshData, shells: ShellTriangles, c: number): V3[] {
  const { positions, indices } = mesh;
  const from = shells.offset[c];
  const n = shells.offset[c + 1] - from;
  const points: V3[] = [];
  const step = Math.max(1, Math.floor(n / SAMPLES));
  for (let i = 0; i < n && points.length < SAMPLES; i += step) {
    const t = shells.triangles[from + i];
    const p: V3 = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k] * 3;
      for (let a = 0; a < 3; a++) p[a] += positions[v + a] / 3;
    }
    points.push(p);
  }
  return points;
}

/** Whether `p` lies inside shell `d`: an odd number of its triangles crossed by a ray, on most of three rays. */
function inside(mesh: MeshData, shells: ShellTriangles, d: number, p: V3): boolean {
  let votes = 0;
  for (const ray of RAYS) if (crossings(mesh, shells, d, p, ray) % 2 === 1) votes++;
  return votes >= 2;
}

function crossings(mesh: MeshData, shells: ShellTriangles, d: number, p: V3, dir: V3): number {
  const { positions, indices } = mesh;
  let hits = 0;
  for (let i = shells.offset[d]; i < shells.offset[d + 1]; i++) {
    const t = shells.triangles[i];
    const a = indices[t * 3] * 3;
    const b = indices[t * 3 + 1] * 3;
    const c = indices[t * 3 + 2] * 3;
    const e1x = positions[b] - positions[a];
    const e1y = positions[b + 1] - positions[a + 1];
    const e1z = positions[b + 2] - positions[a + 2];
    const e2x = positions[c] - positions[a];
    const e2y = positions[c + 1] - positions[a + 1];
    const e2z = positions[c + 2] - positions[a + 2];
    // Möller–Trumbore
    const hx = dir[1] * e2z - dir[2] * e2y;
    const hy = dir[2] * e2x - dir[0] * e2z;
    const hz = dir[0] * e2y - dir[1] * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-14) continue;
    const inv = 1 / det;
    const sx = p[0] - positions[a];
    const sy = p[1] - positions[a + 1];
    const sz = p[2] - positions[a + 2];
    const u = (sx * hx + sy * hy + sz * hz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = sy * e1z - sz * e1y;
    const qy = sz * e1x - sx * e1z;
    const qz = sx * e1y - sy * e1x;
    const v = (dir[0] * qx + dir[1] * qy + dir[2] * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const t0 = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (t0 > 1e-9) hits++;
  }
  return hits;
}
