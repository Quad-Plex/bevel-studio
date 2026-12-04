import type { MeshMeta } from '../engine/types';

export type ChecksTone = 'is-ok' | 'is-bad' | 'is-pending';

export interface ChecksStatus {
  tone: ChecksTone;
  text: string;
}

type ShownMeta = Pick<MeshMeta, 'watertight' | 'degenerateTriangles'>;

/**
 * The Checks line speaks for the result export would write: the preview when
 * there is one, the source mesh otherwise. It must never claim "ready" for
 * something `exportBlocker` would refuse, so crossings and degenerate triangles
 * win over the green state.
 */
export function checksStatus(
  shown: ShownMeta,
  selfIntersections: number,
  crossingsDeferred: boolean,
  flags: { documentLost: boolean; computing: boolean },
): ChecksStatus {
  if (flags.documentLost) return { tone: 'is-bad', text: 'Document lost, reopen the file' };
  if (flags.computing) return { tone: 'is-pending', text: 'Updating the result…' };
  if (selfIntersections > 0) return { tone: 'is-bad', text: 'Not ready: the result crosses itself' };
  if (shown.degenerateTriangles > 0) return { tone: 'is-bad', text: 'Not ready: degenerate triangles' };
  if (!shown.watertight) return { tone: 'is-bad', text: 'Not watertight' };
  if (crossingsDeferred) return { tone: 'is-ok', text: 'Watertight; crossings checked on export' };
  return { tone: 'is-ok', text: 'Watertight, ready to print' };
}
