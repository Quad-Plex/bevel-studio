/**
 * Where an exported file goes. The web build hands it to the browser as a
 * download. The desktop build asks the system for a path through a native Save
 * dialog (the `save_stl` command in `src-tauri/src/lib.rs`): the desktop web views
 * do not reliably turn a blob `<a download>` into a file, and a dialog is what a
 * desktop user expects from Export anyway.
 */
export type SaveOutcome =
  | { kind: 'saved'; /** the path written (desktop) or the download's file name (web) */ where: string }
  | { kind: 'cancelled' };

/** True inside the Tauri shell, where the IPC bridge is injected before any script runs. */
export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function saveFile(bytes: ArrayBuffer, name: string): Promise<SaveOutcome> {
  if (isDesktop()) {
    // Only the desktop build loads the bridge: the web bundle never needs it.
    const { invoke } = await import('@tauri-apps/api/core');
    const path = await invoke<string | null>('save_stl', new Uint8Array(bytes), {
      headers: { 'x-file-name': encodeURIComponent(name) },
    });
    return path === null ? { kind: 'cancelled' } : { kind: 'saved', where: path };
  }

  const url = URL.createObjectURL(new Blob([bytes], { type: 'model/stl' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { kind: 'saved', where: name };
}

/** The last part of a path, whichever separator the platform uses. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
