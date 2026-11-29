import { BufferAttribute, BufferGeometry, MathUtils } from 'three';
import { describe, expect, it } from 'vitest';
import { toCreasedNormals } from './creasedNormals';

function geometry(triangles: number[][][]): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(triangles.flat(2)), 3));
  return g;
}

const normalOf = (g: BufferGeometry, triangle: number, corner: number): number[] => {
  const n = g.getAttribute('normal');
  return [n.getX(triangle * 3 + corner), n.getY(triangle * 3 + corner), n.getZ(triangle * 3 + corner)];
};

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

  it('keeps the triangle order of the input', () => {
    const g = toCreasedNormals(geometry([[[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 0, 1], [1, 0, 1], [0, 1, 1]]]), 0.5);
    expect(g.getAttribute('position').count).toBe(6);
    expect(g.getAttribute('normal').count).toBe(6);
    expect(g.getAttribute('position').getZ(3)).toBe(1);
  });
});
