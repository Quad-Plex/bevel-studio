import type { MeshData } from '../engine/types';

/**
 * Triangles with a shorter altitude than this (mm) can be the wall of a step
 * between two surfaces that nearly meet (see `toCreasedNormals`).
 */
export const STEP_WALL_HEIGHT = 0.1;
/** A thin triangle this far (degrees) from the surfaces around a corner is such a wall. */
const STEP_WALL_ANGLE = 60;
/** The corner references of a step wall may fan out this far (degrees/2) around their common normal. */
const STEP_WALL_CONE_ANGLE = ((STEP_WALL_ANGLE / 2) * Math.PI) / 180;

/**
 * Smooth-by-angle normals: three's `toCreasedNormals`, plus one rule for the
 * hairline steps the boolean leaves where two cutters meet at a joint.
 *
 * Where two surfaces of one bevel almost meet (a corner's sphere and the sweep
 * beside it, off by a few hundredths of a millimetre because the wall they are
 * cut from is a curve cut into facets) the cut leaves a wall of that height,
 * perpendicular to both. It is far too small to see as geometry, but it is
 * shaded with its own flat normal and shows as a dark line the length of the
 * joint.
 *
 * A thin triangle is treated as such a wall only when it actually spans one
 * surface: each corner is measured against the area-weighted normal of the
 * triangles around it that are not thin (or, where the boolean cuts slivers
 * beside a long wall and every triangle at the corner is thin, of the thin ones
 * that face another way than the wall). All three corners must find that surface,
 * every reference normal must lie within the crease angle of their common mean
 * direction (and never outside a 30° half-angle cone, so the fan is at most 60°
 * wide), and the wall's own normal must be far from each of them. Measuring
 * against the mean rather than requiring every pair to agree within the crease
 * angle lets a wall follow a curved surface, whose corner references vary
 * along its long edge (a real curved wall's references can span up to the 60°
 * cone), while still rejecting a conflicting outlier or the perpendicular faces
 * of a sharp micro-feature. The two sides of a hairline step are parallel
 * copies of one surface, so their references agree and the wall can be shaded
 * as that surface corner by corner. A thin triangle of a densely tessellated
 * curved rim, or a sharp micro-feature, meets perpendicular or differently
 * oriented surfaces at its corners; their references disagree, so it keeps
 * ordinary smooth-by-angle shading instead of copying conflicting normals from
 * one corner to the next.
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
  // A hairline step wall's corner references sample one (possibly curved)
  // surface: each must lie within the smoothing angle of their common mean, and
  // the cone never widens past the 60° wall threshold. A thin triangle spanning
  // perpendicular faces or with one conflicting corner fails this test.
  const coneDot = Math.cos(Math.min(creaseAngle, STEP_WALL_CONE_ANGLE));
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
  // Reused per thin triangle: the smooth corner sum and the surface reference at
  // each of its corners.
  const cornerS = new Float64Array(9);
  const cornerR = new Float64Array(9);
  const cornerLen = new Float64Array(3);
  for (let f = 0; f < faceCount; f++) {
    const nx = faceNormals[3 * f];
    const ny = faceNormals[3 * f + 1];
    const nz = faceNormals[3 * f + 2];
    if (!thin[f]) {
      for (let k = 0; k < 3; k++) {
        const i = 3 * f + k;
        const id = vertexIds[i];
        let sx = 0, sy = 0, sz = 0;
        for (let b = offsets[id], end = offsets[id + 1]; b < end; b++) {
          const g = bucket[b];
          const gx = faceNormals[3 * g], gy = faceNormals[3 * g + 1], gz = faceNormals[3 * g + 2];
          if (nx * gx + ny * gy + nz * gz > creaseDot) {
            sx += gx;
            sy += gy;
            sz += gz;
          }
        }
        const inv = 1 / (Math.sqrt(sx * sx + sy * sy + sz * sz) || 1);
        normals[3 * i] = sx * inv;
        normals[3 * i + 1] = sy * inv;
        normals[3 * i + 2] = sz * inv;
      }
      continue;
    }

    // Gather the smooth shading and the surface reference at each corner first:
    // whether this triangle is a hairline wall depends on all three corners.
    for (let k = 0; k < 3; k++) {
      const i = 3 * f + k;
      const id = vertexIds[i];
      let sx = 0, sy = 0, sz = 0;
      // The surface around the corner, area-weighted: the faces that are not thin
      // themselves, and failing those (a wall between two strips of slivers) the
      // thin ones that face another way.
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
      let reference = Math.sqrt(rx * rx + ry * ry + rz * rz);
      if (!(reference > 1e-9)) {
        rx = wx;
        ry = wy;
        rz = wz;
        reference = Math.sqrt(rx * rx + ry * ry + rz * rz);
      }
      cornerS[3 * k] = sx;
      cornerS[3 * k + 1] = sy;
      cornerS[3 * k + 2] = sz;
      cornerR[3 * k] = rx;
      cornerR[3 * k + 1] = ry;
      cornerR[3 * k + 2] = rz;
      cornerLen[k] = reference;
    }

    // A hairline step wall is bounded at all three corners by the same surface:
    // its normal is far from each reference and the references lie in one cone
    // around their mean direction (a curved wall's references fan out along it).
    let wall = cornerLen[0] > 1e-9 && cornerLen[1] > 1e-9 && cornerLen[2] > 1e-9;
    if (wall) {
      const r0x = cornerR[0] / cornerLen[0], r0y = cornerR[1] / cornerLen[0], r0z = cornerR[2] / cornerLen[0];
      const r1x = cornerR[3] / cornerLen[1], r1y = cornerR[4] / cornerLen[1], r1z = cornerR[5] / cornerLen[1];
      const r2x = cornerR[6] / cornerLen[2], r2y = cornerR[7] / cornerLen[2], r2z = cornerR[8] / cornerLen[2];
      const mx = r0x + r1x + r2x;
      const my = r0y + r1y + r2y;
      const mz = r0z + r1z + r2z;
      const meanLength = Math.sqrt(mx * mx + my * my + mz * mz);
      wall =
        meanLength > 1e-9 &&
        nx * r0x + ny * r0y + nz * r0z < wallDot &&
        nx * r1x + ny * r1y + nz * r1z < wallDot &&
        nx * r2x + ny * r2y + nz * r2z < wallDot &&
        r0x * mx + r0y * my + r0z * mz >= coneDot * meanLength &&
        r1x * mx + r1y * my + r1z * mz >= coneDot * meanLength &&
        r2x * mx + r2y * my + r2z * mz >= coneDot * meanLength;
    }
    for (let k = 0; k < 3; k++) {
      const i = 3 * f + k;
      const sx = wall ? cornerR[3 * k] : cornerS[3 * k];
      const sy = wall ? cornerR[3 * k + 1] : cornerS[3 * k + 1];
      const sz = wall ? cornerR[3 * k + 2] : cornerS[3 * k + 2];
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
