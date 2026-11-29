import { SupersededError } from '../engine/client';
import type { MeshData } from '../engine/types';
import type { TriangleBvh } from '../engine/bevel/bvh';
import type { MeshRequest, MeshResponse } from './meshWorkerCore';

export { SupersededError };

/** What the worker hands back for a mesh: three vertices per triangle, and a normal for each. */
export interface CreasedShading {
  positions: Float32Array;
  normals: Float32Array;
}

interface Job {
  make: (id: number) => MeshRequest;
  accept: (response: MeshResponse) => unknown;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
}

/**
 * Main-thread side of the viewport's mesh worker. One job runs at a time; a job
 * submitted while another runs replaces the one waiting (its caller gets a
 * `SupersededError`), so a burst of previews costs the newest one and not each in
 * turn. The worker is started on first use and again after a failure.
 */
export class MeshWorkerClient {
  private worker: Worker | null = null;
  private running: (Job & { id: number }) | null = null;
  private queued: Job | null = null;
  private seq = 1;
  private disposed = false;

  constructor(private readonly createWorker: () => Worker) {}

  /** Smooth-by-angle normals for `mesh`, computed off the main thread. */
  shade(mesh: MeshData, crease: number): Promise<CreasedShading> {
    return this.submit(
      (id) => ({ id, type: 'shade', positions: mesh.positions, indices: mesh.indices, crease }),
      (response) => (response.type === 'shaded' ? { positions: response.positions, normals: response.normals } : null),
    );
  }

  /** The triangle BVH of `mesh`, built off the main thread. */
  bvh(mesh: MeshData): Promise<TriangleBvh> {
    return this.submit(
      (id) => ({ id, type: 'bvh', positions: mesh.positions, indices: mesh.indices }),
      (response) =>
        response.type === 'bvh' ? { ...response.arrays, positions: mesh.positions, indices: mesh.indices } : null,
    );
  }

  dispose(): void {
    this.disposed = true;
    const error = new SupersededError();
    this.queued?.reject(error);
    this.queued = null;
    this.running?.reject(error);
    this.running = null;
    this.worker?.terminate();
    this.worker = null;
  }

  private submit<T>(make: Job['make'], accept: (response: MeshResponse) => T | null): Promise<T> {
    if (this.disposed) return Promise.reject(new SupersededError());
    return new Promise<T>((resolve, reject) => {
      this.queued?.reject(new SupersededError());
      this.queued = { make, accept, resolve: resolve as Job['resolve'], reject };
      this.pump();
    });
  }

  private pump(): void {
    if (this.running || !this.queued) return;
    const job = this.queued;
    this.queued = null;
    const id = this.seq++;
    this.running = { ...job, id };
    try {
      // the request is copied, not transferred: the arrays are the store's, still on screen
      this.ensureWorker().postMessage(job.make(id));
    } catch (error) {
      this.running = null;
      job.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = this.createWorker();
    worker.onmessage = (event: MessageEvent<MeshResponse>) => this.settle(event.data);
    worker.onerror = (event) => {
      const running = this.running;
      this.running = null;
      worker.terminate();
      if (this.worker === worker) this.worker = null;
      running?.reject(new Error(event.message || 'The mesh worker stopped unexpectedly.'));
      this.pump();
    };
    this.worker = worker;
    return worker;
  }

  private settle(response: MeshResponse): void {
    const running = this.running;
    if (!running || running.id !== response.id) return;
    this.running = null;
    if (response.type === 'error') running.reject(new Error(response.message));
    else {
      const value = running.accept(response);
      if (value === null) running.reject(new Error('The mesh worker answered with the wrong kind of result.'));
      else running.resolve(value as never);
    }
    this.pump();
  }
}
