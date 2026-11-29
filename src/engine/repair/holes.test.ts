import Module from 'manifold-3d';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeMesh } from '../analyze';
import { countSelfIntersections } from '../bevel/selfIntersection';
import type { MeshData } from '../types';
import { subdividedCube } from './testMeshes';

type Manifold = ReturnType<Awaited<ReturnType<typeof Module>>['Manifold']['cube']>;
let cylinder: MeshData;
let cylinderVolume = 0;

beforeAll(async () => {
  const wasm = await Module();
  wasm.setup();
  const solid: Manifold = wasm.Manifold.cylinder(20, 10, 10, 24);
  const out = solid.getMesh();
  const positions = new Float32Array((out.vertProperties.length / out.numProp) * 3);
  for (let i = 0; i < positions.length / 3; i++) for (let c = 0; c < 3; c++) positions[i * 3 + c] = out.vertProperties[i * out.numProp + c];
  cylinder = { positions, indices: Uint32Array.from(out.triVerts) };
  cylinderVolume = solid.volume();
});

function without(mesh: MeshData, ids: number[]): MeshData {
  const keep: number[] = [];
  for (let t = 0; t < mesh.indices.length / 3; t++) if (!ids.includes(t)) keep.push(mesh.indices[t * 3], mesh.indices[t * 3 + 1], mesh.indices[t * 3 + 2]);
  return { positions: mesh.positions.slice(), indices: Uint32Array.from(keep) };
}

describe('holes in a part with long triangles (a 24-sided cylinder, strip caps)', () => {
  it('closes eight lost triangles that meet at vertices, across the rim, with the ones that were there', () => {
    // Triangles 6..13 are a stretch of the side wall and of the bottom cap that meet along
    // the rim, so the hole pinches at several vertices. The vertices were split into one per
    // fan before the holes were closed: a loop ran through both halves of a pinch, and the
    // caps crossed each other over the gap (volume 9 % too large, 5 crossing pairs).
    const repaired = analyzeMesh(without(cylinder, [6, 7, 8, 9, 10, 11, 12, 13]), 'cylinder');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(cylinderVolume, 2);
    expect(repaired.meta.triangles).toBe(cylinder.indices.length / 3);
    expect(countSelfIntersections(repaired.mesh)).toBe(0);
    expect(repaired.warnings.some((warning) => warning.code === 'holesCrossing')).toBe(false);
  });

  it('closes a stretch of eight triangles in a row the same way', () => {
    const repaired = analyzeMesh(without(cylinder, [0, 1, 2, 3, 4, 5, 6, 7]), 'cylinder');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(cylinderVolume, 2);
    expect(countSelfIntersections(repaired.mesh)).toBe(0);
  });
});

describe('a hole across a sharp edge', () => {
  it('is closed by two faces that meet in the edge, not rounded off into a chamfer', () => {
    // 20 mm cube cut into 2.5 mm squares; a patch of both faces beside the edge x = 20, y = 0
    // is missing, so the hole's loop runs over the edge. Spreading the fold of the cap evenly
    // (the least bend of any one triangle) turned the corner into a bevel (7.8 mm3 short of the
    // cube); keeping the folds few and flat puts the crease where the edge was.
    const cube = subdividedCube(8, 20);
    const p = cube.positions;
    const keep: number[] = [];
    for (let t = 0; t < cube.indices.length / 3; t++) {
      const corners = [0, 1, 2].map((k) => cube.indices[t * 3 + k] * 3);
      const inside = corners.every((c) => p[c] >= 17.5 - 1e-3 && p[c + 1] <= 2.5 + 1e-3 && p[c + 2] >= 5 - 1e-3 && p[c + 2] <= 12.5 + 1e-3);
      if (!inside) keep.push(cube.indices[t * 3], cube.indices[t * 3 + 1], cube.indices[t * 3 + 2]);
    }
    expect(keep.length).toBeLessThan(cube.indices.length);
    const repaired = analyzeMesh({ positions: cube.positions, indices: Uint32Array.from(keep) }, 'cut-cube');
    expect(repaired.meta.watertight).toBe(true);
    expect(repaired.meta.volume).toBeCloseTo(20 ** 3, 3);
    expect(countSelfIntersections(repaired.mesh)).toBe(0);
  });
});
