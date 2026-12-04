import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeMesh } from '../analyze';
import { parseStl } from '../io/stl';
import { keyA, keyB, orderEdges } from '../topo/edgeOrder';
import type { MeshData } from '../types';
import { removeDuplicateFaces } from './repair';
import { combineMeshes, duplicateVertices, invertMesh, makeCube, subdividedCube } from './testMeshes';

/**
 * The string-keyed definition `removeDuplicateFaces` replaced: the first of a face wins, and
 * a face that comes back the other way round cancels the one kept (an internal wall), unless
 * almost every face is paired like that (a surface written double-sided).
 */
function referenceDedupe(indices: Uint32Array): number[] {
  /** the sorted triple, and whether sorting it took an odd number of swaps (the same network as the implementation, so a triangle that uses a vertex twice agrees too) */
  const sortedOf = (t: number): { key: string; odd: number } => {
    const v = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
    let odd = 0;
    for (const [i, j] of [[0, 1], [1, 2], [0, 1]]) {
      if (v[i] > v[j]) {
        [v[i], v[j]] = [v[j], v[i]];
        odd ^= 1;
      }
    }
    return { key: v.join(','), odd };
  };
  const run = (cancel: boolean): { keep: boolean[]; cancelled: number } => {
    const state = new Map<string, { t: number; odd: number }>(); // key -> kept triangle
    const keep: boolean[] = [];
    let cancelled = 0;
    for (let t = 0; t < indices.length / 3; t++) {
      const { key, odd } = sortedOf(t);
      const kept = state.get(key);
      keep[t] = false;
      if (kept === undefined) {
        state.set(key, { t, odd });
        keep[t] = true;
        continue;
      }
      if (cancel && keep[kept.t] && kept.odd !== odd) {
        keep[kept.t] = false;
        cancelled++;
        state.delete(key);
      }
    }
    return { keep, cancelled };
  };
  const total = indices.length / 3;
  let result = run(true);
  if (result.cancelled * 2 >= 0.9 * total) result = run(false);
  const out: number[] = [];
  for (let t = 0; t < total; t++) if (result.keep[t]) out.push(indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]);
  return out;
}

/**
 * A height field: one cell of `size` mm per entry, a block up to its height, written as a
 * soup (every face has corners of its own, the way an STL carries them) wound outward.
 */
function heightField(heights: number[][], size = 10): MeshData {
  const tri: number[] = [];
  const quad = (a: number[], b: number[], c: number[], d: number[], outward: number[]) => {
    const n = [0, 1, 2].map((i) => {
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]][i];
    });
    const flip = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] < 0;
    const order = flip ? [a, d, c, a, c, b] : [a, b, c, a, c, d];
    for (const q of order) tri.push(...q);
  };
  const rows = heights.length;
  const cols = heights[0].length;
  const h = (i: number, j: number) => (i < 0 || j < 0 || i >= rows || j >= cols ? 0 : heights[i][j]);
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      const x0 = j * size, x1 = x0 + size, y0 = i * size, y1 = y0 + size, z = heights[i][j];
      quad([x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z], [0, 0, 1]);
      quad([x0, y0, 0], [x1, y0, 0], [x1, y1, 0], [x0, y1, 0], [0, 0, -1]);
      // a wall on each side that is taller than the cell beside it, from that cell's top up
      const sides: [number, number, number[], number[][]][] = [
        [i - 1, j, [0, -1, 0], [[x0, y0], [x1, y0]]],
        [i + 1, j, [0, 1, 0], [[x0, y1], [x1, y1]]],
        [i, j - 1, [-1, 0, 0], [[x0, y0], [x0, y1]]],
        [i, j + 1, [1, 0, 0], [[x1, y0], [x1, y1]]],
      ];
      for (const [ni, nj, outward, [p, q]] of sides) {
        const low = h(ni, nj);
        if (z > low) quad([p[0], p[1], low], [q[0], q[1], low], [q[0], q[1], z], [p[0], p[1], z], outward);
      }
    }
  }
  return { positions: new Float32Array(tri), indices: Uint32Array.from({ length: tri.length / 3 }, (_, i) => i) };
}

describe('duplicate faces', () => {
  it('keeps the first of a face from whichever corner it repeats, and lets a face that comes back the other way round cancel it', () => {
    const mesh: MeshData = {
      positions: new Float32Array(15),
      indices: Uint32Array.from([0, 1, 2, 2, 0, 1, 1, 0, 2, 0, 1, 3, 3, 4, 0, 0, 3, 4]),
    };
    const result = removeDuplicateFaces(mesh);
    // (0,1,2) is repeated from another corner, then met the other way round: it and its
    // copies go (an internal wall); (3,4,0) is repeated from another corner: one stays
    expect(result.removed).toBe(4);
    expect(Array.from(result.mesh.indices)).toEqual([0, 1, 3, 3, 4, 0]);
  });

  it('keeps one of each face of a surface written double-sided, instead of cancelling it all', () => {
    const mesh: MeshData = {
      positions: new Float32Array(15),
      indices: Uint32Array.from([0, 1, 2, 2, 1, 0, 0, 2, 3, 3, 2, 0, 3, 2, 4, 4, 2, 3]),
    };
    const result = removeDuplicateFaces(mesh);
    expect(result.removed).toBe(3);
    expect(Array.from(result.mesh.indices)).toEqual([0, 1, 2, 0, 2, 3, 3, 2, 4]);
  });

  it('returns the same mesh when nothing repeats', () => {
    const mesh: MeshData = { positions: new Float32Array(12), indices: Uint32Array.from([0, 1, 2, 0, 2, 3]) };
    const result = removeDuplicateFaces(mesh);
    expect(result.removed).toBe(0);
    expect(result.mesh).toBe(mesh);
  });

  it('agrees with the string-keyed version on a large mesh full of repeats', () => {
    let state = 5;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    // 60 000 triangles drawn from 40 vertices (9 880 possible faces): crowded hash
    // chains, repeats in every order, and a share of triangles that use a vertex twice
    const indices = new Uint32Array(60_000 * 3);
    for (let i = 0; i < indices.length; i++) indices[i] = Math.floor(next() * 40);
    for (let t = 0; t < 20_000; t++) {
      const from = Math.floor(next() * 60_000) * 3;
      const o = t * 3;
      const rotated = [indices[from + 1], indices[from + 2], indices[from]];
      indices[o] = rotated[0];
      indices[o + 1] = rotated[1];
      indices[o + 2] = rotated[2];
    }
    const result = removeDuplicateFaces({ positions: new Float32Array(120), indices });
    const expected = referenceDedupe(indices);
    expect(Array.from(result.mesh.indices)).toEqual(expected);
    expect(result.removed).toBe((indices.length - expected.length) / 3);
    expect(result.removed).toBeGreaterThan(1000);
  });
});

/** Swap two corners of every `every`-th triangle, starting at the first. */
function flipEvery(mesh: MeshData, every: number): MeshData {
  const indices = mesh.indices.slice();
  for (let t = 0; t < indices.length / 3; t += every) {
    const corner = indices[t * 3 + 1];
    indices[t * 3 + 1] = indices[t * 3 + 2];
    indices[t * 3 + 2] = corner;
  }
  return { positions: mesh.positions, indices };
}

describe('triangles wound the wrong way', () => {
  const file = readFileSync(resolve(__dirname, '../../../public/fixtures/hook-base.stl'));
  const hook = parseStl(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer).mesh;
  const clean = analyzeMesh(hook, 'hook');

  it.each([2, 3, 7])('are turned back without disturbing anything else (every %i-th flipped)', (every) => {
    const fixed = analyzeMesh(flipEvery(hook, every), 'hook');
    expect(fixed.meta.watertight).toBe(true);
    expect(fixed.meta.triangles).toBe(clean.meta.triangles);
    expect(fixed.meta.volume).toBeCloseTo(clean.meta.volume, 6);
    expect(fixed.meta.edges).toBe(clean.meta.edges);
    expect(fixed.repairs.map((record) => record.code).sort()).toEqual(['flipped', 'sliver']);
    // a repair that "found" bow-ties and holes in a mesh that has none tore this apart
    expect(fixed.repairs.some((record) => ['nonManifold', 'hole', 'shell'].includes(record.code))).toBe(false);
  });

  it('leaves the edge table numbered the way the kernel numbers the repaired mesh', () => {
    for (const every of [2, 3, 5, 7]) {
      const fixed = analyzeMesh(flipEvery(hook, every), 'hook');
      const order = orderEdges(fixed.mesh.indices, fixed.mesh.positions.length / 3);
      expect(fixed.edges.count).toBe(order.count);
      for (let e = 0; e < order.count; e++) {
        expect([fixed.edges.v[e * 2], fixed.edges.v[e * 2 + 1]]).toEqual([keyA(order.keys[e]), keyB(order.keys[e])]);
      }
    }
  });

  it('are turned back on a surface of thousands of triangles whose faces were wound against each other', () => {
    // each face of the cube as one winding, the next face as the other
    const cube = subdividedCube(20, 20);
    const repaired = analyzeMesh(cube, 'cube');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.triangles).toBe(cube.indices.length / 3);
    expect(repaired.meta.volume).toBeCloseTo(20 ** 3, 3);
    expect(repaired.repairs.map((record) => record.code)).toEqual(['flipped']);
  });

  it('still takes an inside-out closed shell and turns it the right way out', () => {
    const inside = analyzeMesh(flipEvery(makeCube(10), 1), 'cube');
    expect(inside.meta.watertight).toBe(true);
    expect(inside.meta.volume).toBeCloseTo(1000, 6);
  });
});

/** The next float32 value from `value` in the algebraic `direction`, one ULP away. */
function adjacentFloat32(value: number, direction: 1 | -1): number {
  const f = Math.fround(value);
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, f, true);
  let bits = view.getUint32(0, true);
  if ((f > 0) === (direction > 0)) bits += 1;
  else bits -= 1;
  view.setUint32(0, bits, true);
  return view.getFloat32(0, true);
}

describe('damaged files', () => {
  /** every corner of every triangle moved by up to `amplitude` on each axis, like coordinates rounded in different ways */
  function shaken(mesh: MeshData, amplitude: number): MeshData {
    const soup = duplicateVertices(mesh);
    let seed = 12345;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296 - 0.5;
    };
    for (let i = 0; i < soup.positions.length; i++) soup.positions[i] += 2 * amplitude * next();
    return soup;
  }

  it.each([3e-4, 1e-3])('welds the corners of a cube that are %d mm apart, not drops it as debris', (amplitude) => {
    // Corners that belong together differed by more than the weld tolerance: every seam
    // was a crack, the cracks left eight open shells, and the repair dropped all of them
    // as tiny components (a cube with no volume).
    const repaired = analyzeMesh(shaken(makeCube(20), amplitude), 'shaken');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.triangles).toBe(12);
    expect(repaired.meta.volume).toBeCloseTo(8000, -1);
    expect(repaired.repairs.find((record) => record.code === 'weld')?.detail).toContain('apart');
    expect(repaired.repairs.some((record) => record.code === 'shell')).toBe(false);
  });

  it('leaves a clean file alone with the usual weld (nothing looser)', () => {
    const repaired = analyzeMesh(duplicateVertices(makeCube(20)), 'soup');
    expect(repaired.repairs.find((record) => record.code === 'weld')?.detail).not.toContain('apart');
    expect(repaired.meta.volume).toBeCloseTo(8000, 6);
  });

  it('welds corners one float32 step apart on a cube 100 m from the origin', () => {
    // The fixed retry cap was 3e-4 of the diagonal (0.0104 mm here), but opposite
    // one-ULP perturbations at 1e5 mm are 0.0156 mm apart, so none of the retries
    // could close the seams: the cube came back open with split vertices and holes.
    const cube = makeCube(20, [1e5, 1e5, 1e5]);
    const soup = duplicateVertices(cube);
    const copies = new Map<number, number>();
    for (let t = 0; t < cube.indices.length / 3; t++) {
      for (let k = 0; k < 3; k++) {
        const source = cube.indices[t * 3 + k];
        const copy = copies.get(source) ?? 0;
        copies.set(source, copy + 1);
        const direction = copy % 2 === 0 ? 1 : -1;
        for (let axis = 0; axis < 3; axis++) {
          soup.positions[(t * 3 + k) * 3 + axis] = adjacentFloat32(cube.positions[source * 3 + axis], direction);
        }
      }
    }

    const repaired = analyzeMesh(soup, 'far-cube');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.triangles).toBe(12);
    expect(repaired.meta.vertices).toBe(8);
    expect(repaired.meta.volume).toBeCloseTo(8000, 3);
    expect(repaired.repairs.find((record) => record.code === 'weld')?.detail).toContain('apart');
    expect(repaired.repairs.some((record) => record.code === 'shell')).toBe(false);
  });

  it('welds corners one float32 step apart on a small cube far from the origin', () => {
    // The float32 step (0.000244 mm) is above the 1e-4 base weld but below the
    // 1e-3 first retry, so the old gate skipped it and the cube stayed open.
    const cube = makeCube(1, [1000, 1000, 1000]);
    const soup = duplicateVertices(cube);
    const copies = new Map<number, number>();
    for (let t = 0; t < cube.indices.length / 3; t++) {
      for (let k = 0; k < 3; k++) {
        const source = cube.indices[t * 3 + k];
        const copy = copies.get(source) ?? 0;
        copies.set(source, copy + 1);
        const direction = copy % 2 === 0 ? 1 : -1;
        for (let axis = 0; axis < 3; axis++) {
          soup.positions[(t * 3 + k) * 3 + axis] = adjacentFloat32(cube.positions[source * 3 + axis], direction);
        }
      }
    }

    const repaired = analyzeMesh(soup, 'small-far-cube');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.triangles).toBe(12);
    expect(repaired.meta.vertices).toBe(8);
    expect(repaired.meta.volume).toBeCloseTo(1, 6);
  });

  it('joins a face cut finer than its neighbour (a T-junction) by splitting the neighbour', () => {
    // The top face's triangle (4, 5, 6) is cut at the midpoint of edge 5-6; the right face keeps
    // that edge whole. The open edge, and the sliver a fan would close it with, are not a hole.
    const cube = makeCube(10);
    const positions = new Float32Array(cube.positions.length + 3);
    positions.set(cube.positions);
    const p5 = [10, 0, 10];
    const p6 = [10, 10, 10];
    positions.set([(p5[0] + p6[0]) / 2, (p5[1] + p6[1]) / 2, (p5[2] + p6[2]) / 2], 8 * 3);
    const indices = Array.from(cube.indices);
    // triangle 2 is (4, 5, 6): replace it by (4, 5, m) and (4, m, 6)
    indices.splice(2 * 3, 3, 4, 5, 8, 4, 8, 6);
    const repaired = analyzeMesh({ positions, indices: Uint32Array.from(indices) }, 't-junction');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.boundaryEdges).toBe(0);
    expect(repaired.meta.volume).toBeCloseTo(1000, 6);
    expect(repaired.repairs.find((record) => record.code === 'hole')?.detail).toContain('T-junction');
  });

  it('fills the hole of two triangles that meet at a cube edge with the faces that were there', () => {
    // Triangles 2 (top) and 11 (right) share the cube's edge 5-6. A fan to the loop's
    // centroid, or the other diagonal, cut the corner off the cube.
    const cube = makeCube(10);
    const indices = Array.from(cube.indices);
    indices.splice(11 * 3, 3);
    indices.splice(2 * 3, 3);
    const repaired = analyzeMesh({ positions: cube.positions, indices: Uint32Array.from(indices) }, 'corner-hole');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(1000, 6);
    expect(repaired.meta.triangles).toBe(12);
    expect(repaired.meta.vertices).toBe(8);
  });

  it('pulls two cubes that touch along one edge apart into two closed shells', () => {
    // Four triangles on the edge they share: no solid has that, and the mesh was refused as
    // "not watertight" (and its second cube turned the wrong way round while it was at it).
    const repaired = analyzeMesh(combineMeshes(makeCube(10), makeCube(10, [10, 10, 0])), 'edge-touch');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.nonManifoldEdges).toBe(0);
    expect(repaired.meta.volume).toBeCloseTo(2000, 6);
    expect(repaired.meta.shells).toBe(2);
    expect(repaired.meta.flippedTriangles).toBe(0);
    expect(repaired.repairs.find((record) => record.code === 'nonManifold')?.detail).toContain('along 1 edge');
  });

  it('splits the edge where two blocks of one solid touch along a line (a 2 × 2 checkerboard of heights)', () => {
    // The two tall blocks meet along one vertical line, and the low blocks join them, so it is
    // one surface with four triangles on that edge: "not watertight", and nothing to pull
    // apart as separate bodies. The edge becomes two, sharing the vertex at the lower end.
    const repaired = analyzeMesh(heightField([[10, 5], [5, 10]]), 'checker');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.nonManifoldEdges).toBe(0);
    expect(repaired.meta.boundaryEdges).toBe(0);
    expect(repaired.meta.volume).toBeCloseTo(3000, 6);
    expect(repaired.meta.shells).toBe(1);
    expect(repaired.repairs.find((record) => record.code === 'nonManifold')?.detail).toContain('touch along a line');
  });

  it('splits every pinched edge of a larger checkerboard, and leaves an ordinary stepped block alone', () => {
    const checker = analyzeMesh(heightField(Array.from({ length: 4 }, (_, i) => Array.from({ length: 4 }, (_, j) => ((i + j) % 2 === 0 ? 10 : 5)))), 'checker-4x4');
    expect(checker.meta.watertight).toBe(true);
    expect(checker.meta.nonManifoldEdges).toBe(0);
    expect(checker.meta.volume).toBeCloseTo(8 * 1000 + 8 * 500, 6);
    const stepped = analyzeMesh(heightField([[10, 5], [5, 2]]), 'stepped');
    expect(stepped.meta.watertight).toBe(true);
    expect(stepped.repairs.some((record) => record.code === 'nonManifold')).toBe(false);
  });

  it('drops a fin: a triangle that stands on the edge of a closed part', () => {
    const cube = makeCube(10);
    const positions = new Float32Array(cube.positions.length + 3);
    positions.set(cube.positions);
    positions.set([20, 5, 5], cube.positions.length); // vertex 8, away from the part
    // vertices 5 and 6 are the top edge at x = 10, y = 0 .. 10
    const indices = Uint32Array.from([...cube.indices, 5, 6, 8]);
    const repaired = analyzeMesh({ positions, indices }, 'fin');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(1000, 6);
    expect(repaired.meta.triangles).toBe(12);
  });

  it('merges two cubes that share a whole face, wall and all, into one box', () => {
    // The face they share is two triangles in each cube, the same two the other way round:
    // an internal wall. One copy kept left a non-manifold edge all round it.
    const repaired = analyzeMesh(combineMeshes(makeCube(10), makeCube(10, [10, 0, 0])), 'shared-face');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(2000, 6);
    expect(repaired.meta.shells).toBe(1);
    expect(repaired.meta.triangles).toBe(20);
  });

  it('keeps an inside-out solid beside a sound one as a second shell, with no volume lost', () => {
    const repaired = analyzeMesh(combineMeshes(makeCube(10), invertMesh(makeCube(10, [30, 0, 0]))), 'two');
    expect(repaired.meta.volume).toBeCloseTo(2000, 6);
    expect(repaired.meta.shells).toBe(2);
  });
});
