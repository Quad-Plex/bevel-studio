import type { SceneController } from './scene';

let active: SceneController | null = null;
const listeners = new Set<(controller: SceneController | null) => void>();

/**
 * The selection workstream (and any other viewport consumer) reaches the live
 * controller through this registry instead of importing the React component.
 * Returns null while the viewport is unmounted or WebGL failed to start.
 */
export function getActiveViewport(): SceneController | null {
  return active;
}

export function setActiveViewport(controller: SceneController): void {
  active = controller;
  for (const listener of listeners) listener(active);
}

export function clearActiveViewport(controller: SceneController): void {
  if (active !== controller) return;
  active = null;
  for (const listener of listeners) listener(null);
}

/** Call `listener` whenever the live controller changes; returns the unsubscribe function. */
export function subscribeActiveViewport(
  listener: (controller: SceneController | null) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
