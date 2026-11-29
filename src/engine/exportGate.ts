/**
 * The export gate: a result that is not a closed solid, or whose triangles pass
 * through each other, is never written. One function, so the worker (which has
 * the last word), the inspector and the export command give the same answer.
 *
 * `selfIntersections` is the kernel's count; it is 0 for a part too large for that
 * check, where watertightness remains the gate.
 */
export function exportBlocker(watertight: boolean, selfIntersections = 0): string | null {
  if (!watertight) return 'The result is not watertight, so it cannot be exported.';
  if (selfIntersections > 0) {
    return `The result crosses itself (${selfIntersections} triangle ${selfIntersections === 1 ? 'pair' : 'pairs'}). Deselect the tight corner edges or reduce the width.`;
  }
  return null;
}
