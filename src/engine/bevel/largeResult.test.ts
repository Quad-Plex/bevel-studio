import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeMesh } from '../analyze';
import { DEFAULT_BEVEL, EDGE_CANDIDATE, type MeshData } from '../types';
import { subdividedCube } from '../repair/testMeshes';
import { CHECK_MAX_TRIANGLES, bevelMesh, initKernel } from './kernel';

describe('a result too large to be checked while editing', () => {
  let mesh: MeshData;
  let edges: Uint32Array;

  beforeAll(async () => {
    await initKernel();
    const analyzed = analyzeMesh(subdividedCube(60, 60), 'cube');
    mesh = analyzed.mesh;
    const ids: number[] = [];
    for (let i = 0; i < analyzed.edges.count && ids.length < 60; i++) {
      if (analyzed.edges.flags[i] & EDGE_CANDIDATE) ids.push(i);
    }
    edges = Uint32Array.from(ids);
  }, 60_000);

  it('says the crossing check is left for export, and counts nothing', () => {
    expect(mesh.indices.length / 3).toBeGreaterThan(CHECK_MAX_TRIANGLES);
    const result = bevelMesh(mesh, edges, { ...DEFAULT_BEVEL, width: 0.15, segments: 3 });
    expect(result.manifold).toBe(true);
    expect(result.mesh.indices.length / 3).toBeGreaterThan(CHECK_MAX_TRIANGLES);
    expect(result.crossingsChecked).toBe(false);
    expect(result.selfIntersections).toBe(0);
    expect(result.warnings.map((warning) => warning.code)).toContain('bevel.crossingsDeferred');
  }, 120_000);

  it('still checks a small result while it is edited', () => {
    const small = analyzeMesh(subdividedCube(2, 20), 'small');
    const ids = Uint32Array.from(
      Array.from({ length: small.edges.count }, (_, i) => i).filter((i) => small.edges.flags[i] & EDGE_CANDIDATE),
    );
    const result = bevelMesh(small.mesh, ids, { ...DEFAULT_BEVEL, width: 1 });
    expect(result.crossingsChecked).toBe(true);
    expect(result.warnings.map((warning) => warning.code)).not.toContain('bevel.crossingsDeferred');
  }, 60_000);
});
