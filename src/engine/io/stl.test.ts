import { describe, expect, it } from 'vitest';
import { parseStl, weld } from './stl';
import type { MeshData } from '../types';

/** The Map-keyed grid weld `weld` replaced, kept as the definition of its output. */
function referenceWeld(positions: Float32Array, indices: Uint32Array, tolerance: number): MeshData {
  const inv = 1 / tolerance;
  const tol2 = tolerance * tolerance;
  const cellHash = (cx: number, cy: number, cz: number): number => {
    let h =
      Math.imul(cx | 0, 0x8da6b343) ^ Math.imul(cy | 0, 0xd8163841) ^ Math.imul(cz | 0, 0xcb1ab31f);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return (h ^ (h >>> 16)) | 0;
  };
  const vertexCount = positions.length / 3;
  const outPos = new Float32Array(positions.length);
  const remap = new Uint32Array(vertexCount);
  const next = new Int32Array(vertexCount).fill(-1);
  const head = new Map<number, number>();
  let outCount = 0;
  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    let id = -1;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      const cx = Math.round(x * inv);
      const cy = Math.round(y * inv);
      const cz = Math.round(z * inv);
      search: for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = head.get(cellHash(cx + dx, cy + dy, cz + dz));
            for (let cand = bucket; cand !== undefined && cand >= 0; cand = next[cand]) {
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
      if (id < 0) {
        id = outCount++;
        outPos[id * 3] = x;
        outPos[id * 3 + 1] = y;
        outPos[id * 3 + 2] = z;
        const h = cellHash(cx, cy, cz);
        next[id] = head.get(h) ?? -1;
        head.set(h, id);
      }
    } else {
      id = outCount++;
      outPos[id * 3] = x;
      outPos[id * 3 + 1] = y;
      outPos[id * 3 + 2] = z;
    }
    remap[i] = id;
  }
  const outIdx = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) outIdx[i] = remap[indices[i]];
  return { positions: outPos.slice(0, outCount * 3), indices: outIdx };
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('weld', () => {
  it.each([1, 2, 3, 4])('gives the same mesh as the hash-map weld it replaced (seed %i)', (seed) => {
    const next = random(seed);
    const tolerance = 1e-4;
    // A triangle soup: lattice points repeated exactly (the shared corners of a
    // surface), others nudged by up to 1.5 tolerances so some merge and some do not,
    // some beside a cell border, and a few that are NaN.
    const count = 4500;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const base = [Math.round(next() * 6), Math.round(next() * 6), Math.round(next() * 6)];
      const nudge = next() < 0.5 ? 0 : (next() - 0.5) * 3e-4;
      positions[i * 3] = base[0] * 0.00031 + nudge;
      positions[i * 3 + 1] = base[1] * 0.00031 + (next() < 0.7 ? 0 : (next() - 0.5) * 2e-4);
      positions[i * 3 + 2] = base[2] * 0.00031 + 12;
      if (next() < 0.004) positions[i * 3 + 1] = NaN;
    }
    const indices = new Uint32Array(count);
    for (let i = 0; i < count; i++) indices[i] = Math.floor(next() * count);

    const actual = weld(positions, indices, tolerance);
    const expected = referenceWeld(positions, indices, tolerance);
    expect(actual.positions.length).toBe(expected.positions.length);
    expect(Array.from(actual.positions, (v) => (Number.isNaN(v) ? 'NaN' : v))).toEqual(
      Array.from(expected.positions, (v) => (Number.isNaN(v) ? 'NaN' : v)),
    );
    expect(Array.from(actual.indices)).toEqual(Array.from(expected.indices));
    expect(actual.positions.length).toBeLessThan(positions.length);
  });

  it('merges coincident corners and leaves points a tolerance apart alone', () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 5e-5, 0, 0, 3e-4]);
    const welded = weld(positions, Uint32Array.from([0, 1, 2, 3, 4, 5]), 1e-4);
    expect(welded.positions.length / 3).toBe(4); // (0,0,0) three times over, and the 3e-4 one apart
    expect(Array.from(welded.indices.slice(0, 3))).toEqual([0, 1, 2]);
    expect(welded.indices[3]).toBe(0);
    expect(welded.indices[4]).toBe(0);
    expect(welded.indices[5]).toBe(3);
  });
});

/** A binary STL of `triangles` copies of one facet, with room for a header of your choosing. */
function binaryStl(header: string, triangles: number, extraBytes = 0, claimed = triangles): ArrayBuffer {
  const buffer = new ArrayBuffer(84 + triangles * 50 + extraBytes);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  for (let i = 0; i < Math.min(80, header.length); i++) bytes[i] = header.charCodeAt(i);
  view.setUint32(80, claimed, true);
  for (let t = 0; t < triangles; t++) {
    const o = 84 + t * 50 + 12;
    const corners = [0, 0, 0, 10 + t, 0, 0, 0, 10, 0];
    for (let k = 0; k < 9; k++) view.setFloat32(o + k * 4, corners[k], true);
  }
  return buffer;
}

describe('STL parser', () => {
  it('reads an ordinary binary file', () => {
    const parsed = parseStl(binaryStl('exported by a CAD tool', 2));
    expect(parsed.format).toBe('binary');
    expect(parsed.triangles).toBe(2);
  });

  it('reads a binary file whose header starts with "solid", with trailing bytes', () => {
    // SolidWorks and others write "solid <name>" into the binary header; padding after
    // the facets used to send such a file down the ASCII path ("contains no triangles").
    const parsed = parseStl(binaryStl('solid part-1', 3, 24));
    expect(parsed.format).toBe('binary');
    expect(parsed.triangles).toBe(3);
  });

  it('reads a binary file whose header mentions a vertex, with trailing bytes', () => {
    // The header is free text and may contain an ASCII keyword. The declared facet
    // count still fits, so the size decides before anything is sniffed as text.
    const parsed = parseStl(binaryStl('solid Vertex exported by CAD', 3, 24));
    expect(parsed.format).toBe('binary');
    expect(parsed.triangles).toBe(3);
  });

  it('finds the first facet behind a preamble longer than 2 KB', () => {
    const facet =
      ' facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n   vertex 0 1 0\n  endloop\n endfacet\n';
    const text =
      'solid long-preamble\n' +
      '# a comment line that carries no geometry\n'.repeat(80) +
      facet +
      'endsolid long-preamble\n';
    expect(text.indexOf('facet')).toBeGreaterThan(2048);
    const bytes = new TextEncoder().encode(text);
    const parsed = parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(parsed.format).toBe('ascii');
    expect(parsed.triangles).toBe(1);
  });

  it('says a binary file with a "solid" header is truncated rather than empty', () => {
    expect(() => parseStl(binaryStl('solid part-1', 3, 0, 9))).toThrow(/truncated/);
  });

  it('reports truncation, not an empty text file, when the header also mentions a vertex', () => {
    expect(() => parseStl(binaryStl('solid Vertex exported by CAD', 3, 0, 9))).toThrow(/truncated/);
  });

  it('still reads ASCII, including behind a byte-order mark and blank lines', () => {
    const text =
      '﻿\n\nsolid cube\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n' +
      '   vertex 0 1 0\n  endloop\n endfacet\nendsolid cube\n';
    const bytes = new TextEncoder().encode(text);
    const parsed = parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(parsed.format).toBe('ascii');
    expect(parsed.triangles).toBe(1);
  });

  it('keeps the rest of an ASCII file whose facet has nan or inf in it, as one dropped triangle', () => {
    // The vertex line did not match the number pattern, so every vertex after it moved up
    // by one and the whole file was refused as "not a multiple of 3 triangles".
    const facet = (a: string, b: string, c: string) =>
      ` facet normal 0 0 1\n  outer loop\n   vertex ${a}\n   vertex ${b}\n   vertex ${c}\n  endloop\n endfacet\n`;
    const text =
      'solid x\n' +
      facet('0 0 0', '1 0 0', '0 1 0') +
      facet('0 0 0', 'nan 0 0', '0 1 1') +
      facet('2 0 0', '3 0 0', '-nan(ind) 1 0') +
      facet('4 0 0', '5 0 0', 'inf 1 0') +
      facet('6 0 0', '7 0 0', '6 1 0') +
      'endsolid x\n';
    const bytes = new TextEncoder().encode(text);
    const parsed = parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(parsed.format).toBe('ascii');
    expect(parsed.triangles).toBe(5);
    // the two good triangles keep their corners where they were
    const p = parsed.mesh.positions;
    expect(Array.from(p.slice(0, 3))).toEqual([0, 0, 0]);
    expect(p[parsed.mesh.indices[12] * 3]).toBe(6);
  });

  it('does not read a solid whose name has the word vertex in it as a vertex', () => {
    const text =
      'solid Vertex Colored Model\r\n facet normal 0 0 1\r\n  outer loop\r\n\tvertex\t0 0 0\r\n   vertex 1 0 0\r\n' +
      '   VERTEX 0 1 0\r\n  endloop\r\n endfacet\r\nendsolid Vertex Colored Model\r\n';
    const bytes = new TextEncoder().encode(text);
    const parsed = parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(parsed.format).toBe('ascii');
    expect(parsed.triangles).toBe(1);
    expect(Array.from(parsed.mesh.positions)).toEqual([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  });

  it('reads an ASCII file that has a whole facet on one line', () => {
    const text =
      'solid compact\nfacet normal 0 0 1 outer loop vertex 0 0 0 vertex 1 0 0 vertex 0 1 0 endloop endfacet\n' +
      'facet normal 0 0 1 outer loop vertex 1 0 0 vertex 1 1 0 vertex 0 1 0 endloop endfacet\nendsolid compact\n';
    const bytes = new TextEncoder().encode(text);
    const parsed = parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    expect(parsed.triangles).toBe(2);
  });

  it('reports a file with neither facets nor a binary body', () => {
    const bytes = new TextEncoder().encode('solid empty\nendsolid empty\n');
    expect(() =>
      parseStl(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer),
    ).toThrow(/no triangles/);
  });
});
