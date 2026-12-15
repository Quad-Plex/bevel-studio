# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.12.0] — 2026-12-15

A bevel-selection and import-fidelity release. Edge loops can be picked directly,
occluded highlights read as dotted lines through the model, finely tessellated
rims import without being mangled, and files whose input already crosses itself
can be exported with a warning instead of being locked out.

### Added

- Loop select (`L`, or **Select mode → Loop** in the inspector): hovering a
  feature edge previews its whole edge loop, including the part hidden behind
  the model; a click adds the loop, right-click or `Alt`+click removes it, and
  `[` / `]` resize the pick radius. Loops stop at endpoints and ambiguous
  corners and never cross between convex and concave edges.
- Dotted hidden edges (`H`, or the toolbar button, on by default): occluded
  portions of selected and hovered edges draw as dotted lines through the
  model. It applies to brush and loop hover layers, the selection fat lines and
  their large-selection thin fallback, keeping dot spacing constant on screen.

### Fixed

- Importing a finely tessellated curved rim no longer makes it jagged. Sliver
  collapse (R1b) now only collapses long needle-thin triangles (at least
  0.5 mm long and 100 times longer than their altitude) instead of every
  triangle with an altitude or edge under 0.05 mm. `distance_leg_oche
  improved_v2.stl` keeps all 2,060 sharp plug-lip edges and imports 86,044 of
  its 86,398 triangles watertight (69,904 before), with no spurious spikes
  around the rim. The reference hook repair and acceptance numbers are
  unchanged.
- Viewport shading of dense fine rims and sharp micro-features no longer shows
  sawtooth teeth: the hairline-step normal override now only applies when all
  three corners of a thin triangle see consistent reference surfaces.
- A file that already crosses itself can now be beveled and exported: its
  existing crossing triangle pairs are kept and reported as a warning, while
  any crossing the bevel adds still blocks the write. The export notice says
  when inherited crossings were kept.
- Tiny zero-area triangles left in a very dense bevel result are now nudged
  away even when their altitude is above the large-result sliver threshold, so
  a clean result no longer fails the export gate on a triangle below 1e-8 mm².

## [0.11.1] — 2026-12-04

An editor-polish and correctness release. Import and export now show the engine's
progress, the result checks and lost-worker state tell the truth, a file can be
dropped anywhere in the window, unsaved selections are protected, and the engine
handles ASCII-looking STL headers, far-from-origin repair, shared-corner crossings
and zero-area triangles correctly.

### Added

- The import and export cards show the engine's actual stage and progress, so a
  large file, the export crossing check and a slow write no longer look frozen.
- Dropping a file anywhere in the window loads it; dropping several files loads
  the first STL and says the rest were ignored, and a drop during an import says
  why it was not taken.
- Unsaved edge selections are protected: the browser tab asks before closing,
  opening another file asks before replacing a changed selection, and the title
  shows a dot.
- A Reset button restores the bevel width, segments, profile and Auto-limit
  without changing the shading choice.
- The shortcuts dialog lists each action separately, including right-drag remove,
  `Ctrl`+`Y` redo and both brush keys.

### Fixed

- A non-watertight file is left unselected: the app no longer starts a preview the
  kernel must refuse, and the notes and export footer say the result cannot be
  exported instead of claiming beveling is disabled.
- Selection keys (`A`, `[`, `]`, undo/redo) no longer change the selection behind
  the shortcuts dialog or stop working while a range slider has focus.
- The Checks panel no longer says a result is ready while a newer one is being
  computed, when its triangles cross, when zero-area triangles remain, or after
  the geometry worker lost the document. A lost document disables export and
  previews and stays on screen only as a reference.
- `Ctrl`+`S` commits a focused width or profile field before exporting, so the
  written file matches the value on screen.
- Progress from a preview no longer appears in a new import's loading card, and a
  mid-stroke worker loss no longer leaves the camera locked.
- An export that finishes after a new edit no longer clears the unsaved marker
  for that edit, and a file over the 2 GB limit is refused before it is read.
- The import note about merged shells reports how many shells became how many
  solids, instead of always claiming one.
- The Auto-limit note no longer tells you to turn Auto-limit off when it is
  already off.
- The Original/Bevel switch shows the result actually on screen, and `C` does
  nothing until a preview exists. A cancelled export no longer appears as a
  successful one, and success notices no longer cover an error toast or stretch
  over the model on a narrow window.
- Editing a bevel no longer leaves the previous preview's crossing or degenerate
  refusal blocking `Ctrl`+`S`; the worker judges the new parameters, and the old
  numbers stay dimmed until the new result arrives.
- Binary STL detection accepts a file whose header contains an ASCII keyword or
  which has trailing bytes, and long ASCII preambles no longer misread the file.
- Repair handles corners separated by one float32 step far from the origin, and
  the sliver nudge on such parts moves a corner by a local distance instead of
  hundreds of microns.
- A bevel plan with no usable sweeps no longer enters the narrowing retries or
  reports a width that was not applied.
- Export refuses a result with zero-area triangles, and the self-intersection
  check no longer skips a pair of triangles that share one vertex.

### Changed

- `tsc` now fails on unused locals and parameters, and the desktop CI job runs
  the full Rust test target. The viewport and architecture docs match the
  triangle counts, stress shape count, shading cutoff and contact shadow the
  code actually has.

## [0.10.1] — 2026-12-01

The six known issues of 0.10.0, worked through one by one on the shapes that showed them
(`npm run hostile` and `npm run stress` with `SET=extra`, the real app, renders of every
result). Four are fixed outright, the fins of the fifth are fixed and its vertex is not rounded
as the ball would (that was measured and is not practical), and the sixth is measured and
mostly a limit (below). `npm run stress` (1 170 runs) still has 0 failing, `npm run stress` on
the 76 new shapes (662 runs) has 0 failing (it had 5), and in `npm run hostile` on the new set
(1 695 runs) 15 hard flags are gone (zero-area triangles 8 → 1 then 0 with the last fix,
inward-facing triangles 7 → 0) with none new; the first set (1 350 runs) has none either.
The reference hook keeps its volumes (`npm run acceptance`).

An audit of typical parts afterwards (21 brackets, housings, nuts, shafts, pipes and gears rendered and
read in the app, then every hostile run scored for thin sheets) found them sound and found one defect,
the last of the fixes below. That fix changes 29 of the 2 265 hostile runs, all on shapes with such
saddle vertices, and none of them gains a hard flag. The survey also turned up a rod resting tangent
on a plate that three stress seeds still flagged (fixed too, above). `npm run stress` (780 runs), its
30-seed run with Auto-limit on (1 170) and its extra set (1 502, 3 failing before) have 0 failing; the
hostile survey has none of the hard flags and a median of 50 ms, 974 ms at the 95th percentile.

### Fixed

- A rod resting exactly tangent on a plate (two bodies touching along a line), or a block set
  against another, raised "1 triangle of the result face into the part". The test point 2 µm in
  front of a triangle at the contact is inside the other body. A closed shell is now judged by its
  own triangles only (and the wall of a cavity, a shell of negative volume, by the opposite parity,
  so a hollow part reads as before); a loose sheet keeps the old all-triangle test. A rod sunk
  0.02 mm into a plate gave the same warning from a different cause: where it meets the plate
  the rod's facet is 1.8 µm above it over a few tenths of a millimetre, a crevice thinner than the
  test distance. A triangle now counts only when the parity is wrong 2 µm and 0.2 µm in front of it.
  A rod resting exactly tangent on a plate still had one to three of them in 3 of 20 stress seeds
  (`SET=extra`, all convex edges, 0.8 to 1.2 mm), at the point where the rod's end rim touches the
  plate's end edge: the two bevels all but coincide there and leave a skin 6 µm thick next to a gap of
  2 µm, or one 8 to 22 µm thick over open air (the stress harness calls the kernel without the
  analyzer's limits), a few triangles a third of a millimetre across, which the test took for
  inward-facing at every ray direction. A triangle with another surface within 25 µm of it, in front
  through the solid or behind, lines a skin or a crevice with no volume and no longer counts (the
  cavity wall turned round in the test still does). The results are clean, and the two retries the
  kernel made because of them are gone: 610 → 240 and 890 → 315 ms.
- A result that crossed itself could only be offered narrower as a whole. A rod's end rim leaves
  the plate edge it is sunk into at 5.6°; two convex edges at that angle make strips that overlap
  for millimetres and the boolean leaves slivers that cross (37 pairs at 0.1 mm, 12 segments).
  The kernel now takes the crossings of such a result and caps only the selected edges near them,
  four rounds at most, each a little tighter and counted from when it starts; the rest of the bevel
  keeps its width and the notes say how many edges were narrowed and to what. It runs with
  `narrowing: false` too, which now only turns the global offer off. Stress on the rod shapes
  (rod tangent, sunk 0.02 mm, 0.05 mm clear; 10 seeds each): 5 of 30 failing before, 0 after.
- Zero-area triangles (corners exactly in a line, where the boolean closed a T-junction) stayed
  in a result when its whole sliver cleanup was refused, which it was for a bevel narrower than
  about 0.05 mm: the strip of a 0.02 mm bevel is as thin as the cleanup's limits, and the
  collapses would have taken 0.044 mm³ of its 0.046. The limits now shrink with the narrowest
  bevel, a triangle of no area is merged away with the two beside it where its middle corner has
  only those (exact: the surface does not move), and the cleanup is tried at three levels (all of
  it; without the collapses; only the merges and a last resort that moves a middle corner by
  10 µm or a few single-precision steps), so one bad collapse no longer takes the rest with it.
  Results of up to 250 000 triangles are searched for them (60 000 before). The living hinge at
  0.02 mm: 4 → 0; a 200 mm bar's 195 mm long triangle, a coil strip of 79 460 triangles and a twisted
  ribbon at 0.05 mm: all 0. Corners of a run along one line that are nudged alike stay on a line
  (a hex nut with 107 edges selected had seven, four triangles stayed flat), so each moves by a
  distance of its own, one to four times the least.
- A cylinder cut at 35° had a step of 0.2 mm in the rim's bevel where the rim turns acute. The
  analyzer's per-edge width limit was half the distance to the nearest other edge's midpoint, and
  the midpoint of a 3 mm diagonal across the cut face (an edge between coplanar faces, no geometry)
  lay 0.12 mm from one rim edge: 0.059 mm for that edge against 0.49 for its neighbours, and the
  planner ramped between them. Coplanar edges are no obstacle now; the rim has 0.48 to 0.58 mm
  round the whole ellipse (it was 0.057 at three edges). The hook's acceptance is unchanged.
- Where four outside and four inside edges meet (the inner vertices of a stella octangula), the
  inside fillets ended in slits and blades 0.08 mm thick standing against the rounded ridges (162
  triangles, 32 mm² behind less than 0.1 mm of solid, 274 within 0.6 mm): the outside cuts are
  subtracted last and bit the fillets there. Fillets now fade out 2 radii short of such a vertex and the notes
  say so; no triangle of the result has under 0.6 mm of solid behind it. Shorter distances were measured
  (0.5 to 2: 41 to 190 triangles are left) and the vertex itself is not rounded as the ball would: that
  needs the Minkowski sum and difference, which Manifold has and which take 1 to 3 seconds and up to
  73 000 triangles on this 24-triangle part.
- Thorns and fins along the ridges of a field of pits or pyramids (40 mm of 5 mm cells, every edge,
  0.8 mm and up), in a result the app called "Watertight, ready to print". Four outside and four
  inside edges meet at each grid vertex, but the setback above was dropped altogether for an edge short
  against its radius (from 0.74 mm on a 4.6 mm edge), so the cuts bit the fillets there again. The
  setback is now capped at 0.4 of the edge instead, and the fillet fades out to nothing there rather
  than ending in a flat face: with the cap alone the flat ends stood as blocks the size of the fillet
  against the rounded rim, at a radius near a third of the cell. Surface with under a fifth of the width
  of solid behind it (mm²), 0.8 mm: 143 → 47 on the pits, 1.08 mm: 311 → 78 (what is left is the wedge
  under a rounded knife ridge, which the part has by construction); the pyramids 215 → 35 at 1.08 mm,
  the lattice 152 → 6 at 0.9 mm, the stella 462 → 42 at 3.6 mm. The loose fragments the cuts left at
  0.8 mm are gone too. 3 x 3 fields (a test each): 24 → 16, 46 → 27 and 85 → 45 at 0.8, 1.08 and 1.5 mm.

### Changed

- `npm run hostile` also reports thin sheets (`thin×N mm²`): the area of result triangles with under
  a fifth of the width of solid behind them, beyond what the source had. The other metrics passed
  the thorns above (watertight, no crossings, volume right).
- The kernel counts a mesh's crossings and inward-facing triangles once and hands the counts on
  to the attempt: a twisted bar of 376 edges is 4.2 s, it was 5.1.
- The analyzer's `maxWidth` ignores coplanar edges (see above); the reference test and the cube's
  expected values say so.

### Known issues

- Large selections on twisted or coiled parts take seconds: 4.2 s for the twisted square bar's
  376 edges (13 000 triangles), 13 s for a coil strip's 1 452 (79 000). A profile of the bar:
  3.0 s of 4.4 is WebAssembly (the boolean of 27 000 cutter triangles, rebuilding the solid for
  each cleanup step, decomposing 233 loose lumps), 0.7 s the JavaScript self-intersection check;
  with every optional stage off it is still 3.9 s. A faster preview while a slider moves would have to
  differ from what is exported, which the worker protocol does not allow.
- At a vertex where three or more outside and three or more inside edges meet the corner is not
  rounded as the ball would be, and the inside fillets fade out short of it, which looks like bars
  lying in the valleys of a short edge (a stella octangula's). Rounding it exactly needs the Minkowski
  sum and difference of Manifold, which took 1 to 3 seconds on that 24-triangle part (up to 73 000
  triangles) and gave volumes that were not right.
- Thin sheets remain where the bevel is wide against the part: `npm run hostile` flags 12 of its 2 265
  runs (3 % of the surface or more with under a fifth of the width behind it), all on the stella
  octangula at 3.6 mm, a roof at 7.2 mm on a 20 mm part and the twisted bars, whose staircase of 1 mm
  steps leaves a wedge under every bevel at 0.7 mm and up. A pit field at 1.08 mm has 1.8 % of it, the
  wedge under its rounded knife ridges.
- A tapered twisted triangle with every inside and outside edge selected at 0.2 mm still has seven
  loose shells larger than a tenth of the cube of the width; they are kept and reported ("The result
  has 7 separate shells").

## [0.10.0] — 2026-11-29

A second survey, on 76 shapes the first two did not have (polyhedra with other vertex
valences, twisted and tapered extrusions, T-slot and nut and flange and shafts, tangent and
nearly touching bodies, parts that already carry fillets, thin hinges and sieves), found
two defects of the bevel that no export check sees (thorns and ledges at corners), a file
that could not be bevelled at all, and loose lumps in some results. All are fixed. The
reference hook keeps its volumes (`npm run acceptance`: 12 828.21 and 12 842.84 mm³, the
same triangles) and `npm run stress` (30 seeds per shape, Auto-limit on, 1 170 runs) still has
0 failing. `npm run hostile` on the first set (1 350 runs): flagged 266 → 256, the intake
the same. On the new set (1 695 runs): flagged 503 → 502 in the metrics, with every hard
failure the same or gone but one zero-area triangle (below); the thorns and ledges are what
the checks of watertightness and volume cannot see, and are measured against the ideal
rolling-ball surface instead (below).

### Fixed

- Bevel: a thorn of the original corner stood at every vertex of a truncated cube (all edges,
  1.75 mm, the default 4 segments), up to 0.7 mm off the ball's surface; the same at a
  cuboctahedron and an antiprism. The result was watertight, crossed nothing and lost no
  volume, so the checks passed it. At such a vertex the 90° edge between two octagons ends
  on the triangle that cuts the corner off, and the ball touching all three faces lies 0.27
  radii past the end of that edge, so the plane where the corner's blend takes over is behind
  the node. The sweep was mitre-joined at the node and stopped 0.36 mm short of the blend; it now
  runs on to that plane and is trimmed there (at corners of three or more selected edges, none
  of which carries on the line of the one extended: a thin tube cut at 30° crossed itself in its
  wall when its rim nodes were extended, and keeps its mitres). In the app the truncated cube has smooth corners
  and 1 438 triangles (it had 1 756).
- Bevel: a ledge a tenth of a radius wide at corners of four or more faces. A corner whose
  faces' offset planes do not meet in one point (a cuboctahedron's squares and triangles, a
  rhombic dodecahedron, the apex of a hexagonal bipyramid) has a ridge of ball centres, and only
  one of its ends was used for the plane where each edge's sweep ends, so the fourth edge was
  mitre-joined and left a slab standing beside the blend (an end of the ridge more than four radii
  from the corner is nearly-parallel faces, not a ridge: a twisted bar's facets); and the blend's sphere, bent onto
  three of the faces' normals, had no vertex at the fourth face's tangent point or on the other
  edges' arcs. Each edge now has its own ring point and the hull of the blend carries every
  face's tangent point and every edge's arc. Distance of the result from the ideal
  rolling-ball surface, worst vertex, as a share of the radius, at 4 segments: truncated cube
  41 % → 1.9 %, cuboctahedron 41 % → 3.6 %, antiprism 48 % → 1.8 %, rhombic dodecahedron
  11 % → 0.9 %, bipyramid 9 % → 1.1 % (dodecahedron and soccer ball unchanged, 1.1 and 0.5 %);
  at 12 segments all are within 0.2 %.
- A file whose solid touches itself along an edge was refused as "not watertight": two tall
  blocks of a checkerboard of heights (or of a voxel sculpture) meet along one vertical line, with
  four triangles on that edge, and the lower blocks join them into one surface, so there was
  nothing to pull apart as separate bodies. The edge becomes two edges that share the vertex at
  the lower end and have a vertex each at the upper one, where the fan of triangles falls in
  two; nothing moves. The Inspector says "split 1 edge where two parts of the solid touch
  along a line". A 2 × 2 checkerboard (3 000 mm³) bevels at 0.7 mm to −0.97 %.
- Bevel: loose fragments of the part floated in the result. Bevelling some of a twisted bar's
  creases (inside and outside, 36 edges of a 6-slice bar at 0.7 mm: five shells; all 376 edges of a
  30-slice one: 225) leaves thin laminae and lumps between the cutters, detached, a thousandth
  of a cubic millimetre each, and they went into the file. The Inspector said "The result has 225
  separate shells". A shell the part did not have (told from its own by volume) and smaller than a
  tenth of the cube of the width is now dropped, and the notes say "Removed N loose
  fragments the cuts left detached from the part". Shells of the source, however small, stay.
- Cost: results at corners of four or more faces have more triangles for the exact blend
  (an octahedron at 1.5 mm, 4 segments: 366 → 454; an icosahedron 1 140 → 1 458; a cube, a
  tetrahedron and the hook: unchanged).

### Added

- `tools/shapes-extra.ts`: the 76 shapes, shared by `npm run hostile` and `npm run stress` with
  `SET=extra` (or `SET=all`); `hostile` also selects the shallow creases of faceted curves
  (`creases`), and `WRITE_ALL=1` writes every result for a visual pass.

### Known issues

- At a corner where four outside and four inside edges meet (the inner vertices of a stella
  octangula) the sweeps are still mitred, and thin fins stand along the valleys.
- Two bodies that rest exactly tangent on one another (a rod on a plate, touching along a line)
  can raise "1 triangle of the result face into the part": the ray test starts a few microns in
  front of a facet at the contact, inside the other body. Only a warning, export is not blocked.
- Below about 0.05 mm of width a few zero-area triangles can remain (a 0.02 mm bevel on a
  0.4 mm web), and one 195 mm long collinear triangle on a 200 mm bar, and one in the 80 000
  triangles of a coil strip with all its 1 452 edges selected: the cleanup refuses a collapse
  that would take more volume than the bevel itself has, and a flip that leaves a triangle
  thinner than single precision holds.
- A rod resting exactly tangent on a plate, or sunk 0.02 mm into it, with a selection that
  includes the contact: 5 of 30 stress runs (3 self-intersecting, 2 with an inward-facing
  triangle), the same as in 0.9.2; the app's narrower-width retry rescues them.
- A cylinder cut at 35° (an elliptical rim whose dihedral turns acute at one point) has a step
  of 0.2 mm in a 1 mm bevel at that point. It is the same in 0.9.2.
- A shell the cuts leave behind that is larger than a tenth of the cube of the width is kept and
  reported ("The result has N separate shells"); a tapered twisted triangle with all its inside
  and outside edges selected at 0.2 mm still has seven.
- A selection of hundreds of edges on a twisted or coiled part is slow (a twisted square bar's
  376 edges, 11 s; a coil strip's 1 452, 35 s).

## [0.9.2] — 2026-11-29

A survey of the bevel on shapes the stress harness does not cover (hairpin slots, combs,
fine tessellation, thin walls, knife edges, hollow parts) and on deliberately damaged
files (holes, T-junctions, noise between corners, inside-out, overlapping and touching
shells, `nan` in the file) found three bevels that left stretches of an edge unrounded or a
pimple of the fillet standing, and nine ways a file was misread or a result left rough. All of
them are fixed; the reference hook keeps its volumes (`npm run acceptance`: 12 828.21 and
12 842.84 mm³, six triangles fewer) and `npm run stress` (30 seeds per shape, Auto-limit on,
1 170 runs) still has 0 failing, with the same rolling-ball count and seven corners fewer
mitred. In `npm run hostile` (1 290 runs when it found these, 1 350 with the cases added since),
runs with crossing triangles went from 24 to 0 and runs with triangles facing into the part
from 28 to 0; sliver triangles went from 525 to 114 and zero-area ones from 7 to 0.

### Fixed

- Bevel: a flap of unrounded edge stood above a bevel along a slot. The two inner edges
  of a slot, and the rims of the fillets in its root, are one chain that doubles back on
  itself. The plane that ends one leg of it at the arm's tip acted in a region about 8 mm
  wide around that leg, so it cut the other leg's cutter away from there on. A comb (a
  row of 1.2 mm teeth, 1.2 mm apart, at a 0.54 mm width) lost the bevel along stretches of
  every tooth the same way, because the region round a chain's first edges also followed
  it round a corner and up the next tooth, and the corner's 45° mitre plane cut that tooth.
  The region is now no wider than the room the chain leaves itself and stops following the
  chain once it has turned 50° away from the end edge. Checked in the app on an E-shaped
  block (arms 4 mm wide, 1.35 mm bevel, inside and outside edges): the back arm had a flat
  4 mm block in its bevel band; now the band runs the length of every arm (volume −9.37 %
  → −10.00 %).
- Bevel: a pimple of the fillet stood at the root of a slot barely wider than two bevels (1.2 mm
  slot, 0.54 mm bevels), a 0.1 mm pillar of unrounded top face that showed in the app. The
  floor edge between the two corners' arcs would have been left shorter than a quarter of
  what remained of it, so the second corner was mitred instead of given its rim arc. A tenth of
  a radius is enough. Of 64 slots (gaps from 0.8 to 5 mm, teeth 1.2 and 3 mm, widths 0.3 to
  1 mm) 24 had the pimple and a mitred corner; none has. The results have fewer triangles too.
- A hollow part came back solid. A closed shell wound inward is the wall of a cavity, not
  a part exported inside out, and repair turned it round: a 24 mm cube with a 20 mm void
  imported as 13 824 + 8 000 mm³, and "All outside" selected the void's edges too (24
  instead of 12). Shells are now nested before any is turned: a shell holding no other one
  decides for those inside it. The kernel also united the shells of a result, and the union
  of a solid with a cavity's wall is the solid alone, so every bevel of a hollow part lost
  its void; the result is kept as it is when a cavity is in it. A hollowed 40 × 30 × 20 mm
  block with a 30 × 20 × 10 mm void now reads 18 000 mm³ and bevels to 17 814.9 (it read
  30 000, then 23 814.9).
- A file whose corners that belong together differ by more than 1e-4 mm came back with no
  volume. Every seam was a crack, the cracks left open shells and the repair dropped them
  as debris (a 30 mm cube with corners 3e-4 mm apart: 10 triangles, 0 mm³, "watertight").
  When a repair leaves the mesh open or drops three or more shells, the file is welded
  again at 1e-3, 3e-3 and 1e-2 mm (never above 0.03 % of the part's diagonal) and the best
  result is kept; the notes say so ("welded N vertices that were up to 0.001 mm apart").
- A blind slit or pocket thinner than 0.05 mm made the file "not watertight" and its volume
  wrong (a 0.02 mm slit 10 mm long in a 20 × 20 × 8 mm block read 13 mm³ too large): the
  sliver collapse took its walls for tessellation slivers and merged them, which leaves a
  non-manifold edge where the slit ends. When that leaves the mesh open the repair is made
  again without the collapse, and the closed result is kept.
- T-junctions: a face cut finer than the face beside it left one open edge, which the fan
  that closes holes made a degenerate sliver of, so the part stayed "not watertight". The
  triangle on the other side is now split at the vertex.
- Holes were closed badly in three ways. A fan round the loop's centroid cut the corner off a
  cube (−13 % volume for three triangles, and an invented vertex even in a plane). Where holes
  touch, or one pinches, at a vertex, the bow-ties were split first: the vertex became two at
  one place, one loop ran through both and the caps crossed each other over the gap (eight lost
  triangles of a cylinder: 9 % too much volume and 5 crossing pairs, and the bevel of it crossed
  itself 117 times, export blocked). And a cap was never checked against the surface round it.
  Holes are now closed before the bow-ties are split, a walk along a hole's edge is cut into
  simple loops wherever it passes a vertex twice, and each loop is closed with the best of
  several caps that add no vertex (the triangulation that bends least away from the surface
  round the hole, in the two senses of "least": every fold spread thin, and the folds few and
  flat, which puts a crease where an edge was) and then a fan to the centroid: the first that
  crosses nothing, the surface round it or itself. A hole whose every cap crosses is closed with
  the one that crosses least and the notes say so. The eight lost triangles now come back as the
  92 triangles they were (6 211.7 mm³, 0 crossings), and a patch of a sphere, torus or bracket
  up to 4 % of its area comes back to within 0.07 mm on average (426 patches, 3 of them worse
  than 1.5 mm: cylinders with 20 mm-long triangles, cut across the rim). Tried and dropped,
  for no gain: a fan to a centre moved onto the curved surface from the neighbours' normals.
- Two bodies that touch were refused as "not watertight". Along one edge (a box on another's
  corner: four triangles on the edge), the bodies are now pulled apart into the shells they are
  (two cubes: 5 333 mm³ and "not watertight", now 16 000, two shells, bevelled and exported);
  a fin (a triangle standing on a closed part's edge) is dropped as debris. Over a whole face
  (the same two triangles in each body, wound the other way) the pair is an internal wall and
  cancels, which leaves the two as one solid; a file that writes every face twice is told from
  that and keeps one of each.
- Shells that overlap or touch (an assembly exported without a union, a block fitted into a
  part, two boxes stacked) are merged into one solid on import and the notes say so;
  bevelling the outline of the pile crossed itself wherever one shell lay inside another and
  the export gate refused it. Shells that are apart, and cavities, are left alone.
- An ASCII STL with `nan` or `inf` in one facet was refused whole ("not a multiple of 3
  triangles"); the facet now costs one triangle, as in a binary file.
- Sliver triangles (three corners all but in a line, a fraction of a micron tall, some zero-area
  once written as single precision) are taken out of every result: the long edge of each is
  flipped, where that leaves two sound triangles over the same four corners, and the short edge
  of a needle is collapsed (the corner on the part's own surface stays; two of them merge
  halfway when they are under 10 µm apart). The result is kept only if it is still a valid
  solid of the same volume with no more crossings. A thin-walled box exported from the app has
  0 slivers below 0.5 µm in its file (6 before). Results of more than 60 000 triangles are left
  as they are (the cleanup cost four seconds of a live preview on a million); on the hook it
  costs nothing measurable, on a 25 000-triangle result 0.1 to 0.2 s.

### Added

- `npm run hostile` (`tools/hostile.ts`): the survey that found the above. 51 shapes the
  stress harness does not have and 65 damaged variants go through the app's own import path
  and the kernel, and are scored for what an export gate cannot see: collateral damage far
  from the selection, missing geometry, creases off the surface, sliver triangles, and the
  removed volume falling when the width grows. `tools/e2e-survey.mjs` drives the app on any
  STL the way a person does (drop, All outside / inside, type a width, wheel-zoom),
  `tools/e2e-flow.mjs` plays a whole session (brush strokes, right-click erase, width,
  segments, Original / Bevel, Ctrl+S and a check of the file written) and
  `tools/render-stl.mjs` renders any STL(s) with three.js, no Blender needed.

## [0.9.1] — 2026-11-29

A maintenance release from a full audit of the code: a desktop export that
wrote nothing, memory the kernel never gave back, two ways past the export gate,
a repair step that tore flipped meshes apart, a hang, and a good deal of
avoidable work in the import, preview and brush paths. The geometry is unchanged: 54 hook
bevels (outside, inside and mixed edges, three widths, three segment counts,
Auto-limit on and off) produce byte-identical meshes and STL files to 0.9.0, and
`npm run stress` with 6 seeds per shape and Auto-limit on (234 runs) gives the
same result, 0 failing, with the same rolling-ball and mitred-corner counts.

### Fixed

- Export in the desktop build wrote nothing. In 0.9.0 the AppImage showed
  "Exported hook-base-beveled.stl" and no such file existed anywhere (WebKitGTK
  has no download handler behind a blob `<a download>`; checked by running the
  0.9.0 AppImage, which opened no dialog and wrote no file). The desktop build now
  opens the system's Save dialog (a `save_stl` command in the Rust shell; the bytes
  go over IPC as a raw body) and writes where you choose, adding `.stl` if you leave
  it off; cancelling says so instead of reporting an export. Checked in the desktop
  app on Linux (WebKitGTK): a valid STL with the previewed triangle count was
  written. The Windows exe takes the same path through the native dialog but could
  not be run here. The web build still downloads through the browser.
- The repair pass tore apart a mesh with many flipped triangles. Turning triangles
  the right way round swaps two of their corners in place, and the half-edge
  tables built before that were then used by the next step (bow-tie vertices), which
  saw bow-ties that were not there, split them, closed the "holes" that made and
  dropped the pieces: half the hook's triangles flipped came back with 154
  triangles instead of 126, a volume 1.3 % short and not watertight; a cube whose
  faces were wound against each other lost a third of its triangles. The tables are
  rebuilt after triangles are flipped, so those meshes now come back exactly as an
  unflipped file does, and the edge table the analyzer hands over is numbered the
  way the kernel numbers the repaired mesh.
- A geometry worker that crashed, or hung on a job, stayed dead (a hang only
  failed the one request; the worker went on being sent jobs it could not start).
  It is now replaced after 180 s of silence or at once on a crash, the open file is
  loaded into the new one from a copy of its bytes, the preview is made again and a
  notice says so; a file the new worker cannot take either is given up, with an
  error asking to open it again, rather than tried in a loop.
- The kernel gave no WASM memory back. Each bevel kept its boolean result, the
  shells it was split into, every retry's solid and the corner spheres it built,
  and the base solid of a replaced document stayed alive too, none of which the
  garbage collector can see. Over 100 consecutive bevels of the sample hook the
  process grew from 81 to 358 MB (and was still climbing by about 1.5 MB per
  bevel); it now levels off near 220 MB. What leaked was the size of the result
  itself, so a large part leaked far more per preview. Opening another file now
  releases the old document's solids at once.
- Export could write a result nobody had checked. The main thread refused only
  what the preview on screen showed, which may be a step behind the parameters
  the export carries, and the worker wrote whatever the kernel returned. The
  worker now applies the same gate (watertight, no crossing triangles) to the
  result it is about to write, and says why when it refuses.
- The exported file is the previewed one. Export used to run the whole bevel a
  second time, which on a heavy part can come out differently (the kernel's
  narrower retries are given a time budget) and always cost the full boolean
  again. The worker keeps the last result and reuses it for the same document,
  edges, width, segments, profile and Auto-limit.
- The inspector's Export button looked at the original model's checks while the
  Original view was shown, so a result that could not be exported looked fine
  there; it now always follows the bevel.
- A binary STL whose 80-byte header starts with `solid` (several CAD exporters
  write one) and whose size is not exactly the one the header promises was read as
  ASCII and reported to contain no triangles. Files with trailing bytes now open,
  a truncated one says so, and an ASCII file behind a byte-order mark or blank
  lines is recognised too.
- `EngineClient.preview()` on a disposed client returned a promise that never
  settled, and any other request on one started a new worker nothing would stop.
  Both now reject at once.
- `C` flipped between Original and Bevel with nothing selected, where the
  toolbar switch is disabled, leaving the view on Original the next time edges
  were picked.
- Two notices in the same millisecond shared an id, so the second did not
  restart the toast's timer.
- `tools/` was never type-checked: `npm run typecheck` now covers it, and the three
  errors it hid are fixed (the acceptance script passed a file name where
  `parseStl` takes a weld tolerance; the guard that ignored it is what kept that
  harmless).

### Changed

- Results of more than 20 000 triangles are now checked for crossing triangles at
  export. They were not checked at all (the check was too slow for a live
  preview), so only watertightness gated them. The worker counts crossings before
  writing, for any size, and the Checks section says that this result is checked
  at export. The count itself got a grid broad phase and two cheap rejects (a
  triangle wholly to one side of the other's plane; two coplanar triangles whose
  outlines are apart) before the full test, which tests the same pairs and gives
  the same counts: 270 000 triangles took 5.5 s and take 1.0 s, a million about
  4 s. The inward-facing check (a thin membrane, only a warning) stays limited to
  20 000 triangles.
- The first hover over a large part, and every preview of one, no longer stop the
  page. The BVH the brush tests occlusion against is built by a worker as soon as a
  part of more than 20 000 triangles is shown (the brush stays quiet until it
  arrives), and the smooth-by-angle normals of every mesh above that size are made
  by the same kind of worker, with the previous mesh on screen meanwhile. Measured
  in the browser on a 203 000-triangle part: the first hover was a 172 ms stall and
  is none; three previews held the page for up to 147 ms each and none now does.
- CI compiles, lints (`clippy -D warnings`), checks the formatting of and tests
  the Rust shell on Linux and Windows. The release workflow was the only place it
  was built, so a Cargo or Tauri error showed up when a release was cut. The Rust
  sources are formatted with `cargo fmt` (4 spaces, as `.editorconfig` says).
- Two dependencies were added for the desktop save dialog: `tauri-plugin-dialog`
  (Rust, which brings `rfd`) and `@tauri-apps/api` (JavaScript, only loaded in the
  desktop build; its minor version has to match the `tauri` crate's, which the
  Tauri CLI enforces).
- Import and bevel are two to three times faster on large parts. Measured back to
  back on one machine with `npm run bench` (1 080 000 triangles, 400 edges):
  parse and weld 2.6 s → 0.8 s, repair and edge table 8.7 s → 3.9 s, bevel
  21.1 s → 6.3 s. The kernel's final weld built a string key for each of 27 grid
  cells per vertex, most of the bevel's time in a profile; the STL weld,
  duplicate-face removal, edge numbering in both topology builders and the width
  limit's spatial hash used maps of boxed numbers and strings. They are
  typed-array tables now, and number, weld and drop exactly as before. The
  cap-sliver pass no longer builds an edge table and a dozen arrays per triangle
  just to find that a part has none.
- The self-intersection check sweeps along x instead of testing every pair of
  triangles (up to 2·10⁸ box tests for every preview of a 20 000-triangle result).
  It tests the same pairs, so counts are unchanged.
- The brush hit test allocates nothing per edge and skips an edge whose screen
  box is clear of the ring before measuring it. It runs for every feature edge on
  every pointer move, and used to allocate about ten small arrays and objects for
  each. Results are identical (checked on 800 random queries and 20 000 segment
  pairs).
- The selection count is remembered per selection (the toolbar asked for it on
  every store update, a pass over every edge each time), a shading change no longer
  re-validates the materials on every preview, and the brush follows the viewport
  through a subscription instead of polling for it once a second.
- The worker no longer keeps the edge table after sending it: nothing read it,
  and it held tens of megabytes on a large part.

### Removed

- `EdgePicker` (`viewport/picking.ts`), which nothing used since the brush
  replaced click picking, and the store's `setMeshOnly`. The viewport README, which
  described both, is brought up to date.

## [0.9.0] — 2026-11-29

### Changed

- Desktop builds are now portable: `npm run desktop:linux` produces a single
  AppImage, `npm run desktop:windows` a standalone `.exe`, and
  `npm run desktop:all` both. The NSIS installer target is gone. Windows
  cross-builds run on Linux through `cargo-xwin`. Releases are cut with the
  reusable `Release desktop` workflow, which uploads the executables straight
  to the release as it builds and publishes it unless a draft is requested,
  without using Actions artifact or cache storage.
- Version metadata is kept in sync by `npm run version:set -- <version>` and
  checked in CI with `npm run version:check`.
- Redesigned interface. The inspector is now a docked column instead of a
  floating panel, so the canvas resizes beside it and the model is framed in
  the part you can see; Export is pinned at the bottom and can no longer be
  pushed off-screen. The panel reads in workflow order (Edges, Bevel, Checks),
  with the result numbers next to Export. On narrow windows it becomes a bottom
  sheet.
- View and tool controls moved out of the inspector into a floating toolbar
  over the viewport: tool, undo and redo, original-versus-bevel, wireframe,
  shading, fit and help. "Show result" became an Original / Bevel switch.
- The permanent nine-item hint bar is a short legend that follows the active
  tool; the full list is in a shortcuts dialog (`?`). The separate status bar is
  gone, its numbers live in the inspector.
- "Clamp overlap" is now "Auto-limit width", with a description of what it does.
- Muted and subtle text colours were raised to meet WCAG AA contrast, and
  numbers use a thin space for grouping and a dot for decimals whatever the
  system locale is, so "2 180" is never read as 2.18.
- New bevel kernel (plan → sweeps and blends → boolean). Widths are limited by
  real geometry (wall thickness, gaps between walls) measured with BVH ray
  casts instead of by triangle shapes; a 0.1 mm sliver triangle no longer
  limits a 45 mm edge to 0.05 mm.
- Chains of beveled edges are built as one seamless sweep with mitred joints,
  and sweep trims only act near their own end, so a long curved chain is
  never cut by the plane at its other end.
- A selected edge that ends at a corner runs at full width into the end faces
  (the CAD result) instead of fading out; only a run that stops in the middle
  of a crease fades.
- Selection is a brush: a ring follows the cursor, hovered edges are
  highlighted in the colour of the action, `[` / `]` resize it, and it picks
  outside and/or inside feature edges only, with a BVH occlusion test.

### Added

- Reflex corners: two beveled rims that turn a corner over an unselected inside
  edge are carried round it on a circle (a revolved section, a horn torus), so
  the bevel's footprint is a quarter disc and the surface is smooth. They used
  to meet in a mitre, a sharp ridge with a pointed footprint.
- Partial corners: when only two outside edges of a corner are selected, the
  corner is blended and the rounding runs out along the unselected edge instead
  of ending in a ridge (and, on some corners, in a self-intersection).
- Select and Orbit tools. Dragging over the model used to paint edges, which
  left no way to rotate it except from empty background; now `R` / the toolbar
  switch to orbit, `S` back to select, and holding Space orbits temporarily.
- Undo and redo buttons, and Clear, All outside, All inside and `A` are now
  undoable (only brush strokes were before).
- Open button in the inspector and `Ctrl+O`; `Ctrl+S` exports. Export confirms
  with a notice naming the file and its size.
- Width and profile accept typed values (Enter commits, Esc reverts, arrow keys
  step); a typed width may exceed the slider's 3 mm range, up to 10 mm.
- The Checks section shows what the engine reported, which was dropped before:
  skipped or limited edges (with how to fix a limit), shells, unresolved holes,
  and what the importer repaired.
- Volume change against the original next to the result numbers, and the model
  size in the header.
- `C` compares original and bevel; `?` opens the shortcuts dialog.
- Welcome screen explains the three steps and that nothing leaves the machine;
  favicon; the window title follows the open file.
- Rolling-ball vertex blends at any fully beveled corner, for any number of
  faces and for inside corners, including irregular corners with an extra
  near-flat crease.
- Inside fillets between two beveled rims make the rim wrap around the fillet
  instead of leaving a sharp post.
- Irregularities shorter than the irregularity scale are bridged: the bevel
  runs across them.
- Repair step R8 flips away cap sliver triangles (a vertex lying on the
  opposite edge, such as a 1 µm step between two caps).
- A result with crossing triangles is retried with the arcs pulled in by 1e-4 mm and, if that is not enough, 2e-3 mm.
- Inspector: brush filter (all / outside / inside), brush size, select all
  outside or inside edges, clear.

- Bevel-band tint: triangles created by the cut solids are shaded light purple,
  so the fillet is distinguishable from the untouched surface.
- Wireframe toggle for the shaded model, in the toolbar and with `W`.
- Concave edges are beveled as additive rolling-ball fillets; their faces are
  tinted like cut bevels.

### Fixed

- Hairline steps inside a bevel are closed in the mesh. Where a corner's sphere
  meets the sweep beside it past a short facet (8-segment, 0.75 profile bevels on
  the hook tip showed a thin dark slit 0.3 mm long, a 40 µm wall), or a bevel
  meets the wall it ties into, the boolean left a wall of a few tens of microns
  between two surfaces. `bevel/stitch.ts` collapses the short edges of such thin
  triangles after the weld (never moving the part's own vertices, and dropped
  unless the result stays a valid solid of the same volume with no new crossings
  or inward-facing triangles). The viewer's thin-wall rule also reads the
  surface from the thick triangles around a wall, or from the slivers that face
  another way where there are none, so a long wall between strips of slivers is
  not its own reference.
- Inside fillets that run out through a wall at a slant (a groove cut across a
  block at 20° and 45°) no longer tear where they meet the rounded rims around them.
  At 20° the fix is removing an end clip (below); at 45° the corner was jagged for a
  second reason. The rim that rounds the fillet's arc on the wall was a chain of
  sweeps along the arc's planar facets, and where the groove is slanted the ball is
  not tangent to a facet at its edge but touches the surface a good way off, past the
  facet, so a facet's plane followed that far ran below the floor and dug a ledge
  (12 mm of steep creases at the 45° corner of the stress shapes). A fillet that
  leaves the face at 30° or more now gets a rolling-ball rim: the ball's path is the
  fillet profile's offset on the plane a radius under the face, and the cutter is the
  union of one convex block per step of that path (planes cut from a cube, the steps
  overlapping a hair, where trimmed to the same plane they left a membrane of the
  part), less the union of the ball's hulls (a loft of the ball's sections folds
  over itself where the path turns as tightly as the ball is big). The result is
  smooth, with a fifth to a half of the creases. Any defect in a result with such a
  rim (crossings, triangles facing inward, a rim that could not be built) makes the
  kernel redo it with the facet chain, valid if rough, so the rim cannot cost a
  valid result (it is also only used on parts of up to 12 000 triangles, past which those
  checks are not run). About a fifth of the attempts fall back. `npm run stress` counts
  the runs that keep the rolling-ball rim.
  An end clip added for those fillets (a plane through the wall's end line) cut
  the fillet short of the floor by a fifth of a millimetre and left a step the
  rims could not follow, a jagged gap with a loose fin; the fillet now runs out
  to the wall alone, as for a groove cut square, and the part's convex hull
  still keeps it from reaching outside the part. The stress harness gained the
  groove shapes (square, 20°, 45°) and a step corner.
- Over-wide bevels with Auto-limit off no longer cross themselves. A chain of
  edges turning by up to 45° (the turns that are built as one mitred sweep) is
  now limited where its inside would fold over itself whatever the Auto-limit
  setting (it was only done for turns under 20° and only with Auto-limit on): a
  width past a cylinder's radius sent the sweeps through each other. The
  narrower-width fallback also works with Auto-limit off now (it could not
  narrow the widths the planner itself held down, so it repeated the same
  failure), tries 0.2 of the width as a last step, and reports the width the
  widest edge got. The stress harness takes `WIDTHS=` to test widths of several
  times a shape's size: the raw kernel now fails 4 of 975 such runs (widths
  3-5 times the shape's size, all valid once narrowed) and none at up to twice.
- A bevel no longer ties into a curve cut into facets with a ledge. On the hook
  the tip's wall bends away by 8° after 0.47 mm, so a bevel wider than that
  ended on the first facet's plane a hair below the next facet, and its cutter
  stood there as a wall: a dark hairline the whole height of the part (22 µm
  wide at 0.85 mm, 49 µm at 2.65 mm, and the very thing the bevels are for:
  where they tie back in, no crease). The cutter's feet now lean along the face,
  20° away from the material and at most 0.06 radii high, so the cut ends in a
  point on the surface and the bevel meets it in a crease no steeper than its
  own facets. The hook's selection had 40 mm of such ledges at 0.5 mm and 350 mm
  at 0.85 mm (counted as edges where a bevel triangle meets an original one at
  more than 45°); it has none along the edges and about 1 mm at the corners.
  The wedge is a sliver the boolean occasionally cannot resolve (or splits off
  as a fragment of its own), so the first retry gives the lean up and so does a
  result with more shells than the part had (the ledge then stands as before,
  but the result is valid). The 700-run stress set fails in the same 10 cases
  as without the lean (1.4 %); one more it produced (a stray fragment on the
  twisted box) is the case the shell check retries.
  What is left at a corner where a blend meets the sweep beside it is the same
  step, 10–30 µm, from the blend's plane being the facet at the corner and the
  sweep's the facet a little farther on; the viewer shades it away (below), the
  geometry keeps it.
- The self-intersection gate no longer fails results over specks, and fixed a family
  of failures at high segment counts. A two-edge partial corner at 10–12 segments
  (a sphere facet 0.04 mm across against a sweep's chord) crossed itself by under a
  micron: the two surfaces overlapped in a few ten-thousandths of a square
  millimetre and the gate called it a fold, blocked export and, with the narrower
  fallback on, narrowed the whole bevel. A crossing now counts only when its
  smaller triangle is over 20 µm across, and a coplanar overlap only when it shares
  over 0.001 mm² (no slicer resolves less), and a small triangle (under 0.05 mm²)
  that stays within 30 µm of the other's plane is on the surface, not through it.
  Auto-limit on at 875 random runs with new seeds: 7 failures (all 8 at 12 segments
  with a partial corner) down to 0. The same also lets the hook keep its leaning
  feet at 1.2–1.6 mm, where a 27 µm poke at its far corner had made the retry give
  them up and the tip's ledge came back.
- A sweep that the corner walls and blends trim away entirely is no longer counted as
  one that could not be built ("1 edge sweep could not be built and was skipped",
  which also made the boolean run twice): cutting an empty solid again reports
  NonFiniteVertex. It contributes nothing, as it should.
- Material no longer appears outside the part. An inside fillet that runs out
  through a wall at a slant (a groove cut at 20° through a block) left a wedge over
  the floor beyond the end of the wall, up to the block's far side and past it.
  Material is only ever added inside the part's convex hull, so every fill is
  cut back to it (a plane through each face's end line, tried first, cut the fillet
  short at the front of a slanted groove; see below) (twisted boxes meeting in a crack of 37°: the fillet's 8 mm
  extension left a wedge 0.4 mm below the part). The stress harness now checks that
  nothing of a result lies outside the part's bounding box (`poke`); 2 625 random
  runs, mixed and sharp selections, Auto-limit on: 0 failures (18 and 4 pokes
  before, all on the twisted box).
- When the first attempt crosses itself and the leaning feet are the suspect, only
  the chains whose cutters are near the crossing give them up first (4 of 27 on the
  hook), and the rest of the bevel keeps its lean; then all of them, as before.
- The triangle BVH dropped part of itself: its node arrays were sized for leaves of
  four triangles, a median split leaves as few as two, and a typed array silently
  ignores writes past its end, so on 23 of the 35 test shapes the nodes past the
  limit had no bounds and rays missed the triangles under them. Every ray the
  planner casts (width limits from walls and gaps, the corner ball's fit) could
  miss a wall. The arrays
  are now sized for the worst case and a test checks every triangle is reachable.
- A result with triangles facing into the part (a membrane of a few microns left
  between two cutters or lying on a wall; the stress harness already counted
  them) is now a defect for the kernel too: it is retried like a crossing (without
  the leaning feet, with plain corner profiles, with the arcs pulled in) and, if
  it stays, reported as `bevel.insideFacing`, a warning that does not block
  export. The check uses the BVH and costs about 6 % of the exhaustive one
  (0.26 s against 4.5 s over 192 results), so it runs up to 20 000 triangles.
  Found on the hook with Auto-limit off at 1.5 mm and the notch's edges selected:
  the inside fillet there is tangent to an extended facet plane that floats 0.19 mm
  in the air past the notch's 0.5 mm facets, one sweep is invalid at every width
  from 0.7 mm, and a 31 µm skin was left on the wall. Auto-limit holds that edge to
  0.22 mm and the result is clean; with it off the kernel now says so. The retry
  cleared the octahedron at 20 mm (profile 0.75) that failed the same way: of 350
  stress runs 1 fails, from 2; the 700-run set is unchanged at 9.
- A tab at the corner where bevels meet is gone (hook tip at 2.4 mm: a flap 0.06 mm
  wide and 0.4 mm tall standing out of the bevel's tie-in, dark in the viewer).
  The cause was not the facets: when a corner's sphere reaches past the end of a
  short edge (the tip's first facet is 0.49 mm, the sphere reaches 0.79 mm at
  1.14 mm), the chain's sweep ran on over the next facet and was cut off at the
  node by the mitre plane against the corner's other rim, as at a plain mitred
  corner, instead of at the sphere's ring plane. Between the two planes the
  chain's lower arc was missing and its cut ended in a wall 56 µm deep. A chain
  whose first edges end inside a blend's reach is now trimmed at the ring plane
  too (up to eight edges, gentle turns only), and its profile eases to the
  sphere's circle from there. The tallest hairline wall on the hook's selection
  went from 90 µm to 21 µm at 2.4 mm and 50 µm to 13 µm at 0.85 mm; ledges
  longer than a millimetre are gone at every width (3.3 mm of them at 2.4 mm).
  The 700-run stress set fails in 9 cases, one fewer than before and none new.
- The viewer shades the hairline wall left where a corner's sphere meets the
  sweep beside it (10–60 µm, from the same facets) as part of the surfaces it
  joins. It is far too small to see as geometry but was shaded with its own flat
  normal and drew a dark line along the joint; a thin triangle whose normal is
  over 60° from the area-weighted surface around its corner takes that normal
  there (`src/viewport/creasedNormals.ts`).
- Corners where inside and outside bevels meet are smooth now in the common
  cases, not mitred (found by rendering a stepped part and a boss on a plate
  with every edge selected: the rounded vertical edge ran straight down into
  the floor fillets and left a rumpled notch there).
  - Two inside fillets round the foot of a block turn its corner on a revolved
    section (a horn torus), round the corner edge, or round its rounding when
    that edge is beveled too (circular profile). The axis sits a little behind
    the walls so the section never crosses it, and the fillet is added after
    the cuts, as the rounding of the corner edge would otherwise cut it back.
  - An inside fillet with only one of its two rims selected follows its arc
    and fades out along the other rim, like the run-out at a partial corner.
  - A run-out leaves two radii of its edge free when bevels start at the far end.
  - Of 520 random mixed selections, 387 had a mitred mixed corner before and
    146 have now; mixed selections fail in 0.2–0.6 % of runs. The whole
    stress set is at 0.8 % with Auto-limit on and 3.1 % with it off (1.4 % and
    below with the narrower-width fallback), from 5.5 % and 6.6 %.
- Asking for a wider bevel never makes an edge's bevel narrower. On the hook the
  tip took 1.14 mm at 2.00 mm and 0.53 mm at 2.05 mm (and some edges shrank
  between 0.5 and 0.6 mm), because each width limit had a threshold in the width
  asked for: the wedge exception switched off once the request passed L / k,
  the rays reached only 2·k·width, the corner ball-fit search started from the
  request, the second planning pass ran only when something narrowed, and the
  room two blends share along a short edge was split by the widths asked for
  (one end shrank as the other was asked for more), as was the ramp's iteration
  (it settled below its solution, lower the more a node was asked for). Each
  is now a function of the geometry alone, or a maximum over the radii allowed
  up to the request. A check over every stress shape and 40 widths each (91 000
  comparisons) found 767 drops; it finds none now.
- No step where a corner blend meets the next facet past a short one. The hook
  tip's 69° corner is followed by a 0.49 mm facet and then a longer one that
  turns 8° the other way; at 2 mm and more (Auto-limit off) the corner's sphere
  reached 1 mm past the short facet and ended against the next facet's sweep in
  a 0.18 mm step, a dark ledge across the bevel. The sphere and the sweep are
  the surfaces of two different facets, and they differ by about the overshoot
  times the sine of the turn. The corner's radius is now capped so that stays
  under 0.06 mm (`STEP_TOLERANCE`): 1.21 mm instead of 2.2 at that corner, the
  rest of the rim ramps up from there. The cap depends on the geometry only, so
  it keeps widths monotone, and it applies with Auto-limit off too. Tried and
  dropped: adding the next facet's plane to the corner (it is a concave kink, so
  the ball cannot follow it), starting the next sweep at the sphere's ring plane
  (a crack at moderate widths), a slower ramp over the overshoot (no effect).
- Sweeps and corner blends meet vertex to vertex on any dihedral. The arc of a
  sweep was spaced evenly in angle, the blend's sphere in the bend of a quarter
  circle; they agree at 90° only, and on the hook tip's 111° wedge the vertices
  were up to 0.07 radii apart, which left slivers and a hairline along the
  ring where the corner dome meets the edge. Near-duplicate vertices (2–50 µm
  apart) on the hook fell from 348 to 222.
- Non-circular profiles meet corner blends smoothly. The blend is a sphere, so
  a boxy (or chamfer-ish) sweep ended against it in a step, a dome with the
  edges running off it. The sweep's section now eases back to the circle over
  one radius next to a blend (`Ease`, `EASE_RADII`). Found by rendering a cube
  at profile 1 and a stepped part at 0.75. The easing asks more of the boolean
  (stress failures at profiles 0.25 and 0.75 went from 0–0.6 % to 2–3 %), so
  the first retry of a failing result drops it and gives the old step back,
  which brings the rate down to where it was.
- Foot fillets round a beveled corner edge also at profiles above 0.5 (found
  rendering the stepped part at 0.75: the mitre cut the fillets back).
- The overlap of two solids that meet on a mitre plane is 1 % of the radius, at
  least 6 µm (it was 5 %): the larger one showed as a thin slit along the mitre
  of two fillets at a block's corner.
- A result that still crosses itself after the retries is tried again with the
  whole bevel narrower (97, 60, 40 %, then a try between the last two), and
  says so, instead of being export-blocked. The attempts skip the retries and
  stop when they would take the bevel past 2.5 s (a 17 000-triangle model
  failing would otherwise take 20 s). This rescued about 60 % of the failures
  in 2100 random runs; `npm run stress` measures the kernel without it
  (`NARROWING=on` keeps it).
- Mixed inside/outside selections and the boxy profile fail far less often.
  Outside and inside bevels together failed in 11 % of stress runs (520 mixed
  selections); now 0.6 % (780 runs on fresh seeds), and the whole stress set
  went from 5.3 % to 0.8 % (2.0 % on fresh seeds, mostly faceted spheres, tori
  and cylinders). Causes:
  - The boxy profile (above 0.5) pushed the arc away from its chord, which on a
    sharp wedge (dihedral above ~110°) carried it out through the faces and
    folded the cutter's own section over itself (28 of 1120 sections). It now
    moves the arc part of the way (70 % at profile 1) toward the sharp corner.
  - Two separate cutters that met exactly on a mitre plane (a rim and the arc
    round an inside fillet; two fills round a block's foot) left a membrane of
    base material there. They now reach 5 % of the radius past it.
  - A chamfer-profile arc round an inside fillet is one chord, not several
    that touch end to end.
  - An inside fillet that ends against a wall with material behind it reaches a
    hair into it; its end face was coplanar with the wall and left a skin.
- Vertex blends and edge sweeps no longer overlap. The blend carried ~2.5 radii
  of edge strip and its sphere was laid out along the world axes while every
  sweep lays its arc along its own faces, so each corner left a seam of sliver
  triangles and flaps, and a model that was not axis-aligned got up to five
  times the triangles. Each sweep now ends where the ball leaves its cylinder,
  the blend owns only the corner cell, and the sphere is bent onto the corner's
  face normals so the surfaces meet vertex to vertex; the blend's outer slab
  also reaches as far past the faces as the sweeps' band. A turned cube went
  from ~1 500 triangles (hundreds of slivers) to ~560.
- Raising the width could leave base surface uncut inside the bevel band, with a
  grey triangle poking through it, where a rim chain curls back on itself (the
  hook's rounded end). A chain's end trims acted in a cube that grows with the
  width, so at ~2 mm the far end's trim plane reached the chain's head and
  deleted cutter there. They now act only in a tube along the chain's first
  edges.
- A flat triangle reached out to the original corner at the end of a bevel that
  runs out through a wall (the end of the hook's rim). The cutter ended exactly
  in the wall's plane, the boolean treated the two faces as coplanar and kept a
  skin of the wall across the groove's end. A cutter whose edge leaves through a
  wall now overshoots it by 0.01 mm (at most 2 % of the radius); a wall the edge
  ends against, with material behind it, is still met exactly.
- A corner whose neighbouring edge ramps up under Auto-limit showed a flat step
  across the corner (the hook's left end at 2 mm): the sweep was cut at the
  blend's ring plane with the radius the ramp had reached by then, larger than
  the blend's. The sweep now starts at that plane with the blend's own radius.
- The blend at an acute corner (the hook's tip) left uncut strips of wall beside
  its dome, which stood up as grey pillars. Its cutter now covers the whole
  corner cell and is bounded by the ring planes, not by a slab.
- The hook's tip took only 0.35–0.75 mm of a 2 mm bevel. Auto-limit measured
  each face as far as its first triangle edge, so a curve cut into facets (the
  hook's outer rim, 2 mm wide per facet) looked a few tenths of a mm wide, and
  the stations beside an acute corner saw a face narrowing to a point. A face is
  now measured along the surface across creases under 20°, and a station that
  sees a wedge opening up away from its corner is dropped. The tip now keeps
  1.14 mm, level with the arms (1.34 mm).
- The clamp's radius ramp no longer starts inside a corner blend: a sweep met
  its blend at a different radius and the corner showed a notch. The plan is
  made twice; the second pass ramps from the blends' ring planes, and a corner
  whose rolling ball would not fit inside the part (a tetrahedron's tip at
  twice its inscribed radius) is limited to what fits.
- A circle cut into facets (a cylinder's rim, a hole) was built as an open
  chain with its two ends trimmed against each other, and above ~1 mm the long
  extension stubs cut most of the cutter away: a 4 mm bevel on a 10 mm cylinder
  removed 0.2 mm³ instead of 430. Closed chains are now built as a closed loft
  with no ends, and cost the same triangles at any width.
- Three or more selected edges meeting at a corner that also has an unselected
  edge (four of a pentagonal pyramid's five apex edges) were mitred against
  each other and crossed at the tip; they now meet in a corner blend with a
  run-out along the unselected edge.
- The blend at the tip of a sharp spike (8 mm base, 40 mm tall) was never
  built: its rolling ball sits seven radii below the tip, outside the search
  box. The box now grows until it holds the apex.
- A reflex-corner wrap between rims of different dihedral twisted its last
  band across itself; such corners are mitred as before.
- A cutter that is not a valid solid (a trim at a degenerate angle left
  non-finite vertices) failed the whole boolean and returned no mesh. It is
  left out and the boolean redone.
- Memory: the kernel kept every cutter, hull and trim alive until the garbage
  collector ran, which it does not do while the WASM heap fills. A run of heavy
  previews (12 segments on a faceted sphere) ended in "The mesh could not be
  converted to a solid". Temporaries are freed as soon as they are spent.
- Corner spheres reach 48 segments instead of 32, so 12-segment arcs have
  matching sphere facets.
- Nodes joined by a short edge (under 2 % of the part and three radii) share
  one radius: two small blends of slightly different size side by side crossed
  in the hook's stem-corner cluster.
- A failed import no longer renames the open model to the file that failed and
  no longer wipes its preview; the document, selection and result stay as they
  were and only the error is shown.
- Switching shading no longer re-runs the bevel job: `smoothing` is display
  only, but the live preview depended on the whole parameter object.
- The Export button no longer spins during every live preview; it only shows
  progress while exporting.
- The hint bar overlapped the inspector at 1440 px wide, and the inspector
  clipped Export below the fold on a 900 px tall window.
- The browser console logged a 404 for the missing favicon.
- The outer rim of the reference hook is beveled continuously through the
  plate corner, and the three-way corner is round instead of thinning to a
  point.
- Inside (concave) bevels keep their full width.
- Two beveled rims meeting at an inside corner are mitred cleanly; they used
  to be cut flat at each other's wall, leaving a notch and a spike.
- An imported model shows its beveled preview right away instead of waiting
  for the first parameter or selection change.
- Selected edge chains are beveled continuously: short segments are no longer
  dropped, and joints keep their full radius instead of tapering into gaps.
- Sweeps at a chain joint are extended by the miter length, so two 90° bevels
  meet at an object corner instead of leaving a sharp ridge.
- Cut-solid side walls are inset by 1e-3 mm so the boolean never sees them
  coplanar with the base faces.
- Corrections for the reference model's 0.02 mm sliver wall: the repair
  pipeline collapses sliver faces, so the bend-to-plate junction is a real edge
  and is beveled instead of being skipped as a narrow knife edge.
- A smooth chain of short segments shares one clamped width, so per-edge sweep
  caps no longer scallop the band at large widths.
- Knife-edge fillets fade over their own footprint at cap faces instead of
  ending in a 90° side wall (the notch step on the reference hook).
- The boolean result is welded at 1e-3 mm, and sub-weld contacts are tested as
  coplanar rather than reported as crossings, so the all-convex hook selection
  is exportable.

### Added (tooling)

- `npm run stress` (`tools/stress.ts`): random selections, widths, segment
  counts and profiles on ~35 shapes plus the hook, checked for watertightness,
  crossing triangles, inverted faces and volume gain; failing cases are written
  out with everything needed to replay them. With Auto-limit on, failures went
  from 13 % to under 6 % of runs while it was built.

### Known issues

- Some mixed corners are still mitred (the Inspector says so): a convex edge
  with an inside fillet that has an unselected inside neighbour, a fillet round
  a beveled corner edge at a chamfer-like profile (below 0.5), a short corner
  edge (under 2.5 radii), and two rims of different dihedral over an unselected
  inside edge. They are valid in nearly every case. With every edge selected,
  the stress shapes have none left apart from the torus's tessellation creases.
- Faceted surfaces (a 16-sided cylinder, a 12-segment sphere, a torus) with the
  shallow creases between facets selected still fail now and then at 8–12
  segments; with only the rims selected they do not. Fewer arc segments on a
  shallow crease was tried and did not help, so the cause is not the spacing
  of the points. The narrower-width fallback rescues some.
- The hook tip at 2 segments and width 1.5+ crosses itself where the rounding
  grazes the crease beside the wedge; the fallback gives 1.10 mm instead of 1.14.
- The convex wrap's cutter crosses itself near its axis (the section reaches
  past the wall); the boolean copes. Moving its axis the way the fillet wrap's
  is made the stress runs worse (2.4 % against 0.4 % failing).
- Where a bevel ends against a wall with material behind it (the hook's rim
  against the stem), the end of the groove is a flat face in the wall's plane,
  tinted like a bevel.

## [0.1.0] — 2026-11-15

First working release.

### Added

- STL import (binary and ASCII) with vertex welding, winding repair, hole
  filling and shell cleanup.
- Canonical edge table with dihedral angle, convexity, per-edge width clamp and
  automatic candidate detection.
- Click, paint and erase selection with undo/redo, select-all and view refit.
- Rolling-ball bevel kernel with cut solids and a Manifold WASM boolean; live
  preview in a dedicated worker with request coalescing and document epochs.
- Width, segments and profile controls with clamped-edge warnings, watertight
  validation and blocked export on failure.
- Binary STL export preserving units and origin.
- Tauri v2 desktop build with NSIS installer and a strict content security
  policy.
- Acceptance harness against the hand-made Blender reference, plus a
  1 M-triangle benchmark and browser checks.
- MIT license, CI workflow and contributor documentation.

### Known issues

- Beveling all convex edges can self-intersect at the tight plate corners of
  the reference hook; the result is detected, flagged and export-blocked until
  the clamp is chain-consistent.
- Loop/ring and silhouette-sweep selection are not implemented.
- Pointer picking on million-triangle meshes is linear and slow.
- Concave edges are rejected by design.

[0.10.1]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.10.1
[0.10.0]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.10.0
[0.9.2]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.9.2
[0.9.1]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.9.1
[0.9.0]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.9.0
[0.1.0]: https://github.com/Quad-Plex/bevel-studio/releases/tag/v0.1.0
