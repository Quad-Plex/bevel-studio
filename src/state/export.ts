import { exportBlocker } from '../engine/exportGate';
import { formatNumber } from '../ui/format';
import { getEngine } from './engine';
import { baseName, saveFile } from './saveFile';
import { useApp } from './store';

/**
 * Export the current bevel as a binary STL, preserving millimetres and origin.
 * Refuses to write a mesh the engine already knows is not watertight, and
 * reports failures instead of leaving an unhandled rejection. Success is
 * confirmed with a notice, because a browser download gives no other signal; the
 * desktop build asks where to save (see `saveFile`).
 */
export async function exportModel(): Promise<void> {
  const state = useApp.getState();
  const { edges, selected, params, preview, meta, phase, exporting } = state;
  if (!edges || !selected || phase === 'importing' || exporting) return;
  // The worker lost the open file; writing the stale mesh would be a lie.
  if (state.documentLost) return;

  const ids: number[] = [];
  for (let i = 0; i < selected.length; i++) if (selected[i]) ids.push(i);
  if (ids.length === 0) return;

  const previewFresh = preview !== null && !preview.stale;
  const resultMeta = previewFresh && preview ? preview.meta : meta;
  // A quick refusal from a result that matches the current parameters; a stale
  // preview is ignored, and the worker applies the same gate to the result it is
  // about to write, which is the one that counts.
  const blocked = exportBlocker(
    resultMeta?.watertight ?? true,
    previewFresh && preview ? preview.selfIntersections : 0,
    resultMeta?.degenerateTriangles ?? 0,
  );
  if (blocked) {
    state.setError(blocked);
    return;
  }

  state.setExporting(true);
  state.setError(null);
  // An edit made while the dialog or the write is in flight must not be marked
  // saved with the file that was written before it.
  const editVersion = state.editVersion;
  // The progress slot is shared with imports and previews; drop their last
  // stage so the footer starts with this job.
  state.setProgress(null);
  try {
    const { bytes, name, inheritedCrossings } = await getEngine().exportStl(Uint32Array.from(ids), params);
    const saved = await saveFile(bytes, name);
    // A cancelled dialog is not a failed export and not a save: no notice, and
    // the document stays dirty.
    if (saved.kind === 'cancelled') return;

    // Only a file that reached its destination ends the unsaved state.
    useApp.getState().markSaved(editVersion);

    const triangles = previewFresh && preview ? preview.meta.triangles : undefined;
    useApp
      .getState()
      .setNotice(
        `Exported ${baseName(saved.where)} · ${formatNumber(bytes.byteLength / 1024, 0)} KB` +
          (triangles ? ` · ${formatNumber(triangles)} triangles` : '') +
          (inheritedCrossings > 0 ? ' · kept the input mesh\'s existing crossings' : ''),
      );
  } catch (error) {
    useApp
      .getState()
      .setError(error instanceof Error ? `Export failed: ${error.message}` : 'Export failed.');
  } finally {
    // Clear only this job's stage; an import that started meanwhile owns the slot.
    const progress = useApp.getState().progress;
    if (!progress || progress.job === 'export') useApp.getState().setProgress(null);
    useApp.getState().setExporting(false);
  }
}
