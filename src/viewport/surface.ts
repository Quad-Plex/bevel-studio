import { Vector3, type Ray } from 'three';
import { buildBvh, raycast, type TriangleBvh } from '../engine/bevel/bvh';
import type { MeshData } from '../engine/types';

/** Parts up to this many triangles get their tree built on the spot (a few milliseconds); larger ones in a worker. */
export const SYNC_BVH_TRIANGLES = 20_000;

/** The part of `MeshWorkerClient` the index needs. */
export interface BvhBuilder {
  bvh(mesh: MeshData): Promise<TriangleBvh>;
}

/**
 * Ray queries against the source mesh for the selection brush: the surface
 * point under the cursor and per-edge occlusion. Uses the engine's triangle
 * BVH, so hovering a million-triangle part stays interactive (three's
 * Raycaster would test every triangle on every pointer move).
 *
 * A small part's tree is built lazily on the first query after `setMesh`. A large
 * one is built by a worker as soon as the mesh is set (on the main thread it froze
 * the first hover for the better part of a second per half million triangles), and
 * until it arrives the index is not `usable`: the brush shows nothing, rather than
 * edges it could not test for occlusion. Edges live on the source mesh, so
 * occlusion is tested against it even while the beveled preview is shown.
 */
export class SurfaceIndex {
  private mesh: MeshData | null = null;
  private bvh: TriangleBvh | null = null;
  private pending = false;
  private readonly dir = new Vector3();
  /** Called when a tree that was being built arrives (or the worker failed and the index can build one itself). */
  onReady: (() => void) | null = null;

  constructor(private readonly builder: BvhBuilder | null = null) {}

  setMesh(mesh: MeshData | null): void {
    if (mesh === this.mesh) return;
    this.mesh = mesh;
    this.bvh = null;
    this.pending = false;
    if (!mesh || !this.builder || mesh.indices.length / 3 <= SYNC_BVH_TRIANGLES) return;

    this.pending = true;
    const settled = (tree: TriangleBvh | null) => {
      if (this.mesh !== mesh) return; // another document by now
      this.bvh = tree;
      this.pending = false;
      this.onReady?.();
    };
    this.builder.bvh(mesh).then(settled, (error: unknown) => {
      // a replaced request is the newer document's business; a failure falls back to building here
      if (!(error instanceof Error && error.name === 'SupersededError')) settled(null);
    });
  }

  /** There is a mesh. */
  get ready(): boolean {
    return this.mesh !== null;
  }

  /** There is a mesh and queries can be answered now (its tree is not still being built elsewhere). */
  get usable(): boolean {
    return this.mesh !== null && !this.pending;
  }

  private tree(): TriangleBvh | null {
    if (this.pending) return null;
    if (!this.bvh && this.mesh && this.mesh.indices.length > 0) this.bvh = buildBvh(this.mesh);
    return this.bvh;
  }

  /** First hit along the ray, or null. */
  pick(ray: Ray, target = new Vector3()): Vector3 | null {
    const bvh = this.tree();
    if (!bvh) return null;
    const { origin: o, direction: d } = ray;
    const t = raycast(bvh, o.x, o.y, o.z, d.x, d.y, d.z, Infinity);
    if (!Number.isFinite(t)) return null;
    return target.copy(d).multiplyScalar(t).add(o);
  }

  /**
   * True when nothing on the mesh lies between `eye` and `point` (a point on
   * the surface), allowing `tolerance` mm for grazing hits on the faces next
   * to an edge.
   */
  visible(eye: Vector3, point: Vector3, tolerance: number): boolean {
    const bvh = this.tree();
    if (!bvh) return true;
    this.dir.subVectors(point, eye);
    const distance = this.dir.length();
    if (!(distance > 0)) return true;
    this.dir.multiplyScalar(1 / distance);
    const t = raycast(bvh, eye.x, eye.y, eye.z, this.dir.x, this.dir.y, this.dir.z, distance - tolerance);
    return !Number.isFinite(t) || t >= distance - tolerance;
  }
}
