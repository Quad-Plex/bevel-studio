import type { MeshData } from '../engine/types';

/**
 * Triangles with a shorter altitude than this (mm) can be the wall of a step
 * between two surfaces that nearly meet (see `toCreasedNormals`).
 */
export const STEP_WALL_HEIGHT = 0.1;
/** A thin triangle this far (degrees) from the surfaces around a corner is such a wall. */
const STEP_WALL_ANGLE = 60;

/**
 * Smooth-by-angle normals: three's `toCreasedNormals`, plus one rule for the
 * hairline steps the boolean leaves where two cutters meet at a joint.
 *
 * Where two surfaces of one bevel almost meet (a corner's sphere and the sweep
 * beside it, off by a few hundredths of a millimetre because the wall they are
 * cut from is a curve cut into facets) the cut leaves a wall of that height,
 * perpendicular to both. It is far too small to see as geometry, but it is
 * shaded with its own flat normal and shows as a dark line the length of the
 * joint. A thin triangle whose normal is far from the surface around its corner
 * therefore takes that surface's normal, and is shaded as part of it. The
 * surface is the area-weighted normal of the triangles at the corner that are not
 * thin; where there are none (the boolean cuts slivers beside a long wall, so
 * every triangle at its corners is thin, and the wall's own area is the larger)
 * it is that of the thin ones that face another way than the wall does.
 *
 * The arithmetic is here on plain arrays, so the worker that does it off the main
 * thread (`meshWorker.ts`) does not pull three.js in; `toCreasedNormals` in
 * `creasedNormals.ts` is the three.js face of it.
 *
 * `triangleSoup` holds three vertices per triangle (triangle `t` is vertices
 * `3t…3t+2`, nine numbers), as three's non-indexed geometry does; the result holds
 * one normal per vertex of it.
 */
export function creasedNormalArray(triangleSoup: ArrayLike<number>, creaseAngle: number): Float32Array {
  const vertexCount = triangleSoup.length / 3;
  const positions = new Float64Array(vertexCount * 3);
  for (let i = 0; i < positions.length; i++) positions[i] = triangleSoup[i];

  const creaseDot = Math.cos(creaseAngle);
  const wallDot = Math.cos((STEP_WALL_ANGLE * Math.PI) / 180);
  const hashMultiplier = (1 + 1e-10) * 1e2;
  const faceCount = vertexCount / 3;

  // face normals (unit) and which faces are thin
  const faceNormals = new Float64Array(faceCount * 3);
  const faceArea = new Float64Array(faceCount);
  const thin = new Uint8Array(faceCount);
  for (let f = 0; f < faceCount; f++) {
    const o = 9 * f;
    const ax = positions[o], ay = positions[o + 1], az = positions[o + 2];
    const bx = positions[o + 3], by = positions[o + 4], bz = positions[o + 5];
    const cx = positions[o + 6], cy = positions[o + 7], cz = positions[o + 8];
    const v1x = cx - bx, v1y = cy - by, v1z = cz - bz;
    const v2x = ax - bx, v2y = ay - by, v2z = az - bz;
    const nx = v1y * v2z - v1z * v2y;
    const ny = v1z * v2x - v1x * v2z;
    const nz = v1x * v2y - v1y * v2x;
    const twiceArea = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const inv = 1 / (twiceArea || 1);
    faceArea[f] = twiceArea;
    faceNormals[3 * f] = nx * inv;
    faceNormals[3 * f + 1] = ny * inv;
    faceNormals[3 * f + 2] = nz * inv;
    const longest = Math.sqrt(
      Math.max(
        v1x * v1x + v1y * v1y + v1z * v1z,
        v2x * v2x + v2y * v2y + v2z * v2z,
        (cx - ax) ** 2 + (cy - ay) ** 2 + (cz - az) ** 2,
      ),
    );
    // twice the area over the longest side is the triangle's smallest altitude
    thin[f] = twiceArea / (longest || 1) < STEP_WALL_HEIGHT ? 1 : 0;
  }

  // one id per distinct position
  const vertexIds = new Int32Array(vertexCount);
  const quantized = new Float64Array(vertexCount * 3);
  let tableSize = 1;
  while (tableSize < vertexCount * 2) tableSize <<= 1;
  const tableMask = tableSize - 1;
  const table = new Int32Array(tableSize);
  let uniqueCount = 0;
  for (let i = 0; i < vertexCount; i++) {
    const qx = Math.trunc(positions[3 * i] * hashMultiplier);
    const qy = Math.trunc(positions[3 * i + 1] * hashMultiplier);
    const qz = Math.trunc(positions[3 * i + 2] * hashMultiplier);
    let slot = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663) ^ Math.imul(qz, 83492791)) & tableMask;
    for (;;) {
      const id = table[slot];
      if (id === 0) {
        quantized[3 * uniqueCount] = qx;
        quantized[3 * uniqueCount + 1] = qy;
        quantized[3 * uniqueCount + 2] = qz;
        table[slot] = uniqueCount + 1;
        vertexIds[i] = uniqueCount++;
        break;
      }
      const q = 3 * (id - 1);
      if (quantized[q] === qx && quantized[q + 1] === qy && quantized[q + 2] === qz) {
        vertexIds[i] = id - 1;
        break;
      }
      slot = (slot + 1) & tableMask;
    }
  }

  // the faces around each position
  const offsets = new Int32Array(uniqueCount + 1);
  for (let i = 0; i < vertexCount; i++) offsets[vertexIds[i] + 1]++;
  for (let i = 0; i < uniqueCount; i++) offsets[i + 1] += offsets[i];
  const bucket = new Int32Array(vertexCount);
  const cursors = offsets.slice(0, uniqueCount);
  for (let f = 0; f < faceCount; f++) {
    for (let k = 0; k < 3; k++) bucket[cursors[vertexIds[3 * f + k]]++] = f;
  }

  const normals = new Float32Array(vertexCount * 3);
  for (let f = 0; f < faceCount; f++) {
    const nx = faceNormals[3 * f];
    const ny = faceNormals[3 * f + 1];
    const nz = faceNormals[3 * f + 2];
    for (let k = 0; k < 3; k++) {
      const i = 3 * f + k;
      const id = vertexIds[i];
      let sx = 0, sy = 0, sz = 0;
      // The surface around the corner, for a thin triangle to be measured against
      // (area-weighted): the faces that are not thin themselves, and failing those
      // (a wall between two strips of slivers) the thin ones that face another way.
      let rx = 0, ry = 0, rz = 0;
      let wx = 0, wy = 0, wz = 0;
      for (let b = offsets[id], end = offsets[id + 1]; b < end; b++) {
        const g = bucket[b];
        const gx = faceNormals[3 * g], gy = faceNormals[3 * g + 1], gz = faceNormals[3 * g + 2];
        const along = nx * gx + ny * gy + nz * gz;
        if (along > creaseDot) {
          sx += gx;
          sy += gy;
          sz += gz;
        }
        if (thin[f]) {
          if (!thin[g]) {
            rx += gx * faceArea[g];
            ry += gy * faceArea[g];
            rz += gz * faceArea[g];
          } else if (along < wallDot) {
            wx += gx * faceArea[g];
            wy += gy * faceArea[g];
            wz += gz * faceArea[g];
          }
        }
      }
      if (thin[f]) {
        let reference = Math.sqrt(rx * rx + ry * ry + rz * rz);
        if (!(reference > 1e-9)) {
          rx = wx;
          ry = wy;
          rz = wz;
          reference = Math.sqrt(rx * rx + ry * ry + rz * rz);
        }
        if (reference > 1e-9 && (nx * rx + ny * ry + nz * rz) / reference < wallDot) {
          sx = rx;
          sy = ry;
          sz = rz;
        }
      }
      const inv = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
      normals[3 * i] = sx * inv;
      normals[3 * i + 1] = sy * inv;
      normals[3 * i + 2] = sz * inv;
    }
  }

  return normals;
}

/** The corners of every triangle of an indexed mesh, three vertices each, as `creasedNormalArray` takes them. */
export function expandTriangles(mesh: MeshData): Float32Array {
  const { positions, indices } = mesh;
  const out = new Float32Array(indices.length * 3);
  for (let i = 0; i < indices.length; i++) {
    const v = indices[i] * 3;
    out[i * 3] = positions[v];
    out[i * 3 + 1] = positions[v + 1];
    out[i * 3 + 2] = positions[v + 2];
  }
  return out;
}
