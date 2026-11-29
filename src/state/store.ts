import { create } from 'zustand';
import {
  DEFAULT_BEVEL,
  EDGE_CANDIDATE,
  EDGE_CONCAVE,
  EDGE_CONVEX,
  type BevelParams,
  type EdgeTable,
  type MeshData,
  type MeshMeta,
  type MeshWarning,
  type RepairRecord,
} from '../engine/types';

export type Phase = 'idle' | 'importing' | 'ready' | 'beveling' | 'error';

/** Which feature edges the selection brush and bulk selection act on. */
export type EdgeKind = 'all' | 'outside' | 'inside';

export interface BrushSettings {
  /** brush radius in CSS pixels */
  radius: number;
  filter: EdgeKind;
}

export const BRUSH_MIN = 4;
export const BRUSH_MAX = 80;
/** Bulk selection uses the same feature threshold as the auto candidates. */
const SHARP_DEG = 20;
/** How many selection steps Ctrl+Z can walk back. */
const HISTORY_LIMIT = 50;
/** Notices are numbered, not timed: two in one millisecond must still restart the toast. */
let noticeCount = 0;

/**
 * What a drag on the model does. `select` paints edges with the brush; `orbit`
 * hands the pointer to the camera. Holding Space acts as `orbit` temporarily.
 */
export type Tool = 'select' | 'orbit';

/** A short confirmation shown as a toast; `id` makes repeats re-trigger it. */
export interface Notice {
  id: number;
  text: string;
}

export interface PreviewState {
  mesh: MeshData;
  meta: MeshMeta;
  clampedEdges: number;
  stale: boolean;
  warnings: MeshWarning[];
  /** Crossings reported by the kernel; export is refused while this is > 0. */
  selfIntersections: number;
  /** 0/1 per triangle; 1 marks a face created by the bevel cut. */
  bevelFaces: Uint8Array;
}

export interface AppStore {
  phase: Phase;
  /** Name of the open document; unchanged while another file is being read. */
  fileName: string | null;
  /** Name of the file currently being imported, for the loading card. */
  importingName: string | null;
  /** repaired source mesh, never mutated */
  mesh: MeshData | null;
  edges: EdgeTable | null;
  meta: MeshMeta | null;
  warnings: MeshWarning[];
  /** What the import changed in the file (holes closed, slivers collapsed, ...). */
  repairs: RepairRecord[];
  /** 1 byte per edge id, 0/1 */
  selected: Uint8Array | null;
  params: BevelParams;
  preview: PreviewState | null;
  showPreview: boolean;
  showWireframe: boolean;
  brush: BrushSettings;
  progress: { stage: string; value: number } | null;
  error: string | null;

  tool: Tool;
  /** True while Space is held: the camera gets the pointer whatever the tool is. */
  navHeld: boolean;
  /** Selection snapshots, oldest first; the last one is what Ctrl+Z restores. */
  history: Uint8Array[];
  future: Uint8Array[];
  exporting: boolean;
  notice: Notice | null;
  helpOpen: boolean;
  /** Bumped to ask the viewport to open its file picker (button, Ctrl+O). */
  openRequest: number;
  /** Bumped to have the preview made again with nothing else changed (see `refreshPreview`). */
  previewNonce: number;

  setTool(tool: Tool): void;
  setNavHeld(on: boolean): void;
  /** Push the current selection as an undo step; call before a gesture mutates it. */
  rememberSelection(): void;
  /** Drop the step pushed by rememberSelection when the gesture changed nothing. */
  settleSelection(): void;
  undoSelection(): void;
  redoSelection(): void;
  setExporting(on: boolean): void;
  setNotice(text: string | null): void;
  setHelpOpen(on: boolean): void;
  requestOpen(): void;
  /** Make the preview again: the geometry worker was replaced and what it was working on is gone. */
  refreshPreview(): void;

  beginImport(fileName: string): void;
  setImported(
    fileName: string,
    mesh: MeshData,
    edges: EdgeTable,
    meta: MeshMeta,
    warnings: MeshWarning[],
    repairs?: RepairRecord[],
  ): void;
  fail(message: string): void;
  toggleEdge(id: number, on?: boolean): void;
  /** Apply one value to many edges with a single mask copy (stroke painting). */
  toggleEdges(ids: Iterable<number>, on: boolean): void;
  setSelection(mask: Uint8Array): void;
  selectCandidates(on: boolean): void;
  /** Select or clear every sharp (≥ 20°) edge of one kind. */
  selectSharp(kind: EdgeKind, on: boolean): void;
  setBrush(patch: Partial<BrushSettings>): void;
  clearSelection(): void;
  setParams(patch: Partial<BevelParams>): void;
  setPreview(preview: PreviewState | null): void;
  setShowPreview(on: boolean): void;
  setShowWireframe(on: boolean): void;
  setError(message: string | null): void;
  setBeveling(on: boolean): void;
  setProgress(progress: { stage: string; value: number } | null): void;
  reset(): void;
}

function sameMask(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Replace the selection as one undoable step. A request that changes nothing
 * (Select all when everything is already selected) leaves no history entry.
 * Reads the store at call time, so it can sit above `useApp`'s definition.
 */
function commitSelection(next: Uint8Array): void {
  const { selected, history } = useApp.getState();
  if (!selected || sameMask(selected, next)) return;
  useApp.setState({
    selected: next,
    history: [...history, selected.slice()].slice(-HISTORY_LIMIT),
    future: [],
  });
}

export const useApp = create<AppStore>((set, get) => ({
  phase: 'idle',
  fileName: null,
  importingName: null,
  mesh: null,
  edges: null,
  meta: null,
  warnings: [],
  repairs: [],
  selected: null,
  params: DEFAULT_BEVEL,
  preview: null,
  showPreview: true,
  showWireframe: false,
  brush: { radius: 14, filter: 'all' },
  progress: null,
  error: null,

  tool: 'select',
  navHeld: false,
  history: [],
  future: [],
  exporting: false,
  notice: null,
  helpOpen: false,
  openRequest: 0,
  previewNonce: 0,

  setTool: (tool) => set({ tool }),
  setNavHeld: (navHeld) => set((s) => (s.navHeld === navHeld ? s : { navHeld })),

  rememberSelection: () => {
    const { selected, history } = get();
    if (!selected) return;
    set({ history: [...history, selected.slice()].slice(-HISTORY_LIMIT), future: [] });
  },
  settleSelection: () => {
    const { selected, history } = get();
    const top = history[history.length - 1];
    if (selected && top && sameMask(top, selected)) set({ history: history.slice(0, -1) });
  },
  undoSelection: () => {
    const { selected, history, future } = get();
    const previous = history[history.length - 1];
    if (!selected || !previous) return;
    set({
      selected: previous,
      history: history.slice(0, -1),
      future: [...future, selected.slice()],
    });
  },
  redoSelection: () => {
    const { selected, history, future } = get();
    const next = future[future.length - 1];
    if (!selected || !next) return;
    set({
      selected: next,
      history: [...history, selected.slice()].slice(-HISTORY_LIMIT),
      future: future.slice(0, -1),
    });
  },
  setExporting: (exporting) => set({ exporting }),
  setNotice: (text) => set({ notice: text ? { id: ++noticeCount, text } : null }),
  setHelpOpen: (helpOpen) => set({ helpOpen }),
  requestOpen: () => set((s) => ({ openRequest: s.openRequest + 1 })),
  refreshPreview: () => set((s) => ({ previewNonce: s.previewNonce + 1 })),

  // The name being read is kept apart from `fileName`: the open document keeps
  // its own name until the new one has actually loaded.
  beginImport: (name) => set({ phase: 'importing', importingName: name, error: null }),

  setImported: (fileName, mesh, edges, meta, warnings, repairs = []) => {
    const selected = new Uint8Array(edges.count);
    for (let i = 0; i < edges.count; i++) {
      if (edges.flags[i] & EDGE_CANDIDATE) selected[i] = 1;
    }
    set({
      phase: 'ready',
      fileName,
      importingName: null,
      mesh,
      edges,
      meta,
      warnings,
      repairs,
      selected,
      history: [],
      future: [],
      tool: 'select',
      showPreview: true,
      preview: null,
      progress: null,
      error: null,
    });
  },

  // The geometry worker only swaps documents after a successful parse, so a
  // failed import leaves the open model, its selection and its preview valid.
  fail: (message) =>
    set((s) => ({
      phase: s.meta ? 'ready' : 'error',
      importingName: null,
      error: message,
      progress: null,
    })),

  toggleEdge: (id, on) => {
    const { selected } = get();
    if (!selected || id < 0 || id >= selected.length) return;
    const next = selected.slice();
    next[id] = on === undefined ? (next[id] ? 0 : 1) : on ? 1 : 0;
    set({ selected: next });
  },

  setSelection: (mask) => set({ selected: mask }),

  toggleEdges: (ids, on) => {
    const { selected } = get();
    if (!selected) return;
    const next = selected.slice();
    for (const id of ids) {
      if (id >= 0 && id < next.length) next[id] = on ? 1 : 0;
    }
    set({ selected: next });
  },

  selectCandidates: (on) => {
    const { edges, selected } = get();
    if (!edges || !selected) return;
    const next = selected.slice();
    for (let i = 0; i < edges.count; i++) {
      if (edges.flags[i] & EDGE_CANDIDATE) next[i] = on ? 1 : 0;
    }
    commitSelection(next);
  },
  selectSharp: (kind, on) => {
    const { edges, selected } = get();
    if (!edges || !selected) return;
    const mask = kind === 'outside' ? EDGE_CONVEX : kind === 'inside' ? EDGE_CONCAVE : EDGE_CONVEX | EDGE_CONCAVE;
    const next = selected.slice();
    for (let i = 0; i < edges.count; i++) {
      if (edges.flags[i] & mask && edges.dihedral[i] >= SHARP_DEG) next[i] = on ? 1 : 0;
    }
    commitSelection(next);
  },
  setBrush: (patch) =>
    set((s) => {
      const next = { ...s.brush, ...patch };
      next.radius = Math.max(BRUSH_MIN, Math.min(BRUSH_MAX, Math.round(next.radius)));
      return { brush: next };
    }),
  clearSelection: () => {
    const { selected } = get();
    if (selected) commitSelection(new Uint8Array(selected.length));
  },

  setParams: (patch) => set((s) => ({ params: { ...s.params, ...patch } })),
  setPreview: (preview) => set({ preview }),
  setShowPreview: (showPreview) => set({ showPreview }),
  setShowWireframe: (showWireframe) => set({ showWireframe }),
  setError: (error) => set({ error }),
  setBeveling: (on) =>
    set((state) => {
      if (on) return state.phase === 'importing' ? state : { phase: 'beveling' };
      return state.phase === 'beveling' ? { phase: 'ready' } : state;
    }),
  setProgress: (progress) => set({ progress }),
  reset: () =>
    set({
      phase: 'idle',
      fileName: null,
      importingName: null,
      mesh: null,
      edges: null,
      meta: null,
      warnings: [],
      repairs: [],
      selected: null,
      preview: null,
      showWireframe: false,
      history: [],
      future: [],
      tool: 'select',
      navHeld: false,
      exporting: false,
      notice: null,
      progress: null,
      error: null,
    }),
}));

/**
 * How many edges a selection mask holds. Masks are never changed once they are in
 * the store (every edit makes a copy), so the count is remembered per mask: the
 * toolbar asks on every store update, and a pass over a million-edge mask for each
 * one added up during a brush stroke.
 */
const selectedCounts = new WeakMap<Uint8Array, number>();

export function countSelected(selected: Uint8Array | null): number {
  if (!selected) return 0;
  let n = selectedCounts.get(selected);
  if (n === undefined) {
    n = 0;
    for (let i = 0; i < selected.length; i++) n += selected[i];
    selectedCounts.set(selected, n);
  }
  return n;
}

/** Edges the analyzer flagged as worth beveling; fixed for a given edge table. */
export function countCandidates(edges: EdgeTable | null): number {
  if (!edges) return 0;
  let n = 0;
  for (let i = 0; i < edges.count; i++) if (edges.flags[i] & EDGE_CANDIDATE) n++;
  return n;
}
