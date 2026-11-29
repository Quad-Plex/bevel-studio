import { describe, expect, it } from 'vitest';
import { cleanSlivers } from './slivers';
import { makeCube } from '../repair/testMeshes';

function signedVolume(positions: ArrayLike<number>, indices: ArrayLike<number>): number {
  let v = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    v +=
      positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1]) -
      positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c]) +
      positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c]);
  }
  return v / 6;
}

/** Twice the area over the longest edge, the smallest altitude of a triangle. */
function altitude(positions: ArrayLike<number>, indices: ArrayLike<number>, t: number): number {
  const p = (k: number) => [positions[indices[t * 3 + k] * 3], positions[indices[t * 3 + k] * 3 + 1], positions[indices[t * 3 + k] * 3 + 2]];
  const [a, b, c] = [p(0), p(1), p(2)];
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
  const longest = Math.max(Math.hypot(...u), Math.hypot(...v), Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]));
  return n / longest;
}

describe('cleanSlivers', () => {
  it('flips the long edge of a sliver whose middle corner lies on it, leaving the surface where it was', () => {
    // a (0,0), c (10,0), b (5, -0.0002) almost on the segment a-c, d (5,5) across it
    const positions = new Float32Array([0, 0, 0, 10, 0, 0, 5, -0.0002, 0, 5, 5, 0]);
    const indices = new Uint32Array([0, 2, 1, 0, 1, 3]); // (a, b, c) and (a, c, d)
    expect(altitude(positions, indices, 0)).toBeLessThan(1e-3);
    const result = cleanSlivers(positions, indices, null);
    expect(result).not.toBeNull();
    expect(result!.flipped).toBe(1);
    expect(result!.collapsed).toBe(0);
    for (let t = 0; t < result!.indices.length / 3; t++) expect(altitude(result!.positions, result!.indices, t)).toBeGreaterThan(1);
    // the same four corners, none moved (the compaction may number them differently)
    const corners = (p: ArrayLike<number>) =>
      Array.from({ length: p.length / 3 }, (_, i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]].join(',')).sort();
    expect(corners(result!.positions)).toEqual(corners(positions));
    // both triangles still face up
    for (let t = 0; t < 2; t++) {
      const [a, b, c] = [0, 1, 2].map((k) => result!.indices[t * 3 + k] * 3);
      const nz = (result!.positions[b] - result!.positions[a]) * (result!.positions[c + 1] - result!.positions[a + 1]) - (result!.positions[b + 1] - result!.positions[a + 1]) * (result!.positions[c] - result!.positions[a]);
      expect(nz).toBeGreaterThan(0);
    }
  });

  it('collapses the short edge of a needle that cannot be flipped, and keeps the cube closed and its volume', () => {
    // two vertices 0.5 µm apart on the cube's top-right edge: the top and the right face each get a needle
    const cube = makeCube(10);
    const positions = new Float32Array(cube.positions.length + 6);
    positions.set(cube.positions);
    positions.set([10, 5, 10, 10, 5.0005, 10], cube.positions.length); // vertices 8 and 9
    const indices: number[] = [];
    for (let t = 0; t < cube.indices.length / 3; t++) {
      const tri = Array.from(cube.indices.slice(t * 3, t * 3 + 3));
      const key = [...tri].sort().join(',');
      if (key === '4,5,6') indices.push(4, 5, 8, 4, 8, 9, 4, 9, 6); // top, along the edge 5 - 6
      else if (key === '1,5,6') indices.push(1, 6, 9, 1, 9, 8, 1, 8, 5); // right face
      else indices.push(...tri);
    }
    expect(indices.length / 3).toBe(16);
    expect(Math.abs(signedVolume(positions, indices) - 1000)).toBeLessThan(1e-3);
    const result = cleanSlivers(positions, indices, null);
    expect(result).not.toBeNull();
    expect(result!.collapsed).toBe(1);
    expect(result!.indices.length / 3).toBe(14);
    expect(Math.abs(signedVolume(result!.positions, result!.indices) - 1000)).toBeLessThan(1e-3);
    // every edge still has two triangles
    const edge = new Map<string, number>();
    for (let t = 0; t < result!.indices.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = result!.indices[t + k];
        const b = result!.indices[t + ((k + 1) % 3)];
        const key = a < b ? `${a}_${b}` : `${b}_${a}`;
        edge.set(key, (edge.get(key) ?? 0) + 1);
      }
    }
    expect([...edge.values()].every((n) => n === 2)).toBe(true);
  });

  it('leaves a mesh without slivers alone', () => {
    const cube = makeCube(10);
    expect(cleanSlivers(cube.positions, cube.indices, null)).toBeNull();
  });
});
