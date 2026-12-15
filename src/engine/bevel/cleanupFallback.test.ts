import { beforeAll, describe, expect, it, vi } from 'vitest';
import { makeCube } from '../repair/testMeshes';
import { analyzeMesh } from '../analyze';

const levels = vi.hoisted(() => [] as number[]);
vi.mock('./slivers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./slivers')>();
  return {
    ...actual,
    cleanSlivers: vi.fn((...args: Parameters<typeof actual.cleanSlivers>) => {
      const level = args[5] ?? 2;
      levels.push(level);
      // Force the first, most aggressive pass to fail: the kernel must still try
      // the lower levels instead of stopping at the first null.
      return level === 2 ? null : actual.cleanSlivers(...args);
    }),
  };
});

import { initKernel, bevelMesh } from './kernel';
import { DEFAULT_BEVEL, EDGE_CONVEX } from '../types';

describe('cleanup level fallback', () => {
  beforeAll(async () => {
    await initKernel();
  }, 30_000);

  it('tries level 1 and 0 after level 2 returns null', () => {
    const analyzed = analyzeMesh(makeCube(10), 'cube');
    const ids: number[] = [];
    for (let i = 0; i < analyzed.edges.count; i++) {
      if (analyzed.edges.flags[i] & EDGE_CONVEX) ids.push(i);
    }
    const result = bevelMesh(
      analyzed.mesh,
      Uint32Array.from(ids),
      { ...DEFAULT_BEVEL, width: 0.5 },
      analyzed.edges.maxWidth,
    );
    expect(result.manifold).toBe(true);
    expect(levels).toContain(1);
    expect(levels).toContain(2);
  });
});
