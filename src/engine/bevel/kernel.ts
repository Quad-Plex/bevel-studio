/**
 * Bevel kernel — rolling-ball bevels as sweep solids and a Manifold boolean.
 *
 * The kernel is synchronous after `initKernel()`; the worker owns scheduling.
 * `bevelMesh` takes the repaired base mesh, the selected canonical edge ids
 * and the shared parameters.
 *
 * Pipeline:
 *   1. topology, base Manifold and (when clamping) a triangle BVH are built
 *      once per MeshData and cached by identity
 *   2. `planBevel` (plan.ts) turns the selection into sweeps with trim planes
 *      and vertex blends: irregularities below the micro length are bridged,
 *      widths are limited by real geometry (wall thickness, gaps), chain
 *      joints are mitred, fully selected corners get a rolling-ball blend
 *   3. concave sweeps/blends (inside fillets) are unioned with the base, then
 *      the convex ones are unioned and subtracted
 *   4. zero-volume fragments are dropped, the result is welded at 1e-3 mm and
 *      validated; on failure it is retried with the arcs pulled in by 1e-4 mm, then 2e-3 mm
 *
 * Units are millimetres. Nothing is rescaled or recentred.
 */
import Module from 'manifold-3d';
import type { ErrorStatus, Manifold, ManifoldToplevel } from 'manifold-3d';
import { computeBasicMeta } from '../meta';
import type { BevelParams, BevelResult, MeshData, MeshWarning, Vec3 } from '../types';
import { buildBvh, type TriangleBvh } from './bvh';
import { BAND, linkChains, planBevel, type PlannedSweep, type PlannedWrap } from './plan';
import {
  classifyCrossings,
  sourceCrossingSummary,
  type CrossingClassification,
} from './inheritedCrossings';
import { countInsideFacingFast } from './insideFacing';
import { stitchSteps } from './stitch';
import { cleanSlivers, SLIVER_ALTITUDE } from './slivers';
import {
  add,
  buildChainSweep,
  canalCutter,
  buildVertexBlend,
  buildWrap,
  cross,
  dot,
  footprintFactor,
  keepBelow,
  len,
  sectionRing,
  sub,
  unit,
  type SweepSpec,
} from './sweep';
import { buildTopology, type MeshTopology } from './topology';

const KERNEL_NAME = 'manifold-3d 3.5.5';
const WELD_TOLERANCE = 1e-3;
/** Arc insets (mm) tried, in turn, when a result has crossings or is not watertight. */
const RETRY_INSETS = [1e-4, 2e-3];
/** Angle at which a cutter's band feet lean along the faces (see `section` in sweep.ts). */
const LEAD_TILT = (20 * Math.PI) / 180;
/**
 * faceID stamped on every base triangle. Manifold keeps faceIDs through
 * booleans, so a triangle that still carries this value after the subtract is
 * untouched base surface; everything else was created by a cut solid.
 */
const BASE_FACE_ID = 0x7fffffff;

let wasm: ManifoldToplevel | null = null;
let loading: Promise<void> | null = null;

/** Load manifold-3d once. Safe to call repeatedly and concurrently. */
export async function initKernel(): Promise<void> {
  if (wasm) return;
  if (!loading) {
    loading = Module()
      .then((instance) => {
        instance.setup();
        wasm = instance;
      })
      .catch((error: unknown) => {
        loading = null;
        throw error;
      });
  }
  await loading;
}

export function isKernelReady(): boolean {
  return wasm !== null;
}

function requireWasm(): ManifoldToplevel {
  if (!wasm) throw new Error('Bevel kernel is not initialised; await initKernel() first.');
  return wasm;
}

/** Diagnostic switches; production uses the defaults. */
export interface BevelKernelOptions {
  /**
   * 'auto' (default) fades the radius to zero at a genuine termination, where
   * no other selected sharp edge meets the vertex. 'none' keeps the full
   * radius to every endpoint; used by the kernel tests to pin the analytic
   * full-length volume.
   */
  taper?: 'auto' | 'none';
  /** Set false to disable corner spheres (diagnostics only). */
  corners?: boolean;
  /** Override the corner cut resolution (8..12; the sphere doubles it). */
  cornerSegments?: number;
  /** Receives every cutter solid as it is built (diagnostics only). */
  onCutter?: (label: string, solid: Manifold) => void;
  /**
   * Set false to report a result that still crosses itself after the retries
   * as it is, instead of trying the whole bevel a little narrower (the stress
   * harness measures the kernel without this safety net). Narrowing only the
   * edges near the crossings (`relieveCrossings`) is part of the kernel and
   * stays on.
   */
  narrowing?: boolean;
  /** Set false to skip the retries with the arcs pulled in (the narrower attempts do: they are only worth a clean first try). */
  retries?: boolean;
  /**
   * Apply `maxWidth` even with Auto-limit off. The narrower attempts need it: what
   * they narrow is the width each edge got, which the planner limits by itself
   * (room for corner blends, folds of a chain) whatever the Auto-limit setting.
   */
  capsAlways?: boolean;
  /** Set false to round the arc an inside fillet leaves on a face with a chain of facet sweeps, not a rolling ball (see CanalSpec in sweep.ts). */
  rimCanal?: boolean;
  /** Set false to keep the hairline steps between cutter surfaces (see stitch.ts); diagnostics only. */
  stitch?: boolean;
  /** Set false to keep the sliver triangles the cuts leave (see slivers.ts); diagnostics only. */
  slivers?: boolean;
}

/**
 * Results up to this many triangles are checked for crossing triangles and
 * inward-facing ones while the bevel is made (every attempt, so a defect can be
 * retried away). Above it the checks would dominate a live preview; the crossing
 * check, which is the one that gates export, runs again at export for any size
 * (see `crossingsChecked`).
 */
export const CHECK_MAX_TRIANGLES = 20_000;
/**
 * Above this many source triangles, a preview does not look for self-intersections
 * the input already has (the export still does, if its result comes out crossed).
 */
const SOURCE_CROSSING_WARN_MAX_TRIANGLES = 300_000;
/**
 * A shell the cuts leave that the part did not have is a loose fragment when it holds less than this
 * share of the cube of the width asked for (a cube of 0.46 widths on a side).
 */
const LOOSE_FRAGMENT = 0.1;

/**
 * The slivers of a result are only taken out of ones of up to this many triangles: it is a
 * matter of tidiness, and on a million triangles it cost four seconds of a live preview.
 */
const SLIVER_MAX_TRIANGLES = 60_000;
/**
 * Above that, a result is only searched for triangles of no area (a scan that costs nothing when there
 * are none), and those are taken out up to this many triangles.
 */
const DEGENERATE_MAX_TRIANGLES = 250_000;
/** A bevel narrower than this (mm) has its sliver limits scaled down with it (see `cleanSlivers`). */
const SLIVER_SCALE_WIDTH = 0.05;

/** How much narrower the whole bevel is tried when the full width still crosses itself. */
const NARROWER = [0.97, 0.6, 0.4, 0.2];
/**
 * A rolling-ball rim (see CanalSpec in sweep.ts) is only used on parts of up to this many
 * triangles. Its result is trusted only because it is checked for crossings and inward-facing
 * triangles, and those checks stop at CHECK_MAX_TRIANGLES; the rim adds a few thousand.
 */
const RIM_CANAL_MAX_TRIANGLES = 12_000;
/** The narrower attempts stop once they would take the whole bevel past this (a live preview must stay responsive). */
const NARROW_BUDGET_MS = 2500;

/**
 * `BevelResult` plus the validation facts the worker and inspector need.
 * Structurally assignable to `BevelResult`, so existing consumers are safe.
 */
export interface BevelKernelResult extends BevelResult {
  status: ErrorStatus;
  shells: number;
  volumeBefore: number;
  volumeAfter: number;
  manifold: boolean;
  /** Effective sweep radius at each selected edge's A/B endpoint. */
  endWidths?: Float32Array;
  /** 1 when that endpoint fades to zero (a termination, not a chain joint). */
  endTapers?: Uint8Array;
  /** vertex blends (rounded corners) in the result */
  corners?: number;
  /**
   * Whether `selfIntersections` was counted. It is not for a result above
   * CHECK_MAX_TRIANGLES (then it reads 0): the worker counts them at export.
   */
  crossingsChecked?: boolean;
  /** triangles whose front faces into the part (0 unless a membrane was left; not counted above CHECK_MAX_TRIANGLES) */
  insideFacing?: number;
  /** edges collapsed to close hairline steps between cutter surfaces (see stitch.ts) */
  stitched?: number;
  /** arcs an inside fillet leaves on a face it runs out through that are rounded by a rolling ball, not a chain of facet sweeps */
  rimArcs?: number;
}

// --- cached per-mesh topology and base solid --------------------------------

interface CachedMesh {
  topo: MeshTopology;
  bvh: TriangleBvh | null;
  base: Manifold;
  baseStatus: ErrorStatus;
  baseVolume: number;
  baseShells: number | null;
  /** the volume of each shell of the source, to tell a shell the part had from a fragment the cuts left */
  baseShellVolumes: number[] | null;
  /** the convex hull of the part (its bounding box when it has very many vertices), a hair larger */
  hull: Manifold | null;
}

const cache = new WeakMap<MeshData, CachedMesh>();

function topologyFor(mesh: MeshData): CachedMesh {
  const hit = cache.get(mesh);
  if (hit) return hit;
  const topo = buildTopology(mesh);
  const base = meshToManifold(mesh, BASE_FACE_ID);
  const baseStatus = safeStatus(base);
  const baseVolume = safeVolume(base);
  const entry: CachedMesh = { topo, bvh: null, base, baseStatus, baseVolume, baseShells: null, baseShellVolumes: null, hull: null };
  cache.set(mesh, entry);
  return entry;
}

/**
 * Drop what the kernel cached for `mesh` (its topology, BVH and the solids built
 * from it) and release the WASM memory behind them now. The worker calls this
 * when a new file replaces the open one: the base solid of a large part is
 * hundreds of megabytes, and waiting for the garbage collector to notice that the
 * old mesh is gone (it cannot see the WASM heap) let a few imports exhaust it.
 * The mesh stays usable; a later `bevelMesh` simply builds the cache again.
 */
export function releaseMesh(mesh: MeshData | null | undefined): void {
  if (!mesh) return;
  const entry = cache.get(mesh);
  if (!entry) return;
  cache.delete(mesh);
  free(entry.base);
  free(entry.hull);
}

function bvhFor(cached: CachedMesh, mesh: MeshData): TriangleBvh {
  if (!cached.bvh) cached.bvh = buildBvh(mesh);
  return cached.bvh;
}

/**
 * What an inside fillet may fill: material is only ever added in the concave
 * corners of the part, which lie inside its convex hull. A fill that ran on past
 * the end of its faces (twisted boxes meeting in a crack of 37°: 8 mm of
 * extension, a wedge reaching 0.4 mm below the part) is cut back to it.
 */
function hullFor(cached: CachedMesh, mesh: MeshData, instance: ManifoldToplevel): Manifold {
  if (cached.hull) return cached.hull;
  const p = mesh.positions;
  const n = p.length / 3;
  const c = [0, 0, 0];
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      c[k] += p[i * 3 + k] / n;
      lo[k] = Math.min(lo[k], p[i * 3 + k]);
      hi[k] = Math.max(hi[k], p[i * 3 + k]);
    }
  }
  const radius = Math.max(1e-6, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
  const grow = 1 + 1e-3 / radius;
  let hull: Manifold;
  if (n <= 20_000) {
    const points: Vec3[] = [];
    for (let i = 0; i < n; i++) points.push([p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]);
    const raw = instance.Manifold.hull(points);
    hull = raw.translate([-c[0], -c[1], -c[2]]).scale([grow, grow, grow]).translate([c[0], c[1], c[2]]);
    raw.delete();
  } else {
    const m = 1e-3;
    hull = instance.Manifold.cube([hi[0] - lo[0] + 2 * m, hi[1] - lo[1] + 2 * m, hi[2] - lo[2] + 2 * m], false).translate([lo[0] - m, lo[1] - m, lo[2] - m]);
  }
  cached.hull = hull;
  return hull;
}

function baseShells(cached: CachedMesh): number {
  if (cached.baseShells === null) {
    try {
      const parts = cached.base.decompose();
      cached.baseShells = parts.length;
      cached.baseShellVolumes = parts.map((part) => safeVolume(part));
      for (const part of parts) free(part);
    } catch {
      cached.baseShells = 1;
      cached.baseShellVolumes = [];
    }
  }
  return cached.baseShells;
}

/** The sliver cleanup of a result, with its limits scaled to the narrowest bevel (1 at 0.05 mm and up). */
interface Tidy {
  scale: number;
}

/**
 * Loose fragments of a result: shells of positive volume under `volume` that the source did not
 * have. A cutter that leaves a thin lamina of the part between two others, or a lump the cuts
 * have all but surrounded, leaves it floating (a twisted bar's helical creases, selected as
 * sharp edges: a few hundred lumps of a thousandth of a cubic millimetre, loose in the file).
 * The cuts meant to take that material off the part anyway.
 */
interface Debris {
  volume: number;
  /** the volumes of the source's shells; asked for only when a result has more than one shell */
  source: () => number[];
}

// --- helpers ----------------------------------------------------------------

function now(): number {
  return performance.now();
}

function clampInt(value: number, lo: number, hi: number): number {
  const n = Number.isFinite(value) ? Math.round(value) : lo;
  return Math.max(lo, Math.min(hi, n));
}

function formatMm(value: number): string {
  return value >= 0.1 ? value.toFixed(2) : value.toFixed(3);
}

function safeStatus(m: Manifold): ErrorStatus {
  try {
    return m.status();
  } catch {
    return 'NotManifold';
  }
}

/** The absolute volume (0 when it cannot be read): see `signedVolumeOf` for a cavity's wall. */
function safeVolume(m: Manifold): number {
  try {
    return Math.abs(m.volume());
  } catch {
    return 0;
  }
}

/** The volume with its sign: the wall of a cavity (a shell wound inward) is negative. */
function signedVolumeOf(m: Manifold): number {
  try {
    return m.volume();
  } catch {
    return 0;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- mesh <-> Manifold ------------------------------------------------------

/** Build a Manifold from an indexed triangle mesh. Throws if it is not one. */
export function meshToManifold(mesh: MeshData, faceId?: number): Manifold {
  const instance = requireWasm();
  const gl = new instance.Mesh({
    numProp: 3,
    vertProperties: mesh.positions,
    triVerts: mesh.indices,
    ...(faceId === undefined
      ? {}
      : { faceID: new Uint32Array(mesh.indices.length / 3).fill(faceId) }),
  });
  try {
    return new instance.Manifold(gl);
  } catch {
    // The Mesh wrapper is only the input; Manifold owns its own copy.
    throw new Error('The mesh could not be converted to a solid.');
  }
}

/**
 * Release a Manifold's WASM memory now. The JS wrappers are finalized by the
 * garbage collector, but it cannot see the WASM heap growing: a run of heavy
 * previews (many segments, large corners) fills the heap before the collector
 * gets around to it. Results are lazy CSG nodes holding their operands, so
 * freeing an operand's handle is safe.
 */
function free(manifold: Manifold | null | undefined): void {
  try {
    manifold?.delete();
  } catch {
    // already released
  }
}

/** Plain MeshData from a Manifold; drops any extra vertex properties. */
export function manifoldToMesh(manifold: Manifold): MeshData {
  return manifoldToMeshWithFaces(manifold).mesh;
}

/**
 * MeshData plus the per-triangle face IDs Manifold carried through the
 * boolean. `null` when the result has no attribution.
 */
function manifoldToMeshWithFaces(manifold: Manifold): {
  mesh: MeshData;
  faceIds: Uint32Array | null;
} {
  const out = manifold.getMesh();
  try {
    const np = out.numProp;
    const vertexCount = out.vertProperties.length / np;
    const positions = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i++) {
      positions[i * 3] = out.vertProperties[i * np];
      positions[i * 3 + 1] = out.vertProperties[i * np + 1];
      positions[i * 3 + 2] = out.vertProperties[i * np + 2];
    }
    const indices = new Uint32Array(out.triVerts);
    const triangles = indices.length / 3;
    const faceIds =
      out.faceID && out.faceID.length === triangles ? new Uint32Array(out.faceID) : null;
    return { mesh: { positions, indices }, faceIds };
  } finally {
    // getMesh() returns a WASM-backed Mesh that is never garbage collected.
    (out as unknown as { delete?: () => void }).delete?.();
  }
}

/** 1 for bevel-solid triangles, 0 for untouched base surface. */
function bevelMask(faceIds: Uint32Array | null, triangles: number): Uint8Array | undefined {
  if (!faceIds || faceIds.length !== triangles) return undefined;
  const mask = new Uint8Array(triangles);
  for (let i = 0; i < triangles; i++) mask[i] = faceIds[i] === BASE_FACE_ID ? 0 : 1;
  return mask;
}

/** Parts of this many triangles or fewer are looked at for overlapping shells; a larger one is left as it is. */
const MERGE_MAX_TRIANGLES = 300_000;

/**
 * Solids that overlap or touch, as one: a file that holds several shells which share
 * space (an assembly exported without a boolean union, a part and the block fitted into
 * it, two boxes stacked) is not one solid, and a bevel of the outline of such a pile
 * crosses itself wherever one shell's surface is inside another's. Returns the union as
 * a mesh and how many shells it took, or null when nothing needs merging: one shell,
 * shells that are apart, a cavity among them (the union would fill it in; those are
 * left as they are), or a mesh that is too large to be worth it.
 */
export function mergeShells(mesh: MeshData): { mesh: MeshData; merged: number } | null {
  if (!isKernelReady() || mesh.indices.length / 3 > MERGE_MAX_TRIANGLES) return null;
  const instance = requireWasm();
  let whole: Manifold | null = null;
  let parts: Manifold[] = [];
  let united: Manifold | null = null;
  try {
    whole = meshToManifold(mesh);
    if (safeStatus(whole) !== 'NoError') return null;
    parts = whole.decompose();
    if (parts.length < 2 || parts.some((part) => signedVolumeOf(part) <= 0)) return null;
    // shells whose boxes do not meet cannot share space: the common case of parts side by side
    const boxes = parts.map((part) => part.boundingBox());
    const meets = (a: (typeof boxes)[number], b: (typeof boxes)[number]) =>
      [0, 1, 2].every((k) => a.min[k] <= b.max[k] + 1e-6 && b.min[k] <= a.max[k] + 1e-6);
    let near = false;
    for (let i = 0; i < boxes.length && !near; i++) for (let j = i + 1; j < boxes.length; j++) if (meets(boxes[i], boxes[j])) near = true;
    if (!near) return null;
    united = instance.Manifold.union(parts);
    if (safeStatus(united) !== 'NoError') return null;
    const shells = united.decompose();
    const count = shells.length;
    for (const shell of shells) free(shell);
    // One shell or more per part and the same volume: they only touched at a point or an edge.
    const total = parts.reduce((sum, part) => sum + signedVolumeOf(part), 0);
    if (count >= parts.length && Math.abs(signedVolumeOf(united) - total) <= 1e-9 * total) return null;
    return { mesh: manifoldToMesh(united), merged: parts.length - count };
  } catch {
    return null;
  } finally {
    for (const part of parts) free(part);
    free(united);
    free(whole);
  }
}

/**
 * Binary STL, millimetres, in the mesh's own coordinate frame. No recentring,
 * no unit conversion. Normals are recomputed from the winding.
 */
export function meshToStl(mesh: MeshData): ArrayBuffer {
  const { positions: p, indices } = mesh;
  const triangles = indices.length / 3;
  const buffer = new ArrayBuffer(84 + triangles * 50);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  const header = 'Bevel Studio binary STL (mm)';
  for (let i = 0; i < header.length && i < 80; i++) bytes[i] = header.charCodeAt(i) & 0x7f;
  view.setUint32(80, triangles, true);

  let o = 84;
  for (let t = 0; t < triangles; t++) {
    const ia = indices[t * 3] * 3;
    const ib = indices[t * 3 + 1] * 3;
    const ic = indices[t * 3 + 2] * 3;
    const ax = p[ia];
    const ay = p[ia + 1];
    const az = p[ia + 2];
    const bx = p[ib];
    const by = p[ib + 1];
    const bz = p[ib + 2];
    const cx = p[ic];
    const cy = p[ic + 1];
    const cz = p[ic + 2];

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const wx = cx - ax;
    const wy = cy - ay;
    const wz = cz - az;
    let nx = uy * wz - uz * wy;
    let ny = uz * wx - ux * wz;
    let nz = ux * wy - uy * wx;
    const l = Math.hypot(nx, ny, nz);
    if (l > 0) {
      nx /= l;
      ny /= l;
      nz /= l;
    } else {
      nx = ny = nz = 0;
    }

    view.setFloat32(o, nx, true);
    view.setFloat32(o + 4, ny, true);
    view.setFloat32(o + 8, nz, true);
    o += 12;
    for (let k = 0; k < 3; k++) {
      const v = indices[t * 3 + k] * 3;
      view.setFloat32(o, p[v], true);
      view.setFloat32(o + 4, p[v + 1], true);
      view.setFloat32(o + 8, p[v + 2], true);
      o += 12;
    }
    view.setUint16(o, 0, true);
    o += 2;
  }
  return buffer;
}

/**
 * Merge vertices within `tolerance` mm. The 27-neighbour cell check means two
 * points that straddle a grid boundary still merge; the naive one-cell version
 * does not.
 */
export function weldMesh(positions: Float32Array, indices: Uint32Array, tolerance: number): MeshData {
  const inv = 1 / tolerance;
  const tol2 = tolerance * tolerance;
  const vertexCount = positions.length / 3;
  const outPos = new Float32Array(positions.length);
  const remap = new Uint32Array(vertexCount);
  let outCount = 0;

  // Occupied grid cells, in an open-addressing table over typed arrays (this runs
  // on every preview, over a result of up to a million triangles: a string key per
  // lookup, 27 lookups per vertex, was the largest cost of the whole cleanup).
  // `slots` holds a cell number + 1; each cell keeps its coordinates and the
  // vertices in it as a list in insertion order, so the first match in the same
  // scan order as before wins and the output does not change.
  let tableSize = 16;
  while (tableSize < vertexCount * 2) tableSize <<= 1;
  const mask = tableSize - 1;
  const slots = new Int32Array(tableSize);
  const cellX = new Float64Array(vertexCount);
  const cellY = new Float64Array(vertexCount);
  const cellZ = new Float64Array(vertexCount);
  const head = new Int32Array(vertexCount);
  const tail = new Int32Array(vertexCount);
  const next = new Int32Array(vertexCount).fill(-1);
  let cellCount = 0;

  const slotOf = (cx: number, cy: number, cz: number): number => {
    let h = Math.imul(cx | 0, 0x8da6b343) ^ Math.imul(cy | 0, 0xd8163841) ^ Math.imul(cz | 0, 0xcb1ab31f);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return (h ^ (h >>> 16)) & mask;
  };
  /** The cell at (cx, cy, cz), or -1 when no vertex is in it. */
  const findCell = (cx: number, cy: number, cz: number): number => {
    for (let slot = slotOf(cx, cy, cz); ; slot = (slot + 1) & mask) {
      const entry = slots[slot];
      if (entry === 0) return -1;
      const cell = entry - 1;
      if (cellX[cell] === cx && cellY[cell] === cy && cellZ[cell] === cz) return cell;
    }
  };

  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    const cx = Math.round(x * inv);
    const cy = Math.round(y * inv);
    const cz = Math.round(z * inv);
    let id = -1;
    for (let dx = -1; dx <= 1 && id < 0; dx++) {
      for (let dy = -1; dy <= 1 && id < 0; dy++) {
        for (let dz = -1; dz <= 1 && id < 0; dz++) {
          const cell = findCell(cx + dx, cy + dy, cz + dz);
          if (cell < 0) continue;
          for (let cand = head[cell]; cand >= 0; cand = next[cand]) {
            const ex = outPos[cand * 3] - x;
            const ey = outPos[cand * 3 + 1] - y;
            const ez = outPos[cand * 3 + 2] - z;
            if (ex * ex + ey * ey + ez * ez <= tol2) {
              id = cand;
              break;
            }
          }
        }
      }
    }
    if (id < 0) {
      id = outCount++;
      outPos[id * 3] = x;
      outPos[id * 3 + 1] = y;
      outPos[id * 3 + 2] = z;
      let cell = findCell(cx, cy, cz);
      if (cell < 0) {
        // (a non-finite coordinate never equals itself, so it gets a cell of its own)
        cell = cellCount++;
        cellX[cell] = cx;
        cellY[cell] = cy;
        cellZ[cell] = cz;
        head[cell] = id;
        tail[cell] = id;
        let slot = slotOf(cx, cy, cz);
        while (slots[slot] !== 0) slot = (slot + 1) & mask;
        slots[slot] = cell + 1;
      } else {
        next[tail[cell]] = id;
        tail[cell] = id;
      }
    }
    remap[i] = id;
  }

  const outIdx = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) outIdx[i] = remap[indices[i]];
  return { positions: outPos.slice(0, outCount * 3), indices: outIdx };
}


// --- boolean attempt bookkeeping -------------------------------------------

interface CleanupResult {
  manifold: Manifold;
  mesh: MeshData;
  /** per-triangle face IDs parallel to `mesh`, when attribution survived */
  faceIds: Uint32Array | null;
  status: ErrorStatus;
  shells: number;
  volume: number;
  droppedComponents: number;
  weldedVerts: number;
  /** edges collapsed to close hairline steps between cutter surfaces */
  stitched?: number;
  ok: boolean;
  /** self-intersecting triangle pairs of `mesh`, when the cleanup measured it and found none */
  crossings?: number;
  /** triangles of `mesh` whose front faces into the part, when the cleanup measured it */
  inside?: number;
}

interface Attempt extends CleanupResult {
  /** centroids of the triangles that cross, with `crossings` */
  crossingPoints?: Vec3[];
  /** what the crossing count found when it was split into inherited and introduced pairs */
  crossingInfo?: CrossingClassification;
  buildMs: number;
  booleanMs: number;
  failedSolids: number;
  failedCorners: number;
  error?: string;
}

/** Drop zero-volume fragments, weld at 1e-3 and rebuild the Manifold. */
function cleanup(baseMesh: MeshData, raw: Manifold, baseVolume: number, instance: ManifoldToplevel, stitchStep = 0, tidy: Tidy | null = { scale: 1 }, debris: Debris | null = null): CleanupResult {
  const parts = raw.decompose();
  // Every handle made here that the result does not carry is released when this
  // returns: they are WASM allocations the garbage collector cannot see.
  const result = cleanupParts(baseMesh, raw, parts, baseVolume, instance, stitchStep, tidy, debris);
  for (const part of parts) if (part !== result.manifold) free(part);
  return result;
}

function cleanupParts(
  baseMesh: MeshData,
  raw: Manifold,
  parts: Manifold[],
  baseVolume: number,
  instance: ManifoldToplevel,
  stitchStep: number,
  tidy: Tidy | null,
  debris: Debris | null,
): CleanupResult {
  const eps = Math.max(1e-9, Math.abs(baseVolume) * 1e-9);
  const keep: Manifold[] = [];
  const loose = (volume: number): boolean =>
    debris !== null &&
    parts.length > 1 &&
    volume > 0 &&
    volume < debris.volume &&
    !debris.source().some((own) => Math.abs(own - volume) <= 1e-4 * Math.max(own, volume) + 1e-9);
  for (const part of parts) {
    const volume = safeVolume(part);
    if (Math.abs(volume) > eps && !loose(volume)) keep.push(part);
  }

  let out: Manifold;
  let ownsOut = false;
  if (keep.length === 0) out = raw;
  else if (keep.length === 1) out = keep[0];
  else if (keep.some((part) => signedVolumeOf(part) < 0)) {
    // A cavity: its wall is a shell of negative volume, and the union of it with the
    // solid round it is that solid alone (`compose` reads a hollow part as its outer
    // shell too), so the void went with every bevel of a hollow part. The result as it
    // is keeps it. (Other results are united as before: that is not a no-op, and a
    // twisted box's result crossed itself without it.)
    out = raw;
  } else {
    out = instance.Manifold.union(keep);
    ownsOut = true;
  }

  // CSG leaves the exact input surface untouched; the weld below merges the
  // sub-micron T-junction vertices. A global `simplify()` was tried and
  // removed: it decimates
  // flat regions (1.08 M → 4 200 triangles) and is unit-dependent.
  const source = manifoldToMeshWithFaces(out);
  const welded = weldMesh(source.mesh.positions, source.mesh.indices, WELD_TOLERANCE);
  const weldedVerts = source.mesh.positions.length / 3 - welded.positions.length / 3;
  const shells = Math.max(1, keep.length || parts.length);
  // weldMesh only remaps vertex ids, so triangle order (and the parallel face
  // IDs) survive the weld and can be handed to the rebuilt Manifold.
  const weldedFaceIds =
    source.faceIds && source.faceIds.length === welded.indices.length / 3
      ? source.faceIds
      : null;

  let rebuilt: Manifold | null = null;
  try {
    const gl = new instance.Mesh({
      numProp: 3,
      vertProperties: welded.positions,
      triVerts: welded.indices,
      ...(weldedFaceIds ? { faceID: weldedFaceIds } : {}),
    });
    rebuilt = new instance.Manifold(gl);
  } catch {
    rebuilt = null;
  }

  if (rebuilt && safeStatus(rebuilt) === 'NoError') {
    let final = manifoldToMeshWithFaces(rebuilt);
    let stitched = 0;
    // Close the hairline steps between cutter surfaces (see stitch.ts). The result
    // must stay a valid solid whose volume moves by a few percent of what the bevel
    // changed at most, or the plain one is kept.
    if (stitchStep > 0 && final.faceIds) {
      const mask = bevelMask(final.faceIds, final.mesh.indices.length / 3);
      const closed = mask ? stitchSteps(final.mesh.positions, final.mesh.indices, mask, stitchStep) : null;
      if (closed) {
        const ids = new Uint32Array(closed.indices.length / 3);
        let n = 0;
        for (let t = 0; t < closed.keep.length; t++) if (closed.keep[t]) ids[n++] = final.faceIds[t];
        let trial: Manifold | null = null;
        try {
          trial = new instance.Manifold(
            new instance.Mesh({ numProp: 3, vertProperties: closed.positions, triVerts: closed.indices, faceID: ids }),
          );
        } catch {
          trial = null;
        }
        const volume = safeVolume(rebuilt);
        let accepted =
          trial !== null &&
          safeStatus(trial) === 'NoError' &&
          Math.abs(safeVolume(trial) - volume) <= Math.max(0.05 * Math.abs(baseVolume - volume), 1e-6 * volume);
        let stitchedMesh: ReturnType<typeof manifoldToMeshWithFaces> | null = null;
        if (accepted && trial) {
          stitchedMesh = manifoldToMeshWithFaces(trial);
          // It must not leave the result worse: a collapse can bring two surfaces
          // together enough to cross, or leave a triangle facing into the part. (The
          // same checks as on the result, which skip the very large ones.)
          const defects = (m: MeshData): number =>
            m.indices.length / 3 > CHECK_MAX_TRIANGLES
              ? 0
              : classifyCrossings(baseMesh, m).introduced + countInsideFacingFast(m);
          if (defects(stitchedMesh.mesh) > 0 && defects(stitchedMesh.mesh) > defects(final.mesh)) accepted = false;
        }
        if (accepted && trial && stitchedMesh) {
          free(rebuilt);
          rebuilt = trial;
          final = stitchedMesh;
          stitched = closed.collapsed;
        } else free(trial);
      }
    }
    // Flip and collapse the slivers the cuts left (see slivers.ts), on the same terms: still a
    // valid solid of the same volume, and no more crossings or inward-facing triangles.
    // what the cleanup measured of the mesh it returns (null: nothing, or the mesh changed since)
    let known: { crossings: number; inside: number } | null | undefined = null;
    if (tidy && final.mesh.indices.length / 3 <= DEGENERATE_MAX_TRIANGLES) {
      const mask = final.faceIds ? bevelMask(final.faceIds, final.mesh.indices.length / 3) ?? null : null;
      const large = final.mesh.indices.length / 3 > SLIVER_MAX_TRIANGLES;
      // The whole cleanup first. If it costs more volume than the bevel can spare (a collapse, or the
      // flips across the warped quads of a twisted part) or brings two surfaces together, it is tried
      // without the collapses, and then with only the merges and the nudges, which move nothing or
      // nanometres to a tenth of a micrometre: one bad collapse used to take the lot with it, the
      // zero-area triangles too.
      // the defects of a mesh (crossings and triangles facing in) are counted once and handed on
      const measure = (m: MeshData): { crossings: number; inside: number } =>
        m.indices.length / 3 > CHECK_MAX_TRIANGLES
          ? { crossings: 0, inside: 0 }
          : { crossings: classifyCrossings(baseMesh, m).introduced, inside: countInsideFacingFast(m) };
      let before: { crossings: number; inside: number } | null = null;
      for (const level of [2, 1, 0] as const) {
        const tidied = cleanSlivers(final.mesh.positions, final.mesh.indices, mask, large ? 2e-7 : SLIVER_ALTITUDE * tidy.scale, tidy.scale, level);
        // A null at one level can mean "nothing to do" or "the result still had a
        // triangle under the export area": try the lower levels, whose moves are
        // smaller, before giving up on the cleanup.
        if (!tidied) continue;
        let ids: Uint32Array | null = null;
        if (final.faceIds) {
          ids = new Uint32Array(tidied.indices.length / 3);
          let n = 0;
          for (let t = 0; t < tidied.keep.length; t++) if (tidied.keep[t]) ids[n++] = final.faceIds[t];
        }
        let trial: Manifold | null = null;
        try {
          trial = new instance.Manifold(
            new instance.Mesh({ numProp: 3, vertProperties: tidied.positions, triVerts: tidied.indices, ...(ids ? { faceID: ids } : {}) }),
          );
        } catch {
          trial = null;
        }
        const volume = safeVolume(rebuilt);
        let accepted =
          trial !== null &&
          safeStatus(trial) === 'NoError' &&
          Math.abs(safeVolume(trial) - volume) <= Math.max(0.02 * Math.abs(baseVolume - volume), 1e-6 * volume);
        let tidiedMesh: ReturnType<typeof manifoldToMeshWithFaces> | null = null;
        if (accepted && trial) {
          tidiedMesh = manifoldToMeshWithFaces(trial);
          // Flips and merges alone move nothing (the same corners are joined the other way), so only
          // the collapses and nudges, which move corners by nanometres to a tenth of a micrometre,
          // are checked for what they might cross.
          if (tidied.collapsed + tidied.nudged > 0) {
            const after = measure(tidiedMesh.mesh);
            if (after.crossings + after.inside > 0) {
              before ??= measure(final.mesh);
              if (after.crossings + after.inside > before.crossings + before.inside) accepted = false;
            }
            if (accepted) known = after;
          } else if (accepted) known = null;
        }
        if (accepted && trial && tidiedMesh) {
          free(rebuilt);
          rebuilt = trial;
          final = tidiedMesh;
          if (known === undefined) known = null;
          break;
        }
        known = undefined;
        free(trial);
      }
    }
    // The union of several shells is ours alone; a part is freed by `cleanup`.
    if (ownsOut) free(out);
    return {
      manifold: rebuilt,
      mesh: final.mesh,
      faceIds: final.faceIds,
      status: 'NoError',
      shells,
      volume: safeVolume(rebuilt),
      droppedComponents: parts.length - keep.length,
      weldedVerts,
      stitched,
      ok: true,
      // a count of crossings is handed on only when it is none: the attempt wants their places otherwise
      ...(known && known.crossings === 0 ? { crossings: 0 } : {}),
      ...(known ? { inside: known.inside } : {}),
    };
  }

  const status = rebuilt ? safeStatus(rebuilt) : 'NotManifold';
  free(rebuilt);
  return {
    manifold: out,
    mesh: source.mesh,
    faceIds: source.faceIds,
    status,
    shells,
    volume: safeVolume(out),
    droppedComponents: parts.length - keep.length,
    weldedVerts,
    ok: false,
  };
}

// --- public kernel ----------------------------------------------------------

/**
 * Bevel the selected edges: convex edges are rounded off, concave edges get
 * an inside fillet.
 *
 * @param mesh      repaired, outward-wound, immutable indexed mesh (mm)
 * @param edgeIds   canonical edge ids from `edgeOrder.ts`
 * @param params    shared bevel parameters; `clampOverlap` enables the
 *                  geometric width limit
 * @param maxWidth  optional explicit per-edge cap, indexed by edge id; applied
 *                  only with `clampOverlap`
 * @param options   diagnostics only; production uses the defaults
 */
export function bevelMesh(
  mesh: MeshData,
  edgeIds: Uint32Array,
  params: BevelParams,
  maxWidth?: Float32Array,
  options: BevelKernelOptions = {},
): BevelKernelResult {
  const started = now();
  const first = bevelOnce(mesh, edgeIds, params, maxWidth, options);
  if (first.manifold && first.selfIntersections === 0) return first;
  // Narrow the edges around the crossings only, the rest of the bevel keeping its width. This is part
  // of the kernel, not an offer to the user: `narrowing: false` is for the whole bevel.
  const relieved = relieveCrossings(mesh, edgeIds, params, maxWidth, options, first);
  if (relieved) return relieved;
  if (options.narrowing === false) return first;
  const attempt = now() - started;
  if (!(params.width > 0) || first.warnings.some((w) => w.code === 'bevel.boolean')) return first;
  // A corner that still crosses itself after the retries often does not at a
  // slightly different width (a rounding that grazes a crease just so). Offer
  // that instead of a result that cannot be exported.
  let top = 0;
  for (const e of edgeIds) top = Math.max(top, e);
  const narrower = (factor: number): BevelKernelResult | null => {
    const width = params.width * factor;
    // Auto-limit may already hold an edge below the requested width, so the
    // width the first pass applied is scaled too (0.98 is the factor the cap gets).
    const caps = new Float32Array(top + 1).fill(Infinity);
    if (maxWidth) for (let e = 0; e <= top && e < maxWidth.length; e++) if (Number.isFinite(maxWidth[e])) caps[e] = maxWidth[e];
    edgeIds.forEach((e, i) => {
      const applied = first.appliedWidth[i];
      if (applied > 0) caps[e] = Math.min(caps[e], (applied * factor) / 0.98);
    });
    const next = bevelOnce(mesh, edgeIds, { ...params, width }, caps, { ...options, retries: false, capsAlways: true });
    if (!next.manifold || (next.selfIntersections ?? 0) > 0 || next.warnings.some((w) => w.severity === 'error')) return null;
    // What the widest edge got: the plan holds edges below the request by itself
    // (room for corner blends, folds of a chain), so the request scaled is not it.
    let widest = 0;
    for (const w of next.appliedWidth) widest = Math.max(widest, w);
    next.warnings.push({
      code: 'bevel.narrowed',
      severity: 'info',
      message: `A corner crossed itself at ${formatMm(params.width)} mm, so the whole bevel is ${formatMm(Math.min(width, widest || width))} mm instead.`,
    });
    return next;
  };
  const affordable = () => now() - started + attempt <= NARROW_BUDGET_MS;
  // A small step first (the crossing often is not there at a slightly different
  // width), then bigger ones; once one works, one try between it and the last
  // that did not, so the width stays as close to the request as the budget allows.
  let failed = 1;
  for (const factor of NARROWER) {
    if (!affordable()) break;
    const next = narrower(factor);
    if (!next) {
      failed = factor;
      continue;
    }
    const mid = (failed + factor) / 2;
    if (failed - factor > 0.12 && affordable()) return narrower(mid) ?? next;
    return next;
  }
  return first;
}

/** How much of an edge's width is kept, round by round, when it lies near a crossing. */
const RELIEF_FACTORS = [0.7, 0.45, 0.25, 0.12];
/** The rounds after the first stop once they have taken this long (ms). */
const RELIEF_BUDGET_MS = 4000;
/** An edge is near a crossing when it comes within this many of its own widths of it. */
const RELIEF_REACH = 4;

/**
 * A result that crosses itself, made again with the selected edges near the crossings narrower. Two
 * convex edges that meet at 5° (a rod's end rim leaving the plate's edge it rests in) make strips
 * that overlap for a couple of millimetres, and the boolean leaves slivers that cross there; the
 * rest of the bevel does not need to give way for it. Each round takes the crossings of the last
 * result and caps the edges near them a little more; null when no round gives a sound result.
 */
function relieveCrossings(
  mesh: MeshData,
  edgeIds: Uint32Array,
  params: BevelParams,
  maxWidth: Float32Array | undefined,
  options: BevelKernelOptions,
  first: BevelKernelResult,
): BevelKernelResult | null {
  if (!(params.width > 0) || edgeIds.length === 0) return null;
  const started = now();
  if (first.warnings.some((w) => w.code === 'bevel.boolean') || first.mesh.indices.length / 3 > CHECK_MAX_TRIANGLES) return null;
  const topo = topologyFor(mesh).topo;
  const p = mesh.positions;
  let top = 0;
  for (const e of edgeIds) top = Math.max(top, e);
  const caps = new Float32Array(top + 1).fill(Infinity);
  if (maxWidth) for (let e = 0; e <= top && e < maxWidth.length; e++) if (Number.isFinite(maxWidth[e])) caps[e] = maxWidth[e];
  const narrowed = new Set<number>();
  let best: { result: BevelKernelResult; facing: number } | null = null;
  let current = first;
  for (const factor of RELIEF_FACTORS) {
    // counted from here, not from the first try: a result that crosses itself cannot be exported, and
    // the retries it went through first (up to a few seconds) are no reason to give it up; one round is always made
    if (current !== first && now() - started > RELIEF_BUDGET_MS) break;
    const m = current.mesh;
    const points: Vec3[] = [];
    const centre = (t: number): Vec3 => {
      const out: Vec3 = [0, 0, 0];
      for (let k = 0; k < 3; k++) for (let c = 0; c < 3; c++) out[c] += m.positions[m.indices[t * 3 + k] * 3 + c] / 3;
      return out;
    };
    classifyCrossings(mesh, m, (a, b) => {
      if (points.length < 400) points.push(centre(a), centre(b));
    });
    if (points.length === 0) break;
    let changed = false;
    edgeIds.forEach((e, i) => {
      const applied = current.appliedWidth[i];
      if (!(applied > 0)) return;
      const a = topo.v[e * 2] * 3;
      const b = topo.v[e * 2 + 1] * 3;
      const ab: Vec3 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
      const l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
      let near = Infinity;
      for (const q of points) {
        const t = l2 > 0 ? Math.max(0, Math.min(1, ((q[0] - p[a]) * ab[0] + (q[1] - p[a + 1]) * ab[1] + (q[2] - p[a + 2]) * ab[2]) / l2)) : 0;
        near = Math.min(near, Math.hypot(q[0] - p[a] - ab[0] * t, q[1] - p[a + 1] - ab[1] * t, q[2] - p[a + 2] - ab[2] * t));
      }
      if (!(near < RELIEF_REACH * applied)) return;
      const cap = (applied * factor) / 0.98;
      if (cap < caps[e]) {
        caps[e] = cap;
        narrowed.add(e);
        changed = true;
      }
    });
    if (!changed) break;
    const next = bevelOnce(mesh, edgeIds, params, caps, { ...options, retries: false, capsAlways: true });
    if (next.manifold && (next.selfIntersections ?? 0) === 0 && !next.warnings.some((w) => w.severity === 'error')) {
      // sound and crossing nothing; one with triangles facing into the part is kept only until a
      // round that has none (a later round narrows a little more)
      const facing = next.warnings.some((w) => w.code === 'bevel.insideFacing') ? 1 : 0;
      if (!best || facing < best.facing) {
        let least = Infinity;
        edgeIds.forEach((e, i) => {
          if (narrowed.has(e) && next.appliedWidth[i] > 0) least = Math.min(least, next.appliedWidth[i]);
        });
        next.warnings.push({
          code: 'bevel.narrowed',
          severity: 'info',
          message: `A corner crossed itself at ${formatMm(params.width)} mm, so ${narrowed.size} edge${narrowed.size === 1 ? '' : 's'} around it ${narrowed.size === 1 ? 'is' : 'are'} narrower${Number.isFinite(least) ? ` (down to ${formatMm(least)} mm)` : ''}; the rest of the bevel keeps its width.`,
        });
        best = { result: next, facing };
      }
      if (facing === 0) break;
      // still crossing nothing: the next round targets the triangles that face into the part
      continue;
    }
    if (!next.manifold || next.warnings.some((w) => w.code === 'bevel.boolean')) break;
    current = next;
  }
  return best ? best.result : null;
}

function bevelOnce(
  mesh: MeshData,
  edgeIds: Uint32Array,
  params: BevelParams,
  maxWidth?: Float32Array,
  options: BevelKernelOptions = {},
): BevelKernelResult {
  const started = now();
  const instance = requireWasm();
  const cached = topologyFor(mesh);
  const topo = cached.topo;
  const base = cached.base;
  const volumeBefore = cached.baseVolume;

  const warnings: MeshWarning[] = [];
  const requested = Number.isFinite(params.width) ? Math.max(0, params.width) : 0;
  const segments = clampInt(params.segments, 1, 12);
  const profile = Number.isFinite(params.profile) ? Math.max(0, Math.min(1, params.profile)) : 0.5;
  const wantCorners = options.corners !== false;
  const sphereSegments = clampInt(options.cornerSegments ?? segments * 4, 12, 48);

  if (!(requested > 1e-9)) {
    warnings.push({
      code: 'bevel.width',
      severity: 'warning',
      message: 'Width is zero; nothing was beveled.',
    });
    return emptyResult(mesh, cached, new Float32Array(edgeIds.length), warnings, started);
  }

  const bvh = params.clampOverlap ? bvhFor(cached, mesh) : null;
  const rimCanal = options.rimCanal !== false && mesh.indices.length / 3 <= RIM_CANAL_MAX_TRIANGLES;
  const plan = planBevel(
    mesh,
    topo,
    edgeIds,
    params,
    requested,
    bvh,
    options.taper ?? 'auto',
    params.clampOverlap || options.capsAlways ? maxWidth : undefined,
    rimCanal,
  );
  if (!wantCorners) plan.blends.length = 0;
  const { appliedWidth } = plan;
  // the narrowest bevel there is: the cleanup's limits shrink with it, below 0.05 mm
  let narrowest = requested;
  for (const w of appliedWidth) if (w > 1e-9 && w < narrowest) narrowest = w;
  const sliverScale = Math.max(0.02, Math.min(1, narrowest / SLIVER_SCALE_WIDTH));
  let chains = linkChains(plan.sweeps);

  const concaveCount = plan.sweeps.filter((s) => s.concave).length;
  if (concaveCount > 0) {
    warnings.push({
      code: 'bevel.fillet',
      severity: 'info',
      message: `Added inside fillets on ${concaveCount} concave edge${concaveCount === 1 ? '' : 's'}.`,
    });
  }
  if (plan.unusable > 0) {
    warnings.push({
      code: 'bevel.unusable',
      severity: 'warning',
      message: `Skipped ${plan.unusable} edge${plan.unusable === 1 ? '' : 's'} that ${plan.unusable === 1 ? 'is' : 'are'} flat or not two-sided.`,
    });
  }
  if (plan.narrow > 0) {
    warnings.push({
      code: 'bevel.narrow',
      severity: 'warning',
      message: `Skipped ${plan.narrow} edge${plan.narrow === 1 ? '' : 's'} with no room at the requested width.`,
    });
  }
  if (plan.micro > 0) {
    warnings.push({
      code: 'bevel.short',
      severity: 'info',
      message: `Bridged ${plan.micro} edge${plan.micro === 1 ? '' : 's'} shorter than ${formatMm(plan.microLength)} mm; the bevel runs across ${plan.micro === 1 ? 'it' : 'them'}.`,
    });
  }

  let clampedEdges = 0;
  let narrowestClamp = Infinity;
  for (let i = 0; i < appliedWidth.length; i++) {
    const w = appliedWidth[i];
    if (w > 0 && w < requested - 1e-6) {
      clampedEdges++;
      if (w < narrowestClamp) narrowestClamp = w;
    }
  }
  if (clampedEdges > 0) {
    warnings.push({
      code: 'bevel.clamped',
      severity: 'info',
      message: `Width limited by the surrounding geometry on ${clampedEdges} edge${clampedEdges === 1 ? '' : 's'}; the narrowest is ${formatMm(narrowestClamp)} mm.`,
    });
  }
  if (plan.mixedNodes > 0) {
    warnings.push({
      code: 'bevel.mixedCorner',
      severity: 'info',
      message:
        `${plan.mixedNodes} corner${plan.mixedNodes === 1 ? '' : 's'} mix outside and inside bevels; they are mitred, not blended.` +
        (plan.saddleNodes > 0
          ? ` At ${plan.saddleNodes === plan.mixedNodes ? (plan.saddleNodes === 1 ? 'it' : 'all of them') : `${plan.saddleNodes} of them`} the inside fillets fade out short of the vertex.`
          : ''),
    });
  }

  if (plan.sweeps.length === 0) {
    return emptyResult(mesh, cached, appliedWidth, warnings, started);
  }

  // The tallest step between two cutter surfaces that is closed in the result
  // (see stitch.ts): a few hundredths of a millimetre, in proportion to the width.
  let widestApplied = 0;
  for (const w of appliedWidth) widestApplied = Math.max(widestApplied, w);
  const stitchStep = options.stitch === false ? 0 : Math.min(0.1, 0.04 * widestApplied);

  // The feet of the cutters lean along the faces; the first retry gives that up.
  let lead = LEAD_TILT;
  // Chains (by their edge ids) whose feet do not lean, when only they gave trouble.
  const leanOff = new Set<string>();
  const chainKey = (chain: PlannedSweep[]) => chain.map((sweep) => sweep.edge).join('>');
  // --- one boolean attempt -------------------------------------------------
  // Every attempt keeps its solid (the result's `genus` is read off the chosen one);
  // they are all released together before `bevelOnce` returns.
  const attempts: Attempt[] = [];
  const releaseAttempts = (): void => {
    for (const spent of attempts) if (spent.manifold !== base) free(spent.manifold);
    attempts.length = 0;
  };
  const attempt = (inset: number): Attempt => {
    const owned: Manifold[] = [];
    try {
      const made = attemptBody(inset, owned);
      attempts.push(made);
      return made;
    } finally {
      for (const m of owned) free(m);
    }
  };
  const attemptBody = (inset: number, owned: Manifold[]): Attempt => {
    const buildStart = now();
    const cutSolids: Manifold[] = [];
    const fillSolids: Manifold[] = [];
    const lateFills: Manifold[] = [];
    let failedSolids = 0;
    let failedCorners = 0;

    for (const chain of chains) {
      const solid = buildPlannedChain(chain, segments, profile, inset, chain[0].concave || leanOff.has(chainKey(chain)) ? 0 : lead);
      if (solid?.isEmpty()) {
        // trimmed away entirely (an edge shorter than the corner blends and walls
        // at its ends leave of it): it contributes nothing, which is not a failure
        free(solid);
        continue;
      }
      if (!solid) {
        failedSolids += chain.length;
        continue;
      }
      options.onCutter?.(`chain ${chain.map((s) => s.edge).join('>')}`, solid);
      (chain[0].concave ? fillSolids : cutSolids).push(solid);
    }

    for (const blend of plan.blends) {
      let solid: Manifold | null = null;
      try {
        solid =
          buildVertexBlend(
            instance,
            blend.planes,
            blend.point,
            blend.radius,
            blend.concave,
            sphereSegments,
            inset,
            BAND,
            segments,
          )?.solid ?? null;
      } catch {
        solid = null;
      }
      if (solid) {
        options.onCutter?.(`blend ${blend.node}`, solid);
        (blend.concave ? fillSolids : cutSolids).push(solid);
      } else failedCorners++;
    }

    // The rims round the arcs that inside fillets leave on the faces they run out
    // through at a slant: the steps of the cut-away part together, less the ball.
    for (const rimArc of plan.rimArcs) {
      let solid: Manifold | null = null;
      const temporaries: Manifold[] = [];
      try {
        const built = canalCutter({ ...rimArc, segments, profileShape: profile, band: BAND, inset });
        if (built) {
          const blocks: Manifold[] = [];
          for (const piece of built.pieces) {
            let block = instance.Manifold.cube([piece.size, piece.size, piece.size], true).translate(piece.centre);
            for (const plane of piece.planes) {
              const next = keepBelow(block, plane.n, plane.c);
              free(block);
              block = next;
            }
            blocks.push(block);
            temporaries.push(block);
          }
          const cut = instance.Manifold.union(blocks);
          temporaries.push(cut);
          const hulls = built.ball.map((points) => instance.Manifold.hull(points));
          temporaries.push(...hulls);
          const ball = instance.Manifold.union(hulls);
          temporaries.push(ball);
          solid = cut.subtract(ball);
        }
      } catch {
        solid = null;
      } finally {
        for (const temporary of temporaries) free(temporary);
      }
      if (solid && !solid.isEmpty()) {
        options.onCutter?.(`rim ${rimArc.node}`, solid);
        cutSolids.push(solid);
      } else {
        free(solid);
        failedCorners++;
      }
    }

    // Beveled rims that turn a reflex corner are carried round it by a revolved
    // section instead of meeting in a mitre.
    for (const wrap of plan.wraps) {
      const solid = buildPlannedWrap(wrap, segments, profile, inset, wrap.concave ? 0 : lead);
      if (solid) {
        options.onCutter?.(`wrap ${wrap.node}`, solid);
        // A fillet round an outside corner is added after the cuts: the rounding
        // of that corner edge removes the very corner the fillet fills.
        (wrap.concave ? lateFills : cutSolids).push(solid);
      } else failedCorners++;
    }

    const buildMs = now() - buildStart;
    const booleanStart = now();

    owned.push(...cutSolids, ...fillSolids, ...lateFills);
    const combine = (): Manifold => {
      // Inside fillets first, then the outside cuts.
      let working = base;
      if (fillSolids.length > 0) {
        const fill = fillSolids.length === 1 ? fillSolids[0] : instance.Manifold.union(fillSolids);
        if (fill !== fillSolids[0]) owned.push(fill);
        const inside = fill.intersect(hullFor(cached, mesh, instance));
        owned.push(inside);
        working = working.add(inside);
      }
      if (cutSolids.length > 0) {
        const cut = cutSolids.length === 1 ? cutSolids[0] : instance.Manifold.union(cutSolids);
        if (cut !== cutSolids[0]) owned.push(cut);
        const added = working;
        working = working.subtract(cut);
        if (added !== base) owned.push(added);
      }
      if (lateFills.length > 0) {
        const late = lateFills.length === 1 ? lateFills[0] : instance.Manifold.union(lateFills);
        if (late !== lateFills[0]) owned.push(late);
        const lateInside = late.intersect(hullFor(cached, mesh, instance));
        owned.push(lateInside);
        const cutDone = working;
        working = working.add(lateInside);
        if (cutDone !== base) owned.push(cutDone);
      }
      void working.numTri(); // force the deferred CSG tree inside the timed region
      return working;
    };
    let raw: Manifold;
    try {
      raw = combine();
      if (safeStatus(raw) !== 'NoError') {
        // One cutter that is not a valid solid (a trim at a degenerate angle can
        // leave non-finite vertices) fails the whole boolean. Leave it out and
        // try again, so the rest of the bevel still comes out.
        const bad = (list: Manifold[]) => list.filter((m) => safeStatus(m) !== 'NoError');
        const badCuts = bad(cutSolids);
        const badFills = bad(fillSolids);
        const badLate = bad(lateFills);
        if (badCuts.length + badFills.length + badLate.length > 0) {
          for (const m of badCuts) cutSolids.splice(cutSolids.indexOf(m), 1);
          for (const m of badFills) fillSolids.splice(fillSolids.indexOf(m), 1);
          for (const m of badLate) lateFills.splice(lateFills.indexOf(m), 1);
          failedSolids += badCuts.length + badFills.length + badLate.length;
          const failed = raw;
          raw = combine();
          if (failed !== base && failed !== raw) free(failed);
        }
      }
    } catch (error) {
      return {
        manifold: base,
        mesh,
        faceIds: null,
        status: cached.baseStatus,
        shells: baseShells(cached),
        volume: volumeBefore,
        droppedComponents: 0,
        weldedVerts: 0,
        buildMs,
        booleanMs: now() - booleanStart,
        failedSolids,
        failedCorners,
        ok: false,
        error: `boolean failed: ${errorMessage(error)}`,
      };
    }

    const rawStatus = safeStatus(raw);
    if (rawStatus !== 'NoError') {
      let rawMesh: MeshData;
      try {
        rawMesh = manifoldToMesh(raw);
      } catch {
        rawMesh = mesh;
      }
      return {
        manifold: raw,
        mesh: rawMesh,
        faceIds: null,
        status: rawStatus,
        shells: 1,
        volume: safeVolume(raw),
        droppedComponents: 0,
        weldedVerts: 0,
        buildMs,
        booleanMs: now() - booleanStart,
        failedSolids,
        failedCorners,
        ok: false,
        error: `boolean status ${rawStatus}`,
      };
    }

    let cleaned: CleanupResult;
    try {
      cleaned = cleanup(mesh, raw, volumeBefore, instance, stitchStep, options.slivers !== false ? { scale: sliverScale } : null, {
        volume: LOOSE_FRAGMENT * requested ** 3,
        source: () => {
          baseShells(cached);
          return cached.baseShellVolumes ?? [];
        },
      });
    } catch (error) {
      let rawMesh: MeshData;
      try {
        rawMesh = manifoldToMesh(raw);
      } catch {
        rawMesh = mesh;
      }
      return {
        manifold: raw,
        mesh: rawMesh,
        faceIds: null,
        status: 'NoError',
        shells: 1,
        volume: safeVolume(raw),
        droppedComponents: 0,
        weldedVerts: 0,
        buildMs,
        booleanMs: now() - booleanStart,
        failedSolids,
        failedCorners,
        ok: false,
        error: `cleanup failed: ${errorMessage(error)}`,
      };
    }

    // The boolean's own handle is spent once cleanup has read it (the base solid is
    // the kernel's, shared by every attempt).
    if (cleaned.manifold !== raw && raw !== base) free(raw);

    return {
      ...cleaned,
      buildMs,
      booleanMs: now() - booleanStart,
      failedSolids,
      failedCorners,
    };
  };

  let buildMs = 0;
  let booleanMs = 0;
  // Manifold status proves topology, not geometry: a mesh can be closed and
  // still have triangles passing through each other. Only check small results
  // (the O(n²) SAT pass would dominate a million-triangle export). A source
  // mesh that already crosses itself does not make every attempt defective:
  // only pairs outside its existing crossing regions count as a defect.
  const crossings = (a: Attempt): number => {
    if (!a.ok || a.mesh.indices.length / 3 > CHECK_MAX_TRIANGLES) return 0;
    if (a.crossingInfo === undefined) {
      const points: Vec3[] = [];
      const { positions: p, indices: idx } = a.mesh;
      const centroid = (t: number): Vec3 => [
        (p[idx[t * 3] * 3] + p[idx[t * 3 + 1] * 3] + p[idx[t * 3 + 2] * 3]) / 3,
        (p[idx[t * 3] * 3 + 1] + p[idx[t * 3 + 1] * 3 + 1] + p[idx[t * 3 + 2] * 3 + 1]) / 3,
        (p[idx[t * 3] * 3 + 2] + p[idx[t * 3 + 1] * 3 + 2] + p[idx[t * 3 + 2] * 3 + 2]) / 3,
      ];
      const classified = classifyCrossings(mesh, a.mesh, (i, j) => points.push(centroid(i), centroid(j)));
      a.crossings = classified.introduced;
      a.crossingInfo = classified;
      a.crossingPoints = points;
    }
    return a.crossings ?? 0;
  };
  // A membrane of base material left between two cutters, or a skin coplanar with
  // a wall, is closed and does not cross anything, but its triangles face into the
  // part. It is a defect to retry away like a crossing, though not one that blocks export.
  const insideFacing = (a: Attempt): number => {
    if (!a.ok || a.mesh.indices.length / 3 > CHECK_MAX_TRIANGLES) return 0;
    if (a.inside === undefined) a.inside = countInsideFacingFast(a.mesh);
    return a.inside;
  };
  const defects = (a: Attempt): number => crossings(a) + insideFacing(a);
  const first = attempt(0);
  buildMs += first.buildMs;
  booleanMs += first.booleanMs;
  let chosen = first;

  // The rolling-ball rim is the more exact rim and the less tried: a result with
  // any defect (or a rim that could not be built) is made again with the chain of
  // facet sweeps, which is valid if rough at a steep slant.
  if (plan.rimArcs.length > 0 && (!first.ok || first.failedCorners > 0 || first.mesh.indices.length / 3 > CHECK_MAX_TRIANGLES || defects(first) > 0)) {
    // (the base solid is cached and is what a failed boolean hands back: it is not ours to free)
    releaseAttempts();
    return bevelOnce(mesh, edgeIds, params, maxWidth, { ...options, rimCanal: false });
  }

  // A cutter whose feet lean can leave a sliver of the part standing as a
  // fragment of its own (a wedge the boolean split off). The result is valid, so
  // nothing below would retry it; one attempt without the lean either has fewer
  // shells or is dropped.
  if (lead > 0 && first.ok && defects(first) === 0 && first.shells > baseShells(cached)) {
    lead = 0;
    const plain = attempt(0);
    buildMs += plain.buildMs;
    booleanMs += plain.booleanMs;
    if (plain.ok && defects(plain) === 0 && plain.shells < first.shells) chosen = plain;
    else lead = LEAD_TILT;
  }

  if (!first.ok || defects(first) > 0) {
    // A sub-micron coincidence between two solids is the usual cause; pulling
    // every arc in by a hair moves the contacts apart. 1e-4 mm clears the
    // exact coincidences, 2e-3 mm the near ones that survive it.
    const score = (a: Attempt) =>
      (a.ok ? 4 : a.status === 'NoError' ? 2 : 0) + (a.ok && defects(a) === 0 ? 1 : 0);
    let tries = 0;
    const tried: string[] = [];
    // The cutters' feet lean along the faces so a bevel ends in a point on a curve
    // cut into facets instead of a ledge (see `section` in sweep.ts). The wedge
    // that leaves is a sliver the boolean sometimes cannot resolve, so the first
    // retry gives it up: the ledge then stands as before, but the result is valid.
    // A non-circular profile eases back to the circle next to a corner blend
    // (see sweep.ts). That is what makes the corner smooth, but it also asks more
    // of the boolean, so the next retry gives it up too: the corner then has a step
    // between the profile and the sphere, as it used to, but it is valid.
    const eased = plan.sweeps.some((sweep) => sweep.easeA || sweep.easeB);
    for (const inset of options.retries === false ? [] : [-3, -2, -1, ...RETRY_INSETS]) {
      if (chosen.ok && defects(chosen) === 0) break;
      if (inset === -3) {
        // Often only one chain's wedge is the trouble (a crossing right beside it).
        // Giving up the lean there alone keeps the rest of the bevel free of ledges.
        if (lead === 0 || !first.ok || crossings(first) === 0 || !first.crossingPoints) continue;
        const near = (chain: PlannedSweep[]): boolean => {
          const lo = [Infinity, Infinity, Infinity];
          const hi = [-Infinity, -Infinity, -Infinity];
          let radius = 0;
          for (const sweep of chain) {
            radius = Math.max(radius, sweep.radiusA, sweep.radiusB);
            for (const v of [sweep.a, sweep.b]) {
              for (let k = 0; k < 3; k++) {
                lo[k] = Math.min(lo[k], v[k]);
                hi[k] = Math.max(hi[k], v[k]);
              }
            }
          }
          const margin = 3 * radius;
          return first.crossingPoints!.some((q) => q.every((x, k) => x >= lo[k] - margin && x <= hi[k] + margin));
        };
        const leaning = chains.filter((chain) => !chain[0].concave);
        const culprits = leaning.filter(near);
        if (culprits.length === 0 || culprits.length === leaning.length) continue;
        for (const chain of culprits) leanOff.add(chainKey(chain));
        tried.push(`without the leaning feet on ${culprits.length} of ${leaning.length} chains`);
      } else if (inset === -2) {
        if (lead === 0) continue;
        lead = 0;
        tried.push('without the leaning cutter feet');
      } else if (inset < 0) {
        if (!eased) continue;
        for (const sweep of plan.sweeps) {
          sweep.easeA = undefined;
          sweep.easeB = undefined;
        }
        chains = linkChains(plan.sweeps);
        tried.push('with plain corner profiles');
      } else if (!tried.includes('with the arcs pulled in by a hair')) {
        tried.push('with the arcs pulled in by a hair');
      }
      const next = attempt(Math.max(0, inset));
      tries++;
      buildMs += next.buildMs;
      booleanMs += next.booleanMs;
      const better =
        score(next) > score(chosen) ||
        (score(next) === score(chosen) && defects(next) < defects(chosen));
      if (better) chosen = next;
    }
    if (tries > 0) warnings.push({
      code: 'bevel.retry',
      severity: 'info',
      message: `The first result ${first.ok ? (crossings(first) > 0 ? 'had crossing triangles' : 'had triangles facing into the part') : 'was not watertight'}; retried ${tries === 1 ? 'once' : `${tries} times`}, ${tried.join(', then ')}.`,
    });
  }

  if (chosen.failedSolids > 0) {
    warnings.push({
      code: 'bevel.cutSolid',
      severity: 'warning',
      message: `${chosen.failedSolids} edge sweep${chosen.failedSolids === 1 ? '' : 's'} could not be built and ${chosen.failedSolids === 1 ? 'was' : 'were'} skipped.`,
    });
  }
  if (chosen.failedCorners > 0) {
    warnings.push({
      code: 'bevel.corner',
      severity: 'info',
      message: `${chosen.failedCorners} corner blend${chosen.failedCorners === 1 ? '' : 's'} could not be built; ${chosen.failedCorners === 1 ? 'that corner is' : 'those corners are'} mitred instead.`,
    });
  }
  if (chosen.droppedComponents > 0) {
    warnings.push({
      code: 'bevel.fragments',
      severity: 'info',
      message: `Removed ${chosen.droppedComponents} loose fragment${chosen.droppedComponents === 1 ? '' : 's'} the cuts left detached from the part.`,
    });
  }
  if (chosen.error) {
    warnings.push({
      code: 'bevel.boolean',
      severity: 'error',
      message: `The bevel could not be completed: ${chosen.error}.`,
    });
  }
  if (!chosen.ok) {
    warnings.push({
      code: 'bevel.nonManifold',
      severity: 'error',
      message: `The beveled mesh did not pass the watertight check (${chosen.status}); returning the closest result.`,
    });
  } else if (chosen.shells > baseShells(cached)) {
    warnings.push({
      code: 'bevel.shells',
      severity: 'warning',
      message: `The result has ${chosen.shells} separate shells.`,
    });
  }

  const removed = volumeBefore - chosen.volume;
  const hasAdditive = concaveCount > 0;
  if (removed < -1e-6 && !hasAdditive) {
    warnings.push({
      code: 'bevel.volumeGain',
      severity: 'error',
      message: 'The bevel added material instead of removing it; check the mesh orientation.',
    });
  } else if (Math.abs(removed) <= 1e-6) {
    warnings.push({
      code: 'bevel.volumeUnchanged',
      severity: 'warning',
      message: 'The bevel changed no material.',
    });
  }

  const meta = computeBasicMeta(chosen.mesh, 'beveled');
  meta.volume = chosen.volume;
  meta.triangles = chosen.mesh.indices.length / 3;
  meta.vertices = chosen.mesh.positions.length / 3;
  meta.shells = chosen.shells;
  meta.watertight = chosen.ok;

  const triangleCount = chosen.mesh.indices.length / 3;
  const crossingsChecked = triangleCount <= CHECK_MAX_TRIANGLES;
  const facingInside = insideFacing(chosen);
  let selfIntersections = crossings(chosen);
  const crossingInfo = chosen.crossingInfo;
  // Some files already cross themselves before Bevel Studio opens them. Those
  // pairs are kept and only warned about; a pair the bevel adds is still an
  // error and blocks export.
  if (crossingInfo && crossingInfo.inherited > 0) {
    warnings.push({
      code: 'bevel.inheritedCrossings',
      severity: 'warning',
      message: `The input mesh already contains ${crossingInfo.sourceCount} self-intersecting triangle pair${crossingInfo.sourceCount === 1 ? '' : 's'}. The bevel keeps them${selfIntersections === 0 ? ', and the export will include them with a warning.' : ', but it also adds crossings that block the export.'}`,
    });
  }
  if (selfIntersections > 0) {
    warnings.push({
      code: 'bevel.selfIntersection',
      severity: 'error',
      message: `The bevel produced ${selfIntersections} self-intersecting triangle pair${selfIntersections === 1 ? '' : 's'}. Reduce the width or deselect the tight corners before exporting.`,
    });
  }
  if (chosen.ok && !crossingsChecked) {
    warnings.push({
      code: 'bevel.crossingsDeferred',
      severity: 'info',
      message: `The result has ${triangleCount} triangles: it is checked for crossing triangles when you export, not while you edit.`,
    });
  }
  // A large result is not crossing-checked while it is edited; still tell the
  // user now when the input already crosses itself and will be exported as-is.
  if (chosen.ok && !crossingsChecked && mesh.indices.length / 3 <= SOURCE_CROSSING_WARN_MAX_TRIANGLES) {
    const source = sourceCrossingSummary(mesh);
    if (source.count > 0 && !source.overflowed) {
      warnings.push({
        code: 'bevel.inheritedCrossings',
        severity: 'warning',
        message: `The input mesh already contains ${source.count} self-intersecting triangle pair${source.count === 1 ? '' : 's'}. They are checked on export: unchanged input crossings are kept with a warning, new crossings block.`,
      });
    }
  }
  if (facingInside > 0) {
    warnings.push({
      code: 'bevel.insideFacing',
      severity: 'warning',
      message: `${facingInside} triangle${facingInside === 1 ? '' : 's'} of the result face into the part (a thin membrane between two bevels). Check the corners, or try a slightly different width.`,
    });
  }

  meta.boundaryEdges = 0;
  meta.nonManifoldEdges = 0;
  meta.genus = genusOf(chosen);
  releaseAttempts();

  return {
    mesh: chosen.mesh,
    meta,
    appliedWidth,
    clampedEdges,
    warnings,
    timings: { buildMs, booleanMs, totalMs: now() - started },
    status: chosen.status,
    shells: chosen.shells,
    volumeBefore,
    volumeAfter: chosen.volume,
    manifold: chosen.ok,
    selfIntersections,
    crossingsChecked,
    insideFacing: facingInside,
    stitched: chosen.stitched ?? 0,
    rimArcs: plan.rimArcs.length,
    bevelFaces: bevelMask(chosen.faceIds, triangleCount),
    endWidths: plan.endWidths,
    endTapers: plan.endTapers,
    corners: plan.blends.length,
  };
}

/**
 * Chain → Manifold, trimmed by the planes at its two free ends. When a trim
 * would leave nothing, falls back to the plain sweep without extensions.
 */
function buildPlannedChain(
  chain: PlannedSweep[],
  segments: number,
  profile: number,
  inset: number,
  lead: number,
): Manifold | null {
  const loop = (chain as { closed?: boolean }).closed === true;
  const make = (extended: boolean, closed = false): Manifold | null => {
    const raw = buildChainSweep(
      chain.map((sweep) => ({
        a: sweep.a,
        b: sweep.b,
        n1: sweep.n1,
        n2: sweep.n2,
        concave: sweep.concave,
        radiusA: sweep.radiusA,
        radiusB: sweep.radiusB,
        taperA: sweep.taperA,
        taperB: sweep.taperB,
        easeA: sweep.easeA,
        easeB: sweep.easeB,
        extendA: extended ? sweep.extendA : 0,
        extendB: extended ? sweep.extendB : 0,
        segments,
        profile,
        band: BAND,
        inset,
        lead,
      })),
      closed,
    );
    if (!raw) return null;
    let solid: Manifold;
    try {
      solid = meshToManifold(raw);
    } catch {
      return null;
    }
    if (!extended) return solid;
    const head = chain[0];
    const tail = chain[chain.length - 1];
    if (chain.length === 1 && head.clipsA.length + head.clipsB.length > 0 && isShortSweep(head)) {
      // one short edge: whole-solid trims are exact and cheaper
      for (const clip of [...head.clipsA, ...head.clipsB]) {
        // A trim that leaves nothing leaves nothing: cutting an empty solid again
        // reports NonFiniteVertex, which would count the sweep as unbuildable.
        if (solid.isEmpty()) break;
        solid = keepBelow(solid, clip.n, clip.c);
      }
      return solid;
    }
    // Trim planes are infinite, but a long or curved chain may pass the plane
    // of its other end far away, or curl back until its own head faces that
    // plane. Each trim therefore acts only inside a tube that follows the
    // chain's first edges from its own end (see endRegion), never in a cube
    // around the node: that cube grows with the width and, on a chain that
    // wraps around (the hook's rounded end), swallowed the other end.
    for (const [end, clips] of [
      [0, head.clipsA],
      [1, tail.clipsB],
    ] as const) {
      if (clips.length === 0) continue;
      const region = endRegion(chain, end);
      for (const clip of clips) {
        if (solid.isEmpty()) break;
        const cut = region.trimByPlane([clip.n[0], clip.n[1], clip.n[2]], clip.c);
        const before = solid;
        solid = solid.subtract(cut);
        free(cut);
        free(before);
      }
      free(region);
    }
    return solid;
  };
  // Trims stay lazy: forcing each one here would evaluate the CSG tree per
  // chain. A trim that removes everything simply contributes nothing.
  if (loop) {
    // a closed loft needs no trims; if it cannot be built the loop is cut open
    try {
      const whole = make(false, true);
      if (whole) return whole;
    } catch {
      // fall through to the open chain
    }
  }
  try {
    return make(true) ?? make(false);
  } catch {
    try {
      return make(false);
    } catch {
      return null;
    }
  }
}

/** The revolved cutter of one wrap: the first rim's section turned into the second's. */
function buildPlannedWrap(
  wrap: PlannedWrap,
  segments: number,
  profile: number,
  inset: number,
  lead: number,
): Manifold | null {
  const spec = (side: PlannedWrap['start']): SweepSpec => ({
    a: side.origin,
    b: add(side.origin, side.dir),
    n1: side.n1,
    n2: side.n2,
    concave: wrap.concave,
    radiusA: wrap.radius,
    radiusB: wrap.radius,
    taperA: 0,
    taperB: 0,
    extendA: 0,
    extendB: 0,
    segments,
    profile,
    band: BAND,
    inset,
    lead,
  });
  const from = sectionRing(spec(wrap.start));
  const to = sectionRing(spec(wrap.end));
  if (!from || !to) return null;
  const raw = buildWrap(from, to, wrap.pivot, wrap.axis, wrap.angle, wrap.steps);
  if (!raw) return null;
  try {
    return meshToManifold(raw);
  } catch {
    return null;
  }
}

/** Distance from a sweep end within which its trim planes act. */
function trimReach(sweep: PlannedSweep, end: 0 | 1): number {
  const r = end === 0 ? sweep.radiusA : sweep.radiusB;
  const extend = end === 0 ? sweep.extendA : sweep.extendB;
  const c = Math.max(-1, Math.min(1, sweep.n1[0] * sweep.n2[0] + sweep.n1[1] * sweep.n2[1] + sweep.n1[2] * sweep.n2[2]));
  const footprint = r * (Math.tan(Math.acos(c) / 2) + BAND + 1);
  return extend + 2 * footprint + 1e-3;
}

function isShortSweep(sweep: PlannedSweep): boolean {
  const L = Math.hypot(sweep.b[0] - sweep.a[0], sweep.b[1] - sweep.a[1], sweep.b[2] - sweep.a[2]);
  return L < Math.min(trimReach(sweep, 0), trimReach(sweep, 1));
}

const MAX_REGION_BOXES = 32;

/**
 * The part of space where a chain end's trim planes may remove material: the
 * extension stub past the end node plus the first edges of the chain, up to the
 * depth the plane can reach into the body (`trimReach`). Each edge contributes a
 * box along its own direction, so the region follows a curved chain and stays
 * within about 1.5 footprints of it, instead of being a cube of ~9 radii that
 * can contain the chain's far end.
 */
function endRegion(chain: PlannedSweep[], end: 0 | 1): Manifold {
  const run =
    end === 0
      ? chain
      : [...chain].reverse().map(
          (s): PlannedSweep => ({
            ...s,
            a: s.b,
            b: s.a,
            radiusA: s.radiusB,
            radiusB: s.radiusA,
            taperA: s.taperB,
            taperB: s.taperA,
            extendA: s.extendB,
            extendB: s.extendA,
            clipsA: s.clipsB,
            clipsB: s.clipsA,
          }),
        );
  const depth = trimReach(run[0], 0);
  const boxes: Manifold[] = [];
  const covered = coveredEdges(run, depth);
  const clearance = legClearance(run, covered, depth);
  let travelled = 0;
  for (let i = 0; i < covered; i++) {
    const s = run[i];
    const ab = sub(s.b, s.a);
    const L = len(ab);
    if (!(L > 1e-9)) continue;
    const d = unit(ab);
    const r = Math.max(s.radiusA, s.radiusB);
    // Never wider than the room the chain leaves itself: where it doubles back (the two
    // inner edges of a slot joined round the root by their fillet's rim), the plane of
    // one leg's end would otherwise cut the other leg's cutter away, over the length of
    // the box, and leave a flap of the unbeveled edge standing there.
    const side = Math.min(3 * r * (footprintFactor(s.n1, s.n2) + BAND + 1), Math.max(clearance, 1.25 * lateralReach(s)));
    const overlap = 0.5 * side;
    const t0 = i === 0 ? -(s.extendA + overlap) : -overlap;
    boxes.push(orientedBox(s.a, d, t0, Math.min(L, depth - travelled), side));
    travelled += L;
  }
  if (boxes.length === 1) return boxes[0];
  const region = requireWasm().Manifold.union(boxes);
  for (const box of boxes) free(box);
  return region;
}

/** A chain end's trim planes stop acting on the chain once it has turned this far from the end edge (see `coveredEdges`). */
const TURN_LIMIT = (50 * Math.PI) / 180;

/**
 * How many of a run's first edges the region of its end's trim planes follows: those
 * within `depth` along the chain, up to the point where the chain has turned away from
 * its first edge. A plane made for the end of one edge (a mitre plane at a slot's corner,
 * say) is a wall that edge's own continuation does not cross; a chain that has turned a
 * corner and run back along the other side of that corner does cross it, and the plane
 * cut a bevel's length out of the next tooth of a comb.
 */
function coveredEdges(run: PlannedSweep[], depth: number): number {
  let first: Vec3 | null = null;
  let travelled = 0;
  let count = 0;
  for (let i = 0; i < run.length && travelled < depth && count < MAX_REGION_BOXES; i++) {
    const ab = sub(run[i].b, run[i].a);
    const L = len(ab);
    if (!(L > 1e-9)) {
      count++;
      continue;
    }
    const d = unit(ab);
    if (first === null) first = d;
    else if (dot(d, first) < Math.cos(TURN_LIMIT)) break;
    travelled += L;
    count++;
  }
  return count;
}

/** How far from its edge a sweep's cutter reaches sideways (its band feet included). */
function lateralReach(s: PlannedSweep): number {
  return Math.max(s.radiusA, s.radiusB) * (footprintFactor(s.n1, s.n2) + BAND + 0.1);
}

/** Distance from `p` to the segment `a`-`b`, and where along it (0..1) the nearest point lies. */
function nearestOnSegment(p: Vec3, a: Vec3, b: Vec3): { distance: number; t: number } {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  const t = l2 > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2)) : 0;
  const q: Vec3 = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
  return { distance: len(sub(p, q)), t };
}

/**
 * How close the stretch of a chain within `depth` of its end (the part its trim
 * planes act on) comes to a far stretch of the same chain: a chain that doubles back,
 * like the two inner edges of a slot joined round the root by their fillet's rim, lays
 * its far leg beside its end. The result is the half-width a region around the end may
 * have before it reaches that leg's cutter (Infinity when no leg comes back). A stretch
 * that merely continues on from the covered one is not a leg: it is as far along the
 * chain as it is far away.
 */
function legClearance(run: PlannedSweep[], covered: number, depth: number): number {
  const startAt: number[] = [];
  let total = 0;
  for (const s of run) {
    startAt.push(total);
    total += len(sub(s.b, s.a));
  }
  let clearance = Infinity;
  for (let i = 0; i < covered; i++) {
    const own = run[i];
    const L = len(sub(own.b, own.a));
    if (!(L > 1e-9)) continue;
    const upTo = Math.min(1, (depth - startAt[i]) / L);
    for (let k = 0; k <= 4; k++) {
      const t = (upTo * k) / 4;
      const p: Vec3 = [own.a[0] + (own.b[0] - own.a[0]) * t, own.a[1] + (own.b[1] - own.a[1]) * t, own.a[2] + (own.b[2] - own.a[2]) * t];
      const alongP = startAt[i] + t * L;
      for (let j = i + 1; j < run.length; j++) {
        const far = run[j];
        const Lj = len(sub(far.b, far.a));
        if (!(Lj > 1e-9) || startAt[j] + Lj <= depth) continue;
        const hit = nearestOnSegment(p, far.a, far.b);
        const alongHit = startAt[j] + hit.t * Lj;
        if (alongHit <= depth || alongHit - alongP < 1.4 * hit.distance + lateralReach(own)) continue;
        clearance = Math.min(clearance, hit.distance - 1.1 * lateralReach(far));
      }
    }
  }
  return clearance;
}

/** Box along `d` from `t0` to `t1` past `origin`, `half` to either side. */
function orientedBox(origin: Vec3, d: Vec3, t0: number, t1: number, half: number): Manifold {
  const helper: Vec3 = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const e1 = unit(cross(d, helper));
  const e2 = cross(d, e1);
  const positions: number[] = [];
  const center: Vec3 = [0, 0, 0];
  for (const t of [t0, t1]) {
    for (const s1 of [-1, 1]) {
      for (const s2 of [-1, 1]) {
        const p: Vec3 = [
          origin[0] + d[0] * t + (e1[0] * s1 + e2[0] * s2) * half,
          origin[1] + d[1] * t + (e1[1] * s1 + e2[1] * s2) * half,
          origin[2] + d[2] * t + (e1[2] * s1 + e2[2] * s2) * half,
        ];
        positions.push(p[0], p[1], p[2]);
        center[0] += p[0] / 8;
        center[1] += p[1] / 8;
        center[2] += p[2] / 8;
      }
    }
  }
  // vertex = (t index) * 4 + (s1 > 0) * 2 + (s2 > 0)
  const faces = [
    [0, 1, 3, 2],
    [4, 6, 7, 5],
    [0, 4, 5, 1],
    [2, 3, 7, 6],
    [0, 2, 6, 4],
    [1, 5, 7, 3],
  ];
  const indices: number[] = [];
  for (const [a, b, c, e] of faces) {
    for (const tri of [
      [a, b, c],
      [a, c, e],
    ]) {
      const p = tri.map((v) => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]] as Vec3);
      const n = cross(sub(p[1], p[0]), sub(p[2], p[0]));
      // wind every face outwards, whatever the axes' handedness
      if (dot(n, sub(p[0], center)) < 0) indices.push(tri[0], tri[2], tri[1]);
      else indices.push(tri[0], tri[1], tri[2]);
    }
  }
  return meshToManifold({ positions: Float32Array.from(positions), indices: Uint32Array.from(indices) });
}

function emptyResult(
  mesh: MeshData,
  cached: CachedMesh,
  appliedWidth: Float32Array,
  warnings: MeshWarning[],
  started: number,
): BevelKernelResult {
  const meta = computeBasicMeta(mesh, 'beveled');
  const shells = baseShells(cached);
  meta.volume = cached.baseVolume;
  meta.shells = shells;
  meta.watertight = cached.baseStatus === 'NoError';
  meta.genus = meta.watertight && shells === 1 ? genusOfCached(cached) : -1;
  return {
    mesh,
    meta,
    appliedWidth,
    clampedEdges: 0,
    warnings,
    timings: { buildMs: 0, booleanMs: 0, totalMs: now() - started },
    status: cached.baseStatus,
    shells,
    volumeBefore: cached.baseVolume,
    volumeAfter: cached.baseVolume,
    manifold: cached.baseStatus === 'NoError',
    // No bevel ran, so this is the source mesh: its self-intersections have not
    // been counted. The worker counts them before an export of this result.
    selfIntersections: 0,
    crossingsChecked: false,
  };
}

function genusOf(attempt: Attempt): number {
  if (!attempt.ok || attempt.shells !== 1) return -1;
  try {
    return attempt.manifold.genus();
  } catch {
    return -1;
  }
}

function genusOfCached(cached: CachedMesh): number {
  try {
    return cached.base.genus();
  } catch {
    return -1;
  }
}

export { KERNEL_NAME };
