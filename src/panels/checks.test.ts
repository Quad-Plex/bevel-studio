import { describe, expect, it } from 'vitest';
import { checksStatus } from './checks';

const solid = { watertight: true, degenerateTriangles: 0 };

describe('the Checks line', () => {
  it('gives lost documents and a running computation their own state first', () => {
    expect(checksStatus(solid, 4, false, { documentLost: true, computing: true })).toEqual({
      tone: 'is-bad',
      text: 'Document lost, reopen the file',
    });
    expect(checksStatus(solid, 4, false, { documentLost: false, computing: true })).toEqual({
      tone: 'is-pending',
      text: 'Updating the result…',
    });
  });

  it('never says ready while the result crosses itself', () => {
    const status = checksStatus(solid, 2, false, { documentLost: false, computing: false });
    expect(status.tone).toBe('is-bad');
    expect(status.text).toBe('Not ready: the result crosses itself');
  });

  it('never says ready while the result has degenerate triangles', () => {
    const status = checksStatus(
      { watertight: true, degenerateTriangles: 3 },
      0,
      false,
      { documentLost: false, computing: false },
    );
    expect(status.tone).toBe('is-bad');
    expect(status.text).toBe('Not ready: degenerate triangles');
  });

  it('reports a non-watertight result as such', () => {
    const status = checksStatus(
      { watertight: false, degenerateTriangles: 0 },
      0,
      false,
      { documentLost: false, computing: false },
    );
    expect(status.tone).toBe('is-bad');
    expect(status.text).toBe('Not watertight');
  });

  it('stays green only for a result the export gate accepts', () => {
    expect(
      checksStatus(solid, 0, true, { documentLost: false, computing: false }).text,
    ).toBe('Watertight; crossings checked on export');
    expect(checksStatus(solid, 0, false, { documentLost: false, computing: false })).toEqual({
      tone: 'is-ok',
      text: 'Watertight, ready to print',
    });
  });
});
