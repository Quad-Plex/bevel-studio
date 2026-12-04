import type { MeshData } from '../types';

export interface ParsedStl {
  mesh: MeshData;
  format: 'binary' | 'ascii';
  triangles: number;
  /** Raw STL vertices merged away by the weld (3 per triangle before welding). */
  weldedVertices: number;
}

const DEFAULT_TOLERANCE = 1e-4;
/** Refuse absurd inputs before allocating: 2 GB / 50 M triangles / ±1e9 mm. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TRIANGLES = 50_000_000;
const MAX_COORDINATE = 1e9;

/**
 * STL reader. Binary and ASCII. Produces a welded, indexed mesh: identical
 * corner positions are merged within `tolerance` mm so that a triangle-soup STL
 * becomes a connected surface the topology pass can walk.
 *
 * The API is frozen (`mesh`, `format`, `triangles`); `weldedVertices` is
 * additive so the worker can report the weld in the repair summary.
 *
 * Units are millimetres throughout. Nothing is rescaled or recentred.
 */
export function parseStl(buffer: ArrayBuffer, tolerance = DEFAULT_TOLERANCE): ParsedStl {
  const bytes = new Uint8Array(buffer);

  if (bytes.length > MAX_FILE_BYTES) {
    throw new Error(`STL is ${(bytes.length / 1e6).toFixed(0)} MB; the limit is 2 GB.`);
  }

  if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    throw new Error(
      'This file is a ZIP archive (3MF or similar), not an STL. Open it in a 3MF viewer or export it as STL.',
    );
  }

  const isBinary = looksBinary(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let raw;
  if (isBinary) {
    raw = readBinary(view);
  } else {
    try {
      raw = readAscii(new TextDecoder().decode(bytes));
    } catch (reason) {
      // A truncated binary whose header happens to contain an ASCII keyword takes
      // the text path; report what actually went wrong instead of "no triangles".
      const count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
      if (count > 0 && count <= MAX_TRIANGLES && 84 + count * 50 > bytes.length) {
        throw new Error(
          `Binary STL is truncated: ${count} triangles need ${84 + count * 50} bytes but the file has ${bytes.length}`,
        );
      }
      throw reason;
    }
  }

  if (raw.positions.length === 0) throw new Error('STL contains no triangles');
  if (raw.indices.length % 3 !== 0) {
    throw new Error(`STL contains ${raw.indices.length / 3} vertices, not a multiple of 3 triangles`);
  }

  const mesh = weld(raw.positions, raw.indices, tolerance);
  const rawVertices = raw.positions.length / 3;
  return {
    mesh,
    format: isBinary ? 'binary' : 'ascii',
    triangles: raw.indices.length / 3,
    weldedVertices: rawVertices - mesh.positions.length / 3,
  };
}

/**
 * Binary or ASCII. The size a binary header promises is authoritative when it
 * fits: a header that claims `n` facets and has the bytes for them (trailing bytes
 * and all) is binary, whatever its description says. Text bytes at offset 80 are
 * at least 0x09 each, so a text file cannot form a count that fits inside the
 * 2 GB limit; there is no ambiguity to resolve. Only when the declared size does
 * not fit (an ASCII file, or a truncated binary one) are the text's keywords
 * searched for. That search covers the whole file, so a long comment or blank
 * preamble cannot hide the first facet behind the old 2 KB window. A binary header
 * that starts with "solid" (several exporters write one) used to send a file with
 * a few bytes too many or too few down the ASCII path, which then reported that it
 * contained no triangles.
 */
function looksBinary(bytes: Uint8Array): boolean {
  if (bytes.length < 84) return false;
  const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
  // A fitting count decides binary, whatever the header text says. Text bytes at
  // offset 80 are at least 0x09 each, so a text file cannot form a count that
  // fits inside the 2 GB limit; there is no ambiguity left to guard against.
  if (count > 0 && 84 + count * 50 <= bytes.length) return true;
  return !hasAsciiKeyword(bytes);
}

/** Whether the bytes contain `facet`, `vertex` or `endsolid` as a word, in any case. */
function hasAsciiKeyword(bytes: Uint8Array): boolean {
  const words = ['facet', 'vertex', 'endsolid'];
  const first = words.map((word) => word.charCodeAt(0));
  const isWord = (byte: number): boolean =>
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    byte === 0x5f; // _
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i] | 0x20;
    for (let w = 0; w < words.length; w++) {
      if (c !== first[w]) continue;
      const word = words[w];
      const end = i + word.length;
      if (end > bytes.length) continue;
      if (i > 0 && isWord(bytes[i - 1])) continue;
      if (end < bytes.length && isWord(bytes[end])) continue;
      let k = 1;
      while (k < word.length && (bytes[i + k] | 0x20) === word.charCodeAt(k)) k++;
      if (k === word.length) return true;
    }
  }
  return false;
}

function readBinary(view: DataView): { positions: Float32Array; indices: Uint32Array } {
  if (view.byteLength < 84) throw new Error('Binary STL is truncated: header is shorter than 84 bytes');
  const count = view.getUint32(80, true);
  if (count > MAX_TRIANGLES) {
    throw new Error(`STL claims ${count} triangles; the limit is 50 million.`);
  }
  const needed = 84 + count * 50;
  if (needed > view.byteLength) {
    throw new Error(
      `Binary STL is truncated: ${count} triangles need ${needed} bytes but the file has ${view.byteLength}`,
    );
  }
  const positions = new Float32Array(count * 9);
  const indices = new Uint32Array(count * 3);
  let o = 84;
  for (let t = 0; t < count; t++) {
    o += 12; // facet normal — recomputed from winding later
    for (let k = 0; k < 3; k++) {
      positions[t * 9 + k * 3] = view.getFloat32(o, true);
      positions[t * 9 + k * 3 + 1] = view.getFloat32(o + 4, true);
      positions[t * 9 + k * 3 + 2] = view.getFloat32(o + 8, true);
      indices[t * 3 + k] = t * 3 + k;
      o += 12;
    }
    o += 2;
  }
  return { positions, indices };
}

function readAscii(text: string): { positions: Float32Array; indices: Uint32Array } {
  const out: number[] = [];
  // A coordinate is a number or "nan" / "inf" (in any spelling an exporter has, "-nan(ind)"
  // too), so a facet written with one of those keeps its place (as NaN) and costs one triangle,
  // which the repair drops, not the whole file: the pattern used to skip such a line, shift
  // every vertex after it by one and refuse the file with "not a multiple of 3 triangles".
  // Anything else after the word is not a vertex: a solid called "Vertex Colored Model" is not one.
  const coordinate = String.raw`([+-]?(?:[\d.]|nan|inf)\S*)`;
  const re = new RegExp(String.raw`\bvertex\s+${coordinate}\s+${coordinate}\s+${coordinate}`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    for (let k = 1; k <= 3; k++) {
      const x = Number(m[k]);
      out.push(Number.isFinite(x) ? x : Number.NaN);
    }
  }
  if (out.length === 0) throw new Error('STL contains no triangles');
  if (out.length % 9 !== 0) {
    throw new Error(`ASCII STL has ${out.length / 3} vertices, not a multiple of 3 triangles`);
  }
  const positions = new Float32Array(out);
  const indices = new Uint32Array(positions.length / 3);
  for (let i = 0; i < indices.length; i++) indices[i] = i;
  return { positions, indices };
}

/**
 * Merge coincident vertices within `tolerance` mm.
 *
 * Uses a spatial hash on a grid of `tolerance` cells and checks all 27
 * neighbouring cells, so two points a hair apart that straddle a cell boundary
 * still merge. The table is an open-addressing array of typed values and a vertex
 * chain per cell (newest first), so 3 M raw STL vertices allocate neither 3 M small
 * arrays nor a hash map entry per cell.
 *
 * Output vertices are always more than `tolerance` apart. A vertex that is
 * *exactly* an earlier one therefore has no other candidate to be preferred over it,
 * and is found in its own cell without scanning the other 26: that is five of every
 * six vertices of a triangle soup.
 */
export function weld(
  positions: Float32Array,
  indices: Uint32Array,
  tolerance = DEFAULT_TOLERANCE,
): MeshData {
  const vertexCount = positions.length / 3;
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : DEFAULT_TOLERANCE;
  const inv = 1 / tol;
  const tol2 = tol * tol;

  const outPos = new Float32Array(positions.length);
  const outIdx = new Uint32Array(indices.length);
  const remap = new Uint32Array(vertexCount);
  const next = new Int32Array(vertexCount);
  next.fill(-1);
  let tableSize = 16;
  while (tableSize < vertexCount * 2) tableSize <<= 1;
  const mask = tableSize - 1;
  /** newest output vertex of each occupied cell, + 1; the cell is that vertex's own */
  const slots = new Int32Array(tableSize);
  let outCount = 0;

  /** The slot of the cell (cx, cy, cz), or the empty slot where it would go. */
  const slotOf = (cx: number, cy: number, cz: number): number => {
    let slot = cellHash(cx, cy, cz) & mask;
    for (;;) {
      const entry = slots[slot];
      if (entry === 0) return slot;
      const v = (entry - 1) * 3;
      if (
        Math.round(outPos[v] * inv) === cx &&
        Math.round(outPos[v + 1] * inv) === cy &&
        Math.round(outPos[v + 2] * inv) === cz
      ) {
        return slot;
      }
      slot = (slot + 1) & mask;
    }
  };

  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];

    if (
      Math.abs(x) > MAX_COORDINATE ||
      Math.abs(y) > MAX_COORDINATE ||
      Math.abs(z) > MAX_COORDINATE
    ) {
      throw new Error(
        'STL contains coordinates beyond ±1e9; it is probably not in millimetres.',
      );
    }

    let id = -1;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      const cx = Math.round(x * inv);
      const cy = Math.round(y * inv);
      const cz = Math.round(z * inv);

      const own = slotOf(cx, cy, cz);
      for (let cand = slots[own] - 1; cand >= 0; cand = next[cand]) {
        if (outPos[cand * 3] === x && outPos[cand * 3 + 1] === y && outPos[cand * 3 + 2] === z) {
          id = cand;
          break;
        }
      }

      if (id < 0) {
        search: for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              const at = slotOf(cx + dx, cy + dy, cz + dz);
              for (let cand = slots[at] - 1; cand >= 0; cand = next[cand]) {
                const ex = outPos[cand * 3] - x;
                const ey = outPos[cand * 3 + 1] - y;
                const ez = outPos[cand * 3 + 2] - z;
                if (ex * ex + ey * ey + ez * ez <= tol2) {
                  id = cand;
                  break search;
                }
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
        // its cell's chain, newest first (the slot is still the cell's: nothing moved)
        next[id] = slots[own] - 1;
        slots[own] = id + 1;
      }
    } else {
      // Non-finite vertices cannot be hashed. Keep them unique; the repair
      // pass drops every triangle that references them.
      id = outCount++;
      outPos[id * 3] = x;
      outPos[id * 3 + 1] = y;
      outPos[id * 3 + 2] = z;
    }

    remap[i] = id;
  }

  for (let i = 0; i < indices.length; i++) outIdx[i] = remap[indices[i]];
  return { positions: outPos.slice(0, outCount * 3), indices: outIdx };
}

function cellHash(cx: number, cy: number, cz: number): number {
  let h =
    Math.imul(cx | 0, 0x8da6b343) ^
    Math.imul(cy | 0, 0xd8163841) ^
    Math.imul(cz | 0, 0xcb1ab31f);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 16)) | 0;
}

/**
 * Drop triangles that collapse after welding, contain a non-finite coordinate,
 * or have an area below `tolerance²`. Triangle order is preserved.
 */
export function dropDegenerate(mesh: MeshData, tolerance = DEFAULT_TOLERANCE): MeshData {
  const { positions, indices } = mesh;
  const tol = Number.isFinite(tolerance) && tolerance > 0 ? tolerance : DEFAULT_TOLERANCE;
  const areaEps = tol * tol;
  const keep: number[] = [];

  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    if (a === b || b === c || a === c) continue;

    const ax = positions[a * 3];
    const ay = positions[a * 3 + 1];
    const az = positions[a * 3 + 2];
    const bx = positions[b * 3];
    const by = positions[b * 3 + 1];
    const bz = positions[b * 3 + 2];
    const cx = positions[c * 3];
    const cy = positions[c * 3 + 1];
    const cz = positions[c * 3 + 2];
    if (
      !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az) ||
      !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz) ||
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)
    ) {
      continue;
    }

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
    if (!(area2 * 0.5 >= areaEps)) continue;

    keep.push(a, b, c);
  }

  if (keep.length === indices.length) return mesh;
  return { positions, indices: new Uint32Array(keep) };
}
