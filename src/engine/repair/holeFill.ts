/**
 * Triangulation of a hole's boundary loop without adding a vertex, by a dynamic programme
 * over the loop (Liepa, "Filling holes in meshes", 2003): the triangulation whose new
 * triangles bend least away from the triangles beside the hole, and among equals the one of
 * least area. "Least" is measured in one of two senses (`BendCost`): the largest single
 * bend, which spreads every fold thin, or the sum of the bends, which keeps the folds few
 * and flat. A hole in a plane comes back as the plane, and the hole a lost triangle or two
 * leaves across the corner of a box comes back as the faces that were there, where a fan to
 * the loop's centroid (what this replaces) cut the corner off.
 */

type V3 = [number, number, number];

const NO_TRIANGLE = -1;
/** angles closer than this are the same, so the area decides between them */
const ANGLE_STEP = 1e-3;

export type BendCost = 'max' | 'sum';

/**
 * `loop` lists the vertices in the direction the new triangles run along the boundary;
 * `outside[i]` is the unit normal of the existing triangle beside the boundary edge from
 * `loop[i]` to `loop[i + 1]` (the last one closes the loop). Returns the triangles as
 * vertex id triples, or null when no triangulation has only proper triangles.
 */
export function triangulateLoop(
  positions: Float32Array,
  loop: number[],
  outside: V3[],
  minArea: number,
  cost: BendCost = 'max',
): number[] | null {
  const n = loop.length;
  if (n < 3) return null;
  if (n === 3) {
    return area(positions, loop[0], loop[1], loop[2]) >= minArea ? [loop[0], loop[1], loop[2]] : null;
  }

  // chosen[i * n + j]: the apex of the triangle on the diagonal (i, j) in the best triangulation of i..j
  const chosen = new Int32Array(n * n).fill(NO_TRIANGLE);
  const worst = new Float64Array(n * n); // the cost of the bends in it: the largest angle, or their sum
  const total = new Float64Array(n * n); // its area

  const normalOf = (a: number, b: number, c: number): V3 | null => {
    const p = positions;
    const ux = p[b * 3] - p[a * 3];
    const uy = p[b * 3 + 1] - p[a * 3 + 1];
    const uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3];
    const vy = p[c * 3 + 1] - p[a * 3 + 1];
    const vz = p[c * 3 + 2] - p[a * 3 + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    return l > 0 ? [nx / l, ny / l, nz / l] : null;
  };
  const angle = (a: V3, b: V3) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));

  // the normal of the triangle the best triangulation of i..j puts on its diagonal (i, j)
  const beside = (i: number, j: number): V3 | null => {
    if (j === i + 1) return outside[i];
    const m = chosen[i * n + j];
    return m === NO_TRIANGLE ? null : normalOf(loop[i], loop[m], loop[j]);
  };

  for (let span = 2; span < n; span++) {
    for (let i = 0; i + span < n; i++) {
      const j = i + span;
      let bestWorst = Infinity;
      let bestTotal = Infinity;
      let bestApex = NO_TRIANGLE;
      for (let k = i + 1; k < j; k++) {
        const a = area(positions, loop[i], loop[k], loop[j]);
        if (!(a >= minArea)) continue;
        if (k > i + 1 && chosen[i * n + k] === NO_TRIANGLE) continue;
        if (j > k + 1 && chosen[k * n + j] === NO_TRIANGLE) continue;
        const nt = normalOf(loop[i], loop[k], loop[j]);
        if (!nt) continue;
        const subs = [k > i + 1 ? worst[i * n + k] : 0, j > k + 1 ? worst[k * n + j] : 0];
        const bends: number[] = [];
        const left = beside(i, k);
        const right = beside(k, j);
        if (left) bends.push(angle(nt, left));
        if (right) bends.push(angle(nt, right));
        // the diagonal on the loop's own closing edge meets the surface there as well
        if (i === 0 && j === n - 1) bends.push(angle(nt, outside[n - 1]));
        // 'max' keeps the surface as smooth as it can be (every fold spread thin); 'sum'
        // keeps the folds few and flat between them, so a hole across a sharp edge is
        // closed by two faces that meet in a crease, not by a chamfer.
        const w = cost === 'max' ? Math.max(...subs, ...bends) : subs[0] + subs[1] + bends.reduce((a, b) => a + b, 0);
        const q = Math.round(w / ANGLE_STEP);
        const sum = a + (k > i + 1 ? total[i * n + k] : 0) + (j > k + 1 ? total[k * n + j] : 0);
        if (q < bestWorst || (q === bestWorst && sum < bestTotal)) {
          bestWorst = q;
          bestTotal = sum;
          bestApex = k;
          worst[i * n + j] = w;
          total[i * n + j] = sum;
        }
      }
      chosen[i * n + j] = bestApex;
    }
  }
  if (chosen[n - 1] === NO_TRIANGLE) return null;

  const out: number[] = [];
  const visit = (i: number, j: number) => {
    if (j - i < 2) return;
    const k = chosen[i * n + j];
    out.push(loop[i], loop[k], loop[j]);
    visit(i, k);
    visit(k, j);
  };
  visit(0, n - 1);
  return out;
}

function area(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[b * 3] - p[a * 3];
  const uy = p[b * 3 + 1] - p[a * 3 + 1];
  const uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3];
  const vy = p[c * 3 + 1] - p[a * 3 + 1];
  const vz = p[c * 3 + 2] - p[a * 3 + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}
