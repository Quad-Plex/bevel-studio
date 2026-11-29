import { buildBvh, type TriangleBvh } from '../engine/bevel/bvh';
import { creasedNormalArray, expandTriangles } from './creasedCore';

/**
 * The viewport's own worker does the two pieces of work that scale with the size of
 * the model and used to run on the main thread: smooth-by-angle normals for every
 * mesh that is shown (each preview of a part), and the triangle BVH that the brush
 * tests occlusion against (built once per document, on the first hover). Both only
 * read the mesh, so a request carries a copy of it and the answer comes back as
 * transferred arrays. This file is the work itself, free of `self`, so the tests run
 * it directly; `meshWorker.ts` is the thin shell around it.
 */
export type MeshRequest =
  | { id: number; type: 'shade'; positions: Float32Array; indices: Uint32Array; crease: number }
  | { id: number; type: 'bvh'; positions: Float32Array; indices: Uint32Array };

/** A BVH without the mesh arrays, which the receiver already has. */
export type BvhArrays = Omit<TriangleBvh, 'positions' | 'indices'>;

export type MeshResponse =
  | { id: number; type: 'shaded'; positions: Float32Array; normals: Float32Array }
  | { id: number; type: 'bvh'; arrays: BvhArrays }
  | { id: number; type: 'error'; message: string };

export function handleMeshRequest(request: MeshRequest): { response: MeshResponse; transfer: ArrayBuffer[] } {
  try {
    const mesh = { positions: request.positions, indices: request.indices };
    if (request.type === 'shade') {
      const positions = expandTriangles(mesh);
      const normals = creasedNormalArray(positions, request.crease);
      return {
        response: { id: request.id, type: 'shaded', positions, normals },
        transfer: [positions.buffer as ArrayBuffer, normals.buffer as ArrayBuffer],
      };
    }
    const bvh = buildBvh(mesh);
    // the tree's arrays are views into scratch buffers sized for the worst case: send exact copies
    const arrays: BvhArrays = {
      bounds: bvh.bounds.slice(),
      first: bvh.first.slice(),
      count: bvh.count.slice(),
      order: bvh.order,
    };
    return {
      response: { id: request.id, type: 'bvh', arrays },
      transfer: [
        arrays.bounds.buffer as ArrayBuffer,
        arrays.first.buffer as ArrayBuffer,
        arrays.count.buffer as ArrayBuffer,
        arrays.order.buffer as ArrayBuffer,
      ],
    };
  } catch (reason) {
    return {
      response: { id: request.id, type: 'error', message: reason instanceof Error ? reason.message : String(reason) },
      transfer: [],
    };
  }
}
