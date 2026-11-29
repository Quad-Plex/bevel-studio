import { describe, expect, it } from 'vitest';
import Module from 'manifold-3d';
import { stitchSteps } from './stitch';

type V3 = [number, number, number];

/**
 * A 10 × 10 slab whose top is at z = 1 for x < 0 and z = 1 + `step` for x > 0, the
 * wall between the two a ladder of thin triangles with a rung every half
 * millimetre. Returns the closed mesh and, per triangle, whether it is part of the
 * top (the step included) or the plain sides and bottom.
 */
function steppedSlab(step: number): { positions: number[]; indices: number[]; top: number[] } {
  const positions: number[] = [];
  const indices: number[] = [];
  const top: number[] = [];
  const index = new Map<string, number>();
  const vertex = ([x, y, z]: V3): number => {
    const key = `${x}_${y}_${z}`;
    let id = index.get(key);
    if (id === undefined) {
      id = positions.length / 3;
      positions.push(x, y, z);
      index.set(key, id);
    }
    return id;
  };
  const add = (a: V3, b: V3, c: V3, isTop: number) => {
    const [ia, ib, ic] = [vertex(a), vertex(b), vertex(c)];
    if (ia === ib || ib === ic || ia === ic) return;
    indices.push(ia, ib, ic);
    top.push(isTop);
  };
  const ys = Array.from({ length: 21 }, (_, j) => -5 + 0.5 * j);
  const left = [-5, -2.5, 0];
  const right = [0, 2.5, 5];
  // the two halves of the top, facing up
  for (const [xs, z] of [[left, 1], [right, 1 + step]] as const) {
    for (let i = 0; i + 1 < xs.length; i++) {
      for (let j = 0; j + 1 < ys.length; j++) {
        const p00: V3 = [xs[i], ys[j], z];
        const p10: V3 = [xs[i + 1], ys[j], z];
        const p11: V3 = [xs[i + 1], ys[j + 1], z];
        const p01: V3 = [xs[i], ys[j + 1], z];
        add(p00, p10, p11, 1);
        add(p00, p11, p01, 1);
      }
    }
  }
  // the wall, facing -x
  for (let j = 0; j + 1 < ys.length; j++) {
    const a: V3 = [0, ys[j], 1];
    const b: V3 = [0, ys[j], 1 + step];
    const c: V3 = [0, ys[j + 1], 1 + step];
    const d: V3 = [0, ys[j + 1], 1];
    add(a, b, c, 1);
    add(a, c, d, 1);
  }
  // the sides and the bottom: each boundary edge of the top goes straight down
  const loop: V3[] = [];
  for (const x of [-5, -2.5, 0]) loop.push([x, -5, 1]);
  loop.push([0, -5, 1 + step]);
  for (const x of [2.5, 5]) loop.push([x, -5, 1 + step]);
  for (let j = 1; j < ys.length; j++) loop.push([5, ys[j], 1 + step]);
  for (const x of [2.5, 0]) loop.push([x, 5, 1 + step]);
  loop.push([0, 5, 1]);
  for (const x of [-2.5, -5]) loop.push([x, 5, 1]);
  for (let j = ys.length - 2; j >= 1; j--) loop.push([-5, ys[j], 1]);
  const bottom = (p: V3): V3 => [p[0], p[1], 0];
  for (let k = 0; k < loop.length; k++) {
    const u = loop[k];
    const v = loop[(k + 1) % loop.length];
    add(u, bottom(u), bottom(v), 0);
    add(u, bottom(v), v, 0);
  }
  const centre: V3 = [0, 0, 0];
  for (let k = 0; k < loop.length; k++) {
    const u = bottom(loop[k]);
    const v = bottom(loop[(k + 1) % loop.length]);
    add(centre, v, u, 0);
  }
  return { positions, indices, top };
}

async function volumeOf(positions: ArrayLike<number>, indices: ArrayLike<number>): Promise<{ status: string; volume: number }> {
  const wasm = await Module();
  wasm.setup();
  const mesh = new wasm.Mesh({
    numProp: 3,
    vertProperties: Float32Array.from(positions as ArrayLike<number>),
    triVerts: Uint32Array.from(indices as ArrayLike<number>),
  });
  const m = new wasm.Manifold(mesh);
  return { status: m.status(), volume: m.volume() };
}

describe('stitchSteps', () => {
  it('builds a closed slab to test with', async () => {
    const slab = steppedSlab(0.04);
    const { status, volume } = await volumeOf(slab.positions, slab.indices);
    expect(status).toBe('NoError');
    expect(volume).toBeCloseTo(10 * 10 * 1 + 5 * 10 * 0.04, 3);
  });

  it('closes a hairline step between two bevel surfaces', async () => {
    const slab = steppedSlab(0.04);
    const result = stitchSteps(slab.positions, slab.indices, slab.top, 0.05);
    expect(result).not.toBeNull();
    expect(result!.collapsed).toBeGreaterThan(10);

    // still a closed solid, and no wall left
    const after = await volumeOf(result!.positions, result!.indices);
    expect(after.status).toBe('NoError');
    expect(Math.abs(after.volume - (100 + 5 * 10 * 0.04))).toBeLessThan(0.05 * 10 * 10 * 0.04 + 0.2);
    let walls = 0;
    const p = result!.positions;
    const idx = result!.indices;
    for (let t = 0; t < idx.length / 3; t++) {
      const v = [0, 1, 2].map((k) => [0, 1, 2].map((j) => p[idx[3 * t + k] * 3 + j]));
      const u = [0, 1, 2].map((j) => v[1][j] - v[0][j]);
      const w = [0, 1, 2].map((j) => v[2][j] - v[0][j]);
      const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
      const l = Math.hypot(n[0], n[1], n[2]);
      // a triangle on the top (all corners above z = 0.5) facing sideways is a wall
      if (l > 1e-9 && v.every((q) => q[2] > 0.5) && Math.abs(n[2]) / l < 0.5) walls++;
    }
    // (the two ends of the wall meet the slab's sides, which are the part's own and do not move)
    expect(walls).toBeLessThanOrEqual(2);
    // nothing moved further than the step is tall
    for (let i = 0; i < p.length; i += 3) {
      if (p[i + 2] > 0.5) {
        expect(p[i + 2]).toBeGreaterThanOrEqual(1 - 1e-6);
        expect(p[i + 2]).toBeLessThanOrEqual(1.04 + 1e-6);
      }
    }
  });

  it('leaves the original surface where it is and moves the bevel to it', async () => {
    const slab = steppedSlab(0.04);
    // the left half of the top is the part's own surface; the wall and the right half are the bevel
    const own = slab.top.map((flag, t) => {
      if (!flag) return 0;
      const centreX = [0, 1, 2].reduce((s, k) => s + slab.positions[slab.indices[3 * t + k] * 3], 0) / 3;
      return centreX > -1e-9 ? 1 : 0;
    });
    const result = stitchSteps(slab.positions, slab.indices, own, 0.05);
    expect(result).not.toBeNull();
    const p = result!.positions;
    for (let i = 0; i < p.length; i += 3) {
      // the vertices of the left half (x <= 0, z = 1) did not move
      if (p[i] <= -1e-9 && p[i + 2] > 0.5) expect(p[i + 2]).toBeCloseTo(1, 6);
    }
    const after = await volumeOf(result!.positions, result!.indices);
    expect(after.status).toBe('NoError');
  });

  it('leaves a step that is taller than the tolerance alone', () => {
    const slab = steppedSlab(0.4);
    expect(stitchSteps(slab.positions, slab.indices, slab.top, 0.05)).toBeNull();
  });

  it('leaves the part\'s own triangles and a bevel that has no thin triangles alone', () => {
    const slab = steppedSlab(0.04);
    expect(stitchSteps(slab.positions, slab.indices, slab.top.map(() => 0), 0.05)).toBeNull();
  });
});
