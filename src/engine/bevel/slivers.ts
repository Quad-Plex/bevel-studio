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
 *  - A triangle of no area at all (three corners exactly in a line, which a T-junction closed by
 *    the boolean leaves) whose middle corner has only the two triangles of the face beside it:
 *    the three become one triangle over the same surface, and the corner is gone. Nothing is
 *    moved or made thin, which a flip or a collapse could not promise (a flip of one leaves a
 *    triangle as thin as the neighbour it was cut from).
 *  - Last, a triangle still of no area (its neighbours are slivers too, and nothing may move by what
 *    a collapse or a flip would take) has its middle corner moved a few single-precision steps (10 nm
 *    at the least, each corner by its own multiple of it, so that a run of them along one line does not
 *    stay on it) toward the far corner of a sound triangle beside it: the triangle has an area an STL
 *    keeps, and the part changes by a hundred-millionth of a cubic millimetre.
 *  - A needle (two long edges and one of tens of microns, whose tip is two corners all but on
 *    one another) cannot be flipped into anything sounder, so its short edge is collapsed:
 *    the two corners merge, at the one that belongs to the part's own surface when there is
 *    such a one (that never moves) and halfway otherwise, which moves nothing by more than
 *    half of `NEEDLE_EDGE`. A collapse is refused when it would pinch the surface (the usual
 *    link condition) or turn any triangle round it.
 */

import { AREA_EPS } from '../meta';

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

/** A triangle whose smallest altitude (mm) is below this has no area to speak of: its corners are in a line. */
const DEGENERATE_ALTITUDE = 1e-7;
/** A triangle whose area is below this (mm²) is zero-area to the export gate (`meta.ts`). */
const DEGENERATE_AREA = AREA_EPS;
/** The least a corner is moved to give a triangle of no area one (mm). */
const NUDGE_MIN = 1e-5;

export interface SliverResult {
  positions: Float32Array;
  indices: Uint32Array;
  /** 1 for the input triangles that survive, parallel to the input (flipped ones keep their place) */
  keep: Uint8Array;
  flipped: number;
  collapsed: number;
  /** triangles of no area merged away with the two beside them */
  merged: number;
  /** triangles of no area given one by moving a corner a few nanometres to a tenth of a micrometre */
  nudged: number;
}

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

/** Smallest altitude, triangle area and unit normal (null when there is no area at all) of the triangle a, b, c. */
function shape(a: V3, b: V3, c: V3): { height: number; area: number; normal: V3 | null } {
  const n = cross(sub(b, a), sub(c, a));
  const l = len(n);
  const longest = Math.max(len(sub(b, a)), len(sub(c, a)), len(sub(c, b)));
  return {
    height: longest > 0 ? l / longest : 0,
    area: l / 2,
    normal: l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : null,
  };
}

/** Whether a triangle is "no area" for the export gate: flat in height or under its area threshold. */
function noArea(a: V3, b: V3, c: V3): boolean {
  const s = shape(a, b, c);
  return s.height < DEGENERATE_ALTITUDE || s.area < DEGENERATE_AREA;
}

/**
 * Take the slivers out of an indexed mesh. `bevel[t]` is 1 for the triangles a cutter made
 * and 0 for the part's own (null: all are free to move). Returns null when there is nothing
 * to do. `scale` shrinks the needle and pinned-edge limits for a bevel narrower than the slivers
 * are small (the caller passes `altitude` scaled the same way): at a width of 0.02 mm the
 * triangles of the bevel's own strip are as thin as the limits, and the cleanup took the bevel off.
 * `level` 2 is all of it; 1 leaves the needles' short edges alone; 0 only merges and nudges (the flips
 * across the warped quads of a twisted part change the surface by a little, and a bevel narrower
 * than that has no volume to spare).
 */
export function cleanSlivers(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  bevel: ArrayLike<number> | null,
  altitude = SLIVER_ALTITUDE,
  scale = 1,
  level: 0 | 1 | 2 = 2,
): SliverResult | null {
  const collapse = level >= 2;
  const flips = level >= 1;
  const needleEdge = NEEDLE_EDGE * scale;
  const pinnedEdge = PINNED_EDGE * scale;
  const T = indices.length / 3;
  const V = positions.length / 3;
  // the edge keys below hold two vertex ids in one double
  if (V > 2_000_000 || T === 0) return null;

  const pos = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i++) pos[i] = positions[i];
  const tri = Uint32Array.from(indices);
  const alive = new Uint8Array(T).fill(1);
  const point = (v: number): V3 => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];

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
    // the smallest altitude is twice the area over the longest edge: n / longest < altitude.
    // Also catch a tiny triangle whose area is below the export gate's zero-area limit even
    // when its altitude is above a large-result cleanup threshold.
    if (n2 < altitude * altitude * longest2 || n2 < (2 * DEGENERATE_AREA) ** 2) any = true;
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

  // --- triangles of no area -----------------------------------------------------------
  let merged = 0;
  const mergePass = (): boolean => {
    const bad: number[] = [];
    for (let t = 0; t < T; t++) {
      if (!alive[t]) continue;
      if (noArea(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2]))) bad.push(t);
    }
    if (bad.length === 0) return false;
    // the triangles at each middle corner, counted once for all of them
    const corners = new Set<number>();
    const middleOf = new Map<number, number>();
    for (const t of bad) {
      const lengths = [0, 1, 2].map((k) => len(sub(point(tri[t * 3 + ((k + 1) % 3)]), point(tri[t * 3 + k]))));
      let k = 0;
      for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
      const middle = tri[t * 3 + ((k + 2) % 3)];
      middleOf.set(t, middle);
      corners.add(middle);
    }
    const at = new Map<number, number[]>();
    for (let t = 0; t < T; t++) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const v = tri[t * 3 + k];
        if (!corners.has(v)) continue;
        const list = at.get(v);
        if (list) list.push(t);
        else at.set(v, [t]);
      }
    }
    let changed = false;
    for (const t of bad) {
      if (!alive[t]) continue;
      const b = middleOf.get(t)!;
      const around = (at.get(b) ?? []).filter((o) => alive[o]);
      if (around.length !== 3 || !around.includes(t)) continue;
      // the degenerate triangle runs (c, a, b) with its long edge c -> a; the face beside it
      // has b -> a on one triangle and c -> b on the other
      let k = 0;
      const lengths = [0, 1, 2].map((i) => len(sub(point(tri[t * 3 + ((i + 1) % 3)]), point(tri[t * 3 + i]))));
      for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
      const c = tri[t * 3 + k];
      const a = tri[t * 3 + ((k + 1) % 3)];
      const directed = (o: number, from: number, to: number): number => {
        for (let i = 0; i < 3; i++) if (tri[o * 3 + i] === from && tri[o * 3 + ((i + 1) % 3)] === to) return tri[o * 3 + ((i + 2) % 3)];
        return -1;
      };
      let x = -1;
      let y = -1;
      let p = -1;
      for (const o of around) {
        if (o === t) continue;
        const px = directed(o, b, a);
        const py = directed(o, c, b);
        if (px >= 0) {
          x = o;
          p = px;
        } else if (py >= 0) y = o;
      }
      if (x < 0 || y < 0 || p < 0 || directed(y, c, b) !== p || p === a || p === c) continue;
      // the corner has to lie between the other two, on their line
      if (!(dot(sub(point(a), point(b)), sub(point(c), point(b))) < 0)) continue;
      // the one triangle (a, p, c) keeps the face the way it faced
      const own = shape(point(a), point(p), point(c));
      const before = shape(point(b), point(a), point(p));
      if (!own.normal || (before.normal && dot(own.normal, before.normal) < 0.5)) continue;
      if (edge.has(keyOf(a, p)) && (edge.get(keyOf(a, p)) ?? []).some((o) => o !== x && (tri[o * 3] === a || tri[o * 3 + 1] === a || tri[o * 3 + 2] === a) && (tri[o * 3] === c || tri[o * 3 + 1] === c || tri[o * 3 + 2] === c))) continue;
      for (const [o, u, v] of [[t, c, a], [t, a, b], [t, b, c], [x, b, a], [x, a, p], [x, p, b], [y, c, b], [y, b, p], [y, p, c]] as [number, number, number][]) remove(u, v, o);
      tri[x * 3] = a;
      tri[x * 3 + 1] = p;
      tri[x * 3 + 2] = c;
      alive[t] = 0;
      alive[y] = 0;
      add(a, p, x);
      add(p, c, x);
      add(c, a, x);
      merged++;
      changed = true;
    }
    return changed;
  };
  for (let pass = 0; pass < 4 && mergePass(); pass++);

  let flipped = 0;
  const flipPass = (): boolean => {
    if (!flips) return false;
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
  for (let t = 0; t < T; t++) {
    if (!alive[t]) continue;
    const s = shape(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2]));
    if (s.height < altitude || s.area < DEGENERATE_AREA) needles.push(t);
  }
  if (needles.length > 0 && collapse) {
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
      if (!alive[t]) continue;
      const current = shape(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2]));
      if (!(current.height < altitude || current.area < DEGENERATE_AREA)) continue;
      // its shortest edge
      let k = 0;
      const ends = [0, 1, 2].map((i) => [tri[t * 3 + i], tri[t * 3 + ((i + 1) % 3)]]);
      const lengths = ends.map(([x, y]) => len(sub(point(x), point(y))));
      for (let i = 1; i < 3; i++) if (lengths[i] < lengths[k]) k = i;
      if (!(lengths[k] <= needleEdge)) continue;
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
      if (pinnedA && pinnedB && !(lengths[k] <= pinnedEdge)) continue;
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
    if (collapsed > 0) {
      for (let pass = 0; pass < 4 && mergePass(); pass++);
      for (let pass = 0; pass < 4 && flipPass(); pass++);
    }
  }

  // --- what is still flat ---------------------------------------------------------------
  let nudged = 0;
  {
    const still: number[] = [];
    for (let t = 0; t < T; t++) {
      if (alive[t] && noArea(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2]))) still.push(t);
    }
    const middles = new Map<number, number>(); // triangle -> its middle corner
    for (const t of still) {
      const lengths = [0, 1, 2].map((k) => len(sub(point(tri[t * 3 + ((k + 1) % 3)]), point(tri[t * 3 + k]))));
      let k = 0;
      for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
      middles.set(t, tri[t * 3 + ((k + 2) % 3)]);
    }
    // the sound triangles round each middle corner (a fan of triangles of no area has none beside it)
    const wanted = new Set(middles.values());
    const sound = new Map<number, number[]>();
    if (wanted.size > 0) {
      for (let t = 0; t < T; t++) {
        if (
          !alive[t] ||
          noArea(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2]))
        ) {
          continue;
        }
        for (let k = 0; k < 3; k++) {
          const v = tri[t * 3 + k];
          if (!wanted.has(v)) continue;
          const list = sound.get(v);
          if (list) list.push(t);
          else sound.set(v, [t]);
        }
      }
    }
    const moved = new Set<number>();
    for (const t of still) {
      const b = middles.get(t)!;
      if (moved.has(b)) continue;
      const lengths = [0, 1, 2].map((k) => len(sub(point(tri[t * 3 + ((k + 1) % 3)]), point(tri[t * 3 + k]))));
      let k = 0;
      for (let i = 1; i < 3; i++) if (lengths[i] > lengths[k]) k = i;
      const c = tri[t * 3 + k];
      const a = tri[t * 3 + ((k + 1) % 3)];
      const pc = point(c);
      const line = sub(point(a), pc);
      const l = len(line);
      if (!(l > 0)) continue;
      const along: V3 = [line[0] / l, line[1] / l, line[2] / l];
      const pb = point(b);
      // The far corner, off the line, of the sound triangle that reaches farthest
      // from it. If every neighbour is itself below the area limit, use any alive
      // triangle at the corner: a cluster of sub-threshold neighbours must still
      // have a direction to move in.
      let candidates = sound.get(b) ?? [];
      if (candidates.length === 0) {
        candidates = [];
        for (let o = 0; o < T; o++) {
          if (!alive[o] || o === t) continue;
          if (tri[o * 3] === b || tri[o * 3 + 1] === b || tri[o * 3 + 2] === b) candidates.push(o);
        }
      }
      let best: V3 | null = null;
      let far = 0;
      for (const o of candidates) {
        for (let i = 0; i < 3; i++) {
          const w = tri[o * 3 + i];
          if (w === b) continue;
          const off = sub(point(w), pb);
          const reach = dot(off, along);
          const perp: V3 = [off[0] - along[0] * reach, off[1] - along[1] * reach, off[2] - along[2] * reach];
          if (len(perp) > far) {
            far = len(perp);
            best = perp;
          }
        }
      }
      if (!best || !(far > 0)) continue;
      // The move is local: its scale is the triangle's own size, not how far the
      // part sits from the origin (a corner at 1e5 mm used to move 0.27 mm, which
      // is a dent). For a triangle of no area, the step must at least lift its
      // area over the export gate's threshold; the caps keep it near the geometry
      // already there (8 long edges and half the neighbour's extent).
      const local = Math.max(l, far);
      const required = (2.1 * DEGENERATE_AREA) / l;
      let step = Math.max(NUDGE_MIN, 8 * 1.2e-7 * local, required) * (1 + 3 * ((b * 0.6180339887498949) % 1));
      step = Math.min(step, 8 * l, 0.5 * far);
      const ox = pb[0], oy = pb[1], oz = pb[2];
      // The exported positions are float32. Round the moved corner before every
      // area check, so a move that rounds back under the threshold is rejected
      // rather than reported as a nudge.
      const nx = Math.fround(ox + (best[0] / far) * step);
      const ny = Math.fround(oy + (best[1] / far) * step);
      const nz = Math.fround(oz + (best[2] / far) * step);
      pos[b * 3] = nx;
      pos[b * 3 + 1] = ny;
      pos[b * 3 + 2] = nz;
      // Only a move that actually lifts every triangle at the corner over the
      // export gate's area threshold is reported as a nudge; otherwise put the
      // corner back. A cluster can share a corner between several sub-threshold
      // triangles, and fixing only the triggering one would leave another behind.
      let fixed = true;
      for (let o = 0; o < T && fixed; o++) {
        if (!alive[o]) continue;
        if (tri[o * 3] !== b && tri[o * 3 + 1] !== b && tri[o * 3 + 2] !== b) continue;
        if (shape(point(tri[o * 3]), point(tri[o * 3 + 1]), point(tri[o * 3 + 2])).area < DEGENERATE_AREA) {
          fixed = false;
        }
      }
      if (!fixed) {
        pos[b * 3] = ox;
        pos[b * 3 + 1] = oy;
        pos[b * 3 + 2] = oz;
        continue;
      }
      // At a far coordinate the move may be below one float32 step and round back
      // to where it was: that is not a nudge, and must not be reported as one.
      if (
        Math.fround(nx) === ox &&
        Math.fround(ny) === oy &&
        Math.fround(nz) === oz
      ) {
        pos[b * 3] = ox;
        pos[b * 3 + 1] = oy;
        pos[b * 3 + 2] = oz;
        continue;
      }
      moved.add(b);
      nudged++;
    }
  }
  if (flipped === 0 && collapsed === 0 && merged === 0 && nudged === 0) return null;
  // A cleanup that still leaves a triangle under the export gate's area is not
  // a cleanup: the caller can try a lower level (or reject the result) instead
  // of accepting a mesh that would still block export.
  for (let t = 0; t < T; t++) {
    if (!alive[t]) continue;
    if (shape(point(tri[t * 3]), point(tri[t * 3 + 1]), point(tri[t * 3 + 2])).area < DEGENERATE_AREA) {
      return null;
    }
  }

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
  const outPositions32 = Float32Array.from(outPositions);
  const outIndices32 = Uint32Array.from(outIndices);
  // Recheck against the actual float32 output, not the float64 scratch values:
  // a rounded nudge can otherwise leave a triangle under the export area again.
  for (let t = 0; t < outIndices32.length; t += 3) {
    const a = outIndices32[t] * 3, b = outIndices32[t + 1] * 3, c = outIndices32[t + 2] * 3;
    const ux = outPositions32[b] - outPositions32[a], uy = outPositions32[b + 1] - outPositions32[a + 1], uz = outPositions32[b + 2] - outPositions32[a + 2];
    const vx = outPositions32[c] - outPositions32[a], vy = outPositions32[c + 1] - outPositions32[a + 1], vz = outPositions32[c + 2] - outPositions32[a + 2];
    if (
      Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2 <
      DEGENERATE_AREA
    ) {
      return null;
    }
  }
  return { positions: outPositions32, indices: outIndices32, keep: alive, flipped, collapsed, merged, nudged };
}
