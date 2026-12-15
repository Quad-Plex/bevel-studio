import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BufferAttribute, BufferGeometry, MathUtils } from 'three';
import { toCreasedNormals as threeCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { describe, expect, it } from 'vitest';
import { parseStl } from '../engine/io/stl';
import { toCreasedNormals } from './creasedNormals';

const FIXTURE_DIR = resolve(__dirname, '../../public/fixtures');
const OCHE_FIXTURE = resolve(FIXTURE_DIR, 'distance_leg_oche improved_v2.stl');
const OCHE_FIXTURE_SKIP = 'optional 22 MB fixture distance_leg_oche improved_v2.stl is not present in this checkout';
const HOOK_REFERENCE_FIXTURE = resolve(FIXTURE_DIR, 'hook-reference.stl');

function geometry(triangles: number[][][]): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(triangles.flat(2)), 3));
  return g;
}

const normalOf = (g: BufferGeometry, triangle: number, corner: number): number[] => {
  const n = g.getAttribute('normal');
  return [n.getX(triangle * 3 + corner), n.getY(triangle * 3 + corner), n.getZ(triangle * 3 + corner)];
};

const faceNormalOf = (g: BufferGeometry, triangle: number): number[] => {
  const p = g.getAttribute('position');
  const v = triangle * 3;
  const ax = p.getX(v), ay = p.getY(v), az = p.getZ(v);
  const bx = p.getX(v + 1), by = p.getY(v + 1), bz = p.getZ(v + 1);
  const cx = p.getX(v + 2), cy = p.getY(v + 2), cz = p.getZ(v + 2);
  const ux = bx - ax, uy = by - ay, uz = bz - az;
  const wx = cx - ax, wy = cy - ay, wz = cz - az;
  const nx = uy * wz - uz * wy;
  const ny = uz * wx - ux * wz;
  const nz = ux * wy - uy * wx;
  const length = Math.hypot(nx, ny, nz) || 1;
  return [nx / length, ny / length, nz / length];
};

const angleBetween = (a: number[], b: number[]): number =>
  (Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI;

describe('creased normals', () => {
  it('smooths faces within the crease angle and keeps real creases', () => {
    // two faces 10° apart share an edge, a third is 90° from the first
    const t = (10 * Math.PI) / 180;
    const g = toCreasedNormals(
      geometry([
        [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
        [[0, 0, 0], [0, 10, 0], [-10 * Math.cos(t), 0, 10 * Math.sin(t)]],
        [[0, 0, 0], [0, 0, -10], [10, 0, 0]],
      ]),
      MathUtils.degToRad(30),
    );
    // the first two share a vertex normal tilted 5° from each
    const a = normalOf(g, 0, 0);
    const b = normalOf(g, 1, 0);
    expect(a[0]).toBeCloseTo(b[0], 6);
    expect(Math.acos(a[2]) * (180 / Math.PI)).toBeCloseTo(5, 3);
    // the perpendicular face keeps its own
    const c = normalOf(g, 2, 0);
    expect(Math.abs(c[1])).toBeCloseTo(1, 6);
  });

  it('shades the hairline wall of a step like the surfaces around it, not as a dark line', () => {
    // Two level surfaces 12 µm apart (x < 0 at z = 0, x > 0 at z = 0.012) and the
    // wall between them, a quad of two thin triangles perpendicular to both.
    const g = toCreasedNormals(
      geometry([
        [[-10, 0, 0], [0, 0, 0], [0, 10, 0]],
        [[-10, 0, 0], [0, 10, 0], [-10, 10, 0]],
        [[0, 0, 0.012], [10, 0, 0.012], [0, 10, 0.012]],
        [[10, 0, 0.012], [10, 10, 0.012], [0, 10, 0.012]],
        [[0, 0, 0], [0, 0, 0.012], [0, 10, 0.012]],
        [[0, 0, 0], [0, 10, 0.012], [0, 10, 0]],
      ]),
      MathUtils.degToRad(30),
    );
    for (const triangle of [4, 5]) {
      for (let corner = 0; corner < 3; corner++) {
        expect(Math.abs(normalOf(g, triangle, corner)[2]), `wall ${triangle} corner ${corner}: normal follows the surfaces`).toBeGreaterThan(0.99);
      }
    }
    // a thin facet that is merely tilted (40° from the surface beside it, a bevel
    // facet of a small width) is not a wall and keeps its own shading
    const t = (40 * Math.PI) / 180;
    const g2 = toCreasedNormals(
      geometry([
        [[-10, 0, 0], [0, 0, 0], [0, 10, 0]],
        [[0, 0, 0], [0.05 * Math.cos(t), 0, -0.05 * Math.sin(t)], [0, 10, 0]],
      ]),
      MathUtils.degToRad(30),
    );
    const own = normalOf(g2, 1, 0);
    expect(Math.acos(own[2]) * (180 / Math.PI)).toBeCloseTo(40, 3);
  });

  it('shades a curved hairline step wall corner by corner', () => {
    // The same 10 mm long, 0.05 mm tall wall (normal +z), but its three corner
    // references follow a curved surface and sweep 0°, 20°, 40° in the xy
    // plane. The outer pair is 40° apart (wider than the 30° crease angle), yet
    // all three lie within 20° of their mean direction: the wall must take each
    // corner's local surface normal instead of reverting to its flat face normal.
    const deg = (value: number) => (value * Math.PI) / 180;
    const faceAt = (p: number[], angle: number) => {
      const u = [-Math.sin(deg(angle)), Math.cos(deg(angle)), 0];
      return [p, [p[0] + 10 * u[0], p[1] + 10 * u[1], p[2]], [p[0], p[1], p[2] + 10]];
    };
    const g = toCreasedNormals(
      geometry([
        [[0, 0, 0], [10, 0, 0], [0, 0.05, 0]],
        faceAt([0, 0, 0], 0),
        faceAt([10, 0, 0], 20),
        faceAt([0, 0.05, 0], 40),
      ]),
      MathUtils.degToRad(30),
    );
    const expected = [0, 20, 40].map((angle) => [Math.cos(deg(angle)), Math.sin(deg(angle)), 0]);
    for (let corner = 0; corner < 3; corner++) {
      const n = normalOf(g, 0, corner);
      for (let axis = 0; axis < 3; axis++) {
        expect(n[axis], `wall corner ${corner} axis ${axis}`).toBeCloseTo(expected[corner][axis], 4);
      }
    }
  });

  it('keeps a thin wall flat when one corner reference conflicts with the others', () => {
    // References at 0° and 0° with a third at 60° are 60° apart pairwise; the
    // mean lies ~19° from the pair and ~41° from the outlier, so the 30° cone
    // still rejects the conflicting corner and the wall keeps its face normal.
    const deg = (value: number) => (value * Math.PI) / 180;
    const faceAt = (p: number[], angle: number) => {
      const u = [-Math.sin(deg(angle)), Math.cos(deg(angle)), 0];
      return [p, [p[0] + 10 * u[0], p[1] + 10 * u[1], p[2]], [p[0], p[1], p[2] + 10]];
    };
    const g = toCreasedNormals(
      geometry([
        [[0, 0, 0], [10, 0, 0], [0, 0.05, 0]],
        faceAt([0, 0, 0], 0),
        faceAt([10, 0, 0], 0),
        faceAt([0, 0.05, 0], 60),
      ]),
      MathUtils.degToRad(30),
    );
    for (let corner = 0; corner < 3; corner++) {
      expect(Math.abs(normalOf(g, 0, corner)[2]), `wall corner ${corner}: keeps its flat normal`).toBeGreaterThan(0.99);
    }
  });

  it('shades a long wall between strips of slivers like the surfaces too', () => {
    // A 40 µm step, 0.86 mm long, with a strip of sliver triangles (10 µm wide)
    // on each side of it before the large surfaces start: every triangle at the
    // wall's corners is thin, and the wall is the largest of them.
    const g = toCreasedNormals(
      geometry([
        // left surface (z = 0), the large part first and the strip beside the wall
        [[-10, 0, 0], [-0.01, 0, 0], [-0.01, 0.86, 0]],
        [[-10, 0, 0], [-0.01, 0.86, 0], [-10, 0.86, 0]],
        [[-0.01, 0, 0], [0, 0, 0], [0, 0.86, 0]],
        [[-0.01, 0, 0], [0, 0.86, 0], [-0.01, 0.86, 0]],
        // the wall (x = 0)
        [[0, 0, 0], [0, 0, 0.04], [0, 0.86, 0.04]],
        [[0, 0, 0], [0, 0.86, 0.04], [0, 0.86, 0]],
        // right surface (z = 0.04): the strip, then the large part
        [[0, 0, 0.04], [0.01, 0, 0.04], [0.01, 0.86, 0.04]],
        [[0, 0, 0.04], [0.01, 0.86, 0.04], [0, 0.86, 0.04]],
        [[0.01, 0, 0.04], [10, 0, 0.04], [10, 0.86, 0.04]],
        [[0.01, 0, 0.04], [10, 0.86, 0.04], [0.01, 0.86, 0.04]],
      ]),
      MathUtils.degToRad(30),
    );
    for (const triangle of [4, 5]) {
      for (let corner = 0; corner < 3; corner++) {
        expect(Math.abs(normalOf(g, triangle, corner)[2]), `wall ${triangle} corner ${corner}`).toBeGreaterThan(0.99);
      }
    }
  });

  it('keeps a thin triangle between perpendicular large faces at its own creased normal', () => {
    // A 0.04 mm tall wall between a large top face (+z) and a large side face (+y),
    // like a sharp micro-rim: the surrounding surfaces are perpendicular to each
    // other and to the wall. The wall must keep its own +x normal, not copy +z or
    // +y from whichever corner it touches.
    const g = toCreasedNormals(
      geometry([
        // the thin wall (normal +x)
        [[0, 0, 0], [0, 0.86, 0], [0, 0, 0.04]],
        // large top face at z = 0 (normal +z)
        [[0, 0, 0], [0, 0.86, 0], [-10, 0.86, 0]],
        [[0, 0, 0], [-10, 0.86, 0], [-10, 0, 0]],
        // large side face at y = 0 (normal +y)
        [[0, 0, 0], [10, 0, 0], [0, 0, -10]],
        [[0, 0, 0.04], [10, 0, 0.04], [0, 0, -10]],
      ]),
      MathUtils.degToRad(30),
    );
    for (let corner = 0; corner < 3; corner++) {
      const n = normalOf(g, 0, corner);
      expect(n[0], `wall corner ${corner}: keeps its own face normal`).toBeGreaterThan(0.99);
    }
  });

  it('keeps the curved hook reference walls but rejects its conflicting wall candidate', () => {
    // Two genuine hairline walls of the hook-reference mesh (raw triangle indices
    // 386 and 452) span a curved surface: their corner references fan out by
    // about 30° across the wall, so rejecting pairwise disagreement would flatten
    // them. Raw triangle 261 has one corner reference 58.4° away from the other
    // two and is a conflicting false candidate: it must keep its own face normal.
    const file = readFileSync(HOOK_REFERENCE_FIXTURE);
    const mesh = parseStl(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer).mesh;
    const source = new BufferGeometry();
    source.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    source.setIndex(new BufferAttribute(mesh.indices, 1));
    const g = toCreasedNormals(source, MathUtils.degToRad(30));

    for (const triangle of [386, 452]) {
      const own = faceNormalOf(g, triangle);
      const corners = [0, 1, 2].map((k) => normalOf(g, triangle, k));
      for (let k = 0; k < 3; k++) {
        expect(angleBetween(corners[k], own), `wall ${triangle} corner ${k}: takes the reference surface`).toBeGreaterThan(120);
      }
      const maxFan = Math.max(
        angleBetween(corners[0], corners[1]),
        angleBetween(corners[1], corners[2]),
        angleBetween(corners[2], corners[0]),
      );
      expect(maxFan, `wall ${triangle}: corner references follow the curved surface`).toBeGreaterThan(28);
      expect(maxFan, `wall ${triangle}: corner references stay inside the cone`).toBeLessThan(31);
    }

    const conflictOwn = faceNormalOf(g, 261);
    for (let k = 0; k < 3; k++) {
      expect(angleBetween(normalOf(g, 261, k), conflictOwn), `conflicting triangle 261 corner ${k}: keeps its face normal`).toBeLessThan(0.1);
    }
  });

  it('leaves the dense plug rim of the Oche fixture shaded like plain creased normals', (context) => {
    // The plug lip has thin triangles of its own (micro-strips and sharp 90° rim
    // rings), but they are not hairline step walls. None of them may copy a
    // neighbour's normal: in the plug region the result must match three's plain
    // smooth-by-angle normals corner for corner.
    if (!existsSync(OCHE_FIXTURE)) {
      context.skip(OCHE_FIXTURE_SKIP);
      return;
    }
    const file = readFileSync(OCHE_FIXTURE);
    const mesh = parseStl(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer).mesh;
    const source = new BufferGeometry();
    source.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    source.setIndex(new BufferAttribute(mesh.indices, 1));
    const angle = MathUtils.degToRad(30);
    const ours = toCreasedNormals(source, angle);
    const reference = threeCreasedNormals(source, angle);
    const position = ours.getAttribute('position');
    const normal = ours.getAttribute('normal');
    const plain = reference.getAttribute('normal');

    let corners = 0;
    let changed = 0;
    for (let t = 0; t < position.count / 3; t++) {
      const v = t * 3;
      const cx = (position.getX(v) + position.getX(v + 1) + position.getX(v + 2)) / 3;
      const cy = (position.getY(v) + position.getY(v + 1) + position.getY(v + 2)) / 3;
      const cz = (position.getZ(v) + position.getZ(v + 1) + position.getZ(v + 2)) / 3;
      if (!(cy > 44 && cz >= 5.5 && cz <= 9.5 && Math.hypot(cx, cy - 53.4) < 10)) continue;
      for (let k = 0; k < 3; k++) {
        corners++;
        const i = v + k;
        const d = Math.hypot(normal.getX(i) - plain.getX(i), normal.getY(i) - plain.getY(i), normal.getZ(i) - plain.getZ(i));
        if (d > 1e-4) changed++;
      }
    }
    expect(corners).toBeGreaterThan(50_000);
    expect(changed).toBe(0);
  }, 30_000);

  it('keeps the triangle order of the input', () => {
    const g = toCreasedNormals(geometry([[[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 0, 1], [1, 0, 1], [0, 1, 1]]]), 0.5);
    expect(g.getAttribute('position').count).toBe(6);
    expect(g.getAttribute('normal').count).toBe(6);
    expect(g.getAttribute('position').getZ(3)).toBe(1);
  });
});
