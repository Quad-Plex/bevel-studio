import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkerRequest, WorkerResponse } from './protocol';
import { combineMeshes, invertMesh, makeCube } from './repair/testMeshes';
import { meshToStl } from './bevel/kernel';
import { DEFAULT_BEVEL, EDGE_CONVEX } from './types';

// The kernel is real except for what a test asks it to get wrong: a width of 9 mm
// is answered with a result that is not a closed solid, and one of 8 mm with one
// whose triangles cross.
const calls = vi.hoisted(() => ({ bevel: 0, released: 0 }));
// two triangles passing through each other, as a mesh
const CROSSING = vi.hoisted(() => ({
  positions: new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0, 2, -5, -5, 2, 5, -5, 2, 0, 5]),
  indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
}));
vi.mock('./bevel/kernel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bevel/kernel')>();
  return {
    ...actual,
    bevelMesh: vi.fn((...args: Parameters<typeof actual.bevelMesh>) => {
      calls.bevel++;
      const result = actual.bevelMesh(...args);
      const width = args[2].width;
      // a result above the checked size that does cross, and one that does not
      if (width === 7) return { ...result, crossingsChecked: false, selfIntersections: 0, mesh: CROSSING };
      if (width === 6) return { ...result, crossingsChecked: false, selfIntersections: 0 };
      if (width === 9) return { ...result, manifold: false, meta: { ...result.meta, watertight: false } };
      if (width === 8) return { ...result, selfIntersections: 3 };
      // a deferred result that is the source itself: its crossings are all inherited
      if (width === 4) {
        return {
          ...result,
          crossingsChecked: false,
          selfIntersections: 0,
          mesh: args[0],
          warnings: result.warnings.filter((warning) => warning.code !== 'bevel.inheritedCrossings'),
        };
      }
      // a closed result the kernel accepted with one zero-area triangle left in it
      if (width === 5) return { ...result, manifold: true, meta: { ...result.meta, watertight: true, degenerateTriangles: 1 } };
      return result;
    }),
    releaseMesh: vi.fn((mesh: Parameters<typeof actual.releaseMesh>[0]) => {
      calls.released++;
      actual.releaseMesh(mesh);
    }),
  };
});

const posted: WorkerResponse[] = [];
const scope = { postMessage: (message: WorkerResponse) => void posted.push(message), onmessage: null as unknown };
(globalThis as unknown as { self: unknown }).self = scope;

type Body<T extends WorkerRequest = WorkerRequest> = T extends unknown ? Omit<T, 'id'> : never;

let nextId = 1;
function send(request: Body): number {
  const id = nextId++;
  (scope.onmessage as (event: { data: WorkerRequest }) => void)({ data: { ...request, id } as WorkerRequest });
  return id;
}
async function answer(id: number): Promise<WorkerResponse> {
  return vi.waitFor(
    () => {
      const found = posted.find((message) => message.id === id && message.type !== 'progress');
      if (!found) throw new Error(`no answer to ${id} yet`);
      return found;
    },
    { timeout: 30_000, interval: 5 },
  );
}

describe('geometry worker', () => {
  let epoch = 0;
  let edges: Uint32Array;

  beforeAll(async () => {
    await import('./worker');
    const file = readFileSync(resolve(__dirname, '../../public/fixtures/hook-base.stl'));
    const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
    const imported = await answer(send({ type: 'import', buffer, name: 'hook.stl' }));
    if (imported.type !== 'imported') throw new Error('the sample did not import');
    epoch = imported.epoch;
    const table = imported.edges;
    const flags = new Uint8Array(table.flags);
    const dihedral = new Float32Array(table.dihedral);
    edges = Uint32Array.from(
      Array.from({ length: table.count }, (_, i) => i).filter((i) => flags[i] & EDGE_CONVEX && dihedral[i] > 30),
    );
  }, 60_000);

  const job = (type: 'preview' | 'export', width: number, ids: Uint32Array = edges): Body => {
    const params = { ...DEFAULT_BEVEL, width };
    return type === 'preview'
      ? { type, edges: ids.slice(), params, epoch }
      : { type, edges: ids.slice(), params, epoch, format: 'stl' };
  };

  it('previews, and writes the very result it previewed without bevelling again', async () => {
    const before = calls.bevel;
    const preview = await answer(send(job('preview', 0.4)));
    expect(preview.type).toBe('previewed');
    expect(calls.bevel).toBe(before + 1);

    const exported = await answer(send(job('export', 0.4)));
    expect(exported.type).toBe('exported');
    expect(calls.bevel).toBe(before + 1); // reused

    if (preview.type !== 'previewed' || exported.type !== 'exported') throw new Error('unreachable');
    const triangles = preview.indices.byteLength / 12;
    expect(exported.bytes.byteLength).toBe(84 + triangles * 50);
    expect(exported.name).toBe('hook-beveled.stl');
  });

  it('bevels again when the width, or the edges, are not the ones previewed', async () => {
    const before = calls.bevel;
    await answer(send(job('preview', 0.45)));
    await answer(send(job('export', 0.35)));
    expect(calls.bevel).toBe(before + 2);

    await answer(send(job('export', 0.35, edges.slice(0, edges.length - 1))));
    expect(calls.bevel).toBe(before + 3);
  });

  it('refuses to write a result that is not watertight, however the preview looked', async () => {
    const reply = await answer(send(job('export', 9)));
    expect(reply).toMatchObject({ type: 'error', message: expect.stringMatching(/not watertight/) });
  });

  it('refuses to write a result whose triangles cross', async () => {
    const reply = await answer(send(job('export', 8)));
    expect(reply).toMatchObject({ type: 'error', message: expect.stringMatching(/crosses itself \(3 triangle pairs\)/) });
  });

  it('refuses to write a manifold result that contains a zero-area triangle', async () => {
    const reply = await answer(send(job('export', 5)));
    expect(reply).toMatchObject({ type: 'error', message: expect.stringMatching(/zero-area triangle/) });
  });

  it('counts the crossings of a result too large to have been checked, before it writes anything', async () => {
    const refused = await answer(send(job('export', 7)));
    expect(refused).toMatchObject({ type: 'error', message: expect.stringMatching(/crosses itself \(1 triangle pair\)/) });

    const written = await answer(send(job('export', 6)));
    expect(written.type).toBe('exported');
  });

  it('answers a job for a document that has been replaced with a superseded error, and releases the old solids', async () => {
    const released = calls.released;
    const file = readFileSync(resolve(__dirname, '../../public/fixtures/hook-base.stl'));
    const buffer = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
    const imported = await answer(send({ type: 'import', buffer, name: 'again.stl' }));
    expect(imported.type).toBe('imported');
    expect(calls.released).toBe(released + 1);

    const stale = await answer(send(job('preview', 0.4))); // carries the old epoch
    expect(stale).toMatchObject({ type: 'error', code: 'superseded' });
  });

  it('opens two cubes that overlap as the one solid they make, and says so', async () => {
    // An assembly exported without a union: two closed shells that share space. Left
    // apart, a bevel of the outline crossed itself wherever one cube's surface lay inside
    // the other's (and the export gate refused it).
    const overlapping = meshToStl(combineMeshes(makeCube(20), makeCube(20, [10, 6, 4])));
    const imported = await answer(send({ type: 'import', buffer: overlapping, name: 'pile.stl' }));
    if (imported.type !== 'imported') throw new Error('the cubes did not import');
    expect(imported.result.meta.shells).toBe(1);
    expect(imported.result.meta.watertight).toBe(true);
    // two 20 mm cubes less the 10 x 14 x 16 mm they share
    expect(imported.result.meta.volume).toBeCloseTo(16000 - 2240, 3);
    expect(imported.result.warnings.map((warning) => warning.code)).toContain('shellsMerged');
  });

  it('leaves shells that are apart, and a cavity inside a solid, as they are', async () => {
    const apart = await answer(
      send({ type: 'import', buffer: meshToStl(combineMeshes(makeCube(10), makeCube(10, [30, 0, 0]))), name: 'two.stl' }),
    );
    if (apart.type !== 'imported') throw new Error('did not import');
    expect(apart.result.meta.shells).toBe(2);
    expect(apart.result.warnings.map((warning) => warning.code)).not.toContain('shellsMerged');

    const hollow = await answer(
      send({ type: 'import', buffer: meshToStl(combineMeshes(makeCube(24), invertMesh(makeCube(20, [2, 2, 2])))), name: 'hollow.stl' }),
    );
    if (hollow.type !== 'imported') throw new Error('did not import');
    expect(hollow.result.meta.volume).toBeCloseTo(24 ** 3 - 20 ** 3, 3);
    expect(hollow.result.warnings.map((warning) => warning.code)).not.toContain('shellsMerged');
  });

  it('writes a bevel whose only crossings were already in the input mesh', async () => {
    // A closed cube with one corner pulled through the opposite face: topologically
    // watertight, geometrically self-intersecting before Bevel Studio sees it.
    const cube = makeCube(10);
    const positions = new Float32Array(cube.positions);
    positions[7 * 3 + 2] = -15;
    const imported = await answer(send({ type: 'import', buffer: meshToStl({ positions, indices: cube.indices }), name: 'self-crossing.stl' }));
    if (imported.type !== 'imported') throw new Error('the self-crossing cube did not import');
    expect(imported.result.meta.watertight).toBe(true);

    const table = imported.edges;
    const flags = new Uint8Array(table.flags);
    // One edge away from the folded corner: the small result keeps the source
    // crossing, so this exercises the real kernel's small-result warning path.
    const ids = Uint32Array.of(4);
    expect(flags[4] & EDGE_CONVEX).toBeTruthy();
    const small = await answer(
      send({
        type: 'export',
        edges: ids,
        params: { ...DEFAULT_BEVEL, width: 0.2, segments: 2 },
        epoch: imported.epoch,
        format: 'stl',
      }),
    );
    expect(small.type).toBe('exported');
    if (small.type === 'exported') expect(small.inheritedCrossings).toBeGreaterThan(0);

    // The mocked width-4 result is deliberately deferred (above the checked size
    // in a real part) and is the source itself, so this covers the worker's
    // deferred classification path too.
    const deferred = await answer(
      send({
        type: 'export',
        edges: Uint32Array.of(4),
        params: { ...DEFAULT_BEVEL, width: 4, segments: 2 },
        epoch: imported.epoch,
        format: 'stl',
      }),
    );
    expect(deferred.type).toBe('exported');
    if (deferred.type === 'exported') expect(deferred.inheritedCrossings).toBeGreaterThan(0);
    // The cached result is now marked checked; a repeated export must still say
    // how many source crossings it keeps.
    const again = await answer(
      send({
        type: 'export',
        edges: Uint32Array.of(4),
        params: { ...DEFAULT_BEVEL, width: 4, segments: 2 },
        epoch: imported.epoch,
        format: 'stl',
      }),
    );
    expect(again.type).toBe('exported');
    if (again.type === 'exported') expect(again.inheritedCrossings).toBeGreaterThan(0);
  });
});
