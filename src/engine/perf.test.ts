import { describe, expect, it } from 'vitest';
import { analyzeMesh } from './analyze';
import { makeGrid } from './repair/testMeshes';

describe('performance', () => {
  // A loaded CI runner (and a desktop build job beside it) can be several times
  // slower than a developer machine; the guard still catches a real regression.
  const budget = Number(process.env.PERF_BUDGET_MS) || 8000;
  it(
    `analyzes a synthetic 100k-triangle grid in under ${budget} ms`,
    { timeout: 20000 },
    () => {
      // 224 × 224 quads = 100 352 triangles, 50 625 shared vertices.
      const mesh = makeGrid(224, 224);
      expect(mesh.indices.length / 3).toBe(100352);

      const started = performance.now();
      const result = analyzeMesh(mesh, 'grid-100k');
      const elapsed = performance.now() - started;

      if (process.env.VERBOSE) console.info(`[perf] 100k-triangle grid analyzeMesh: ${elapsed.toFixed(1)} ms`);

      expect(result.meta.triangles).toBe(100352);
      expect(result.edges.count).toBe(150976);
      expect(elapsed).toBeLessThan(budget);
    },
  );
});
