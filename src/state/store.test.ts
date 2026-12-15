import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BEVEL, EDGE_CANDIDATE, EDGE_CONVEX, type EdgeTable, type MeshMeta } from '../engine/types';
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

  it('leaves a mesh that is not watertight unselected, so no doomed preview starts', () => {
    useApp.getState().reset();
    useApp.getState().setImported('open.stl', mesh, table([EDGE_CONVEX | EDGE_CANDIDATE, EDGE_CONVEX | EDGE_CANDIDATE]), {
      ...meta,
      watertight: false,
    }, []);
    const state = useApp.getState();
    expect(state.phase).toBe('ready');
    expect(countSelected(state.selected)).toBe(0);
    expect(countCandidates(state.edges)).toBe(2);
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

describe('unsaved changes', () => {
  beforeEach(() => {
    useApp.getState().reset();
    // reset keeps the bevel parameters; start from the defaults this suite assumes.
    useApp.getState().setParams({
      width: 0.5,
      segments: 4,
      profile: 0.5,
      clampOverlap: true,
      smoothing: 'creased',
    });
    open();
  });

  it('is clean after an import and after reset', () => {
    const state = () => useApp.getState();
    expect(state().dirty).toBe(false);
    state().toggleEdge(1);
    expect(state().dirty).toBe(true);

    open();
    expect(state().dirty).toBe(false);

    state().toggleEdge(1);
    state().reset();
    expect(state().dirty).toBe(false);
  });

  it('marks selection edits, including undo and redo, as unsaved', () => {
    const state = () => useApp.getState();
    state().toggleEdge(1);
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().toggleEdges([3], true);
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().clearSelection();
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().undoSelection();
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().redoSelection();
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().setSelection(Uint8Array.from([1, 0, 0, 0]));
    expect(state().dirty).toBe(true);
  });

  it('marks bevel-parameter edits but not view-only settings', () => {
    const state = () => useApp.getState();

    for (const patch of [
      { width: 0.75 },
      { segments: 6 },
      { profile: 0.7 },
      { clampOverlap: false },
    ]) {
      state().markSaved();
      state().setParams(patch);
      expect(state().dirty, JSON.stringify(patch)).toBe(true);
    }

    state().markSaved();
    state().setParams({ smoothing: 'flat' });
    state().setShowWireframe(true);
    state().setShowPreview(false);
    state().setShowOccludedEdges(false);
    state().setSelectionMode('loop');
    state().setBrush({ radius: 20, filter: 'outside' });
    state().setTool('orbit');
    expect(state().dirty).toBe(false);

    state().setParams({ width: 1 });
    expect(state().dirty).toBe(true);
    state().markSaved();
    expect(state().dirty).toBe(false);
  });
  it('resets the bevel values without touching the shading choice', () => {
    const state = () => useApp.getState();
    state().setParams({ width: 1.2, segments: 2, profile: 0.2, clampOverlap: false, smoothing: 'flat' });
    state().markSaved();
    state().resetParams();
    expect(state().params).toMatchObject({
      width: DEFAULT_BEVEL.width,
      segments: DEFAULT_BEVEL.segments,
      profile: DEFAULT_BEVEL.profile,
      clampOverlap: DEFAULT_BEVEL.clampOverlap,
      smoothing: 'flat',
    });
    expect(state().dirty).toBe(true);

    state().markSaved();
    state().resetParams(); // already there: no new edit, no history
    expect(state().dirty).toBe(false);
  });
});

describe('selection view settings', () => {
  beforeEach(() => {
    useApp.getState().reset();
    open();
  });

  it('starts in brush mode with dotted hidden edges on and changes without dirtying', () => {
    const state = () => useApp.getState();
    expect(state().selectionMode).toBe('brush');
    expect(state().showOccludedEdges).toBe(true);

    state().markSaved();
    state().setSelectionMode('loop');
    state().setShowOccludedEdges(false);
    expect(state().selectionMode).toBe('loop');
    expect(state().showOccludedEdges).toBe(false);
    expect(state().dirty).toBe(false);
  });

  it('restores both defaults on reset', () => {
    useApp.getState().setSelectionMode('loop');
    useApp.getState().setShowOccludedEdges(false);
    useApp.getState().reset();
    expect(useApp.getState().selectionMode).toBe('brush');
    expect(useApp.getState().showOccludedEdges).toBe(true);
  });
});

describe('preview freshness', () => {
  beforeEach(() => {
    useApp.getState().reset();
    open();
  });

  it('marks an old preview stale when the selection or bevel changes, and fresh when replaced', () => {
    const preview = {
      mesh,
      meta,
      clampedEdges: 0,
      stale: false,
      warnings: [],
      selfIntersections: 0,
      bevelFaces: new Uint8Array(0),
    };
    const state = () => useApp.getState();
    state().setPreview(preview);
    state().toggleEdge(0);
    expect(state().preview?.stale).toBe(true);

    state().setPreview({ ...preview, stale: false });
    state().setParams({ width: 1 });
    expect(state().preview?.stale).toBe(true);

    state().setPreview({ ...preview, stale: false });
    state().setParams({ smoothing: 'flat' });
    expect(state().preview?.stale).toBe(false);
  });
});

describe('a lost geometry worker', () => {
  it('is cleared by a new document and by reset', () => {
    useApp.getState().reset();
    open();
    useApp.getState().setDocumentLost();
    let state = useApp.getState();
    expect(state.documentLost).toBe(true);
    expect(state.error).toMatch(/could not be restored/);

    open();
    state = useApp.getState();
    expect(state.documentLost).toBe(false);
    expect(state.error).toBeNull();

    useApp.getState().setDocumentLost();
    useApp.getState().reset();
    expect(useApp.getState().documentLost).toBe(false);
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
