import type { AnalysisResult, BevelParams, MeshData } from './types';
import {
  edgeTableFromBuffers,
  type EdgeBuffers,
  type ImportPayload,
  type PreviewPayload,
  type WorkerRequest,
  type WorkerResponse,
} from './protocol';

export class SupersededError extends Error {
  constructor() {
    super('Superseded by a newer request');
    this.name = 'SupersededError';
  }
}

export interface ImportedMesh {
  result: AnalysisResult;
  mesh: MeshData;
}

export interface PreviewMesh {
  result: PreviewPayload;
  mesh: MeshData;
  /** 0/1 per triangle of `mesh`; empty when the kernel could not attribute. */
  bevelFaces: Uint8Array;
}

/** Which job a progress stage belongs to; progress messages carry only the request id. */
export type ProgressKind = 'import' | 'preview' | 'export';

interface Pending {
  kind: ProgressKind;
  resolve: (value: WorkerResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PreviewJob {
  edges: Uint32Array;
  params: BevelParams;
  resolve: (value: PreviewMesh) => void;
  reject: (error: Error) => void;
}

/** How a restart of the worker ended: the open document is back in it, or could not be restored. */
export type RestartOutcome = 'recovered' | 'lost';

export interface EngineClientOptions {
  /**
   * Injected by the app so this module never statically references the worker
   * entry point (keeps typecheck/build independent of the engine workstreams).
   */
  createWorker: () => Worker;
  onProgress?: (stage: string, value: number, kind: ProgressKind) => void;
  /**
   * Called once a worker that hung or crashed has been replaced and the open file
   * loaded into the new one (`recovered`), or when that did not work (`lost`: the
   * file has to be opened again). After `recovered` the caller should ask for its
   * preview again: whatever was running was lost with the old worker.
   */
  onRestart?: (outcome: RestartOutcome) => void;
  /**
   * Milliseconds before a request is considered dead and its worker is replaced. A
   * 1 M-triangle bevel takes tens of seconds, so this leaves room for a slow machine.
   */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * Main-thread façade over the geometry worker.
 *
 * Only one geometry job runs at a time. A burst of previews collapses to the
 * newest one (`queued`), because `bevelMesh` is synchronous inside the worker
 * and cannot be preempted; this is what keeps a slider drag from queuing
 * several multi-second jobs behind a stale one.
 *
 * A worker that crashes, or does not answer within `timeoutMs` (it is running
 * synchronous geometry that cannot be interrupted, so the only cure is to end it),
 * is replaced. The new one is given the open file again, from a copy of its bytes
 * kept for that purpose (the worker takes the original), so the document survives
 * and the app only has to ask for its preview once more (`onRestart`). If the new
 * worker fails in turn the file is given up rather than tried in a loop.
 */
export class EngineClient {
  private worker: Worker | null = null;
  private readonly pending = new Map<number, Pending>();
  private readonly createWorker: () => Worker;
  private readonly onProgress?: (stage: string, value: number, kind: ProgressKind) => void;
  private readonly onRestart?: (outcome: RestartOutcome) => void;
  private readonly timeoutMs: number;
  private seq = 1;
  private epoch = 0;
  private busy = false;
  private queued: PreviewJob | null = null;
  private disposed = false;
  /** The bytes of the file the worker has open, so a replacement worker can be given it again. */
  private source: { buffer: ArrayBuffer; name: string } | null = null;
  /** Set while the open file is being put into a replacement worker. */
  private recovering: Promise<void> | null = null;
  private recoveryActive = false;

  constructor(options: EngineClientOptions) {
    this.createWorker = options.createWorker;
    this.onProgress = options.onProgress;
    this.onRestart = options.onRestart;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.worker = this.spawn();
  }

  async importStl(buffer: ArrayBuffer, name: string): Promise<ImportedMesh> {
    this.dropQueued(new SupersededError());

    // The worker is given the original; this copy is what a replacement would be given.
    const keep = buffer.slice(0);
    const id = this.seq++;
    this.post({ id, type: 'import', buffer, name }, [buffer]);
    const message = (await this.wait(id, 'import')) as Extract<WorkerResponse, { type: 'imported' }>;

    this.epoch = message.epoch;
    this.source = { buffer: keep, name };
    const edges = edgeTableFromBuffers(message.edges as EdgeBuffers);
    return {
      result: { ...(message.result as ImportPayload), edges },
      mesh: meshFromBuffers(message.positions, message.indices),
    };
  }

  /**
   * Request a bevel preview. Resolves with the newest result; a request made
   * while another is running replaces the queued one instead of stacking.
   */
  preview(edges: Uint32Array, params: BevelParams): Promise<PreviewMesh> {
    // `pump` does nothing once disposed, which would leave this promise pending for good.
    if (this.disposed) return Promise.reject(new SupersededError());
    return new Promise<PreviewMesh>((resolve, reject) => {
      this.queued?.reject(new SupersededError());
      this.queued = { edges: edges.slice(), params, resolve, reject };
      void this.pump();
    });
  }

  async exportStl(
    edges: Uint32Array,
    params: BevelParams,
  ): Promise<{ bytes: ArrayBuffer; name: string; inheritedCrossings: number }> {
    if (this.recovering) await this.recovering;
    const copy = edges.slice();
    const id = this.seq++;
    this.post(
      { id, type: 'export', edges: copy, params, format: 'stl', epoch: this.epoch },
      [copy.buffer],
    );
    const message = (await this.wait(id, 'export')) as Extract<WorkerResponse, { type: 'exported' }>;
    return {
      bytes: message.bytes,
      name: message.name,
      inheritedCrossings: message.inheritedCrossings ?? 0,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropQueued(new SupersededError());
    this.failAll(new SupersededError());
    this.source = null;
    this.worker?.terminate();
    this.worker = null;
  }

  // ---------------------------------------------------------------- internals

  private spawn(): Worker {
    const worker = this.createWorker();
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => this.handle(event.data);
    worker.onerror = (event) => {
      // (a worker that has already been replaced says nothing more)
      if (this.worker === worker) {
        this.restart(new Error(event.message || 'The geometry worker stopped unexpectedly.'));
      }
    };
    return worker;
  }

  /**
   * End the worker (it is hung, or already gone), fail what was waiting on it, and
   * start loading the open file into a new one. A restart that happens while that
   * is already under way means the file itself is what the worker cannot take: it is
   * given up, not tried again.
   */
  private restart(reason: Error): void {
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
    this.epoch = 0;
    this.failAll(reason);
    if (this.disposed) return;
    if (this.recoveryActive) {
      this.source = null;
      return;
    }
    if (this.source) {
      const done = this.recover();
      // (a recovery that failed at once is over already, and nothing waits for it)
      if (this.recoveryActive) this.recovering = done;
    }
  }

  private async recover(): Promise<void> {
    const source = this.source;
    if (!source) return;
    this.recoveryActive = true;
    try {
      const id = this.seq++;
      const copy = source.buffer.slice(0);
      this.post({ id, type: 'import', buffer: copy, name: source.name }, [copy]);
      const message = (await this.wait(id, 'import')) as Extract<WorkerResponse, { type: 'imported' }>;
      this.epoch = message.epoch;
      this.recoveryActive = false;
      this.recovering = null;
      this.onRestart?.('recovered');
    } catch {
      this.recoveryActive = false;
      this.recovering = null;
      if (this.disposed) return;
      this.source = null;
      this.onRestart?.('lost');
    }
  }

  private ensureWorker(): Worker {
    // A disposed client must stay down: respawning here would leave a worker
    // running (and holding a model) that nothing owns or will ever terminate.
    if (this.disposed) throw new SupersededError();
    if (!this.worker) this.worker = this.spawn();
    return this.worker;
  }

  private post(message: WorkerRequest, transfer: Transferable[] = []): void {
    this.ensureWorker().postMessage(message, transfer);
  }

  private async pump(): Promise<void> {
    if (this.busy || this.disposed || !this.queued) return;

    const job = this.queued;
    this.queued = null;
    this.busy = true;
    const id = this.seq++;

    try {
      // a preview waits for the open file to be back in a replacement worker
      if (this.recovering) await this.recovering;
      if (this.disposed) throw new SupersededError();
      const epoch = this.epoch;
      this.post({ id, type: 'preview', edges: job.edges, params: job.params, epoch }, [job.edges.buffer]);
      const message = (await this.wait(id, 'preview')) as Extract<WorkerResponse, { type: 'previewed' }>;
      if (epoch !== this.epoch) throw new SupersededError();
      job.resolve({
        result: message.result,
        mesh: meshFromBuffers(message.positions, message.indices),
        bevelFaces: new Uint8Array(message.bevelFaces),
      });
    } catch (error) {
      job.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.busy = false;
      void this.pump();
    }
  }

  private wait(id: number, kind: ProgressKind): Promise<WorkerResponse> {
    return new Promise((resolve, reject) => {
      // Geometry cannot be interrupted, so a worker that is silent past the limit is replaced.
      const timer = setTimeout(
        () => this.restart(new Error('The geometry worker did not answer in time and was restarted.')),
        this.timeoutMs,
      );
      this.pending.set(id, { kind, resolve, reject, timer });
    });
  }

  private handle(message: WorkerResponse): void {
    if (message.type === 'progress') {
      // Progress carries the request id, so a stage from an older job can be
      // labelled with the job that actually produced it (or dropped once it
      // is no longer pending).
      const entry = this.pending.get(message.id);
      if (entry) this.onProgress?.(message.stage, message.value, entry.kind);
      return;
    }

    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);

    if (message.type === 'error') {
      entry.reject(
        message.code === 'superseded'
          ? new SupersededError()
          : new Error(message.stage ? `${message.stage}: ${message.message}` : message.message),
      );
      return;
    }
    entry.resolve(message);
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private dropQueued(error: Error): void {
    this.queued?.reject(error);
    this.queued = null;
  }
}

function meshFromBuffers(positions: ArrayBuffer, indices: ArrayBuffer): MeshData {
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}
