import { useEffect } from 'react';
import { SupersededError } from '../engine/client';
import { getEngine } from './engine';
import { useApp } from './store';

/**
 * Latest-wins live preview.
 *
 * - An import previews its auto-selected edges right away, like any later
 *   selection or parameter change. Each change schedules one job after a
 *   short debounce; the client coalesces bursts and drops superseded requests.
 * - Kernel or worker failures surface in the store instead of being swallowed.
 */
export function useLivePreview(): void {
  const edges = useApp((state) => state.edges);
  const selected = useApp((state) => state.selected);
  // Only what the kernel reads. `smoothing` is a display setting; depending on
  // the whole params object would re-run the bevel every time shading flips.
  const width = useApp((state) => state.params.width);
  const segments = useApp((state) => state.params.segments);
  const profile = useApp((state) => state.params.profile);
  const clampOverlap = useApp((state) => state.params.clampOverlap);
  // bumped when the geometry worker was replaced, which loses the preview it was making
  const previewNonce = useApp((state) => state.previewNonce);
  const documentLost = useApp((state) => state.documentLost);

  useEffect(() => {
    // A lost document cannot be beveled again: clear the stale result rather
    // than start jobs the worker will refuse.
    if (documentLost) {
      const state = useApp.getState();
      state.setPreview(null);
      state.setBeveling(false);
      return;
    }
    if (!edges || !selected) {
      // Reset or a document change: whatever was scheduled is gone with it.
      useApp.getState().setBeveling(false);
      return;
    }

    const state = useApp.getState();
    const params = state.params;

    const ids: number[] = [];
    for (let i = 0; i < selected.length; i++) if (selected[i]) ids.push(i);

    if (ids.length === 0) {
      state.setPreview(null);
      state.setBeveling(false);
      return;
    }

    // The Checks line must say "Updating" for the whole debounce, not only once
    // the worker starts. Every change re-arms this effect, and the result, an
    // error or the cleanup paths above clear it again.
    state.setBeveling(true);

    let cancelled = false;
    const handle = window.setTimeout(() => {
      state.setError(null);
      getEngine()
        .preview(Uint32Array.from(ids), params)
        .then(({ result, mesh, bevelFaces }) => {
          if (cancelled) return;
          state.setPreview({
            mesh,
            meta: result.meta,
            clampedEdges: result.clampedEdges,
            stale: false,
            warnings: result.warnings,
            selfIntersections: result.selfIntersections ?? 0,
            bevelFaces,
          });
        })
        .catch((error: unknown) => {
          if (cancelled || error instanceof SupersededError) return;
          state.setPreview(null);
          state.setError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (!cancelled) state.setBeveling(false);
        });
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [documentLost, edges, selected, width, segments, profile, clampOverlap, previewNonce]);
}
