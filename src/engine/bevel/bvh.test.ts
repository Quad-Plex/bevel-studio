import { describe, expect, it } from 'vitest';
import type { MeshData } from '../types';
import { buildBvh, raycast } from './bvh';
import { countInsideFacing, countInsideFacingFast } from './insideFacing';

/** A closed cube with 12 triangles, outward winding. */
function cube(size: number): MeshData {
  const v = [
    [0, 0, 0], [size, 0, 0], [size, size, 0], [0, size, 0],
    [0, 0, size], [size, 0, size], [size, size, size], [0, size, size],
  ];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [3, 0, 4, 7]];
  const indices: number[] = [];
  for (const [a, b, c, d] of quads) indices.push(a, b, c, a, c, d);
  return { positions: Float32Array.from(v.flat()), indices: Uint32Array.from(indices) };
}

describe('triangle BVH', () => {
  it('reaches every triangle, whatever the triangle count', () => {
    // A median split of five triangles leaves two and three, so leaves hold as few
    // as two; the node arrays were sized for four and dropped the nodes past their
    // end, and rays missed the triangles under them (most meshes: 23 of 35 test shapes).
    for (const count of [5, 9, 37, 120, 301]) {
      const positions: number[] = [];
      const indices: number[] = [];
      for (let t = 0; t < count; t++) {
        // triangles on a spiral, each small and apart from the others
        const a = t * 0.7;
        const c = [10 * Math.cos(a), 10 * Math.sin(a), t * 0.05];
        positions.push(c[0], c[1], c[2], c[0] + 0.3, c[1], c[2], c[0], c[1] + 0.3, c[2] + 0.1);
        indices.push(t * 3, t * 3 + 1, t * 3 + 2);
      }
      const mesh: MeshData = { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
      const bvh = buildBvh(mesh);
      const hit = { tri: -1 };
      for (let t = 0; t < count; t++) {
        // look at triangle t from above, with every other triangle ignored
        const skip = new Set<number>();
        for (let s = 0; s < count; s++) if (s !== t) skip.add(s);
        const o = [positions[t * 9] + 0.08, positions[t * 9 + 1] + 0.08, positions[t * 9 + 2] + 5];
        const distance = raycast(bvh, o[0], o[1], o[2], 0, 0, -1, 100, skip, hit);
        expect(hit.tri, `${count} triangles, triangle ${t}`).toBe(t);
        expect(distance).toBeGreaterThan(0);
      }
    }
  });
});

describe('inside-facing triangles', () => {
  it('the BVH count agrees with the exhaustive one', () => {
    const sound = cube(20);
    expect(countInsideFacing(sound)).toBe(0);
    expect(countInsideFacingFast(sound)).toBe(0);
    // flip one triangle: its front now looks into the cube
    const flipped = { positions: sound.positions, indices: Uint32Array.from(sound.indices) };
    [flipped.indices[1], flipped.indices[2]] = [flipped.indices[2], flipped.indices[1]];
    expect(countInsideFacing(flipped)).toBe(1);
    expect(countInsideFacingFast(flipped)).toBe(1);
    // and a skin 5 µm in front of a wall (a membrane left between two cutters)
    const skinned: MeshData = {
      positions: Float32Array.from([...sound.positions, 0, 0, 0.005, 20, 0, 0.005, 20, 20, 0.005, 0, 20, 0.005]),
      indices: Uint32Array.from([...sound.indices, 8, 9, 10, 8, 10, 11]),
    };
    expect(countInsideFacingFast(skinned)).toBe(countInsideFacing(skinned));
  });

  /** The mesh `b` joined to `a` as a shell of its own: its vertices are not shared with `a`'s. */
  const together = (a: MeshData, b: MeshData, at: [number, number, number] = [0, 0, 0], inward = false): MeshData => {
    const n = a.positions.length / 3;
    const moved = Float32Array.from(b.positions, (x, i) => x + at[i % 3]);
    const faces = Uint32Array.from(b.indices, (x) => x + n);
    if (inward) for (let t = 0; t < faces.length; t += 3) [faces[t + 1], faces[t + 2]] = [faces[t + 2], faces[t + 1]];
    return { positions: Float32Array.from([...a.positions, ...moved]), indices: Uint32Array.from([...a.indices, ...faces]) };
  };

  it('does not read a body that touches this one as its inside (two blocks that share a face)', () => {
    // A rod resting on a plate, a block set against another: the test point 2 µm in front of a
    // triangle at the contact is inside the other body, and the triangle read as facing into
    // the part (4 of 24 here, one warning in the app for a rod resting on a plate).
    const touching = together(cube(10), cube(10), [10, 0, 0]);
    expect(countInsideFacing(touching)).toBe(0);
    expect(countInsideFacingFast(touching)).toBe(0);
    // and one that overlaps it is judged shell by shell too
    const overlapping = together(cube(10), cube(10), [6, 3, 2]);
    expect(countInsideFacing(overlapping)).toBe(0);
    expect(countInsideFacingFast(overlapping)).toBe(0);
  });

  it('expects the wall of a cavity to be crossed an odd number of times from its front', () => {
    const hollow = together(cube(20), cube(8), [6, 6, 6], true);
    expect(countInsideFacing(hollow)).toBe(0);
    expect(countInsideFacingFast(hollow)).toBe(0);
    // one wall triangle of the cavity turned round faces into the solid, and is found
    const flipped = { positions: hollow.positions, indices: Uint32Array.from(hollow.indices) };
    const t = 12 * 3 + 3;
    [flipped.indices[t + 1], flipped.indices[t + 2]] = [flipped.indices[t + 2], flipped.indices[t + 1]];
    expect(countInsideFacing(flipped)).toBeGreaterThan(0);
    expect(countInsideFacingFast(flipped)).toBe(countInsideFacing(flipped));
  });
});
