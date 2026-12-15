import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EDGE_CANDIDATE, EDGE_CONVEX, type EdgeTable, type MeshMeta } from '../engine/types';
import { useApp } from './store';

vi.mock('./engine', () => ({ getEngine: vi.fn() }));
vi.mock('./saveFile', () => ({
  saveFile: vi.fn(),
  baseName: (path: string) => path.split(/[\\/]/).pop() || path,
}));

import { getEngine } from './engine';
import { exportModel } from './export';
import { saveFile } from './saveFile';

function table(count: number): EdgeTable {
  return {
    count,
    v: new Uint32Array(count * 2),
    position: new Float32Array(count * 6),
    dihedral: new Float32Array(count).fill(90),
    flags: Uint8Array.from([EDGE_CONVEX | EDGE_CANDIDATE, EDGE_CONVEX]),
    maxWidth: new Float32Array(count),
    tris: new Uint32Array(count * 2),
  };
}

const meta = {
  name: 'part',
  triangles: 12,
  watertight: true,
} as unknown as MeshMeta;
const mesh = { positions: new Float32Array(9), indices: new Uint32Array(3) };

describe('exporting', () => {
  beforeEach(() => {
    vi.mocked(getEngine).mockReset();
    vi.mocked(saveFile).mockReset();
    useApp.getState().reset();
    useApp.getState().setImported('part.stl', mesh, table(2), meta, []);
    useApp.getState().toggleEdge(1); // an edit worth saving
  });

  it('refuses to export a document the worker lost', async () => {
    useApp.getState().setDocumentLost();
    await exportModel();
    expect(getEngine).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it('refuses a result with a zero-area triangle before asking the worker', async () => {
    useApp
      .getState()
      .setImported('part.stl', mesh, table(2), { ...meta, degenerateTriangles: 1 }, []);
    await exportModel();
    expect(getEngine).not.toHaveBeenCalled();
    expect(useApp.getState().error).toMatch(/zero-area/);
  });

  it('clears dirty only after the file is saved', async () => {
    const exportStl = vi.fn().mockResolvedValue({
      bytes: new ArrayBuffer(12),
      name: 'part-beveled.stl',
    });
    vi.mocked(getEngine).mockReturnValue({ exportStl } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'saved', where: 'part-beveled.stl' });

    expect(useApp.getState().dirty).toBe(true);
    await exportModel();

    expect(exportStl).toHaveBeenCalledOnce();
    expect(useApp.getState().dirty).toBe(false);
    expect(useApp.getState().notice?.text).toContain('Exported part-beveled.stl');
  });

  it('stays dirty when the document is edited while the file is being written', async () => {
    let finish!: (value: { bytes: ArrayBuffer; name: string }) => void;
    const writing = new Promise<{ bytes: ArrayBuffer; name: string }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(getEngine).mockReturnValue({ exportStl: vi.fn().mockReturnValue(writing) } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'saved', where: 'part-beveled.stl' });

    const exported = exportModel();
    await Promise.resolve();
    useApp.getState().toggleEdge(0); // an edit made while the export was in flight
    finish({ bytes: new ArrayBuffer(12), name: 'part-beveled.stl' });
    await exported;

    expect(useApp.getState().dirty).toBe(true);
  });

  it('does not clear a new document when an older export finishes after an import', async () => {
    let finish!: (value: { bytes: ArrayBuffer; name: string }) => void;
    const writing = new Promise<{ bytes: ArrayBuffer; name: string }>((resolve) => {
      finish = resolve;
    });
    vi.mocked(getEngine).mockReturnValue({ exportStl: vi.fn().mockReturnValue(writing) } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'saved', where: 'part-beveled.stl' });

    const exported = exportModel();
    await Promise.resolve();
    useApp.getState().setImported('next.stl', mesh, table(2), meta, []);
    useApp.getState().toggleEdge(1); // the new document now has an edit of its own
    finish({ bytes: new ArrayBuffer(12), name: 'part-beveled.stl' });
    await exported;

    expect(useApp.getState().dirty).toBe(true);
  });

  it('ignores a stale preview when deciding whether to export', async () => {
    useApp.getState().setPreview({
      mesh,
      meta,
      clampedEdges: 0,
      stale: true,
      warnings: [],
      selfIntersections: 3,
      bevelFaces: new Uint8Array(0),
    });
    const exportStl = vi.fn().mockResolvedValue({
      bytes: new ArrayBuffer(12),
      name: 'part-beveled.stl',
    });
    vi.mocked(getEngine).mockReturnValue({ exportStl } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'saved', where: 'part-beveled.stl' });

    await exportModel();

    // The old result crossed itself, but the new width is the worker's to judge.
    expect(exportStl).toHaveBeenCalledOnce();
  });

  it('says when the input mesh\'s existing crossings were kept', async () => {
    useApp.getState().setPreview({
      mesh,
      meta,
      clampedEdges: 0,
      stale: false,
      warnings: [{
        code: 'bevel.inheritedCrossings',
        severity: 'warning',
        message: 'The input mesh already contains 3 self-intersecting triangle pairs.',
      }],
      selfIntersections: 0,
      bevelFaces: new Uint8Array(0),
    });
    vi.mocked(getEngine).mockReturnValue({
      exportStl: vi.fn().mockResolvedValue({
        bytes: new ArrayBuffer(12),
        name: 'part-beveled.stl',
        inheritedCrossings: 3,
      }),
    } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'saved', where: 'part-beveled.stl' });

    await exportModel();
    expect(useApp.getState().notice?.text).toContain('kept the input mesh\'s existing crossings');
  });

  it('stays dirty and silent when the save dialog is cancelled', async () => {
    vi.mocked(getEngine).mockReturnValue({
      exportStl: vi.fn().mockResolvedValue({
        bytes: new ArrayBuffer(12),
        name: 'part-beveled.stl',
      }),
    } as never);
    vi.mocked(saveFile).mockResolvedValue({ kind: 'cancelled' });

    await exportModel();

    expect(useApp.getState().dirty).toBe(true);
    expect(useApp.getState().notice).toBeNull();
  });
});
