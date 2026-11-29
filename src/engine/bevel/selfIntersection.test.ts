import { describe, expect, it } from 'vitest';
import type { MeshData } from '../types';
import { countSelfIntersections } from './selfIntersection';

function meshOf(triangles: number[][][]): MeshData {
  const positions: number[] = [];
  const indices: number[] = [];
  for (const triangle of triangles) {
    const base = positions.length / 3;
    for (const point of triangle) positions.push(point[0], point[1], point[2]);
    indices.push(base, base + 1, base + 2);
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

describe('self-intersection gate', () => {
  it('reports two triangles that genuinely cross', () => {
    const mesh = meshOf([
      [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
      [[2, -5, -5], [2, 5, -5], [2, 0, 5]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(1);
  });

  it('reports two coplanar triangles that overlap in area', () => {
    const mesh = meshOf([
      [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
      [[2, 2, 0], [8, 2, 0], [2, 8, 0]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(1);
  });

  it('does not report a sub-weld contact that only touches at a corner', () => {
    // The second triangle is within 1e-3 mm of the first plane and its
    // projection touches the first triangle at one corner, but the surfaces
    // do not overlap. The old 3-D SAT called this a crossing.
    const mesh = meshOf([
      [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
      [[10, 0, -1e-7], [12, 1, 5e-4], [10, 2, 5e-4]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(0);
  });

  it('does not report a speck: a crossing whose smaller triangle is under 20 µm across', () => {
    // a 10 µm triangle standing through a big one
    const mesh = meshOf([
      [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
      [[2, 2, -0.005], [2.01, 2, -0.005], [2, 2, 0.005]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(0);
  });

  it('still reports a crossing of 0.4 mm triangles that goes 0.2 mm deep', () => {
    const mesh = meshOf([
      [[0, 0, 0], [0.4, 0, 0], [0, 0.4, 0]],
      [[0.1, 0.1, -0.2], [0.3, 0.1, -0.2], [0.1, 0.1, 0.2]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(1);
  });

  it('does not report a small triangle lying within 30 µm of the plane of the other triangle', () => {
    // 0.4 mm across, corners 27 µm on one side and 6 µm on the other (the hook's far corner)
    const mesh = meshOf([
      [[0, 0, 0], [5, 0, 0], [0, 5, 0]],
      [[1, 1, -0.027], [1.3, 1, 0.006], [1, 1.3, 0.0]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(0);
  });

  it('does not report two near-coincident sheets that share a few hundredths of a square millimetre', () => {
    // the boolean's rounding of two surfaces a micron apart: 0.03 × 0.03 mm overlap
    const mesh = meshOf([
      [[0, 0, 0], [0.04, 0, 0], [0, 0.04, 0]],
      [[0.01, 0.01, 0.0004], [0.05, 0.01, -0.0004], [0.01, 0.05, 0.0004]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(0);
  });

  it('still reports two coplanar sheets that overlap by a visible area', () => {
    const mesh = meshOf([
      [[0, 0, 0], [4, 0, 0], [0, 4, 0]],
      [[1, 1, 0.0004], [5, 1, -0.0004], [1, 5, 0.0004]],
    ]);
    expect(countSelfIntersections(mesh)).toBe(1);
  });

  it('finds every crossing among thousands of triangles, whatever their order', () => {
    // A lattice of flat 1 mm triangles 5 mm apart, and a vertical triangle through
    // 40 of them. Nothing else touches: the answer is exactly those 40 pairs.
    let state = 7;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    const triangles: number[][][] = [];
    const slots: number[] = [];
    for (let ix = 0; ix < 50; ix++) {
      for (let iy = 0; iy < 50; iy++) {
        const x = ix * 5;
        const y = iy * 5;
        triangles.push([[x, y, 0], [x + 1, y, 0], [x, y + 1, 0]]);
        slots.push(triangles.length - 1);
      }
    }
    const crossed = new Set<number>();
    while (crossed.size < 40) crossed.add(Math.floor(random() * slots.length));
    for (const t of crossed) {
      const [[x, y]] = triangles[t];
      triangles.push([[x + 0.2, y + 0.2, -2], [x + 0.6, y + 0.2, 2], [x + 0.4, y + 0.6, 2]]);
    }

    // shuffle, so the sweep order is nothing like the index order
    const order = triangles.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    const mesh = meshOf(order.map((i) => triangles[i]));

    const pairs: string[] = [];
    const count = countSelfIntersections(mesh, (a, b) => pairs.push(`${a}:${b}`));
    expect(count).toBe(40);
    expect(new Set(pairs).size).toBe(40);
    for (const pair of pairs) {
      const [a, b] = pair.split(':').map(Number);
      expect(a).toBeLessThan(b); // reported in index order, as before
    }
  });
});
