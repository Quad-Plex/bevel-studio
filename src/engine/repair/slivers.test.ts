import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeMesh, analyzeParsedStl } from '../analyze';
import { parseStl } from '../io/stl';
import { CHECK_MAX_TRIANGLES, initKernel, bevelMesh } from '../bevel/kernel';
import { countSelfIntersections } from '../bevel/selfIntersection';
import { classifyCrossings } from '../bevel/inheritedCrossings';
import { buildTopology } from '../topo/topology';
import { buildEdgeTable } from '../topo/build';
import {
  DEFAULT_BEVEL,
  EDGE_CANDIDATE,
  EDGE_CONCAVE,
  EDGE_CONVEX,
  EDGE_CREASE,
  type EdgeTable,
  type MeshData,
} from '../types';
import { SLIVER_ALTITUDE, SLIVER_ASPECT, SLIVER_EDGE, SLIVER_MIN_LENGTH } from './repair';

/**
 * A closed, finely tessellated stepped cylinder: a raised circular lip of
 * `lipHeight` (well under the 0.05 mm sliver altitude) and `lipWidth` on top of
 * a taller body. Its vertical lip wall is a ring of thin triangles, and its
 * three circular rims are sharp 90° edges.
 */
function steppedLipMesh(
  segments: number,
  radius: number,
  height: number,
  lipWidth: number,
  lipHeight: number,
): MeshData {
  const positions: number[] = [];
  const addVertex = (r: number, z: number, i: number): number => {
    const a = (2 * Math.PI * i) / segments;
    const id = positions.length / 3;
    positions.push(r * Math.cos(a), r * Math.sin(a), z);
    return id;
  };
  const addCenter = (z: number): number => {
    const id = positions.length / 3;
    positions.push(0, 0, z);
    return id;
  };
  const ring = (r: number, z: number) => Array.from({ length: segments }, (_, i) => addVertex(r, z, i));
  const bottomCenter = addCenter(0);
  const bottomOuter = ring(radius, 0);
  const topOuter = ring(radius, height);
  const lipBase = ring(radius - lipWidth, height);
  const lipTop = ring(radius - lipWidth, height + lipHeight);
  const topCenter = addCenter(height + lipHeight);

  const indices: number[] = [];
  const tri = (a: number, b: number, c: number) => indices.push(a, b, c);
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    // bottom disk (-z)
    tri(bottomCenter, bottomOuter[j], bottomOuter[i]);
    // outer wall (+radial)
    tri(bottomOuter[i], bottomOuter[j], topOuter[j]);
    tri(bottomOuter[i], topOuter[j], topOuter[i]);
    // top annulus (+z)
    tri(lipBase[i], topOuter[i], topOuter[j]);
    tri(lipBase[i], topOuter[j], lipBase[j]);
    // raised lip wall (+radial)
    tri(lipBase[i], lipBase[j], lipTop[j]);
    tri(lipBase[i], lipTop[j], lipTop[i]);
    // lip top disk (+z)
    tri(topCenter, lipTop[i], lipTop[j]);
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

function sharpEdgeCount(edges: EdgeTable, atLeast = 80): number {
  let count = 0;
  for (let e = 0; e < edges.count; e++) if (edges.dihedral[e] >= atLeast) count++;
  return count;
}

function uniqueZ(mesh: MeshData): string[] {
  const zs = new Set<string>();
  for (let i = 2; i < mesh.positions.length; i += 3) zs.add(mesh.positions[i].toFixed(6));
  return [...zs].sort();
}

describe('finely tessellated curved lips', () => {
  it('keeps short thin strip triangles of a dense lip wall instead of collapsing the rim', () => {
    const segments = 64;
    const height = 5;
    const lipHeight = 0.028;
    const lipWidth = 0.2;
    const radius = 2;
    const chord = 2 * (radius - lipWidth) * Math.sin(Math.PI / segments);
    expect(chord).toBeLessThan(SLIVER_MIN_LENGTH);
    expect(lipHeight).toBeLessThan(SLIVER_ALTITUDE);
    expect(lipHeight).toBeLessThan(SLIVER_EDGE);
    const mesh = steppedLipMesh(segments, radius, height, lipWidth, lipHeight);
    const result = analyzeMesh(mesh, 'lip-rim');

    expect(result.meta.watertight).toBe(true);
    expect(result.meta.triangles).toBe(segments * 8);
    expect(result.meta.vertices).toBe(segments * 4 + 2);
    expect(result.repairs).toEqual([]);
    // all four rims (bottom, outer top, lip base and lip top) stay sharp 90° rings
    expect(sharpEdgeCount(result.edges)).toBe(segments * 4);
    // the lip rings were not averaged to an intermediate height
    expect(uniqueZ(result.mesh)).toEqual([
      Math.fround(0).toFixed(6),
      Math.fround(height).toFixed(6),
      Math.fround(height + lipHeight).toFixed(6),
    ]);
  });

  it('leaves a long strip just below the aspect threshold alone', () => {
    // A chord >= SLIVER_MIN_LENGTH with a height chosen to put the lip-wall
    // triangles just under SLIVER_ASPECT (about 90:1), altitude still under
    // SLIVER_ALTITUDE and a short edge under SLIVER_EDGE: the old uncapped R1b
    // collapsed it, the aspect threshold keeps it.
    const segments = 64;
    const height = 5;
    const lipWidth = 0.2;
    const radius = 6;
    const chord = 2 * (radius - lipWidth) * Math.sin(Math.PI / segments);
    const lipHeight = chord / (SLIVER_ASPECT * 0.9);
    const longest = Math.hypot(chord, lipHeight);
    const altitude = (chord * lipHeight) / longest;
    const aspect = longest / altitude;
    expect(longest).toBeGreaterThanOrEqual(SLIVER_MIN_LENGTH);
    expect(lipHeight).toBeLessThan(SLIVER_EDGE);
    expect(altitude).toBeLessThan(SLIVER_ALTITUDE);
    expect(aspect).toBeGreaterThan(SLIVER_ASPECT * 0.85);
    expect(aspect).toBeLessThan(SLIVER_ASPECT);
    const mesh = steppedLipMesh(segments, radius, height, lipWidth, lipHeight);
    const result = analyzeMesh(mesh, 'fine-lip');

    expect(result.meta.watertight).toBe(true);
    expect(result.meta.triangles).toBe(segments * 8);
    expect(result.meta.vertices).toBe(segments * 4 + 2);
    expect(result.repairs).toEqual([]);
    expect(sharpEdgeCount(result.edges)).toBe(segments * 4);
    expect(uniqueZ(result.mesh)).toEqual([
      Math.fround(0).toFixed(6),
      Math.fround(height).toFixed(6),
      Math.fround(height + lipHeight).toFixed(6),
    ]);
  });

  it('leaves a high-aspect strip shorter than the length floor alone', () => {
    // 0.177 mm chord: highly needle-thin (about 200:1) with a short edge and
    // altitude under both limits, so the old uncapped R1b collapsed it; only
    // the SLIVER_MIN_LENGTH floor keeps the lip intact.
    const segments = 64;
    const height = 5;
    const lipWidth = 0.2;
    const radius = 2;
    const chord = 2 * (radius - lipWidth) * Math.sin(Math.PI / segments);
    const lipHeight = chord / (SLIVER_ASPECT * 2);
    const longest = Math.hypot(chord, lipHeight);
    const altitude = (chord * lipHeight) / longest;
    const aspect = longest / altitude;
    expect(longest).toBeLessThan(SLIVER_MIN_LENGTH);
    expect(longest).toBeGreaterThan(SLIVER_MIN_LENGTH * 0.2);
    expect(lipHeight).toBeLessThan(SLIVER_EDGE);
    expect(lipHeight).toBeGreaterThan(1e-4); // above the weld tolerance
    expect(altitude).toBeLessThan(SLIVER_ALTITUDE);
    expect(aspect).toBeGreaterThan(SLIVER_ASPECT * 1.5);
    const mesh = steppedLipMesh(segments, radius, height, lipWidth, lipHeight);
    const result = analyzeMesh(mesh, 'short-needle-lip');

    expect(result.meta.watertight).toBe(true);
    expect(result.meta.triangles).toBe(segments * 8);
    expect(result.meta.vertices).toBe(segments * 4 + 2);
    expect(result.repairs).toEqual([]);
    expect(sharpEdgeCount(result.edges)).toBe(segments * 4);
    expect(uniqueZ(result.mesh)).toEqual([
      Math.fround(0).toFixed(6),
      Math.fround(height).toFixed(6),
      Math.fround(height + lipHeight).toFixed(6),
    ]);
  });

  it('collapses a long needle above both thresholds', () => {
    // Chord ~0.569 mm (>= SLIVER_MIN_LENGTH) and height setting aspect ~150:1
    // (>= SLIVER_ASPECT), altitude and short edge under SLIVER_ALTITUDE and
    // SLIVER_EDGE: the lip wall is exactly what R1b is meant to collapse.
    const segments = 64;
    const height = 5;
    const lipWidth = 0.2;
    const radius = 6;
    const chord = 2 * (radius - lipWidth) * Math.sin(Math.PI / segments);
    const lipHeight = chord / (SLIVER_ASPECT * 1.5);
    const longest = Math.hypot(chord, lipHeight);
    const altitude = (chord * lipHeight) / longest;
    const aspect = longest / altitude;
    expect(longest).toBeGreaterThanOrEqual(SLIVER_MIN_LENGTH);
    expect(lipHeight).toBeLessThan(SLIVER_EDGE);
    expect(altitude).toBeLessThan(SLIVER_ALTITUDE);
    expect(aspect).toBeGreaterThan(SLIVER_ASPECT);
    const mesh = steppedLipMesh(segments, radius, height, lipWidth, lipHeight);
    const result = analyzeMesh(mesh, 'needle-lip');

    expect(result.meta.watertight).toBe(true);
    // The 128 lip-wall triangles (2 per segment) collapse when base and top
    // rings merge; the remaining 6 per segment are the bottom, wall, top
    // annulus and cap.
    expect(result.meta.triangles).toBe(segments * 6);
    expect(result.meta.vertices).toBe(segments * 3 + 2);
    const sliver = result.repairs.find((record) => record.code === 'sliver');
    expect(sliver?.detail).toContain(`${segments} vertices merged`);
    expect(sharpEdgeCount(result.edges)).toBeLessThan(segments * 4);
  });
});

const FIXTURE_DIR = fileURLToPath(new URL('../../../public/fixtures/', import.meta.url));

function loadFixture(name: string) {
  const file = readFileSync(join(FIXTURE_DIR, name));
  return parseStl(
    file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer,
  );
}

interface PlugEdge {
  id: number;
  dihedral: number;
  flags: number;
  maxWidth: number;
}

/** Edges by their endpoints' coordinates, so edges can be compared across repairs. */
function plugEdges(
  edges: EdgeTable,
  inRegion: (x: number, y: number, z: number) => boolean,
): Map<string, PlugEdge> {
  const point = (x: number, y: number, z: number) =>
    `${x.toFixed(5)},${y.toFixed(5)},${z.toFixed(5)}`;
  const out = new Map<string, PlugEdge>();
  for (let e = 0; e < edges.count; e++) {
    const o = e * 6;
    const x0 = edges.position[o];
    const y0 = edges.position[o + 1];
    const z0 = edges.position[o + 2];
    const x1 = edges.position[o + 3];
    const y1 = edges.position[o + 4];
    const z1 = edges.position[o + 5];
    if (!inRegion((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2)) continue;
    const a = point(x0, y0, z0);
    const b = point(x1, y1, z1);
    out.set(a < b ? `${a}|${b}` : `${b}|${a}`, {
      id: e,
      dihedral: edges.dihedral[e],
      flags: edges.flags[e],
      maxWidth: edges.maxWidth[e],
    });
  }
  return out;
}

/** Connected components of an edge map keyed by endpoint; every vertex must have degree 2 to be a closed ring. */
function edgeLoops(edges: Map<string, PlugEdge>): { closed: boolean; loops: number } {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    const list = adj.get(a);
    if (list) list.push(b);
    else adj.set(a, [b]);
  };
  for (const key of edges.keys()) {
    const [a, b] = key.split('|');
    add(a, b);
    add(b, a);
  }
  let closed = true;
  for (const list of adj.values()) if (list.length !== 2) closed = false;
  const seen = new Set<string>();
  let loops = 0;
  for (const start of adj.keys()) {
    if (seen.has(start)) continue;
    loops++;
    const stack = [start];
    seen.add(start);
    while (stack.length > 0) {
      const v = stack.pop()!;
      for (const w of adj.get(v) ?? []) {
        if (!seen.has(w)) {
          seen.add(w);
          stack.push(w);
        }
      }
    }
  }
  return { closed, loops };
}

/** Connected components of an edge map by shared endpoints, largest first. */
function edgeComponents(edges: Map<string, PlugEdge>): PlugEdge[][] {
  const incident = new Map<string, string[]>();
  for (const key of edges.keys()) {
    for (const point of key.split('|')) {
      const list = incident.get(point);
      if (list) list.push(key);
      else incident.set(point, [key]);
    }
  }
  const seen = new Set<string>();
  const components: PlugEdge[][] = [];
  for (const start of edges.keys()) {
    if (seen.has(start)) continue;
    const stack = [start];
    seen.add(start);
    const component: PlugEdge[] = [];
    while (stack.length > 0) {
      const key = stack.pop()!;
      component.push(edges.get(key)!);
      for (const point of key.split('|')) {
        for (const next of incident.get(point) ?? []) {
          if (seen.has(next)) continue;
          seen.add(next);
          stack.push(next);
        }
      }
    }
    components.push(component);
  }
  return components.sort((a, b) => b.length - a.length);
}

/** Vertices by exact float32 coordinates. */
function vertexKeys(mesh: MeshData, inRegion: (x: number, y: number, z: number) => boolean): Set<string> {
  const out = new Set<string>();
  for (let v = 0; v < mesh.positions.length / 3; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    if (inRegion(x, y, z)) out.add(`${x},${y},${z}`);
  }
  return out;
}

const LEG_FIXTURE = 'distance_leg_oche improved_v2.stl';
const LEG_FIXTURE_SKIP = `optional 22 MB fixture ${LEG_FIXTURE} is not present in this checkout`;

describe('distance_leg_oche improved_v2.stl', () => {
  const fixtureAvailable = existsSync(join(FIXTURE_DIR, LEG_FIXTURE));
  let parsed!: ReturnType<typeof loadFixture>;
  let analyzed!: ReturnType<typeof analyzeParsedStl>;
  const inPlugLip = (x: number, y: number, z: number) => {
    const r = Math.hypot(x, y - 53.4);
    return r > 5 && r < 10 && z > 5.5 && z < 9.5;
  };
  beforeAll(async () => {
    if (!fixtureAvailable) return;
    parsed = loadFixture(LEG_FIXTURE);
    analyzed = analyzeParsedStl(parsed, LEG_FIXTURE);
    await initKernel();
  });

  it('keeps the plug lip feature-edge rings continuous, planar and free of spikes', (context) => {
    if (!fixtureAvailable) {
      context.skip(LEG_FIXTURE_SKIP);
      return;
    }
    const sourceTopo = buildTopology(parsed.mesh);
    const sourceEdges = buildEdgeTable(parsed.mesh, sourceTopo);
    const sourcePlug = plugEdges(sourceEdges, inPlugLip);
    const afterPlug = plugEdges(analyzed.edges, inPlugLip);
    const before = new Map([...sourcePlug].filter(([, edge]) => edge.dihedral >= 30));
    const after = new Map([...afterPlug].filter(([, edge]) => edge.dihedral >= 30));

    expect(before.size).toBe(2060);
    expect(after.size).toBe(2060);
    // Every sharp rim edge is still there between the same coordinates and just
    // as sharp (a neighbouring cap-sliver flip can turn a face by at most 2.87°
    // in this region), with its convex/concave/candidate flags and a usable
    // maxWidth kept, and no spurious sharp diagonal was added across the lip.
    for (const [key, source] of before) {
      const edge = after.get(key);
      expect(edge, `missing rim edge ${key}`).toBeDefined();
      expect(Math.abs(edge!.dihedral - source.dihedral), `changed dihedral at ${key}`).toBeLessThan(3);
      const flagMask = EDGE_CONVEX | EDGE_CONCAVE | EDGE_CANDIDATE;
      expect(edge!.flags & flagMask, `changed flags at ${key}`).toBe(source.flags & flagMask);
      if (source.flags & EDGE_CONVEX) {
        expect(edge!.flags & (EDGE_CONVEX | EDGE_CANDIDATE), `convex rim edge ${key} kept candidate`).toBe(
          EDGE_CONVEX | EDGE_CANDIDATE,
        );
      }
      expect(edge!.maxWidth, `non-positive maxWidth at ${key}`).toBeGreaterThan(0);
    }
    let convexEdges = 0;
    let concaveEdges = 0;
    let candidateEdges = 0;
    for (const edge of after.values()) {
      if (edge.flags & EDGE_CONVEX) convexEdges++;
      if (edge.flags & EDGE_CONCAVE) concaveEdges++;
      if (edge.flags & EDGE_CANDIDATE) candidateEdges++;
    }
    expect(convexEdges).toBe(1134);
    expect(concaveEdges).toBe(926);
    expect(candidateEdges).toBe(1134);

    // No added or removed plug edge is a feature edge: additions stay well below
    // the 20° candidate threshold (measured max 2.33°) and carry neither the
    // candidate nor crease flag.
    const added = [...afterPlug].filter(([key]) => !sourcePlug.has(key));
    for (const [key, edge] of added) {
      expect(edge.dihedral, `spurious plug edge ${key}`).toBeLessThan(20);
      expect(edge.flags & (EDGE_CANDIDATE | EDGE_CREASE), `spurious flagged plug edge ${key}`).toBe(0);
    }
    const removed = [...sourcePlug].filter(([key]) => !afterPlug.has(key));
    for (const [key, edge] of removed) {
      expect(edge.dihedral, `removed feature edge ${key}`).toBeLessThan(20);
      expect(edge.flags & (EDGE_CANDIDATE | EDGE_CREASE), `removed flagged edge ${key}`).toBe(0);
    }

    // The 60°+ rim rings are closed cycles in both meshes (the ten 30–60°
    // transition edges branch at two points on the lip), and the dense rim's
    // sharpness stayed as it was: the same 2050 edges are still 60° or sharper
    // and the average is ~89°.
    const beforeRings = new Map([...before].filter(([, edge]) => edge.dihedral >= 60));
    const afterRings = new Map([...after].filter(([, edge]) => edge.dihedral >= 60));
    const beforeLoops = edgeLoops(beforeRings);
    const afterLoops = edgeLoops(afterRings);
    expect(beforeLoops.closed).toBe(true);
    expect(afterLoops.closed).toBe(true);
    expect(beforeLoops.loops).toBe(5);
    expect(afterLoops.loops).toBe(beforeLoops.loops);
    expect(afterRings.size).toBe(2050);
    let sum = 0;
    for (const edge of after.values()) sum += edge.dihedral;
    expect(sum / after.size).toBeCloseTo(88.9, 1);

    // Every source vertex inside the plug cylinder survives at identical coordinates.
    const sourceVerts = vertexKeys(parsed.mesh, inPlugLip);
    const afterVerts = vertexKeys(analyzed.mesh, inPlugLip);
    expect(sourceVerts.size).toBeGreaterThan(0);
    for (const key of sourceVerts) {
      expect(afterVerts.has(key), `moved or lost plug vertex ${key}`).toBe(true);
    }
  });

  it('imports the fixture watertight with the sliver collapse limited to long needles', (context) => {
    if (!fixtureAvailable) {
      context.skip(LEG_FIXTURE_SKIP);
      return;
    }
    expect(parsed.format).toBe('ascii');
    expect(parsed.triangles).toBe(86398);
    expect(parsed.mesh.positions.length / 3).toBe(43201);
    expect(parsed.weldedVertices).toBe(215993);

    expect(analyzed.meta.watertight).toBe(true);
    expect(analyzed.meta.boundaryEdges).toBe(0);
    expect(analyzed.meta.nonManifoldEdges).toBe(0);
    expect(analyzed.meta.degenerateTriangles).toBe(0);
    expect(analyzed.meta.flippedTriangles).toBe(0);
    expect(analyzed.meta.shells).toBe(1);
    expect(analyzed.meta.genus).toBe(0);
    expect(analyzed.warnings).toEqual([]);
    // Exact repaired counts: 354 triangles / 177 vertices collapsed by R1b
    // (86,398 -> 86,044), and 942 cap-sliver flips (R8) that lose no triangles;
    // the existing repair record wording counts both in one "collapsed" total
    // of 1,296, so assert the counts instead of freezing that wording.
    expect(analyzed.meta.triangles).toBe(86044);
    expect(parsed.triangles - analyzed.meta.triangles).toBe(354);
    expect(analyzed.meta.vertices).toBe(43024);
    expect(analyzed.meta.edges).toBe(129066);
    expect(analyzed.meta.volume).toBeCloseTo(9766.668, 1);
    const sliver = analyzed.repairs.find((record) => record.code === 'sliver');
    expect(sliver?.count).toBe(1296);
    expect(sliver?.detail).toContain('177 vertices merged');
  });

  it('bevels the preserved 480-edge convex rim loop watertight, leaving crossings deferred', async (context) => {
    if (!fixtureAvailable) {
      context.skip(LEG_FIXTURE_SKIP);
      return;
    }
    const convexCandidates = new Map(
      [...plugEdges(analyzed.edges, inPlugLip)].filter(
        ([, edge]) =>
          edge.dihedral >= 30 &&
          (edge.flags & (EDGE_CONVEX | EDGE_CANDIDATE)) === (EDGE_CONVEX | EDGE_CANDIDATE),
      ),
    );
    const components = edgeComponents(convexCandidates);
    expect(components.map((component) => component.length)).toEqual([480, 456, 198]);
    const ids = Uint32Array.from(components[0].map((edge) => edge.id));
    const params = { ...DEFAULT_BEVEL, width: 0.2, segments: 2, profile: 0.5 };

    // Both results have more than CHECK_MAX_TRIANGLES triangles, so the kernel does
    // not count crossings while editing: crossingsChecked is false, the result carries
    // bevel.crossingsDeferred, and selfIntersections reads 0 by convention. The fixture
    // itself already crosses before the bevel: raw source 383 pairs, repaired source
    // 376, which import does not create. The beveled results have 376 (Auto-limit on)
    // and 378 (off), but classifyCrossings finds all of them in the source's crossing
    // regions and no introduced pairs, so the inherited-crossing warning is shown and
    // the worker may export them (with that warning). The test also proves the bevel is
    // NoError/watertight/manifold/one shell with positive widths and no zero-area
    // triangles, and that the conservative clamp is tighter than the planner's limit.
    expect(countSelfIntersections(parsed.mesh)).toBe(383);
    expect(countSelfIntersections(analyzed.mesh)).toBe(376);

    const limited = bevelMesh(analyzed.mesh, ids, { ...params, clampOverlap: true }, analyzed.edges.maxWidth);
    expect(limited.status).toBe('NoError');
    expect(limited.manifold).toBe(true);
    expect(limited.meta.watertight).toBe(true);
    expect(limited.shells).toBe(1);
    expect(limited.mesh.indices.length / 3).toBe(93034);
    expect(limited.mesh.indices.length / 3).toBeGreaterThan(CHECK_MAX_TRIANGLES);
    expect(limited.crossingsChecked).toBe(false);
    expect(limited.meta.degenerateTriangles).toBe(0);
    expect(limited.warnings.map((warning) => warning.code)).toContain('bevel.crossingsDeferred');
    expect(limited.warnings.map((warning) => warning.code)).toContain('bevel.inheritedCrossings');
    expect(limited.warnings.some((warning) => warning.code === 'bevel.clamped')).toBe(true);
    expect(countSelfIntersections(limited.mesh)).toBe(376);
    expect(classifyCrossings(analyzed.mesh, limited.mesh)).toMatchObject({
      total: 376,
      inherited: 376,
      introduced: 0,
      sourceCount: 376,
    });
    for (const width of limited.appliedWidth) expect(width).toBeGreaterThan(0);

    const unclamped = bevelMesh(analyzed.mesh, ids, { ...params, clampOverlap: false });
    expect(unclamped.status).toBe('NoError');
    expect(unclamped.manifold).toBe(true);
    expect(unclamped.meta.watertight).toBe(true);
    expect(unclamped.meta.degenerateTriangles).toBe(0);
    expect(unclamped.shells).toBe(1);
    expect(unclamped.mesh.indices.length / 3).toBe(91202);
    expect(unclamped.mesh.indices.length / 3).toBeGreaterThan(CHECK_MAX_TRIANGLES);
    expect(unclamped.crossingsChecked).toBe(false);
    expect(unclamped.warnings.map((warning) => warning.code)).toContain('bevel.crossingsDeferred');
    expect(unclamped.warnings.map((warning) => warning.code)).toContain('bevel.inheritedCrossings');
    expect(countSelfIntersections(unclamped.mesh)).toBe(378);
    expect(classifyCrossings(analyzed.mesh, unclamped.mesh)).toMatchObject({
      total: 378,
      inherited: 378,
      introduced: 0,
      sourceCount: 376,
    });
    for (const width of unclamped.appliedWidth) expect(width).toBeGreaterThan(0);

    // The conservative maxWidth clamp is much tighter than the planner's own
    // limit on this dense rim (measured medians 0.0137 vs 0.0791 mm; the
    // limitation is documented in docs/ARCHITECTURE.md).
    const median = (values: Float32Array) => [...values].sort((a, b) => a - b)[values.length >> 1];
    expect(median(limited.appliedWidth)).toBeLessThan(median(unclamped.appliedWidth));
  }, 60_000);
});
