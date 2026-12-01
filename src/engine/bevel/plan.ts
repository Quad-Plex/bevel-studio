/**
 * Bevel planning: turn a selection of edge ids into sweeps, trim planes and
 * vertex blends. Pure geometry; no Manifold calls happen here, so the plan is
 * cheap, deterministic and testable on its own.
 *
 * Model
 * -----
 * Nodes. Vertices joined by a micro edge (a sharp edge shorter than μ, the
 * irregularity scale tied to the requested width) form one node. A 0.05 mm
 * sliver step or a 1 µm offset between two caps therefore reads as a single
 * corner, and the edges on either side of it join as if it were not there.
 *
 * Features. At a node, every non-micro edge that is selected or sharper than
 * FEATURE_DEG is a feature leaving the node. Shallower unselected creases are
 * tessellation of a curved surface and are ignored.
 *
 * Widths. Each selected edge gets a geometric limit from short ray casts
 * along its two faces (wall thickness, the gap to the next wall); triangle
 * shapes play no part. Node widths are the minimum of the incident edges and
 * are then made Lipschitz along the selection graph, so a clamp ramps in and
 * out instead of stepping. Each sweep interpolates its two node widths.
 *
 * Ends. A sweep end at a node is one of
 *   - joined: it runs past the node and is trimmed by the miter (bisector)
 *     plane against every other selected edge of the same kind there, and by
 *     the planes of other features' faces (an end face, a reflex wall);
 *   - faded: the selected chain stops in the middle of a crease (the crease
 *     continues unselected) or the crease itself ends; the radius fades to 0.
 *
 * Blends. A node whose features are all selected and of one kind, and whose
 * faces span three or more directions, gets a rolling-ball vertex blend.
 * This covers cube corners and also irregular ones (an extra shallow face, a
 * split face) that a "three edges, three normals" rule rejects. Each sweep at
 * a blended node stops on the plane where the ball leaves its cylinder (see
 * sweep.ts), so blend and sweeps meet in a butt joint.
 *
 * Partial corners. Exactly two outside rims that turn a corner, over outside
 * edges nobody selected, are blended as well and the unselected edges get a
 * short sweep that fades out (a run-out), instead of two rounded rims meeting in
 * a ridge.
 *
 * Wraps. Two outside rims that turn a corner over an unselected *inside* edge
 * are carried round it on a circle (a revolved section) instead of a mitre.
 */
import type { BevelParams, MeshData, Vec3 } from '../types';
import { EDGE_ABSENT, EDGE_THIRD, FLAT_DEGREES, type MeshTopology } from './topology';
import { raycast, type TriangleBvh } from './bvh';
import {
  add,
  arcPoints,
  blendFrame,
  ringAlong,
  canalCutter,
  cross,
  dot,
  footprintFactor,
  len,
  mul,
  sectionFrame,
  sub,
  unit,
  type BlendFrame,
  type CanalSpec,
  type Ease,
  type Plane,
} from './sweep';

/** Unselected creases below this are smooth surface, not features. */
export const FEATURE_DEG = 20;
/** Face normals closer than this belong to the same surface at a node. */
const SAME_SURFACE_DEG = 20;
/** Band thickness as a fraction of the radius (see sweep.ts). */
export const BAND = 0.12;
/** A clamp may ramp by this many mm of radius per mm along a chain. */
const RAMP = 0.5;
const COS_CONTINUE = Math.cos((35 * Math.PI) / 180);
/** How far, in radii, the rounding runs out along an unselected edge at a partial corner. */
const RUN_OUT = 2.5;
/** Faces whose normal is closer than this to the ray's direction are walls in its way, not corner faces. */
const CORNER_COS = 0.9;
/** A wedge opens at least this much, station to station, away from its corner. */
const WEDGE_OPENING = 1.4;
/** Two blends may use at most this much of the edge between them. */
const BLEND_ROOM = 0.9;
/** Nodes joined by a short edge (under this many radii, and under SHORT_EDGE of the part) share one radius. */
const NEAR_NODES = 3;
/** What counts as a short edge, as a fraction of the part's bounding-box diagonal. */
const SHORT_EDGE = 0.02;
/** How far, as a fraction of the radius, a sweep reaches into the blend it meets. */
const RING_OVERLAP = 0.002;
/** An inside fillet is gone this many radii short of a vertex where three or more outside and inside edges meet. */
const SADDLE_BACK = 2;
/** The fillet's radius grows from nothing back to the full one over this many radii. */
const SADDLE_FADE = 2;
/** An edge short against its radius keeps most of its fillet: the setback is at most this fraction of its length. */
const SADDLE_REACH = 0.4;
/** A ring plane behind the node is followed up to this many radii past it. */
const RING_BEHIND = 3;
/** The sweep reaches this far (radii) past a ring plane behind the node, so the trim cuts a real face. */
const RING_BEYOND_SLACK = 0.05;
/**
 * Two separate sweeps that meet on a mitre plane (siblings at a corner, a rim and
 * the arc around an inside fillet) reach this far (fraction of the radius) past it. Trimmed to exactly the same plane they leave a membrane of the
 * base between them, as the two cutters' faces on it are only nearly coincident.
 * Reaching past it is invisible: beyond the mitre the other sweep already cuts
 * (or fills) deeper. Any overlap above a few thousandths works the same.
 */
const JOINT_OVERLAP = 0.01;
/** ...but at least this many mm: the weld merges what is closer than 1e-3. */
const JOINT_MIN = 0.006;
/** What a rim edge keeps between the arcs of two fillets, at the least, in radii (see `rimAroundFill`). */
const RIM_LEFT = 0.1;
/** The profile of a sweep eases back to circular over this many radii next to a corner blend. */
const EASE_RADII = 1;
/** A mitred joint may shift a section along the edge by this fraction of the shorter edge. */
const JOINT_SHIFT = 0.4;
/** The largest step (mm) allowed where a corner's sphere meets the next facet's sweep past a short edge. */
const STEP_TOLERANCE = 0.06;
/** An inside fillet leaves the cap at this slant (cosine of the angle to its normal) or more: its rim is a rolling ball, not a chain of facet sweeps. */
const CANAL_SLANT = Math.cos((30 * Math.PI) / 180);
/** Creases below FEATURE_DEG leave the surface smooth for the width limit. */
const SMOOTH_COS = Math.cos((FEATURE_DEG * Math.PI) / 180);
/**
 * How far (mm, at most 2 % of the radius) a cutter overshoots an end wall that
 * its edge runs out through. Ending exactly in the wall's plane leaves the two
 * faces coplanar, and the boolean then keeps a skin of the wall over the
 * groove's end: a flat triangle reaching out to the original corner. A wall
 * with material behind it (the edge ends against it) is not overshot: that
 * would notch the material.
 */
const WALL_OVERSHOOT = 0.01;

export interface ClipPlane {
  /** keep n·x ≤ c */
  n: Vec3;
  c: number;
}

export interface PlannedSweep {
  edge: number;
  index: number;
  concave: boolean;
  a: Vec3;
  b: Vec3;
  n1: Vec3;
  n2: Vec3;
  radiusA: number;
  radiusB: number;
  taperA: number;
  taperB: number;
  extendA: number;
  extendB: number;
  /** trim planes applied to the A / B end */
  clipsA: ClipPlane[];
  clipsB: ClipPlane[];
  /**
   * The A / B end stops at the plane where a vertex blend takes over (its clip
   * is that plane). Such an end is never joined to a neighbour in a chain.
   */
  ringA?: boolean;
  ringB?: boolean;
  /** the profile eases to circular where the sweep meets a corner blend (see sweep.ts) */
  easeA?: Ease;
  easeB?: Ease;
}

export interface PlannedBlend {
  node: number;
  point: Vec3;
  planes: Plane[];
  radius: number;
  concave: boolean;
  /** ball centre and fillet directions; null when the corner has no apex */
  frame: BlendFrame | null;
}

/**
 * Two beveled rims that meet over an unbeveled inside edge. The rolling ball
 * turns the corner on a circle around that edge instead of stopping at a mitre
 * (see buildWrap): `start` is revolved about `axis` through `pivot` by `angle`
 * until it is `end`. `axis` is the normal of the face the two rims share.
 */
export interface PlannedWrap {
  node: number;
  pivot: Vec3;
  axis: Vec3;
  angle: number;
  steps: number;
  radius: number;
  /** inside fillets turning an outside corner (added) rather than outside rims (cut) */
  concave: boolean;
  /** each rim: where its section sits on its edge, direction away from the node, and its normals (shared face first) */
  start: { origin: Vec3; dir: Vec3; n1: Vec3; n2: Vec3 };
  end: { origin: Vec3; dir: Vec3; n1: Vec3; n2: Vec3 };
}

/**
 * The rim round the arc an inside fillet leaves on a face it runs out through at a
 * slant, as a ball rolling over the fillet's whole profile (see `CanalSpec`).
 */
export type PlannedRimArc = Omit<CanalSpec, 'segments' | 'profileShape' | 'band' | 'inset'> & { node: number };

export interface BevelPlan {
  sweeps: PlannedSweep[];
  blends: PlannedBlend[];
  wraps: PlannedWrap[];
  rimArcs: PlannedRimArc[];
  appliedWidth: Float32Array;
  endWidths: Float32Array;
  endTapers: Uint8Array;
  unusable: number;
  micro: number;
  narrow: number;
  mixedNodes: number;
  /** vertices where three or more outside and three or more inside edges meet: the inside fillets fade out before them */
  saddleNodes: number;
  /** where those corners are and what meets there, for diagnostics (e.g. `(6.0, 6.0, 6.0) cc90* cx90* cx90`, * = beveled) */
  mixedCorners: string[];
  /** irregularity scale used for this request */
  microLength: number;
}

interface Feature {
  edge: number;
  /** vertex of the edge inside the node */
  vertex: number;
  dir: Vec3;
  selected: boolean;
  concave: boolean;
  /** has a sweep (selected, usable, not micro, not too narrow) */
  job: boolean;
}

export function microLengthFor(width: number): number {
  return Math.min(0.1, Math.max(0.002, 0.2 * width));
}

/** What a first planning pass learned that the second needs. */
interface PlanHint {
  /** per selected edge: the widest radius its surroundings allow */
  limit: Map<number, number>;
  /** `node:edge` → how far (per unit radius) the node's blend reaches along that edge */
  reach: Map<string, number>;
  /** node → the widest radius whose corner ball still fits inside the part */
  caps: Map<number, number>;
}

/**
 * Plan a bevel. When Auto-limit narrows some edges the plan is made twice: the
 * clamp lets the radius ramp up along an edge, but a vertex blend owns the
 * stretch of each edge up to its ring plane at a fixed radius, so the ramp can
 * only start there. The first pass finds where the blends reach, the second
 * ramps from those points.
 */
export function planBevel(
  mesh: MeshData,
  topo: MeshTopology,
  edgeIds: Uint32Array,
  params: BevelParams,
  requested: number,
  bvh: TriangleBvh | null,
  taperMode: 'auto' | 'none' = 'auto',
  maxWidth?: Float32Array,
  rimCanal = true,
): BevelPlan {
  let pass = planOnce(mesh, topo, edgeIds, params, requested, bvh, taperMode, maxWidth, null, rimCanal);
  let narrowed = false;
  for (const r of pass.limit.values()) if (r < requested - 1e-9) narrowed = true;
  // Whether a second pass runs must not depend on the width asked for either: a
  // pass that knows where the blends reach also shares their room along short
  // edges, so a request that skipped it got a wider bevel than a smaller one that
  // did not. Any corner blend means a second pass.
  if (!narrowed && pass.caps.size === 0 && pass.reach.size === 0) return pass.plan;
  const caps = new Map<number, number>();
  for (let round = 0; round < 3; round++) {
    for (const [node, cap] of pass.caps) caps.set(node, Math.min(cap, caps.get(node) ?? Infinity));
    pass = planOnce(mesh, topo, edgeIds, params, requested, bvh, taperMode, maxWidth, {
      limit: pass.limit,
      reach: pass.reach,
      caps,
    }, rimCanal);
    if (pass.caps.size === 0) break;
  }
  return pass.plan;
}

function planOnce(
  mesh: MeshData,
  topo: MeshTopology,
  edgeIds: Uint32Array,
  params: BevelParams,
  requested: number,
  bvh: TriangleBvh | null,
  taperMode: 'auto' | 'none',
  maxWidth: Float32Array | undefined,
  hint: PlanHint | null,
  rimCanal: boolean,
): { plan: BevelPlan; limit: Map<number, number>; reach: Map<string, number>; caps: Map<number, number> } {
  const pos = mesh.positions;
  const vertexCount = pos.length / 3;
  const selectionCount = edgeIds.length;
  const appliedWidth = new Float32Array(selectionCount);
  const endWidths = new Float32Array(selectionCount * 2);
  const endTapers = new Uint8Array(selectionCount * 2);
  const mu = microLengthFor(requested);

  const P = (v: number): Vec3 => [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
  const edgeNormal = (e: number, side: 0 | 1): Vec3 => [
    topo.normals[e * 6 + side * 3],
    topo.normals[e * 6 + side * 3 + 1],
    topo.normals[e * 6 + side * 3 + 2],
  ];
  const isSharp = (e: number) => topo.convex[e] === 0 || topo.convex[e] === 1;

  // --- selection --------------------------------------------------------------
  let unusable = 0;
  let micro = 0;
  let narrow = 0;
  const selectedIndex = new Map<number, number>();
  for (let i = 0; i < selectionCount; i++) {
    const e = edgeIds[i];
    if (!Number.isInteger(e) || e < 0 || e >= topo.edgeCount || !isSharp(e)) {
      unusable++;
      continue;
    }
    if (!selectedIndex.has(e)) selectedIndex.set(e, i);
  }

  // --- nodes: union vertices across micro sharp edges -------------------------
  const parent = new Int32Array(vertexCount);
  for (let v = 0; v < vertexCount; v++) parent[v] = v;
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (let e = 0; e < topo.edgeCount; e++) {
    if (topo.length[e] >= mu) continue;
    if (topo.dihedral[e] < FLAT_DEGREES && !selectedIndex.has(e)) continue;
    const ra = find(topo.v[e * 2]);
    const rb = find(topo.v[e * 2 + 1]);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }

  const isMicro = (e: number) => find(topo.v[e * 2]) === find(topo.v[e * 2 + 1]);

  let diagonal = 0;
  {
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (pos[i + k] < lo[k]) lo[k] = pos[i + k];
        if (pos[i + k] > hi[k]) hi[k] = pos[i + k];
      }
    }
    diagonal = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  }
  // --- width limits ---------------------------------------------------------
  const limit = hint?.limit ?? new Map<number, number>();
  if (!hint) {
    for (const e of selectedIndex.keys()) {
      if (isMicro(e)) continue;
      let r = requested;
      if (params.clampOverlap && bvh) r = Math.min(r, geometricLimit(bvh, mesh, topo, e, requested, diagonal));
      if (maxWidth && e < maxWidth.length && Number.isFinite(maxWidth[e]) && maxWidth[e] >= 0) {
        r = Math.min(r, 0.98 * maxWidth[e]);
      }
      limit.set(e, r);
    }
  }

  // Node widths, then a Lipschitz pass along the selection graph.
  const nodeWidth = new Map<number, number>();
  const adjacency = new Map<number, { node: number; length: number; edge: number }[]>();
  for (const [e, r] of limit) {
    const na = find(topo.v[e * 2]);
    const nb = find(topo.v[e * 2 + 1]);
    nodeWidth.set(na, Math.min(nodeWidth.get(na) ?? Infinity, r));
    nodeWidth.set(nb, Math.min(nodeWidth.get(nb) ?? Infinity, r));
    const L = topo.length[e];
    (adjacency.get(na) ?? adjacency.set(na, []).get(na)!).push({ node: nb, length: L, edge: e });
    (adjacency.get(nb) ?? adjacency.set(nb, []).get(nb)!).push({ node: na, length: L, edge: e });
  }
  const shortEdge = SHORT_EDGE * diagonal;

  // A chain that turns gently (a circle cut into facets) is built as one sweep
  // whose sections are mitred at every joint: a section point that sits
  // `footprint` to the inside of the turn moves along the edge by
  // footprint · tan(turn / 2). Once that is a good part of the edge the inside of
  // the sweep folds over itself, so the radius at a joint is limited by it. That
  // is no matter of Auto-limit (which keeps a bevel out of its surroundings): a
  // sweep that folds over itself is not a valid solid, and a width past a
  // cylinder's radius sent the sweeps of its rim through each other.
  {
    for (const [node, joints] of adjacency) {
      if (joints.length !== 2) continue;
      const [ja, jb] = joints;
      if (ja.edge === jb.edge) continue;
      const along = (e: number): Vec3 | null => {
        const va = topo.v[e * 2];
        const vb = topo.v[e * 2 + 1];
        const here = find(va) === node ? va : find(vb) === node ? vb : -1;
        if (here < 0) return null;
        return unit(sub(P(here === va ? vb : va), P(here)));
      };
      const da = along(ja.edge);
      const db = along(jb.edge);
      if (!da || !db) continue;
      // only turns that are built as one chain (under 45°) are joints; sharper ones become blends or wraps
      const turn = Math.acos(Math.max(-1, Math.min(1, -dot(da, db))));
      if (!(turn > 1e-4) || turn > (45 * Math.PI) / 180) continue;
      const k = Math.max(
        footprintFactor(edgeNormal(ja.edge, 0), edgeNormal(ja.edge, 1)),
        footprintFactor(edgeNormal(jb.edge, 0), edgeNormal(jb.edge, 1)),
      ) + BAND;
      const room = JOINT_SHIFT * Math.min(ja.length, jb.length);
      const cap = room / (k * Math.tan(turn / 2));
      const w = nodeWidth.get(node);
      if (w !== undefined && cap < w) nodeWidth.set(node, cap);
    }
  }
  if (hint) {
    for (const [node, cap] of hint.caps) {
      const w = nodeWidth.get(node);
      if (w !== undefined && cap < w) nodeWidth.set(node, cap);
    }
  }
  {
    // Dijkstra-style relaxation from the narrowest nodes outwards. The radius
    // is constant over the stretch of an edge a blend owns, so the ramp only
    // has the rest of the edge (at least a quarter of it).
    const reachPer = (node: number, edge: number) => hint?.reach.get(`${node}:${edge}`) ?? 0;
    const order = [...nodeWidth.keys()].sort((x, y) => nodeWidth.get(x)! - nodeWidth.get(y)! || x - y);
    for (let pass = 0; pass < (hint ? 12 : 4); pass++) {
      let changed = false;
      for (const node of order) {
        const w = nodeWidth.get(node)!;
        for (const { node: other, length, edge } of adjacency.get(node) ?? []) {
          // The widest the far node may be: x <= w + RAMP * max(L/4, L - cN*w - cO*x),
          // solved for x. (Iterating with the far node's current width would settle
          // below the solution, and lower the more that node was asked for.)
          const cN = Math.min(1.9, reachPer(node, edge));
          const cO = reachPer(other, edge);
          const solved = (w * (1 - RAMP * cN) + RAMP * length) / (1 + RAMP * cO);
          const bound = Math.max(w + RAMP * 0.25 * length, solved);
          if (bound < nodeWidth.get(other)! - 1e-9) {
            nodeWidth.set(other, bound);
            changed = true;
          }
        }
      }
      // Corners close together share one radius. A short edge between two nodes
      // leaves no stretch to change the radius gradually, and two small blends
      // of slightly different size side by side are the configuration the
      // boolean handles worst (a ridge of near-coincident surfaces).
      for (const e of limit.keys()) {
        const na = find(topo.v[e * 2]);
        const nb = find(topo.v[e * 2 + 1]);
        const wa = nodeWidth.get(na)!;
        const wb = nodeWidth.get(nb)!;
        if (Math.abs(wa - wb) > 1e-9 && topo.length[e] < NEAR_NODES * Math.max(wa, wb) && topo.length[e] < shortEdge) {
          const w = Math.min(wa, wb);
          nodeWidth.set(na, w);
          nodeWidth.set(nb, w);
          changed = true;
        }
      }
      // Two blends at the ends of an edge must leave room for the sweep between
      // them; blends that reach into each other cross.
      if (hint) {
        for (const e of limit.keys()) {
          const na = find(topo.v[e * 2]);
          const nb = find(topo.v[e * 2 + 1]);
          const ca = hint.reach.get(`${na}:${e}`) ?? 0;
          const cb = hint.reach.get(`${nb}:${e}`) ?? 0;
          if (!(ca > 0) || !(cb > 0)) continue;
          const wa = nodeWidth.get(na)!;
          const wb = nodeWidth.get(nb)!;
          // Each end gets at most what both could have together: sharing the room
          // by the widths asked for would shrink one end as the other is asked for more.
          const t = (BLEND_ROOM * topo.length[e]) / (ca + cb);
          if (wa > t + 1e-9 || wb > t + 1e-9) {
            nodeWidth.set(na, Math.min(wa, t));
            nodeWidth.set(nb, Math.min(wb, t));
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
  }

  // A corner's sphere reaches along an edge to its ring plane, and where that is
  // past the end of a short edge (a facet of a curve) the ring plane lies on a
  // later edge of the chain. The sweep is then not cut to its own mitre at the
  // node (the mitre plane of the corner's other rim, which is right when a plain
  // mitre closes the corner) but trimmed at the ring plane, like any sweep that
  // meets a blend: the blend owns everything on the node's side of that plane.
  // Mitre-trimmed, the chain was cut off a hair short of the plane, and its tie-in
  // with the wall ended in a flap 0.06 mm wide against the blend (hook tip, 2.4 mm).
  const ringPastEnd = new Set<string>();
  const saddleNodes = new Set<number>();
  // the continuation's end at the node past the short edge: how far from it the ring plane is
  const carryEase = new Map<number, { node: number; at: number; radius: number }>();
  if (hint) {
    const cosCurve = Math.cos((35 * Math.PI) / 180);
    const blendNodesHinted = new Set<number>();
    for (const key of hint.reach.keys()) blendNodesHinted.add(Number(key.split(':')[0]));
    const awayFrom = (edge: number, node: number): Vec3 => {
      const near = find(topo.v[edge * 2]) === node ? 0 : 1;
      return unit(sub(P(topo.v[edge * 2 + (1 - near)]), P(topo.v[edge * 2 + near])));
    };
    for (const [key, perRadius] of hint.reach) {
      const [nodeText, edgeText] = key.split(':');
      const node = Number(nodeText);
      const edge = Number(edgeText);
      const wBlend = nodeWidth.get(node);
      if (wBlend === undefined || !(perRadius > 0) || !limit.has(edge)) continue;
      const ring = perRadius * wBlend;
      const along = awayFrom(edge, node);
      // Walk the chain from the blend: the edges it covers before the ring plane,
      // measured along the first edge's direction (the plane is perpendicular to it).
      let progress = topo.length[edge];
      if (!(ring > progress + 1e-6)) continue;
      let current = edge;
      let at = node;
      let dir = along;
      let found: { turn: number; next: { node: number; length: number; edge: number }; carry: number } | null = null;
      for (let step = 0; step < 8 && !found; step++) {
        const turn = find(topo.v[current * 2]) === at ? find(topo.v[current * 2 + 1]) : find(topo.v[current * 2]);
        const around = adjacency.get(turn) ?? [];
        const onward = around.filter((j) => j.edge !== current);
        if (around.length !== 2 || onward.length !== 1 || blendNodesHinted.has(turn)) break;
        const next = onward[0];
        if (topo.convex[next.edge] !== topo.convex[edge]) break;
        const nextDir = awayFrom(next.edge, turn);
        if (!(dot(dir, nextDir) > cosCurve) || !(dot(nextDir, along) > 0.5)) break;
        const reachAlong = next.length * dot(nextDir, along);
        if (ring < progress + reachAlong - 1e-9) {
          const carry = (ring - progress) / dot(nextDir, along);
          if (carry < 0.8 * next.length) found = { turn, next, carry };
          break;
        }
        progress += reachAlong;
        current = next.edge;
        at = turn;
        dir = nextDir;
      }
      if (!found) continue;
      ringPastEnd.add(`${node}:${edge}`);
      carryEase.set(found.next.edge, { node: found.turn, at: found.carry, radius: wBlend });
    }
  }

  // --- features per node ------------------------------------------------------
  const features = new Map<number, Feature[]>();
  const addFeature = (node: number, f: Feature) => {
    const list = features.get(node);
    if (list) list.push(f);
    else features.set(node, [f]);
  };
  const jobEdges = new Set<number>();
  for (const [e] of limit) {
    const na = find(topo.v[e * 2]);
    const nb = find(topo.v[e * 2 + 1]);
    const w = Math.min(nodeWidth.get(na)!, nodeWidth.get(nb)!);
    if (!(w > requested * 0.01)) {
      narrow++;
      continue;
    }
    jobEdges.add(e);
  }
  for (const e of selectedIndex.keys()) if (isMicro(e)) micro++;

  for (let e = 0; e < topo.edgeCount; e++) {
    if (!isSharp(e) || isMicro(e)) continue;
    const selected = selectedIndex.has(e);
    if (!selected && topo.dihedral[e] < FEATURE_DEG) continue;
    const a = topo.v[e * 2];
    const b = topo.v[e * 2 + 1];
    const da = unit(sub(P(b), P(a)));
    const concave = topo.convex[e] === 0;
    const job = jobEdges.has(e);
    addFeature(find(a), { edge: e, vertex: a, dir: da, selected, concave, job });
    addFeature(find(b), { edge: e, vertex: b, dir: mul(da, -1), selected, concave, job });
  }

  // Node points: centroid of the member vertices that carry features.
  const nodePoint = new Map<number, Vec3>();
  for (const [node, list] of features) {
    const seen = new Set<number>();
    let s: Vec3 = [0, 0, 0];
    for (const f of list) {
      if (seen.has(f.vertex)) continue;
      seen.add(f.vertex);
      s = add(s, P(f.vertex));
    }
    nodePoint.set(node, mul(s, 1 / seen.size));
  }

  const facePlane = (t: number): Plane => {
    const n: Vec3 = [topo.faceNormals[t * 3], topo.faceNormals[t * 3 + 1], topo.faceNormals[t * 3 + 2]];
    return { n, d: dot(n, P(mesh.indices[t * 3])) };
  };
  const trisOf = (e: number): number[] => {
    const out: number[] = [];
    for (let s = 0; s < 2; s++) {
      const t = topo.tris[e * 2 + s];
      if (t !== EDGE_ABSENT && t !== EDGE_THIRD) out.push(t);
    }
    return out;
  };
  const cosSame = Math.cos((SAME_SURFACE_DEG * Math.PI) / 180);

  // --- blends -----------------------------------------------------------------
  // A run-out leaves this much of its edge free when bevels start at the other end
  // (two radii), so the rounding does not run into theirs.
  const runOutReserve = (f: Feature, radius: number): number => {
    const other = find(topo.v[f.edge * 2]) === find(f.vertex) ? find(topo.v[f.edge * 2 + 1]) : find(topo.v[f.edge * 2]);
    return (features.get(other) ?? []).some((g) => g.job && g.edge !== f.edge) ? 2 * radius : 0;
  };
  const blendNodes = new Set<number>();
  const blends: PlannedBlend[] = [];
  // Unselected sharp edges that a partial corner rounds into (see below).
  const runOutByNode = new Map<number, Feature[]>();
  for (const [node, list] of features) {
    const active = list.filter((f) => f.job);
    if (active.length === 0) continue;
    const kinds = new Set(active.map((f) => f.concave));
    if (active.length < 2 || kinds.size > 1) continue;
    // An unselected or skipped feature at the node normally stays sharp, so the
    // corner is mitred. The exception is a partial corner: outside rims that
    // turn a corner (two that are not a chain joint, or three or more) over
    // edges nobody selected. Mitred, the rounded rims meet in a ridge (or, with
    // three or more, in a crossing); blended, they meet in the rolling ball and
    // the rounding runs out along the unselected edge.
    const idle = list.filter((f) => !f.job);
    if (idle.length > 0) {
      const between = active.length === 2 ? dot(active[0].dir, active[1].dir) : 1;
      const partial =
        !active[0].concave &&
        idle.every((f) => !f.concave && !selectedIndex.has(f.edge)) &&
        (active.length >= 3 || (between > -Math.SQRT1_2 && between < Math.cos((20 * Math.PI) / 180)));
      if (!partial) continue;
    }
    // plane groups from the faces of the beveled edges (and the run-out edges)
    const groups: { plane: Plane; area: number }[] = [];
    for (const f of [...active, ...idle]) {
      for (const t of trisOf(f.edge)) {
        const plane = facePlane(t);
        const area = triangleArea(mesh, t);
        const g = groups.find((x) => dot(x.plane.n, plane.n) > cosSame);
        if (!g) groups.push({ plane, area });
        else if (area > g.area) {
          g.plane = plane;
          g.area = area;
        }
      }
    }
    if (groups.length < 3 || !spans(groups.map((g) => g.plane.n))) continue;
    const radius = nodeWidth.get(node)!;
    const blendPlanes = groups.map((g) => g.plane);
    const frame = blendFrame(blendPlanes, nodePoint.get(node)!, radius, active[0].concave);
    if (idle.length > 0) {
      // every run-out edge needs its fillet direction at the apex and room to run out
      const point = nodePoint.get(node)!;
      const ok =
        frame !== null &&
        idle.every((f) => {
          const offset = ringAlong(frame, point, f.dir);
          if (offset === null) return false;
          return offset > 1e-6 && topo.length[f.edge] - offset - runOutReserve(f, radius) > 0.5 * radius;
        });
      if (!ok) continue;
      runOutByNode.set(node, idle);
    }
    blendNodes.add(node);
    blends.push({
      node,
      point: nodePoint.get(node)!,
      planes: blendPlanes,
      radius,
      concave: active[0].concave,
      frame,
    });
  }

  const blendByNode = new Map<number, PlannedBlend>();
  for (const blend of blends) blendByNode.set(blend.node, blend);

  // --- sweeps -----------------------------------------------------------------
  const sweeps: PlannedSweep[] = [];
  const rimArcs: PlannedRimArc[] = [];
  const eps = 0;
  const arcSegments = Math.max(1, Math.min(12, Math.round(params.segments) || 1));
  const arcProfile = Number.isFinite(params.profile) ? Math.max(0, Math.min(1, params.profile)) : 0.5;

  /**
   * Convex rim sweeps along the arc an inside fillet leaves on a cap face,
   * joined to the two beveled rims on either side. The rims are re-targeted to
   * start at the arc's ends. Returns null (keep the mitre) when the corner is
   * not the simple "fillet between two beveled rims" case.
   */
  const rimAroundFill = (
    fill: PlannedSweep,
    end: 0 | 1,
    rims: Feature[],
    r: number,
    idleRim: Feature | null = null,
  ): PlannedSweep[] | null => {
    const dFill = unit(sub(fill.b, fill.a));
    const frame = sectionFrame(fill.n1, fill.n2, dFill, true);
    if (!frame) return null;
    // the rims the arc joins: the beveled ones, and an unselected one the bevel
    // runs out along (see below)
    const joined = idleRim ? [...rims, idleRim] : rims;
    let cap: Plane | null = null;
    for (const f of joined) {
      for (const t of trisOf(f.edge)) {
        const plane = facePlane(t);
        if (dot(plane.n, fill.n1) > cosSame || dot(plane.n, fill.n2) > cosSame) continue;
        if (!cap) cap = plane;
        else if (dot(cap.n, plane.n) < cosSame) return null;
      }
    }
    if (!cap) return null;
    const nd = dot(cap.n, dFill);
    if (Math.abs(nd) < 0.3) return null;
    const toCap = (x: Vec3): Vec3 => add(x, mul(dFill, (cap!.d - dot(cap!.n, x)) / nd));
    const endPoint = end === 0 ? fill.a : fill.b;
    const rho = end === 0 ? fill.radiusA : fill.radiusB;
    if (!(rho > 0) || !(r > 0)) return null;
    const o = toCap(endPoint);
    const local = arcPoints(rho, frame, arcSegments, arcProfile, 0);
    const q: Vec3[] = [];
    for (let j = 0; j < local.length; j += 2) {
      q.push(toCap(add(o, add(mul(frame.ex, local[j]), mul(frame.ey, local[j + 1])))));
    }
    // A chamfer profile leaves the arc a straight line: that is one chord, not
    // several that touch end to end (their shared faces would be coplanar).
    for (let j = q.length - 2; j >= 1; j--) {
      if (dot(unit(sub(q[j], q[j - 1])), unit(sub(q[j + 1], q[j]))) > 1 - 1e-6) q.splice(j, 1);
    }
    if (q.length < 2) return null;
    const center = toCap(add(o, mul(frame.ex, rho / frame.cosHalf)));
    const rimOn = (n: Vec3) =>
      joined.find((f) => trisOf(f.edge).some((t) => dot(facePlane(t).n, n) > cosSame));
    const rimStart = rimOn(fill.n1);
    const rimEnd = rimOn(fill.n2);
    if (!rimStart || !rimEnd || rimStart.edge === rimEnd.edge) return null;
    // each rim must be long enough to give up the stretch the fillet covers
    for (const [rim, point] of [
      [rimStart, q[0]],
      [rimEnd, q[q.length - 1]],
    ] as const) {
      const s = sweepByEdge.get(rim.edge);
      if (!s) {
        // the unselected rim: the bevel needs room to run out along it
        const along = dot(sub(point, P(rim.vertex)), rim.dir);
        if (along < -1e-6 || topo.length[rim.edge] - along < 1.5 * r) return null;
        continue;
      }
      const far = rim.vertex === topo.v[rim.edge * 2] ? s.b : s.a;
      const near = rim.vertex === topo.v[rim.edge * 2] ? s.a : s.b;
      // A rim edge may be left this short between two arcs (a slot barely wider than two bevels
      // leaves its floor edge a tenth of a radius): at a quarter of what the edge had left the
      // second corner was mitred instead, and the fillet's top, uncut there, stood as a pimple.
      if (len(sub(far, point)) < Math.min(0.25 * len(sub(far, near)), RIM_LEFT * r)) return null;
      if (dot(sub(point, near), rim.dir) < -1e-6) return null;
    }

    // The rim and the arc are separate solids that meet on one plane; reaching a
    // hair past it keeps the two from leaving a membrane of base material there.
    const joint = Math.max(JOINT_OVERLAP * r, JOINT_MIN);
    const last = q.length - 1;

    // Where the fillet leaves the cap at a steep slant the arc's rim is a ball rolling
    // over the fillet's whole profile, not a chain of sweeps along its facets: a
    // facet's plane, followed to where a ball tangent to it touches it, runs on past
    // the facet and digs into the floor beside it (see `CanalSpec`). A fillet that
    // runs out square (or nearly) is exact as a chain, and stays one.
    if (rimCanal && !idleRim && Math.abs(nd) < CANAL_SLANT) {
      const dIn = nd > 0 ? mul(dFill, -1) : dFill;
      const sectionPoints: Vec3[] = [];
      for (let j = 0; j < local.length; j += 2) {
        sectionPoints.push(add(endPoint, add(mul(frame.ex, local[j]), mul(frame.ey, local[j + 1]))));
      }
      const reach = 10 * r + 5;
      const lastPoint = sectionPoints[sectionPoints.length - 1];
      const spec: PlannedRimArc = {
        node: find(topo.v[fill.edge * 2 + end]),
        capNormal: cap.n,
        capD: cap.d,
        dIn,
        profile: [
          add(sectionPoints[0], mul(unit(sub(sectionPoints[0], endPoint)), reach)),
          ...sectionPoints,
          add(lastPoint, mul(unit(sub(lastPoint, endPoint)), reach)),
        ],
        air: add(endPoint, mul(frame.ex, rho / frame.cosHalf)),
        radius: r,
        start: q[0],
        end: q[last],
      };
      if (canalCutter({ ...spec, segments: arcSegments, profileShape: arcProfile, band: BAND, inset: 0 })) {
        rimArcs.push(spec);
        for (const [rim, point] of [
          [rimStart, q[0]],
          [rimEnd, q[last]],
        ] as const) {
          const s = sweepByEdge.get(rim.edge);
          if (!s) continue;
          const n = mul(rim.dir, -1);
          const clip = [{ n, c: dot(n, point) + joint }];
          const ext = 2.5 * (footprintFactor(s.n1, s.n2) + BAND + 1) * r + eps;
          if (rim.vertex === topo.v[rim.edge * 2]) {
            s.a = point;
            s.clipsA = clip;
            s.taperA = 0;
            s.extendA = ext;
          } else {
            s.b = point;
            s.clipsB = clip;
            s.taperB = 0;
            s.extendB = ext;
          }
        }
        return [];
      }
    }

    const out: PlannedSweep[] = [];
    for (let j = 0; j < last; j++) {
      const a = q[j];
      const b = q[j + 1];
      const L = len(sub(b, a));
      if (!(L > 1e-6)) return null;
      const dir = mul(sub(b, a), 1 / L);
      const mid = mul(add(a, b), 0.5);
      let m = unit(cross(dFill, dir));
      if (dot(m, sub(center, mid)) < 0) m = mul(m, -1);
      const k = footprintFactor(cap.n, m);
      const ext = 2.5 * (k + BAND + 1) * r + eps;
      const prev = j === 0 ? rimStart.dir : unit(sub(q[j - 1], a));
      const next = j === last - 1 ? rimEnd.dir : unit(sub(q[j + 2], b));
      const nA = unit(sub(prev, dir));
      const nB = unit(sub(next, mul(dir, -1)));
      out.push({
        edge: fill.edge,
        index: fill.index,
        concave: false,
        a,
        b,
        n1: cap.n,
        n2: m,
        radiusA: r,
        radiusB: r,
        taperA: 0,
        taperB: 0,
        extendA: ext,
        extendB: ext,
        clipsA: [{ n: nA, c: dot(nA, a) + joint }],
        clipsB: [{ n: nB, c: dot(nB, b) + joint }],
      });
    }

    for (const [rim, point, arcDir] of [
      [rimStart, q[0], unit(sub(q[1], q[0]))],
      [rimEnd, q[last], unit(sub(q[last - 1], q[last]))],
    ] as const) {
      const s = sweepByEdge.get(rim.edge);
      const n = unit(sub(arcDir, rim.dir));
      const clip = [{ n, c: dot(n, point) + joint }];
      if (!s) {
        // The bevel fades out along the unselected rim, like the run-out at a partial corner.
        const n1 = edgeNormal(rim.edge, 0);
        const n2 = edgeNormal(rim.edge, 1);
        const run = Math.min(RUN_OUT * r, topo.length[rim.edge] - dot(sub(point, P(rim.vertex)), rim.dir) - runOutReserve(rim, r));
        if (!(run > 0.5 * r)) continue;
        out.push({
          edge: rim.edge,
          index: -1,
          concave: false,
          a: point,
          b: add(point, mul(rim.dir, run)),
          n1,
          n2,
          radiusA: r,
          radiusB: r,
          taperA: 0,
          taperB: run,
          extendA: 2.5 * (footprintFactor(n1, n2) + BAND + 1) * r + eps,
          extendB: 0,
          clipsA: clip,
          clipsB: [],
        });
        continue;
      }
      const atA = rim.vertex === topo.v[rim.edge * 2];
      const k = footprintFactor(s.n1, s.n2);
      const ext = 2.5 * (k + BAND + 1) * r + eps;
      if (atA) {
        s.a = point;
        s.clipsA = clip;
        s.taperA = 0;
        s.extendA = ext;
      } else {
        s.b = point;
        s.clipsB = clip;
        s.taperB = 0;
        s.extendB = ext;
      }
    }
    return out;
  };
  for (const e of [...jobEdges].sort((x, y) => x - y)) {
    const index = selectedIndex.get(e)!;
    const av = topo.v[e * 2];
    const bv = topo.v[e * 2 + 1];
    const na = find(av);
    const nb = find(bv);
    const concave = topo.convex[e] === 0;
    const n1 = edgeNormal(e, 0);
    const n2 = edgeNormal(e, 1);
    const a = P(av);
    const b = P(bv);
    const L = len(sub(b, a));
    const rA = nodeWidth.get(na)!;
    const rB = nodeWidth.get(nb)!;
    const rMax = Math.max(rA, rB);
    const k = footprintFactor(n1, n2);
    const mid = mul(add(a, b), 0.5);
    const ownTris = new Set(trisOf(e));

    const sweep: PlannedSweep = {
      edge: e,
      index,
      concave,
      a,
      b,
      n1,
      n2,
      radiusA: rA,
      radiusB: rB,
      taperA: 0,
      taperB: 0,
      extendA: 0,
      extendB: 0,
      clipsA: [],
      clipsB: [],
    };
    // Distance from each end node to the plane where a vertex blend takes over.
    const ringOffset: (number | null)[] = [null, null];

    for (const end of [0, 1] as const) {
      const node = end === 0 ? na : nb;
      const r = end === 0 ? rA : rB;
      const point = nodePoint.get(node) ?? (end === 0 ? a : b);
      const dirOut = unit(end === 0 ? sub(b, a) : sub(a, b));
      const list = features.get(node) ?? [];
      const siblings = list.filter(
        (f) => f.edge !== e && f.job && f.concave === concave && dot(f.dir, dirOut) < Math.cos((5 * Math.PI) / 180),
      );
      const others = list.filter((f) => f.edge !== e && !siblings.includes(f));
      const clips: ClipPlane[] = [];

      for (const f of siblings) {
        const n = unit(sub(f.dir, dirOut));
        clips.push({ n, c: dot(n, point) + Math.max(JOINT_OVERLAP * r, JOINT_MIN) });
      }

      // A face that a sibling rim runs along is not an end face for this
      // sweep: the two meet at their miter. Compared by surface normal, not by
      // triangle id, because one flat face is usually several triangles.
      const siblingNormals: Vec3[] = [];
      for (const f of siblings) {
        siblingNormals.push(edgeNormal(f.edge, 0), edgeNormal(f.edge, 1));
      }
      const seen: Vec3[] = [];
      for (const f of others) {
        for (const t of trisOf(f.edge)) {
          if (ownTris.has(t)) continue;
          const plane = facePlane(t);
          if (dot(plane.n, n1) > cosSame || dot(plane.n, n2) > cosSame) continue;
          if (siblingNormals.some((n) => dot(plane.n, n) > cosSame)) continue;
          if (Math.abs(dot(plane.n, dirOut)) < Math.sin((10 * Math.PI) / 180)) continue;
          if (seen.some((s) => dot(s, plane.n) > 0.9999)) continue;
          seen.push(plane.n);
          const side = dot(plane.n, mid) - plane.d;
          const margin = concave ? -eps : eps;
          if (side <= 0) {
            // the edge runs out through this wall into open space
            const through = concave ? 0 : Math.min(WALL_OVERSHOOT, 0.02 * r);
            clips.push({ n: plane.n, c: plane.d + margin + through });
          } else {
            // the wall faces the edge with material behind it: stop at the wall.
            // A fill (added, not cut) reaches a hair into that material so its end
            // is not a face coplanar with the wall.
            const into = concave ? Math.min(WALL_OVERSHOOT, 0.02 * r) : 0;
            clips.push({ n: mul(plane.n, -1), c: -plane.d + margin + into });
          }
        }
      }

      // The crease goes on, unselected: fade out inside this edge.
      const continues = list.some(
        (f) =>
          f.edge !== e &&
          !f.job &&
          f.concave === concave &&
          dot(f.dir, dirOut) < -COS_CONTINUE,
      );
      const blended = blendNodes.has(node);
      // Where three or more outside and three or more inside edges meet (the inner vertices of a
      // stella octangula: four and four) nothing here can round the corner as the ball would. The
      // outside cuts are subtracted last, so near the vertex they bite the inside fillets, which
      // were left as slits and blades 0.08 mm thick. The fillets fade out `SADDLE_BACK` radii short
      // of the vertex instead, and the rounded ridges run to it alone. The setback is capped at a
      // fraction of the edge: where it was dropped for a short edge the slits and blades came back
      // as thorns along the ridges (a field of pits at a radius of 16 % of their pitch).
      const saddle = (() => {
        const active = list.filter((f) => f.job);
        const inside = active.filter((f) => f.concave).length;
        return inside >= 3 && active.length - inside >= 3;
      })();
      let taper = false;
      if (taperMode === 'none') taper = false;
      else if (blended) taper = false;
      else if (continues) taper = true;
      else if (clips.length === 0) taper = true;

      if (taper) {
        const length = Math.min(rMax, 0.45 * L);
        if (end === 0) sweep.taperA = length;
        else sweep.taperB = length;
        endTapers[index * 2 + end] = 1;
        endWidths[index * 2 + end] = 0;
      } else {
        // At a vertex blend the sweep stops where the rolling ball leaves its
        // cylinder: the plane through the ball centre perpendicular to the
        // edge. The blend is cut to the cell on the node's side of that plane,
        // so the two never overlap. The sweep reaches a hair into the cell so
        // the joint is not two coincident faces.
        let ringAt: Vec3 | null = null;
        let ringRadius = r;
        // how far past the node the sweep has to run to reach a ring plane behind it
        let beyond = 0;
        const blend = blended ? blendByNode.get(node) : undefined;
        let faded = false;
        if (!blend && saddle && concave) {
          const back = Math.min(SADDLE_BACK * r, SADDLE_REACH * L);
          ringOffset[end] = back;
          saddleNodes.add(node);
          if (taperMode === 'none') {
            // a flat end
            ringAt = add(point, mul(dirOut, back - RING_OVERLAP * r));
          } else {
            // The fillet's radius fades to nothing at `back`, so no end face stands against the
            // cut ridges (a flat end left blocks the size of the fillet, standing proud of the
            // rounded rim at a radius that is large against the cell).
            const start = add(point, mul(dirOut, back));
            const fade = Math.min(SADDLE_FADE * r, 0.45 * (L - back));
            if (end === 0) {
              sweep.a = start;
              sweep.taperA = fade;
            } else {
              sweep.b = start;
              sweep.taperB = fade;
            }
            endTapers[index * 2 + end] = 1;
            endWidths[index * 2 + end] = 0;
            faded = true;
          }
        }
        if (blend?.frame) {
          const offset = ringAlong(blend.frame, point, dirOut);
          if (offset !== null) {
            const past = offset >= L && ringPastEnd.has(`${node}:${e}`);
            if (offset > 1e-6 && (offset < L || past)) {
              ringOffset[end] = offset;
              ringAt = add(point, mul(dirOut, offset - RING_OVERLAP * r));
              // the radius the sweep has reached by the ring plane
              const far = end === 0 ? rB : rA;
              ringRadius = past ? r : r + (far - r) * (offset / L);
            } else if (
              offset < -1e-6 &&
              offset > -RING_BEHIND * r &&
              list.filter((f) => f.job).length >= 3 &&
              !list.some((f) => f.job && f.edge !== e && dot(f.dir, dirOut) < -COS_CONTINUE)
            ) {
              // The ball's centre lies past the edge's end: a face that slants away from the
              // edge (an octagon's edge ending on the triangle that truncates a cube's corner)
              // pushes the centre out along the edge's own axis. The blend's cell starts at that
              // ring plane, beyond the node, so the sweep runs on to it at the blend's radius.
              // Mitre-joined at the node it stopped short and left the slab between the two
              // standing, a thorn of the unrounded corner at every vertex. Only at a corner of
              // three or more selected edges none of which carries on the line of this one: where a
              // rim steps from a flat end to a slanted cut (a thin tube cut at 30°, its rim turning
              // 25° at the corner) the sweep would run on along the path of the next, and eight
              // such extensions left slivers and a crossing in the wall.
              ringOffset[end] = offset;
              ringAt = add(point, mul(dirOut, offset - RING_OVERLAP * r));
              beyond = -offset + RING_BEYOND_SLACK * r;
            }
          }
        }
        if (faded) {
          // nothing to trim or extend: the sweep ends before the vertex
        } else if (ringAt) {
          // Where the clamp's ramp has changed the radius by the ring plane, the
          // sweep starts there at the blend's own radius; cutting a sweep that
          // began at the node would meet the blend in a flat step across the
          // corner. At a constant radius the cut is exact, so the sweep is
          // simply trimmed to the plane.
          const steps = Math.abs(ringRadius - r) > 1e-3 * r;
          const trim: ClipPlane = { n: mul(dirOut, -1), c: dot(mul(dirOut, -1), ringAt) };
          // a non-circular profile eases to the blend's circle over this stretch
          const ease: Ease = { at: steps ? 0 : (ringOffset[end] ?? 0), length: EASE_RADII * r };
          if (end === 0) {
            if (steps) sweep.a = ringAt;
            else sweep.clipsA.push(trim);
            if (beyond > 0) sweep.extendA = beyond;
            sweep.ringA = true;
            sweep.easeA = ease;
          } else {
            if (steps) sweep.b = ringAt;
            else sweep.clipsB.push(trim);
            if (beyond > 0) sweep.extendB = beyond;
            sweep.ringB = true;
            sweep.easeB = ease;
          }
        } else {
          const extend = clips.length > 0 ? 2.5 * (k + BAND + 1) * r + eps : 0;
          if (end === 0) sweep.extendA = extend;
          else sweep.extendB = extend;
          (end === 0 ? sweep.clipsA : sweep.clipsB).push(...clips);
        }
        if (!faded) endWidths[index * 2 + end] = r;
      }
    }

    // The profile of the continuation past a short edge eases to the sphere's circle
    // from the ring plane, which lies this far along it.
    const carried = carryEase.get(e);
    if (carried) {
      const ease: Ease = { at: carried.at, length: EASE_RADII * carried.radius };
      if (na === carried.node && !sweep.easeA) sweep.easeA = ease;
      else if (nb === carried.node && !sweep.easeB) sweep.easeB = ease;
    }

    appliedWidth[index] = Math.min(rA, rB);
    // Two blends that reach each other leave nothing for the sweep between.
    const [offA, offB] = ringOffset;
    if (offA !== null && offB !== null && offA + offB >= L - 1e-6) continue;
    sweeps.push(sweep);
  }

  // --- rims around inside fillets ---------------------------------------------
  // An inside fillet that ends on a cap face whose rim edges are beveled too
  // would stand as a sharp post between the two rounded rims. The rim instead
  // follows the fillet's arc on that face (close-then-open), so it wraps
  // around the inside corner.
  const sweepByEdge = new Map<number, PlannedSweep>();
  for (const s of sweeps) sweepByEdge.set(s.edge, s);
  const arcSweeps: PlannedSweep[] = [];
  const handledMixed = new Set<number>();
  for (const fill of sweeps) {
    if (!fill.concave) continue;
    for (const end of [0, 1] as const) {
      if ((end === 0 ? fill.taperA : fill.taperB) > 0) continue;
      const node = find(topo.v[fill.edge * 2 + end]);
      const list = features.get(node) ?? [];
      const rims = list.filter((f) => f.job && !f.concave && sweepByEdge.has(f.edge));
      if (rims.length === 0 || list.some((f) => f.job && f.concave && f.edge !== fill.edge)) continue;
      // With one beveled rim and one unselected outside rim, the bevel follows the
      // arc and fades out along the unselected one.
      let idleRim: Feature | null = null;
      if (rims.length === 1) {
        if (list.length !== 3) continue;
        idleRim = list.find((f) => !f.job && !f.concave && f !== rims[0]) ?? null;
        if (!idleRim) continue;
      }
      const chain = rimAroundFill(fill, end, rims, nodeWidth.get(node)!, idleRim);
      if (chain) {
        arcSweeps.push(...chain);
        handledMixed.add(node);
      }
    }
  }
  sweeps.push(...arcSweeps);

  // --- run-outs at partial corners ---------------------------------------------
  // The unselected edge of a partial corner is rounded for a short stretch
  // starting where the blend's sphere leaves it, fading to nothing, so the
  // corner is smooth instead of ending in a ridge. The same fade closes a
  // chain that stops in the middle of a crease.
  for (const [node, idle] of runOutByNode) {
    const blend = blendByNode.get(node);
    if (!blend?.frame) continue;
    const { point, radius, frame } = blend;
    for (const f of idle) {
      const offset = ringAlong(frame, point, f.dir) ?? dot(sub(frame.apex, point), f.dir);
      const overlap = RING_OVERLAP * radius;
      const run = Math.min(RUN_OUT * radius, topo.length[f.edge] - offset - runOutReserve(f, radius));
      const start = add(point, mul(f.dir, offset - overlap));
      const end = add(start, mul(f.dir, run + overlap));
      sweeps.push({
        edge: f.edge,
        index: -1,
        concave: false,
        a: start,
        b: end,
        n1: edgeNormal(f.edge, 0),
        n2: edgeNormal(f.edge, 1),
        radiusA: radius,
        radiusB: radius,
        taperA: 0,
        taperB: run + overlap,
        extendA: 0,
        extendB: 0,
        clipsA: [],
        clipsB: [],
        ringA: true,
        easeA: { at: 0, length: Math.min(EASE_RADII * radius, run) },
      });
    }
  }

  // --- wraps ------------------------------------------------------------------
  // Two beveled rims that meet over an inside edge nobody selected: the mitre
  // between them is a ridge, but the rolling ball goes round the corner on a
  // circle. Each rim stops at the plane through the node perpendicular to it and
  // a revolved section (buildWrap) carries the bevel from one to the other.
  //
  // The mirror image: two inside fillets that turn an outside corner, along the
  // foot of a block. The ball rolls round the corner edge, or round its rounding
  // when that edge is beveled too (then the axis is the bevel's own, a radius in
  // from the corner, and the fillets stop where the rounding begins).
  const wraps: PlannedWrap[] = [];
  for (const [node, list] of features) {
    if (blendNodes.has(node) || handledMixed.has(node)) continue;
    const jobs = list.filter((f) => f.job);
    const insideJobs = jobs.filter((f) => f.concave);
    let concave = false;
    let rims: Feature[];
    let post: Feature | null = null;
    if (insideJobs.length === 0) {
      rims = jobs;
      if (rims.length !== 2) continue;
      // an unselected outside edge here means a partial corner, which stays a mitre
      if (list.some((f) => !f.job && !f.concave)) continue;
    } else {
      if (insideJobs.length !== 2 || list.length !== 3) continue;
      concave = true;
      rims = insideJobs;
      post = list.find((f) => !rims.includes(f)) ?? null;
      if (!post || post.concave) continue;
    }
    const [fa, fb] = rims;
    const sa = sweepByEdge.get(fa.edge);
    const sb = sweepByEdge.get(fb.edge);
    if (!sa || !sb) continue;
    // Gentle turns are one chain with a mitred joint already.
    const between = dot(fa.dir, fb.dir);
    if (between <= -Math.SQRT1_2 || between > Math.cos((20 * Math.PI) / 180)) continue;

    // the face both rims run along, and each rim's other face
    let shared: [Vec3, Vec3] | null = null;
    let bestDot = cosSame;
    for (const x of [sa.n1, sa.n2]) {
      for (const y of [sb.n1, sb.n2]) {
        if (dot(x, y) > bestDot) {
          bestDot = dot(x, y);
          shared = [x, y];
        }
      }
    }
    if (!shared) continue;
    const nA = sa.n1 === shared[0] ? sa.n2 : sa.n1;
    const nB = sb.n1 === shared[1] ? sb.n2 : sb.n1;
    // The wrap turns one rim's section into the other's by revolving it, which
    // only works when the two are the same shape. Rims of different dihedral
    // (a chamfer's 135° against a square 90°) stay mitred.
    if (Math.abs(dot(shared[0], nA) - dot(shared[1], nB)) > 0.05) continue;
    const axis = unit(add(shared[0], shared[1]));

    const endOf = (sweep: PlannedSweep, f: Feature): 0 | 1 => (f.vertex === topo.v[sweep.edge * 2] ? 0 : 1);
    const endA = endOf(sa, fa);
    const endB = endOf(sb, fb);
    if ((endA === 0 ? sa.taperA : sa.taperB) > 0 || (endB === 0 ? sb.taperA : sb.taperB) > 0) continue;

    const radius = nodeWidth.get(node)!;
    let pivot = nodePoint.get(node)!;
    // angle from the material side (the air side, for fillets) of one rim's wall
    // to the other's, about the shared normal
    const sign = concave ? 1 : -1;
    const flat = (n: Vec3): Vec3 => {
      const m = mul(n, sign);
      return unit(sub(m, mul(axis, dot(m, axis))));
    };
    const vA = flat(nA);
    const vB = flat(nB);
    const angle = Math.atan2(dot(axis, cross(vA, vB)), dot(vA, vB));
    if (!(Math.abs(angle) > (10 * Math.PI) / 180) || Math.abs(angle) > (170 * Math.PI) / 180) continue;

    if (post) {
      // the corner edge must stand on the shared face and be bounded by the two walls
      if (Math.abs(dot(post.dir, axis)) < 0.97) continue;
      const pn1 = edgeNormal(post.edge, 0);
      const pn2 = edgeNormal(post.edge, 1);
      const walls =
        (dot(pn1, nA) > cosSame && dot(pn2, nB) > cosSame) || (dot(pn1, nB) > cosSame && dot(pn2, nA) > cosSame);
      if (!walls) continue;
      if (post.job) {
        // beveled corner edge: the fillets turn round its rounding. Only a
        // circular rounding has a single axis to turn round.
        if (arcProfile < 0.5 - 1e-6) continue;
        // and it needs the length to carry the fillet's height as well as the
        // rounding at its far end
        if (topo.length[post.edge] < 2.5 * radius) continue;
        const sp = sweepByEdge.get(post.edge);
        if (!sp || (endOf(sp, post) === 0 ? sp.taperA : sp.taperB) > 0) continue;
        const frame = sectionFrame(pn1, pn2, post.dir, false);
        if (!frame) continue;
        pivot = add(pivot, mul(frame.ex, radius / frame.cosHalf));
      }
    }

    if (concave) {
      // The section reaches a little behind the wall (its band) and a section
      // that crosses the axis folds over itself when it is revolved. The axis
      // moves in behind the walls by more than the band, which the surface only
      // feels as a slight swell (under 5 % of the radius) between the two rims.
      // (A cutter's wrap is left as it is: moving its axis the same way made
      // the stress runs worse, 2.4 % against 0.4 % failing.)
      const behind = 1.3 * (BAND * radius + Math.min(1e-3, 0.05 * radius));
      pivot = add(pivot, mul(add(vA, vB), -behind / (1 + dot(vA, vB))));
    }
    // each section is built on its own edge's line, where the plane through the
    // pivot cuts it
    const onEdge = (f: Feature): Vec3 => add(nodePoint.get(node)!, mul(f.dir, dot(sub(pivot, nodePoint.get(node)!), f.dir)));
    for (const [sweep, f, end] of [
      [sa, fa, endA],
      [sb, fb, endB],
    ] as const) {
      const n = mul(f.dir, -1);
      // an added fillet reaches further past the plane than a cut does: the two
      // solids are separate and trimmed to one plane they leave slivers at the weld
      const clip: ClipPlane = { n, c: dot(n, pivot) + (concave ? Math.max(JOINT_OVERLAP * radius, JOINT_MIN) : RING_OVERLAP * radius) };
      if (end === 0) {
        sweep.clipsA = [clip];
        sweep.extendA = 0;
        sweep.ringA = true;
      } else {
        sweep.clipsB = [clip];
        sweep.extendB = 0;
        sweep.ringB = true;
      }
    }
    if (post?.job) handledMixed.add(node);
    wraps.push({
      node,
      pivot,
      axis,
      angle,
      steps: Math.max(2, Math.ceil((Math.abs(angle) / (Math.PI / 2)) * arcSegments)),
      radius,
      concave,
      start: { origin: onEdge(fa), dir: fa.dir, n1: shared[0], n2: nA },
      end: { origin: onEdge(fb), dir: fb.dir, n1: shared[1], n2: nB },
    });
  }

  const mixedCorners: string[] = [];
  {
    const wrapNodes = new Set(wraps.map((w) => w.node));
    for (const [node, list] of features) {
      const active = list.filter((f) => f.job);
      if (new Set(active.map((f) => f.concave)).size < 2) continue;
      if (handledMixed.has(node) || blendNodes.has(node) || wrapNodes.has(node)) continue;
      const at = nodePoint.get(node)!;
      mixedCorners.push(
        `(${at.map((x) => x.toFixed(1)).join(', ')}) ` +
          list.map((f) => `${f.concave ? 'cc' : 'cx'}${Math.round(topo.dihedral[f.edge])}${f.job ? '*' : ''}`).sort().join(' '),
      );
    }
  }

  // Selected duplicates and micro edges report the width of their chain.
  for (let i = 0; i < selectionCount; i++) {
    const e = edgeIds[i];
    if (appliedWidth[i] > 0 || !selectedIndex.has(e)) continue;
    const first = selectedIndex.get(e)!;
    if (first !== i) appliedWidth[i] = appliedWidth[first];
    else if (isMicro(e)) appliedWidth[i] = nodeWidth.get(find(topo.v[e * 2])) ?? 0;
  }

  // how far each blend reaches along each of its edges, for the next pass
  const reach = new Map<string, number>();
  for (const blend of blends) {
    if (!blend.frame || !(blend.radius > 0)) continue;
    for (const f of features.get(blend.node) ?? []) {
      const offset = f.job ? ringAlong(blend.frame, blend.point, f.dir) : null;
      if (offset === null) continue;
      if (offset > 0) reach.set(`${blend.node}:${f.edge}`, offset / blend.radius);
    }
  }

  // the widest radius at which each convex corner's ball still fits in the part
  const caps = new Map<number, number>();
  if (bvh && params.clampOverlap) {
    for (const blend of blends) {
      if (blend.concave || !blend.frame || !(blend.radius > 0)) continue;
      const toApex = mul(sub(blend.frame.apex, blend.point), 1 / blend.radius);
      // searched up to a bound that does not depend on the radius asked for: the
      // fit is not monotone in the radius, so a search from the radius itself
      // would find a different boundary for every request
      const fit = ballFitRadius(bvh, blend.point, toApex, 0.5 * diagonal);
      if (fit < blend.radius - 1e-9) caps.set(blend.node, fit);
    }
  }
  // A corner's sphere reaches along each edge to its ring plane. When that is past
  // the end of a short edge (a facet of a curve), the sphere meets the next edge's
  // sweep a little way along it, and the two surfaces are those of two different
  // facets: they differ by about the overshoot times the sine of the turn between
  // the facets, a step in the bevel. The radius is capped so that stays small. It
  // depends on the geometry only (the reach is per unit radius), not on the width
  // asked for, and it applies with Auto-limit off too: it is not about walls.
  for (const blend of blends) {
    if (!blend.frame || !(blend.radius > 0)) continue;
    for (const f of features.get(blend.node) ?? []) {
      const along = f.job ? ringAlong(blend.frame, blend.point, f.dir) : null;
      if (along === null) continue;
      const perRadius = along / blend.radius;
      const farVertex = topo.v[f.edge * 2] === f.vertex ? topo.v[f.edge * 2 + 1] : topo.v[f.edge * 2];
      const next = (features.get(find(farVertex)) ?? []).filter((g) => g.job && g.edge !== f.edge && g.concave === f.concave);
      if (next.length !== 1) continue;
      const cosTurn = dot(next[0].dir, f.dir);
      if (!(cosTurn > Math.cos((35 * Math.PI) / 180))) continue; // a corner, not a continuing curve
      const sinTurn = Math.sqrt(Math.max(0, 1 - cosTurn * cosTurn));
      if (!(sinTurn > 1e-3) || !(perRadius > 0)) continue;
      const allowed = STEP_TOLERANCE / (1.25 * sinTurn); // how far past the facet the sphere may reach
      const cap = (topo.length[f.edge] + allowed) / perRadius;
      if (cap < blend.radius - 1e-9) caps.set(blend.node, Math.min(cap, caps.get(blend.node) ?? Infinity));
    }
  }

  return {
    plan: {
      sweeps,
      blends,
      wraps,
      rimArcs,
      appliedWidth,
      endWidths,
      endTapers,
      unusable,
      micro,
      narrow,
      mixedNodes: mixedCorners.length,
      saddleNodes: saddleNodes.size,
      mixedCorners,
      microLength: mu,
    },
    limit,
    reach,
    caps,
  };
}

function triangleArea(mesh: MeshData, t: number): number {
  const p = mesh.positions;
  const i = mesh.indices;
  const A: Vec3 = [p[i[t * 3] * 3], p[i[t * 3] * 3 + 1], p[i[t * 3] * 3 + 2]];
  const B: Vec3 = [p[i[t * 3 + 1] * 3], p[i[t * 3 + 1] * 3 + 1], p[i[t * 3 + 1] * 3 + 2]];
  const C: Vec3 = [p[i[t * 3 + 2] * 3], p[i[t * 3 + 2] * 3 + 1], p[i[t * 3 + 2] * 3 + 2]];
  return len(cross(sub(B, A), sub(C, A))) / 2;
}

function spans(normals: Vec3[]): boolean {
  for (let i = 0; i < normals.length; i++) {
    for (let j = i + 1; j < normals.length; j++) {
      for (let k = j + 1; k < normals.length; k++) {
        if (Math.abs(dot(normals[i], cross(normals[j], normals[k]))) > 0.05) return true;
      }
    }
  }
  return false;
}

/** 42 directions spread over the sphere: icosahedron vertices and edge midpoints. */
const BALL_DIRECTIONS: Vec3[] = (() => {
  const t = (1 + Math.sqrt(5)) / 2;
  const v: Vec3[] = [];
  for (const a of [-1, 1]) for (const b of [-t, t]) v.push([0, a, b], [a, b, 0], [b, 0, a]);
  const out: Vec3[] = v.map((x) => unit(x));
  for (let i = 0; i < v.length; i++) {
    for (let j = i + 1; j < v.length; j++) {
      if (Math.abs(len(sub(v[i], v[j])) - 2) < 1e-9) out.push(unit(add(v[i], v[j])));
    }
  }
  return out;
})();

/** A ball may come this close to its radius from a surface and still count as fitting. */
const BALL_SLACK = 0.97;

/**
 * Largest radius, up to `limit`, at which the rolling ball of a corner fits
 * inside the part. The ball's centre is `point + toApex * r`, tangent to the
 * corner's faces; it must not reach another part of the surface (the opposite
 * wall of a thin part, the far face of a small pyramid). The radius is scanned
 * upward to the first one that does not fit and refined there. Fitting is not
 * monotone in the radius (past the middle of a small part the centre is outside
 * it and nothing is in the way), so the answer is the first failure, and it has
 * to be searched for without regard to the radius that was asked for: a search
 * that started from the request found a different boundary for every request.
 */
export function ballFitRadius(bvh: TriangleBvh, point: Vec3, toApex: Vec3, limit: number): number {
  const fits = (r: number): boolean => {
    const c = add(point, mul(toApex, r));
    const reach = BALL_SLACK * r;
    for (const d of BALL_DIRECTIONS) {
      if (raycast(bvh, c[0], c[1], c[2], d[0], d[1], d[2], r) < reach) return false;
    }
    return true;
  };
  const STEPS = 32;
  let lo = 0;
  let hi = -1;
  for (let i = 1; i <= STEPS; i++) {
    const r = (limit * i) / STEPS;
    if (!fits(r)) {
      hi = r;
      break;
    }
    lo = r;
  }
  if (hi < 0) return limit;
  for (let i = 0; i < 12; i++) {
    const mid = 0.5 * (lo + hi);
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * Largest radius edge `e` can carry without its fillet (plus band) running
 * more than halfway across either adjacent face or wall. Rays are cast just
 * below and just above each face, perpendicular to the edge, at three
 * stations along it.
 *
 * A face is measured as the surface it is part of: where the ray meets a
 * triangle whose normal is within FEATURE_DEG of the face's, the surface goes
 * on (a curve is a row of facets, and a bevel may cross the creases between
 * them), so the ray turns into that triangle's plane and keeps going.
 *
 * A face that narrows to a corner of the edge (a wedge) looks short from the
 * stations near that corner, but the corner is rounded by a vertex blend, not
 * by the halfway rule. A station whose ray ends on a face that meets the edge
 * at an end, at a slant, is dropped when the stations farther from that end see
 * a much larger extent: the face is opening up away from the corner. A strip
 * of constant width (a thin wall) never qualifies, and neither does an edge
 * shorter than one footprint (all of it is corner).
 */
export function geometricLimit(
  bvh: TriangleBvh,
  mesh: MeshData,
  topo: MeshTopology,
  e: number,
  requested: number,
  reach?: number,
): number {
  const p = mesh.positions;
  const av = topo.v[e * 2];
  const bv = topo.v[e * 2 + 1];
  const a: Vec3 = [p[av * 3], p[av * 3 + 1], p[av * 3 + 2]];
  const b: Vec3 = [p[bv * 3], p[bv * 3 + 1], p[bv * 3 + 2]];
  const L = len(sub(b, a));
  if (!(L > 0)) return 0;
  const d = mul(sub(b, a), 1 / L);
  const n1: Vec3 = [topo.normals[e * 6], topo.normals[e * 6 + 1], topo.normals[e * 6 + 2]];
  const n2: Vec3 = [topo.normals[e * 6 + 3], topo.normals[e * 6 + 4], topo.normals[e * 6 + 5]];
  const k = footprintFactor(n1, n2) + BAND;
  const skip = new Set<number>();
  const tris: number[] = [];
  for (let s = 0; s < 2; s++) {
    const t = topo.tris[e * 2 + s];
    if (t !== EDGE_ABSENT && t !== EDGE_THIRD) {
      skip.add(t);
      tris.push(t);
    }
  }
  const faceNormal = (t: number): Vec3 => [topo.faceNormals[t * 3], topo.faceNormals[t * 3 + 1], topo.faceNormals[t * 3 + 2]];
  const hit: { tri: number } = { tri: -1 };
  const touches = (t: number, v: number) => mesh.indices[t * 3] === v || mesh.indices[t * 3 + 1] === v || mesh.indices[t * 3 + 2] === v;

  // What the rays see must not depend on the width asked for, or a wider request
  // could find a different obstacle and end up with a narrower bevel: the rays
  // reach as far as the part (`reach`, its diagonal) when that is known.
  const delta = Math.min(0.01, Math.max(1e-4, reach ? 1e-4 * reach : 0.01 * requested));
  const tMax = reach ? reach : 2 * k * requested + 4 * delta;

  /**
   * Distance along the surface from `origin` (inside/outside by `sign`) to what
   * stops it, and which end of the edge, if any, the stopping face is a slanted
   * face of.
   */
  const extentFrom = (origin: Vec3, direction: Vec3, normal: Vec3, sign: number): { extent: number; corner: 0 | 1 | 2 } => {
    let o = origin;
    let u = direction;
    let n = normal;
    let total = 0;
    const ignored = new Set(skip);
    for (let hop = 0; hop < 16; hop++) {
      const remaining = tMax - total;
      const dist = raycast(bvh, o[0], o[1], o[2], u[0], u[1], u[2], remaining, ignored, hit);
      if (!Number.isFinite(dist) || dist >= remaining) return { extent: Infinity, corner: 0 };
      const t = hit.tri;
      const nh = faceNormal(t);
      if (dot(nh, n) > SMOOTH_COS) {
        // the surface goes on: carry on in the plane of the triangle that was hit
        total += dist;
        const at = add(o, mul(u, dist));
        const turned = sub(u, mul(nh, dot(u, nh)));
        const l = len(turned);
        if (!(l > 1e-6)) return { extent: total + 2 * delta, corner: 0 };
        u = mul(turned, 1 / l);
        n = nh;
        o = add(add(at, mul(nh, sign * delta)), mul(u, 2 * delta));
        total += 2 * delta;
        ignored.add(t);
        continue;
      }
      let corner: 0 | 1 | 2 = 0;
      if (Math.abs(dot(nh, u)) < CORNER_COS) {
        const atA = touches(t, av);
        const atB = touches(t, bv);
        if (atA !== atB) corner = atA ? 1 : 2;
      }
      return { extent: total + dist + 2 * delta, corner };
    }
    return { extent: total, corner: 0 };
  };

  let strict = Infinity;
  let lenient = Infinity;
  const normals = [n1, n2];
  for (let side = 0; side < tris.length; side++) {
    const t = tris[side];
    const n = normals[side];
    let u = unit(cross(n, d));
    // point u into the face: towards the triangle's third vertex
    let c = -1;
    for (let q = 0; q < 3; q++) {
      const x = mesh.indices[t * 3 + q];
      if (x !== av && x !== bv) c = x;
    }
    if (c >= 0) {
      const cv: Vec3 = [p[c * 3], p[c * 3 + 1], p[c * 3 + 2]];
      if (dot(u, sub(cv, a)) < 0) u = mul(u, -1);
    }
    for (const sign of [-1, 1]) {
      const stations = [0.2, 0.5, 0.8].map((s) => {
        const base = add(add(a, mul(d, s * L)), mul(u, 2 * delta));
        return { s, ...extentFrom(add(base, mul(n, sign * delta)), u, n, sign) };
      });
      for (const st of stations) {
        if (!Number.isFinite(st.extent)) continue;
        const v = (0.5 * st.extent) / k;
        strict = Math.min(strict, v);
        if (st.corner !== 0) {
          // opening up away from that corner?
          const opens = stations.some(
            (o) => (st.corner === 1 ? o.s > st.s : o.s < st.s) && o.extent >= WEDGE_OPENING * st.extent,
          );
          if (opens) continue;
        }
        lenient = Math.min(lenient, v);
      }
    }
  }
  // The wedge exception holds while the edge is longer than one footprint, that is
  // for radii up to L / k. The width an edge gets is the largest radius, up to the
  // one asked for, that passes either test. Written as a maximum over the radii it
  // can only grow with the request: the exception used to switch off when the
  // request passed L / k, and the limit then fell.
  return Math.max(0, Math.max(Math.min(requested, strict), Math.min(requested, lenient, L / k)));
}

/**
 * Group sweeps into chains that can be built as one seamless sweep. Two ends
 * link when they meet at the same point, each is trimmed only by the other's
 * miter, the turn is below 45° and the faces correspond. Returned chains are
 * oriented copies (A → B along the chain, n1/n2 sides matched); a sweep that
 * links nowhere is a chain of one.
 */
/** A chain whose last sweep leads back into its first. */
export type ClosedChain = PlannedSweep[] & { closed?: boolean };

export function linkChains(sweeps: PlannedSweep[]): PlannedSweep[][] {
  const key = (p: Vec3) => `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)},${Math.round(p[2] * 1e4)}`;
  const ends = new Map<string, { s: number; end: 0 | 1 }[]>();
  sweeps.forEach((s, i) => {
    for (const end of [0, 1] as const) {
      const k = key(end === 0 ? s.a : s.b);
      (ends.get(k) ?? ends.set(k, []).get(k)!).push({ s: i, end });
    }
  });
  const cosTurn = Math.cos((45 * Math.PI) / 180);
  const link: [number, number][] = sweeps.map(() => [-1, -1]); // partner sweep at A / B
  const linkEnd: [0 | 1, 0 | 1][] = sweeps.map(() => [0, 0]);
  for (const list of ends.values()) {
    if (list.length !== 2) continue;
    const [x, y] = list;
    if (x.s === y.s) continue;
    const sx = sweeps[x.s];
    const sy = sweeps[y.s];
    if (sx.concave !== sy.concave) continue;
    if ((x.end === 0 ? sx.ringA : sx.ringB) || (y.end === 0 ? sy.ringA : sy.ringB)) continue;
    const clipsX = x.end === 0 ? sx.clipsA : sx.clipsB;
    const clipsY = y.end === 0 ? sy.clipsA : sy.clipsB;
    if (clipsX.length !== 1 || clipsY.length !== 1) continue;
    if (dot(clipsX[0].n, clipsY[0].n) > -0.999) continue;
    if ((x.end === 0 ? sx.taperA : sx.taperB) > 0 || (y.end === 0 ? sy.taperA : sy.taperB) > 0) continue;
    // incoming direction of x into the joint, outgoing direction of y
    const dx = unit(x.end === 1 ? sub(sx.b, sx.a) : sub(sx.a, sx.b));
    const dy = unit(y.end === 0 ? sub(sy.b, sy.a) : sub(sy.a, sy.b));
    if (dot(dx, dy) < cosTurn) continue;
    const same = Math.max(dot(sx.n1, sy.n1), dot(sx.n2, sy.n2));
    const swapped = Math.max(dot(sx.n1, sy.n2), dot(sx.n2, sy.n1));
    if (Math.max(same, swapped) < Math.cos((40 * Math.PI) / 180)) continue;
    const rx = x.end === 0 ? sx.radiusA : sx.radiusB;
    const ry = y.end === 0 ? sy.radiusA : sy.radiusB;
    if (Math.abs(rx - ry) > 1e-6 * Math.max(1, rx)) continue;
    link[x.s][x.end] = y.s;
    link[y.s][y.end] = x.s;
    linkEnd[x.s][x.end] = y.end;
    linkEnd[y.s][y.end] = x.end;
  }

  const reversed = (s: PlannedSweep): PlannedSweep => ({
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
    ringA: s.ringB,
    ringB: s.ringA,
    easeA: s.easeB,
    easeB: s.easeA,
  });

  const used = new Uint8Array(sweeps.length);
  const chains: PlannedSweep[][] = [];
  const walk = (start: number) => {
    // go back to the chain head (or around a closed loop once)
    let head = start;
    let headEnd: 0 | 1 = 0; // the free end of `head`
    for (let guard = 0; guard < sweeps.length; guard++) {
      const prev = link[head][headEnd];
      if (prev < 0 || prev === start) break;
      const via: 0 | 1 = linkEnd[head][headEnd];
      head = prev;
      headEnd = via === 0 ? 1 : 0;
    }
    const chain: PlannedSweep[] = [];
    let current = head;
    let entry: 0 | 1 = headEnd;
    let closed = false;
    while (current >= 0 && !used[current]) {
      used[current] = 1;
      let s = entry === 0 ? sweeps[current] : reversed(sweeps[current]);
      if (chain.length > 0) {
        const prev = chain[chain.length - 1];
        const same = dot(prev.n1, s.n1) + dot(prev.n2, s.n2);
        const swapped = dot(prev.n1, s.n2) + dot(prev.n2, s.n1);
        if (swapped > same) s = { ...s, n1: s.n2, n2: s.n1 };
        s = { ...s, a: prev.b };
      }
      chain.push(s);
      const exit: 0 | 1 = entry === 0 ? 1 : 0;
      const next = link[current][exit];
      if (next >= 0 && used[next]) closed = true;
      entry = linkEnd[current][exit];
      current = next;
    }
    // A closed loop (a circle cut into facets) is built as one closed loft, with
    // no ends to trim, provided the faces line up all the way round.
    if (closed && chain.length >= 3) {
      const first = chain[0];
      const last = chain[chain.length - 1];
      const same = dot(last.n1, first.n1) + dot(last.n2, first.n2);
      const swapped = dot(last.n1, first.n2) + dot(last.n2, first.n1);
      const gap = len(sub(last.b, first.a));
      if (same >= swapped && gap < 1e-3) (chain as ClosedChain).closed = true;
    }
    chains.push(chain);
  };
  for (let i = 0; i < sweeps.length; i++) if (!used[i]) walk(i);
  return chains;
}
