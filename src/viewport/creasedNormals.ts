import { BufferAttribute, type BufferGeometry } from 'three';
import { creasedNormalArray } from './creasedCore';

export { STEP_WALL_HEIGHT } from './creasedCore';

/**
 * Smooth-by-angle normals for a three.js geometry: three's `toCreasedNormals`, plus
 * the rule for hairline steps described in `creasedCore.ts`, where the arithmetic is.
 *
 * Returns a non-indexed geometry (triangle `t` uses vertices `3t…3t+2`, as
 * three's version does) with a `normal` attribute.
 */
export function toCreasedNormals(geometry: BufferGeometry, creaseAngle: number): BufferGeometry {
  const result = geometry.index ? geometry.toNonIndexed() : geometry;
  const position = result.attributes.position;
  const soup = position.array as ArrayLike<number>;
  result.setAttribute('normal', new BufferAttribute(creasedNormalArray(soup, creaseAngle), 3, false));
  return result;
}
