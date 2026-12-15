import { EDGE_CONCAVE, EDGE_CONVEX, type EdgeTable } from '../engine/types';

/**
 * Edge loops for loop-select mode.
 *
 * An edge loop walks from an edge across each endpoint onto the straightest
 * continuation: the incident allowed feature edge whose outgoing direction is
 * most nearly collinear with the edge being followed. A closed ring (a circular
 * rim, a square face boundary) comes back to its start; an open chain ends at a
 * vertex with no continuation. At a junction with several nearly equally
 * straight candidates the walk stops rather than guess, except when one
 * candidate keeps the current crease angle much better than the others.
 *
 * "Allowed" is the brushable set for the current filter (convex and/or concave
 * features only). Visibility is deliberately absent: back-facing and hidden
 * edges are part of the loop, and the renderer draws their hidden portions
 * dotted. A loop never crosses from a convex crease to a concave one.
 */

/** Convexity bits; a loop keeps to one kind of crease. */
const SIGN_MASK = EDGE_CONVEX | EDGE_CONCAVE;

/** Two junction candidates whose turns differ by less than this are tied. */
const AMBIGUOUS_TURN_DEG = 12;
/** At a vertex with more than two allowed edges, a turn sharper than this is a corner, not a continuation. */
const MAX_JUNCTION_TURN_DEG = 75;
/** Among tied candidates, the crease angle must stay within this much of the current edge to match. */
const DIHEDRAL_MATCH_DEG = 20;
/** A tied candidate whose dihedral is this much closer than the runner-up wins outright. */
const DIHEDRAL_SEPARATION_DEG = 12;

/** A vertex id we can index safely: a non-negative safe integer. */
function isVertexId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function reverseRange(list: number[], from: number, to: number): void {
  for (let i = from, j = to; i < j; i++, j--) {
    const swap = list[i];
    list[i] = list[j];
    list[j] = swap;
  }
}

/** Rotate a non-empty list left by `shift` in place (no allocation). */
function rotateLeft(list: number[], shift: number): void {
  const length = list.length;
  if (shift <= 0 || shift >= length) return;
  reverseRange(list, 0, length - 1);
  reverseRange(list, 0, length - shift - 1);
  reverseRange(list, length - shift, length - 1);
}

/**
 * Vertex adjacency and loop walking for one EdgeTable and one allowed edge set.
 *
 * Build this once when the table or the brush filter changes. A loop query
 * afterwards only touches the loop's own edges: no whole-table scan and no
 * allocation when the caller reuses `out`.
 */
export class LoopIndex {
  private readonly allowed: Uint8Array;
  private readonly offsets: Uint32Array;
  private readonly incident: Uint32Array;
  /** Present only when raw vertex ids are too sparse to index directly. */
  private readonly remap: Map<number, number> | null;
  private readonly stamp: Uint32Array;
  private stampCounter = 0;
  private readonly forward: number[] = [];
  private readonly backward: number[] = [];

  constructor(
    private readonly table: EdgeTable,
    allowedIds: ArrayLike<number>,
  ) {
    // Normalize the count once: a fractional, NaN, infinite or negative count
    // must not create a mask whose bounds disagree with the id check. A huge
    // finite count is also clamped to the rows the backing arrays actually
    // provide so a malformed table cannot trigger an enormous allocation. Use
    // the largest row capacity among the per-edge arrays so one truncated
    // array (e.g. damaged `v`) does not discard rows the others still back.
    const rawCount = table.count;
    let count = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
    const backed = Math.max(
      Math.floor(table.v.length / 2),
      Math.floor(table.position.length / 6),
      table.dihedral.length,
      table.flags.length,
      table.maxWidth.length,
      Math.floor(table.tris.length / 2),
    );
    if (count > backed) count = backed;
    const allowed = new Uint8Array(count);
    const candidates: number[] = [];
    for (let i = 0; i < allowedIds.length; i++) {
      const id = allowedIds[i];
      if (!Number.isInteger(id) || id < 0 || id >= count || allowed[id]) continue;
      allowed[id] = 1;
      candidates.push(id);
    }
    this.allowed = allowed;
    this.stamp = new Uint32Array(count);

    // Validate endpoints once and use that exact edge list for every CSR pass,
    // so malformed rows (fractional/negative/out-of-range vertex ids) cannot
    // leave phantom slots or disagree with the dense/remap bounds.
    const edgeIds: number[] = [];
    const edgeA: number[] = [];
    const edgeB: number[] = [];
    const v = table.v;
    let maxVertex = -1;
    for (const id of candidates) {
      const a = v[id * 2];
      const b = v[id * 2 + 1];
      if (!isVertexId(a) || !isVertexId(b) || a === b) continue;
      edgeIds.push(id);
      edgeA.push(a);
      edgeB.push(b);
      if (a > maxVertex) maxVertex = a;
      if (b > maxVertex) maxVertex = b;
    }

    if (maxVertex < 0) {
      this.offsets = new Uint32Array(0);
      this.incident = new Uint32Array(0);
      this.remap = null;
      return;
    }

    // Dense vertex ids are the normal case and give the fastest lookup. A
    // damaged table with huge sparse ids falls back to a compact map.
    const dense =
      maxVertex <= Math.max(edgeIds.length * 2 + 64, 4096) && maxVertex <= 8_000_000;
    if (dense) {
      const vertices = maxVertex + 1;
      const offsets = new Uint32Array(vertices + 1);
      for (let i = 0; i < edgeIds.length; i++) {
        offsets[edgeA[i] + 1]++;
        offsets[edgeB[i] + 1]++;
      }
      for (let i = 1; i <= vertices; i++) offsets[i] += offsets[i - 1];
      const incident = new Uint32Array(offsets[vertices]);
      const cursor = offsets.slice(0, vertices);
      for (let i = 0; i < edgeIds.length; i++) {
        const id = edgeIds[i];
        incident[cursor[edgeA[i]]++] = id;
        incident[cursor[edgeB[i]]++] = id;
      }
      this.offsets = offsets;
      this.incident = incident;
      this.remap = null;
      return;
    }

    const remap = new Map<number, number>();
    const indexOf = (vertex: number): number => {
      let index = remap.get(vertex);
      if (index === undefined) {
        index = remap.size;
        remap.set(vertex, index);
      }
      return index;
    };
    const edgeCompactA = new Uint32Array(edgeIds.length);
    const edgeCompactB = new Uint32Array(edgeIds.length);
    for (let i = 0; i < edgeIds.length; i++) {
      const a = edgeA[i];
      const b = edgeB[i];
      edgeCompactA[i] = indexOf(a);
      edgeCompactB[i] = indexOf(b);
    }
    const vertices = remap.size;
    const offsets = new Uint32Array(vertices + 1);
    for (let i = 0; i < edgeIds.length; i++) {
      offsets[edgeCompactA[i] + 1]++;
      offsets[edgeCompactB[i] + 1]++;
    }
    for (let i = 1; i <= vertices; i++) offsets[i] += offsets[i - 1];
    const incident = new Uint32Array(offsets[vertices]);
    const cursor = offsets.slice(0, vertices);
    for (let i = 0; i < edgeIds.length; i++) {
      const id = edgeIds[i];
      incident[cursor[edgeCompactA[i]]++] = id;
      incident[cursor[edgeCompactB[i]]++] = id;
    }
    this.offsets = offsets;
    this.incident = incident;
    this.remap = remap;
  }

  /** True when `edge` is a valid edge id in the allowed set. */
  has(edge: number): boolean {
    return Number.isInteger(edge) && edge >= 0 && edge < this.allowed.length && this.allowed[edge] === 1;
  }

  /**
   * The loop through `start`, in order. A closed ring is canonicalised by
   * rotating it so its smallest edge id comes first, then picking the cyclic
   * direction in which that edge's smaller neighbour follows (edge orientation
   * in the table is by vertex id, so walk direction can otherwise flip); an
   * open chain is oriented so its smaller end edge id comes first. Any edge of
   * the same loop therefore yields the same list regardless of which edge
   * seeded the walk or how its endpoints are oriented. Returns an empty list
   * when `start` is not an allowed edge, and just `[start]` for an edge that
   * cannot be walked (bad endpoints, both ends dead, or an ambiguous junction).
   */
  loopAt(start: number, out: number[] = []): number[] {
    out.length = 0;
    if (!this.has(start)) return out;
    const table = this.table;
    const v = table.v;
    const a = v[start * 2];
    const b = v[start * 2 + 1];
    if (!isVertexId(a) || !isVertexId(b) || a === b) {
      out.push(start);
      return out;
    }

    const stamp = this.nextStamp();
    const marks = this.stamp;
    marks[start] = stamp;

    // Walk away from the b end of the start edge.
    const forward = this.forward;
    const backward = this.backward;
    forward.length = 0;
    backward.length = 0;
    let closed = false;
    let current = start;
    let at = b;
    for (;;) {
      const next = this.nextEdge(current, at);
      if (next < 0) break;
      if (next === start) {
        closed = true;
        break;
      }
      if (marks[next] === stamp) break;
      marks[next] = stamp;
      forward.push(next);
      const other = this.otherVertex(next, at);
      if (other < 0) break;
      current = next;
      at = other;
    }

    if (closed) {
      out.push(start);
      for (let i = 0; i < forward.length; i++) out.push(forward[i]);
      let minIndex = 0;
      for (let i = 1; i < out.length; i++) {
        const id = out[i];
        if (id < out[minIndex]) minIndex = i;
      }
      rotateLeft(out, minIndex);
      if (out.length > 2 && out[1] > out[out.length - 1]) {
        reverseRange(out, 1, out.length - 1);
      }
      return out;
    }

    // Open chain or dead end: walk the a end too and join the two halves.
    current = start;
    at = a;
    for (;;) {
      const next = this.nextEdge(current, at);
      if (next < 0 || next === start) break;
      if (marks[next] === stamp) break;
      marks[next] = stamp;
      backward.push(next);
      const other = this.otherVertex(next, at);
      if (other < 0) break;
      current = next;
      at = other;
    }
    for (let i = backward.length - 1; i >= 0; i--) out.push(backward[i]);
    out.push(start);
    for (let i = 0; i < forward.length; i++) out.push(forward[i]);
    // Canonicalise the open chain too: orient it so its smaller end edge id
    // comes first, independent of the seed edge or stored endpoint orientation.
    if (out[0] > out[out.length - 1]) {
      reverseRange(out, 0, out.length - 1);
    }
    return out;
  }

  private nextStamp(): number {
    this.stampCounter = (this.stampCounter + 1) >>> 0;
    if (this.stampCounter === 0) {
      this.stamp.fill(0);
      this.stampCounter = 1;
    }
    return this.stampCounter;
  }

  private otherVertex(edge: number, vertex: number): number {
    const v = this.table.v;
    const a = v[edge * 2];
    const b = v[edge * 2 + 1];
    if (!isVertexId(a) || !isVertexId(b) || a === b) return -1;
    if (a === vertex) return b;
    if (b === vertex) return a;
    return -1;
  }

  /** 0 when `vertex` is the edge's first endpoint, 1 for its second, -1 if neither. */
  private endpointIndex(edge: number, vertex: number): number {
    const v = this.table.v;
    const a = v[edge * 2];
    const b = v[edge * 2 + 1];
    if (!isVertexId(a) || !isVertexId(b) || a === b) return -1;
    if (a === vertex) return 0;
    if (b === vertex) return 1;
    return -1;
  }

  /** Turn in degrees from the incoming direction into `vertex` to `candidate`. */
  private candidateTurn(
    candidate: number,
    vertex: number,
    hasIn: boolean,
    inX: number,
    inY: number,
    inZ: number,
  ): number {
    if (!hasIn) return Infinity;
    const end = this.endpointIndex(candidate, vertex);
    if (end < 0) return Infinity;
    const positions = this.table.position;
    const base = candidate * 6;
    if (base + 5 >= positions.length) return Infinity;
    const at = base + (end === 0 ? 0 : 3);
    const other = base + (end === 0 ? 3 : 0);
    const dx = positions[other] - positions[at];
    const dy = positions[other + 1] - positions[at + 1];
    const dz = positions[other + 2] - positions[at + 2];
    const length = Math.hypot(dx, dy, dz);
    if (!(length > 1e-12) || !Number.isFinite(length)) return Infinity;
    let dot = (inX * dx + inY * dy + inZ * dz) / length;
    dot = Math.max(-1, Math.min(1, dot));
    return (Math.acos(dot) * 180) / Math.PI;
  }

  /** The straightest continuation of `current` through `vertex`, or -1 to stop. */
  private nextEdge(current: number, vertex: number): number {
    const offsets = this.offsets;
    if (offsets.length === 0) return -1;

    let lo: number;
    let hi: number;
    if (this.remap) {
      const compact = this.remap.get(vertex);
      if (compact === undefined) return -1;
      lo = offsets[compact];
      hi = offsets[compact + 1];
    } else {
      if (!Number.isSafeInteger(vertex) || vertex < 0 || vertex + 1 >= offsets.length) return -1;
      lo = offsets[vertex];
      hi = offsets[vertex + 1];
    }
    if (hi <= lo) return -1;

    const table = this.table;
    const incident = this.incident;
    const flags = table.flags;
    const curSign = (flags[current] ?? 0) & SIGN_MASK;
    const curDih = table.dihedral[current];
    const curEnd = this.endpointIndex(current, vertex);
    if (curEnd < 0) return -1;

    // Incoming travel direction: from the other endpoint of the current edge
    // into this vertex.
    let hasIn = false;
    let inX = 0;
    let inY = 0;
    let inZ = 0;
    const positions = table.position;
    if (current * 6 + 5 < positions.length) {
      const base = current * 6;
      const at = base + (curEnd === 0 ? 0 : 3);
      const other = base + (curEnd === 0 ? 3 : 0);
      const dx = positions[at] - positions[other];
      const dy = positions[at + 1] - positions[other + 1];
      const dz = positions[at + 2] - positions[other + 2];
      const length = Math.hypot(dx, dy, dz);
      if (length > 1e-12 && Number.isFinite(length)) {
        hasIn = true;
        inX = dx / length;
        inY = dy / length;
        inZ = dz / length;
      }
    }

    let candidates = 0;
    let only = -1;
    let bestTurn = Infinity;
    for (let k = lo; k < hi; k++) {
      const id = incident[k];
      if (id === current) continue;
      if (((flags[id] ?? 0) & SIGN_MASK) !== curSign) continue;
      candidates++;
      only = id;
      const turn = this.candidateTurn(id, vertex, hasIn, inX, inY, inZ);
      if (turn < bestTurn) bestTurn = turn;
    }
    if (candidates === 0) return -1;
    if (candidates === 1) return only;
    if (Number.isFinite(bestTurn) && bestTurn > MAX_JUNCTION_TURN_DEG) return -1;

    // More than one candidate at the junction. Near-tied turns are ambiguous
    // unless one of them keeps the current crease angle much better.
    const tiedLimit = Number.isFinite(bestTurn) ? bestTurn + AMBIGUOUS_TURN_DEG : Infinity;
    const dihedral = table.dihedral;
    const curDihValue = Number.isFinite(curDih) ? curDih : 0;
    let tied = 0;
    let chosen = -1;
    let chosenDih = Infinity;
    let chosenTurn = Infinity;
    let secondDih = Infinity;
    for (let k = lo; k < hi; k++) {
      const id = incident[k];
      if (id === current) continue;
      if (((flags[id] ?? 0) & SIGN_MASK) !== curSign) continue;
      const turn = this.candidateTurn(id, vertex, hasIn, inX, inY, inZ);
      if (turn > tiedLimit) continue;
      const d = dihedral[id];
      const diff = Number.isFinite(d) ? Math.abs(d - curDihValue) : 0;
      tied++;
      const better =
        chosen < 0 ||
        diff < chosenDih - 1e-9 ||
        (Math.abs(diff - chosenDih) <= 1e-9 &&
          (turn < chosenTurn - 1e-9 ||
            (Math.abs(turn - chosenTurn) <= 1e-9 && id < chosen)));
      if (better) {
        if (chosen >= 0) secondDih = chosenDih;
        chosen = id;
        chosenDih = diff;
        chosenTurn = turn;
      } else if (diff < secondDih) {
        secondDih = diff;
      }
    }
    if (tied === 1) return chosen;
    if (!(chosenDih <= DIHEDRAL_MATCH_DEG)) return -1;
    if (secondDih - chosenDih >= DIHEDRAL_SEPARATION_DEG) return chosen;
    return -1;
  }
}

/** Convenience for one-off queries and tests; hover code keeps a LoopIndex. */
export function edgeLoop(table: EdgeTable, allowedIds: ArrayLike<number>, start: number): number[] {
  return new LoopIndex(table, allowedIds).loopAt(start);
}
