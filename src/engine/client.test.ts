import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineClient, SupersededError, type ProgressKind } from './client';
import { edgeTableToBuffers, type WorkerRequest, type WorkerResponse } from './protocol';
import { DEFAULT_BEVEL, type EdgeTable } from './types';

/** A worker that only records what it is sent; the test plays its replies. */
class FakeWorker {
  static all: FakeWorker[] = [];
  sent: WorkerRequest[] = [];
  onmessage: ((event: { data: WorkerResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  terminated = false;

  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(message: WorkerRequest): void {
    this.sent.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(message: WorkerResponse): void {
    this.onmessage?.({ data: message });
  }
  error(message: string): void {
    this.onerror?.({ message });
  }
  /** The last request of a type, which the client has just posted. */
  last(type: WorkerRequest['type']): WorkerRequest {
    const found = [...this.sent].reverse().find((request) => request.type === type);
    if (!found) throw new Error(`no ${type} request was sent`);
    return found;
  }
}

const emptyTable: EdgeTable = {
  count: 0,
  v: new Uint32Array(0),
  position: new Float32Array(0),
  dihedral: new Float32Array(0),
  flags: new Uint8Array(0),
  maxWidth: new Float32Array(0),
  tris: new Uint32Array(0),
};

function imported(id: number, epoch: number): WorkerResponse {
  return {
    id,
    type: 'imported',
    result: { meta: {} as never, repairs: [], warnings: [] },
    edges: edgeTableToBuffers(emptyTable).buffers,
    positions: new Float32Array(9).buffer,
    indices: new Uint32Array(3).buffer,
    epoch,
  };
}

function previewed(id: number): WorkerResponse {
  return {
    id,
    type: 'previewed',
    result: {} as never,
    positions: new Float32Array(9).buffer,
    indices: new Uint32Array(3).buffer,
    bevelFaces: new Uint8Array(1).buffer,
  };
}

function setup(
  timeoutMs = 60_000,
  onProgress?: (stage: string, value: number, kind: ProgressKind) => void,
) {
  FakeWorker.all = [];
  const restarts: string[] = [];
  const client = new EngineClient({
    createWorker: () => new FakeWorker() as unknown as Worker,
    timeoutMs,
    onProgress,
    onRestart: (outcome) => restarts.push(outcome),
  });
  return { client, restarts, worker: () => FakeWorker.all[FakeWorker.all.length - 1] };
}

/** An STL stand-in whose bytes say which file it is. */
function file(...bytes: number[]): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

async function open(client: EngineClient, worker: FakeWorker, epoch = 1, bytes = file(1, 2, 3, 4, 5, 6, 7, 8), name = 'part.stl'): Promise<void> {
  const pending = client.importStl(bytes, name);
  worker.reply(imported(worker.last('import').id, epoch));
  await pending;
}

const bytesOf = (request: WorkerRequest): number[] => Array.from(new Uint8Array((request as { buffer: ArrayBuffer }).buffer));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('engine client', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs one preview at a time and keeps only the newest of a burst', async () => {
    const { client, worker } = setup();
    await open(client, worker());

    const first = client.preview(Uint32Array.of(1), DEFAULT_BEVEL);
    const second = client.preview(Uint32Array.of(2), DEFAULT_BEVEL).catch((error: unknown) => error);
    const third = client.preview(Uint32Array.of(3), DEFAULT_BEVEL);

    // only the first is with the worker; the second was replaced by the third
    const previews = () => worker().sent.filter((request) => request.type === 'preview');
    expect(previews()).toHaveLength(1);
    expect(await second).toBeInstanceOf(SupersededError);

    worker().reply(previewed(previews()[0].id));
    await first;
    expect(previews()).toHaveLength(2);
    expect((previews()[1] as { edges: Uint32Array }).edges[0]).toBe(3);

    worker().reply(previewed(previews()[1].id));
    await expect(third).resolves.toMatchObject({ bevelFaces: expect.any(Uint8Array) });
  });

  it('labels progress with the job that produced it and drops unknown requests', async () => {
    const seen: ProgressKind[] = [];
    const { client, worker } = setup(60_000, (_stage, _value, kind) => seen.push(kind));

    const opening = client.importStl(file(1), 'part.stl');
    const importId = worker().last('import').id;
    worker().reply({ id: importId, type: 'progress', stage: 'Reading triangles', value: 0.1, epoch: 0 });
    worker().reply({ id: 9999, type: 'progress', stage: 'Stale', value: 0.9, epoch: 0 });
    expect(seen).toEqual(['import']);
    worker().reply(imported(importId, 1));
    await opening;

    const running = client.preview(Uint32Array.of(1), DEFAULT_BEVEL);
    const previewId = worker().last('preview').id;
    worker().reply({ id: previewId, type: 'progress', stage: 'Building bevel', value: 0.4, epoch: 1 });
    expect(seen).toEqual(['import', 'preview']);
    worker().reply(previewed(previewId));
    await running;
  });

  it('hands the worker its own copy of the selection', async () => {
    const { client, worker } = setup();
    await open(client, worker());
    const selection = Uint32Array.of(4, 5, 6);
    void client.preview(selection, DEFAULT_BEVEL);
    const sent = worker().last('preview') as { edges: Uint32Array; epoch: number };
    expect(Array.from(sent.edges)).toEqual([4, 5, 6]);
    expect(sent.epoch).toBe(1);
    expect(selection.byteLength).toBe(12); // the caller's array was not detached
  });

  it('answers a preview that outlived its document with a superseded error', async () => {
    const { client, worker } = setup();
    await open(client, worker());

    const stale = client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch((error: unknown) => error);
    const next = client.importStl(new ArrayBuffer(8), 'other.stl');
    const staleId = worker().last('preview').id;
    // the worker saw the import first and refuses the old document's job
    worker().reply(imported(worker().last('import').id, 2));
    await next;
    worker().reply({ id: staleId, type: 'error', code: 'superseded', message: 'Document changed' });
    expect(await stale).toBeInstanceOf(SupersededError);

    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL);
    expect((worker().last('preview') as { epoch: number }).epoch).toBe(2);
  });

  it('replaces a worker that crashed and puts the open file into the new one', async () => {
    const { client, restarts, worker } = setup();
    await open(client, worker(), 1, file(9, 8, 7, 6), 'hook.stl');

    const waiting = client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch((error: unknown) => error);
    worker().error('out of memory');
    expect(await waiting).toMatchObject({ message: 'out of memory' });
    expect(FakeWorker.all[0].terminated).toBe(true);

    // the new worker is sent the file again, from the copy the client kept
    expect(FakeWorker.all).toHaveLength(2);
    const reimport = worker().last('import') as { name: string; id: number };
    expect(reimport.name).toBe('hook.stl');
    expect(bytesOf(reimport as WorkerRequest)).toEqual([9, 8, 7, 6]);
    expect(restarts).toEqual([]);

    // a preview asked for meanwhile waits for it, and then carries the new document's epoch
    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL);
    expect(worker().sent.filter((request) => request.type === 'preview')).toHaveLength(0);
    worker().reply(imported(reimport.id, 1));
    await settle();
    expect(restarts).toEqual(['recovered']);
    expect((worker().last('preview') as { epoch: number }).epoch).toBe(1);
  });

  it('replaces a worker that never answers, and an export waits for the restored file', async () => {
    vi.useFakeTimers();
    const { client, restarts, worker } = setup(5_000);
    const opening = client.importStl(file(4, 4), 'part.stl');
    worker().reply(imported(worker().last('import').id, 1));
    await opening;

    const hung = client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await hung).toMatchObject({ message: expect.stringMatching(/did not answer in time and was restarted/) });
    expect(FakeWorker.all).toHaveLength(2);
    expect(FakeWorker.all[0].terminated).toBe(true);

    const exporting = client.exportStl(Uint32Array.of(1), DEFAULT_BEVEL);
    expect(worker().sent.filter((request) => request.type === 'export')).toHaveLength(0);
    worker().reply(imported(worker().last('import').id, 1));
    await vi.advanceTimersByTimeAsync(1);
    const sent = worker().last('export') as { id: number; epoch: number };
    expect(sent.epoch).toBe(1);
    worker().reply({ id: sent.id, type: 'exported', bytes: new ArrayBuffer(4), name: 'part-beveled.stl' });
    await expect(exporting).resolves.toMatchObject({ name: 'part-beveled.stl' });
    expect(restarts).toEqual(['recovered']);
  });

  it('restores the file that was open when a new one is what hung the worker', async () => {
    const { client, restarts, worker } = setup();
    await open(client, worker(), 1, file(1, 1, 1), 'first.stl');
    const second = client.importStl(file(2, 2, 2), 'second.stl').catch((error: unknown) => error);
    worker().error('stack overflow');
    expect(await second).toMatchObject({ message: 'stack overflow' });
    const reimport = worker().last('import') as { name: string; id: number };
    expect(reimport.name).toBe('first.stl');
    expect(bytesOf(reimport as WorkerRequest)).toEqual([1, 1, 1]);
    worker().reply(imported(reimport.id, 1));
    await settle();
    expect(restarts).toEqual(['recovered']);
  });

  it('gives the file up, rather than loop, when the replacement fails too', async () => {
    const { client, restarts, worker } = setup();
    await open(client, worker());
    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch(() => undefined);
    worker().error('first crash');
    expect(FakeWorker.all).toHaveLength(2);

    worker().error('second crash'); // while it was loading the file again
    await settle();
    expect(restarts).toEqual(['lost']);
    expect(FakeWorker.all).toHaveLength(2); // no third attempt

    // later calls start a worker with no document, which says so
    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch(() => undefined);
    await settle();
    expect(FakeWorker.all).toHaveLength(3);
    expect((FakeWorker.all[2].last('preview') as { epoch: number }).epoch).toBe(0);
  });

  it('gives the file up when the replacement never answers either', async () => {
    vi.useFakeTimers();
    const { client, restarts, worker } = setup(5_000);
    const opening = client.importStl(file(5), 'part.stl');
    worker().reply(imported(worker().last('import').id, 1));
    await opening;

    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_001); // the first worker hangs
    expect(FakeWorker.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_001); // so does the one that was given the file again
    expect(restarts).toEqual(['lost']);
    expect(FakeWorker.all).toHaveLength(2);
  });

  it('has nothing to restore when no file was open', async () => {
    const { client, restarts, worker } = setup();
    const importing = client.importStl(file(1), 'part.stl').catch((error: unknown) => error);
    worker().error('boom');
    expect(await importing).toMatchObject({ message: 'boom' });
    expect(FakeWorker.all).toHaveLength(1); // nothing was started in its place
    expect(restarts).toEqual([]);
  });

  it('gives up on a worker that never answers', async () => {
    vi.useFakeTimers();
    const { client } = setup(5_000);
    const pending = client.importStl(new ArrayBuffer(8), 'part.stl').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await pending).toMatchObject({ message: expect.stringMatching(/did not answer in time/) });
  });

  it('stays down once disposed', async () => {
    const { client, worker } = setup();
    await open(client, worker());
    const waiting = client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch((error: unknown) => error);

    client.dispose();
    expect(await waiting).toBeInstanceOf(SupersededError);
    expect(FakeWorker.all[0].terminated).toBe(true);

    await expect(client.importStl(new ArrayBuffer(8), 'again.stl')).rejects.toBeInstanceOf(SupersededError);
    await expect(client.preview(Uint32Array.of(1), DEFAULT_BEVEL)).rejects.toBeInstanceOf(SupersededError);
    await expect(client.exportStl(Uint32Array.of(1), DEFAULT_BEVEL)).rejects.toBeInstanceOf(SupersededError);
    expect(FakeWorker.all).toHaveLength(1); // no worker was started behind its back
  });
});
