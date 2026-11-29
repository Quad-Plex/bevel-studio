/**
 * A second shape set for the stress and hostile harnesses: what a person actually brings to a
 * bevel tool that the first sets (boxes, prisms, polyhedra, gears, combs, slots) leave out.
 *
 *   twisted and tapered extrusions (helical gear, coil strip, twisted ribbon): quads that are not
 *   flat, so the file carries 2-5 degree creases along every face and long chains of segments;
 *   polyhedra with other vertex valences (dodecahedron, cuboctahedron, soccer ball, antiprism,
 *   stella octangula, spiky ball); mechanical parts (nut, flanges, shafts with a flat, a keyway
 *   or an O-ring groove, T-slot extrusion, screw recesses, ratchet, wagon wheel, perforated
 *   plates, pin heat sink, bearing housing, PCB, gusseted bracket); contact cases (a rod lying on
 *   a plate tangent, sunk by 0.02, off by 0.05; holes with 0.05 mm of wall; two bodies 0.05 mm
 *   apart; a ball floating in a cavity; blocks that touch along an edge); curved cuts (a cylinder
 *   sliced at 35 degrees, an oblique tube, two crossed cylinders, a lens); parts that already carry
 *   fillets and chamfers; and thin things (a living hinge, a ribbon, a bowl, sieve plates).
 *
 * Every shape is built with the caller's own manifold-3d instance and handed to the kernel as a
 * plain triangle soup, like an imported STL.
 */
import type Module from 'manifold-3d';

type Wasm = Awaited<ReturnType<typeof Module>>;
type V3 = [number, number, number];
type V2 = [number, number];

export interface ExtraShape {
  name: string;
  /** typical feature size in mm: the thinnest wall or smallest radius that matters; widths are fractions of it */
  scale: number;
  build: () => ReturnType<Wasm['Manifold']['cube']>;
  /** also select the shallow creases between facets (>= 6 degrees), as a person would on a faceted curve */
  creases?: boolean;
}

export function extraShapes(wasm: Wasm): ExtraShape[] {
  const { Manifold } = wasm;
  type M = ReturnType<typeof Manifold.cube>;

  const cube = (x: number, y: number, z: number, center = false) => Manifold.cube([x, y, z], center);
  const cyl = (h: number, r: number, n: number) => Manifold.cylinder(h, r, r, n);
  const prism = (p: V2[], h: number) => Manifold.extrude([p], h);
  const hull = (points: V3[]) => Manifold.hull(points);
  const ngon = (n: number, r: number): V2[] =>
    Array.from({ length: n }, (_, i) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n)]);
  const star = (points: number, ro: number, ri: number): V2[] =>
    Array.from({ length: points * 2 }, (_, i) => {
      const r = i % 2 === 0 ? ro : ri;
      const a = (Math.PI * i) / points;
      return [r * Math.cos(a), r * Math.sin(a)];
    });
  const union = (...parts: M[]) => parts.reduce((a, b) => a.add(b));
  /** Turn a part built along +z to point along `d`. */
  const orient = (m: M, d: V3): M => {
    const l = Math.hypot(d[0], d[1], d[2]);
    const z = d[2] / l;
    const ay = (Math.acos(Math.max(-1, Math.min(1, z))) * 180) / Math.PI;
    const az = (Math.atan2(d[1], d[0]) * 180) / Math.PI;
    return m.rotate([0, ay, az]);
  };
  const roundedRect = (w: number, h: number, r: number, seg = 6): V2[] => {
    const pts: V2[] = [];
    const corners: [number, number, number][] = [[w - r, r, -90], [w - r, h - r, 0], [r, h - r, 90], [r, r, 180]];
    for (const [cx, cy, a0] of corners)
      for (let i = 0; i <= seg; i++) {
        const a = ((a0 + (90 * i) / seg) * Math.PI) / 180;
        pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
      }
    return pts;
  };
  const stadiumPrism = (len: number, r: number, h: number, n: number): M => {
    const a = cyl(h, r, n);
    const b = cyl(h, r, n).translate([len, 0, 0]);
    return Manifold.hull([a, b]);
  };
  const phi = (1 + Math.sqrt(5)) / 2;
  const perms3 = (a: number, b: number, c: number): V3[] => {
    const out: V3[] = [];
    for (const sa of a === 0 ? [1] : [-1, 1])
      for (const sb of b === 0 ? [1] : [-1, 1])
        for (const sc of c === 0 ? [1] : [-1, 1]) out.push([sa * a, sb * b, sc * c]);
    return out;
  };
  const cyclic = (p: V3[]): V3[] => [...p, ...p.map(([x, y, z]) => [y, z, x] as V3), ...p.map(([x, y, z]) => [z, x, y] as V3)];
  const allPerms = (a: number, b: number, c: number): V3[] => {
    const seen = new Map<string, V3>();
    for (const t of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]] as V3[])
      for (const p of perms3(t[0], t[1], t[2])) seen.set(p.join(','), p);
    return [...seen.values()];
  };
  const gearProfile = (teeth: number, ro: number, ri: number): V2[] => {
    const pts: V2[] = [];
    const step = (2 * Math.PI) / teeth;
    for (let i = 0; i < teeth; i++) {
      const a = i * step;
      for (const [da, r] of [[0.0, ri], [0.15, ro], [0.45, ro], [0.6, ri]] as [number, number][]) {
        const ang = a + da * step * 1.6;
        pts.push([r * Math.cos(ang), r * Math.sin(ang)]);
      }
    }
    return pts;
  };
  /** Every mm-scale detail of a 20 x 20 aluminium T-slot profile, 40 long. */
  const tSlot = (): M => {
    let p = cube(20, 20, 40, true);
    for (let k = 0; k < 4; k++) {
      const opening = cube(6.2, 3, 44, true).translate([0, 9.2, 0]);
      const chamber = cube(9, 2.7, 44, true).translate([0, 6.85, 0]);
      p = p.subtract(opening.add(chamber).rotate([0, 0, 90 * k]));
    }
    return p.subtract(cyl(44, 2.1, 24).translate([0, 0, -22]));
  };

  const shapes: ExtraShape[] = [
    // --- polyhedra with other vertex valences ---------------------------------------
    { name: 'dodeca', scale: 5, build: () => hull([...perms3(6, 6, 6), ...cyclic(perms3(0, 6 / phi, 6 * phi))]) },
    { name: 'cubocta', scale: 5, build: () => hull(allPerms(8, 8, 0)) },
    { name: 'rhombic-dodeca', scale: 5, build: () => hull([...perms3(6, 6, 6), [12, 0, 0], [-12, 0, 0], [0, 12, 0], [0, -12, 0], [0, 0, 12], [0, 0, -12]]) },
    {
      name: 'soccer',
      scale: 3,
      build: () => hull(cyclic([...perms3(0, 1, 3 * phi), ...perms3(1, 2 + phi, 2 * phi), ...perms3(phi, 2, 2 * phi + 1)]).map(([x, y, z]) => [x * 4, y * 4, z * 4] as V3)),
    },
    { name: 'trunc-cube', scale: 5, build: () => hull(allPerms(Math.SQRT2 - 1, 1, 1).map(([x, y, z]) => [x * 10, y * 10, z * 10] as V3)) },
    {
      name: 'antiprism8',
      scale: 4,
      build: () => hull([...ngon(8, 10).map(([x, y]) => [x, y, 0] as V3), ...ngon(8, 10).map(([x, y]) => {
        const a = Math.PI / 8;
        return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a), 8] as V3;
      })]),
    },
    { name: 'bipyramid6', scale: 4, build: () => hull([...ngon(6, 10).map(([x, y]) => [x, y, 0] as V3), [0, 0, 14], [0, 0, -14]]) },
    {
      name: 'stella',
      scale: 4,
      build: () => {
        const a: V3[] = [[10, 10, 10], [10, -10, -10], [-10, 10, -10], [-10, -10, 10]];
        return hull(a).add(hull(a.map(([x, y, z]) => [-x, -y, -z] as V3)));
      },
    },
    {
      name: 'spiky-ball',
      scale: 3,
      build: () => {
        const dirs: V3[] = [];
        for (const a of [-1, 1]) for (const b of [-phi, phi]) dirs.push([0, a, b], [a, b, 0], [b, 0, a]);
        return union(Manifold.sphere(8, 24), ...dirs.map((d) => orient(Manifold.cylinder(11, 3, 0.15, 12), d)));
      },
    },
    {
      name: 'caltrop',
      scale: 3,
      build: () => union(...([[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]] as V3[]).map((d) => orient(Manifold.cylinder(14, 3.5, 0.2, 12), d))),
    },

    // --- extruded, twisted, tapered ---------------------------------------------------
    { name: 'twist-square', scale: 2, build: () => Manifold.extrude([[[-7, -7], [7, -7], [7, 7], [-7, 7]]], 30, 30, 90) },
    { name: 'twist-tri-taper', scale: 2, build: () => Manifold.extrude([ngon(3, 10)], 30, 24, 120, [0.4, 0.4]) },
    { name: 'helical-gear', scale: 1.5, build: () => Manifold.extrude([gearProfile(12, 12, 9)], 20, 30, 45), creases: true },
    { name: 'twist-ribbon', scale: 0.5, build: () => Manifold.extrude([[[-10, -1], [10, -1], [10, 1], [-10, 1]]], 30, 60, 180) },
    { name: 'coil-strip', scale: 0.3, build: () => Manifold.extrude([[[5, -1], [7, -1], [7, 1], [5, 1]]], 30, 180, 720) },
    { name: 'taper-box', scale: 4, build: () => Manifold.extrude([[[0, 0], [20, 0], [20, 20], [0, 20]]], 20, 0, 0, [0.3, 0.3]) },

    // --- profiles with every kind of corner --------------------------------------------
    { name: 'plus-prism', scale: 3, build: () => prism([[6, 0], [12, 0], [12, 6], [18, 6], [18, 12], [12, 12], [12, 18], [6, 18], [6, 12], [0, 12], [0, 6], [6, 6]], 6) },
    {
      name: 'x-prism',
      scale: 3,
      build: () => cube(30, 6, 6, true).rotate([0, 0, 45]).add(cube(30, 6, 6, true).rotate([0, 0, -45])),
    },
    { name: 'pinwheel', scale: 2, build: () => prism([[0, 0], [8, 0], [8, -6], [14, -6], [14, 8], [20, 8], [20, 14], [6, 14], [6, 20], [0, 20], [0, 8], [-6, 8], [-6, 2], [0, 2]], 6) },
    { name: 'arrow', scale: 3, build: () => prism([[0, 4], [14, 4], [14, 0], [26, 8], [14, 16], [14, 12], [0, 12]], 5) },
    { name: 'zigzag-bar', scale: 2, build: () => prism([[0, 0], [8, 0], [14, 6], [20, 0], [28, 0], [28, 5], [22.5, 5], [14, 13.5], [5.5, 5], [0, 5]], 8) },
    {
      name: 'ratchet',
      scale: 0.8,
      build: () => {
        const n = 24;
        const pts: V2[] = [];
        for (let i = 0; i < n; i++) {
          const a0 = (2 * Math.PI * i) / n;
          // a radial wall up to the tip, then a straight ramp down to the next tooth's root
          pts.push([13 * Math.cos(a0), 13 * Math.sin(a0)], [15 * Math.cos(a0), 15 * Math.sin(a0)]);
        }
        return prism(pts, 5).subtract(cyl(7, 4, 32).translate([0, 0, -1]));
      },
    },
    {
      name: 'corrugated',
      scale: 1,
      build: () => {
        const top: V2[] = [];
        for (let i = 0; i <= 8; i++) top.push([i * 6, i % 2 === 0 ? 4 : 9]);
        const bottom: V2[] = top.map(([x, y]) => [x, y - 2]);
        return prism([...bottom, ...top.slice().reverse()], 30);
      },
    },
    {
      name: 'sawtooth',
      scale: 1,
      build: () => {
        const pts: V2[] = [[0, 0], [40, 0], [40, 10]];
        for (let i = 7; i >= 0; i--) {
          pts.push([i * 5, 6]);
          if (i > 0) pts.push([i * 5, 10]);
        }
        return prism(pts, 20);
      },
    },
    { name: 'rrect-plate', scale: 1.5, build: () => prism(roundedRect(60, 40, 6), 4).subtract(cyl(8, 2.5, 20).translate([6, 6, -2])).subtract(cyl(8, 2.5, 20).translate([54, 34, -2])).subtract(stadiumPrism(14, 3, 8, 24).translate([23, 20, -2])), creases: true },
    { name: 'rrect-thin', scale: 0.6, build: () => prism(roundedRect(50, 30, 8, 8), 1.2) },
    { name: 'chain-link', scale: 1.2, build: () => stadiumPrism(20, 8, 6, 32).subtract(stadiumPrism(20, 5, 8, 32).translate([0, 0, -1])) },

    // --- mechanical parts --------------------------------------------------------------
    {
      name: 'hex-nut',
      scale: 0.8,
      build: () =>
        prism(ngon(6, 9.2), 7)
          .intersect(Manifold.revolve([[[0, 0], [8, 0], [10, 2], [10, 5], [8, 7], [0, 7]]], 48))
          .subtract(cyl(9, 4.5, 32).translate([0, 0, -1])),
    },
    {
      name: 'flange',
      scale: 2,
      build: () => {
        let p = cyl(6, 30, 64).add(cyl(20, 12, 48)).subtract(cyl(30, 8, 48).translate([0, 0, -2]));
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI * 2 * i) / 6;
          p = p.subtract(cyl(10, 2.5, 16).translate([22 * Math.cos(a), 22 * Math.sin(a), -2]));
        }
        return p;
      },
    },
    { name: 'd-shaft', scale: 1.5, build: () => cyl(30, 6, 48).subtract(cube(10, 20, 40).translate([4, -10, -5])) },
    { name: 'keyway-shaft', scale: 1, build: () => cyl(30, 8, 48).subtract(cube(4, 5, 40).translate([-2, 5.5, -5])) },
    {
      name: 'stepped-shaft',
      scale: 0.7,
      build: () => Manifold.revolve([[[0, 0], [5, 0], [6, 1], [6, 10], [8, 10], [8, 18], [7, 18], [7, 20], [8, 20], [8, 26], [5, 26], [5, 30], [0, 30]]], 48),
    },
    { name: 't-slot', scale: 0.8, build: tSlot },
    {
      name: 'cable-clip',
      scale: 0.7,
      build: () => cyl(12, 8, 48).subtract(cyl(14, 6.5, 48).translate([0, 0, -1])).subtract(cube(6, 12, 14).translate([-3, 0, -1])).add(cube(26, 3, 12).translate([-13, -9.5, 0])),
    },
    {
      name: 'phillips',
      scale: 0.5,
      build: () => cyl(3, 5, 48).subtract(cube(7, 1.2, 2.5, true).translate([0, 0, 2.6])).subtract(cube(1.2, 7, 2.5, true).translate([0, 0, 2.6])),
    },
    { name: 'hex-socket', scale: 0.8, build: () => cyl(5, 5, 48).subtract(prism(ngon(6, 2.9), 4).translate([0, 0, 2])) },
    { name: 'torx', scale: 0.5, build: () => cyl(4, 5, 48).subtract(prism(star(6, 2.6, 1.9), 4).translate([0, 0, 1])) },
    {
      name: 'wagon-wheel',
      scale: 1.2,
      build: () => {
        let p = cyl(6, 8, 48).subtract(cyl(8, 3, 24).translate([0, 0, -1])).add(cyl(6, 28, 96).subtract(cyl(8, 25, 96).translate([0, 0, -1])));
        for (let i = 0; i < 6; i++) p = p.add(cube(21, 3, 4).translate([5, -1.5, 1]).rotate([0, 0, i * 60]));
        return p;
      },
    },
    {
      name: 'perforated',
      scale: 1.2,
      build: () => {
        let p = cube(60, 60, 3);
        for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) p = p.subtract(cyl(5, 3, 16).translate([7.5 + 9 * i, 7.5 + 9 * j, -1]));
        return p;
      },
    },
    {
      name: 'sieve-fine',
      scale: 0.3,
      build: () => {
        let p = cube(30, 30, 1.5);
        for (let i = 0; i < 10; i++) for (let j = 0; j < 10; j++) p = p.subtract(cyl(3.5, 1.1, 12).translate([1.5 + 3 * i, 1.5 + 3 * j, -1]));
        return p;
      },
    },
    {
      name: 'pyramid-field',
      scale: 1.2,
      build: () => {
        let p = cube(40, 40, 2);
        for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
          const x = i * 5, y = j * 5;
          p = p.add(hull([[x, y, 2], [x + 5, y, 2], [x + 5, y + 5, 2], [x, y + 5, 2], [x + 2.5, y + 2.5, 5]]));
        }
        return p;
      },
    },
    {
      name: 'egg-crate',
      scale: 1.2,
      build: () => {
        let p = cube(40, 40, 6);
        for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) {
          const x = i * 5, y = j * 5, k = 2.5 / 3;
          p = p.subtract(hull([[x + 2.5, y + 2.5, 3], [x - k, y - k, 7], [x + 5 + k, y - k, 7], [x + 5 + k, y + 5 + k, 7], [x - k, y + 5 + k, 7]]));
        }
        return p;
      },
    },
    {
      name: 'pin-heatsink',
      scale: 0.8,
      build: () => {
        let p = cube(40, 40, 3);
        for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) p = p.add(cyl(12, 1.5, 12).translate([6 + 7 * i, 6 + 7 * j, 2]));
        return p;
      },
    },
    {
      name: 'bearing-housing',
      scale: 1.5,
      build: () => {
        let p = cube(40, 30, 20).subtract(cyl(24, 10, 64).translate([20, 15, -2])).subtract(cyl(5, 13, 64).translate([20, 15, 16]));
        for (const [x, y] of [[4, 4], [36, 4], [4, 26], [36, 26]]) p = p.subtract(cyl(24, 2, 16).translate([x, y, -2]));
        return p;
      },
    },
    {
      name: 'pcb',
      scale: 0.3,
      build: () => {
        let p = cube(60, 40, 1.6);
        const holes: [number, number, number][] = [[3, 3, 1.6], [57, 3, 1.6], [3, 37, 1.6], [57, 37, 1.6], [12, 10, 0.4], [16, 10, 0.5], [20, 10, 0.6], [24, 10, 0.8], [12, 20, 1], [18, 20, 1.2], [26, 20, 0.4], [30, 20, 0.4], [34, 20, 0.4], [44, 25, 1.5]];
        for (const [x, y, r] of holes) p = p.subtract(cyl(4, r, 16).translate([x, y, -1]));
        return p.subtract(stadiumPrism(8, 1, 4, 16).translate([30, 32, -1]));
      },
    },
    {
      name: 'gusset-bracket',
      scale: 0.9,
      build: () => {
        const gusset = (x: number) => prism([[0, 0], [22, 0], [0, 22]], 2).rotate([90, 0, 90]).translate([x, 3.5, 3.5]);
        return cube(40, 30, 4).add(cube(40, 4, 30)).add(gusset(8)).add(gusset(30));
      },
    },
    {
      name: 'cross-ribs',
      scale: 0.5,
      build: () => cube(40, 40, 2).add(cube(1.2, 34, 14).translate([19.4, 3, 1])).add(cube(34, 1.2, 14).translate([3, 19.4, 1])).add(cube(1.2, 34, 14).translate([9, 3, 1])),
    },
    {
      name: 'lid-lip',
      scale: 0.7,
      build: () => cube(40, 30, 10).subtract(cube(36, 26, 10).translate([2, 2, 2])).subtract(cube(38, 28, 1.5).translate([1, 1, 8.6])),
    },
    {
      name: 'living-hinge',
      scale: 0.2,
      build: () => cube(20, 30, 6).add(cube(20, 30, 6).translate([23, 0, 0])).add(cube(4, 30, 0.4).translate([19, 0, 2.8])),
    },
    { name: 'annular-groove', scale: 0.2, build: () => cyl(12, 12, 64).subtract(cyl(10, 6.5, 64).translate([0, 0, 3]).subtract(cyl(12, 6.1, 64).translate([0, 0, 2]))) },
    { name: 'long-bar', scale: 1.5, build: () => cube(200, 6, 6).subtract(cyl(10, 1.5, 16).translate([40, 3, -2])).subtract(cyl(10, 1.5, 16).translate([120, 3, -2])).subtract(cube(2, 8, 2).translate([160, -1, 2])) },

    // --- holes and walls close together ----------------------------------------------
    { name: 'hole-wall-0.05', scale: 0.3, build: () => cube(30, 20, 6).subtract(cyl(10, 4, 24).translate([4.05, 10, -2])) },
    { name: 'hole-wall-0.4', scale: 0.3, build: () => cube(30, 20, 6).subtract(cyl(10, 4, 24).translate([4.4, 10, -2])) },
    { name: 'holes-web-0.3', scale: 0.3, build: () => cube(30, 20, 6).subtract(cyl(10, 3, 24).translate([10, 10, -2])).subtract(cyl(10, 3, 24).translate([16.3, 10, -2])) },
    {
      name: 'cross-holes',
      scale: 2,
      build: () => cube(24, 24, 24, true).subtract(cyl(30, 4, 32).translate([0, 0, -15])).subtract(cyl(30, 4, 32).translate([0, 0, -15]).rotate([90, 0, 0])).subtract(cyl(30, 4, 32).translate([0, 0, -15]).rotate([0, 90, 0])),
    },
    {
      name: 'blind-drill',
      scale: 2,
      build: () => cube(30, 30, 20).subtract(Manifold.revolve([[[0, 6], [4, 8.4], [4, 21], [0, 21]]], 32).translate([15, 15, 0])),
    },

    // --- touching, tangent, nearly apart ------------------------------------------------
    { name: 'rod-tangent', scale: 1, build: () => cube(30, 20, 4).add(cyl(30, 4, 32).rotate([0, 90, 0]).translate([0, 10, 8])) },
    { name: 'rod-sunk-0.02', scale: 1, build: () => cube(30, 20, 4).add(cyl(30, 4, 32).rotate([0, 90, 0]).translate([0, 10, 7.98])) },
    { name: 'rod-gap-0.05', scale: 1, build: () => cube(30, 20, 4).add(cyl(30, 4, 32).rotate([0, 90, 0]).translate([0, 10, 8.05])) },
    { name: 'gap-pair-0.05', scale: 2, build: () => cube(10, 10, 10).add(cube(10, 10, 10).translate([10.05, 0, 0])) },
    { name: 'gap-pair-0.3', scale: 2, build: () => cube(10, 10, 10).add(cube(10, 10, 10).translate([10.3, 0, 0])) },
    { name: 'captive-cube', scale: 2, build: () => cube(30, 30, 30).subtract(cube(20, 20, 20).translate([5, 5, 5])).add(cube(10, 10, 10).translate([10, 10, 10])) },
    {
      name: 'captive-ball',
      scale: 2,
      build: () => cube(30, 30, 30).subtract(Manifold.sphere(12, 24).translate([15, 15, 15])).add(Manifold.sphere(8, 24).translate([15, 15, 15])),
    },
    {
      name: 'checker-2x2',
      scale: 2,
      build: () => cube(10, 10, 10).add(cube(10, 10, 10).translate([10, 10, 0])).add(cube(10, 10, 5).translate([10, 0, 0])).add(cube(10, 10, 5).translate([0, 10, 0])),
    },
    { name: 'voxel-diagonal', scale: 2, build: () => union(...[0, 1, 2, 3, 4].map((i) => cube(8, 8, 8).translate([i * 8, i * 8, 0]))) },

    // --- curved cuts and sharp rims on curves -------------------------------------------
    { name: 'steinmetz', scale: 3, build: () => cyl(40, 10, 48).translate([0, 0, -20]).intersect(cyl(40, 10, 48).translate([0, 0, -20]).rotate([90, 0, 0])) },
    {
      name: 'sliced-cyl',
      scale: 3,
      build: () => cyl(30, 10, 64).intersect(cube(60, 60, 60).translate([-30, -30, -60]).rotate([35, 0, 0]).translate([0, 0, 18])),
    },
    {
      name: 'tube-oblique',
      scale: 0.7,
      build: () => cyl(40, 8, 48).subtract(cyl(44, 6.6, 48).translate([0, 0, -2])).intersect(cube(60, 60, 30).translate([-30, -30, -15]).rotate([30, 0, 0]).translate([0, 0, 20])),
    },
    { name: 'lens', scale: 2, build: () => Manifold.sphere(15, 64).intersect(Manifold.sphere(15, 64).translate([0, 0, 18])) },
    {
      name: 'bowl',
      scale: 0.8,
      build: () => Manifold.sphere(12, 64).subtract(Manifold.sphere(11.2, 64)).intersect(cube(40, 40, 20).translate([-20, -20, 0])),
    },
    { name: 'funnel', scale: 0.5, build: () => Manifold.revolve([[[6.2, 0], [7, 0], [7, 10], [20, 30], [19.2, 30], [6.2, 10]]], 64) },
    { name: 'half-ring', scale: 2, build: () => Manifold.revolve([[[8, 0], [14, 0], [14, 8], [8, 8]]], 24, 90) },

    // --- parts that already carry fillets and chamfers -----------------------------------
    {
      name: 'rounded-box',
      scale: 1.5,
      creases: true,
      build: () => Manifold.hull(([[3, 3, 3], [27, 3, 3], [27, 17, 3], [3, 17, 3], [3, 3, 17], [27, 3, 17], [27, 17, 17], [3, 17, 17]] as V3[]).map((p) => Manifold.sphere(3, 12).translate(p))),
    },
    {
      name: 'chamfer-cube',
      scale: 1.2,
      build: () => {
        const pts: V3[] = [];
        for (const sa of [-1, 1]) for (const sb of [-1, 1]) for (const sc of [-1, 1]) {
          pts.push([sa * 7.5, sb * 10, sc * 10], [sa * 10, sb * 7.5, sc * 10], [sa * 10, sb * 10, sc * 7.5]);
        }
        return hull(pts);
      },
    },
    { name: 'uv-sphere', scale: 4, creases: true, build: () => Manifold.revolve([Array.from({ length: 13 }, (_, i) => [10 * Math.sin((Math.PI * i) / 12), -10 * Math.cos((Math.PI * i) / 12)] as V2)], 24) },
    { name: 'torus32', scale: 3, creases: true, build: () => Manifold.revolve([ngon(12, 3).map(([x, y]) => [x + 10, y] as V2)], 32) },
  ];
  return shapes;
}
