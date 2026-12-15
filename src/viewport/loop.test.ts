import { describe, expect, it } from 'vitest';
import { EDGE_CONCAVE, EDGE_CONVEX, type EdgeTable } from '../engine/types';
import { brushableEdges } from './brush';
import { edgeLoop, LoopIndex } from './loop';

type V3 = [number, number, number];

interface EdgeSpec {
  a: number;
  b: number;
  kind?: 'convex' | 'concave' | 'flat';
  dihedral?: number;
}

function makeTable(vertices: V3[], edges: EdgeSpec[]): EdgeTable {
  const count = edges.length;
  const v = new Uint32Array(count * 2);
  const position = new Float32Array(count * 6);
  const flags = new Uint8Array(count);
  const dihedral = new Float32Array(count);
  edges.forEach((edge, i) => {
    v[i * 2] = edge.a;
    v[i * 2 + 1] = edge.b;
    const pa = vertices[edge.a];
    const pb = vertices[edge.b];
    position.set([pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]], i * 6);
    flags[i] = edge.kind === 'concave' ? EDGE_CONCAVE : edge.kind === 'flat' ? 0 : EDGE_CONVEX;
    dihedral[i] = edge.dihedral ?? (edge.kind === 'flat' ? 0 : 90);
  });
  return {
    count,
    v,
    position,
    dihedral,
    flags,
    maxWidth: new Float32Array(count).fill(1),
    tris: new Uint32Array(count * 2).fill(0xffffffff),
  };
}

function ring(n: number, radius = 10, kind: 'convex' | 'concave' = 'convex'): EdgeTable {
  const vertices: V3[] = Array.from({ length: n }, (_, i) => {
    const angle = (i / n) * Math.PI * 2;
    return [radius * Math.cos(angle), radius * Math.sin(angle), 0];
  });
  const edges: EdgeSpec[] = Array.from({ length: n }, (_, i) => ({
    a: i,
    b: (i + 1) % n,
    kind,
  }));
  return makeTable(vertices, edges);
}

const all = (n: number) => Uint32Array.from(Array.from({ length: n }, (_, i) => i));

describe('edge loop selection', () => {
  it('closes a full circular rim from any starting edge in canonical order', () => {
    const table = ring(36);
    const ids = all(36);
    const expected = Array.from({ length: 36 }, (_, i) => i);

    expect(edgeLoop(table, ids, 0)).toEqual(expected);
    expect(edgeLoop(table, ids, 7)).toEqual(expected);
    expect(edgeLoop(table, ids, 35)).toEqual(expected);
    // Fresh indexes and different starting edges agree in any query order.
    const first = new LoopIndex(table, ids);
    const second = new LoopIndex(table, ids);
    expect(first.loopAt(7)).toEqual(expected);
    expect(second.loopAt(35)).toEqual(expected);
    expect(second.loopAt(7)).toEqual(first.loopAt(7));
    expect(first.loopAt(35)).toEqual(second.loopAt(7));

    // Real edge tables store endpoints as (min, max) vertex ids, so the
    // closing edge is oriented opposite the rest of the rim. The canonical
    // order must not depend on that orientation or on the starting edge.
    const canonical: EdgeTable = {
      ...table,
      v: Uint32Array.from(
        Array.from({ length: 36 }, (_, i) => {
          const a = i;
          const b = (i + 1) % 36;
          return a < b ? [a, b] : [b, a];
        }).flat(),
      ),
    };
    expect(edgeLoop(canonical, ids, 0)).toEqual(expected);
    expect(edgeLoop(canonical, ids, 7)).toEqual(expected);
    expect(edgeLoop(canonical, ids, 35)).toEqual(expected);

    // Reversing every edge flips the walk too, but not the canonical order.
    const reversed: EdgeTable = {
      ...table,
      v: Uint32Array.from(Array.from({ length: 36 }, (_, i) => [i + 1, i]).flat()).map(
        (v) => v % 36,
      ),
    };
    expect(edgeLoop(reversed, ids, 7)).toEqual(expected);
  });

  it('walks a faceted curve and a ring made of big 90 degree corners', () => {
    const table = makeTable(
      [
        [0, 0, 0],
        [10, 0, 0],
        [10, 10, 0],
        [0, 10, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 2, b: 3 },
        { a: 3, b: 0 },
      ],
    );
    expect(edgeLoop(table, all(4), 1)).toEqual([0, 1, 2, 3]);
  });

  it('walks an open chain from the middle in order, ending at its endpoints', () => {
    const table = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
        [4, 0, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 2, b: 3 },
        { a: 3, b: 4 },
      ],
    );
    const ids = all(4);
    expect(edgeLoop(table, ids, 1)).toEqual([0, 1, 2, 3]);
    expect(edgeLoop(table, ids, 0)).toEqual([0, 1, 2, 3]);
    expect(edgeLoop(table, ids, 3)).toEqual([0, 1, 2, 3]);
  });

  it('canonicalises open chains with mixed orientations and non-monotonic vertex ids', () => {
    // Chain along x: vertex 0 - vertex 2 - vertex 1 - vertex 3.
    // Vertex ids are deliberately out of chain order, and edge rows vary in
    // endpoint orientation so the walk can start in either direction.
    const vertices: V3[] = [
      [0, 0, 0],
      [2, 0, 0],
      [1, 0, 0],
      [3, 0, 0],
    ];
    const variants: Array<Array<[number, number]>> = [
      [
        [0, 2],
        [1, 2],
        [1, 3],
      ],
      [
        [2, 0],
        [2, 1],
        [3, 1],
      ],
      [
        [2, 0],
        [1, 2],
        [3, 1],
      ],
    ];
    for (const rows of variants) {
      const table = makeTable(
        vertices,
        rows.map(([a, b]) => ({ a, b })),
      );
      const index = new LoopIndex(table, all(3));
      for (let start = 0; start < 3; start++) {
        expect(index.loopAt(start)).toEqual([0, 1, 2]);
      }
    }
  });

  it('reuses an out buffer without leaking stale ids across loops', () => {
    const table = ring(8);
    const index = new LoopIndex(table, all(8));
    const buffer = [99, 98, 97];
    expect(index.loopAt(3, buffer)).toBe(buffer);
    expect(buffer).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(index.loopAt(0, buffer)).toBe(buffer);
    expect(buffer).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(index.loopAt(99, buffer)).toBe(buffer);
    expect(buffer).toEqual([]);

    const chain = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
      ],
    );
    const open = new LoopIndex(chain, all(2));
    const scratch = [42];
    for (let start = 0; start < 2; start++) {
      expect(open.loopAt(start, scratch)).toBe(scratch);
      expect(scratch).toEqual([0, 1]);
    }
  });

  it('follows the straight continuation past a branch instead of turning onto it', () => {
    const table = makeTable(
      [
        [-1, 0, 0],
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 1, b: 3 },
      ],
    );
    expect(edgeLoop(table, all(3), 0)).toEqual([0, 1]);
    // A branch edge has two equally sharp continuations at the T: stop there.
    expect(edgeLoop(table, all(3), 2)).toEqual([2]);
  });

  it('stops at an ambiguous three-way corner such as a cube vertex', () => {
    const vertices: V3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ];
    const edges: EdgeSpec[] = [
      { a: 0, b: 1 },
      { a: 1, b: 2 },
      { a: 2, b: 3 },
      { a: 3, b: 0 },
      { a: 4, b: 5 },
      { a: 5, b: 6 },
      { a: 6, b: 7 },
      { a: 7, b: 4 },
      { a: 0, b: 4 },
      { a: 1, b: 5 },
      { a: 2, b: 6 },
      { a: 3, b: 7 },
    ];
    const table = makeTable(vertices, edges);
    const ids = all(12);
    for (let edge = 0; edge < 12; edge++) {
      expect(edgeLoop(table, ids, edge)).toEqual([edge]);
    }
  });

  it('stops at a symmetric Y junction', () => {
    const angle = (120 * Math.PI) / 180;
    const table = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [Math.cos(angle), Math.sin(angle), 0],
        [Math.cos(2 * angle), Math.sin(2 * angle), 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 0, b: 2 },
        { a: 0, b: 3 },
      ],
    );
    expect(edgeLoop(table, all(3), 0)).toEqual([0]);
  });

  it('never crosses between a convex and a concave crease', () => {
    const table = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
      [
        { a: 0, b: 1, kind: 'convex' },
        { a: 1, b: 2, kind: 'concave' },
      ],
    );
    expect(edgeLoop(table, all(2), 0)).toEqual([0]);
    expect(edgeLoop(table, all(2), 1)).toEqual([1]);
  });

  it('uses dihedral similarity to break a near tie, and stays ambiguous when it cannot', () => {
    const angle = (a: number) => (a * Math.PI) / 180;
    const makeNearTie = (dihedralA: number, dihedralB: number) =>
      makeTable(
        [
          [-1, 0, 0],
          [0, 0, 0],
          [2 * Math.cos(angle(5)), 2 * Math.sin(angle(5)), 0],
          [2 * Math.cos(angle(-6)), 2 * Math.sin(angle(-6)), 0],
        ],
        [
          { a: 0, b: 1, dihedral: 90 },
          { a: 1, b: 2, dihedral: dihedralA },
          { a: 1, b: 3, dihedral: dihedralB },
        ],
      );

    // e1 turns 5° and is a 40° crease; e2 turns 6° and matches the 90° crease.
    expect(edgeLoop(makeNearTie(40, 90), all(3), 0)).toEqual([0, 2]);
    // Both candidates share the current crease angle: truly ambiguous.
    expect(edgeLoop(makeNearTie(90, 90), all(3), 0)).toEqual([0]);
  });

  it('keeps a clear straight continuation even when its dihedral differs', () => {
    const angle = (a: number) => (a * Math.PI) / 180;
    const table = makeTable(
      [
        [-1, 0, 0],
        [0, 0, 0],
        [2 * Math.cos(angle(5)), 2 * Math.sin(angle(5)), 0],
        [2 * Math.cos(angle(30)), 2 * Math.sin(angle(30)), 0],
      ],
      [
        { a: 0, b: 1, dihedral: 90 },
        { a: 1, b: 2, dihedral: 40 },
        { a: 1, b: 3, dihedral: 90 },
      ],
    );
    expect(edgeLoop(table, all(3), 0)).toEqual([0, 1]);
  });

  it('respects the brush filter and leaves flat/unpickable edges out', () => {
    // Two disconnected rings: convex at z = 0, concave at z = 50.
    const table = makeTable(
      [
        ...Array.from({ length: 12 }, (_, i) => {
          const a = (i / 12) * Math.PI * 2;
          return [10 * Math.cos(a), 10 * Math.sin(a), 0] as V3;
        }),
        ...Array.from({ length: 12 }, (_, i) => {
          const a = (i / 12) * Math.PI * 2;
          return [5 * Math.cos(a), 5 * Math.sin(a), 50] as V3;
        }),
      ],
      [
        ...Array.from({ length: 12 }, (_, i) => ({ a: i, b: (i + 1) % 12 })),
        ...Array.from({ length: 12 }, (_, i) => ({
          a: 12 + i,
          b: 12 + ((i + 1) % 12),
          kind: 'concave' as const,
        })),
      ],
    );
    const convexIds = brushableEdges(table, 'outside');
    const concaveIds = brushableEdges(table, 'inside');
    expect(Array.from(convexIds)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(edgeLoop(table, convexIds, 0)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(edgeLoop(table, concaveIds, 12)).toEqual(Array.from({ length: 12 }, (_, i) => 12 + i));
    expect(edgeLoop(table, convexIds, 12)).toEqual([]);
    expect(edgeLoop(table, brushableEdges(table, 'all'), 0)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(edgeLoop(table, brushableEdges(table, 'all'), 12)).toEqual(Array.from({ length: 12 }, (_, i) => 12 + i));

    // One flat (diagonal) edge on a ring breaks the brushable loop into an open chain.
    const broken = makeTable(
      [
        [10, 0, 0],
        [5, 8.66, 0],
        [-5, 8.66, 0],
        [-10, 0, 0],
        [-5, -8.66, 0],
        [5, -8.66, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 2, b: 3 },
        { a: 3, b: 4, kind: 'flat' },
        { a: 4, b: 5 },
        { a: 5, b: 0 },
      ],
    );
    const chain = edgeLoop(broken, brushableEdges(broken, 'all'), 0);
    // Canonical open chain: the smaller end edge id (2) comes first.
    expect(chain).toEqual([2, 1, 0, 5, 4]);
    for (const id of chain) {
      expect(edgeLoop(broken, brushableEdges(broken, 'all'), id)).toEqual(chain);
    }
  });

  it('handles sparse vertex ids, duplicates, invalid ids and malformed edges safely', () => {
    const sparse = ring(4);
    sparse.v.set([0, 1_000_000, 1_000_000, 1_000_001, 1_000_001, 1_000_002, 1_000_002, 0]);
    expect(edgeLoop(sparse, all(4), 0)).toEqual([0, 1, 2, 3]);
    expect(edgeLoop(sparse, [0, 0, 1, 4, -1, 1.5, 2, 3], 2)).toEqual([0, 1, 2, 3]);

    const table = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 0 },
      ],
    );
    expect(edgeLoop(table, all(2), -1)).toEqual([]);
    expect(edgeLoop(table, all(2), 2)).toEqual([]);
    expect(edgeLoop(table, Uint32Array.from([1]), 0)).toEqual([]);

    // Truncated vertex array: the edge cannot be walked but is still itself a loop.
    const damaged: EdgeTable = { ...table, v: new Uint32Array(2) };
    expect(edgeLoop(damaged, [0, 1], 0)).toEqual([0]);
    expect(edgeLoop(damaged, [0, 1], 1)).toEqual([1]);

    // A self-loop edge cannot walk anywhere.
    const selfLoop: EdgeTable = {
      ...table,
      v: Uint32Array.from([0, 0, 1, 0]),
    };
    expect(edgeLoop(selfLoop, [0, 1], 0)).toEqual([0]);

    // Zero-length geometry still walks degree-2 chains without hanging.
    const degenerate: EdgeTable = {
      ...table,
      position: new Float32Array(12),
    };
    expect(edgeLoop(degenerate, [0, 1], 0)).toEqual([0, 1]);
  });

  it('normalises fractional and non-finite counts and rejects out-of-range ids', () => {
    const base = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 2, b: 3 },
      ],
    );
    const fractional: EdgeTable = { ...base, count: 2.5 };
    const ids = [0, 1, 2];
    const index = new LoopIndex(fractional, ids);
    expect(index.has(0)).toBe(true);
    expect(index.has(1)).toBe(true);
    expect(index.has(2)).toBe(false);
    expect(index.loopAt(2)).toEqual([]);
    expect(index.loopAt(0)).toEqual([0, 1]);
    expect(ids).toEqual([0, 1, 2]);

    for (const count of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3]) {
      const malformed: EdgeTable = { ...base, count };
      const empty = new LoopIndex(malformed, [0, 1, 2]);
      expect(empty.has(0)).toBe(false);
      expect(empty.loopAt(0)).toEqual([]);
    }
  });

  it('clamps huge finite counts to the backing arrays without throwing', () => {
    const base = makeTable(
      [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
        [3, 0, 0],
      ],
      [
        { a: 0, b: 1 },
        { a: 1, b: 2 },
        { a: 2, b: 3 },
      ],
    );
    for (const count of [1e12, Number.MAX_SAFE_INTEGER]) {
      const malformed: EdgeTable = { ...base, count };
      const index = new LoopIndex(malformed, [0, 1, 2, 3, 1e9]);
      expect(index.has(0)).toBe(true);
      expect(index.has(2)).toBe(true);
      expect(index.has(3)).toBe(false);
      expect(index.has(1e9)).toBe(false);
      for (let start = 0; start < 3; start++) {
        const loop = index.loopAt(start);
        expect(loop).toEqual([0, 1, 2]);
        expect(loop.every((id) => Number.isInteger(id) && id >= 0 && id < 3)).toBe(true);
      }
    }

    // No backing rows at all: a huge claimed count clamps to zero.
    const empty = makeTable([], []);
    const none = new LoopIndex({ ...empty, count: 1e12 }, [0, 1]);
    expect(none.has(0)).toBe(false);
    expect(none.loopAt(0)).toEqual([]);
  });

  it('ignores malformed endpoint pairs consistently and leaves adjacency intact', () => {
    const vertices: V3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
      [3, 0, 0],
      [4, 0, 0],
    ];
    const base = makeTable(vertices, [
      { a: 0, b: 1 },
      { a: 1, b: 2 },
      { a: 0, b: 1 },
      { a: 0, b: 1 },
      { a: 2, b: 3 },
      { a: 0, b: 1 },
      { a: 0, b: 1 },
      { a: 3, b: 4 },
    ]);
    const rawV = Float64Array.from([
      0, 1, // 0: valid
      1, 2, // 1: valid
      2.5, 3, // 2: fractional
      -1, 2, // 3: negative
      2, 3, // 4: valid
      0, Number.POSITIVE_INFINITY, // 5: non-finite
      1, Number.MAX_SAFE_INTEGER + 2, // 6: unsafe integer
      3, 4, // 7: valid
    ]);
    const damaged: EdgeTable = { ...base, v: rawV as unknown as Uint32Array };
    const allowed = [0, 1, 2, 3, 4, 5, 6, 7];
    const rawBefore = rawV.slice();
    const allowedBefore = allowed.slice();

    const index = new LoopIndex(damaged, allowed);
    expect(index.loopAt(0)).toEqual([0, 1, 4, 7]);
    expect(index.loopAt(7)).toEqual([0, 1, 4, 7]);
    for (const id of [2, 3, 5, 6]) {
      expect(index.has(id)).toBe(true);
      expect(index.loopAt(id)).toEqual([id]);
    }
    for (const id of [0, 1, 4, 7]) {
      const loop = index.loopAt(id);
      expect(loop.every((edge) => Number.isInteger(edge) && edge >= 0 && edge < 8)).toBe(true);
      expect(loop.some((edge) => edge === 2 || edge === 3 || edge === 5 || edge === 6)).toBe(false);
    }
    expect(rawV).toEqual(rawBefore);
    expect(allowed).toEqual(allowedBefore);

    // Huge but safe sparse vertex ids use the remap path without overflowing.
    const huge = ring(4);
    huge.v.set([0, 1_000_000_000_000, 1_000_000_000_000, 1_000_000_001, 1_000_000_001, 1_000_000_002, 1_000_000_002, 0]);
    expect(edgeLoop(huge, all(4), 0)).toEqual([0, 1, 2, 3]);
  });

  it('does not mutate the table or the allowed set, and stays iterative on long chains', () => {
    const n = 4000;
    const vertices: V3[] = Array.from({ length: n + 1 }, (_, i) => [i, 0, 0]);
    const edges: EdgeSpec[] = Array.from({ length: n }, (_, i) => ({ a: i, b: i + 1 }));
    const table = makeTable(vertices, edges);
    const ids = all(n);
    const flagsBefore = table.flags.slice();
    const vBefore = table.v.slice();
    const posBefore = table.position.slice();
    const idsBefore = ids.slice();

    const index = new LoopIndex(table, ids);
    const loop = index.loopAt(n / 2);
    expect(loop).toHaveLength(n);
    expect(loop[0]).toBe(0);
    expect(loop[n - 1]).toBe(n - 1);
    expect(table.flags).toEqual(flagsBefore);
    expect(table.v).toEqual(vBefore);
    expect(table.position).toEqual(posBefore);
    expect(ids).toEqual(idsBefore);

    // A closed ring of 4000 edges also completes in one pass.
    const closed = ring(4000);
    expect(new LoopIndex(closed, all(4000)).loopAt(123)).toHaveLength(4000);
  });
});
