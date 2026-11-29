import type { MeshData } from '../types';
import type { MeshTopology } from '../topo/topology';
import { countSelfIntersections } from '../bevel/selfIntersection';
import { triangulateLoop } from './holeFill';

/** PLAN §4.2 R6: only close holes up to this many boundary edges. */
export const MAX_HOLE_EDGES = 64;

/**
 * Work (loops × triangles) the check that a cap does not cross the surface round it is
 * given; a part with so many holes is closed with the first cap that is proper.
 */
const MAX_CHECK_WORK = 3e8;

type V3 = [number, number, number];

export interface HoleStats {
  mesh: MeshData;
  /** loops closed */
  filled: number;
  /** loops left open (too long, or no cap without a degenerate triangle) */
  unresolved: number;
  /** closed loops whose cap crosses the surface round it however it is made */
  crossing: number;
  addedTriangles: number;
}

/** One way of closing a loop: triangles of vertex ids, and the centre vertex a fan adds (id = the mesh's vertex count). */
interface Candidate {
  name: string;
  triangles: number[];
  extra: V3 | null;
  /** the id of that vertex */
  extraId: number;
}

/**
 * Close the open loops of a mesh. A loop is walked along the boundary half-edges in the
 * direction a cap has to take (opposite to the triangle beside it), and a walk that
 * passes a vertex twice (two holes that touch there, or one that pinches) is cut into
 * simple loops at it. Each loop is closed with the best of several caps, none of which
 * adds a vertex but the last: the triangulation that bends least away from the surface
 * round the hole, in either of two senses (see `triangulateLoop`), and a fan to the
 * loop's centroid. The best is the one that crosses nothing, the surface round the hole
 * or itself, and then the first of those in that order.
 */
export function fillHoles(mesh: MeshData, topology: MeshTopology, areaEpsilon: number): HoleStats {
  const boundary: number[] = [];
  for (let e = 0; e < topology.edgeCount; e++) {
    if (topology.edgeOffset[e + 1] - topology.edgeOffset[e] === 1) boundary.push(e);
  }
  if (boundary.length === 0) return { mesh, filled: 0, unresolved: 0, crossing: 0, addedTriangles: 0 };

  const { indices } = mesh;
  // directed boundary edges: the triangle beside edge e runs a -> b, a cap runs b -> a
  const from = new Uint32Array(topology.edgeCount);
  const to = new Uint32Array(topology.edgeCount);
  const leaving = new Map<number, number[]>();
  for (const e of boundary) {
    const corner = topology.edgeCorner[topology.edgeOffset[e]];
    const k = corner % 3;
    const a = indices[corner];
    const b = indices[corner - k + ((k + 1) % 3)];
    from[e] = b;
    to[e] = a;
    const list = leaving.get(b);
    if (list) list.push(e);
    else leaving.set(b, [e]);
  }

  const visited = new Uint8Array(topology.edgeCount);
  const checker = new CrossingCheck(mesh, boundary.length);
  const added: number[] = [];
  const newPositions: number[] = [];
  let filled = 0;
  let unresolved = 0;
  let crossing = 0;

  for (const first of boundary) {
    if (visited[first]) continue;
    // walk until the start vertex comes round again
    const walk: number[] = [];
    let e = first;
    let closed = false;
    for (let guard = 0; guard <= boundary.length; guard++) {
      visited[e] = 1;
      walk.push(e);
      const next = (leaving.get(to[e]) ?? []).find((c) => !visited[c]);
      if (to[e] === from[first]) {
        closed = true;
        break;
      }
      if (next === undefined) break;
      e = next;
    }
    if (!closed) {
      unresolved++;
      continue;
    }

    for (const loopEdges of simpleLoops(walk, from)) {
      const loop = loopEdges.map((edge) => from[edge]);
      if (loop.length < 3 || loop.length > MAX_HOLE_EDGES) {
        unresolved++;
        continue;
      }
      const beside = loopEdges.map((edge) => triangleNormal(mesh, topology.edgeTris[topology.edgeOffset[edge]]));
      const candidates = capsFor(mesh, loop, beside, areaEpsilon, topology.vertexCount + newPositions.length / 3);
      const choice = choose(candidates, checker, loop, added, mesh);
      if (!choice) {
        unresolved++;
        continue;
      }
      if (choice.crossings > 0) crossing++;
      if (choice.candidate.extra) newPositions.push(...choice.candidate.extra);
      for (const v of choice.candidate.triangles) added.push(v);
      filled++;
    }
  }

  if (filled === 0) return { mesh, filled: 0, unresolved, crossing: 0, addedTriangles: 0 };

  const positions = new Float32Array(mesh.positions.length + newPositions.length);
  positions.set(mesh.positions);
  positions.set(newPositions, mesh.positions.length);
  const all = new Uint32Array(mesh.indices.length + added.length);
  all.set(mesh.indices);
  all.set(added, mesh.indices.length);
  return { mesh: { positions, indices: all }, filled, unresolved, crossing, addedTriangles: added.length / 3 };
}

/** A closed walk of boundary edges as the simple loops it is made of: cut where it passes a vertex a second time. */
function simpleLoops(walk: number[], from: Uint32Array): number[][] {
  const out: number[][] = [];
  const stack: number[] = [];
  const at = new Map<number, number>(); // vertex -> position in `stack` of the edge that leaves it
  for (const edge of walk) {
    const v = from[edge];
    const seen = at.get(v);
    if (seen !== undefined) {
      // the stack from `seen` on has come back to v: that stretch is a loop
      const loop = stack.splice(seen);
      for (const dropped of loop) at.delete(from[dropped]);
      out.push(loop);
    }
    at.set(v, stack.length);
    stack.push(edge);
  }
  // what is left closes on the first vertex
  if (stack.length > 0) out.push(stack);
  return out;
}

/** The caps worth trying for a loop, best guess first. `beside[i]` is the unit normal of the triangle beside loop edge i, if it has one. */
function capsFor(
  mesh: MeshData,
  loop: number[],
  beside: (V3 | null)[],
  areaEpsilon: number,
  nextVertex: number,
): Candidate[] {
  const out: Candidate[] = [];
  const n = loop.length;
  if (n === 3) {
    if (area(mesh.positions, loop[0], loop[1], loop[2]) >= areaEpsilon) out.push({ name: 'triangle', triangles: [loop[0], loop[1], loop[2]], extra: null, extraId: -1 });
    return out;
  }
  if (beside.every((v) => v !== null)) {
    for (const cost of ['sum', 'max'] as const) {
      const tris = triangulateLoop(mesh.positions, loop, beside as V3[], areaEpsilon, cost);
      if (tris && !out.some((c) => sameTriangles(c.triangles, tris))) out.push({ name: cost, triangles: tris, extra: null, extraId: -1 });
    }
  }
  // a fan to the centroid: a last resort, it adds a vertex
  const centre: V3 = [0, 0, 0];
  for (const v of loop) for (let k = 0; k < 3; k++) centre[k] += mesh.positions[v * 3 + k] / n;
  const fan: number[] = [];
  let proper = true;
  for (let i = 0; i < n; i++) {
    fan.push(loop[i], loop[(i + 1) % n], nextVertex);
    if (!(areaWith(mesh.positions, loop[i], loop[(i + 1) % n], centre) >= areaEpsilon)) proper = false;
  }
  if (proper) out.push({ name: 'fan', triangles: fan, extra: centre, extraId: nextVertex });
  return out;
}

function sameTriangles(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  const key = (t: number[], i: number) => [t[i], t[i + 1], t[i + 2]].sort((x, y) => x - y).join(',');
  const set = new Set<string>();
  for (let i = 0; i < a.length; i += 3) set.add(key(a, i));
  for (let i = 0; i < b.length; i += 3) if (!set.has(key(b, i))) return false;
  return true;
}

/** The first of the candidates that crosses least, with how many crossings it adds. */
function choose(
  candidates: Candidate[],
  checker: CrossingCheck,
  loop: number[],
  earlier: number[],
  mesh: MeshData,
): { candidate: Candidate; crossings: number } | null {
  let best: { candidate: Candidate; crossings: number } | null = null;
  for (const candidate of candidates) {
    const crossings = candidates.length > 1 || candidate.extra ? checker.crossings(loop, candidate, earlier, mesh) : 0;
    if (!best || crossings < best.crossings) best = { candidate, crossings };
    if (crossings === 0) break;
  }
  return best;
}

/**
 * Counts what a cap crosses: the triangles of the mesh whose boxes meet the loop's, the
 * caps made before it, and itself, less what the same triangles cross without it.
 */
class CrossingCheck {
  private readonly boxes: Float32Array | null;
  private readonly enabled: boolean;

  constructor(
    private readonly mesh: MeshData,
    loops: number,
  ) {
    const triangles = mesh.indices.length / 3;
    this.enabled = loops * triangles <= MAX_CHECK_WORK;
    this.boxes = null;
    if (this.enabled) {
      const boxes = new Float32Array(triangles * 6);
      const p = mesh.positions;
      for (let t = 0; t < triangles; t++) {
        for (let k = 0; k < 3; k++) {
          const lo = Math.min(p[mesh.indices[t * 3] * 3 + k], p[mesh.indices[t * 3 + 1] * 3 + k], p[mesh.indices[t * 3 + 2] * 3 + k]);
          const hi = Math.max(p[mesh.indices[t * 3] * 3 + k], p[mesh.indices[t * 3 + 1] * 3 + k], p[mesh.indices[t * 3 + 2] * 3 + k]);
          boxes[t * 6 + k] = lo;
          boxes[t * 6 + 3 + k] = hi;
        }
      }
      this.boxes = boxes;
    }
  }

  crossings(loop: number[], candidate: Candidate, earlier: number[], mesh: MeshData): number {
    if (!this.enabled || !this.boxes) return 0;
    const p = mesh.positions;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    const grow = (v: number, extra: V3 | null) => {
      for (let k = 0; k < 3; k++) {
        const x = extra ? extra[k] : p[v * 3 + k];
        if (x < lo[k]) lo[k] = x;
        if (x > hi[k]) hi[k] = x;
      }
    };
    for (const v of loop) grow(v, null);
    if (candidate.extra) grow(-1, candidate.extra);
    const triangles = mesh.indices.length / 3;
    const near: number[] = [];
    for (let t = 0; t < triangles; t++) {
      const o = t * 6;
      if (
        this.boxes[o] > hi[0] || this.boxes[o + 3] < lo[0] ||
        this.boxes[o + 1] > hi[1] || this.boxes[o + 4] < lo[1] ||
        this.boxes[o + 2] > hi[2] || this.boxes[o + 5] < lo[2]
      ) continue;
      near.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
    }
    // caps already made that lie within the loop's box too
    for (let i = 0; i < earlier.length; i += 3) {
      const inBox = [0, 1, 2].some((c) => {
        const v = earlier[i + c];
        return v < p.length / 3 && [0, 1, 2].every((k) => p[v * 3 + k] >= lo[k] && p[v * 3 + k] <= hi[k]);
      });
      if (inBox && earlier[i] < p.length / 3 && earlier[i + 1] < p.length / 3 && earlier[i + 2] < p.length / 3) near.push(earlier[i], earlier[i + 1], earlier[i + 2]);
    }
    const positions = new Float32Array(Math.max(p.length, (candidate.extraId + 1) * 3));
    positions.set(p);
    if (candidate.extra) positions.set(candidate.extra, candidate.extraId * 3);
    const without = countSelfIntersections({ positions, indices: Uint32Array.from(near) });
    const withIt = countSelfIntersections({ positions, indices: Uint32Array.from([...near, ...candidate.triangles]) });
    return Math.max(0, withIt - without);
  }
}

function triangleNormal(mesh: MeshData, t: number): V3 | null {
  const { positions: p, indices } = mesh;
  const a = indices[t * 3] * 3;
  const b = indices[t * 3 + 1] * 3;
  const c = indices[t * 3 + 2] * 3;
  const ux = p[b] - p[a];
  const uy = p[b + 1] - p[a + 1];
  const uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a];
  const vy = p[c + 1] - p[a + 1];
  const vz = p[c + 2] - p[a + 2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz);
  return l > 0 ? [nx / l, ny / l, nz / l] : null;
}

function area(p: Float32Array, a: number, b: number, c: number): number {
  return areaWith(p, a, b, [p[c * 3], p[c * 3 + 1], p[c * 3 + 2]]);
}

function areaWith(p: Float32Array, a: number, b: number, c: V3): number {
  const ux = p[b * 3] - p[a * 3];
  const uy = p[b * 3 + 1] - p[a * 3 + 1];
  const uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = c[0] - p[a * 3];
  const vy = c[1] - p[a * 3 + 1];
  const vz = c[2] - p[a * 3 + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}
