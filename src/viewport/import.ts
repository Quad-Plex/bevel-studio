import { useCallback, useRef, useState, type RefObject } from 'react';
import { MAX_FILE_BYTES } from '../engine/io/stl';
import { useApp } from '../state/store';
import { getEngine } from '../state/engine';

export const STL_ACCEPT = '.stl,model/stl';

const SAMPLE_NAME = 'hook-base.stl';
const SAMPLE_URL = `${import.meta.env.BASE_URL}fixtures/${SAMPLE_NAME}`;

export interface StlImport {
  inputRef: RefObject<HTMLInputElement | null>;
  accept: string;
  /** True while a file is being read/parsed; the store phase is the renderer's cue. */
  busy: boolean;
  /** Local validation error (wrong file type); parse failures land in the store. */
  error: string | null;
  dismissError: () => void;
  openPicker: () => void;
  loadFiles: (files: FileList | File[] | null | undefined) => Promise<void>;
  loadSample: () => Promise<void>;
}

/**
 * File loading for the viewport. Sets the store's `importing` phase, yields one
 * paint so the loading card is visible, then hands the bytes to the geometry
 * worker, which parses, repairs and analyses them off the UI thread.
 */
export function useStlImport(): StlImport {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dismissError = useCallback(() => setError(null), []);

  const openPicker = useCallback(() => {
    inputRef.current?.click();
  }, []);

  const loadFiles = useCallback(async (files: FileList | File[] | null | undefined) => {
    const candidates = files ? Array.from(files) : [];
    if (candidates.length === 0) return;
    if (busyRef.current) {
      // A drop can arrive while the previous file is still being read; say so
      // instead of silently ignoring it (the toast is dismissible).
      setError('Still reading the previous file. Drop this one again when it has finished.');
      return;
    }

    const file = candidates.find((candidate) => isStl(candidate.name));
    if (!file) {
      setError(
        `${candidates[0].name} is not an STL file. Drop a .stl file — binary or ASCII.`,
      );
      return;
    }

    // The parser refuses this too, but only after the whole file has been read
    // into memory; say it before allocating anything.
    if (file.size > MAX_FILE_BYTES) {
      const mb = Math.round(file.size / 1e6);
      setError(`${file.name} is ${mb} MB. The limit is 2 GB (2048 MB).`);
      return;
    }

    if (!confirmReplace(file.name)) return;

    busyRef.current = true;
    setBusy(true);
    setError(null);

    try {
      useApp.getState().beginImport(file.name);
      await nextPaint();

      const buffer = await file.arrayBuffer();
      const { result, mesh } = await getEngine().importStl(buffer, file.name);
      const state = useApp.getState();
      state.setImported(file.name, mesh, result.edges, result.meta, result.warnings, result.repairs);

      const ignored = candidates.length - 1;
      if (ignored > 0) {
        state.setNotice(
          `Loaded ${file.name}. Ignored ${ignored} other ${ignored === 1 ? 'file' : 'files'}.`,
        );
      }
    } catch (reason) {
      useApp.getState().fail(`Could not read ${file.name}. ${describe(reason)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const loadSample = useCallback(async () => {
    if (busyRef.current) return;

    const state = useApp.getState();
    // The sample replaces the open document just like a picked file does.
    if (
      state.dirty &&
      !window.confirm(
        `${state.fileName ?? 'The open document'} has unsaved changes. Load the sample hook and discard them?`,
      )
    ) {
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setError(null);

    try {
      useApp.getState().beginImport(SAMPLE_NAME);
      await nextPaint();

      const response = await fetch(SAMPLE_URL);
      if (!response.ok) {
        throw new Error(`the sample is missing (HTTP ${response.status})`);
      }

      const buffer = await response.arrayBuffer();
      const { result, mesh } = await getEngine().importStl(buffer, SAMPLE_NAME);
      useApp
        .getState()
        .setImported(SAMPLE_NAME, mesh, result.edges, result.meta, result.warnings, result.repairs);
    } catch (reason) {
      useApp.getState().fail(`Could not load the sample hook. ${describe(reason)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  return {
    inputRef,
    accept: STL_ACCEPT,
    busy,
    error,
    dismissError,
    openPicker,
    loadFiles,
    loadSample,
  };
}

function isStl(name: string): boolean {
  return name.toLowerCase().endsWith('.stl');
}

/**
 * Replacing an edited document loses the edits. The picker has already closed
 * when this runs, so a declined confirm simply leaves the current document.
 */
function confirmReplace(nextName: string): boolean {
  const { dirty, fileName } = useApp.getState();
  if (!dirty) return true;
  // File.name has no directory, so two different files can share a name; always
  // ask while there are edits.
  return window.confirm(
    `${fileName ?? 'The open document'} has unsaved changes. Open ${nextName} and discard them?`,
  );
}

function describe(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** Resolve after the browser had a chance to paint the loading state. */
function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(finish));
      // Hidden tabs throttle rAF; do not stall the import forever.
      setTimeout(finish, 150);
    } else {
      setTimeout(finish, 0);
    }
  });
}
