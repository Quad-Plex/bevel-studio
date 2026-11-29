/**
 * Edges of a triangle mesh by their two vertices, in an open-addressing table over
 * typed arrays. Ids are handed out in the order edges are first added, which is
 * what the canonical enumeration of `edgeOrder.ts` is: walk the triangles, add
 * (a,b), (b,c), (c,a).
 *
 * The enumeration used to go through a `Map` keyed on a packed double
 * (`min * 2²¹ + max`, too big for a small integer, so every key was a heap number):
 * three passes over a million-triangle part did this, and its allocations were a
 * third of the time import took.
 */
export class EdgeIndex {
  /** The (min, max) vertices of each edge, in the order the edges were added. */
  private readonly edgeV: Uint32Array;
  private readonly slots: Int32Array;
  private readonly mask: number;
  /** How many distinct edges have been added. */
  count = 0;

  /** `maxEdges` is how many edges can be added at most (three per triangle). */
  constructor(maxEdges: number) {
    this.edgeV = new Uint32Array(maxEdges * 2);
    let size = 16;
    while (size < maxEdges * 2) size <<= 1;
    this.slots = new Int32Array(size);
    this.mask = size - 1;
  }

  private slotOf(lo: number, hi: number): number {
    let h = Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    let slot = (h ^ (h >>> 13)) & this.mask;
    for (;;) {
      const entry = this.slots[slot];
      if (entry === 0) return slot;
      const o = (entry - 1) * 2;
      if (this.edgeV[o] === lo && this.edgeV[o + 1] === hi) return slot;
      slot = (slot + 1) & this.mask;
    }
  }

  /** The id of the edge a–b (either way round), adding it first when it is new. */
  add(a: number, b: number): number {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const slot = this.slotOf(lo, hi);
    const entry = this.slots[slot];
    if (entry !== 0) return entry - 1;
    const id = this.count++;
    this.edgeV[id * 2] = lo;
    this.edgeV[id * 2 + 1] = hi;
    this.slots[slot] = id + 1;
    return id;
  }

  /** The id of the edge a–b, or -1 when it was never added. */
  find(a: number, b: number): number {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    return this.slots[this.slotOf(lo, hi)] - 1;
  }

  /** (min, max) vertices of every edge so far, 2 per edge, as a copy of exactly that length. */
  vertices(): Uint32Array {
    return this.edgeV.slice(0, this.count * 2);
  }
}
