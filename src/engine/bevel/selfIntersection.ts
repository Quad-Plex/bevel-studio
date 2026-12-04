import type { MeshData } from '../types';

/** From this many triangles on, candidate pairs come from a uniform grid, not a sweep. */
const GRID_MIN_TRIANGLES = 4096;
/** A triangle whose box spans more cells than this is tested against everything instead of being binned. */
const BIG_SPAN = 64;

export interface IntersectionOptions {
  /** Force the broad phase: a grid, or a sweep along x. By default it follows the size of the mesh. */
  broadPhase?: 'grid' | 'sweep';
}

/**
 * SAT self-intersection count, ported from the M0 spike. A mesh can be
 * topologically manifold (Manifold.status() === "NoError") and still have
 * triangles passing through each other, so this is a separate release gate.
 *
 * Which pairs get the exact test is a matter of two cheap passes: a broad phase
 * proposes pairs whose boxes meet, and the same predicates as ever decide them.
 * Both broad phases propose exactly the pairs an all-pairs loop would pass on, so
 * the count does not depend on the size of the mesh or on which one ran.
 */
export function countSelfIntersections(
  mesh: MeshData,
  onHit?: (a: number, b: number) => void,
  options: IntersectionOptions = {},
): number {
  const { positions: p, indices: idx } = mesh;
  const T = idx.length / 3;
  const c = new Float64Array(T * 9);
  const box = new Float64Array(T * 6);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k] * 3;
      const x = p[v], y = p[v + 1], z = p[v + 2];
      c[t * 9 + k * 3] = x;
      c[t * 9 + k * 3 + 1] = y;
      c[t * 9 + k * 3 + 2] = z;
      if (k === 0) {
        box[t * 6] = box[t * 6 + 3] = x;
        box[t * 6 + 1] = box[t * 6 + 4] = y;
        box[t * 6 + 2] = box[t * 6 + 5] = z;
      } else {
        box[t * 6] = Math.min(box[t * 6], x);
        box[t * 6 + 1] = Math.min(box[t * 6 + 1], y);
        box[t * 6 + 2] = Math.min(box[t * 6 + 2], z);
        box[t * 6 + 3] = Math.max(box[t * 6 + 3], x);
        box[t * 6 + 4] = Math.max(box[t * 6 + 4], y);
        box[t * 6 + 5] = Math.max(box[t * 6 + 5], z);
      }
    }
  }
  const eps = 1e-7;
  let hits = 0;

  const meet = (i: number, j: number): boolean =>
    !(
      box[i * 6] > box[j * 6 + 3] + eps || box[j * 6] > box[i * 6 + 3] + eps ||
      box[i * 6 + 1] > box[j * 6 + 4] + eps || box[j * 6 + 1] > box[i * 6 + 4] + eps ||
      box[i * 6 + 2] > box[j * 6 + 5] + eps || box[j * 6 + 2] > box[i * 6 + 5] + eps
    );

  // The pair is tested in index order whichever broad phase found it, so the
  // verdict never depends on how it was found.
  const decide = (i: number, j: number): void => {
    const lo = i < j ? i : j;
    const hi = i < j ? j : i;
    let shared = 0;
    let sharedLo = -1;
    let sharedHi = -1;
    for (let a = 0; a < 3; a++) {
      for (let b = 0; b < 3; b++) {
        if (idx[lo * 3 + a] !== idx[hi * 3 + b]) continue;
        if (shared === 0) {
          sharedLo = a;
          sharedHi = b;
        }
        shared++;
        // Across an edge two ids are shared: these are the legitimate neighbours
        // a closed surface is made of, so they stay exempt however they fold.
        if (shared === 2) return;
      }
    }
    if (shared === 1) {
      // One shared corner makes them vertex neighbours, not edge neighbours. They
      // meet at that corner by construction, so only a crossing away from it is a
      // defect; see crossesAwayFromSharedCorner.
      if (crossesAwayFromSharedCorner(c, lo, hi, sharedLo, sharedHi) && !smallerTriangleIsASpeck(c, lo, hi)) {
        hits++;
        onHit?.(lo, hi);
      }
      return;
    }
    if (clearOfPlane(c, lo, hi) || clearOfPlane(c, hi, lo)) return;
    if (coplanarApart(c, lo, hi)) return;
    if (smallerTriangleIsASpeck(c, lo, hi)) return;
    if (trianglesIntersect(c, lo, hi)) {
      hits++;
      onHit?.(lo, hi);
    }
  };

  const grid = (options.broadPhase ?? (T >= GRID_MIN_TRIANGLES ? 'grid' : 'sweep')) === 'grid';
  if (grid) {
    gridPairs(T, box, eps, meet, decide);
  } else {
    // Sweep along x: with the triangles sorted by the low end of their box, the ones
    // that can meet triangle `i` are those that follow it until a box starts past the
    // end of its own.
    const order = new Uint32Array(T);
    for (let t = 0; t < T; t++) order[t] = t;
    order.sort((a, b) => box[a * 6] - box[b * 6] || a - b);
    for (let s = 0; s < T; s++) {
      const i = order[s];
      const reach = box[i * 6 + 3] + eps;
      for (let r = s + 1; r < T; r++) {
        const j = order[r];
        if (box[j * 6] > reach) break;
        if (meet(i, j)) decide(i, j);
      }
    }
  }
  return hits;
}

/**
 * Broad phase on a uniform grid sized to the triangles themselves, so a mesh of any
 * size costs about what its triangles do rather than what all their pairs do (the
 * sweep along one axis is quadratic on a part that is wide in the other two).
 *
 * Each triangle is listed in every cell its box (grown by `eps`) touches. Two
 * triangles that meet share at least one cell, and a pair is passed on only from the
 * cell that holds the low corner of the overlap of their boxes, so each pair is
 * proposed once. A triangle that spans more than BIG_SPAN cells (a cap across the
 * whole part) stays out of the grid and is tried against every other instead.
 */
function gridPairs(
  T: number,
  box: Float64Array,
  eps: number,
  meet: (i: number, j: number) => boolean,
  decide: (i: number, j: number) => void,
): void {
  if (T < 2) return;
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  let extentSum = 0;
  for (let t = 0; t < T; t++) {
    let widest = 0;
    for (let k = 0; k < 3; k++) {
      const a = box[t * 6 + k];
      const b = box[t * 6 + 3 + k];
      if (a < low[k]) low[k] = a;
      if (b > high[k]) high[k] = b;
      if (b - a > widest) widest = b - a;
    }
    extentSum += widest;
  }
  if (!(high[0] >= low[0]) || !Number.isFinite(extentSum)) return;

  // Cells about twice the average triangle, grown until there are at most ~4 per triangle.
  let h = Math.max((2 * extentSum) / T, 1e-6);
  const dims = [1, 1, 1];
  for (;;) {
    for (let k = 0; k < 3; k++) dims[k] = Math.max(1, Math.ceil((high[k] - low[k]) / h));
    if (dims[0] * dims[1] * dims[2] <= 4 * T + 64) break;
    h *= 1.25;
  }
  const cellIndex = (k: number, value: number): number =>
    Math.min(dims[k] - 1, Math.max(0, Math.floor((value - low[k]) / h)));

  const first = new Int32Array(T * 3);
  const last = new Int32Array(T * 3);
  const big: number[] = [];
  const isBig = new Uint8Array(T);
  const cells = dims[0] * dims[1] * dims[2];
  const start = new Uint32Array(cells + 1);
  for (let t = 0; t < T; t++) {
    let span = 1;
    for (let k = 0; k < 3; k++) {
      first[t * 3 + k] = cellIndex(k, box[t * 6 + k] - eps);
      last[t * 3 + k] = cellIndex(k, box[t * 6 + 3 + k] + eps);
      span *= last[t * 3 + k] - first[t * 3 + k] + 1;
    }
    if (span > BIG_SPAN) {
      isBig[t] = 1;
      big.push(t);
      continue;
    }
    for (let z = first[t * 3 + 2]; z <= last[t * 3 + 2]; z++) {
      for (let y = first[t * 3 + 1]; y <= last[t * 3 + 1]; y++) {
        const row = (z * dims[1] + y) * dims[0];
        for (let x = first[t * 3]; x <= last[t * 3]; x++) start[row + x + 1]++;
      }
    }
  }
  for (let cell = 0; cell < cells; cell++) start[cell + 1] += start[cell];
  const fill = start.slice(0, cells);
  const members = new Uint32Array(start[cells]);
  for (let t = 0; t < T; t++) {
    if (isBig[t]) continue;
    for (let z = first[t * 3 + 2]; z <= last[t * 3 + 2]; z++) {
      for (let y = first[t * 3 + 1]; y <= last[t * 3 + 1]; y++) {
        const row = (z * dims[1] + y) * dims[0];
        for (let x = first[t * 3]; x <= last[t * 3]; x++) members[fill[row + x]++] = t;
      }
    }
  }

  for (let z = 0; z < dims[2]; z++) {
    for (let y = 0; y < dims[1]; y++) {
      for (let x = 0; x < dims[0]; x++) {
        const cell = (z * dims[1] + y) * dims[0] + x;
        const from = start[cell];
        const to = start[cell + 1];
        for (let p = from; p < to; p++) {
          const i = members[p];
          for (let q = p + 1; q < to; q++) {
            const j = members[q];
            if (!meet(i, j)) continue;
            // only the cell holding the low corner of the overlap proposes the pair
            if (
              cellIndex(0, Math.max(box[i * 6], box[j * 6])) !== x ||
              cellIndex(1, Math.max(box[i * 6 + 1], box[j * 6 + 1])) !== y ||
              cellIndex(2, Math.max(box[i * 6 + 2], box[j * 6 + 2])) !== z
            ) continue;
            decide(i, j);
          }
        }
      }
    }
  }

  for (const b of big) {
    for (let t = 0; t < T; t++) {
      if (t === b || (isBig[t] && t < b)) continue;
      if (meet(b, t)) decide(b, t);
    }
  }
}

/**
 * A crossing whose smaller triangle is under this (mm) across is a speck of the
 * boolean's rounding, not a fold in the surface: no slicer resolves 20 µm.
 */
const SPECK = 0.02;

function smallerTriangleIsASpeck(c: Float64Array, i: number, j: number): boolean {
  const size = (t: number): { area: number; longest: number } => {
    const o = t * 9;
    const e1 = [c[o + 3] - c[o], c[o + 4] - c[o + 1], c[o + 5] - c[o + 2]];
    const e2 = [c[o + 6] - c[o], c[o + 7] - c[o + 1], c[o + 8] - c[o + 2]];
    const e3 = [c[o + 6] - c[o + 3], c[o + 7] - c[o + 4], c[o + 8] - c[o + 5]];
    const n = crossV(e1, e2);
    return { area: Math.hypot(n[0], n[1], n[2]), longest: Math.max(Math.hypot(e1[0], e1[1], e1[2]), Math.hypot(e2[0], e2[1], e2[2]), Math.hypot(e3[0], e3[1], e3[2])) };
  };
  const a = size(i);
  const b = size(j);
  const [small, big] = a.area <= b.area ? [i, j] : [j, i];
  const s = a.area <= b.area ? a : b;
  if (s.longest < SPECK) return true;
  // A small triangle lying within 30 µm of the other's plane is on the surface as far
  // as any print can tell, even when its corners are on both sides of it.
  if (s.area / 2 < SHALLOW_AREA) {
    const o = big * 9;
    const n = crossV(
      [c[o + 3] - c[o], c[o + 4] - c[o + 1], c[o + 5] - c[o + 2]],
      [c[o + 6] - c[o], c[o + 7] - c[o + 1], c[o + 8] - c[o + 2]],
    );
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-14) return false;
    let deepest = 0;
    for (let k = 0; k < 3; k++) {
      const q = small * 9 + k * 3;
      deepest = Math.max(deepest, Math.abs(((c[q] - c[o]) * n[0] + (c[q + 1] - c[o + 1]) * n[1] + (c[q + 2] - c[o + 2]) * n[2]) / l));
    }
    return deepest < SHALLOW;
  }
  return false;
}

/** A crossing triangle this small (mm²) that stays within SHALLOW of the other's plane is a speck of the surface. */
const SHALLOW_AREA = 0.05;
const SHALLOW = 0.03;

/**
 * Positions are float32 millimetres and the kernel welds the result at 1e-3 mm
 * (WELD_TOLERANCE in kernel.ts). A vertex within 30 µm of the other triangle's
 * plane (the scale below which no printer resolves a surface, and of the boolean's
 * own rounding where several cutters meet) is part of the surface, not a crossing.
 * Such pairs are classified as coplanar and go through the 2-D overlap test instead
 * of the 3-D SAT, which cannot tell a contact from a crossing. This is a
 * classification scale, not a blanket intersection tolerance: a real crossing has
 * vertices well on both sides.
 */
const CONTACT_EPS = 1e-3;

/**
 * True when all three corners of triangle `b` lie farther than CONTACT_EPS to one
 * side of triangle `a`'s plane: then nothing of `b` can touch `a`, and
 * `trianglesIntersect` answers false for the pair whatever the rest of its tests
 * say. It is that function's own first test, done on plain numbers: nearly every
 * pair a broad phase proposes is cleared here, without the dozens of small arrays
 * the full test builds. The plane is made exactly as there (cross of AB and BC).
 */
function clearOfPlane(c: Float64Array, a: number, b: number): boolean {
  const o = a * 9;
  const abx = c[o + 3] - c[o];
  const aby = c[o + 4] - c[o + 1];
  const abz = c[o + 5] - c[o + 2];
  const bcx = c[o + 6] - c[o + 3];
  const bcy = c[o + 7] - c[o + 4];
  const bcz = c[o + 8] - c[o + 5];
  const nx = aby * bcz - abz * bcy;
  const ny = abz * bcx - abx * bcz;
  const nz = abx * bcy - aby * bcx;
  const l = Math.hypot(nx, ny, nz);
  if (l < 1e-14) return false; // degenerate: the full test makes the call
  let above = 0;
  let below = 0;
  for (let k = 0; k < 3; k++) {
    const q = b * 9 + k * 3;
    const d = ((c[q] - c[o]) * nx + (c[q + 1] - c[o + 1]) * ny + (c[q + 2] - c[o + 2]) * nz) / l;
    if (d > CONTACT_EPS) above++;
    else if (d < -CONTACT_EPS) below++;
  }
  return above === 3 || below === 3;
}

const planeA = new Float64Array(3);
const planeB = new Float64Array(3);
const outlineP = new Float64Array(6);
const outlineQ = new Float64Array(6);

/** Unit-free normal of triangle `t` (cross of AB and BC, as `trianglesIntersect` has it) into `out`; its length. */
function normalOf(c: Float64Array, t: number, out: Float64Array): number {
  const o = t * 9;
  const abx = c[o + 3] - c[o];
  const aby = c[o + 4] - c[o + 1];
  const abz = c[o + 5] - c[o + 2];
  const bcx = c[o + 6] - c[o + 3];
  const bcy = c[o + 7] - c[o + 4];
  const bcz = c[o + 8] - c[o + 5];
  out[0] = aby * bcz - abz * bcy;
  out[1] = abz * bcx - abx * bcz;
  out[2] = abx * bcy - aby * bcx;
  return Math.hypot(out[0], out[1], out[2]);
}

/** Whether all three corners of triangle `b` are within CONTACT_EPS of triangle `a`'s plane. */
function onPlane(c: Float64Array, a: number, b: number, normal: Float64Array, length: number): boolean {
  const o = a * 9;
  for (let k = 0; k < 3; k++) {
    const q = b * 9 + k * 3;
    const d = ((c[q] - c[o]) * normal[0] + (c[q + 1] - c[o + 1]) * normal[1] + (c[q + 2] - c[o + 2]) * normal[2]) / length;
    if (!(Math.abs(d) <= CONTACT_EPS)) return false;
  }
  return true;
}

/**
 * Two triangles lying in one plane (the neighbours across a flat face of a large
 * part, whose boxes touch) whose outlines are plainly apart: `trianglesIntersect`
 * would run its 2-D separating-axis test and answer false, which this does with no
 * allocation. False is "do not know": the pair may overlap, is not coplanar, or is
 * degenerate, and the full test decides. The same axes, the same projection and the
 * same tolerance as `coplanarOverlap2D`.
 */
function coplanarApart(c: Float64Array, i: number, j: number): boolean {
  const l1 = normalOf(c, i, planeA);
  const l2 = normalOf(c, j, planeB);
  if (l1 < 1e-14 || l2 < 1e-14) return false;
  if (!onPlane(c, i, j, planeA, l1) || !onPlane(c, j, i, planeB, l2)) return false;

  // project out the dominant axis of the first normal
  const ax = Math.abs(planeA[0]);
  const ay = Math.abs(planeA[1]);
  const az = Math.abs(planeA[2]);
  const drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
  const first = drop === 0 ? 1 : 0;
  const second = drop === 2 ? 1 : 2;
  for (let k = 0; k < 3; k++) {
    outlineP[k * 2] = c[i * 9 + k * 3 + first];
    outlineP[k * 2 + 1] = c[i * 9 + k * 3 + second];
    outlineQ[k * 2] = c[j * 9 + k * 3 + first];
    outlineQ[k * 2 + 1] = c[j * 9 + k * 3 + second];
  }
  const eps = 1e-9;
  for (let side = 0; side < 2; side++) {
    const poly = side === 0 ? outlineP : outlineQ;
    for (let k = 0; k < 3; k++) {
      const n = (k + 1) % 3;
      const axisX = poly[k * 2 + 1] - poly[n * 2 + 1];
      const axisY = poly[n * 2] - poly[k * 2];
      const l = Math.hypot(axisX, axisY);
      if (l < 1e-12) continue;
      const ux = axisX / l;
      const uy = axisY / l;
      let min1 = Infinity, max1 = -Infinity, min2 = Infinity, max2 = -Infinity;
      for (let v = 0; v < 3; v++) {
        const d1 = outlineP[v * 2] * ux + outlineP[v * 2 + 1] * uy;
        if (d1 < min1) min1 = d1;
        if (d1 > max1) max1 = d1;
        const d2 = outlineQ[v * 2] * ux + outlineQ[v * 2 + 1] * uy;
        if (d2 < min2) min2 = d2;
        if (d2 > max2) max2 = d2;
      }
      if (max1 <= min2 + eps || max2 <= min1 + eps) return true;
    }
  }
  return false;
}

const crossingI = new Float64Array(3);
const crossingJ = new Float64Array(3);

/**
 * Where the edge of triangle `t` opposite its shared corner crosses the plane of
 * triangle `plane`, written to `out`, when its two corners lie strictly on
 * opposite sides of that plane (the rule `trianglesIntersect` uses for a real
 * crossing). False when they do not, or when the plane is degenerate.
 */
function freeEdgeCrossing(
  c: Float64Array,
  plane: number,
  t: number,
  shared: number,
  normal: Float64Array,
  length: number,
  out: Float64Array,
): boolean {
  const o = plane * 9;
  const first = t * 9 + (shared === 0 ? 1 : 0) * 3;
  const second = t * 9 + (shared === 2 ? 1 : 2) * 3;
  const d1 = ((c[first] - c[o]) * normal[0] + (c[first + 1] - c[o + 1]) * normal[1] + (c[first + 2] - c[o + 2]) * normal[2]) / length;
  const d2 = ((c[second] - c[o]) * normal[0] + (c[second + 1] - c[o + 1]) * normal[1] + (c[second + 2] - c[o + 2]) * normal[2]) / length;
  if (!((d1 > CONTACT_EPS && d2 < -CONTACT_EPS) || (d1 < -CONTACT_EPS && d2 > CONTACT_EPS))) return false;
  const s = d1 / (d1 - d2);
  out[0] = c[first] + s * (c[second] - c[first]);
  out[1] = c[first + 1] + s * (c[second + 1] - c[first + 1]);
  out[2] = c[first + 2] + s * (c[second + 2] - c[first + 2]);
  return true;
}

/** A crossing must reach this far (mm) from the shared corner; closer is the corner contact itself. */
const SHARED_CORNER_REACH = 1e-6;

/**
 * Whether a pair of triangles sharing exactly one corner crosses away from it.
 * The shared corner lies on both planes, so every projection of the pair meets
 * there and the generic triangle test cannot tell that contact from a fold.
 *
 * A real crossing needs the free corners of each triangle strictly on opposite
 * sides of the other's plane (the same rule `trianglesIntersect` applies). The
 * two planes then meet along a line through the shared corner, and each triangle
 * meets that line in a segment from the corner to the point where its free edge
 * crosses the other plane. The triangles overlap exactly where those two
 * segments overlap: they cross when the segments leave the corner in the same
 * direction, and only touch at the corner when they leave in opposite ones.
 * Coplanar pairs and corner contacts therefore stay unflagged, as before.
 */
function crossesAwayFromSharedCorner(c: Float64Array, i: number, j: number, si: number, sj: number): boolean {
  // P_j: where j's free edge crosses i's plane.
  const li = normalOf(c, i, planeA);
  if (li < 1e-14 || !freeEdgeCrossing(c, i, j, sj, planeA, li, crossingJ)) return false;
  // P_i: where i's free edge crosses j's plane.
  const lj = normalOf(c, j, planeB);
  if (lj < 1e-14 || !freeEdgeCrossing(c, j, i, si, planeB, lj, crossingI)) return false;

  const o = i * 9 + si * 3;
  const ax = crossingI[0] - c[o];
  const ay = crossingI[1] - c[o + 1];
  const az = crossingI[2] - c[o + 2];
  const bx = crossingJ[0] - c[o];
  const by = crossingJ[1] - c[o + 1];
  const bz = crossingJ[2] - c[o + 2];
  if (Math.hypot(ax, ay, az) < SHARED_CORNER_REACH || Math.hypot(bx, by, bz) < SHARED_CORNER_REACH) return false;
  // P_i and P_j both lie on the planes' intersection line, so the dot product is
  // positive when they leave the corner the same way and negative when opposite.
  return ax * bx + ay * by + az * bz > 0;
}

function trianglesIntersect(c: Float64Array, i: number, j: number): boolean {
  const A = [c[i * 9], c[i * 9 + 1], c[i * 9 + 2]];
  const B = [c[i * 9 + 3], c[i * 9 + 4], c[i * 9 + 5]];
  const C = [c[i * 9 + 6], c[i * 9 + 7], c[i * 9 + 8]];
  const D = [c[j * 9], c[j * 9 + 1], c[j * 9 + 2]];
  const E = [c[j * 9 + 3], c[j * 9 + 4], c[j * 9 + 5]];
  const F = [c[j * 9 + 6], c[j * 9 + 7], c[j * 9 + 8]];

  const e1 = [subV(B, A), subV(C, B), subV(A, C)];
  const e2 = [subV(E, D), subV(F, E), subV(D, F)];
  const n1 = crossV(e1[0], e1[1]);
  const n2 = crossV(e2[0], e2[1]);
  const l1 = Math.hypot(n1[0], n1[1], n1[2]);
  const l2 = Math.hypot(n2[0], n2[1], n2[2]);
  if (l1 < 1e-14 || l2 < 1e-14) return false; // degenerate triangle

  const eps = 1e-9;
  // Corners within CONTACT_EPS of the other plane make a pair coplanar (see there).
  const sd = [D, E, F].map((v) => dot3(subV(v, A), n1) / l1);
  const st = [A, B, C].map((v) => dot3(subV(v, D), n2) / l2);
  const coplanar =
    sd.every((s) => Math.abs(s) <= CONTACT_EPS) &&
    st.every((s) => Math.abs(s) <= CONTACT_EPS);

  if (coplanar) {
    // the 3-D axes all collapse, so test the 2-D outlines instead
    return coplanarOverlap2D([A, B, C], [D, E, F], n1);
  }

  // A real crossing needs vertices strictly on both sides of the other plane.
  // One-sided contact (an edge or vertex lying on the plane) is not a crossing.
  if (Math.max(...sd) <= CONTACT_EPS || Math.min(...sd) >= -CONTACT_EPS) return false;
  if (Math.max(...st) <= CONTACT_EPS || Math.min(...st) >= -CONTACT_EPS) return false;

  const axes: number[][] = [n1, n2];
  for (let a = 0; a < 3; a++) {
    for (let b = 0; b < 3; b++) {
      const x = crossV(e1[a], e2[b]);
      if (Math.hypot(x[0], x[1], x[2]) > 1e-12) axes.push(x);
    }
  }
  const tri1 = [A, B, C];
  const tri2 = [D, E, F];
  for (const ax of axes) {
    const l = Math.hypot(ax[0], ax[1], ax[2]);
    if (l < 1e-12) continue;
    const u = [ax[0] / l, ax[1] / l, ax[2] / l];
    let min1 = Infinity, max1 = -Infinity, min2 = Infinity, max2 = -Infinity;
    for (const v of tri1) {
      const d = v[0] * u[0] + v[1] * u[1] + v[2] * u[2];
      if (d < min1) min1 = d;
      if (d > max1) max1 = d;
    }
    for (const v of tri2) {
      const d = v[0] * u[0] + v[1] * u[1] + v[2] * u[2];
      if (d < min2) min2 = d;
      if (d > max2) max2 = d;
    }
    if (max1 < min2 - eps || max2 < min1 - eps) return false;
  }
  return true;
}

const dot3 = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** 2-D separating-axis test for two coplanar triangles (project out the normal). */
function coplanarOverlap2D(t1: number[][], t2: number[][], n: number[]): boolean {
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  const drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
  const proj = (p: number[]) => (drop === 0 ? [p[1], p[2]] : drop === 1 ? [p[0], p[2]] : [p[0], p[1]]);
  const P = t1.map(proj);
  const Q = t2.map(proj);
  const eps = 1e-9;
  const axes: number[][] = [];
  for (const poly of [P, Q]) {
    for (let k = 0; k < 3; k++) {
      const a = poly[k];
      const b = poly[(k + 1) % 3];
      axes.push([a[1] - b[1], b[0] - a[0]]);
    }
  }
  for (const axis of axes) {
    const l = Math.hypot(axis[0], axis[1]);
    if (l < 1e-12) continue;
    const u = [axis[0] / l, axis[1] / l];
    let min1 = Infinity, max1 = -Infinity, min2 = Infinity, max2 = -Infinity;
    for (const v of P) {
      const d = v[0] * u[0] + v[1] * u[1];
      if (d < min1) min1 = d;
      if (d > max1) max1 = d;
    }
    for (const v of Q) {
      const d = v[0] * u[0] + v[1] * u[1];
      if (d < min2) min2 = d;
      if (d > max2) max2 = d;
    }
    if (max1 <= min2 + eps || max2 <= min1 + eps) return false;
  }
  // They overlap. Two sheets within a micron of each other that share less than a
  // few hundredths of a millimetre squared are the boolean's rounding of two
  // nearly coincident surfaces (float32 positions are a micron apart at 20 mm):
  // far below what a slicer resolves, and not a fold in the surface.
  return overlapArea(P, Q) > COPLANAR_OVERLAP_AREA;
}

/** Smallest area (mm²) two coplanar triangles must share to count as overlapping. */
const COPLANAR_OVERLAP_AREA = 1e-3;

/** Area of the intersection of two triangles in the plane (Sutherland–Hodgman). */
function overlapArea(subject: number[][], clip: number[][]): number {
  const orientation = (p: number[][]) => (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0]);
  const ccw = (p: number[][]) => (orientation(p) >= 0 ? p : [p[0], p[2], p[1]]);
  const c = ccw(clip);
  let poly = ccw(subject);
  for (let k = 0; k < 3 && poly.length > 0; k++) {
    const a = c[k];
    const b = c[(k + 1) % 3];
    const side = (p: number[]) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    const next: number[][] = [];
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      const sp = side(p);
      const sq = side(q);
      if (sp >= 0) next.push(p);
      if (sp >= 0 !== sq >= 0) {
        const t = sp / (sp - sq);
        next.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
      }
    }
    poly = next;
  }
  let twice = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    twice += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(twice) / 2;
}

const subV = (a: number[], b: number[]): number[] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const crossV = (a: number[], b: number[]): number[] => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

// ---------------------------------------------------------------------------
// STL writer
// ---------------------------------------------------------------------------

