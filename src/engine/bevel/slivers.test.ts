import { describe, expect, it } from 'vitest';
import { cleanSlivers, SLIVER_ALTITUDE } from './slivers';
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

/** The triangle's area in mm². */
function area(positions: ArrayLike<number>, indices: ArrayLike<number>, t: number): number {
  const p = (k: number) => [positions[indices[t * 3 + k] * 3], positions[indices[t * 3 + k] * 3 + 1], positions[indices[t * 3 + k] * 3 + 2]];
  const [a, b, c] = [p(0), p(1), p(2)];
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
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

  it('merges a triangle of no area with the two beside it, leaving the surface exactly where it was (a T-junction on a cube)', () => {
    // A corner M on the cube's top-right edge splits the top face's triangle in two, and a triangle of
    // no area (5, 6, M) closes the T-junction against the right face. Nothing can be flipped (the
    // right face's triangle is across the long edge and the two new ones would be as thin) or
    // collapsed (no short edge); the three become the one they were.
    const cube = makeCube(10);
    const positions = new Float32Array(cube.positions.length + 3);
    positions.set(cube.positions);
    positions.set([10, 5, 10], cube.positions.length); // vertex 8, on the edge 5 - 6
    const indices: number[] = [];
    for (let t = 0; t < cube.indices.length / 3; t++) {
      const tri = Array.from(cube.indices.slice(t * 3, t * 3 + 3));
      if ([...tri].sort().join(',') === '4,5,6') indices.push(4, 5, 8, 4, 8, 6, 5, 6, 8);
      else indices.push(...tri);
    }
    expect(indices.length / 3).toBe(14);
    expect(Array.from({ length: 14 }, (_, t) => altitude(positions, indices, t)).filter((h) => h < 1e-9).length).toBe(1);
    const result = cleanSlivers(positions, indices, null);
    expect(result).not.toBeNull();
    expect(result!.merged).toBe(1);
    expect(result!.flipped).toBe(0);
    expect(result!.collapsed).toBe(0);
    expect(result!.indices.length / 3).toBe(12);
    expect(result!.positions.length / 3).toBe(8); // the corner is gone
    expect(signedVolume(result!.positions, result!.indices)).toBeCloseTo(1000, 9);
    for (let t = 0; t < 12; t++) expect(altitude(result!.positions, result!.indices, t)).toBeGreaterThan(1);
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

  it('gives a triangle of no area one by moving its middle corner a few nanometres when nothing else can be done', () => {
    // b is exactly on a-c, five triangles meet at it (no merge), and the triangle across a-c is itself a
    // sliver (d 10 nm off the line), so a flip would only make another of the same: the corner is moved.
    const positions = new Float32Array([0, 0, 0, 5, 0, 0, 10, 0, 0, 5, -0.00001, 0, 7, 5, 0, 2, 4, 0]);
    const [A, B, C, D, P, Q] = [0, 1, 2, 3, 4, 5];
    // (a, c, b) has no area; (a, d, c) is across it; (a, b, q), (b, p, q) and (b, c, p) are the face above
    const mesh = new Uint32Array([A, C, B, A, D, C, A, B, Q, B, P, Q, B, C, P]);
    expect(altitude(positions, mesh, 0)).toBeLessThan(1e-9);
    const result = cleanSlivers(positions, mesh, null);
    expect(result).not.toBeNull();
    expect(result!.nudged).toBe(1);
    expect(result!.merged).toBe(0);
    expect(altitude(result!.positions, result!.indices, 0)).toBeGreaterThan(4e-6);
    // the corner moved up, toward the face beside it, by a few nanometres and no more
    const corner = Array.from({ length: result!.positions.length / 3 }, (_, i) => Array.from(result!.positions.slice(i * 3, i * 3 + 3))).filter((v) => Math.abs(v[0] - 5) < 1e-6 && v[1] > 0);
    expect(corner.length).toBe(1);
    expect(corner[0][1]).toBeGreaterThanOrEqual(1e-5 - 1e-9);
    expect(corner[0][1]).toBeLessThan(1e-4);
  });

  it('nudges a triangle of no area near 1e5 mm by a local step, not by its distance from the origin', () => {
    const base = [0, 0, 0, 5, 0, 0, 10, 0, 0, 5, -0.00001, 0, 7, 5, 0, 2, 4, 0];
    const indices = new Uint32Array([0, 2, 1, 0, 3, 2, 0, 1, 5, 1, 4, 5, 1, 2, 4]);
    // x is the triangle's long axis, so the tiny y offset that makes it degenerate
    // is still representable beside the large coordinate.
    const positions = new Float32Array(base);
    for (let i = 0; i < positions.length; i += 3) positions[i] += 1e5;
    const result = cleanSlivers(positions, indices, null);
    expect(result).not.toBeNull();
    expect(result!.nudged).toBe(1);
    expect(result!.merged).toBe(0);
    expect(altitude(result!.positions, result!.indices, 0)).toBeGreaterThan(4e-6);
    const corner = Array.from({ length: result!.positions.length / 3 }, (_, i) =>
      Array.from(result!.positions.slice(i * 3, i * 3 + 3)),
    ).filter((v) => Math.abs(v[0] - (1e5 + 5)) < 1e-6 && v[1] > 1e-6);
    expect(corner.length).toBe(1);
    // ~2.85e-5 mm: a local step. The old scale moved it by ~0.27 mm.
    expect(corner[0][1]).toBeLessThan(1e-4);

    // Translated along every axis too: the move is lost in float32 at that distance,
    // but no corner may be left a visible dent off the line either.
    const far = new Float32Array(base);
    for (let i = 0; i < far.length; i++) far[i] += 1e5;
    // The move is smaller than one float32 step at 1e5 mm on every axis, so it
    // rounds back; nothing changed and the cleanup reports nothing.
    const away = cleanSlivers(far, indices, null);
    expect(away).toBeNull();
  });

  it('nudges a tiny-area triangle above the large-result altitude threshold, as the export gate counts its area', () => {
    // A 7.4 µm long sliver whose area is 3.33e-9 mm² (under the 1e-8 mm² export
    // gate) but whose altitude is 0.9 nm (above DEGENERATE_ALTITUDE): a large
    // result asks cleanSlivers for the 2e-7 mm altitude limit, and it must still
    // be caught by the area threshold.
    const positions = new Float32Array([
      0, 0, 0,
      0.0074, 0, 0,
      0.0037, 0.0000009, 0,
      0.0037, -0.00001, 0,
      0.005, 0.005, 0,
      0.002, 0.004, 0,
    ]);
    const indices = new Uint32Array([0, 2, 1, 0, 3, 2, 0, 1, 5, 1, 4, 5, 1, 2, 4]);
    expect(area(positions, indices, 0)).toBeLessThan(1e-8);
    expect(altitude(positions, indices, 0)).toBeGreaterThan(1e-7);
    const result = cleanSlivers(positions, indices, null, 2e-7, 1, 0);
    expect(result).not.toBeNull();
    expect(result!.nudged).toBe(1);
    expect(area(result!.positions, result!.indices, 0)).toBeGreaterThanOrEqual(1e-8);
  });

  it('still lifts a sub-micron-area triangle over the gate when its neighbours are tiny too', () => {
    const positions = new Float32Array([
      0, 0, 0,
      0.0001, 0, 0,
      0.00005, 0.00000001, 0,
      0.00005, -0.000001, 0,
      0.00008, 0.001, 0,
      0.00002, 0.0008, 0,
    ]);
    const indices = new Uint32Array([0, 2, 1, 0, 3, 2, 0, 1, 5, 1, 4, 5, 1, 2, 4]);
    expect(area(positions, indices, 0)).toBeLessThan(1e-8);
    // Level 2's flips leave another sub-threshold triangle here; the cleanup must
    // reject that result, and the kernel's lower-level pass must still clear the
    // cluster without leaving any triangle under the export gate's area.
    expect(cleanSlivers(positions, indices, null, 2e-7, 1, 2)).toBeNull();
    const result = cleanSlivers(positions, indices, null, 2e-7, 1, 0);
    expect(result).not.toBeNull();
    for (let t = 0; t < result!.indices.length / 3; t++) {
      expect(area(result!.positions, result!.indices, t), `triangle ${t}`).toBeGreaterThanOrEqual(1e-8);
    }
  });

  it('only merges and nudges at level 0, and scales its limits down for a narrow bevel', () => {
    // the first sliver of this file: a flip at the full level, nothing at level 0
    const positions = new Float32Array([0, 0, 0, 10, 0, 0, 5, -0.0002, 0, 5, 5, 0]);
    const indices = new Uint32Array([0, 2, 1, 0, 1, 3]);
    expect(cleanSlivers(positions, indices, null, SLIVER_ALTITUDE, 1, 2)!.flipped).toBe(1);
    expect(cleanSlivers(positions, indices, null, SLIVER_ALTITUDE, 1, 0)).toBeNull();
    // the cube's two needles, 0.5 µm apart: collapsed at the full limits, left alone by those of a 0.001 mm bevel
    const cube = makeCube(10);
    const p2 = new Float32Array(cube.positions.length + 6);
    p2.set(cube.positions);
    p2.set([10, 5, 10, 10, 5.0005, 10], cube.positions.length);
    const i2: number[] = [];
    for (let t = 0; t < cube.indices.length / 3; t++) {
      const tri = Array.from(cube.indices.slice(t * 3, t * 3 + 3));
      const key = [...tri].sort().join(',');
      if (key === '4,5,6') i2.push(4, 5, 8, 4, 8, 9, 4, 9, 6);
      else if (key === '1,5,6') i2.push(1, 6, 9, 1, 9, 8, 1, 8, 5);
      else i2.push(...tri);
    }
    expect(cleanSlivers(p2, i2, null, SLIVER_ALTITUDE, 1, 2)!.collapsed).toBe(1);
    expect(cleanSlivers(p2, i2, null, SLIVER_ALTITUDE * 0.001, 0.001, 2)).toBeNull();
  });

  it('leaves a mesh without slivers alone', () => {
    const cube = makeCube(10);
    expect(cleanSlivers(cube.positions, cube.indices, null)).toBeNull();
  });
});
