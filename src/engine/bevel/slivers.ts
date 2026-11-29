/**
 * Sliver triangles of a finished mesh.
 *
 * Where the boolean cuts a face along a line that other vertices happen to lie on, it
 * leaves triangles whose three corners are all but in a line: a few millimetres long and
 * a fraction of a micron tall. They add nothing to the shape and several tools complain of
 * them (a triangle that reads as zero-area once it is rounded to single precision, a normal
 * that is noise). Two things take them out without changing the surface by more than their
 * own height:
 *
 *  - Flipping the long edge of a sliver (p, q), the one opposite its middle corner `r`, to
 *    join `r` to the corner `s` across it replaces the sliver and its neighbour by two sound
 *    triangles over the same quadrilateral. No vertex is added, removed or moved.
 *  - A needle (two long edges and one of a few microns, whose tip is two corners all but on
 *    one another) cannot be flipped into anything sounder, so its short edge is collapsed:
 *    the two corners merge, at the one that belongs to the part's own surface when there is
 *    such a one (that never moves) and halfway otherwise, which moves nothing by more than
 *    half of `NEEDLE_EDGE`. A collapse is refused when it would pinch the surface (the usual
 *    link condition) or turn any triangle round it.
 */

type V3 = [number, number, number];

/** A triangle whose smallest altitude (mm) is below this is a sliver. */
export const SLIVER_ALTITUDE = 1e-3;
/** The shortest edge of a needle is collapsed only if it is no longer than this (mm). */
export const NEEDLE_EDGE = 0.02;
/**
 * Both ends of a needle's short edge may belong to the part's own surface (the cut ran along
 * it): they merge halfway all the same when they are this close (mm), no more than a few
 * single-precision steps of a part's coordinates.
 */
const PINNED_EDGE = 0.01;
/** A collapse may turn a triangle no further than this (cosine of the angle). */
const TURN_COS = 0.25;

export interface SliverResult {
  positions: Float32Array;
  indices: Uint32Array;
  /** 1 for the input triangles that survive, parallel to the input (flipped ones keep their place) */
  keep: Uint8Array;
  flipped: number;
  collapsed: number;
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

/** Smallest altitude and unit normal (null when there is no area at all) of the triangle a, b, c. */
function shape(a: V3, b: V3, c: V3): { height: number; normal: V3 | null } {
  const n = cross(sub(b, a), sub(c, a));
  const l = len(n);
  const longest = Math.max(len(sub(b, a)), len(sub(c, a)), len(sub(c, b)));
  return { height: longest > 0 ? l / longest : 0, normal: l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : null };
}

/**
 * Take the slivers out of an indexed mesh. `bevel[t]` is 1 for the triangles a cutter made
 * and 0 for the part's own (null: all are free to move). Returns null when there is nothing
 * to do.
 */
export function cleanSlivers(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  bevel: ArrayLike<number> | null,
  altitude = SLIVER_ALTITUDE,
): SliverResult | null {
  const T = indices.length / 3;
  const V = positions.length / 3;
  // the edge keys below hold two vertex ids in one double
  if (V > 2_000_000 || T === 0) return null;

  const pos = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i++) pos[i] = positions[i];
  const tri = Uint32Array.from(indices);
  const alive = new Uint8Array(T).fill(1);
  const point = (v: number): V3 => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
  const heightOf = (t: number): number => shape(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2])).height;

  // any sliver at all? (scalar arithmetic: this runs over every triangle of every result)
  let any = false;
  for (let t = 0; t < T && !any; t++) {
    const a = tri[t * 3] * 3;
    const b = tri[t * 3 + 1] * 3;
    const c = tri[t * 3 + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const wx = pos[c] - pos[b];
    const wy = pos[c + 1] - pos[b + 1];
    const wz = pos[c + 2] - pos[b + 2];
    const n2 = (uy * vz - uz * vy) ** 2 + (uz * vx - ux * vz) ** 2 + (ux * vy - uy * vx) ** 2;
    const longest2 = Math.max(ux * ux + uy * uy + uz * uz, vx * vx + vy * vy + vz * vz, wx * wx + wy * wy + wz * wz);
    // the smallest altitude is twice the area over the longest edge: n / longest < altitude
    if (n2 < altitude * altitude * longest2) any = true;
  }
  if (!any) return null;

  // edge (min, max) -> the live triangles on it
  const edge = new Map<number, number[]>();
  const keyOf = (a: number, b: number): number => (a < b ? a * 4294967296 + b : b * 4294967296 + a);
  const add = (a: number, b: number, t: number) => {
    const k = keyOf(a, b);
    const list = edge.get(k);
    if (list) list.push(t);
    else edge.set(k, [t]);
  };
  const remove = (a: number, b: number, t: number) => {
    const k = keyOf(a, b);
    const list = edge.get(k);
    if (!list) return;
    const i = list.indexOf(t);
    if (i >= 0) list.splice(i, 1);
    if (list.length === 0) edge.delete(k);
  };
  for (let t = 0; t < T; t++) for (let k = 0; k < 3; k++) add(tri[t * 3 + k], tri[t * 3 + ((k + 1) % 3)], t);

  let flipped = 0;
  const flipPass = (): boolean => {
    let changed = false;
    for (let t = 0; t < T; t++) {
      if (!alive[t]) continue;
      const a = tri[t * 3];
      const b = tri[t * 3 + 1];
      const c = tri[t * 3 + 2];
      const pa = point(a);
      const pb = point(b);
      const pc = point(c);
      const own = shape(pa, pb, pc);
      if (!(own.height < altitude)) continue;
      // the long edge is the one opposite the middle corner
      const lengths = [len(sub(pb, pa)), len(sub(pc, pb)), len(sub(pa, pc))]; // edge k: corner k -> k + 1
      let k = 0;
      for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
      const p = tri[t * 3 + k];
      const q = tri[t * 3 + ((k + 1) % 3)];
      const r = tri[t * 3 + ((k + 2) % 3)];
      const others = (edge.get(keyOf(p, q)) ?? []).filter((o) => o !== t);
      if (others.length !== 1) continue;
      const u = others[0];
      // the neighbour runs q -> p; its third corner is s
      let s = -1;
      for (let i = 0; i < 3; i++) {
        if (tri[u * 3 + i] === q && tri[u * 3 + ((i + 1) % 3)] === p) s = tri[u * 3 + ((i + 2) % 3)];
      }
      if (s < 0 || s === r) continue;
      if (edge.has(keyOf(r, s))) continue; // the new edge would be a second one
      const pp = point(p);
      const pq = point(q);
      const pr = point(r);
      const ps = point(s);
      const first = shape(pr, pp, ps); // (r, p, s)
      const second = shape(pr, ps, pq); // (r, s, q)
      const neighbour = shape(point(tri[u * 3]), point(tri[u * 3 + 1]), point(tri[u * 3 + 2]));
      if (!first.normal || !second.normal || !neighbour.normal) continue;
      // both must be sounder than the sliver was
      if (!(Math.min(first.height, second.height) > Math.max(2 * own.height, 2e-5))) continue;
      // the quadrilateral must be convex across the flipped edge: the new triangles face the way
      // the neighbour does and each other (a flip across a fold, or a dent, would turn one over)
      if (dot(first.normal, neighbour.normal) < 0.5 || dot(second.normal, neighbour.normal) < 0.5) continue;
      if (dot(first.normal, second.normal) < 0.5) continue;

      tri[t * 3] = r;
      tri[t * 3 + 1] = p;
      tri[t * 3 + 2] = s;
      tri[u * 3] = r;
      tri[u * 3 + 1] = s;
      tri[u * 3 + 2] = q;
      remove(p, q, t);
      remove(p, q, u);
      remove(q, r, t);
      remove(r, p, t);
      remove(s, q, u);
      remove(p, s, u);
      add(r, p, t);
      add(p, s, t);
      add(s, r, t);
      add(r, s, u);
      add(s, q, u);
      add(q, r, u);
      flipped++;
      changed = true;
    }
    return changed;
  };
  for (let pass = 0; pass < 4 && flipPass(); pass++);

  // --- needles ------------------------------------------------------------------------
  let collapsed = 0;
  const needles: number[] = [];
  for (let t = 0; t < T; t++) if (alive[t] && heightOf(t) < altitude) needles.push(t);
  if (needles.length > 0) {
    const core = new Set<number>();
    for (const t of needles) for (let k = 0; k < 3; k++) core.add(tri[t * 3 + k]);
    const around = new Map<number, number[]>();
    for (let t = 0; t < T; t++) {
      for (let k = 0; k < 3; k++) {
        const v = tri[t * 3 + k];
        if (!core.has(v)) continue;
        const list = around.get(v);
        if (list) list.push(t);
        else around.set(v, [t]);
      }
    }
    const trianglesOf = (v: number): number[] => around.get(v) ?? [];
    const neighbours = (v: number): Set<number> => {
      const out = new Set<number>();
      for (const t of trianglesOf(v)) {
        if (!alive[t]) continue;
        for (let k = 0; k < 3; k++) if (tri[t * 3 + k] !== v) out.add(tri[t * 3 + k]);
      }
      return out;
    };
    const isPinned = (v: number): boolean => {
      if (!bevel) return false;
      for (const t of trianglesOf(v)) if (alive[t] && !bevel[t]) return true;
      return false;
    };
    const normalOf = (t: number, a: number, b: number, target: V3 | null): V3 | null => {
      const p: V3[] = [];
      for (let k = 0; k < 3; k++) {
        const c = tri[t * 3 + k];
        p.push(target && (c === a || c === b) ? target : point(c));
      }
      return shape(p[0], p[1], p[2]).normal;
    };
    for (const t of needles) {
      if (!alive[t] || !(heightOf(t) < altitude)) continue;
      // its shortest edge
      let k = 0;
      const ends = [0, 1, 2].map((i) => [tri[t * 3 + i], tri[t * 3 + ((i + 1) % 3)]]);
      const lengths = ends.map(([x, y]) => len(sub(point(x), point(y))));
      for (let i = 1; i < 3; i++) if (lengths[i] < lengths[k]) k = i;
      if (!(lengths[k] <= NEEDLE_EDGE)) continue;
      const [a, b] = ends[k];
      const both = (edge.get(keyOf(a, b)) ?? []).slice();
      if (both.length !== 2) continue;
      const opposite = both.map((o) => {
        for (let i = 0; i < 3; i++) if (tri[o * 3 + i] !== a && tri[o * 3 + i] !== b) return tri[o * 3 + i];
        return -1;
      });
      if (opposite[0] === opposite[1] || opposite.includes(-1)) continue;
      // the link condition: the two ends have only the corners opposite the edge in common
      const na = neighbours(a);
      const nb = neighbours(b);
      let common = 0;
      for (const v of na) if (v !== b && nb.has(v)) common++;
      if (common !== 2) continue;
      const pinnedA = isPinned(a);
      const pinnedB = isPinned(b);
      if (pinnedA && pinnedB && !(lengths[k] <= PINNED_EDGE)) continue;
      const pa = point(a);
      const pb = point(b);
      const halfway: V3 = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2];
      const target: V3 = pinnedA && pinnedB ? halfway : pinnedA ? pa : pinnedB ? pb : halfway;
      // nothing around the merged corner may turn over
      let sound = true;
      const seen = new Set<number>(both);
      for (const v of [a, b]) {
        for (const o of trianglesOf(v)) {
          if (!alive[o] || seen.has(o)) continue;
          seen.add(o);
          const before = normalOf(o, a, b, null);
          const after = normalOf(o, a, b, target);
          if (before && (!after || dot(before, after) < TURN_COS)) {
            sound = false;
            break;
          }
        }
        if (!sound) break;
      }
      if (!sound) continue;
      // merge b into a
      pos[a * 3] = target[0];
      pos[a * 3 + 1] = target[1];
      pos[a * 3 + 2] = target[2];
      const listA = around.get(a)!;
      for (const o of trianglesOf(b)) {
        if (!alive[o] || both.includes(o)) continue;
        for (let i = 0; i < 3; i++) {
          if (tri[o * 3 + i] === b) {
            const next = tri[o * 3 + ((i + 1) % 3)];
            const prev = tri[o * 3 + ((i + 2) % 3)];
            remove(b, next, o);
            remove(prev, b, o);
            tri[o * 3 + i] = a;
            add(a, next, o);
            add(prev, a, o);
          }
        }
        listA.push(o);
      }
      for (const o of both) {
        alive[o] = 0;
        for (let i = 0; i < 3; i++) remove(tri[o * 3 + i], tri[o * 3 + ((i + 1) % 3)], o);
      }
      collapsed++;
    }
    // the collapses may have left corners in a line: flip those away
    if (collapsed > 0) for (let pass = 0; pass < 4 && flipPass(); pass++);
  }
  if (flipped === 0 && collapsed === 0) return null;

  // --- compact ------------------------------------------------------------------------
  const remap = new Int32Array(V).fill(-1);
  const outPositions: number[] = [];
  const outIndices: number[] = [];
  for (let t = 0; t < T; t++) {
    if (!alive[t]) continue;
    for (let k = 0; k < 3; k++) {
      const v = tri[t * 3 + k];
      if (remap[v] < 0) {
        remap[v] = outPositions.length / 3;
        outPositions.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
      }
      outIndices.push(remap[v]);
    }
  }
  return { positions: Float32Array.from(outPositions), indices: Uint32Array.from(outIndices), keep: alive, flipped, collapsed };
}
