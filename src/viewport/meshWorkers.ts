import { MeshWorkerClient } from './meshClient';

/**
 * The two workers the viewport uses, started on first use. Shading and the BVH get
 * one each: a million-triangle BVH takes a second or two, and a preview's normals
 * should not wait behind it.
 */
const createMeshWorker = (): Worker => new Worker(new URL('./meshWorker.ts', import.meta.url), { type: 'module' });

let shading: MeshWorkerClient | null = null;
let bvh: MeshWorkerClient | null = null;

export function shadingWorker(): MeshWorkerClient {
  return (shading ??= new MeshWorkerClient(createMeshWorker));
}

export function bvhWorker(): MeshWorkerClient {
  return (bvh ??= new MeshWorkerClient(createMeshWorker));
}
