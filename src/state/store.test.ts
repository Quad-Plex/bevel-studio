import { beforeEach, describe, expect, it } from 'vitest';
import { EDGE_CANDIDATE, EDGE_CONVEX, type EdgeTable, type MeshMeta } from '../engine/types';
import { countCandidates, countSelected, useApp } from './store';

function table(flags: number[]): EdgeTable {
  const count = flags.length;
  return {
    count,
    v: new Uint32Array(count * 2),
    position: new Float32Array(count * 6),
    dihedral: new Float32Array(count).fill(90),
    flags: Uint8Array.from(flags),
    maxWidth: new Float32Array(count),
    tris: new Uint32Array(count * 2),
  };
}

const meta = { name: 'part', triangles: 12, watertight: true } as unknown as MeshMeta;
const mesh = { positions: new Float32Array(9), indices: new Uint32Array(3) };

function open(flags = [EDGE_CONVEX | EDGE_CANDIDATE, EDGE_CONVEX, EDGE_CONVEX | EDGE_CANDIDATE, 0]) {
  useApp.getState().setImported('part.stl', mesh, table(flags), meta, []);
}

describe('selection counts', () => {
  it('counts a mask, and does the same for the same mask again', () => {
    expect(countSelected(null)).toBe(0);
    const mask = Uint8Array.from([1, 0, 1, 1, 0]);
    expect(countSelected(mask)).toBe(3);
    expect(countSelected(mask)).toBe(3);
    expect(countSelected(new Uint8Array(0))).toBe(0);
  });

  it('follows the selection through every edit, since each one is a new mask', () => {
    useApp.getState().reset();
    open();
    const state = () => useApp.getState();
    expect(countSelected(state().selected)).toBe(2); // the detected candidates
    expect(countCandidates(state().edges)).toBe(2);

    state().rememberSelection();
    state().toggleEdges([1, 3], true);
    expect(countSelected(state().selected)).toBe(4);

    state().toggleEdge(0);
    expect(countSelected(state().selected)).toBe(3);

    state().clearSelection();
    expect(countSelected(state().selected)).toBe(0);
    state().undoSelection();
    expect(countSelected(state().selected)).toBe(3);
  });
});

describe('selection history', () => {
  beforeEach(() => {
    useApp.getState().reset();
    open();
  });

  it('undoes and redoes a stroke, and drops a stroke that changed nothing', () => {
    const state = () => useApp.getState();
    const before = Array.from(state().selected!);

    state().rememberSelection();
    state().toggleEdges([1], true);
    expect(state().history).toHaveLength(1);
    state().undoSelection();
    expect(Array.from(state().selected!)).toEqual(before);
    state().redoSelection();
    expect(state().selected![1]).toBe(1);

    state().rememberSelection();
    state().settleSelection(); // nothing was painted
    expect(state().history).toHaveLength(1);
  });

  it('keeps no history entry for a bulk request that changes nothing', () => {
    useApp.getState().selectCandidates(true); // they are selected already
    expect(useApp.getState().history).toHaveLength(0);
  });
});

describe('notices', () => {
  it('numbers each notice, so two in one instant both show', () => {
    const { setNotice } = useApp.getState();
    setNotice('Exported a.stl');
    const first = useApp.getState().notice!.id;
    setNotice('Exported a.stl');
    const second = useApp.getState().notice!.id;
    expect(second).toBeGreaterThan(first);
    setNotice(null);
    expect(useApp.getState().notice).toBeNull();
  });
});

describe('a failed import', () => {
  it('leaves the open document as it was', () => {
    useApp.getState().reset();
    open();
    useApp.getState().beginImport('broken.stl');
    expect(useApp.getState().phase).toBe('importing');
    useApp.getState().fail('Could not read broken.stl.');
    const state = useApp.getState();
    expect(state.phase).toBe('ready');
    expect(state.fileName).toBe('part.stl');
    expect(state.error).toMatch(/broken/);
    expect(countSelected(state.selected)).toBe(2);
  });

  it('is an error state when nothing was open', () => {
    useApp.getState().reset();
    useApp.getState().beginImport('broken.stl');
    useApp.getState().fail('Could not read broken.stl.');
    expect(useApp.getState().phase).toBe('error');
  });
});
