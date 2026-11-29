import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeMesh } from '../analyze';
import { parseStl } from '../io/stl';
import { keyA, keyB, orderEdges } from '../topo/edgeOrder';
import type { MeshData } from '../types';
import { removeDuplicateFaces } from './repair';
import { makeCube, subdividedCube } from './testMeshes';

/** The string-keyed definition `removeDuplicateFaces` replaced. */
function referenceDedupe(indices: Uint32Array): number[] {
  const seen = new Set<string>();
  const keep: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const key = [indices[i], indices[i + 1], indices[i + 2]].sort((a, b) => a - b).join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    keep.push(indices[i], indices[i + 1], indices[i + 2]);
  }
  return keep;
}

describe('duplicate faces', () => {
  it('keeps the first of a face, whichever way round or from whichever corner it repeats', () => {
    const mesh: MeshData = {
      positions: new Float32Array(15),
      indices: Uint32Array.from([0, 1, 2, 2, 0, 1, 1, 0, 2, 0, 1, 3, 3, 4, 0, 0, 3, 4]),
    };
    const result = removeDuplicateFaces(mesh);
    expect(result.removed).toBe(3);
    expect(Array.from(result.mesh.indices)).toEqual([0, 1, 2, 0, 1, 3, 3, 4, 0]);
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
