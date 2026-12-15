import type { MeshData, RepairRecord } from '../types';
import { dropDegenerate, weld } from '../io/stl';
import { buildTopology, type MeshTopology } from '../topo/topology';
import { UnionFind } from '../topo/unionFind';
import { MAX_HOLE_EDGES, fillHoles } from './holes';
import { separatePinches, separateSheets } from './sheets';
import { containingShells } from './nesting';

export const WELD_TOLERANCE = 1e-4;
export { MAX_HOLE_EDGES };
/** PLAN §4.2 R7: drop components below this fraction of total volume. */
export const SMALL_SHELL_FRACTION = 0.001;
/**
 * A triangle whose shortest altitude is below this is a tessellation sliver,
 * not a manufacturable face. Sliver walls in STL exports are typically a few
 * hundredths of a millimetre wide; 0.05 mm is half the smallest feature the
 * bevel kernel itself resolves (MICRO_EDGE).
 */
export const SLIVER_ALTITUDE = 0.05;
/** Only edges this short are collapsed while removing sliver triangles. */
export const SLIVER_EDGE = 0.05;
/**
 * A collapse candidate must be needle-thin: its longest edge at least this
 * many times its altitude. The threshold is conservative and sits at the
 * measured boundary, not in a clean physical gap: in the leg fixture, among
 * candidates at least 0.5 mm long, preserved aspects go up to 99.67:1
 * (0.895 mm long, 0.009 mm altitude) and collapsed ones begin at 100.34:1,
 * while the reference hook's collapsed knife walls start at 101.9:1 (2.272 mm
 * long; its 35 mm wall is 0.021 mm wide, about 1 640:1). Short preserved
 * strips below the 0.5 mm floor can be much thinner (up to 8 945:1; see
 * SLIVER_MIN_LENGTH).
 */
export const SLIVER_ASPECT = 100;
/**
 * ... and long enough to be a wall or a stray needle, not a tiny triangle of a
 * fine tessellation. Ten times the collapse width (0.5 mm). In the leg fixture's
 * candidate pass (before collapse), short preserved candidates under 0.5 mm go
 * up to 0.4999 mm long, and the needle-thin ones among them (aspect ≥ 100:1,
 * which only this floor keeps) reach 8 945:1 and 0.4994 mm; the most extreme,
 * 8 945:1, is 0.326 mm long at (-8.98, -19.89, 13.98), outside the plug-lip
 * region. The dense plug-lip rim strips themselves are under 0.3 mm (longest
 * 0.291 mm) and reach 373:1. The reference hook's knife walls start at 2.272 mm.
 * Only long needles at least 0.5 mm long AND 100:1 collapse: short or moderately
 * thin knife walls (for example 0.02 x 1.5 mm, about 75:1, or a 0.01 x 0.4 mm
 * micro part) that the old uncapped R1b merged are intentionally preserved for
 * a faithful import. A triangle long enough to pass both checks can only have
 * one edge below SLIVER_EDGE.
 */
export const SLIVER_MIN_LENGTH = 0.5;

export interface RepairStats {
  weldedVertices: number;
  degenerateTriangles: number;
  duplicateFaces: number;
  flippedTriangles: number;
  splitVertices: number;
  holesFilled: number;
  holesUnresolved: number;
  /** closed holes whose cap crosses the surface round it, whichever way it is made */
  holesCrossing: number;
  droppedComponents: number;
  droppedVolume: number;
  windingConflicts: number;
  /** vertices merged while collapsing sliver triangles */
  sliverVertices: number;
  /** triangles removed by the sliver collapse (R1b), plus cap slivers flipped (R8) */
  sliverTriangles: number;
  /** closed shells wound inward that sit inside another shell: enclosed cavities, kept as they are */
  cavities: number;
  /** vertices closer than this (mm) were merged */
  weldTolerance: number;
  /** T-junctions closed by splitting the triangle across the edge a vertex lies on */
  tJunctions: number;
  /** edges shared by the triangles of several bodies, made one edge per body */
  separatedEdges: number;
  /** edges of one solid where two parts of it touch along a line, each given an edge of its own */
  pinchedEdges: number;
}

export interface RepairResult {
  mesh: MeshData;
  /** Topology matching `mesh`; safe to pass straight to buildEdgeTable/meta. */
  topology: MeshTopology;
  repairs: RepairRecord[];
  stats: RepairStats;
}

/**
 * Automatic repair pipeline R1–R8 from PLAN §4.2, plus R5b (T-junctions), run again
 * with a looser weld when the first result is open or fell to pieces (`repairMesh`).
 *
 * The pipeline never recentres or rescales. Triangles are
 * only dropped when invalid (degenerate, duplicate, tiny disconnected shell); a
 * T-junction splits one, and a triangle's id stays with its first piece;
 * vertices may be renumbered when welding or compacting unused ones.
 *
 * R8 is a validation/reporting step, not a mutation: the repaired mesh is
 * always returned so the UI can still open it and show the exact reason when
 * it is not watertight.
 */
export function repairMesh(input: MeshData): RepairResult {
  let best = repairOnce(input, WELD_TOLERANCE, true);
  if (!suspect(best) || input.indices.length / 3 > WELD_RETRY_MAX_TRIANGLES) return best;
  // Two things the first pass can get wrong, each tried in turn for as long as the
  // result is still open or has lost shells, keeping the best of them:
  //
  // * The sliver collapse (R1b) can take needle-thin walls of a slit thinner than
  //   0.05 mm (long enough and thin enough to qualify) for tessellation slivers and
  //   merge them, which leaves a non-manifold edge where a blind slit or pocket ends
  //   (a 0.02 mm slit 10 mm long in a block read 13 mm3 too large and "not
  //   watertight"): the same file without it is a clean solid.
  // * A file whose corners that belong together differ by more than 1e-4 mm (coordinates
  //   rounded in different ways, noise from a scan or a resampling) leaves cracks along
  //   every seam, and every crack is a hole the repair cannot close or a shell it drops
  //   as debris: a cube with its corners 3e-4 mm apart came back with no volume at all.
  //   Weld again, a little looser each time.
  const diagonal = Math.hypot(...bboxSize(input));
  // Opposite one-ULP perturbations of a float32 coordinate are about two 2⁻²³ of
  // that coordinate apart: at 1e5 mm, 0.0156 mm, more than the fixed retries reach.
  // Let the weld follow the coordinate's own resolution, but no further than a
  // hundredth of the part's diagonal, where it would start merging real features.
  const floatCap = Math.min(WELD_FLOAT32_REACH * bboxReach(input), WELD_RETRY_MAX_RELATIVE * diagonal);
  const cap = Math.max(WELD_RETRY_RELATIVE * diagonal, floatCap);
  const retries: number[] = [];
  for (const tolerance of WELD_RETRIES) {
    if (tolerance > cap) break;
    retries.push(tolerance);
  }
  // Only the float32 term is worth a weld of its own: the diagonal term is a bound,
  // and welding at it on a large part could merge features that are really there.
  const last = retries.length > 0 ? retries[retries.length - 1] : WELD_TOLERANCE;
  if (floatCap > last) retries.push(floatCap);
  // (Without the collapse only differs from with it when the collapse had something to do.)
  const collapsed = best.stats.sliverTriangles > 0;
  const tries: [number, boolean][] = collapsed ? [[WELD_TOLERANCE, false]] : [];
  for (const tolerance of retries) {
    tries.push([tolerance, true]);
    if (collapsed) tries.push([tolerance, false]);
  }
  for (const [tolerance, collapse] of tries) {
    const next = repairOnce(input, tolerance, collapse);
    if (betterRepair(next, best)) best = next;
    if (!suspect(best)) break;
  }
  return best;
}

/** A repair that left the mesh open, or threw several shells away as debris (a part with cracks in it falls to pieces). */
function suspect(r: RepairResult): boolean {
  return defectEdges(r.topology) > 0 || r.stats.droppedComponents >= 3;
}

function betterRepair(a: RepairResult, b: RepairResult): boolean {
  const da = defectEdges(a.topology);
  const db = defectEdges(b.topology);
  if (da !== db) return da < db;
  if (a.stats.droppedComponents !== b.stats.droppedComponents) return a.stats.droppedComponents < b.stats.droppedComponents;
  return Math.abs(meshVolume(a.mesh)) > 1.001 * Math.abs(meshVolume(b.mesh));
}

/** Weld tolerances (mm) tried, in turn, when the first repair leaves the mesh open, and the most of the part's diagonal they may reach. */
const WELD_RETRIES = [1e-3, 3e-3, 1e-2];
const WELD_RETRY_RELATIVE = 3e-4;
/** Four float32 steps at the coordinate: opposite one-ULP corners need at most about this. */
const WELD_FLOAT32_REACH = 4 * 2 ** -23;
/** A retry weld may never be more than this share of the part's diagonal. */
const WELD_RETRY_MAX_RELATIVE = 0.01;
/** Above this many triangles a second repair would cost more than an open mesh is worth. */
const WELD_RETRY_MAX_TRIANGLES = 400_000;

/** Edges that are not shared by exactly two triangles. */
function defectEdges(topology: MeshTopology): number {
  let count = 0;
  for (let e = 0; e < topology.edgeCount; e++) if (topology.edgeOffset[e + 1] - topology.edgeOffset[e] !== 2) count++;
  return count;
}

function bboxSize(mesh: MeshData): [number, number, number] {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (p[i + k] < lo[k]) lo[k] = p[i + k];
      if (p[i + k] > hi[k]) hi[k] = p[i + k];
    }
  }
  return p.length === 0 ? [0, 0, 0] : [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
}

/** The largest finite absolute coordinate of the mesh. */
function bboxReach(mesh: MeshData): number {
  let reach = 0;
  const p = mesh.positions;
  for (let i = 0; i < p.length; i++) {
    const value = Math.abs(p[i]);
    if (Number.isFinite(value) && value > reach) reach = value;
  }
  return reach;
}

function meshVolume(mesh: MeshData): number {
  let v6 = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) v6 += signedTet6(mesh.positions, mesh.indices[t], mesh.indices[t + 1], mesh.indices[t + 2]);
  return v6 / 6;
}

function repairOnce(input: MeshData, weldTolerance: number, collapseThinSlivers: boolean): RepairResult {
  const stats: RepairStats = {
    weldedVertices: 0,
    degenerateTriangles: 0,
    duplicateFaces: 0,
    flippedTriangles: 0,
    splitVertices: 0,
    holesFilled: 0,
    holesUnresolved: 0,
    holesCrossing: 0,
    droppedComponents: 0,
    droppedVolume: 0,
    windingConflicts: 0,
    sliverVertices: 0,
    sliverTriangles: 0,
    cavities: 0,
    weldTolerance: WELD_TOLERANCE,
    tJunctions: 0,
    separatedEdges: 0,
    pinchedEdges: 0,
  };

  // R1 — weld at 1e-4 mm. parseStl already does this, so on its output this is
  // a no-op; it still protects analyzeMesh when called with a raw MeshData. (A
  // looser tolerance is only used by a retry, see `repairMesh`.)
  const inputVertices = input.positions.length / 3;
  let mesh = weld(input.positions, input.indices, weldTolerance);
  stats.weldedVertices = inputVertices - mesh.positions.length / 3;
  stats.weldTolerance = weldTolerance;

  // R1b — collapse tessellation slivers. The reference hook has a 35 mm wall
  // only 0.02 mm wide; the two sides are separate candidate edges with tiny
  // maxWidth, so the bevel used to vanish there. Merge the short edges of
  // sub-0.05 mm-altitude needle triangles that are both thin enough
  // (>= SLIVER_ASPECT x altitude) and long enough (>= SLIVER_MIN_LENGTH) —
  // collapsing every tiny or moderately thin triangle turned dense curved
  // rims into jagged chords — and drop the resulting degenerates. Short or
  // moderately thin walls are deliberately preserved.
  if (collapseThinSlivers) {
    const slivers = collapseSlivers(mesh);
    mesh = slivers.mesh;
    stats.sliverVertices = slivers.mergedVertices;
    stats.sliverTriangles = slivers.removedTriangles;
  }

  // R2 — degenerate triangles: repeated indices, non-finite coordinates, or
  // area below tolerance².
  const beforeDegenerate = mesh.indices.length / 3;
  mesh = dropDegenerate(mesh, WELD_TOLERANCE);
  stats.degenerateTriangles = beforeDegenerate - mesh.indices.length / 3;

  // R3 — duplicate faces, canonical sorted-index key, first occurrence wins.
  const deduped = removeDuplicateFaces(mesh);
  mesh = deduped.mesh;
  stats.duplicateFaces = deduped.removed;

  // Orphaned vertices from dropped triangles would inflate the vertex count
  // and bbox; compact once before topology.
  mesh = compactVertices(mesh).mesh;

  let topology = buildTopology(mesh);

  // R3b — bodies that share an edge are one surface each, not one with a four-sided edge.
  const sheets = separateSheets(mesh, topology);
  if (sheets.separated > 0) {
    mesh = sheets.mesh;
    stats.separatedEdges = sheets.separated;
    topology = buildTopology(mesh);
  }
  // R3c — parts of one solid that touch along a line (two blocks of a checkerboard)
  for (let pass = 0; pass < 12; pass++) {
    const pinches = separatePinches(mesh, topology);
    if (pinches.separated === 0) break;
    mesh = pinches.mesh;
    stats.pinchedEdges += pinches.separated;
    topology = buildTopology(mesh);
  }

  // R4 — consistent winding by BFS across shared edges, turning the fewest
  // triangles in each shell. Which way round a closed shell belongs is R7's call.
  const orientation = orientConsistently(mesh, topology);
  stats.flippedTriangles += orientation.flipped;
  stats.windingConflicts = orientation.conflicts;
  // Flipping a triangle swaps two of its corners in place, so the half-edge tables
  // built before it no longer describe it. R5 reads them (its fans are made of
  // half-edges) and, run on the stale tables, saw bow-ties that were not there and
  // tore a mesh with a lot of flipped triangles apart; the tables the result carries
  // would also have numbered the flipped triangles' edges differently from the kernel.
  if (orientation.flipped > 0) topology = buildTopology(mesh);

  // R5b — T-junctions: a vertex that lies on an edge of a triangle next to it without
  // being one of its corners (a face cut finer than its neighbour). The edge is open on
  // one side and the hole a fan would close is a degenerate sliver; splitting the
  // triangle at the vertex joins the two sides exactly as they were meant to be.
  const tee = closeTJunctions(mesh, topology);
  if (tee.split > 0) {
    mesh = tee.mesh;
    stats.tJunctions = tee.split;
    topology = buildTopology(mesh);
  }

  // R6 — close boundary loops up to 64 edges, with triangles that follow the surface round
  // them. This comes before the bow-ties are split: where two holes touch at a vertex, or
  // one pinches there, the vertex is the same one on both sides, and a loop that is cut
  // at it is two simple loops. Split first, it became two vertices at one place, a loop
  // that ran through both and caps that crossed each other over the gap.
  const holes = fillHoles(mesh, topology, WELD_TOLERANCE * WELD_TOLERANCE);
  stats.holesFilled = holes.filled;
  stats.holesUnresolved = holes.unresolved;
  stats.holesCrossing = holes.crossing;
  if (holes.filled > 0) {
    mesh = holes.mesh;
    topology = buildTopology(mesh);
  }

  // R5 — split the bow-tie vertices that are left: one vertex per face fan.
  const split = splitNonManifoldVertices(mesh, topology);
  if (split.vertices > 0) {
    mesh = split.mesh;
    stats.splitVertices = split.vertices;
    topology = buildTopology(mesh);
  }

  // R7 — final volume orientation and removal of tiny disconnected debris.
  const components = finalizeComponents(mesh, topology, orientation.turned);
  stats.flippedTriangles += components.flipped;
  stats.cavities = components.cavities;
  if (components.dropped > 0) {
    mesh = components.mesh;
    stats.droppedComponents = components.dropped;
    stats.droppedVolume = components.droppedVolume;
    topology = buildTopology(mesh);
  } else if (components.turnedNow > 0) {
    topology = buildTopology(mesh); // inside-out shells were turned in place, as in R4
  }

  // R8 — flip away cap slivers: a vertex lying within 0.05 mm of the opposite
  // edge's interior (a T-junction or a 1 µm step between two caps). Such a
  // triangle has no short edge for R1b to collapse, and its normal is noise,
  // so it shows up as a fake 90° sharp edge across a flat face.
  const flips = flipCapSlivers(mesh);
  if (flips.flipped > 0) {
    mesh = flips.mesh;
    stats.sliverTriangles += flips.flipped;
    topology = buildTopology(mesh);
  }

  // Final compaction: R7 can leave vertices unused, and R5/R6 only append
  // vertices that are in use. Rebuild topology only if ids actually changed.
  const finalCompact = compactVertices(mesh);
  if (finalCompact.removed > 0) {
    mesh = finalCompact.mesh;
    topology = buildTopology(mesh);
  }

  return {
    mesh,
    topology,
    repairs: buildRepairRecords(stats),
    stats,
  };
}

function buildRepairRecords(stats: RepairStats): RepairRecord[] {
  const records: RepairRecord[] = [];
  if (stats.weldedVertices > 0) {
    records.push({
      code: 'weld',
      count: stats.weldedVertices,
      detail:
        stats.weldTolerance > WELD_TOLERANCE
          ? `welded ${stats.weldedVertices} vertices that were up to ${stats.weldTolerance} mm apart`
          : `welded ${stats.weldedVertices} duplicate vertices`,
    });
  }
  if (stats.sliverTriangles > 0) {
    records.push({
      code: 'sliver',
      count: stats.sliverTriangles,
      detail: `collapsed ${stats.sliverTriangles} sliver triangles (${stats.sliverVertices} vertices merged)`,
    });
  }
  if (stats.degenerateTriangles > 0) {
    records.push({
      code: 'degenerate',
      count: stats.degenerateTriangles,
      detail: `removed ${stats.degenerateTriangles} degenerate triangles`,
    });
  }
  if (stats.duplicateFaces > 0) {
    records.push({
      code: 'duplicate',
      count: stats.duplicateFaces,
      detail: `removed ${stats.duplicateFaces} duplicate faces`,
    });
  }
  if (stats.flippedTriangles > 0) {
    records.push({
      code: 'flipped',
      count: stats.flippedTriangles,
      detail: `fixed ${stats.flippedTriangles} flipped triangles`,
    });
  }
  if (stats.splitVertices > 0 || stats.separatedEdges > 0 || stats.pinchedEdges > 0) {
    const parts: string[] = [];
    if (stats.separatedEdges > 0) parts.push(`pulled the bodies apart along ${stats.separatedEdges} edge${stats.separatedEdges === 1 ? '' : 's'} they shared`);
    if (stats.pinchedEdges > 0) parts.push(`split ${stats.pinchedEdges} edge${stats.pinchedEdges === 1 ? '' : 's'} where two parts of the solid touch along a line`);
    if (stats.splitVertices > 0) parts.push(`split ${stats.splitVertices} non-manifold vertices`);
    records.push({
      code: 'nonManifold',
      count: stats.splitVertices + stats.separatedEdges + stats.pinchedEdges,
      detail: parts.join(' and '),
    });
  }
  if (stats.holesFilled > 0 || stats.tJunctions > 0) {
    // one record for both: the notes fold records of one code into one line
    const parts: string[] = [];
    if (stats.holesFilled > 0) parts.push(`${stats.holesFilled} ${stats.holesFilled === 1 ? 'hole' : 'holes'}`);
    if (stats.tJunctions > 0) parts.push(`${stats.tJunctions} T-junction${stats.tJunctions === 1 ? '' : 's'} (a vertex on the edge of a neighbouring face)`);
    records.push({
      code: 'hole',
      count: stats.holesFilled + stats.tJunctions,
      detail: `closed ${parts.join(' and ')}`,
    });
  }
  if (stats.droppedComponents > 0) {
    records.push({
      code: 'shell',
      count: stats.droppedComponents,
      detail: `dropped ${stats.droppedComponents} tiny components (${stats.droppedVolume.toFixed(3)} mm³)`,
    });
  }
  return records;
}

// ---------------------------------------------------------------------------
// R1b — sliver triangles
// ---------------------------------------------------------------------------

/**
 * Collapse the short edge of needle triangles whose minimum altitude is below
 * SLIVER_ALTITUDE. This is a targeted weld: only vertices joined by a short
 * edge of a triangle that is both needle-thin (longest edge at least
 * SLIVER_ASPECT times its altitude) and long enough to be a wall or stray
 * needle (at least SLIVER_MIN_LENGTH) are merged, so unrelated surfaces that
 * happen to pass within 0.05 mm, micro parts and the short dense strips of a
 * finely tessellated curved rim are left alone even when they are very thin.
 * Merged vertices use the cluster centroid, then repeated-vertex triangles,
 * duplicate faces and unused vertices are dropped in that order.
 */
function collapseSlivers(mesh: MeshData): {
  mesh: MeshData;
  mergedVertices: number;
  removedTriangles: number;
} {
  const { positions, indices } = mesh;
  const vertexCount = positions.length / 3;
  const triCount = indices.length / 3;
  if (vertexCount === 0 || triCount === 0) {
    return { mesh, mergedVertices: 0, removedTriangles: 0 };
  }

  const union = new UnionFind(vertexCount);
  let sliverTriangles = 0;

  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3];
    const b = indices[t * 3 + 1];
    const c = indices[t * 3 + 2];
    const ax = positions[a * 3];
    const ay = positions[a * 3 + 1];
    const az = positions[a * 3 + 2];
    const bx = positions[b * 3];
    const by = positions[b * 3 + 1];
    const bz = positions[b * 3 + 2];
    const cx = positions[c * 3];
    const cy = positions[c * 3 + 1];
    const cz = positions[c * 3 + 2];

    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const area2 = Math.hypot(nx, ny, nz);
    if (!(area2 > 0)) continue;

    const ab = Math.hypot(bx - ax, by - ay, bz - az);
    const bc = Math.hypot(cx - bx, cy - by, cz - bz);
    const ca = Math.hypot(ax - cx, ay - cy, az - cz);
    const longest = Math.max(ab, bc, ca);
    if (!(longest > 0)) continue;
    const altitude = area2 / longest;
    if (altitude >= SLIVER_ALTITUDE) continue;
    // Deliberately narrow: only long needles meeting both thresholds collapse;
    // short/moderately thin walls and micro parts stay for a faithful import.
    if (longest < SLIVER_ASPECT * altitude || longest < SLIVER_MIN_LENGTH) continue;
    if (!(Math.min(ab, bc, ca) < SLIVER_EDGE)) continue; // R8's case (all edges long)

    sliverTriangles++;
    if (ab < SLIVER_EDGE) union.union(a, b);
    if (bc < SLIVER_EDGE) union.union(b, c);
    if (ca < SLIVER_EDGE) union.union(c, a);
  }

  if (sliverTriangles === 0) return { mesh, mergedVertices: 0, removedTriangles: 0 };

  const counts = new Int32Array(vertexCount);
  const sumX = new Float64Array(vertexCount);
  const sumY = new Float64Array(vertexCount);
  const sumZ = new Float64Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    const root = union.find(v);
    counts[root]++;
    sumX[root] += positions[v * 3];
    sumY[root] += positions[v * 3 + 1];
    sumZ[root] += positions[v * 3 + 2];
  }

  const rootToId = new Int32Array(vertexCount).fill(-1);
  const newPositions = new Float32Array(vertexCount * 3);
  let newVertexCount = 0;
  for (let v = 0; v < vertexCount; v++) {
    const root = union.find(v);
    if (rootToId[root] >= 0) continue;
    const id = newVertexCount++;
    rootToId[root] = id;
    const n = counts[root];
    newPositions[id * 3] = sumX[root] / n;
    newPositions[id * 3 + 1] = sumY[root] / n;
    newPositions[id * 3 + 2] = sumZ[root] / n;
  }

  const newIndices: number[] = [];
  for (let t = 0; t < triCount; t++) {
    const a = rootToId[union.find(indices[t * 3])];
    const b = rootToId[union.find(indices[t * 3 + 1])];
    const c = rootToId[union.find(indices[t * 3 + 2])];
    if (a === b || b === c || a === c) continue;
    newIndices.push(a, b, c);
  }

  if (newVertexCount === vertexCount && newIndices.length === indices.length) {
    return { mesh, mergedVertices: 0, removedTriangles: 0 };
  }

  let collapsed: MeshData = {
    positions: newPositions.slice(0, newVertexCount * 3),
    indices: new Uint32Array(newIndices),
  };
  collapsed = removeDuplicateFaces(collapsed).mesh;
  collapsed = compactVertices(collapsed).mesh;

  return {
    mesh: collapsed,
    mergedVertices: vertexCount - collapsed.positions.length / 3,
    removedTriangles: triCount - collapsed.indices.length / 3,
  };
}

// ---------------------------------------------------------------------------
// R8 — cap slivers
// ---------------------------------------------------------------------------

/**
 * Edge-flip triangles whose altitude is below SLIVER_ALTITUDE but whose edges
 * are all long (a "cap": one vertex almost on the opposite edge). The flip
 * replaces the sliver and its neighbour across the long edge by two triangles
 * through the near-collinear vertex. It is only taken when both new triangles
 * are well shaped relative to the neighbour's plane, so feature edges are
 * kept (as a near-straight two-edge path).
 */
function flipCapSlivers(mesh: MeshData): { mesh: MeshData; flipped: number } {
  const p = mesh.positions;
  if (!hasCapSliver(mesh)) return { mesh, flipped: 0 };
  const idx = new Uint32Array(mesh.indices);
  const triCount = idx.length / 3;
  const edgeKey = (a: number, b: number) => (a < b ? a * 0x100000000 + b : b * 0x100000000 + a);
  const owners = new Map<number, number[]>();
  const addOwner = (t: number) => {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(idx[t * 3 + k], idx[t * 3 + ((k + 1) % 3)]);
      const list = owners.get(key);
      if (list) list.push(t);
      else owners.set(key, [t]);
    }
  };
  const removeOwner = (t: number) => {
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(idx[t * 3 + k], idx[t * 3 + ((k + 1) % 3)]);
      const list = owners.get(key);
      if (!list) continue;
      const at = list.indexOf(t);
      if (at >= 0) list.splice(at, 1);
      if (list.length === 0) owners.delete(key);
    }
  };
  for (let t = 0; t < triCount; t++) addOwner(t);

  const P = (v: number) => [p[v * 3], p[v * 3 + 1], p[v * 3 + 2]];
  const normal = (a: number, b: number, c: number) => {
    const A = P(a);
    const B = P(b);
    const C = P(c);
    const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
    const w = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const l = Math.hypot(n[0], n[1], n[2]);
    return { n: l > 0 ? [n[0] / l, n[1] / l, n[2] / l] : [0, 0, 0], area2: l };
  };
  const dist = (a: number, b: number) => {
    const A = P(a);
    const B = P(b);
    return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
  };

  let flipped = 0;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let t = 0; t < triCount; t++) {
      const v = [idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]];
      const lengths = [dist(v[0], v[1]), dist(v[1], v[2]), dist(v[2], v[0])];
      const longest = Math.max(...lengths);
      if (!(longest > 0)) continue;
      const { area2 } = normal(v[0], v[1], v[2]);
      if (area2 / longest >= SLIVER_ALTITUDE) continue;
      if (Math.min(...lengths) < SLIVER_EDGE) continue; // R1b's case
      const k = lengths.indexOf(longest);
      const u0 = v[k];
      const v0 = v[(k + 1) % 3];
      const w = v[(k + 2) % 3];
      const across = (owners.get(edgeKey(u0, v0)) ?? []).filter((x) => x !== t);
      if (across.length !== 1) continue;
      const t2 = across[0];
      let x = -1;
      for (let q = 0; q < 3; q++) {
        const c = idx[t2 * 3 + q];
        if (c !== u0 && c !== v0) x = c;
      }
      if (x < 0 || x === w || owners.has(edgeKey(w, x))) continue;
      const ref = normal(idx[t2 * 3], idx[t2 * 3 + 1], idx[t2 * 3 + 2]);
      const a1 = normal(u0, x, w);
      const a2 = normal(v0, w, x);
      // the flip may not tilt the neighbour face: it would create a fake crease
      const cosTilt = Math.cos((2 * Math.PI) / 180);
      const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      if (dot(a1.n, ref.n) < cosTilt || dot(a2.n, ref.n) < cosTilt) continue;
      const lx = Math.max(dist(u0, x), dist(x, w), dist(w, u0));
      const ly = Math.max(dist(v0, w), dist(w, x), dist(x, v0));
      if (a1.area2 / lx < SLIVER_ALTITUDE || a2.area2 / ly < SLIVER_ALTITUDE) continue;

      removeOwner(t);
      removeOwner(t2);
      idx[t * 3] = u0;
      idx[t * 3 + 1] = x;
      idx[t * 3 + 2] = w;
      idx[t2 * 3] = v0;
      idx[t2 * 3 + 1] = w;
      idx[t2 * 3 + 2] = x;
      addOwner(t);
      addOwner(t2);
      flipped++;
      changed = true;
    }
    if (!changed) break;
  }
  return flipped > 0 ? { mesh: { positions: p, indices: idx }, flipped } : { mesh, flipped: 0 };
}

/**
 * Whether any triangle is a cap sliver (thin, with no short edge), by the same
 * arithmetic the flip uses. Almost no part has one, and finding that out must not
 * cost a table of every edge of a million-triangle mesh and a dozen small arrays
 * per triangle.
 */
function hasCapSliver(mesh: MeshData): boolean {
  const p = mesh.positions;
  const idx = mesh.indices;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    const ab = Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
    const bc = Math.hypot(p[b] - p[c], p[b + 1] - p[c + 1], p[b + 2] - p[c + 2]);
    const ca = Math.hypot(p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]);
    const longest = Math.max(ab, bc, ca);
    if (!(longest > 0)) continue;
    if (Math.min(ab, bc, ca) < SLIVER_EDGE) continue;
    const ux = p[b] - p[a];
    const uy = p[b + 1] - p[a + 1];
    const uz = p[b + 2] - p[a + 2];
    const wx = p[c] - p[a];
    const wy = p[c + 1] - p[a + 1];
    const wz = p[c + 2] - p[a + 2];
    const area2 = Math.hypot(uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx);
    if (area2 / longest < SLIVER_ALTITUDE) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// R3 — duplicate faces
// ---------------------------------------------------------------------------

export function removeDuplicateFaces(mesh: MeshData): { mesh: MeshData; removed: number } {
  const first = dedupe(mesh, true);
  // A file in which almost every face comes twice, once each way round, is a surface
  // written double-sided, not a pile of solids with internal walls: keep one of each.
  if (first.cancelled * 2 >= 0.9 * (mesh.indices.length / 3)) return dedupeResult(mesh, dedupe(mesh, false).keep);
  return dedupeResult(mesh, first.keep);
}

/**
 * The first occurrence of a face wins and the order is kept; with `cancel`, a face that
 * comes again the other way round cancels the one kept: two solids that touch share a face
 * there, once wound each way, and that internal wall is no surface of either (without it
 * the two are one solid, and one copy kept left a non-manifold edge all round it).
 */
function dedupe(mesh: MeshData, cancel: boolean): { keep: Uint8Array; cancelled: number } {
  const { indices } = mesh;
  const triangles = indices.length / 3;

  // Open-addressing table of the triangles kept so far, keyed on their sorted vertex
  // triple (a string per triangle, and a set of a million of them, cost seconds on a
  // large part).
  let size = 16;
  while (size < triangles * 2) size <<= 1;
  const mask = size - 1;
  const table = new Int32Array(size); // kept triangle id + 1
  const sorted = new Uint32Array(triangles * 3); // each kept triangle's sorted triple
  const turn = new Uint8Array(triangles); // 1 when the corners were in odd order
  const keep = new Uint8Array(triangles);
  let cancelled = 0;

  for (let t = 0; t < triangles; t++) {
    let a = indices[t * 3];
    let b = indices[t * 3 + 1];
    let c = indices[t * 3 + 2];
    let odd = 0;
    // sort three ids without allocating an array per triangle
    if (a > b) {
      const x = a;
      a = b;
      b = x;
      odd ^= 1;
    }
    if (b > c) {
      const x = b;
      b = c;
      c = x;
      odd ^= 1;
    }
    if (a > b) {
      const x = a;
      a = b;
      b = x;
      odd ^= 1;
    }
    let h = Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca6b) ^ Math.imul(c, 0xc2b2ae35);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    let slot = (h ^ (h >>> 12)) & mask;
    let duplicate = false;
    for (;;) {
      const entry = table[slot];
      if (entry === 0) break;
      const o = (entry - 1) * 3;
      if (sorted[o] === a && sorted[o + 1] === b && sorted[o + 2] === c) {
        if (keep[entry - 1]) {
          duplicate = true;
          if (cancel && turn[entry - 1] !== odd) {
            keep[entry - 1] = 0;
            cancelled++;
          }
          break;
        }
        // the slot of a face that was cancelled: this one takes it over
        break;
      }
      slot = (slot + 1) & mask;
    }
    if (duplicate) continue;
    table[slot] = t + 1;
    sorted[t * 3] = a;
    sorted[t * 3 + 1] = b;
    sorted[t * 3 + 2] = c;
    turn[t] = odd;
    keep[t] = 1;
  }
  return { keep, cancelled };
}

function dedupeResult(mesh: MeshData, keep: Uint8Array): { mesh: MeshData; removed: number } {
  const { indices } = mesh;
  const triangles = indices.length / 3;
  let kept = 0;
  for (let t = 0; t < triangles; t++) kept += keep[t];
  const removed = triangles - kept;
  if (removed === 0) return { mesh, removed: 0 };
  const out = new Uint32Array(kept * 3);
  let o = 0;
  for (let t = 0; t < triangles; t++) {
    if (!keep[t]) continue;
    out[o++] = indices[t * 3];
    out[o++] = indices[t * 3 + 1];
    out[o++] = indices[t * 3 + 2];
  }
  return { mesh: { positions: mesh.positions, indices: out }, removed };
}

// ---------------------------------------------------------------------------
// R4 — orientation
// ---------------------------------------------------------------------------

function orientConsistently(
  mesh: MeshData,
  topology: MeshTopology,
): { flipped: number; conflicts: number; turned: Uint8Array } {
  const { indices } = mesh;
  const triCount = topology.triCount;
  const turned = new Uint8Array(triCount);
  if (triCount === 0) return { flipped: 0, conflicts: 0, turned };

  const parity = new Uint8Array(triCount);
  parity.fill(255);
  const queue = new Int32Array(triCount);
  const conflictEdge = new Uint8Array(topology.edgeCount);
  const shellTris: number[] = [];
  let flipped = 0;

  for (let seed = 0; seed < triCount; seed++) {
    if (parity[seed] !== 255) continue;

    parity[seed] = 0;
    queue[0] = seed;
    let head = 0;
    let tail = 1;
    shellTris.length = 0;
    shellTris.push(seed);

    while (head < tail) {
      const t = queue[head++];
      const base = t * 3;
      for (let k = 0; k < 3; k++) {
        const he = base + k;
        const e = topology.halfEdgeEdge[he];
        if (e === 0xffffffff) continue;
        const start = topology.edgeOffset[e];
        const end = topology.edgeOffset[e + 1];
        const incidence = end - start;

        const dirT = indices[he] < indices[base + ((k + 1) % 3)] ? 1 : 0;
        for (let i = start; i < end; i++) {
          const n = topology.edgeTris[i];
          if (n === t) continue;
          const dirN = topology.edgeDir[i];
          const need = parity[t] ^ (dirT === dirN ? 1 : 0);
          if (parity[n] === 255) {
            parity[n] = need;
            queue[tail++] = n;
            shellTris.push(n);
          } else if (incidence === 2 && parity[n] !== need) {
            conflictEdge[e] = 1;
          }
        }
      }
    }

    // The shell is made consistent with as few turned triangles as it takes: the seed
    // may be the odd one out, and then the other way round is the cheaper one. Whether
    // a closed shell is inside out is decided in R7, once every shell is known: a
    // negative volume is also what the wall of a cavity inside a solid looks like.
    let odd = 0;
    for (let s = 0; s < shellTris.length; s++) odd += parity[shellTris[s]];
    const invert = 2 * odd > shellTris.length ? 1 : 0;
    for (let s = 0; s < shellTris.length; s++) {
      const t = shellTris[s];
      if (!(parity[t] ^ invert)) continue;
      const base = t * 3;
      const tmp = indices[base + 1];
      indices[base + 1] = indices[base + 2];
      indices[base + 2] = tmp;
      turned[t] = 1;
      flipped++;
    }
  }

  let conflicts = 0;
  for (let e = 0; e < conflictEdge.length; e++) if (conflictEdge[e]) conflicts++;
  return { flipped, conflicts, turned };
}

// ---------------------------------------------------------------------------
// R5 — non-manifold (bow-tie) vertices
// ---------------------------------------------------------------------------

function splitNonManifoldVertices(
  mesh: MeshData,
  topology: MeshTopology,
): { mesh: MeshData; vertices: number; added: number } {
  const triCount = topology.triCount;
  if (triCount === 0) return { mesh, vertices: 0, added: 0 };

  const cornerCount = triCount * 3;
  const fans = new UnionFind(cornerCount);

  // Two corners at the same vertex belong to the same fan when their triangles
  // share an edge incident to that vertex. Union both endpoints of every edge.
  for (let e = 0; e < topology.edgeCount; e++) {
    const start = topology.edgeOffset[e];
    const end = topology.edgeOffset[e + 1];
    if (end - start < 2) continue;

    const firstCorner = topology.edgeCorner[start];
    const firstK = firstCorner % 3;
    const firstNext = firstCorner - firstK + ((firstK + 1) % 3);
    const firstStart = mesh.indices[firstCorner];

    for (let i = start + 1; i < end; i++) {
      const corner = topology.edgeCorner[i];
      const k = corner % 3;
      const next = corner - k + ((k + 1) % 3);
      if (mesh.indices[corner] === firstStart) {
        fans.union(corner, firstCorner);
        fans.union(next, firstNext);
      } else {
        fans.union(corner, firstNext);
        fans.union(next, firstCorner);
      }
    }
  }

  const newPositions: number[] = [];
  const indices = mesh.indices;
  let splitVertices = 0;

  for (let v = 0; v < topology.vertexCount; v++) {
    const start = topology.vertexOffset[v];
    const end = topology.vertexOffset[v + 1];
    if (end - start < 2) continue;

    const roots: number[] = [];
    for (let i = start; i < end; i++) {
      const r = fans.find(topology.vertexCorners[i]);
      let known = false;
      for (let j = 0; j < roots.length; j++) {
        if (roots[j] === r) {
          known = true;
          break;
        }
      }
      if (!known) roots.push(r);
    }
    if (roots.length <= 1) continue;

    splitVertices++;
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    const replacement = new Map<number, number>();
    replacement.set(roots[0], v);

    for (let j = 1; j < roots.length; j++) {
      const id = topology.vertexCount + newPositions.length / 3;
      newPositions.push(x, y, z);
      replacement.set(roots[j], id);
    }

    for (let i = start; i < end; i++) {
      const corner = topology.vertexCorners[i];
      const id = replacement.get(fans.find(corner));
      if (id !== undefined && id !== v) indices[corner] = id;
    }
  }

  if (splitVertices === 0) return { mesh, vertices: 0, added: 0 };

  const added = newPositions.length / 3;
  const positions = new Float32Array(mesh.positions.length + newPositions.length);
  positions.set(mesh.positions);
  positions.set(newPositions, mesh.positions.length);
  return { mesh: { positions, indices }, vertices: splitVertices, added };
}

// ---------------------------------------------------------------------------
// R5b — T-junctions
// ---------------------------------------------------------------------------

/**
 * Close the open edges that a neighbouring face was cut finer along: a vertex of a
 * boundary edge's other side that lies on this edge (within a few µm) splits the triangle
 * the edge belongs to at that vertex. Up to three passes, since a triangle with two such
 * edges is split one edge at a time.
 */
function closeTJunctions(mesh: MeshData, topology: MeshTopology): { mesh: MeshData; split: number } {
  let split = 0;
  let current = mesh;
  let topo = topology;
  for (let pass = 0; pass < 3; pass++) {
    const pass1 = splitAtVertices(current, topo);
    if (pass1.split === 0) break;
    split += pass1.split;
    current = pass1.mesh;
    topo = buildTopology(current);
  }
  return { mesh: current, split };
}

function splitAtVertices(mesh: MeshData, topology: MeshTopology): { mesh: MeshData; split: number } {
  const { positions, indices } = mesh;
  const boundary: number[] = [];
  const onBoundary = new Set<number>();
  for (let e = 0; e < topology.edgeCount; e++) {
    if (topology.edgeOffset[e + 1] - topology.edgeOffset[e] !== 1) continue;
    boundary.push(e);
    onBoundary.add(topology.edgeV[e * 2]);
    onBoundary.add(topology.edgeV[e * 2 + 1]);
  }
  if (boundary.length < 3) return { mesh, split: 0 };

  const diagonal = Math.hypot(...bboxSize(mesh));
  const tolerance = Math.max(5e-4, 2e-6 * diagonal);
  // boundary vertices by x, so an edge looks only at the ones beside its own extent
  const candidates = [...onBoundary].sort((a, b) => positions[a * 3] - positions[b * 3]);
  const xs = candidates.map((v) => positions[v * 3]);
  const firstAtLeast = (x: number): number => {
    let lo = 0;
    let hi = xs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const touched = new Set<number>();
  const out = Array.from(indices);
  let split = 0;
  for (const e of boundary) {
    const slot = topology.edgeOffset[e];
    const tri = topology.edgeTris[slot];
    if (touched.has(tri)) continue;
    const corner = topology.edgeCorner[slot];
    const k = corner % 3;
    const base = tri * 3;
    const a = indices[corner];
    const b = indices[base + ((k + 1) % 3)];
    const c = indices[base + ((k + 2) % 3)];
    const ax = positions[a * 3];
    const ay = positions[a * 3 + 1];
    const az = positions[a * 3 + 2];
    const dx = positions[b * 3] - ax;
    const dy = positions[b * 3 + 1] - ay;
    const dz = positions[b * 3 + 2] - az;
    const length2 = dx * dx + dy * dy + dz * dz;
    if (!(length2 > 4 * tolerance * tolerance)) continue;
    const length = Math.sqrt(length2);
    const found: { v: number; t: number }[] = [];
    const xLo = Math.min(ax, positions[b * 3]) - tolerance;
    const xHi = Math.max(ax, positions[b * 3]) + tolerance;
    for (let i = firstAtLeast(xLo); i < candidates.length && xs[i] <= xHi; i++) {
      const v = candidates[i];
      if (v === a || v === b) continue;
      const px = positions[v * 3] - ax;
      const py = positions[v * 3 + 1] - ay;
      const pz = positions[v * 3 + 2] - az;
      const t = (px * dx + py * dy + pz * dz) / length2;
      if (t * length <= tolerance || (1 - t) * length <= tolerance) continue;
      const qx = px - dx * t;
      const qy = py - dy * t;
      const qz = pz - dz * t;
      if (qx * qx + qy * qy + qz * qz <= tolerance * tolerance) found.push({ v, t });
    }
    if (found.length === 0) continue;
    found.sort((p, q) => p.t - q.t);
    touched.add(tri);
    // the triangle (a, b, c) becomes the fan (a, p1, c), (p1, p2, c), ..., (pm, b, c), same winding
    const chain = [a, ...found.map((f) => f.v), b];
    out[base + ((k + 1) % 3)] = chain[1];
    // keep the corner order of the original: slot k = a, k + 1 = chain[1], k + 2 = c
    for (let i = 1; i < chain.length - 1; i++) out.push(chain[i], chain[i + 1], c);
    split++;
  }
  if (split === 0) return { mesh, split: 0 };
  return { mesh: { positions, indices: Uint32Array.from(out) }, split };
}

// ---------------------------------------------------------------------------
// R7 — shells: volume orientation and tiny-component removal
// ---------------------------------------------------------------------------

function finalizeComponents(
  mesh: MeshData,
  topology: MeshTopology,
  /** triangles R4 has turned already (by id), so a triangle turned back is not counted twice */
  turnedBefore: Uint8Array,
): { mesh: MeshData; dropped: number; droppedVolume: number; flipped: number; turnedNow: number; cavities: number } {
  const triCount = topology.triCount;
  if (triCount === 0) return { mesh, dropped: 0, droppedVolume: 0, flipped: 0, turnedNow: 0, cavities: 0 };

  const shells = new UnionFind(triCount);
  for (let e = 0; e < topology.edgeCount; e++) {
    const start = topology.edgeOffset[e];
    const end = topology.edgeOffset[e + 1];
    if (end - start < 2) continue;
    const first = topology.edgeTris[start];
    for (let i = start + 1; i < end; i++) shells.union(first, topology.edgeTris[i]);
  }

  const compOf = new Int32Array(triCount);
  const rootToComp = new Map<number, number>();
  let compCount = 0;
  for (let t = 0; t < triCount; t++) {
    const root = shells.find(t);
    let comp = rootToComp.get(root);
    if (comp === undefined) {
      comp = compCount++;
      rootToComp.set(root, comp);
    }
    compOf[t] = comp;
  }

  const compFaces = new Uint32Array(compCount);
  for (let t = 0; t < triCount; t++) compFaces[compOf[t]]++;
  const compOffset = new Uint32Array(compCount + 1);
  for (let c = 0; c < compCount; c++) compOffset[c + 1] = compOffset[c] + compFaces[c];
  const compTris = new Uint32Array(triCount);
  const cursor = compOffset.slice();
  for (let t = 0; t < triCount; t++) compTris[cursor[compOf[t]]++] = t;

  const compVolume = new Float64Array(compCount);
  const compClosed = new Uint8Array(compCount);

  for (let c = 0; c < compCount; c++) {
    let volume6 = 0;
    let closed = 1;
    for (let i = compOffset[c]; i < compOffset[c + 1]; i++) {
      const t = compTris[i];
      const base = t * 3;
      volume6 += signedTet6(mesh.positions, mesh.indices[base], mesh.indices[base + 1], mesh.indices[base + 2]);
      for (let k = 0; k < 3; k++) {
        const e = topology.halfEdgeEdge[base + k];
        if (e === 0xffffffff || topology.edgeOffset[e + 1] - topology.edgeOffset[e] !== 2) {
          closed = 0;
        }
      }
    }
    compVolume[c] = volume6 / 6;
    compClosed[c] = closed;
  }

  let totalAbs = 0;
  let largest = 0;
  let largestAbs = -1;
  for (let c = 0; c < compCount; c++) {
    const abs = Math.abs(compVolume[c]);
    totalAbs += abs;
    if (abs > largestAbs) {
      largestAbs = abs;
      largest = c;
    }
  }

  const threshold = totalAbs * SMALL_SHELL_FRACTION;
  const drop = new Uint8Array(compCount);
  let dropped = 0;
  let droppedVolume = 0;
  if (totalAbs > 0) {
    for (let c = 0; c < compCount; c++) {
      if (c === largest) continue;
      const abs = Math.abs(compVolume[c]);
      if (abs < threshold) {
        drop[c] = 1;
        dropped++;
        droppedVolume += abs;
      }
    }
  }

  // Flip closed, kept shells that are still inside-out. Open shells have no
  // meaningful signed volume, so they are left for R8 to report.
  //
  // A closed shell wound inward is not always inside out: the wall of a cavity inside a
  // solid is wound that way, and turning it round fills the cavity in (a hollowed part
  // came back solid, with a second solid inside it). Shells are therefore nested first.
  // A shell that holds no other one decides for the shells inside it: when it is wound
  // inward, the part was exported inside out and it and everything it holds is turned;
  // when it is wound outward, the inward-wound shells inside it are cavities and stay.
  const kept: number[] = [];
  let anyInward = false;
  for (let c = 0; c < compCount; c++) {
    if (drop[c] || !compClosed[c]) continue;
    kept.push(c);
    if (compVolume[c] < 0) anyInward = true;
  }
  const turn = new Uint8Array(compCount);
  let cavities = 0;
  if (anyInward) {
    const parent = containingShells(mesh, { offset: compOffset, triangles: compTris }, kept, compVolume);
    if (parent === null) {
      // too many shells to nest: every inward one is taken to be inside out, as before
      for (const c of kept) if (compVolume[c] < 0) turn[c] = 1;
    } else {
      for (const c of kept) {
        let root = c;
        for (let guard = 0; parent[root] >= 0 && guard <= compCount; guard++) root = parent[root];
        turn[c] = compVolume[root] < 0 ? 1 : 0;
        // wound inward once the shells are set right, and held by another: a cavity
        if (parent[c] >= 0 && (turn[c] ? compVolume[c] > 0 : compVolume[c] < 0)) cavities++;
      }
    }
  }
  // what this adds to the triangles turned so far: one that was turned already is now back as it was
  let flipped = 0;
  let turnedNow = 0;
  for (let c = 0; c < compCount; c++) {
    if (!turn[c]) continue;
    for (let i = compOffset[c]; i < compOffset[c + 1]; i++) {
      const t = compTris[i];
      const base = t * 3;
      const tmp = mesh.indices[base + 1];
      mesh.indices[base + 1] = mesh.indices[base + 2];
      mesh.indices[base + 2] = tmp;
      flipped += t < turnedBefore.length && turnedBefore[t] ? -1 : 1;
      turnedNow++;
    }
  }

  if (dropped === 0) {
    return { mesh, dropped: 0, droppedVolume: 0, flipped, turnedNow, cavities };
  }

  let droppedFaces = 0;
  for (let c = 0; c < compCount; c++) if (drop[c]) droppedFaces += compFaces[c];
  const keepFaces = triCount - droppedFaces;
  const indices = new Uint32Array(keepFaces * 3);
  let write = 0;
  for (let t = 0; t < triCount; t++) {
    if (drop[compOf[t]]) continue;
    const base = t * 3;
    indices[write++] = mesh.indices[base];
    indices[write++] = mesh.indices[base + 1];
    indices[write++] = mesh.indices[base + 2];
  }

  const compacted = compactVertices({ positions: mesh.positions, indices });
  return { mesh: compacted.mesh, dropped, droppedVolume, flipped, turnedNow, cavities };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Remove vertices no triangle references. Preserves triangle order and ids. */
export function compactVertices(mesh: MeshData): { mesh: MeshData; removed: number } {
  const { positions, indices } = mesh;
  const vertexCount = positions.length / 3;
  if (vertexCount === 0) return { mesh, removed: 0 };

  const used = new Uint8Array(vertexCount);
  for (let i = 0; i < indices.length; i++) used[indices[i]] = 1;

  let count = 0;
  const remap = new Uint32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    if (used[v]) remap[v] = count++;
  }
  if (count === vertexCount) return { mesh, removed: 0 };

  const newPositions = new Float32Array(count * 3);
  for (let v = 0; v < vertexCount; v++) {
    if (!used[v]) continue;
    const dst = remap[v] * 3;
    newPositions[dst] = positions[v * 3];
    newPositions[dst + 1] = positions[v * 3 + 1];
    newPositions[dst + 2] = positions[v * 3 + 2];
  }
  const newIndices = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) newIndices[i] = remap[indices[i]];

  return { mesh: { positions: newPositions, indices: newIndices }, removed: vertexCount - count };
}

/** a · (b × c), the six-times-signed-tetrahedron term. */
function signedTet6(positions: Float32Array, a: number, b: number, c: number): number {
  const ax = positions[a * 3];
  const ay = positions[a * 3 + 1];
  const az = positions[a * 3 + 2];
  const bx = positions[b * 3];
  const by = positions[b * 3 + 1];
  const bz = positions[b * 3 + 2];
  const cx = positions[c * 3];
  const cy = positions[c * 3 + 1];
  const cz = positions[c * 3 + 2];
  return ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
}
