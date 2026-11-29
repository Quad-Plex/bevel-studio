import type { MeshData } from '../types';
import type { MeshTopology } from '../topo/topology';
import { UnionFind } from '../topo/unionFind';

/**
 * Bodies that share an edge. Two solids that touch along an edge (a box set on another's
 * corner, a fin on a closed part) put four triangles, or three, on that one edge, which no
 * solid has, and the mesh was refused as "not watertight" whatever else was right with it.
 * Each of the bodies is a surface of its own: the triangles joined to each other by edges
 * that two triangles share. Where the triangles on a non-manifold edge belong to more than
 * one of those, every one of them but the largest gets vertices of its own at the ends of
 * the edge, and the edge becomes one edge per body.
 */
export function separateSheets(mesh: MeshData, topology: MeshTopology): { mesh: MeshData; separated: number } {
  const triangles = topology.triCount;
  const sheets = new UnionFind(triangles);
  const crowded: number[] = [];
  for (let e = 0; e < topology.edgeCount; e++) {
    const from = topology.edgeOffset[e];
    const count = topology.edgeOffset[e + 1] - from;
    if (count === 2) sheets.union(topology.edgeTris[from], topology.edgeTris[from + 1]);
    else if (count > 2) crowded.push(e);
  }
  if (crowded.length === 0) return { mesh, separated: 0 };

  const size = new Map<number, number>();
  for (let t = 0; t < triangles; t++) {
    const root = sheets.find(t);
    size.set(root, (size.get(root) ?? 0) + 1);
  }

  const copy = new Map<string, number>(); // `${vertex}:${sheet}` -> the vertex that sheet uses there
  const extra: number[] = [];
  let next = topology.vertexCount;
  let separated = 0;
  for (const e of crowded) {
    const from = topology.edgeOffset[e];
    const roots = new Set<number>();
    for (let i = from; i < topology.edgeOffset[e + 1]; i++) roots.add(sheets.find(topology.edgeTris[i]));
    if (roots.size < 2) continue; // one surface that touches itself: nothing to pull apart
    let keep = -1;
    for (const root of roots) if (keep < 0 || (size.get(root) ?? 0) > (size.get(keep) ?? 0)) keep = root;
    for (const root of roots) {
      if (root === keep) continue;
      for (const v of [topology.edgeV[e * 2], topology.edgeV[e * 2 + 1]]) {
        const key = `${v}:${root}`;
        if (copy.has(key)) continue;
        copy.set(key, next++);
        extra.push(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
      }
    }
    separated++;
  }
  if (copy.size === 0) return { mesh, separated: 0 };

  const indices = Uint32Array.from(mesh.indices);
  for (let t = 0; t < triangles; t++) {
    const root = sheets.find(t);
    for (let k = 0; k < 3; k++) {
      const moved = copy.get(`${indices[t * 3 + k]}:${root}`);
      if (moved !== undefined) indices[t * 3 + k] = moved;
    }
  }
  const positions = new Float32Array(mesh.positions.length + extra.length);
  positions.set(mesh.positions);
  positions.set(extra, mesh.positions.length);
  return { mesh: { positions, indices }, separated };
}

/**
 * One solid that touches itself along an edge. Two blocks of a checkerboard of heights, or of
 * a voxel sculpture, meet along the one vertical line they share: four triangles on that
 * edge, in a surface that is a single piece because the lower blocks join the two. No solid
 * has such an edge, and the file was refused as "not watertight".
 *
 * The edge is two edges on top of each other: each of the two blocks has a wedge of its own,
 * a pair of the four triangles that are neighbours round the edge. Wherever the fan of
 * triangles round one end of the edge falls into two (the cap of each block), that end is
 * given a second vertex at the same place for the fan of the second wedge. The other end may
 * stay one vertex (the lower blocks' faces join the two fans there), so the two edges share it
 * and differ at the first end: nothing moves, nothing is added, and the mesh is a closed
 * surface again. An end whose fan is one piece with both wedges in it is left alone; an edge
 * whose wedges are not told apart at either end stays as it is.
 *
 * A pass handles edges that do not share a vertex, and the caller repeats it on the new
 * topology until nothing is left to separate.
 */
export function separatePinches(mesh: MeshData, topology: MeshTopology): { mesh: MeshData; separated: number } {
  const crowded: number[] = [];
  for (let e = 0; e < topology.edgeCount; e++) if (topology.edgeOffset[e + 1] - topology.edgeOffset[e] === 4) crowded.push(e);
  if (crowded.length === 0) return { mesh, separated: 0 };

  const p = mesh.positions;
  const indices = Uint32Array.from(mesh.indices);
  const extra: number[] = [];
  const used = new Set<number>();
  let next = topology.vertexCount;
  let separated = 0;

  // The triangles at `v` joined to each other through edges that two triangles share.
  const fans = (v: number): Map<number, number> => {
    const tris: number[] = [];
    for (let i = topology.vertexOffset[v]; i < topology.vertexOffset[v + 1]; i++) tris.push(Math.floor(topology.vertexCorners[i] / 3));
    const local = new Map<number, number>();
    tris.forEach((t, i) => local.set(t, i));
    const parent = tris.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]];
      return i;
    };
    for (let i = topology.vertexOffset[v]; i < topology.vertexOffset[v + 1]; i++) {
      const corner = topology.vertexCorners[i];
      const t = Math.floor(corner / 3);
      const k = corner % 3;
      for (const he of [t * 3 + k, t * 3 + ((k + 2) % 3)]) {
        const edge = topology.halfEdgeEdge[he];
        if (edge === 0xffffffff || topology.edgeOffset[edge + 1] - topology.edgeOffset[edge] !== 2) continue;
        const a = local.get(topology.edgeTris[topology.edgeOffset[edge]]);
        const b = local.get(topology.edgeTris[topology.edgeOffset[edge] + 1]);
        if (a !== undefined && b !== undefined) parent[find(a)] = find(b);
      }
    }
    const root = new Map<number, number>();
    for (const t of tris) root.set(t, find(local.get(t)!));
    return root;
  };

  for (const e of crowded) {
    const a = topology.edgeV[e * 2];
    const b = topology.edgeV[e * 2 + 1];
    if (used.has(a) || used.has(b)) continue;
    const tris = Array.from(topology.edgeTris.subarray(topology.edgeOffset[e], topology.edgeOffset[e + 1]));
    // the four triangles in the order they stand round the edge
    const axis = [p[b * 3] - p[a * 3], p[b * 3 + 1] - p[a * 3 + 1], p[b * 3 + 2] - p[a * 3 + 2]];
    const l = Math.hypot(axis[0], axis[1], axis[2]);
    if (!(l > 0)) continue;
    for (let i = 0; i < 3; i++) axis[i] /= l;
    const probe = Math.abs(axis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const dotAxis = probe[0] * axis[0] + probe[1] * axis[1] + probe[2] * axis[2];
    const e1 = [probe[0] - dotAxis * axis[0], probe[1] - dotAxis * axis[1], probe[2] - dotAxis * axis[2]];
    const l1 = Math.hypot(e1[0], e1[1], e1[2]);
    for (let i = 0; i < 3; i++) e1[i] /= l1;
    const e2 = [axis[1] * e1[2] - axis[2] * e1[1], axis[2] * e1[0] - axis[0] * e1[2], axis[0] * e1[1] - axis[1] * e1[0]];
    const angle = tris.map((t) => {
      let c = indices[t * 3];
      for (let k = 0; k < 3 && (c === a || c === b); k++) c = indices[t * 3 + k];
      const d = [p[c * 3] - p[a * 3], p[c * 3 + 1] - p[a * 3 + 1], p[c * 3 + 2] - p[a * 3 + 2]];
      return Math.atan2(d[0] * e2[0] + d[1] * e2[1] + d[2] * e2[2], d[0] * e1[0] + d[1] * e1[1] + d[2] * e1[2]);
    });
    const order = [0, 1, 2, 3].sort((x, y) => angle[x] - angle[y]);
    const ends = [a, b].map((v) => ({ v, root: fans(v) }));
    // the pairing whose two wedges fall into two fans at an end, each wedge in one of them
    const pairings = [
      [[order[0], order[1]], [order[2], order[3]]],
      [[order[1], order[2]], [order[3], order[0]]],
    ];
    let done = false;
    for (const [first, second] of pairings) {
      const apart = ends.filter(({ root }) => {
        const r = (i: number) => root.get(tris[i])!;
        return r(first[0]) === r(first[1]) && r(second[0]) === r(second[1]) && r(first[0]) !== r(second[0]);
      });
      if (apart.length === 0) continue;
      for (const { v, root } of apart) {
        const wedge = root.get(tris[second[0]])!;
        const copy = next++;
        extra.push(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
        for (const [t, r] of root) {
          if (r !== wedge) continue;
          for (let k = 0; k < 3; k++) if (indices[t * 3 + k] === v) indices[t * 3 + k] = copy;
        }
        used.add(v);
      }
      done = true;
      break;
    }
    if (done) separated++;
  }
  if (separated === 0) return { mesh, separated: 0 };
  const positions = new Float32Array(p.length + extra.length);
  positions.set(p);
  positions.set(extra, p.length);
  return { mesh: { positions, indices }, separated };
}
