import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineClient, SupersededError } from './client';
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

function setup(timeoutMs = 60_000) {
  FakeWorker.all = [];
  const client = new EngineClient({
    createWorker: () => new FakeWorker() as unknown as Worker,
    timeoutMs,
  });
  return { client, worker: () => FakeWorker.all[FakeWorker.all.length - 1] };
}

async function open(client: EngineClient, worker: FakeWorker, epoch = 1): Promise<void> {
  const pending = client.importStl(new ArrayBuffer(8), 'part.stl');
  worker.reply(imported(worker.last('import').id, epoch));
  await pending;
}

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

  it('reports a worker failure to every waiting request, then starts a fresh worker', async () => {
    const { client, worker } = setup();
    await open(client, worker());

    const waiting = client.preview(Uint32Array.of(1), DEFAULT_BEVEL).catch((error: unknown) => error);
    worker().error('out of memory');
    expect(await waiting).toMatchObject({ message: 'out of memory' });
    expect(FakeWorker.all[0].terminated).toBe(true);

    void client.preview(Uint32Array.of(1), DEFAULT_BEVEL);
    expect(FakeWorker.all).toHaveLength(2);
    // a new worker holds no document: the epoch starts over
    expect((worker().last('preview') as { epoch: number }).epoch).toBe(0);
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
