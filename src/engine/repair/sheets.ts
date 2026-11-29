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
