import { describe, expect, it } from 'vitest';
import { EdgeIndex } from './edgeIndex';
import { orderEdges, VERTEX_LIMIT } from './edgeOrder';
import { buildTopology } from './topology';
import { buildTopology as buildKernelTopology } from '../bevel/topology';
import type { MeshData } from '../types';

/** The canonical enumeration as it was first written: a Map from packed pair to id. */
function referenceOrder(indices: Uint32Array): number[] {
  const seen = new Map<number, number>();
  const keys: number[] = [];
  const add = (u: number, v: number) => {
    if (u === v) return;
    const key = u < v ? u * VERTEX_LIMIT + v : v * VERTEX_LIMIT + u;
    if (!seen.has(key)) {
      seen.set(key, keys.length);
      keys.push(key);
    }
  };
  for (let i = 0; i < indices.length; i += 3) {
    add(indices[i], indices[i + 1]);
    add(indices[i + 1], indices[i + 2]);
    add(indices[i + 2], indices[i]);
  }
  return keys;
}

function randomIndices(seed: number, triangles: number, vertices: number): Uint32Array {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const indices = new Uint32Array(triangles * 3);
  for (let i = 0; i < indices.length; i++) indices[i] = Math.floor(next() * vertices);
  return indices;
}

describe('edge index', () => {
  it('numbers edges in order of first encounter, whichever way round they are met', () => {
    const index = new EdgeIndex(6);
    expect(index.add(4, 2)).toBe(0);
    expect(index.add(2, 9)).toBe(1);
    expect(index.add(2, 4)).toBe(0);
    expect(index.add(9, 2)).toBe(1);
    expect(index.add(0, 4294967295)).toBe(2);
    expect(index.count).toBe(3);
    expect(Array.from(index.vertices())).toEqual([2, 4, 2, 9, 0, 4294967295]);
    expect(index.find(9, 2)).toBe(1);
    expect(index.find(2, 3)).toBe(-1);
  });

  it.each([1, 2, 3])('gives the canonical enumeration on random triangles, degenerate ones included (seed %i)', (seed) => {
    // 3000 vertices, 9000 triangles: lots of shared edges, and repeated vertices
    // (self edges) among the draws
    const indices = randomIndices(seed, 9000, 3000);
    const expected = referenceOrder(indices);
    const order = orderEdges(indices, 3000);
    expect(order.count).toBe(expected.length);
    expect(Array.from(order.keys)).toEqual(expected);
  });

  it('is what both topology builders number their edges by', () => {
    const positions = new Float32Array(3000 * 3);
    const indices = randomIndices(9, 5000, 3000).map((v, i) => (i % 3 === 1 && v === 0 ? 1 : v));
    const mesh: MeshData = { positions, indices };
    const analyzer = buildTopology(mesh);
    const kernel = buildKernelTopology(mesh);
    const expected = referenceOrder(indices);
    expect(analyzer.edgeCount).toBe(expected.length);
    expect(kernel.edgeCount).toBe(expected.length);
    for (let e = 0; e < expected.length; e++) {
      const lo = Math.floor(expected[e] / VERTEX_LIMIT);
      const hi = expected[e] - lo * VERTEX_LIMIT;
      expect([analyzer.edgeV[e * 2], analyzer.edgeV[e * 2 + 1]]).toEqual([lo, hi]);
      expect([kernel.v[e * 2], kernel.v[e * 2 + 1]]).toEqual([lo, hi]);
    }
  });

  it('refuses a mesh with more vertices than the edge ids can address', () => {
    expect(() => orderEdges(new Uint32Array(3), VERTEX_LIMIT + 1)).toThrow(/edge-id packing/);
  });
});
