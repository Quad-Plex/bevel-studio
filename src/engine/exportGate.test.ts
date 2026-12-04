import { describe, expect, it } from 'vitest';
import { exportBlocker } from './exportGate';
import { LastResult } from './resultCache';
import { DEFAULT_BEVEL, type BevelParams } from './types';

describe('export gate', () => {
  it('lets a watertight result without crossings through', () => {
    expect(exportBlocker(true)).toBeNull();
    expect(exportBlocker(true, 0)).toBeNull();
  });

  it('refuses a result that is not watertight, whatever else is true of it', () => {
    expect(exportBlocker(false)).toMatch(/not watertight/);
    expect(exportBlocker(false, 3)).toMatch(/not watertight/);
  });

  it('refuses a result whose triangles cross, and says how many', () => {
    expect(exportBlocker(true, 1)).toMatch(/\(1 triangle pair\)/);
    expect(exportBlocker(true, 12)).toMatch(/\(12 triangle pairs\)/);
  });

  it('refuses a result with a zero-area triangle, and says how many', () => {
    expect(exportBlocker(true, 0, 1)).toMatch(/1 zero-area triangle,/);
    expect(exportBlocker(true, 0, 4)).toMatch(/4 zero-area triangles,/);
    expect(exportBlocker(true, 0, 0)).toBeNull();
    // watertightness still comes first: an open result is refused for that reason
    expect(exportBlocker(false, 0, 1)).toMatch(/not watertight/);
  });
});

describe('last result', () => {
  const params: BevelParams = { ...DEFAULT_BEVEL, width: 0.5, segments: 4, profile: 0.5 };
  const edges = Uint32Array.from([3, 9, 27]);

  it('hands back the result of the same job, and nothing else', () => {
    const cache = new LastResult<string>();
    expect(cache.get(1, edges, params)).toBeNull();

    cache.set(1, edges, params, 'bevel');
    expect(cache.get(1, Uint32Array.from([3, 9, 27]), { ...params })).toBe('bevel');

    expect(cache.get(2, edges, params)).toBeNull(); // another document
    expect(cache.get(1, Uint32Array.from([3, 9]), params)).toBeNull(); // other edges
    expect(cache.get(1, Uint32Array.from([3, 27, 9]), params)).toBeNull();
    expect(cache.get(1, edges, { ...params, width: 0.51 })).toBeNull();
    expect(cache.get(1, edges, { ...params, segments: 3 })).toBeNull();
    expect(cache.get(1, edges, { ...params, profile: 0.4 })).toBeNull();
    expect(cache.get(1, edges, { ...params, clampOverlap: !params.clampOverlap })).toBeNull();
  });

  it('is not tied to shading, which the kernel never reads', () => {
    const cache = new LastResult<string>();
    cache.set(1, edges, params, 'bevel');
    expect(cache.get(1, edges, { ...params, smoothing: 'flat' })).toBe('bevel');
  });

  it('is not changed by the caller editing the params it passed in', () => {
    const cache = new LastResult<string>();
    const mutable = { ...params };
    cache.set(1, edges, mutable, 'bevel');
    mutable.width = 9;
    expect(cache.get(1, edges, params)).toBe('bevel');
  });

  it('forgets on clear', () => {
    const cache = new LastResult<string>();
    cache.set(1, edges, params, 'bevel');
    cache.clear();
    expect(cache.get(1, edges, params)).toBeNull();
  });
});
