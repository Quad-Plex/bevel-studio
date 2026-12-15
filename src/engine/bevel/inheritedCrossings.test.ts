import { describe, expect, it } from 'vitest';
import {
  classifyCrossings,
  sourceCrossingSummary,
} from './inheritedCrossings';
import type { MeshData } from '../types';

/** Two triangles passing through each other, as in the self-intersection tests. */
function crossingTriangles(dx = 0, dy = 0, dz = 0): MeshData {
  return {
    positions: new Float32Array([
      0 + dx, 0 + dy, 0 + dz,
      10 + dx, 0 + dy, 0 + dz,
      0 + dx, 10 + dy, 0 + dz,
      2 + dx, -5 + dy, -5 + dz,
      2 + dx, 5 + dy, -5 + dz,
      2 + dx, 0 + dy, 5 + dz,
    ]),
    indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
  };
}

function concat(a: MeshData, b: MeshData): MeshData {
  const positions = new Float32Array(a.positions.length + b.positions.length);
  positions.set(a.positions);
  positions.set(b.positions, a.positions.length);
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices);
  for (let i = 0; i < b.indices.length; i++) indices[a.indices.length + i] = b.indices[i] + a.positions.length / 3;
  return { positions, indices };
}

describe('inherited self-intersections', () => {
  it("finds a crossing and caches the source's signature", () => {
    const source = crossingTriangles();
    const first = sourceCrossingSummary(source);
    expect(first.count).toBe(1);
    expect(first.cells.size).toBeGreaterThan(0);
    expect(first.overflowed).toBe(false);
    expect(sourceCrossingSummary(source)).toBe(first);
  });

  it('treats a result that keeps the source crossing as inherited', () => {
    const source = crossingTriangles();
    const result = crossingTriangles();
    expect(classifyCrossings(source, result)).toMatchObject({
      total: 1,
      inherited: 1,
      introduced: 0,
      sourceCount: 1,
    });
  });

  it('ignores a point inside the source pair\'s old bounding box but off its intersection segment', () => {
    // A slanted 10 mm triangle and a vertical one cross only near y <= 0, while
    // their box overlap also covers y/z up to 5. The old box-cell signature marked
    // that whole box; the actual intersection segment must not.
    const source: MeshData = {
      positions: new Float32Array([
        0, 0, 0, 10, 0, 10, 0, 10, 10,
        5, -5, -5, 5, 5, -5, 5, 0, 10,
      ]),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    };
    const summary = sourceCrossingSummary(source);
    expect(summary.count).toBe(1);
    const key = (x: number, y: number, z: number) =>
      `${Math.floor(x / summary.cellSize)},${Math.floor(y / summary.cellSize)},${Math.floor(z / summary.cellSize)}`;
    expect(summary.cells.has(key(5, 4, 4))).toBe(false);
  });

  it('does not widen a long thin coplanar overlap to one centroid cell', () => {
    const base = [
      -1, -1, 0, 101, -1, 0, 50, 10, 0,
    ];
    const source: MeshData = {
      positions: new Float32Array([...base, 40, 0, 0, 60, 0, 0, 50, 0.02, 0]),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    };
    // The same thin overlap widened from x=40..60 to x=0..100: same centroid,
    // a much larger crossing region. It must not be inherited from the old box.
    const wider: MeshData = {
      positions: new Float32Array([...base, 0, 0, 0, 100, 0, 0, 50, 0.02, 0]),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
    };
    expect(classifyCrossings(source, wider)).toMatchObject({
      total: 1,
      inherited: 0,
      introduced: 1,
      sourceCount: 1,
    });

    // The same thin overlap retriangulated into two halves stays inherited.
    const split: MeshData = {
      positions: new Float32Array([
        ...base,
        40, 0, 0, 50, 0, 0, 50, 0.02, 0,
        50, 0, 0, 60, 0, 0, 50, 0.02, 0,
      ]),
      indices: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]),
    };
    expect(classifyCrossings(source, split)).toMatchObject({
      total: 2,
      inherited: 2,
      introduced: 0,
    });
  });

  it('finds the segment of a shared-corner crossing away from the shared vertex', () => {
    const source: MeshData = {
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0.2, 0.2, -1, 0.2, 0.2, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 3, 4]),
    };
    expect(classifyCrossings(source, source)).toMatchObject({
      total: 1,
      inherited: 1,
      introduced: 0,
      sourceCount: 1,
    });
  });

  it('classifies translated (negative-coordinate) crossings the same way', () => {
    const source = crossingTriangles(-20, -30, -40);
    const result = crossingTriangles(-20, -30, -40);
    expect(classifyCrossings(source, result)).toMatchObject({
      total: 1,
      inherited: 1,
      introduced: 0,
      sourceCount: 1,
    });
  });

  it('treats a crossing in a clean source as introduced', () => {
    const source = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) };
    const result = crossingTriangles();
    expect(classifyCrossings(source, result)).toMatchObject({
      total: 1,
      inherited: 0,
      introduced: 1,
      sourceCount: 0,
    });
  });

  it('counts a crossing the operation adds beside an inherited one', () => {
    const source = crossingTriangles();
    const result = concat(crossingTriangles(), crossingTriangles(100, 0, 0));
    const introduced: number[] = [];
    const classified = classifyCrossings(source, result, (a, b) => introduced.push(a, b));
    expect(classified.total).toBe(2);
    expect(classified.inherited).toBe(1);
    expect(classified.introduced).toBe(1);
    expect(introduced.length).toBe(2);
    expect(Math.min(...introduced)).toBeGreaterThanOrEqual(2);
  });

  it('reports no crossings for a clean result, without requiring a source signature', () => {
    const source = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) };
    const result = { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) };
    expect(classifyCrossings(source, result)).toMatchObject({
      total: 0,
      inherited: 0,
      introduced: 0,
      sourceCount: 0,
    });
  });
});
