/**
 * The export gate: a result that is not a closed solid, has a zero-area triangle,
 * or whose triangles pass through each other, is never written. One function, so
 * the worker (which has the last word), the inspector and the export command give
 * the same answer.
 *
 * `selfIntersections` is the kernel's count of crossings the bevel added; pairs the
 * input mesh already had are kept with a warning instead of blocking. It is 0 for a
 * part too large for that check, where watertightness remains the gate.
 * `degenerateTriangles` is the count
 * of zero-area triangles: a closed solid with one is not a mesh to write, and above
 * the kernel's cleanup limit it would otherwise pass through unnoticed.
 */
export function exportBlocker(
  watertight: boolean,
  selfIntersections = 0,
  degenerateTriangles = 0,
): string | null {
  if (!watertight) return 'The result is not watertight, so it cannot be exported.';
  if (degenerateTriangles > 0) {
    return `The result contains ${degenerateTriangles} zero-area triangle${degenerateTriangles === 1 ? '' : 's'}, so it cannot be exported. Change the width or deselect the edges that produced ${degenerateTriangles === 1 ? 'it' : 'them'}.`;
  }
  if (selfIntersections > 0) {
    return `The result crosses itself (${selfIntersections} triangle ${selfIntersections === 1 ? 'pair' : 'pairs'}). Deselect the tight corner edges or reduce the width.`;
  }
  return null;
}
