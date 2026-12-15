import type { MeshData } from '../types';
import { countSelfIntersections } from './selfIntersection';

/**
 * Self-intersections that a repaired source mesh already has, and whether a
 * bevel result's crossings are all in those same places.
 *
 * The bevel kernel and the export gate refuse a result that crosses itself, but
 * an input file can already cross itself before Bevel Studio opens it (an
 * assembly exported without a union, overlapping panels, or a folded surface).
 * Beveling edges elsewhere does not fix that and must not block the export:
 * the input's own crossings are kept as a warning, while any crossing the bevel
 * adds is still a defect and blocks.
 *
 * A crossing is located by its actual triangle-triangle intersection: a line
 * segment where the surfaces pass through each other, or the overlapping area
 * when the pair is coplanar. Cells on a grid about 1/200 of the mesh diagonal
 * are marked along that segment or over that polygon. A result pair counts as
 * inherited when every cell of its own crossing region lies in or next to a
 * source crossing cell (one cell of tolerance for a slightly different
 * triangulation and rounding). A pair that merely sits inside the source
 * triangles' bounding box does not count.
 *
 * `countSelfIntersections` is only called for meshes that have crossings (or to
 * find out that they do not); the source signature is cached per mesh, so later
 * previews/exports pay nothing for the same open file.
 */

type Vec3 = [number, number, number];

export interface SourceCrossingSummary {
  /** crossing triangle pairs in the source mesh */
  count: number;
  /** grid cell size in mm, 1/200 of the mesh diagonal */
  cellSize: number;
  /** cells containing the source's actual crossing segments or overlap polygons */
  cells: Set<string>;
  /** the region test had to give up (pathological triangles): block rather than guess */
  overflowed: boolean;
}

/** Above this many cells per crossing pair the signature stops rather than loop forever. */
const MAX_CELLS_PER_PAIR = 262_144;
/** Above this many cells in a source signature the grid is too fragmented to trust cheaply. */
const MAX_SOURCE_CELLS = 1_000_000;
/** A corner this close to the other triangle's plane makes the pair coplanar. */
const CONTACT_EPS = 1e-3;
const GEOM_EPS = 1e-9;

const summaries = new WeakMap<MeshData, SourceCrossingSummary>();

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}
function triangleOf(mesh: MeshData, t: number): [Vec3, Vec3, Vec3] {
  const p = mesh.positions;
  const idx = mesh.indices;
  const v = (k: number): Vec3 => {
    const i = idx[t * 3 + k] * 3;
    return [p[i], p[i + 1], p[i + 2]];
  };
  return [v(0), v(1), v(2)];
}
function normalOf(t: [Vec3, Vec3, Vec3]): Vec3 | null {
  const n = cross(sub(t[1], t[0]), sub(t[2], t[0]));
  const l = length(n);
  return l > 1e-14 ? [n[0] / l, n[1] / l, n[2] / l] : null;
}
function planeDistance(p: Vec3, origin: Vec3, normal: Vec3): number {
  return dot(sub(p, origin), normal);
}

/** Grid step based on referenced mesh triangles only (unused outliers do not count). */
function cellSizeOf(mesh: MeshData): number {
  const p = mesh.positions;
  const idx = mesh.indices;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i] * 3;
    const x = p[v], y = p[v + 1], z = p[v + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const diagonal = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ);
  return Number.isFinite(diagonal) && diagonal > 0 ? Math.max(diagonal / 200, 1e-6) : 1;
}

type CrossingRegion =
  | { kind: 'segment'; a: Vec3; b: Vec3 }
  | {
      kind: 'area';
      polygon: number[][];
      /** the axis left out of the 2-D projection (0=x, 1=y, 2=z) */
      drop: number;
      planePoint: Vec3;
      normal: Vec3;
    };

function project(p: Vec3, drop: number): number[] {
  return drop === 0 ? [p[1], p[2]] : drop === 1 ? [p[0], p[2]] : [p[0], p[1]];
}

function signedArea(poly: number[][]): number {
  let twice = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i];
    const q = poly[(i + 1) % poly.length];
    twice += p[0] * q[1] - q[0] * p[1];
  }
  return twice / 2;
}

/** The convex polygon where two coplanar triangles overlap (Sutherland–Hodgman). */
function overlapPolygon(subject: number[][], clip: number[][]): number[][] {
  const ccw = (poly: number[][]): number[][] => (signedArea(poly) >= 0 ? poly : [...poly].reverse());
  let poly = ccw(subject);
  const c = ccw(clip);
  for (let k = 0; k < c.length && poly.length > 0; k++) {
    const a = c[k];
    const b = c[(k + 1) % c.length];
    const side = (p: number[]): number => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    const next: number[][] = [];
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      const sp = side(p);
      const sq = side(q);
      if (sp >= -GEOM_EPS) next.push(p);
      if (sp >= -GEOM_EPS !== sq >= -GEOM_EPS) {
        const t = sp / (sp - sq);
        next.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
      }
    }
    poly = next;
  }
  return poly;
}

/** Points where a triangle meets a plane (endpoints on the plane included). */
function trianglePlanePoints(t: [Vec3, Vec3, Vec3], origin: Vec3, normal: Vec3): Vec3[] {
  const points: Vec3[] = [];
  const d = t.map((p) => planeDistance(p, origin, normal));
  for (let k = 0; k < 3; k++) {
    const n = (k + 1) % 3;
    const dk = d[k];
    const dn = d[n];
    if (Math.abs(dk) <= CONTACT_EPS) points.push(t[k]);
    if (dk > CONTACT_EPS && dn < -CONTACT_EPS) {
      const s = dk / (dk - dn);
      points.push([
        t[k][0] + s * (t[n][0] - t[k][0]),
        t[k][1] + s * (t[n][1] - t[k][1]),
        t[k][2] + s * (t[n][2] - t[k][2]),
      ]);
    } else if (dk < -CONTACT_EPS && dn > CONTACT_EPS) {
      const s = dk / (dk - dn);
      points.push([
        t[k][0] + s * (t[n][0] - t[k][0]),
        t[k][1] + s * (t[n][1] - t[k][1]),
        t[k][2] + s * (t[n][2] - t[k][2]),
      ]);
    }
  }
  return points;
}

/** The actual place two triangles cross, or null when it cannot be resolved. */
function crossingRegion(mesh: MeshData, a: number, b: number): CrossingRegion | null {
  const A = triangleOf(mesh, a);
  const B = triangleOf(mesh, b);
  const nA = normalOf(A);
  const nB = normalOf(B);
  if (!nA || !nB) return null;
  const dA = B.map((p) => planeDistance(p, A[0], nA));
  const dB = A.map((p) => planeDistance(p, B[0], nB));
  const coplanar =
    dA.every((d) => Math.abs(d) <= CONTACT_EPS) &&
    dB.every((d) => Math.abs(d) <= CONTACT_EPS);
  if (coplanar) {
    const ax = Math.abs(nA[0]), ay = Math.abs(nA[1]), az = Math.abs(nA[2]);
    const drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
    const polygon = overlapPolygon(A.map((p) => project(p, drop)), B.map((p) => project(p, drop)));
    if (polygon.length < 3) return null;
    return { kind: 'area', polygon, drop, planePoint: A[0], normal: nA };
  }

  const direction = cross(nA, nB);
  const directionLength = length(direction);
  if (directionLength < 1e-10) return null;
  const along: Vec3 = [
    direction[0] / directionLength,
    direction[1] / directionLength,
    direction[2] / directionLength,
  ];
  const onB = trianglePlanePoints(A, B[0], nB);
  const onA = trianglePlanePoints(B, A[0], nA);
  if (onB.length < 2 || onA.length < 2) return null;
  const origin = onB[0];
  const param = (p: Vec3): number => dot(sub(p, origin), along);
  const aParams = onB.map(param);
  const bParams = onA.map(param);
  const loA = Math.min(...aParams), hiA = Math.max(...aParams);
  const loB = Math.min(...bParams), hiB = Math.max(...bParams);
  const lo = Math.max(loA, loB);
  const hi = Math.min(hiA, hiB);
  if (hi < lo - GEOM_EPS) return null;
  const point = (t: number): Vec3 => [
    origin[0] + along[0] * t,
    origin[1] + along[1] * t,
    origin[2] + along[2] * t,
  ];
  return { kind: 'segment', a: point(lo), b: point(hi) };
}

function keyOfCell(x: number, y: number, z: number, cellSize: number): string {
  return `${Math.floor(x / cellSize)},${Math.floor(y / cellSize)},${Math.floor(z / cellSize)}`;
}

/**
 * Visit every grid cell of a crossing's actual segment or overlap polygon.
 * Returns false when the pair spans more cells than the guard allows; callers
 * treat that conservatively.
 */
function forEachCrossingCell(
  mesh: MeshData,
  a: number,
  b: number,
  cellSize: number,
  visit: (key: string, x: number, y: number, z: number) => boolean,
): boolean {
  const region = crossingRegion(mesh, a, b);
  if (!region) return false;
  if (region.kind === 'segment') {
    const length = Math.hypot(
      region.b[0] - region.a[0],
      region.b[1] - region.a[1],
      region.b[2] - region.a[2],
    );
    const steps = Math.max(1, Math.ceil(length / Math.max(cellSize * 0.5, 1e-9)));
    if (steps > MAX_CELLS_PER_PAIR) return false;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = region.a[0] + (region.b[0] - region.a[0]) * t;
      const y = region.a[1] + (region.b[1] - region.a[1]) * t;
      const z = region.a[2] + (region.b[2] - region.a[2]) * t;
      if (!visit(keyOfCell(x, y, z, cellSize), x, y, z)) return true;
    }
    return true;
  }

  const { polygon, drop, planePoint, normal } = region;
  const uAxis = drop === 0 ? 1 : 0;
  const vAxis = drop === 2 ? 1 : 2;
  const denominator = normal[drop];
  if (!(Math.abs(denominator) > 1e-14)) return false;
  const lift = (u: number, v: number): Vec3 => {
    const point: Vec3 = [0, 0, 0];
    point[uAxis] = u;
    point[vAxis] = v;
    point[drop] =
      planePoint[drop] -
      (normal[uAxis] * (u - planePoint[uAxis]) + normal[vAxis] * (v - planePoint[vAxis])) /
        denominator;
    return point;
  };
  let marked = false;
  const mark = (u: number, v: number): boolean => {
    const point = lift(u, v);
    marked = true;
    return visit(keyOfCell(point[0], point[1], point[2], cellSize), point[0], point[1], point[2]);
  };

  // Mark the polygon's boundary by sampling each edge much finer than a cell.
  // This is what keeps a long thin overlap (narrower than one cell) visible to
  // the classifier instead of collapsing it to a single centroid cell.
  for (let k = 0; k < polygon.length; k++) {
    const p = polygon[k];
    const q = polygon[(k + 1) % polygon.length];
    const steps = Math.max(
      1,
      Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / Math.max(cellSize * 0.25, 1e-9)),
    );
    if (steps > MAX_CELLS_PER_PAIR) return false;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (!mark(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t)) return true;
    }
  }

  // Fill the interior for a polygon thick enough to have cells whose centers are
  // inside; a thin one is already covered by its boundary supercover above.
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const [u, v] of polygon) {
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const u0 = Math.floor(minU / cellSize), u1 = Math.floor(maxU / cellSize);
  const v0 = Math.floor(minV / cellSize), v1 = Math.floor(maxV / cellSize);
  const nu = u1 - u0 + 1, nv = v1 - v0 + 1;
  if (nu <= 0 || nv <= 0 || nu * nv > MAX_CELLS_PER_PAIR) return false;
  const inside = (u: number, v: number): boolean => {
    let sign = 0;
    for (let k = 0; k < polygon.length; k++) {
      const p = polygon[k];
      const q = polygon[(k + 1) % polygon.length];
      const side = (q[0] - p[0]) * (v - p[1]) - (q[1] - p[1]) * (u - p[0]);
      if (Math.abs(side) <= GEOM_EPS) continue;
      if (sign === 0) sign = side > 0 ? 1 : -1;
      else if ((side > 0 ? 1 : -1) !== sign) return false;
    }
    return true;
  };
  for (let iu = u0; iu <= u1; iu++) {
    for (let iv = v0; iv <= v1; iv++) {
      const u = (iu + 0.5) * cellSize;
      const v = (iv + 0.5) * cellSize;
      if (inside(u, v) && !mark(u, v)) return true;
    }
  }
  if (!marked) {
    // a crossing smaller than a cell still has to mark the cell it is in
    const u = polygon.reduce((sum, p) => sum + p[0], 0) / polygon.length;
    const v = polygon.reduce((sum, p) => sum + p[1], 0) / polygon.length;
    return mark(u, v);
  }
  return true;
}

/** The source mesh's self-crossing signature, computed once per mesh and cached. */
export function sourceCrossingSummary(mesh: MeshData): SourceCrossingSummary {
  const cached = summaries.get(mesh);
  if (cached) return cached;
  const cellSize = cellSizeOf(mesh);
  const cells = new Set<string>();
  let count = 0;
  let overflowed = false;
  countSelfIntersections(mesh, (a, b) => {
    count++;
    if (overflowed) return;
    const ok = forEachCrossingCell(mesh, a, b, cellSize, (key) => {
      cells.add(key);
      if (cells.size > MAX_SOURCE_CELLS) {
        overflowed = true;
        return false;
      }
      return true;
    });
    if (!ok) overflowed = true;
  });
  const summary = { count, cellSize, cells, overflowed };
  summaries.set(mesh, summary);
  return summary;
}

export interface CrossingClassification {
  /** crossing triangle pairs in the result mesh */
  total: number;
  /** pairs already present in the source mesh (same crossing region on the grid) */
  inherited: number;
  /** pairs the bevel added (not covered by source crossing cells) */
  introduced: number;
  /** crossing triangle pairs in the source mesh; 0 without a signature (clean result short-circuit) */
  sourceCount: number;
}

/** Whether every cell of a result crossing region lies in or next to a source crossing cell. */
function pairIsInherited(
  result: MeshData,
  a: number,
  b: number,
  source: SourceCrossingSummary,
): boolean {
  if (source.overflowed) return false;
  let covered = true;
  const ok = forEachCrossingCell(result, a, b, source.cellSize, (_key, x, y, z) => {
    let near = false;
    const cx = Math.floor(x / source.cellSize);
    const cy = Math.floor(y / source.cellSize);
    const cz = Math.floor(z / source.cellSize);
    for (let dx = -1; dx <= 1 && !near; dx++) {
      for (let dy = -1; dy <= 1 && !near; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (source.cells.has(`${cx + dx},${cy + dy},${cz + dz}`)) {
            near = true;
            break;
          }
        }
      }
    }
    if (!near) {
      covered = false;
      return false;
    }
    return true;
  });
  return ok && covered;
}

/**
 * Split `result`'s self-intersecting triangle pairs into those already in the
 * source mesh and those the operation added. `onIntroduced` visits each new
 * pair, for callers that want to know where the bevel's own crossings are.
 *
 * A clean result returns at once, before the source signature is built; in that
 * case `sourceCount` is 0 because no source classification was needed.
 */
export function classifyCrossings(
  source: MeshData,
  result: MeshData,
  onIntroduced?: (a: number, b: number) => void,
): CrossingClassification {
  const pairIds: number[] = [];
  countSelfIntersections(result, (a, b) => {
    pairIds.push(a, b);
  });
  const total = pairIds.length / 2;
  if (total === 0) return { total: 0, inherited: 0, introduced: 0, sourceCount: 0 };
  const summary = sourceCrossingSummary(source);
  let introduced = 0;
  for (let i = 0; i < pairIds.length; i += 2) {
    const a = pairIds[i];
    const b = pairIds[i + 1];
    if (summary.count === 0 || !pairIsInherited(result, a, b, summary)) {
      introduced++;
      onIntroduced?.(a, b);
    }
  }
  return {
    total,
    inherited: total - introduced,
    introduced,
    sourceCount: summary.count,
  };
}
