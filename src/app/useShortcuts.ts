import { useEffect } from 'react';
import { exportModel } from '../state/export';
import { countSelected, useApp } from '../state/store';
import { getActiveViewport } from '../viewport/registry';
import { isTextEntry } from './keyboard';

/** Keys that already do something on a focused control; never hijack them there. */
function isInteractive(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || !element.tagName) return false;
  if (element.isContentEditable) return true;
  if (element.closest?.('[role="dialog"]')) return true;
  return ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY'].includes(element.tagName);
}

/**
 * Width and Profile keep a local draft until the field blurs. A file command
 * runs from a keydown, so commit the draft synchronously first: Ctrl+S must
 * export what is on screen, not the value the store still holds behind it.
 */
function commitFocusedEdit(): void {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/**
 * App-wide keyboard shortcuts. Selection keys (A, [ ], Ctrl+Z) live with the
 * brush in `useEdgeSelection`; everything about the view, tools and files is
 * here so there is one place to read the whole map. `SHORTCUTS` in
 * `panels/shortcuts.ts` is the user-facing copy of it.
 */
export function useShortcuts(): void {
  useEffect(() => {
    // Which device the user last used. A button keeps keyboard focus after a
    // click, so "Space is focused-button input" is only true for someone who is
    // actually driving by keyboard; a mouse user hovering the canvas means
    // "hold to orbit".
    let overCanvas = false;
    let keyboardDriven = false;

    const onPointerMove = (event: PointerEvent) => {
      keyboardDriven = false;
      overCanvas = (event.target as Element | null)?.closest?.('.vp-stage') != null;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Tab') keyboardDriven = true;
      if (event.defaultPrevented) return;
      const state = useApp.getState();
      const key = event.key.toLowerCase();
      const mod = event.ctrlKey || event.metaKey;

      if (state.helpOpen) {
        if (key === 'escape' || event.key === '?') {
          event.preventDefault();
          state.setHelpOpen(false);
        }
        return;
      }

      // File commands work even from a text field.
      if (mod && !event.altKey && key === 'o') {
        event.preventDefault();
        // Replacing the document while it is being read would only fail; the
        // button is disabled too.
        if (state.phase === 'importing') return;
        commitFocusedEdit();
        state.requestOpen();
        return;
      }
      if (mod && !event.altKey && key === 's') {
        event.preventDefault();
        commitFocusedEdit();
        void exportModel();
        return;
      }

      if (isTextEntry(event.target)) return;

      // Hold Space to orbit with the brush still selected. A focused control
      // keeps Space for itself (it activates it) unless the mouse is on the
      // canvas, in which case the stale focus is dropped so it cannot fire.
      if (event.code === 'Space' && !mod && !event.altKey) {
        const claim = overCanvas && !keyboardDriven;
        if (isInteractive(event.target) && !claim) return;
        event.preventDefault();
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        state.setNavHeld(true);
        return;
      }

      if (mod || event.altKey) return;

      if (event.key === '?') {
        event.preventDefault();
        state.setHelpOpen(true);
        return;
      }
      switch (key) {
        case 'f':
          event.preventDefault();
          getActiveViewport()?.frame();
          break;
        case 'w':
          event.preventDefault();
          state.setShowWireframe(!state.showWireframe);
          break;
        case 'h':
          event.preventDefault();
          state.setShowOccludedEdges(!state.showOccludedEdges);
          break;
        case 'l':
          if (!state.edges) return;
          event.preventDefault();
          if (state.tool !== 'select') {
            // From orbit, L enters loop select directly.
            state.setTool('select');
            state.setSelectionMode('loop');
          } else {
            state.setSelectionMode(state.selectionMode === 'loop' ? 'brush' : 'loop');
          }
          break;
        case 'c':
          // The toolbar's Original / Bevel switch is disabled without a selection
          // or a result; the key must not flip it behind the user's back.
          if (!state.edges || countSelected(state.selected) === 0) return;
          if (!state.preview) return;
          event.preventDefault();
          state.setShowPreview(!state.showPreview);
          break;
        case 's':
          if (!state.edges) return;
          event.preventDefault();
          state.setTool('select');
          break;
        case 'r':
          if (!state.edges) return;
          event.preventDefault();
          state.setTool('orbit');
          break;
      }
    };

    const release = () => useApp.getState().setNavHeld(false);
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') release();
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', release);
    };
  }, []);
}
