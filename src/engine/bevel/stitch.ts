/**
 * Stitching of hairline steps.
 *
 * Where two cutters meet on a plane (a corner's sphere and the sweep beside it, a
 * bevel and the wall it ties into) their surfaces do not always meet exactly: the
 * wall they are cut from is a curve cut into facets, so a ball that touches one
 * facet's plane is a few hundredths of a millimetre off the next one's. The boolean
 * then leaves a wall of that height between the two surfaces, perpendicular to both:
 * a strip of thin triangles a millimetre long and a few tens of microns tall. No
 * printer resolves it, but it is a crease in the mesh (and a dark line in any viewer).
 *
 * `stitchSteps` closes such walls in the finished mesh by collapsing the short edges
 * of the thin triangles the cutters left: the two ends of an edge merge into one
 * vertex, halfway between them (or at the end that belongs to the part's original
 * surface, which never moves). The edges are shorter than `maxStep`, a few percent of
 * the bevel's width, so nothing moves by more than half of that, far below what a
 * bevel's own facets (several times larger) or a printer resolve. A collapse is
 * refused when it would pinch the surface (the usual link condition) or turn a
 * triangle of any size over.
 */

/** A thin triangle is part of a wall when it stands this far (cosine of the angle) against a neighbour. */
const FOLD_COS = Math.cos((50 * Math.PI) / 180);
/** A collapse may turn a triangle no further than this (cosine). */
const TURN_COS = 0.25;
/** Triangles below this (twice the area, mm²) have no normal worth testing. */
const TINY = 1e-9;
/** Triangles thinner than this many step heights are the ones whose edges are collapsed. */
const THIN = 1.6;
/** A triangle thinner than this many collapse distances is a sliver, which may turn further (but not over). */
const SLIVER = 2;
const SLIVER_TURN_COS = 0;

export interface StitchResult {
  positions: Float32Array;
  indices: Uint32Array;
  /** 1 for the input triangles that survive, parallel to the input */
  keep: Uint8Array;
  /** how many edges were collapsed */
  collapsed: number;
}

/**
 * Close the hairline steps (up to `maxStep` mm tall) between the cutter surfaces of
 * `mesh`. `bevel[t]` is 1 for the triangles a cutter made and 0 for the part's own.
 * Returns null when there is nothing to do.
 */
export function stitchSteps(
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  bevel: ArrayLike<number>,
  maxStep: number,
): StitchResult | null {
  const T = indices.length / 3;
  const V = positions.length / 3;
  if (!(maxStep > 0) || T === 0) return null;

  const pos = new Float64Array(positions.length);
  for (let i = 0; i < positions.length; i++) pos[i] = positions[i];
  const tri = new Int32Array(indices.length);
  for (let i = 0; i < indices.length; i++) tri[i] = indices[i];
  const alive = new Uint8Array(T).fill(1);

  const normal = new Float64Array(3);
  let altitude = 0;
  /** twice the area of triangle t; its unit normal is left in `normal`, its smallest altitude in `altitude` */
  const measure = (t: number): number => {
    const a = tri[3 * t] * 3;
    const b = tri[3 * t + 1] * 3;
    const c = tri[3 * t + 2] * 3;
    const ux = pos[b] - pos[a];
    const uy = pos[b + 1] - pos[a + 1];
    const uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a];
    const vy = pos[c + 1] - pos[a + 1];
    const vz = pos[c + 2] - pos[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) {
      normal[0] = nx / l;
      normal[1] = ny / l;
      normal[2] = nz / l;
    } else normal[0] = normal[1] = normal[2] = 0;
    const longest = Math.max(Math.hypot(ux, uy, uz), Math.hypot(vx, vy, vz), Math.hypot(vx - ux, vy - uy, vz - uz));
    altitude = longest > 0 ? l / longest : 0;
    return l;
  };

  // --- the thin triangles of the bevel ---------------------------------------------
  const thinLimit = THIN * maxStep;
  const thin: number[] = [];
  for (let t = 0; t < T; t++) {
    if (!bevel[t]) continue;
    measure(t);
    if (altitude < thinLimit) thin.push(t);
  }
  if (thin.length === 0) return null;

  // --- the triangles around their vertices -------------------------------------------
  const core = new Uint8Array(V);
  for (const t of thin) for (let k = 0; k < 3; k++) core[tri[3 * t + k]] = 1;
  const around = new Map<number, number[]>();
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < 3; k++) {
      const v = tri[3 * t + k];
      if (!core[v]) continue;
      const list = around.get(v);
      if (list) list.push(t);
      else around.set(v, [t]);
    }
  }
  // the way each triangle faced before anything moved: a collapse must not turn one
  // away from it, however many collapses came before
  const faced = new Map<number, [number, number, number]>();
  for (const list of around.values()) {
    for (const t of list) {
      if (faced.has(t)) continue;
      faced.set(t, measure(t) > TINY ? [normal[0], normal[1], normal[2]] : [0, 0, 0]);
    }
  }
  const trianglesOf = (v: number): number[] => around.get(v) ?? [];
  const has = (t: number, v: number): boolean => tri[3 * t] === v || tri[3 * t + 1] === v || tri[3 * t + 2] === v;
  const isPinned = (v: number): boolean => {
    for (const t of trianglesOf(v)) if (alive[t] && !bevel[t]) return true;
    return false;
  };
  const neighbours = (v: number): Set<number> => {
    const out = new Set<number>();
    for (const t of trianglesOf(v)) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) if (tri[3 * t + k] !== v) out.add(tri[3 * t + k]);
    }
    return out;
  };

  const turn = new Float64Array(3);
  /**
   * Whether replacing the corners `a` and `b` of the triangles around them with
   * `target` keeps every one of them facing as it first did. A sliver (thinner than
   * the collapse is long) may turn further, as its normal is all but undefined, but
   * not over.
   */
  const keepsFacing = (a: number, b: number, target: number[], skip: number[], distance: number): boolean => {
    const seen = new Set<number>(skip);
    for (const v of [a, b]) {
      for (const t of trianglesOf(v)) {
        if (!alive[t] || seen.has(t)) continue;
        seen.add(t);
        const l0 = measure(t);
        if (!(l0 > TINY)) continue;
        const limit = altitude < SLIVER * distance ? SLIVER_TURN_COS : TURN_COS;
        const [n0x, n0y, n0z] = faced.get(t)!;
        if (n0x === 0 && n0y === 0 && n0z === 0) continue;
        const p: number[][] = [];
        for (let k = 0; k < 3; k++) {
          const c = tri[3 * t + k];
          p.push(c === a || c === b ? target : [pos[3 * c], pos[3 * c + 1], pos[3 * c + 2]]);
        }
        const ux = p[1][0] - p[0][0];
        const uy = p[1][1] - p[0][1];
        const uz = p[1][2] - p[0][2];
        const vx = p[2][0] - p[0][0];
        const vy = p[2][1] - p[0][1];
        const vz = p[2][2] - p[0][2];
        turn[0] = uy * vz - uz * vy;
        turn[1] = uz * vx - ux * vz;
        turn[2] = ux * vy - uy * vx;
        const l1 = Math.hypot(turn[0], turn[1], turn[2]);
        if (!(l1 > 0)) return false;
        if ((turn[0] * n0x + turn[1] * n0y + turn[2] * n0z) / l1 < limit) return false;
      }
    }
    return true;
  };

  // Only the thin triangles that stand in a fold are walls. A thin triangle of a
  // smooth surface (the sliver a tessellation leaves) is part of that surface's
  // shape, which is exact and stays as it is.
  const walls: number[] = [];
  for (const t of thin) {
    measure(t);
    const n0x = normal[0];
    const n0y = normal[1];
    const n0z = normal[2];
    let fold = false;
    for (let k = 0; k < 3 && !fold; k++) {
      const a = tri[3 * t + k];
      const b = tri[3 * t + ((k + 1) % 3)];
      for (const o of trianglesOf(a)) {
        if (o === t || !has(o, b)) continue;
        if (measure(o) > TINY && n0x * normal[0] + n0y * normal[1] + n0z * normal[2] < FOLD_COS) fold = true;
      }
    }
    if (fold) walls.push(t);
  }
  if (walls.length === 0) return null;

  // --- collapse the short edges of the walls, shortest first ----------------------------------
  let collapsed = 0;
  for (let pass = 0; pass < 12; pass++) {
    const edges: { a: number; b: number; length: number }[] = [];
    const seen = new Set<string>();
    for (const t of walls) {
      if (!alive[t]) continue;
      for (let k = 0; k < 3; k++) {
        const a = tri[3 * t + k];
        const b = tri[3 * t + ((k + 1) % 3)];
        if (!core[a] || !core[b]) continue;
        const key = a < b ? `${a}_${b}` : `${b}_${a}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const length = Math.hypot(pos[3 * a] - pos[3 * b], pos[3 * a + 1] - pos[3 * b + 1], pos[3 * a + 2] - pos[3 * b + 2]);
        if (length <= maxStep) edges.push({ a, b, length });
      }
    }
    if (edges.length === 0) break;
    edges.sort((x, y) => x.length - y.length);
    let progress = false;
    for (const { a, b } of edges) {
      const both: number[] = [];
      for (const t of trianglesOf(a)) if (alive[t] && has(t, b)) both.push(t);
      if (both.length !== 2) continue;
      // the link condition: the two ends have only the corners opposite the edge in common
      const opposite = both.map((t) => {
        for (let k = 0; k < 3; k++) if (tri[3 * t + k] !== a && tri[3 * t + k] !== b) return tri[3 * t + k];
        return -1;
      });
      if (opposite[0] === opposite[1] || opposite.includes(-1)) continue;
      const na = neighbours(a);
      const nb = neighbours(b);
      let common = 0;
      for (const v of na) if (v !== b && nb.has(v)) common++;
      if (common !== 2) continue;
      // the original surface does not move
      const pinnedA = isPinned(a);
      const pinnedB = isPinned(b);
      if (pinnedA && pinnedB) continue;
      const target: number[] = pinnedA
        ? [pos[3 * a], pos[3 * a + 1], pos[3 * a + 2]]
        : pinnedB
          ? [pos[3 * b], pos[3 * b + 1], pos[3 * b + 2]]
          : [(pos[3 * a] + pos[3 * b]) / 2, (pos[3 * a + 1] + pos[3 * b + 1]) / 2, (pos[3 * a + 2] + pos[3 * b + 2]) / 2];
      const distance = Math.hypot(pos[3 * a] - pos[3 * b], pos[3 * a + 1] - pos[3 * b + 1], pos[3 * a + 2] - pos[3 * b + 2]);
      if (!keepsFacing(a, b, target, both, distance)) continue;
      // merge b into a
      pos[3 * a] = target[0];
      pos[3 * a + 1] = target[1];
      pos[3 * a + 2] = target[2];
      const listA = around.get(a)!;
      for (const t of trianglesOf(b)) {
        if (!alive[t] || both.includes(t)) continue;
        for (let k = 0; k < 3; k++) if (tri[3 * t + k] === b) tri[3 * t + k] = a;
        listA.push(t);
      }
      for (const t of both) alive[t] = 0;
      collapsed++;
      progress = true;
    }
    if (!progress) break;
  }
  if (collapsed === 0) return null;

  // --- compact ------------------------------------------------------------------------------
  const remap = new Int32Array(V).fill(-1);
  const outPositions: number[] = [];
  const outIndices: number[] = [];
  for (let t = 0; t < T; t++) {
    if (!alive[t]) continue;
    for (let k = 0; k < 3; k++) {
      const v = tri[3 * t + k];
      if (remap[v] < 0) {
        remap[v] = outPositions.length / 3;
        outPositions.push(pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]);
      }
      outIndices.push(remap[v]);
    }
  }
  return {
    positions: Float32Array.from(outPositions),
    indices: Uint32Array.from(outIndices),
    keep: alive,
    collapsed,
  };
}
