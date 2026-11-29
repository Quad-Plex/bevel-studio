import type { BevelParams } from './types';

interface Entry<T> {
  epoch: number;
  edges: Uint32Array;
  params: BevelParams;
  value: T;
}

/**
 * The last bevel the worker made, so that exporting what the preview just showed
 * does not run the whole kernel again. The kernel is deterministic apart from the
 * time budget its narrower retries are given, which means that a second run of a
 * heavy bevel can come out different from the one on screen; reusing the result
 * makes the exported file the previewed one, and saves a multi-second boolean.
 *
 * A result is reused only for the same document (`epoch`), the same edges in the
 * same order, and the same values of the four parameters the kernel reads
 * (`smoothing` only changes shading).
 */
export class LastResult<T> {
  private entry: Entry<T> | null = null;

  get(epoch: number, edges: Uint32Array, params: BevelParams): T | null {
    const entry = this.entry;
    if (!entry || entry.epoch !== epoch) return null;
    if (!sameParams(entry.params, params) || !sameEdges(entry.edges, edges)) return null;
    return entry.value;
  }

  /** Keeps `edges` itself: the caller hands over an array it no longer changes. */
  set(epoch: number, edges: Uint32Array, params: BevelParams, value: T): void {
    this.entry = { epoch, edges, params: { ...params }, value };
  }

  clear(): void {
    this.entry = null;
  }
}

function sameParams(a: BevelParams, b: BevelParams): boolean {
  return (
    a.width === b.width &&
    a.segments === b.segments &&
    a.profile === b.profile &&
    a.clampOverlap === b.clampOverlap
  );
}

function sameEdges(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
