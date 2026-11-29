/**
 * Solids for the rolling-ball bevel: edge sweeps and vertex blends.
 *
 * Edge sweep
 * ----------
 * For an edge with outward face normals n1, n2 the cross-section is the
 * sliver between the sharp edge and a circle of radius ρ tangent to both
 * faces. A convex edge removes it (circle centre inside the material); a
 * concave edge adds it (circle centre in the air wedge). The section is the
 * same polygon in both cases, built in the frame
 *
 *   ex = bisector of m1, m2 (points at the circle centre)
 *   ey = unit(m1 − m2)
 *
 * with m = −n for convex and m = +n for concave edges.
 *
 * Unlike a plain sliver, the section carries a *band*: its outline runs a
 * distance h = band·ρ past both face planes (away from the circle). The band
 * does three things:
 *   - the boolean never sees the sweep's side walls coplanar with the faces;
 *   - irregularities thinner than h next to the edge (sliver steps, 1 µm
 *     z-offsets between two caps, a face that is a few degrees off) are
 *     swept away instead of surviving as a ridge inside the fillet;
 *   - a concave fill overlaps the material it is fused to.
 *
 * The radius may vary linearly from A to B, fade to zero over `taperA/B`, and
 * the sweep may run `extendA/B` past an endpoint at the end radius. The
 * kernel trims extended ends with planes (miter and end-face planes), so a
 * sweep never needs to know its neighbours.
 *
 * Vertex blend
 * ------------
 * Where every feature edge at a vertex is beveled, the edge sweeps alone leave
 * the intersection of their cylinders — a sharp spike. The blend is the exact
 * rolling-ball result of the local cone: with planes n_i·x = d_i,
 *
 *   region = { d_i − r − m ≤ n_i·x ≤ d_i + ε }   (inside, within reach)
 *   K      = { n_i·x ≤ d_i − r }                 (ball centres)
 *   blend  = region ∩ ball(p, ρ) − (K ⊕ B_r)
 *
 * K ⊕ B_r is convex and is built as the hull of a sphere placed at each vertex
 * of K. It works for any number of faces, so irregular corners (a near-flat
 * crease, a split face) still get a round blend. Concave corners use the
 * mirrored construction and are added.
 *
 * The blend owns only the corner. Each edge sweep ends on the plane through the
 * ball centre perpendicular to its edge, which is where the ball leaves the
 * edge's cylinder, and the blend is cut to the cell on the node's side of those
 * planes (`blendFrame`), so a sweep and a blend never overlap.
 *
 * Wrap
 * ----
 * Two beveled rims that meet over an inside edge nobody selected: the ball does
 * not stop at a mitre, it goes round that edge on a circle of radius r. The
 * cutter is the first rim's section revolved about the edge's axis until it is
 * the second rim's section (`buildWrap`), a quarter of a horn torus.
 */
import type { Manifold, ManifoldToplevel } from 'manifold-3d';
import type { Vec3 } from '../types';

export interface RawSolid {
  positions: Float32Array;
  indices: Uint32Array;
}

/**
 * Where a sweep meets a corner blend the section must be the blend's circle, so
 * the profile eases back to circular there: it is 0.5 at distance `at` from the
 * end and reaches the sweep's own profile `length` further along.
 */
export interface Ease {
  at: number;
  length: number;
}

export interface SweepSpec {
  a: Vec3;
  b: Vec3;
  n1: Vec3;
  n2: Vec3;
  concave: boolean;
  radiusA: number;
  radiusB: number;
  /** linear fade to zero ending at A / B, mm (0 = none) */
  taperA: number;
  taperB: number;
  /** sweep overshoot past A / B at the end radius, mm */
  extendA: number;
  extendB: number;
  segments: number;
  /** 0 = chamfer chord, 0.5 = circle, 1 = boxy */
  profile: number;
  /** band thickness as a fraction of the local radius */
  band: number;
  /** pulls the arc in by this many mm (retry only) */
  inset: number;
  /** angle (rad) at which the band's feet lean along the faces; 0 = straight out (see `section`) */
  lead?: number;
  /** profile eases to circular next to a corner blend at the A / B end */
  easeA?: Ease;
  easeB?: Ease;
}

// --- vector helpers ---------------------------------------------------------

export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: Vec3): Vec3 => {
  const l = len(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

// --- section ----------------------------------------------------------------

export interface SectionFrame {
  ex: Vec3;
  ey: Vec3;
  half: number;
  cosHalf: number;
  sinHalf: number;
}

export function sectionFrame(n1: Vec3, n2: Vec3, d: Vec3, concave: boolean): SectionFrame | null {
  const sign = concave ? 1 : -1;
  let m1 = mul(n1, sign);
  let m2 = mul(n2, sign);
  m1 = unit(sub(m1, mul(d, dot(m1, d))));
  m2 = unit(sub(m2, mul(d, dot(m2, d))));
  const c = dot(m1, m2);
  if (1 + c < 1e-4) return null; // folded back on itself
  const bis = add(m1, m2);
  if (len(bis) < 1e-6) return null;
  const ex = unit(bis);
  const diff = sub(m1, m2);
  if (len(diff) < 1e-9) return null; // coplanar faces: nothing to round
  const ey = unit(diff);
  const half = Math.acos(clamp(c, -1, 1)) / 2;
  const cosHalf = Math.cos(half);
  if (cosHalf < 1e-3) return null;
  return { ex, ey, half, cosHalf, sinHalf: Math.sin(half) };
}

/** Footprint of a radius-1 fillet on either face: tan(half). */
export function footprintFactor(n1: Vec3, n2: Vec3): number {
  const c = clamp(dot(n1, n2), -1, 1);
  return Math.tan(Math.acos(c) / 2);
}

/**
 * Section outline at radius ρ as (x, y) pairs in the frame: band corner,
 * band foot on face 1, the arc from face 1 to face 2, band foot on face 2.
 * Star-shaped from point 0, so caps can be fans.
 */
export function section(
  rho: number,
  frame: SectionFrame,
  segments: number,
  profile: number,
  inset: number,
  band: number,
  lead = 0,
): number[] {
  const { cosHalf: ch, sinHalf: sh } = frame;
  const h = band * rho + Math.min(1e-3, 0.05 * rho);
  const out: number[] = [-h / ch, 0];
  const arc = arcPoints(rho, frame, segments, profile, inset);
  const last = arc.length - 2;
  if (lead <= 0) {
    // band feet straight out from the tangent points: −m1 = −(ch, sh), −m2 = (−ch, sh)
    out.push(arc[0] - h * ch, arc[1] - h * sh);
    out.push(...arc);
    out.push(arc[last] - h * ch, arc[last + 1] + h * sh);
    return out;
  }
  // Band feet that lean along the face. Straight out from the tangent point the
  // band ends in a wall, and where the surface a little way on is a hair above
  // the face's plane (the next facet of a curve that bends the other way) that
  // wall stands out of it as a ledge, a dark hairline along the whole bevel. A
  // foot that leaves along the face, tilted `lead` away from the material, rises
  // faster than such a facet: the cut ends in a point on the surface and the
  // bevel meets it in a crease no steeper than its own facets, no step.
  const along = Math.cos(lead);
  const out1 = Math.sin(lead);
  const reach = Math.min(h, LEAD_RISE * rho) / out1;
  // face 1: tangent away from the edge (sh, −ch), outward normal (−ch, −sh)
  out.push(arc[0] + reach * (along * sh - out1 * ch), arc[1] + reach * (-along * ch - out1 * sh));
  out.push(...arc);
  // face 2: tangent (sh, ch), outward normal (−ch, sh)
  out.push(arc[last] + reach * (along * sh - out1 * ch), arc[last + 1] + reach * (along * ch + out1 * sh));
  return out;
}

/** How far the leaning feet of a section rise above the face, as a fraction of the radius. */
const LEAD_RISE = 0.06;
/** How far toward the sharp corner the boxiest profile (1) moves the arc. */
const BOXY = 0.7;

/** The fillet curve from face 1 to face 2 as (x, y) pairs in the frame. */
export function arcPoints(
  rho: number,
  frame: SectionFrame,
  segments: number,
  profile: number,
  inset: number,
): number[] {
  const { cosHalf: ch, sinHalf: sh } = frame;
  const R = Math.max(rho - inset, rho * 0.3);
  const cx = rho / ch;
  const arc: number[] = [];
  const xTan = cx - R * ch;
  const yTan = R * sh;
  for (let j = 0; j <= segments; j++) {
    const f = j / segments;
    // The circle's points are spaced like the great circle of the blend's sphere,
    // which is bent from a quarter circle onto the two face normals: the point at
    // fraction f lies in direction a·cos(90° f) + b·sin(90° f), a and b being the
    // directions from the centre to the two tangent points. At 90° that is an even
    // angular spacing; on any other dihedral an even spacing left the sweep's
    // vertices up to 0.07 R from the blend's, and the two met in slivers.
    const phi = (Math.PI / 2) * f;
    const ca = Math.cos(phi);
    const sa = Math.sin(phi);
    const ux = -ch * (ca + sa);
    const uy = sh * (sa - ca);
    const ul = Math.hypot(ux, uy);
    let x = cx + (R * ux) / ul;
    let y = (R * uy) / ul;
    if (profile !== 0.5) {
      const chordX = xTan;
      const chordY = -yTan + 2 * yTan * f;
      if (profile < 0.5) {
        const t = profile / 0.5;
        x = chordX + (x - chordX) * t;
        y = chordY + (y - chordY) * t;
      } else {
        // Boxy: part of the way from the circle to the sharp corner (tangent
        // point, edge, tangent point), along the ray from the circle's centre.
        // Pushing the point away from the chord instead would carry the arc out
        // of the wedge on acute edges and fold the section over itself.
        const t = BOXY * ((profile - 0.5) / 0.5);
        const side = y < 0 ? -1 : 1;
        const u = cx / ((y * xTan) / (side * yTan) - (x - cx));
        const kx = cx + u * (x - cx);
        const ky = u * y;
        x += (kx - x) * t;
        y += (ky - y) * t;
      }
    }
    arc.push(x, y);
  }
  return arc;
}

// --- sweep ------------------------------------------------------------------

export function buildSweep(spec: SweepSpec): RawSolid | null {
  return buildChainSweep([spec]);
}

type Ring = Vec3[] | Vec3; // full section, or the apex of a fade

/**
 * Rings for one edge sweep, from its A end (or A extension) to its B end.
 * `joinA` / `joinB` drop the fade and extension at that end because a chain
 * neighbour continues there.
 */
function edgeRings(spec: SweepSpec, joinA: boolean, joinB: boolean): { rings: Ring[]; d: Vec3 } | null {
  const ab = sub(spec.b, spec.a);
  const L = len(ab);
  if (!(L > 1e-6)) return null;
  const d = unit(ab);
  const frame = sectionFrame(spec.n1, spec.n2, d, spec.concave);
  if (!frame) return null;
  const segments = Math.max(1, Math.round(spec.segments));

  let taperA = joinA ? 0 : Math.max(0, spec.taperA);
  let taperB = joinB ? 0 : Math.max(0, spec.taperB);
  if (taperA + taperB > 0.95 * L) {
    const s = (0.95 * L) / (taperA + taperB);
    taperA *= s;
    taperB *= s;
  }
  const extendA = joinA || taperA > 0 ? 0 : Math.max(0, spec.extendA);
  const extendB = joinB || taperB > 0 ? 0 : Math.max(0, spec.extendB);
  const rA = Math.max(0, spec.radiusA);
  const rB = Math.max(0, spec.radiusB);

  const rho = (t: number): number => {
    const base = rA + (rB - rA) * clamp(t / L, 0, 1);
    let fade = 1;
    if (taperA > 0 && t < taperA) fade = Math.min(fade, Math.max(0, t) / taperA);
    if (taperB > 0 && t > L - taperB) fade = Math.min(fade, Math.max(0, L - t) / taperB);
    return base * fade;
  };

  const easing = Math.abs(spec.profile - 0.5) > 1e-6;
  const easeAt: number[] = [];
  const easeFrom = (ease: Ease | undefined, fromA: boolean) => {
    if (!easing || !ease || !(ease.length > 1e-6)) return;
    for (const f of [0, 1]) {
      const d = ease.at + ease.length * f;
      easeAt.push(fromA ? d : L - d);
    }
  };
  easeFrom(spec.easeA, true);
  easeFrom(spec.easeB, false);
  const profileAt = (t: number): number => {
    let w = 1;
    for (const [ease, d] of [
      [spec.easeA, t],
      [spec.easeB, L - t],
    ] as const) {
      if (!easing || !ease || !(ease.length > 1e-6)) continue;
      const x = clamp((d - ease.at) / ease.length, 0, 1);
      w = Math.min(w, x);
    }
    return 0.5 + (spec.profile - 0.5) * w;
  };

  const ts = [-extendA, 0, taperA, L - taperB, L, L + extendB, ...easeAt.filter((t) => t > 0 && t < L)].sort((x, y) => x - y);
  const stations: number[] = [];
  for (const t of ts) {
    if (stations.length === 0 || t - stations[stations.length - 1] > 1e-7) stations.push(t);
  }
  if (stations.length < 2) return null;

  const M = segments + 4;
  const rings: Ring[] = [];
  for (const t of stations) {
    const o: Vec3 = [spec.a[0] + d[0] * t, spec.a[1] + d[1] * t, spec.a[2] + d[2] * t];
    const r = rho(t);
    if (r <= 1e-7) {
      rings.push(o);
      continue;
    }
    const pts = section(r, frame, segments, profileAt(t), spec.inset, spec.band, spec.lead);
    const ring: Vec3[] = new Array(M);
    for (let k = 0; k < M; k++) {
      const x = pts[k * 2];
      const y = pts[k * 2 + 1];
      ring[k] = [
        o[0] + frame.ex[0] * x + frame.ey[0] * y,
        o[1] + frame.ex[1] * x + frame.ey[1] * y,
        o[2] + frame.ex[2] * x + frame.ey[2] * y,
      ];
    }
    rings.push(ring);
  }
  return { rings, d };
}

const isFull = (ring: Ring): ring is Vec3[] => Array.isArray(ring[0]);

/**
 * One closed sweep along a chain of edges. Consecutive specs must share their
 * joint point (spec[i].b === spec[i + 1].a), carry matching n1/n2 sides and
 * the same segment count. At each joint the two neighbouring sections are
 * projected onto the miter (bisector) plane along their own edge directions
 * and averaged, so the chain is one seamless solid instead of a row of
 * separately trimmed pieces.
 */
export function buildChainSweep(specs: SweepSpec[], closed = false): RawSolid | null {
  if (specs.length < (closed ? 3 : 1)) return null;
  const parts: { rings: Ring[]; d: Vec3 }[] = [];
  for (let i = 0; i < specs.length; i++) {
    const part = edgeRings(specs[i], closed || i > 0, closed || i < specs.length - 1);
    if (!part) return null;
    parts.push(part);
  }

  const rings: Ring[] = [];
  for (let i = 0; i < parts.length; i++) {
    const own = parts[i].rings;
    if (i === 0) {
      rings.push(...own);
      continue;
    }
    // merge the previous end ring with this start ring on the miter plane
    const prev = rings.pop()!;
    const next = own[0];
    if (!isFull(prev) || !isFull(next) || prev.length !== next.length) return null;
    const joint = specs[i].a;
    const d0 = parts[i - 1].d;
    const d1 = parts[i].d;
    const nb = unit(add(d0, d1));
    const c0 = dot(d0, nb);
    const c1 = dot(d1, nb);
    if (c0 < 0.3 || c1 < 0.3) return null;
    const merged: Vec3[] = prev.map((p0, k) => {
      const p1 = next[k];
      const q0 = add(p0, mul(d0, dot(sub(joint, p0), nb) / c0));
      const q1 = add(p1, mul(d1, dot(sub(joint, p1), nb) / c1));
      return mul(add(q0, q1), 0.5);
    });
    rings.push(merged, ...own.slice(1));
  }
  if (!rings.some(isFull)) return null;

  if (closed) {
    // the last section meets the first on the miter plane of the closing joint
    const prev = rings.pop()!;
    const next = rings[0];
    if (!isFull(prev) || !isFull(next) || prev.length !== next.length) return null;
    const joint = specs[0].a;
    const d0 = parts[parts.length - 1].d;
    const d1 = parts[0].d;
    const nb = unit(add(d0, d1));
    const c0 = dot(d0, nb);
    const c1 = dot(d1, nb);
    if (c0 < 0.3 || c1 < 0.3) return null;
    rings[0] = prev.map((p0, k) => {
      const q0 = add(p0, mul(d0, dot(sub(joint, p0), nb) / c0));
      const q1 = add(next[k], mul(d1, dot(sub(joint, next[k]), nb) / c1));
      return mul(add(q0, q1), 0.5);
    });
    rings.push(rings[0]); // the same ring again: the loft closes on itself
  }

  const verts: number[] = [];
  const ids: (number[] | number)[] = [];
  for (let ri = 0; ri < rings.length; ri++) {
    const ring = rings[ri];
    if (closed && ri === rings.length - 1) {
      ids.push(ids[0]); // share the first ring's vertices
      continue;
    }
    if (isFull(ring)) {
      const list: number[] = [];
      for (const p of ring) {
        list.push(verts.length / 3);
        verts.push(p[0], p[1], p[2]);
      }
      ids.push(list);
    } else {
      ids.push(verts.length / 3);
      verts.push(ring[0], ring[1], ring[2]);
    }
  }
  const M = (ids.find((x) => typeof x !== 'number') as number[]).length;

  const tris: number[] = [];
  for (let i = 0; i < ids.length - 1; i++) {
    const A = ids[i];
    const B = ids[i + 1];
    if (typeof A === 'number' && typeof B === 'number') continue;
    if (typeof A === 'number') {
      const b = B as number[];
      for (let k = 0; k < M; k++) tris.push(A, b[k], b[(k + 1) % M]);
    } else if (typeof B === 'number') {
      for (let k = 0; k < M; k++) tris.push(A[k], B, A[(k + 1) % M]);
    } else {
      for (let k = 0; k < M; k++) {
        const k2 = (k + 1) % M;
        tris.push(A[k], B[k], B[k2]);
        tris.push(A[k], B[k2], A[k2]);
      }
    }
  }
  const first = ids[0];
  const last = ids[ids.length - 1];
  if (!closed && typeof first !== 'number') {
    for (let k = 1; k < M - 1; k++) tris.push(first[0], first[k], first[k + 1]);
  }
  if (!closed && typeof last !== 'number') {
    for (let k = 1; k < M - 1; k++) tris.push(last[0], last[k + 1], last[k]);
  }

  const solid: RawSolid = { positions: new Float32Array(verts), indices: new Uint32Array(tris) };
  orientOutward(solid);
  return solid;
}

// --- rim around a fillet ------------------------------------------------------

/**
 * A rolling ball rounding the edge a fillet leaves on a face (the cap) it runs
 * out through, on the cap's side of the part.
 *
 * Where the fillet leaves the cap at a slant, the rim is not a sweep along the
 * edge: the ball is tangent to the cap and to the fillet's surface, but it touches
 * that surface a good way from the edge, beyond the facet the edge is on (a ball in
 * a wedge of 45° touches both faces 2.4 radii from its corner). A section that
 * follows the plane of that one facet runs on past it, below the floor beside the
 * fillet, and digs a trench there.
 *
 * What is cut away is simple though. The fillet is a ruled surface, all its sections
 * the same along `dIn`; the ball's centre goes along the surface's offset (shifted
 * into the part by the radius, with a circle of the radius round each vertex of the
 * profile) on the plane `radius` under the cap. The rim removes whatever is of the
 * part, between the cap and the surface, on the edge's side of two surfaces: the
 * one the ball's radii to the cap sweep (the centre's path drawn out along the cap's
 * normal) and the one its radii to the fillet sweep, and outside the ball. The
 * surface itself does not come into it: the base is there and the cutter is
 * subtracted from it. The first part is a union, one convex piece per step of the
 * ball's path, each a block cut by planes (and overlapping the next a hair, so no
 * membrane of the part is left between them); the ball is one loft of its sections
 * along the path (a union of hulls), subtracted once.
 */
export interface CanalSpec {
  /** unit normal of the cap, pointing out of the part */
  capNormal: Vec3;
  /** capNormal · x = capD on the cap */
  capD: number;
  /** unit direction the fillet runs, into the part */
  dIn: Vec3;
  /** the fillet's profile in a plane perpendicular to dIn: a point far up the wall, the arc, a point far along the floor */
  profile: Vec3[];
  /** a point on the air side of every piece of the profile (the fillet's ball centre) */
  air: Vec3;
  radius: number;
  /** points on the cap where the rims on either side end (the arc's ends) */
  start: Vec3;
  end: Vec3;
  segments: number;
  profileShape: number;
  band: number;
  inset: number;
}

/** One step of the rim: planes keeping {n·x ≤ c} of a block. */
export interface CanalPiece {
  planes: { n: Vec3; c: number }[];
  centre: Vec3;
  /** the block is a cube this many across, round `centre` */
  size: number;
}

const unitOrNull = (a: Vec3): Vec3 | null => {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null;
};

interface CanalStation {
  c: Vec3;
  t: Vec3;
  r: Vec3;
}

export function canalCutter(spec: CanalSpec): { pieces: CanalPiece[]; ball: Vec3[][] } | null {
  const { capNormal: cn, capD, dIn, profile, air, radius: rho } = spec;
  const m = profile.length;
  if (m < 4 || !(rho > 1e-9)) return null;
  const cnd = dot(cn, dIn);
  if (!(cnd < -0.05)) return null;
  const yIn = (x: Vec3): number => capD - dot(cn, x);

  // the pieces of the profile and their normals (pointing to the air)
  const nrm: Vec3[] = [];
  const dirs: Vec3[] = [];
  for (let p = 0; p < m - 1; p++) {
    const d = unitOrNull(sub(profile[p + 1], profile[p]));
    if (!d) return null;
    let n = unitOrNull(cross(dIn, d));
    if (!n) return null;
    if (dot(n, sub(air, profile[p])) < 0) n = mul(n, -1);
    dirs.push(d);
    nrm.push(n);
  }
  const sgn = Math.sign(dot(cross(dIn, nrm[0]), dirs[0])) || 1;
  const lift = (o: Vec3): Vec3 => add(o, mul(dIn, (yIn(o) - rho) / cnd));
  const station = (nn: Vec3, v: Vec3): CanalStation | null => {
    const tau = mul(cross(dIn, nn), sgn);
    const t = unitOrNull(sub(tau, mul(dIn, dot(cn, tau) / cnd)));
    if (!t) return null;
    return { c: lift(sub(v, mul(nn, rho))), t, r: nn };
  };

  // the ball's path: a circle of the radius round each vertex of the profile, and straight between
  const stations: CanalStation[] = [];
  const maxTurn = (6 * Math.PI) / 180;
  for (let v = 1; v <= m - 2; v++) {
    const nIn = nrm[v - 1];
    const nOut = nrm[v];
    const phi = Math.acos(clamp(dot(nIn, nOut), -1, 1));
    const steps = Math.max(1, Math.ceil(phi / maxTurn));
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      let nn: Vec3 = nIn;
      if (phi > 1e-6) {
        const a = Math.sin((1 - f) * phi) / Math.sin(phi);
        const b = Math.sin(f * phi) / Math.sin(phi);
        nn = unit(add(mul(nIn, a), mul(nOut, b)));
      }
      const st = station(nn, profile[v]);
      if (!st) return null;
      stations.push(st);
    }
  }
  // end stations: on the straight stretches of the path, in the planes the rims end in
  {
    const first = stations[0];
    const lam0 = dot(sub(spec.start, first.c), first.t);
    if (lam0 > 0.5 * rho) return null;
    if (Math.abs(lam0) > 1e-9) stations.unshift({ ...first, c: add(first.c, mul(first.t, lam0)) });
    const last = stations[stations.length - 1];
    const lam1 = dot(sub(spec.end, last.c), last.t);
    if (lam1 < -0.5 * rho) return null;
    if (Math.abs(lam1) > 1e-9) stations.push({ ...last, c: add(last.c, mul(last.t, lam1)) });
  }
  // the stations must go forward
  for (let i = 0; i + 1 < stations.length; i++) {
    if (!(dot(sub(stations[i + 1].c, stations[i].c), stations[i].t) > 1e-9)) {
      stations.splice(i + 1, 1);
      i--;
    }
  }
  if (stations.length < 2) return null;

  const nudge = 0.03 * rho;
  const segments = Math.max(1, Math.round(spec.segments));
  interface Section {
    c: Vec3;
    t: Vec3;
    r: Vec3;
    ex: Vec3;
    /** the ball's arc and the corner of its sector, all pushed a hair past the radii */
    ring: Vec3[];
  }
  const sections: Section[] = [];
  for (const st of stations) {
    const frame = sectionFrame(cn, st.r, st.t, false);
    if (!frame) return null;
    const o = sub(st.c, mul(frame.ex, rho / frame.cosHalf));
    const arc = arcPoints(rho, frame, segments, spec.profileShape, spec.inset);
    const pts: Vec3[] = [];
    for (let j = 0; j < arc.length; j += 2) pts.push(add(o, add(mul(frame.ex, arc[j]), mul(frame.ey, arc[j + 1]))));
    // away from the edge's side of the radii: past them, into the half of the ball that stays
    const away = (radial: Vec3): Vec3 | null => {
      const v = unitOrNull(cross(st.t, radial));
      if (!v) return null;
      return dot(v, frame.ex) < 0 ? mul(v, -1) : v;
    };
    const v1 = away(cn);
    const v2 = away(st.r);
    if (!v1 || !v2) return null;
    const ring: Vec3[] = [
      add(pts[0], mul(v1, nudge)),
      ...pts,
      add(pts[pts.length - 1], mul(v2, nudge)),
      add(st.c, add(mul(v1, nudge), mul(v2, nudge))),
    ];
    sections.push({ c: st.c, t: st.t, r: st.r, ex: frame.ex, ring });
  }

  // the pieces that are cut away
  const reach = 4 * rho;
  const overlap = Math.max(0.01 * rho, 0.006);
  const pieces: CanalPiece[] = [];
  for (let i = 0; i + 1 < sections.length; i++) {
    const a = sections[i];
    const b = sections[i + 1];
    const chord = sub(b.c, a.c);
    const ex = unitOrNull(add(a.ex, b.ex));
    const rAvg = unitOrNull(add(a.r, b.r));
    if (!ex || !rAvg) return null;
    // the planes of the two radii's surfaces, on the edge's side
    let n1 = unitOrNull(cross(chord, cn));
    let n2 = unitOrNull(cross(chord, rAvg));
    if (!n1 || !n2) return null;
    if (dot(n1, ex) < 0) n1 = mul(n1, -1);
    if (dot(n2, ex) < 0) n2 = mul(n2, -1);
    const mid = mul(add(a.c, b.c), 0.5);
    const away = mul(ex, -1);
    pieces.push({
      planes: [
        // the cap, and a hair beyond it
        { n: cn, c: capD + spec.band * rho + Math.min(1e-3, 0.05 * rho) },
        { n: n1, c: dot(n1, a.c) },
        { n: n2, c: dot(n2, a.c) },
        // the steps overlap a hair: trimmed to exactly the same plane they leave a membrane of the part between them
        { n: mul(a.t, -1), c: -dot(a.t, a.c) + overlap },
        { n: b.t, c: dot(b.t, b.c) + overlap },
        // not far from the ball, and no further past the surface it touches than the fillet's own height:
        // the cone the two radii span goes on across the groove otherwise, to the walls on its far side
        { n: away, c: dot(away, mid) + reach },
        { n: rAvg, c: dot(rAvg, mid) + rho + 2 * rho },
      ],
      centre: mid,
      size: 2 * reach + 2 * len(chord),
    });
  }

  // the ball: the hull of each two neighbouring sections, a little beyond both (a loft of the sections
  // folds over itself on the inside of the path where it turns as tightly as the ball is big, the
  // circle round a vertex of the profile does; the hulls overlap and are united)
  const ball: Vec3[][] = [];
  for (let i = 0; i + 1 < sections.length; i++) {
    const a = sections[i];
    const b = sections[i + 1];
    ball.push([
      ...a.ring.map((q) => sub(q, mul(a.t, 2 * overlap))),
      ...a.ring,
      ...b.ring,
      ...b.ring.map((q) => add(q, mul(b.t, 2 * overlap))),
    ]);
  }
  return { pieces, ball };
}

/**
 * The cross-section of a sweep at its A end: the ring of points the sweep
 * itself would start from. Used to start and end a wrap on exactly the section
 * of the two rims it joins.
 */
export function sectionRing(spec: SweepSpec): Vec3[] | null {
  const ab = sub(spec.b, spec.a);
  if (!(len(ab) > 1e-6)) return null;
  const d = unit(ab);
  const frame = sectionFrame(spec.n1, spec.n2, d, spec.concave);
  if (!frame) return null;
  const r = Math.max(0, spec.radiusA);
  if (r <= 1e-7) return null;
  const segments = Math.max(1, Math.round(spec.segments));
  const pts = section(r, frame, segments, spec.profile, spec.inset, spec.band, spec.lead);
  const M = segments + 4;
  const ring: Vec3[] = new Array(M);
  for (let k = 0; k < M; k++) {
    const x = pts[k * 2];
    const y = pts[k * 2 + 1];
    ring[k] = [
      spec.a[0] + frame.ex[0] * x + frame.ey[0] * y,
      spec.a[1] + frame.ex[1] * x + frame.ey[1] * y,
      spec.a[2] + frame.ex[2] * x + frame.ey[2] * y,
    ];
  }
  return ring;
}

/** Rotate `p` about the line through `pivot` along unit `axis` by `angle` (Rodrigues). */
function rotateAbout(p: Vec3, pivot: Vec3, axis: Vec3, angle: number): Vec3 {
  const v = sub(p, pivot);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const k = cross(axis, v);
  const kd = dot(axis, v) * (1 - c);
  return [
    pivot[0] + v[0] * c + k[0] * s + axis[0] * kd,
    pivot[1] + v[1] * c + k[1] * s + axis[1] * kd,
    pivot[2] + v[2] * c + k[2] * s + axis[2] * kd,
  ];
}

/**
 * The cutter that carries a bevel around a reflex corner: `start` revolved about
 * the axis through `pivot` until it becomes `end`. Where two beveled rims meet
 * over an unbeveled inside edge the rolling ball does not stop at a mitre, it
 * follows a circle around that edge, so the rim's footprint turns the corner as
 * a quarter disc and the surface is a horn torus (tangent to both rims). The
 * first and last rings are the rims' own sections, so the wrap joins them
 * without a step.
 */
export function buildWrap(
  start: Vec3[],
  end: Vec3[],
  pivot: Vec3,
  axis: Vec3,
  angle: number,
  steps: number,
): RawSolid | null {
  const M = start.length;
  if (M < 3 || end.length !== M || steps < 1) return null;
  const rings: Vec3[][] = [start];
  for (let i = 1; i < steps; i++) {
    // Rims with the same dihedral have congruent sections, and `start` turned by
    // a fraction of the angle is `end` turned back by the rest. When the
    // dihedrals differ (a chamfer against a square edge) the two sections are
    // not the same shape, and the rings change from one to the other along the way.
    const t = i / steps;
    const a = start.map((p) => rotateAbout(p, pivot, axis, angle * t));
    const b = end.map((p) => rotateAbout(p, pivot, axis, -angle * (1 - t)));
    rings.push(a.map((p, k) => add(mul(p, 1 - t), mul(b[k], t))));
  }
  rings.push(end);

  const verts: number[] = [];
  const ids: number[][] = [];
  for (const ring of rings) {
    const list: number[] = [];
    for (const p of ring) {
      list.push(verts.length / 3);
      verts.push(p[0], p[1], p[2]);
    }
    ids.push(list);
  }
  const tris: number[] = [];
  for (let i = 0; i < ids.length - 1; i++) {
    const A = ids[i];
    const B = ids[i + 1];
    for (let k = 0; k < M; k++) {
      const k2 = (k + 1) % M;
      tris.push(A[k], B[k], B[k2]);
      tris.push(A[k], B[k2], A[k2]);
    }
  }
  const first = ids[0];
  const last = ids[ids.length - 1];
  for (let k = 1; k < M - 1; k++) tris.push(first[0], first[k], first[k + 1]);
  for (let k = 1; k < M - 1; k++) tris.push(last[0], last[k + 1], last[k]);

  const solid: RawSolid = { positions: new Float32Array(verts), indices: new Uint32Array(tris) };
  orientOutward(solid);
  return solid;
}

export function orientOutward(solid: RawSolid): void {
  const p = solid.positions;
  const idx = solid.indices;
  let v = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3;
    const b = idx[t + 1] * 3;
    const c = idx[t + 2] * 3;
    v +=
      p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) +
      p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2]) +
      p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  if (v >= 0) return;
  for (let t = 0; t < idx.length; t += 3) {
    const tmp = idx[t + 1];
    idx[t + 1] = idx[t + 2];
    idx[t + 2] = tmp;
  }
}

// --- vertex blend -----------------------------------------------------------

export interface Plane {
  /** unit outward normal */
  n: Vec3;
  /** n·x = d on the plane */
  d: number;
}

export function vertsOf(m: Manifold): Vec3[] {
  const mesh = m.getMesh();
  const out: Vec3[] = [];
  try {
    const np = mesh.numProp;
    for (let i = 0; i < mesh.vertProperties.length; i += np) {
      out.push([mesh.vertProperties[i], mesh.vertProperties[i + 1], mesh.vertProperties[i + 2]]);
    }
  } finally {
    (mesh as unknown as { delete?: () => void }).delete?.();
  }
  return out;
}

/** Keep { n·x ≤ c }. */
export function keepBelow(m: Manifold, n: Vec3, c: number): Manifold {
  return m.trimByPlane([-n[0], -n[1], -n[2]], -c);
}

/** Keep { n·x ≥ c }. */
export function keepAbove(m: Manifold, n: Vec3, c: number): Manifold {
  return m.trimByPlane(n, c);
}

export interface BlendResult {
  solid: Manifold;
  /** distance from the node point to the nearest ball centre */
  apexDistance: number;
}

/**
 * Where the rolling ball sits in a corner: `apex` is the ball centre that
 * touches every face, `edges` are the unit directions in which the centres of
 * the edge fillets run away from it (one per beveled edge at the corner, along
 * the edge itself). The sphere of the blend meets each edge's cylinder in the
 * plane through that edge's ring point, perpendicular to its direction, so
 * that plane is where a sweep ends and the blend begins.
 *
 * At a corner whose faces all touch the ball at one point (a cube's, a regular
 * polyhedron's) every ring point is the apex. At one whose offset planes do not
 * meet in a single point (a cuboctahedron's alternating squares and triangles,
 * a prism's corner with unequal faces) the ball's centres form a short ridge
 * between two such points, and each edge's line of centres ends at the one of
 * them that lies on both of its faces: `rings[i]` belongs to `edges[i]`.
 */
/** A K vertex farther than this many radii from the apex is not a ridge end, and gives no ring point. */
const RING_VERTEX_REACH = 4;

export interface BlendFrame {
  apex: Vec3;
  edges: Vec3[];
  rings: Vec3[];
}

/**
 * How far from `from`, along `dir`, the ring plane of the edge running that way
 * lies (negative when the ball's centre is past the edge's end); null when no
 * edge of the frame runs that way.
 */
export function ringAlong(frame: BlendFrame, from: Vec3, dir: Vec3): number | null {
  for (let i = 0; i < frame.edges.length; i++) {
    if (dot(frame.edges[i], dir) > 0.97) return dot(sub(frame.rings[i], from), dir);
  }
  return null;
}

export function blendFrame(
  planes: Plane[],
  p: Vec3,
  radius: number,
  concave: boolean,
): BlendFrame | null {
  if (planes.length < 3 || !(radius > 1e-6)) return null;
  const sign = concave ? -1 : 1;
  const inner: Plane[] = planes.map((plane) => ({
    n: mul(plane.n, sign),
    d: sign * plane.d - radius,
  }));
  // The vertices of K, the cone of ball centres: every triple of planes that meets
  // inside all of them. The apex of a sharp spike lies r / sin(half the tip angle)
  // from the corner, so the nearest vertex is accepted up to 384 radii away.
  const scale = Math.max(1, 12 * radius);
  const tolInside = 1e-7 * scale;
  const vertices: Vec3[] = [];
  for (let i = 0; i < inner.length; i++) {
    for (let j = i + 1; j < inner.length; j++) {
      for (let k = j + 1; k < inner.length; k++) {
        const x = solve3([inner[i].n, inner[j].n, inner[k].n], [inner[i].d, inner[j].d, inner[k].d]);
        if (!x) continue;
        if (inner.some((plane) => dot(plane.n, x) > plane.d + tolInside)) continue;
        if (vertices.some((y) => Math.abs(y[0] - x[0]) + Math.abs(y[1] - x[1]) + Math.abs(y[2] - x[2]) < tolInside)) continue;
        vertices.push(x);
      }
    }
  }
  vertices.sort((a, b) => len(sub(a, p)) - len(sub(b, p)));
  const apex = vertices[0];
  if (!apex || !(len(sub(apex, p)) < 384 * radius)) return null;

  const tol = 1e-5 * Math.max(1, radius);
  const edges: Vec3[] = [];
  const rings: Vec3[] = [];
  for (const vertex of vertices) {
    // A ridge of ball centres is a radius or two long. A vertex of K much farther from the
    // apex belongs to faces that are nearly parallel (the facets of a twisted bar, 3° apart):
    // their planes meet far off, and a ring plane there is a cell that reaches far from the corner.
    if (len(sub(vertex, apex)) > RING_VERTEX_REACH * radius) break;
    const active = inner.filter((plane) => Math.abs(dot(plane.n, vertex) - plane.d) < tol);
    for (let i = 0; i < active.length; i++) {
      for (let j = i + 1; j < active.length; j++) {
        const axis = cross(active[i].n, active[j].n);
        const l = len(axis);
        if (l < 1e-6) continue;
        const along = mul(axis, 1 / l);
        for (const candidate of [along, mul(along, -1)]) {
          // a direction in which K goes on for ever: no plane of K faces it. One that
          // leaves K again (the ridge between two vertices) is not an edge's line.
          if (inner.every((plane) => dot(plane.n, candidate) <= 1e-6)) {
            if (!edges.some((e) => dot(e, candidate) > 1 - 1e-6)) {
              edges.push(candidate);
              rings.push(vertex);
            }
            break;
          }
        }
      }
    }
  }
  return { apex, edges, rings };
}

/**
 * Rolling-ball blend of a corner formed by `planes` (≥ 3, spanning 3-D) near
 * point `p`. Convex corners return material to subtract; concave corners
 * return material to add.
 */
export function buildVertexBlend(
  wasm: ManifoldToplevel,
  planes: Plane[],
  p: Vec3,
  radius: number,
  concave: boolean,
  sphereSegments: number,
  inset = 0,
  band = 0,
  arcSegments = Math.max(1, Math.round(sphereSegments / 4)),
): BlendResult | null {
  if (planes.length < 3 || !(radius > 1e-6)) return null;
  const r = radius;
  // How far the cutter reaches past each face plane. The sweeps reach a band
  // (a fraction of the radius) past their faces; the blend has to reach as far,
  // or on a slightly faceted wall the triangles that rise above its plane are
  // left standing as flaps where the blend meets the sweeps.
  const eps = Math.max(Math.min(1e-3, 0.02 * r), band * r);
  const margin = 0.05 * r;
  const sign = concave ? -1 : 1; // flip planes so the corner is always "convex"
  const flipped: Plane[] = planes.map((plane) => ({ n: mul(plane.n, sign), d: sign * plane.d }));

  // K: ball centres. Its vertices are enumerated directly (a handful of
  // planes), which is far cheaper than trimming a Manifold cube.
  const centres = flipped.map((plane) => ({ n: plane.n, d: plane.d - r }));
  let apexDistance = Infinity;
  let pointed = false;
  for (let H = 12 * r; H <= 800 * r && !pointed; H *= 4) {
    apexDistance = Infinity;
    for (const v of polytopeVertices(centres, p, H)) apexDistance = Math.min(apexDistance, len(sub(v, p)));
    // Only the bounding cube produced vertices: the cone is not pointed near p
    // (or, on a sharp spike, the cube is still too small to hold the apex).
    pointed = apexDistance < H * 0.5;
  }
  if (!pointed) return null;

  // Every region point within r of K has its nearest centre inside
  // ball(p, reach + r), so K clipped to that cube gives the exact K ⊕ B there.
  // On an acute corner the ball centre lies farther from the node than r, so
  // the reach scales with where it actually is.
  const frame = blendFrame(planes, p, radius, concave);
  const reach = frame ? 3 * (apexDistance + r) : apexDistance + 2.5 * r;
  const kv = polytopeVertices(
    flipped.map((plane) => ({ n: plane.n, d: plane.d - r })),
    p,
    reach + 1.5 * r,
  );
  if (kv.length === 0) return null;

  const R = Math.max(r - inset, r * 0.5);
  const segs = Math.max(12, Math.min(48, Math.round(sphereSegments)));
  // The sphere's facets are laid out along its coordinate planes. Each edge
  // sweep lays its arc out along the plane of its two faces, so the sphere is
  // bent until its axes are the corner's face normals. Then the great circle the
  // blend shares with a sweep has its vertices where the sweep's arc has them
  // (for any dihedral, not only 90°), and the two surfaces meet vertex to vertex
  // instead of interleaving: unbent, a model that is not axis-aligned got
  // hundreds of sliver triangles at every corner.
  const aligned = alignToFaces(spherePoints(wasm, R, segs), flipped);
  // (with no frame the points are the cached sphere itself: it must not be added to)
  const sv = aligned.frame ? aligned.points : aligned.points.slice();
  const bent = (n: Vec3) => aligned.frame !== null && aligned.frame.some((f) => dot(f, n) > 1 - 1e-9);
  // The sphere is bent onto three of the corner's face normals, so only the arcs between
  // those three faces have their vertices on it. At a corner of four or more faces the
  // fourth face's tangent point fell between two of its vertices (the hull cut a few
  // per cent of the radius inside the face there), and an edge outside the three met the
  // blend a little off its own arc: a ledge a tenth of a radius wide at the default
  // 4 segments. Both are points of K ⊕ ball itself, so they are added to it as they are:
  // the tangent point of every face, and each edge's own arc at its ring plane.
  if (flipped.length > 3) {
    for (const plane of flipped) if (!bent(plane.n)) sv.push(mul(plane.n, R));
    if (frame) {
      const tolRing = 1e-5 * Math.max(1, r);
      frame.edges.forEach((e, i) => {
        const ring = frame.rings[i];
        const adjacent = flipped.filter(
          (plane) => Math.abs(dot(plane.n, e)) < 1e-4 && Math.abs(dot(plane.n, ring) - (plane.d - r)) < tolRing,
        );
        if (adjacent.length < 2) return;
        // the two faces whose normals are furthest apart bound the edge's arc
        let a = adjacent[0].n;
        let b = adjacent[1].n;
        for (let u = 0; u < adjacent.length; u++) {
          for (let w = u + 1; w < adjacent.length; w++) {
            if (dot(adjacent[u].n, adjacent[w].n) < dot(a, b)) {
              a = adjacent[u].n;
              b = adjacent[w].n;
            }
          }
        }
        // the arc between two of the three normals the sphere is bent onto is on it already
        if (bent(a) && bent(b)) return;
        for (let j = 0; j <= arcSegments; j++) {
          const phi = (Math.PI / 2) * (j / arcSegments);
          sv.push(mul(unit(add(mul(a, Math.cos(phi)), mul(b, Math.sin(phi)))), R));
        }
      });
    }
  }
  const points: Vec3[] = [];
  for (const v of kv) {
    for (const s of sv) points.push([v[0] + s[0], v[1] + s[1], v[2] + s[2]]);
  }
  if (points.length < 4) return null;
  const kb = wasm.Manifold.hull(points);

  // The region the blend may cut. It owns only the corner: the cell on the
  // node's side of the plane where each edge sweep takes over (without that it
  // carried ~2.5 radii of edge strip that overlapped the sweeps, and two
  // near-identical polygon surfaces on top of each other left slivers along the
  // whole strip). The cell is bounded by the faces (a band past each) and those
  // planes, so nothing else limits its depth. A depth slab of r + margin below
  // every face used to, and on a corner sharper than 90° the sweeps take over
  // farther from the node than that, so a strip of wall between the two was
  // left uncut, as a pillar beside the blend.
  const cell: Plane[] = flipped.map((plane) => ({ n: plane.n, d: plane.d + eps }));
  if (frame) {
    frame.edges.forEach((e, i) => cell.push({ n: e, d: dot(e, frame.rings[i]) }));
  } else {
    for (const plane of flipped) {
      cell.push({ n: mul(plane.n, -1), d: -(plane.d - r - margin) });
    }
  }
  const rv = polytopeVertices(cell, p, reach);
  if (rv.length < 4) return null;
  const cellHull = wasm.Manifold.hull(rv);
  const solid = cellHull.subtract(kb);
  // the result holds its operands; the handles can go now
  cellHull.delete();
  kb.delete();
  return { solid, apexDistance };
}

/**
 * Bend `points` (a sphere around the origin whose facets run along the x, y and
 * z planes) so its three axes point along three of the corner's face normals.
 * The coordinate planes then become the planes of the face pairs, so the great
 * circle the blend shares with an edge sweep is the sweep's own arc circle, and
 * because the axes go to the normals themselves (not to an orthonormal frame
 * near them) the arc between two faces ends exactly on both tangent points even
 * when they are not 90° apart. Returns the points unchanged when no three normals
 * give a usable frame.
 */
function alignToFaces(points: Vec3[], planes: Plane[]): { points: Vec3[]; frame: [Vec3, Vec3, Vec3] | null } {
  let best = 0.15; // |det| of a poor frame is small
  let frame: [Vec3, Vec3, Vec3] | null = null;
  for (let i = 0; i < planes.length; i++) {
    for (let j = i + 1; j < planes.length; j++) {
      for (let k = j + 1; k < planes.length; k++) {
        const det = Math.abs(dot(planes[i].n, cross(planes[j].n, planes[k].n)));
        if (det > best) {
          best = det;
          frame = [planes[i].n, planes[j].n, planes[k].n];
        }
      }
    }
  }
  if (!frame) return { points, frame: null };
  const [a, b, c] = frame;
  return {
    frame,
    points: points.map((p) =>
      unit([
        a[0] * p[0] + b[0] * p[1] + c[0] * p[2],
        a[1] * p[0] + b[1] * p[1] + c[1] * p[2],
        a[2] * p[0] + b[2] * p[1] + c[2] * p[2],
      ]).map((x) => x * len(p)) as Vec3,
    ),
  };
}

const sphereCache = new Map<string, Vec3[]>();

function spherePoints(wasm: ManifoldToplevel, radius: number, segments: number): Vec3[] {
  const key = `${radius}|${segments}`;
  let points = sphereCache.get(key);
  if (!points) {
    const sphere = wasm.Manifold.sphere(radius, segments);
    try {
      points = vertsOf(sphere);
    } finally {
      // a width tick makes a new radius, so this is a WASM allocation per preview
      sphere.delete();
    }
    if (sphereCache.size > 64) sphereCache.clear();
    sphereCache.set(key, points);
  }
  return points;
}

/**
 * Vertices of { n_i·x ≤ d_i } ∩ cube(center, half), by testing every triple of
 * bounding planes. Meant for the few planes of one corner.
 */
export function polytopeVertices(planes: Plane[], center: Vec3, half: number): Vec3[] {
  const all: Plane[] = [...planes];
  for (let axis = 0; axis < 3; axis++) {
    const n: Vec3 = [0, 0, 0];
    n[axis] = 1;
    all.push({ n, d: center[axis] + half });
    all.push({ n: mul(n, -1), d: -(center[axis] - half) });
  }
  const tol = 1e-7 * Math.max(1, half);
  const out: Vec3[] = [];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      for (let k = j + 1; k < all.length; k++) {
        const x = solve3([all[i].n, all[j].n, all[k].n], [all[i].d, all[j].d, all[k].d]);
        if (!x) continue;
        let inside = true;
        for (const plane of all) {
          if (dot(plane.n, x) > plane.d + tol) {
            inside = false;
            break;
          }
        }
        if (!inside) continue;
        if (out.some((y) => Math.abs(y[0] - x[0]) + Math.abs(y[1] - x[1]) + Math.abs(y[2] - x[2]) < tol)) continue;
        out.push(x);
      }
    }
  }
  return out;
}

/** Cramer's rule for a 3×3 system; null when (nearly) singular. */
export function solve3(rows: Vec3[], b: number[]): Vec3 | null {
  const [a0, a1, a2] = rows;
  const det = dot(a0, cross(a1, a2));
  if (Math.abs(det) < 1e-9) return null;
  const c12 = cross(a1, a2);
  const c20 = cross(a2, a0);
  const c01 = cross(a0, a1);
  return [
    (b[0] * c12[0] + b[1] * c20[0] + b[2] * c01[0]) / det,
    (b[0] * c12[1] + b[1] * c20[1] + b[2] * c01[1]) / det,
    (b[0] * c12[2] + b[1] * c20[2] + b[2] * c01[2]) / det,
  ];
}
