/// <reference lib="webworker" />
import { parseStl } from './io/stl';
import { analyzeMesh, analyzeParsedStl } from './analyze';
import { bevelMesh, initKernel, meshToStl, mergeShells, releaseMesh, type BevelKernelResult } from './bevel/kernel';
import { countSelfIntersections } from './bevel/selfIntersection';
import { exportBlocker } from './exportGate';
import { edgeTableToBuffers, type WorkerRequest, type WorkerResponse } from './protocol';
import { LastResult } from './resultCache';
import type { MeshData } from './types';

/**
 * Geometry worker. Owns the only copy of the repaired source mesh for the
 * session (the edge table is built once on import and handed to the main thread);
 * the main thread only holds render copies. Every response copies buffers before
 * transferring them so the worker never detaches its own data.
 *
 * Messages are serialized through `chain`: `bevelMesh` is synchronous, so two
 * handlers must never interleave at an `await` (an import would otherwise
 * replace `source` in the middle of a preview).
 */

let source: MeshData | null = null;
let sourceName = 'model';
let kernelReady: Promise<void> | null = null;
let docEpoch = 0;
let chain: Promise<void> = Promise.resolve();
/** The newest bevel, so an export of what the preview showed does not recompute it. */
const lastBevel = new LastResult<BevelKernelResult>();

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  chain = chain.then(() => handle(request));
};

async function handle(request: WorkerRequest): Promise<void> {
  try {
    switch (request.type) {
      case 'import':
        await importMesh(request);
        return;
      case 'preview':
        await preview(request);
        return;
      case 'export':
        await exportStl(request);
        return;
      case 'cancel':
        // Synchronous geometry cannot be preempted; the client coalesces jobs
        // so at most one preview is in flight. A cancel only affects jobs that
        // have not started yet, which the client drops before posting.
        return;
    }
  } catch (reason) {
    post({
      id: request.id,
      type: 'error',
      message: reason instanceof Error ? reason.message : String(reason),
      stage: request.type,
    });
  }
}

async function importMesh(request: Extract<WorkerRequest, { type: 'import' }>): Promise<void> {
  progress('Reading triangles', 0.05);
  const parsed = parseStl(request.buffer);
  progress('Repairing mesh and building edges', 0.3);

  let analyzed = analyzeParsedStl(parsed, request.name);
  // Several shells may share space (an assembly exported without a union): that is one
  // solid, and a bevel of its outline needs it as one. Shells that are apart stay as they are.
  if (analyzed.meta.watertight && analyzed.meta.shells > 1) {
    // best effort: a kernel that cannot start leaves the shells as they are (the preview will say so)
    const merged = await ensureKernel().then(
      () => mergeShells(analyzed.mesh),
      () => null,
    );
    if (merged) {
      const again = analyzeMesh(merged.mesh, request.name);
      analyzed = {
        ...again,
        repairs: [...analyzed.repairs, ...again.repairs],
        warnings: [
          {
            code: 'shellsMerged',
            severity: 'info',
            message: `${merged.merged + 1} overlapping or touching shells were merged into one solid.`,
          },
          ...again.warnings,
        ],
      };
    }
  }
  // The open document is only replaced once the new one is ready, and its WASM
  // solids are released now: the garbage collector cannot see that heap fill up.
  releaseMesh(source);
  lastBevel.clear();
  source = analyzed.mesh;
  sourceName = request.name.replace(/\.stl$/i, '');
  docEpoch += 1;

  const { mesh, edges, ...result } = analyzed;
  const edgeBuffers = edgeTableToBuffers(edges);
  const positions = mesh.positions.slice();
  const indices = mesh.indices.slice();

  progress('Ready', 1);
  post(
    {
      id: request.id,
      type: 'imported',
      result,
      edges: edgeBuffers.buffers,
      positions: positions.buffer,
      indices: indices.buffer,
      epoch: docEpoch,
    },
    [positions.buffer, indices.buffer, ...edgeBuffers.transfer],
  );
}

async function preview(request: Extract<WorkerRequest, { type: 'preview' }>): Promise<void> {
  if (!source) throw new Error('No model loaded');
  if (request.epoch !== docEpoch) {
    post({ id: request.id, type: 'error', code: 'superseded', message: 'Document changed' });
    return;
  }

  await ensureKernel();
  if (request.epoch !== docEpoch) {
    post({ id: request.id, type: 'error', code: 'superseded', message: 'Document changed' });
    return;
  }

  progress('Building bevel', 0.4);
  const result = bevel(source, request);

  const { mesh, bevelFaces, ...payload } = result;
  const positions = mesh.positions.slice();
  const indices = mesh.indices.slice();
  const faces = bevelFaces ? bevelFaces.slice() : new Uint8Array(0);

  progress('Ready', 1);
  post(
    {
      id: request.id,
      type: 'previewed',
      result: payload,
      positions: positions.buffer,
      indices: indices.buffer,
      bevelFaces: faces.buffer,
    },
    [positions.buffer, indices.buffer, faces.buffer],
  );
}

async function exportStl(request: Extract<WorkerRequest, { type: 'export' }>): Promise<void> {
  if (!source) throw new Error('No model loaded');
  if (request.epoch !== docEpoch) {
    post({ id: request.id, type: 'error', code: 'superseded', message: 'Document changed' });
    return;
  }

  await ensureKernel();
  if (request.epoch !== docEpoch) {
    post({ id: request.id, type: 'error', code: 'superseded', message: 'Document changed' });
    return;
  }

  progress('Applying bevel', 0.3);
  const result = bevel(source, request);
  // A result too large to be checked for crossing triangles while it was edited
  // is checked now, before anything is written (the answer is kept with it).
  if (result.manifold && result.meta.watertight && !result.crossingsChecked) {
    progress('Checking for crossing triangles', 0.6);
    result.selfIntersections = countSelfIntersections(result.mesh);
    result.crossingsChecked = true;
  }
  // The last word on the export gate: the main thread checks the preview it has,
  // which may be a step behind the parameters this job carries.
  const blocked = exportBlocker(result.manifold && result.meta.watertight, result.selfIntersections ?? 0);
  if (blocked) {
    post({ id: request.id, type: 'error', message: blocked });
    return;
  }
  progress('Writing STL', 0.85);

  const bytes = meshToStl(result.mesh);
  post({ id: request.id, type: 'exported', bytes, name: `${sourceName}-beveled.stl` }, [bytes]);
}

/** Bevel the open document for a preview or export job, or hand back the last result when it is the same job. */
function bevel(
  mesh: MeshData,
  request: Extract<WorkerRequest, { type: 'preview' | 'export' }>,
): BevelKernelResult {
  const cached = lastBevel.get(request.epoch, request.edges, request.params);
  if (cached) return cached;
  const result = bevelMesh(mesh, request.edges, request.params);
  lastBevel.set(request.epoch, request.edges, request.params, result);
  return result;
}

function ensureKernel(): Promise<void> {
  if (!kernelReady) {
    progress('Loading geometry kernel', 0.15);
    // A failed init must not poison the session: clear the cache so the next
    // request retries instead of returning the same rejected promise.
    kernelReady = initKernel().catch((reason: unknown) => {
      kernelReady = null;
      throw reason;
    });
  }
  return kernelReady;
}

function progress(stage: string, value: number): void {
  post({ type: 'progress', stage, value, epoch: docEpoch, id: 0 });
}

function post(message: WorkerResponse, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}
