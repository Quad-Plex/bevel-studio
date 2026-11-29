import { describe, expect, it } from 'vitest';
import { MeshWorkerClient, SupersededError } from './meshClient';
import type { MeshRequest, MeshResponse } from './meshWorkerCore';

class FakeWorker {
  static all: FakeWorker[] = [];
  sent: MeshRequest[] = [];
  onmessage: ((event: { data: MeshResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  terminated = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(message: MeshRequest): void {
    this.sent.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(message: MeshResponse): void {
    this.onmessage?.({ data: message });
  }
}

const mesh = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) };

function setup() {
  FakeWorker.all = [];
  const client = new MeshWorkerClient(() => new FakeWorker() as unknown as Worker);
  return { client, worker: () => FakeWorker.all[FakeWorker.all.length - 1] };
}

const shaded = (id: number): MeshResponse => ({ id, type: 'shaded', positions: new Float32Array(9), normals: new Float32Array(9) });

describe('mesh worker client', () => {
  it('starts its worker on first use, and sends the mesh without detaching it', async () => {
    const { client, worker } = setup();
    expect(FakeWorker.all).toHaveLength(0);
    const pending = client.shade(mesh, 0.5);
    expect(FakeWorker.all).toHaveLength(1);
    const sent = worker().sent[0];
    expect(sent).toMatchObject({ type: 'shade', crease: 0.5 });
    expect(sent.positions).toBe(mesh.positions); // cloned by postMessage, not transferred
    worker().reply(shaded(sent.id));
    await expect(pending).resolves.toMatchObject({ normals: expect.any(Float32Array) });
  });

  it('runs one job at a time and keeps only the newest of those waiting', async () => {
    const { client, worker } = setup();
    const first = client.shade(mesh, 0.1);
    const second = client.shade(mesh, 0.2).catch((error: unknown) => error);
    const third = client.shade(mesh, 0.3);
    expect(worker().sent).toHaveLength(1);
    expect(await second).toBeInstanceOf(SupersededError);

    worker().reply(shaded(worker().sent[0].id));
    await first;
    expect(worker().sent).toHaveLength(2);
    expect(worker().sent[1]).toMatchObject({ crease: 0.3 });
    worker().reply(shaded(worker().sent[1].id));
    await third;
  });

  it('builds a BVH answer on the arrays it was asked about', async () => {
    const { client, worker } = setup();
    const pending = client.bvh(mesh);
    worker().reply({
      id: worker().sent[0].id,
      type: 'bvh',
      arrays: { bounds: new Float64Array(6), first: new Int32Array(1), count: new Int32Array([1]), order: new Uint32Array([0]) },
    });
    const bvh = await pending;
    expect(bvh.positions).toBe(mesh.positions);
    expect(bvh.indices).toBe(mesh.indices);
    expect(bvh.count[0]).toBe(1);
  });

  it('rejects with the worker\'s own message, and ignores an answer to a job that is gone', async () => {
    const { client, worker } = setup();
    const failing = client.shade(mesh, 0.1).catch((error: unknown) => error);
    worker().reply({ id: 999, type: 'error', message: 'not ours' }); // nobody is waiting for it
    worker().reply({ id: worker().sent[0].id, type: 'error', message: 'out of memory' });
    expect(await failing).toMatchObject({ message: 'out of memory' });
  });

  it('rejects an answer of the wrong kind', async () => {
    const { client, worker } = setup();
    const pending = client.shade(mesh, 0.1).catch((error: unknown) => error);
    worker().reply({
      id: worker().sent[0].id,
      type: 'bvh',
      arrays: { bounds: new Float64Array(6), first: new Int32Array(1), count: new Int32Array(1), order: new Uint32Array(1) },
    });
    expect(await pending).toMatchObject({ message: expect.stringMatching(/wrong kind/) });
  });

  it('replaces a worker that crashed, and goes on with the next job', async () => {
    const { client, worker } = setup();
    const crashed = client.shade(mesh, 0.1).catch((error: unknown) => error);
    const next = client.shade(mesh, 0.2);
    worker().onerror?.({ message: 'boom' });
    expect(await crashed).toMatchObject({ message: 'boom' });
    expect(FakeWorker.all[0].terminated).toBe(true);
    expect(FakeWorker.all).toHaveLength(2); // the waiting job started a new one
    worker().reply(shaded(worker().sent[0].id));
    await expect(next).resolves.toBeDefined();
  });

  it('stays down once disposed', async () => {
    const { client, worker } = setup();
    const pending = client.shade(mesh, 0.1).catch((error: unknown) => error);
    client.dispose();
    expect(await pending).toBeInstanceOf(SupersededError);
    expect(worker().terminated).toBe(true);
    await expect(client.shade(mesh, 0.1)).rejects.toBeInstanceOf(SupersededError);
    expect(FakeWorker.all).toHaveLength(1);
  });
});
