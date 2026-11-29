import { Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { buildBvh } from '../engine/bevel/bvh';
import { SupersededError } from '../engine/client';
import { subdividedCube } from '../engine/repair/testMeshes';
import type { MeshData } from '../engine/types';
import { SYNC_BVH_TRIANGLES, SurfaceIndex } from './surface';

const small = subdividedCube(4, 10); // 192 triangles
/** A flat strip of triangles in the plane z = 0, to make a mesh just over the size that is built in a worker. */
function strip(triangles: number): MeshData {
  const positions = new Float32Array((triangles + 2) * 3);
  const indices = new Uint32Array(triangles * 3);
  for (let v = 0; v < triangles + 2; v++) {
    positions[v * 3] = v;
    positions[v * 3 + 1] = v % 2;
  }
  for (let t = 0; t < triangles; t++) indices.set([t, t + 1, t + 2], t * 3);
  return { positions, indices };
}

/** A builder the test finishes by hand. */
function manualBuilder() {
  const requests: Array<{ mesh: MeshData; resolve: (bvh: ReturnType<typeof buildBvh>) => void; reject: (error: Error) => void }> = [];
  return {
    requests,
    builder: {
      bvh: (mesh: MeshData) =>
        new Promise<ReturnType<typeof buildBvh>>((resolve, reject) => requests.push({ mesh, resolve, reject })),
    },
  };
}

const down = new Ray(new Vector3(5, 5, 50), new Vector3(0, 0, -1));
/** Straight down onto the middle of a triangle of the flat strip. */
const onStrip = new Ray(new Vector3(6, 0.5, 5), new Vector3(0, 0, -1));
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('surface index', () => {
  it('builds a small part\'s tree itself, on the first query, and never asks a worker', () => {
    expect(small.indices.length / 3).toBeLessThanOrEqual(SYNC_BVH_TRIANGLES);
    const { builder, requests } = manualBuilder();
    const index = new SurfaceIndex(builder);
    index.setMesh(small);
    expect(index.usable).toBe(true);
    expect(index.pick(down)).not.toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('leaves a large part\'s tree to a worker, and answers nothing until it arrives', async () => {
    const mesh = strip(SYNC_BVH_TRIANGLES + 10);
    const { builder, requests } = manualBuilder();
    const index = new SurfaceIndex(builder);
    let ready = 0;
    index.onReady = () => ready++;
    index.setMesh(mesh);

    expect(requests).toHaveLength(1);
    expect(index.ready).toBe(true);
    expect(index.usable).toBe(false);
    expect(index.pick(onStrip)).toBeNull();
    // not usable, so nothing is tested for occlusion: a point is "visible", which the brush never asks while not usable
    expect(index.visible(new Vector3(0, 0, 9), new Vector3(1, 0.5, 0), 0.01)).toBe(true);

    requests[0].resolve(buildBvh(mesh));
    await flush();
    expect(ready).toBe(1);
    expect(index.usable).toBe(true);
    expect(index.pick(onStrip)).not.toBeNull();
    expect(index.pick(new Ray(new Vector3(6, 0.5, 5), new Vector3(0, 0, 1)))).toBeNull(); // pointing away from it
  });

  it('drops a tree that arrives for a document that has been replaced', async () => {
    const first = strip(SYNC_BVH_TRIANGLES + 10);
    const { builder, requests } = manualBuilder();
    const index = new SurfaceIndex(builder);
    index.setMesh(first);
    index.setMesh(small); // another file was opened
    expect(index.usable).toBe(true);
    let ready = 0;
    index.onReady = () => ready++;
    requests[0].resolve(buildBvh(first));
    await flush();
    expect(ready).toBe(0);
    expect(index.pick(down)).not.toBeNull(); // still the small part's own tree
  });

  it('does nothing for a request that was replaced by a newer one', async () => {
    const { builder, requests } = manualBuilder();
    const index = new SurfaceIndex(builder);
    const mesh = strip(SYNC_BVH_TRIANGLES + 10);
    index.setMesh(mesh);
    let ready = 0;
    index.onReady = () => ready++;
    requests[0].reject(new SupersededError());
    await flush();
    expect(ready).toBe(0);
    expect(index.usable).toBe(false); // still waiting for the newer request
  });

  it('builds the tree itself if the worker fails', async () => {
    const mesh = strip(SYNC_BVH_TRIANGLES + 10);
    const { builder, requests } = manualBuilder();
    const index = new SurfaceIndex(builder);
    let ready = 0;
    index.onReady = () => ready++;
    index.setMesh(mesh);
    requests[0].reject(new Error('worker crashed'));
    await flush();
    expect(ready).toBe(1);
    expect(index.usable).toBe(true);
    expect(index.pick(onStrip)).not.toBeNull();
  });
});

