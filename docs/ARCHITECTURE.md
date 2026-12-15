# Architecture

Bevel Studio is a static web app that also ships as a Tauri desktop build. The
geometry engine is plain TypeScript with no DOM, React or three.js imports, so
the same code runs in a worker, in Node tools and in tests.

## Execution contexts

| Context | Owns | Never does |
|---|---|---|
| Main thread (`src/app`, `src/panels`, `src/state`, `src/viewport`) | UI state, three.js scene, pointer picking, preview scheduling | Geometry maths |
| Worker (`src/engine/worker.ts`) | The repaired source mesh, the kernel's cached solids for it, the last bevel result, the session epoch | Rendering, UI state |
| WASM (`manifold-3d`) | Solid booleans for the rolling-ball cut | File I/O, topology |

The main thread holds render copies only. Every message carries an `id`;
`preview` and `export` also carry the document `epoch`, which is incremented on
each import. A job whose epoch no longer matches is answered with
`error { code: 'superseded' }` instead of being applied to a different document.

## Import

1. `src/engine/io/stl.ts` detects binary or ASCII STL, rejects ZIP/3MF by
   signature, parses millimetres and welds vertices at 1e-4 mm.
2. `src/engine/repair/` fixes winding, drops duplicate and degenerate faces (a face that comes
   back wound the other way cancels the one kept: an internal wall between two bodies),
   pulls bodies that share an edge apart into shells of their own (`sheets.ts`; where the
   two bodies are one surface, two blocks of a checkerboard of heights joined by the lower
   ones, the edge becomes two that share one end and have a vertex each at the other, wherever
   the fan of triangles round that end falls in two), joins
   T-junctions (a vertex lying on a neighbouring triangle's edge splits that triangle) and
   closes holes of up to 64 edges (`holes.ts`) *before* it splits the bow-tie vertices that
   are left, so a hole that pinches at a vertex is one vertex and not two at one place. A walk
   along a hole's edge is cut into simple loops where it passes a vertex twice. Each loop is
   closed with the first of several caps that crosses nothing (`holeFill.ts`: the
   triangulation that bends least away from the surface round the hole, every fold spread
   thin and the folds few and flat, then a fan to the centroid), and nests the closed
   shells (`nesting.ts`) before turning any inside-out one, since the wall of a cavity is
   wound inward too and stays, and removes tiny shells. It also collapses tessellation
   slivers (R1b): a triangle under 0.05 mm in altitude with an edge under 0.05 mm is merged
   away only when it is needle-thin (longest edge at least 100 times its altitude) and long
   enough to be a wall or stray needle (at least 0.5 mm). The thresholds sit at the measured
   boundary, not in a clean gap: in the leg fixture, among candidates at least 0.5 mm long,
   preserved aspects go up to 99.67:1 and collapsed ones begin at 100.34:1. In the leg
   fixture's candidate pass (before collapse), short preserved candidates under the length
   floor go up to 0.4999 mm; the needle-thin ones among them (aspect ≥100:1) reach
   8 945:1 and 0.4994 mm, and the extreme strip (8 945:1) is 0.326 mm long at
   (-8.98, -19.89, 13.98), outside the plug-lip region. The dense plug-lip rim
   strips themselves are under 0.3 mm (longest 0.291 mm) and reach 373:1. The reference
   hook's collapsed walls start at 2.272 mm and 101.9:1 (its 35 mm wall 0.021 mm wide is
   about 1 640:1). Only long needles meeting both limits collapse: short or moderately thin
   knife walls and micro parts are deliberately preserved for a faithful import, even where
   the old uncapped collapse merged them. A result that is still open, or lost three shells as
   debris, is repaired again, first without the sliver collapse (needle-thin slit walls
   under 0.05 mm that R1b still collapses are not slivers) and then with a looser weld
   (1e-3, 3e-3, 1e-2 mm, at most 0.03 % of the diagonal): corners that belong together but
   differ by more than 1e-4 mm leave a crack at every seam. The worker then asks the kernel
   to merge shells that overlap or touch (`mergeShells`: one Manifold union, only when the
   shells' boxes meet and the union differs from the parts) and repairs the union again.
3. `src/engine/topo/` builds the canonical edge table: vertex pair, dihedral
   angle, convexity, flags and per-edge `maxWidth` (half the nearest other edge's midpoint
   distance, bounded by the incident edges; an edge between coplanar faces, the diagonal of a
   triangulated face, is no obstacle: its midpoint 0.12 mm from a rim edge held that edge to a
   tenth of its neighbours' width and notched the bevel). Dense tessellated rims are still
   limited by that local rule: on the leg fixture's 480-edge convex plug-lip rim loop `maxWidth`
   ranges 0.0029 / 0.0169 / 0.0889 mm (min / median / max), so a 0.2 mm bevel with Auto-limit
   on clamps to 0.0071–0.0608 mm (median 0.0137 mm, volume change 0.010 mm³) and returns
   NoError (watertight, manifold, one shell, all applied widths positive); with Auto-limit
   off the planner still limits it to 0.0791 mm (volume change 0.084 mm³), likewise. Both
   results exceed `CHECK_MAX_TRIANGLES` (93 034 triangles with Auto-limit on, 91 202 off), so
   the in-editor crossing check is deferred: `crossingsChecked` is false,
   `bevel.crossingsDeferred` is warned and `selfIntersections` reads 0 only by convention.
   Counting crossings gives 376 pairs with Auto-limit on and 378 off; the fixture itself
   already crosses before the bevel (raw source 383 pairs, repaired source 376, so import
   does not create them). `inheritedCrossings.ts` locates each source crossing by its actual
   triangle intersection segment or coplanar overlap polygon on a grid, and keeps a result
   when every result crossing lies on or next to those source regions: the result is exported
   with a warning instead of being blocked. A crossing the bevel adds away from the source
   regions still blocks; the one-cell tolerance is a heuristic for slightly different
   triangulation. Smoothing such a dense rim therefore needs Auto-limit off (or
   a coarser mesh); the half-local-edge and midpoint terms of `maxWidth`, not the R1b
   collapse, cause the conservative clamp.
4. The worker keeps the source mesh, then posts render arrays and the edge
   table as transferable buffers (the table is the main thread's from here on;
   the worker never reads it again). It copies every buffer before transferring,
   so its own data is never detached. When a new file replaces the open one, the
   kernel's cache for the old mesh (its base solid and hull, which live in WASM
   memory the garbage collector cannot see) is released first (`releaseMesh`).

## Preview and export

`EngineClient` allows one geometry job at a time. A burst of slider changes
collapses to the newest request (`queued`), because `bevelMesh` is synchronous
inside the worker and cannot be preempted. Preview and export both go through the
same `bevelMesh` call with the app's parameters; the worker remembers the last
result (`resultCache.ts`: same document, same edges, same width, segments,
profile and Auto-limit), so exporting what the preview just showed writes that very
mesh instead of running the kernel again (a second run of a heavy bevel can come
out different, since the kernel's narrower retries are given a time budget).

Export is gated in the worker, not only in the UI: a result that is not watertight,
has a zero-area triangle, or whose triangles the bevel made cross is refused there
(`exportGate.ts`), whatever the main thread believed about the preview it was showing. Crossings are
split by their actual intersection regions into the input mesh's existing pairs and pairs
the bevel added (with one grid-cell of tolerance for retriangulation): the former are kept
with a warning, the latter refuse the write. A result above `CHECK_MAX_TRIANGLES`
(20 000) is not counted for crossings while it is edited (`crossingsChecked` is false,
and the Checks section says so); the worker classifies them before it writes, with a
grid broad phase that costs about what the triangles do (a million of them take a few
seconds). Only then is the result serialised to binary STL. The desktop shell asks the system where to save it
(`save_stl` in `src-tauri/src/lib.rs`; the bytes go over IPC as a raw body, not
JSON); the web build downloads it.

A worker that crashes or stays silent for `timeoutMs` (the geometry is synchronous
and cannot be interrupted) is replaced by `EngineClient`, which keeps a copy of the
open file's bytes and imports them into the new worker, then tells the app
(`onRestart`) to ask for its preview again. A file the new worker cannot take
either is given up (`lost`), not retried.

`bevelMesh` runs in three steps:

1. **Plan** (`bevel/plan.ts`, no WASM). Vertices joined by sharp edges shorter
   than the irregularity scale (0.2 × width, at most 0.1 mm) become one node,
   so a sliver step reads as a single corner. With Auto-limit each selected
   edge gets a width limit from short BVH ray casts along its faces
   (`bevel/bvh.ts`, `geometricLimit`): a bevel may run at most halfway across
   either face, measured along the surface (a ray that meets a triangle within
   20° of the face's normal carries on in that triangle's plane, so a curve cut
   into facets is one face) and not counting a face that only narrows to one of
   the edge's own corners (a wedge: the stations beside the corner are dropped
   when the stations farther away see a much larger extent). Node widths are
   the minimum of their edges, then limited further by the radius at which each
   convex corner's rolling ball still fits inside the part (`ballFitRadius`),
   by how far a gently turning chain's mitred sections can shift
   (`JOINT_SHIFT`), and by short edges, whose end nodes share one radius. They
   ramp along the selection graph, but a vertex blend owns the stretch of each
   edge up to its ring plane at a fixed radius, so the ramp only starts there:
   the plan is made twice (whenever there is a blend), the first pass finding
   where the blends reach and which corners are capped, the second ramping and
   capping from that. One rule holds throughout: the width an edge gets never
   falls when a wider one is asked for. So no limit may have a threshold in the
   request (the rays reach the part's diagonal, the ball fit scans from the
   smallest radius to the first that fails, the wedge exception is a maximum over
   the radii it covers) and the relaxation uses closed forms, not iterations from
   the request (`kernel.test.ts` checks it on the hook and three polyhedra). Every
   sweep end is either *joined* (it runs past the node and is trimmed by the
   miter plane against each other selected edge there, and by the planes of
   other features' faces, a wall the edge leaves through overshot by 0.01 mm so
   the cutter is never coplanar with it) or *faded* (the selected run stops in
   the middle of a crease). Nodes whose features are all selected and of one
   kind get a rolling-ball vertex blend, as do corners with three or more
   selected outside edges beside unselected ones (the unselected edges get a
   run-out); an inside fillet between two beveled rims gets a rim chain along its
   arc (sweeps along the arc's facets), or, where the fillet runs out through the
   face at a slant of 30° or more, a rolling-ball rim (`canalCutter` in
   `sweep.ts`): the ball touches the fillet well past the facet the edge is on, so
   a facet's plane would dig into the floor. The ball's path is the offset of the
   fillet's profile on the plane a radius under the face; the cutter is the
   union of one convex block per step of the path (planes cut from a cube, the
   steps overlapping a hair), less the union of the ball's hulls. Whenever a result
   with such a rim has a defect the kernel makes it again with the facet chain. A blend and its sweeps meet in a butt joint: each sweep ends on the
   plane through the ball centre perpendicular to its edge (`blendFrame`), and
   the blend is cut to the cell on the node's side of those planes, so the two
   never overlap. The ball centres at a corner are the cone K of the face planes moved in by
   the radius. Where those planes meet in one point every edge's ring plane goes through it;
   where they do not (a cuboctahedron's alternating squares and triangles, a bipyramid's apex)
   K has a ridge between two vertices and each edge's line of centres ends at the one that lies
   on both of its faces (`BlendFrame.rings`, read with `ringAlong`). The ring plane can lie
   behind the node, when a face slants away from the edge (the 90° edge of a truncated cube
   ends on the triangle that cuts its corner off, 0.27 radii short of the ball); the sweep then
   runs on past the node to it and is trimmed there, and was mitre-joined at the node before,
   which left a thorn of the corner at every vertex. That is done only at a corner of three or
   more selected edges none of which carries on the line of this one (`COS_CONTINUE`): where a
   rim steps on through the node, the extension runs along the path of the next sweep. A K
   vertex more than four radii from the apex (`RING_VERTEX_REACH`: nearly parallel faces, the
   facets of a twisted bar) is not a ridge end and gives no ring point. When the ring plane lies past the end of a short edge (a facet
   of a curve) the chain's sweeps are trimmed at that plane all the same, on a
   later edge of the chain; mitre-trimmed at the node, the chain's lower arc was
   missing between the two planes and its tie-in ended in a flap. Where the clamp has ramped the radius by that plane, the sweep
   starts there at the blend's own radius instead of being cut. Where three or more outside and three or more inside edges meet (the inner vertices of
   a stella octangula), the inside fillets fade out before the vertex: each is cut off 2 radii short of it
   (`SADDLE_BACK`, at most 0.4 of the edge, `SADDLE_REACH`) and its radius grows from nothing back to the full
   one over 2 more (`SADDLE_FADE`). The outside cuts are subtracted last and bit the fillets there into slits and
   blades 0.08 mm thick, and a flat end left blocks the size of the fillet standing against the rounded rim.
   The setback is capped, not dropped, for an edge short against its radius: where it was dropped the slits came
   back as thorns along the ridges (a field of pits 5 mm across at a radius of 0.8 mm). Nothing here rounds such
   a vertex as the ball would (the Minkowski operations of Manifold take seconds and 70 000 triangles on a
   24-triangle part). Two more corner
   cases are planned here. A *wrap*: two outside rims of the same dihedral that
   turn a corner over an unselected inside edge end on the plane through the
   node and a revolved section (`buildWrap`) carries the bevel round the corner
   on a circle (rims of different dihedral stay mitred). The same wrap, as an
   added fillet, carries two inside fillets round the foot of a block's outside
   corner: about the corner edge, or about its rounding when that edge is
   beveled too (profiles from 0.5 up), with the axis moved in behind the walls
   so the section never crosses it. Such a wrap is added after the cuts, since
   the rounding of the corner edge would otherwise cut it back. An inside fillet
   with only one of its two rims selected follows its arc and fades out along
   the other rim, like the run-out below. A *run-out*: when only
   some outside edges of a corner are selected, the corner is blended and each
   unselected outside edge there gets a short sweep that fades to nothing
   (`RUN_OUT` radii). With a non-circular profile a sweep's section eases back
   to the circle over `EASE_RADII` radii next to a blend (`Ease` in sweep.ts),
   because the blend is a sphere and a boxy or chamfer section would meet it in
   a step. A chain that closes on itself (a circle cut into facets)
   is marked closed.
2. **Build** (`bevel/sweep.ts`). Linked sweeps become one seamless chain solid
   with mitred rings, a closed chain a closed loft with no ends to trim; each
   section carries a band past the face planes that sweeps away irregularities
   and keeps the boolean off coplanar faces. The band's feet lean along the face
   (20° away from the material, at most 0.06 radii high) instead of standing
   perpendicular to it: where the surface a little beyond the tangent point rises
   above the face's plane, which it does at every concave kink of a curve cut
   into facets, a perpendicular foot ended in a wall of that height, a ledge the
   whole length of the bevel; a leaning one cuts a wedge that ends in a point on
   the surface. Vertex blends are `region − (K ⊕
   ball)` with the convex polytopes built by plane enumeration and hulls (the
   search box grows until it holds the apex of a sharp spike); the ball's facets
   are bent onto three of the corner's face normals so its great circles are those sweeps'
   arc circles and the two surfaces meet vertex to vertex; at a corner of more faces the
   tangent point of every face and the arc of every edge at its ring plane are added to the
   hull as they are (all are points of K ⊕ ball), or the fourth face's tangent point and the
   arcs outside the three fell between the sphere's vertices, a ledge a tenth of a radius wide
   at 4 segments. A chain end's trim
   planes act only inside a tube that follows the chain's first edges from that
   end (`endRegion`), never in a cube around the node: the tube is no wider than the
   room the chain leaves itself where it doubles back (a slot's two inner edges, joined
   by the rim of the fillet in its root, are one chain whose far leg lies beside the
   end) and stops following the chain once it has turned 50° from the end edge, so a
   plane made for one edge's end never cuts the leg that runs back along the other side
   of a corner. An inside fillet's
   rim arc is given to each of its corners as long as the rim edge between two of them keeps a
   tenth of a radius (`RIM_LEFT`): a slot barely wider than two bevels used to get an arc at
   one corner and a mitre at the other, and the mitred one left a pimple of the fillet.
3. **Boolean** (`bevel/kernel.ts`). Inside fillets (cut back to the part's convex
   hull first, since material is only ever added inside it; where one runs out
   through a wall, at a slant or not, only that wall ends it, so it meets the rims
   around it flush) are unioned with the base,
   outside cuts are unioned and subtracted; a cutter that is not a valid solid
   is left out and the boolean redone. Temporaries are freed as soon as they are
   spent, since the garbage collector cannot see the WASM heap filling. The
   result is cleaned, welded and validated (a cavity's wall is a shell of negative
   volume: the shells of a result are never united, or a hollow part's void would go; a shell
   the part did not have, recognised by its volume against the source's shells, and holding
   under a tenth of the cube of the width asked for, is a loose fragment the cuts left floating
   and is dropped, `LOOSE_FRAGMENT`);
   when it is not watertight or has
   crossing triangles (specks under 20 µm, and slivers lying within 30 µm of
   the surface they cross, are not counted), or triangles facing into the part (a thin
   membrane; counted with the BVH), the kernel retries without the leaning feet on the
   chains near the crossing, then on all, then with
   plain corner profiles, then with the arcs pulled in by 1e-4 mm and 2e-3 mm,
   keeping the best result. A result that still fails is
   reported, and the Inspector blocks export. After the weld, `bevel/stitch.ts`
   closes the hairline steps where two cutters' surfaces meet a few tens of
   microns apart (a corner's sphere beside the sweep past a short facet, a bevel
   against the wall it ties into): it collapses the short edges of the thin
   triangles standing in a fold, so nothing moves by more than half the step
   (at most 2 % of the width), the part's own vertices never move, and the
   stitched mesh is dropped unless it is still a valid solid of the same volume
   with no more crossings or inward-facing triangles than before. Each mesh's crossings and
   inward-facing triangles are counted once and handed on to the attempt. Last, `bevel/slivers.ts`
   takes out the sliver triangles the cuts leave (three corners all but in a line, under
   a micron tall): the long edge of each is flipped where that leaves two sound triangles over
   the same four corners, and the short edge of a needle is collapsed, on the same terms; a triangle
   of no area is merged with the two beside it when its middle corner has only those (exact), and
   as a last resort its middle corner is moved a few nanometres to a tenth of a micrometre (a tenth
   of a hundred-millionth of a cubic millimetre). Its limits shrink with a bevel narrower than 0.05 mm, whose own strip is as
   thin as the slivers; the whole cleanup is tried first, then without the collapses, then with
   only the merges and the nudges (a flip across a warped quad changes the surface a little), and
   results of up to 250 000 triangles are at least searched for triangles of no area.
   Shells the cuts leave that the part did not have are dropped when smaller than a tenth of
   the cube of the width (see above); a shell that is closed is judged by its own triangles
   only when its triangles are tested for facing into the part, so a body resting on it (a rod
   on a plate) does not count, and a triangle counts only if the test is wrong 2 µm and 0.2 µm in
   front of it (a crevice thinner than the first is not a defect) and no other surface lies within
   25 µm of it, in front through the solid or behind (a skin or crevice with no volume, left where two
   bevels all but coincide). A result that crosses itself
   is then made again with only the edges near the crossings capped (up to four rounds, each
   a little tighter, counted from when it starts and at most four seconds), which is part of the
   kernel and not turned off by `narrowing: false`; the rest of the bevel keeps its width. Two
   convex edges that meet at 5° (a rod's end rim leaving the plate edge it is sunk into) make
   strips that overlap for millimetres, and the boolean leaves slivers there. If the result
   (even so) still crosses itself, the whole bevel is retried at 0.97, 0.6,
   0.4 and 0.2 of the width, with the width each edge got scaled too (also with
   Auto-limit off, whose planner limits, such as a chain's inside folding over, are
   the ones being narrowed).

`npm run stress` (`tools/stress.ts`) runs random selections, widths, segments
and profiles over 38 shapes and the hook and reports every result that is not
watertight, crosses itself or has inverted faces, with the case to replay.
`npm run hostile` (`tools/hostile.ts`) is the other half: shapes the stress set
does not have (hairpin slots, combs, fine tessellation, thin walls, knife edges,
tiny steps, far-from-origin and micro parts) and damaged variants of simple parts
(holes, T-junctions, noise between corners, inside-out, overlapping and nested
shells, `nan`), taken through the app's own import path and scored on what the export
gate cannot see: geometry changed far from the selection, geometry missing,
creases off the surface, slivers, thin sheets (area with under a fifth of the width of solid behind it,
beyond what the source had: the fins and thorns a watertight, crossing-free result can still carry) and removed
volume that falls as the width grows.

## Reference acceptance

`npm run acceptance` bevels `public/fixtures/hook-base.stl` with the same kernel
the app uses and compares the result with a model that was made by hand in Blender:

| | triangles | volume (mm³) | bbox (mm) |
|---|---|---|---|
| source (after repair) | 126 | 12 871.35 | 47.88 × 62.15 × 35.00 |
| hand-made reference | 654 | 12 788.47 | 47.88 × 61.87 × 35.00 |
| **all convex edges** | 1 378 | **12 828.21** (+0.31 %) | **47.88 × 61.92 × 35.00** |

At a 0.5 mm width every edge keeps the full width; the tool lands within 0.4 % of
the hand-made reference volume and 0.1 mm on the bounding box. The command asserts
volume, bounding box, shell count, a triangle window, watertightness and zero
self-intersections, and fails when the shape drifts.

## Invariants

- **One canonical edge enumeration.** Analyzer and kernel must produce the same
  edge ids for the same mesh; a repair pass always runs before topology.
- **Engine purity.** `src/engine/**` has no three.js, DOM or React imports.
- **Deterministic output.** Same mesh and parameters produce the same mesh.
- **No silent bad geometry.** A non-watertight result is reported and cannot be
  exported.
- **Transfers are copies.** Buffers handed to `postMessage` are copies, never
  the worker's only copy.
- **Bounded UI work.** No O(n) pass over the full mesh per frame. The brush
  projects only feature edges, allocating nothing per edge, and tests occlusion
  against a BVH of the source mesh. Loop select walks a `LoopIndex` built once per
  table and filter, reuses its scratch buffer and caches the last loop and
  add/remove split, so moving along a rim neither scans the mesh nor re-uploads
  an unchanged hover. Highlighted edges share geometry between their solid
  depth-tested pass and their dotted occluded pass. The work that grows with the model and used
  to stop the page (that BVH, and the smooth-by-angle normals of every mesh
  shown, per preview) is done by the viewport's own worker (`meshWorker.ts`) above
  20 000 triangles; while a large part's BVH is still being built the brush shows
  nothing. Above 300 000 triangles the viewport skips creased normals and shades
  flat, since the facets are smaller than a pixel.

## Module map

| Path | Responsibility |
|---|---|
| `src/engine/io/stl.ts` | Parse, weld, STL serialisation |
| `src/engine/repair/` | Mesh repair pipeline: `repair.ts` (the steps), `holes.ts` / `holeFill.ts` (hole caps), `sheets.ts` (bodies that share an edge), `nesting.ts` (cavities) |
| `src/engine/topo/` | Canonical edges (`edgeIndex.ts` is the typed hash both topology builders number them with), union-find, metadata |
| `src/engine/exportGate.ts`, `resultCache.ts` | The export gate the worker applies, and the last-bevel cache that lets export reuse the preview |
| `src/engine/bevel/` | Plan (`plan.ts`), sweeps and blends (`sweep.ts`), BVH (`bvh.ts`), boolean and validation (`kernel.ts`), self-intersection checks and source-inherited crossing regions (`selfIntersection.ts`, `inheritedCrossings.ts`), closing of hairline steps (`stitch.ts`), sliver triangles (`slivers.ts`) |
| `src/engine/worker.ts` | Session state, job serialisation, epoch checks |
| `src/engine/client.ts` | Main-thread façade, coalescing, timeouts, errors |
| `src/viewport/` | three.js scene, edge overlay, selection brush and edge loops (`brush.ts`, `loop.ts`, `surface.ts`, `useEdgeSelection.ts`), mesh worker for BVH and normals (`meshWorker.ts`, `meshClient.ts`) |
| `src/state/` | zustand store, live preview, export |
| `src/app/` | Shell layout (stage beside the docked inspector) and global shortcuts |
| `src/panels/` | Inspector, toolbar, hint bar, shortcuts dialog; `shortcuts.ts` is the one user-facing key map |
| `src/ui/` | Glass component kit; `/?gallery=1` shows every control |

## Build and packaging

Vite builds `dist/` with `base: /`; serve it from the origin root. Tauri wraps
the same output, with a strict CSP that allows the module worker, the WASM
module and the IPC endpoints (`ipc:`, `http://ipc.localhost`). Desktop builds are
portable: an AppImage on Linux and a bare `.exe` on Windows, produced by
`npm run desktop:*` and published by `.github/workflows/release.yml`. CI compiles,
lints (`clippy -D warnings`), formats (`cargo fmt --check`) and tests the Rust shell
on Linux and Windows too, so a Cargo or Tauri error does not wait for a release.
