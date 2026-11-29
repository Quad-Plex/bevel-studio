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

  const ids: number[] = [];
  for (let i = 0; i < selected.length; i++) if (selected[i]) ids.push(i);
  if (ids.length === 0) return;

  // A quick refusal from the result on screen; the worker applies the same gate to
  // the result it is about to write, which is the one that counts.
  const blocked = exportBlocker((preview?.meta ?? meta)?.watertight ?? true, preview?.selfIntersections ?? 0);
  if (blocked) {
    state.setError(blocked);
    return;
  }

  state.setExporting(true);
  state.setError(null);
  try {
    const { bytes, name } = await getEngine().exportStl(Uint32Array.from(ids), params);
    const saved = await saveFile(bytes, name);
    if (saved.kind === 'cancelled') {
      useApp.getState().setNotice('Export cancelled');
      return;
    }

    const triangles = preview?.meta.triangles;
    useApp
      .getState()
      .setNotice(
        `Exported ${baseName(saved.where)} · ${formatNumber(bytes.byteLength / 1024, 0)} KB` +
          (triangles ? ` · ${formatNumber(triangles)} triangles` : ''),
      );
  } catch (error) {
    useApp
      .getState()
      .setError(error instanceof Error ? `Export failed: ${error.message}` : 'Export failed.');
  } finally {
    useApp.getState().setExporting(false);
  }
}
