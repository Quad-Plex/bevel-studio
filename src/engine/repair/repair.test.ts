import { describe, expect, it } from 'vitest';
import type { MeshData } from '../types';
import { removeDuplicateFaces } from './repair';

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
