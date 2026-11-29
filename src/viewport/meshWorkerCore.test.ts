import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BufferAttribute, BufferGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { buildBvh, raycast } from '../engine/bevel/bvh';
import { parseStl } from '../engine/io/stl';
import { analyzeMesh } from '../engine/analyze';
import { subdividedCube } from '../engine/repair/testMeshes';
import type { MeshData } from '../engine/types';
import { toCreasedNormals } from './creasedNormals';
import { handleMeshRequest, type BvhArrays } from './meshWorkerCore';

function hook(): MeshData {
  const file = readFileSync(resolve(__dirname, '../../public/fixtures/hook-base.stl'));
  return analyzeMesh(parseStl(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer).mesh, 'hook').mesh;
}

describe('mesh worker: normals', () => {
  it.each([
    ['the sample hook', hook()],
    ['a cube cut into thousands of facets', analyzeMesh(subdividedCube(12, 12), 'cube').mesh],
  ])('are the ones the main thread would make, for %s', (_name, mesh) => {
    const angle = (30 * Math.PI) / 180;
    const { response, transfer } = handleMeshRequest({ id: 7, type: 'shade', positions: mesh.positions, indices: mesh.indices, crease: angle });
    if (response.type !== 'shaded') throw new Error(`unexpected ${response.type}`);
    expect(response.id).toBe(7);
    expect(transfer).toHaveLength(2);

    const source = new BufferGeometry();
    source.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    source.setIndex(new BufferAttribute(mesh.indices, 1));
    const expected = toCreasedNormals(source, angle);
    expect(response.positions.length).toBe(mesh.indices.length * 3);
    expect(Array.from(response.positions)).toEqual(Array.from(expected.getAttribute('position').array));
    expect(Array.from(response.normals)).toEqual(Array.from(expected.getAttribute('normal').array));
  });

  it('does not touch the mesh it was asked about', () => {
    const mesh = hook();
    const before = [mesh.positions.slice(), mesh.indices.slice()] as const;
    handleMeshRequest({ id: 1, type: 'shade', positions: mesh.positions, indices: mesh.indices, crease: 0.5 });
    expect(Array.from(mesh.positions)).toEqual(Array.from(before[0]));
    expect(Array.from(mesh.indices)).toEqual(Array.from(before[1]));
  });
});

describe('mesh worker: BVH', () => {
  it('is the tree the main thread would build: the same rays hit the same triangles', () => {
    const mesh = analyzeMesh(subdividedCube(10, 10), 'cube').mesh;
    const { response, transfer } = handleMeshRequest({ id: 3, type: 'bvh', positions: mesh.positions, indices: mesh.indices });
    if (response.type !== 'bvh') throw new Error(`unexpected ${response.type}`);
    expect(transfer).toHaveLength(4);

    const arrays: BvhArrays = response.arrays;
    const sent = { ...arrays, positions: mesh.positions, indices: mesh.indices };
    const direct = buildBvh(mesh);
    expect(arrays.bounds.length).toBe(direct.bounds.length);
    expect(arrays.bounds.buffer.byteLength).toBe(direct.bounds.length * 8); // exact, not the scratch it was built in

    let state = 4;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
    let hits = 0;
    for (let k = 0; k < 400; k++) {
      const o: [number, number, number] = [random() * 14 - 2, random() * 14 - 2, random() * 14 - 2];
      const d: [number, number, number] = [random() - 0.5, random() - 0.5, random() - 0.5];
      const a = raycast(sent, ...o, ...d, Infinity);
      const b = raycast(direct, ...o, ...d, Infinity);
      expect(a).toBe(b);
      if (Number.isFinite(a)) hits++;
    }
    expect(hits).toBeGreaterThan(50);
  });

  it('answers a request it cannot serve with an error, not an exception', () => {
    const { response } = handleMeshRequest({ id: 9, type: 'bvh', positions: null as never, indices: null as never });
    expect(response).toMatchObject({ id: 9, type: 'error' });
  });
});
