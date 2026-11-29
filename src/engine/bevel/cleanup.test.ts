import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeParsedStl } from '../analyze';
import { parseStl } from '../io/stl';
import { DEFAULT_BEVEL, EDGE_CONVEX, type MeshData } from '../types';
import { bevelMesh, initKernel, releaseMesh, weldMesh } from './kernel';

/** The string-keyed grid weld `weldMesh` replaced, kept as the definition of its output. */
function referenceWeld(positions: Float32Array, indices: Uint32Array, tolerance: number): MeshData {
  const inv = 1 / tolerance;
  const tol2 = tolerance * tolerance;
  const cells = new Map<string, number[]>();
  const outPos: number[] = [];
  const remap = new Uint32Array(positions.length / 3);
  for (let i = 0; i < positions.length / 3; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const cx = Math.round(x * inv);
    const cy = Math.round(y * inv);
    const cz = Math.round(z * inv);
    let id = -1;
    for (let dx = -1; dx <= 1 && id < 0; dx++) {
      for (let dy = -1; dy <= 1 && id < 0; dy++) {
        for (let dz = -1; dz <= 1 && id < 0; dz++) {
          const bucket = cells.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!bucket) continue;
          for (const cand of bucket) {
            const ex = outPos[cand * 3] - x;
            const ey = outPos[cand * 3 + 1] - y;
            const ez = outPos[cand * 3 + 2] - z;
            if (ex * ex + ey * ey + ez * ez <= tol2) {
              id = cand;
              break;
            }
          }
        }
      }
    }
    if (id < 0) {
      id = outPos.length / 3;
      outPos.push(x, y, z);
      const key = `${cx},${cy},${cz}`;
      const bucket = cells.get(key);
      if (bucket) bucket.push(id);
      else cells.set(key, [id]);
    }
    remap[i] = id;
  }
  const outIdx = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) outIdx[i] = remap[indices[i]];
  return { positions: new Float32Array(outPos), indices: outIdx };
}

/** Small deterministic generator, so a failing case can be replayed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('kernel weld', () => {
  it.each([1, 2, 3, 4, 5])('gives the same mesh as the grid weld it replaced (seed %i)', (seed) => {
    const next = random(seed);
    const tolerance = 1e-3;
    // Clusters of points a fraction of the tolerance apart, a few of them
    // straddling cell borders and some exactly equal, so chains of near merges occur.
    const count = 3000;
    const positions = new Float32Array(count * 3);
    let o = 0;
    while (o < positions.length) {
      const bx = Math.round(next() * 4) * 0.0013 + (next() < 0.1 ? -0.0005 : 0);
      const by = Math.round(next() * 4) * 0.0013;
      const bz = Math.round(next() * 4) * 0.0013 + 7;
      const copies = 1 + Math.floor(next() * 4);
      for (let c = 0; c < copies && o < positions.length; c++) {
        const jitter = next() < 0.3 ? 0 : (next() - 0.5) * 2.4e-3;
        positions[o++] = bx + jitter;
        positions[o++] = by + (next() < 0.5 ? 0 : (next() - 0.5) * 1.6e-3);
        positions[o++] = bz;
      }
    }
    const indices = new Uint32Array(count - (count % 3));
    for (let i = 0; i < indices.length; i++) indices[i] = Math.floor(next() * count);

    const actual = weldMesh(positions, indices, tolerance);
    const expected = referenceWeld(positions, indices, tolerance);
    expect(Array.from(actual.positions)).toEqual(Array.from(expected.positions));
    expect(Array.from(actual.indices)).toEqual(Array.from(expected.indices));
    expect(actual.positions.length).toBeLessThan(positions.length);
  });

  it('keeps a non-finite vertex as a vertex of its own, and welds -0 with 0', () => {
    const positions = new Float32Array([
      0, 0, 0, //
      -0, 0, 0,
      NaN, 1, 1,
      NaN, 1, 1,
      5, 5, 5,
    ]);
    const indices = Uint32Array.from([0, 1, 4, 2, 3, 4]);
    const actual = weldMesh(positions, indices, 1e-3);
    const expected = referenceWeld(positions, indices, 1e-3);
    expect(Array.from(actual.indices)).toEqual(Array.from(expected.indices));
    expect(actual.positions.length / 3).toBe(expected.positions.length / 3);
    expect(actual.indices[1]).toBe(actual.indices[0]); // 0 and -0
    expect(actual.indices[3]).not.toBe(actual.indices[4]); // each NaN vertex stays its own
  });
});

describe('kernel cache release', () => {
  let mesh: MeshData;
  let edges: Uint32Array;

  beforeAll(async () => {
    await initKernel();
    const file = readFileSync(resolve(__dirname, '../../../public/fixtures/hook-base.stl'));
    const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
    const analyzed = analyzeParsedStl(parseStl(buffer), 'hook');
    mesh = analyzed.mesh;
    const ids: number[] = [];
    for (let i = 0; i < analyzed.edges.count; i++) {
      if (analyzed.edges.flags[i] & EDGE_CONVEX && analyzed.edges.dihedral[i] > 30) ids.push(i);
    }
    edges = Uint32Array.from(ids);
  }, 60_000);

  it('rebuilds what it dropped, and gives the same bevel again', () => {
    const params = { ...DEFAULT_BEVEL, width: 0.4 };
    const before = bevelMesh(mesh, edges, params);
    expect(before.manifold).toBe(true);

    releaseMesh(mesh);
    releaseMesh(mesh); // nothing left to release the second time
    releaseMesh(null);

    const after = bevelMesh(mesh, edges, params);
    expect(after.manifold).toBe(true);
    expect(Array.from(after.mesh.positions)).toEqual(Array.from(before.mesh.positions));
    expect(Array.from(after.mesh.indices)).toEqual(Array.from(before.mesh.indices));
  });

  it('is repeatable run after run, which is what lets the worker reuse a result', () => {
    const params = { ...DEFAULT_BEVEL, width: 0.3, segments: 3 };
    const first = bevelMesh(mesh, edges, params);
    const second = bevelMesh(mesh, edges, params);
    expect(Array.from(second.mesh.indices)).toEqual(Array.from(first.mesh.indices));
    expect(second.meta.volume).toBe(first.meta.volume);
  });
});
