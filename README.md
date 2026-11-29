# Bevel Studio

[![CI](https://github.com/Quad-Plex/bevel-studio/actions/workflows/ci.yml/badge.svg)](https://github.com/Quad-Plex/bevel-studio/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A526-informational)](package.json)

A local-first STL bevel editor for printable models. Open a mesh, paint the
edges you want rounded, dial in a fillet and export a watertight STL, without
opening a modelling suite.

Everything runs on your machine: no upload, no account, no network calls. The
desktop build wraps the same web app in a Tauri shell.

![Bevel Studio workspace](renders/final-loaded.png)

## How it works

1. **Open** an STL: drop it anywhere in the window, press `Ctrl+O`, or try the
   bundled sample hook. The model is repaired and measured, and the outside
   edges worth rounding are already selected.
2. **Refine the edges.** Click or drag over the model to add edges, right-click
   or drag to remove them. *All outside*, *All inside* and *Clear* act on the
   whole model. Hold `Space` (or switch to the Orbit tool) to rotate the view.
3. **Shape the bevel.** Width, segments and profile update the result live; drag
   a slider or type an exact value. *Original / Bevel* flips between the two.
4. **Check and export.** The inspector reports whether the result is watertight,
   how much material changed, and anything the engine had to skip or limit.
   Export is one click (`Ctrl+S`) and is blocked while the result is not
   watertight.

## Features

- **Import and repair.** Binary or ASCII STL in millimetres, origin preserved.
  The repair pipeline welds at 1e-4 mm, fixes winding, drops duplicate and
  degenerate faces, collapses or flips away sliver triangles (so a 1 µm step
  between two caps is not a fake sharp edge), fills holes up to 64 edges and
  removes tiny disconnected shells. What it changed is listed under *Checks*.
- **Edges.** A canonical edge table with dihedral angle, convexity, per-edge
  `maxWidth` and auto-detected candidates (convex, ≥ 20°).
- **Selection brush.** A ring follows the cursor and highlights exactly the
  edges a click would change (cyan to add, red to remove). It only picks real
  feature edges (outside, inside or both, per *Brush picks*), never flat
  triangulation diagonals, and skips edges hidden behind the part. Every
  selection change, including the bulk buttons, can be undone.
- **Bevel anywhere.** Rolling-ball fillets on any selection of outside (convex)
  and inside (concave) edges, previewed live in a worker:
  - chains of edges are swept as one seamless solid, across tessellated curves
    and small irregularities (sliver steps, near-flat creases);
  - corners where every edge is beveled get a round rolling-ball blend, for any
    number of faces, inside or outside, and it meets the edge fillets exactly
    (each fillet ends where the ball leaves its cylinder), whatever the
    orientation of the model;
  - two beveled rims that turn a corner over an inside edge nobody selected are
    carried round it on a circle, so the bevel's footprint is a quarter disc
    instead of ending in a mitre ridge;
  - a corner where only two of its outside edges are selected is blended too,
    and the rounding runs out along the third edge;
  - an inside fillet between two beveled rims makes the rim wrap around it;
  - widths are limited only by real geometry (wall thickness, gaps), never by
    triangle shapes, and a limit ramps along a chain instead of stepping.

  The bevel band is tinted light purple so it reads apart from the surface.
- **Checks.** Watertightness, the volume change against the original, and every
  warning the kernel raised: limited or skipped edges (with how to fix a
  limit), separate shells, holes left open, repairs made on import.
- **View.** Original / Bevel comparison, a triangle wireframe over the shaded
  model, flat or creased shading, and fit-to-view.
- **Export.** Binary STL in the input's units and origin, with a confirmation
  naming the file.

## Keyboard and mouse

`?` opens the same list in the app.

| Action | Input |
|---|---|
| Add edges under the brush | Click or drag |
| Remove them | Right-click or drag, or `Alt` + click |
| Brush size | `[` and `]` |
| Select / deselect all detected outside edges | `A` / `Shift+A` |
| Undo / redo selection | `Ctrl+Z` / `Ctrl+Shift+Z` |
| Orbit | Hold `Space` and drag, or the Orbit tool (`R`) |
| Back to the Select tool | `S` |
| Pan | Middle-drag |
| Zoom | Mouse wheel, towards the cursor |
| Fit the model | `F`, or double-click empty space |
| Compare original and bevel | `C` |
| Wireframe | `W` |
| Open an STL / export | `Ctrl+O` / `Ctrl+S` |

## Requirements

| | |
|---|---|
| Node | 26 or newer (`.nvmrc`) |
| npm | 11 or newer |
| Desktop build only | Rust stable. Linux: the Tauri WebKitGTK development packages. Windows: MSVC toolchain, Visual Studio Build Tools (C++), WebView2. Cross-building the Windows exe from Linux needs `cargo-xwin`, the `x86_64-pc-windows-msvc` target, and Clang/LLVM/LLD. |

## Quick start

```bash
npm ci
npm run dev        # http://localhost:5183
```

Build the static app with `npm run build` (output in `dist/`). Serve `dist/`
from the origin root; asset URLs are absolute.

### Desktop builds (portable)

There is no installer build. The desktop artifacts are single executables:

```bash
npm run tauri -- dev     # shell against the dev server
npm run desktop:linux    # portable AppImage in dist-desktop/
npm run desktop:windows  # portable .exe in dist-desktop/ (cross-built on Linux)
npm run desktop:all      # both, on a Linux host
```

The Windows exe runs without installation; it needs the WebView2 runtime, which
ships with Windows 10 and 11, but not the VC++ redistributable. It is unsigned,
so SmartScreen may ask for confirmation on first launch. The Linux AppImage
bundles its libraries; mark it executable and run it, or use
`--appimage-extract-and-run` where FUSE is not available. Cross-building the
Windows exe on Linux uses `cargo-xwin` plus Clang/LLVM/LLD.

Export in the desktop build opens the system's Save dialog (the `save_stl` command
in `src-tauri/src/lib.rs`) and writes the file where you choose; the web build
downloads it through the browser. The web views do not reliably turn a blob
download into a file: in 0.9.0 the AppImage said it had exported and wrote nothing.

The manual `Release desktop` workflow (`.github/workflows/release.yml`) creates
a draft release, builds both artifacts on native runners, uploads them directly
to that release, and publishes it unless `draft: true`. It uses no Actions
artifact or cache uploads. It is reusable via `workflow_call` (same repository;
the calling job must grant `permissions: contents: write`) and takes the
version, release title, notes, prerelease and draft flags as inputs. Dispatch
it from `main` after workflow changes are merged. The version must match the
manifests; bump it with `npm run version:set -- 0.9.0`. The release workflow
builds the AppImage on Ubuntu 22.04 for a wider glibc baseline; a local build on
a newer distribution may require a newer glibc.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server on port 5183 |
| `npm run build` | Typecheck, then build `dist/` |
| `npm run preview` | Serve the production build |
| `npm test` | Vitest suite |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run acceptance` | Reference bevel gate, exits non-zero on drift |
| `npm run stress` | Random selections, widths and profiles over ~35 shapes; lists every invalid result |
| `npm run bench` | 1.08 M-triangle import and bevel benchmark |
| `npm run desktop:linux` | Portable Linux AppImage in `dist-desktop/` |
| `npm run desktop:windows` | Portable Windows `.exe` in `dist-desktop/` |
| `npm run desktop:all` | Both portable artifacts (Linux host) |
| `npm run version:set -- <version>` | Sync package, Cargo and Tauri versions |
| `npm run version:check -- <version>` | Verify those versions agree |
| `npm run tauri -- <cmd>` | Tauri CLI |

### Visual and browser checks

`tools/e2e-*.mjs` drive the built app in headless Chrome. Start
`npm run preview -- --port 4173` first, then run one, for example
`node tools/e2e-controls.mjs`. `tools/shot.mjs <url> <out.png>` takes a
screenshot once the worker round-trip has finished.

To render STL files with a wireframe in Blender (headless, for visual checks):

```bash
blender -b --factory-startup --python tools/render-stl.py -- out.png "az,el,x,y,z,dist,lens" a.stl
```

## Reference acceptance

`npm run acceptance` bevels `public/fixtures/hook-base.stl` with the same
kernel the app uses and compares the result with a model that was made by hand
in Blender:

| | triangles | volume (mm³) | bbox (mm) |
|---|---|---|---|
| source (after repair) | 126 | 12 871.35 | 47.88 × 62.15 × 35.00 |
| hand-made reference | 654 | 12 788.47 | 47.88 × 61.87 × 35.00 |
| **all convex edges** | 1 382 | **12 828.21** (+0.31 %) | **47.88 × 61.92 × 35.00** |

At a 0.5 mm width every edge keeps the full width; the tool lands within
0.4 % of the hand-made reference volume and 0.1 mm on the bounding box. The
command asserts volume, bounding box, shell count, a triangle window,
watertightness and zero self-intersections, and fails when the shape drifts.

## Architecture

```
src/
  engine/    pure TypeScript: STL I/O, repair, topology, bevel kernel, worker
  viewport/  three.js scene, edge overlay, picking, brush selection
  panels/    inspector, toolbar, hint bar, shortcuts dialog
  ui/        glass component kit, gallery at /?gallery=1
  state/     zustand store, engine client, live preview, export
  app/       shell layout and global shortcuts
src-tauri/   Tauri v2 shell, portable desktop packaging
tools/       acceptance, stress, benchmark, browser checks and desktop staging
```

The engine has no DOM, React or three.js imports, so it runs unchanged in the
worker, in Node tools and in tests. Edge ids are canonical across the analyzer
and the kernel, and a result that is not watertight cannot be exported. See
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the data flow and the worker
contract.

## Performance

Measured on the development machine (Windows, Node 26) with `npm run bench`
(1 080 000-triangle cube, 51.5 MB STL) and `node tools/e2e-1m.mjs` (same file
through the browser):

| stage | Node | browser |
|---|---|---|
| parse + weld (2.16 M raw verts → 540 k) | 1.18 s | 7.57 s (whole import) |
| repair + edge table (1.62 M edges) | 3.64 s | — |
| bevel 400 edges (incl. boolean + cleanup) | 10.3 s | — |
| first rendered frame after import | — | 7 ms |
| hook (126 tris, 68 edges), bevel | ~95 ms | — |

The 1 M bevel is dominated by the Manifold boolean and cleanup on the full
mesh; the previous kernel measures the same (9.9 s) on this machine.
Above 300 k triangles the viewport switches to flat shading (facet normals in
the shader) instead of merging creased normals, which keeps the first frame
instant. The 1 M import is dominated by the worker's repair pass.

## Known limitations

- Corner blends are spherical. With a non-circular profile (≠ 0.5) the edge
  sweeps ease back to circular over one radius next to a corner, so corner
  and edges meet smoothly; a chamfer (1 segment) still ends in a round corner.
- Corners that mix outside and inside bevels are mitred, except the common
  cases: an inside fillet between two beveled rims (the rims wrap round the
  fillet), an inside fillet with only one rim selected (the bevel fades out
  along the other), and two inside fillets round the foot of a block's corner
  (a revolved fillet, also round a beveled corner edge at profiles from 0.5
  up; below that the fillets are mitred against the chamfer-like edge, which
  is what a CAD chamfer does). Other mixes, such as three inside and outside edges with an
  unselected inside edge, stay mitred and the Inspector says so.
- A partial corner is blended only when exactly two outside edges are selected
  and the others there are unselected outside edges. Other partial corners
  (three or more selected edges with one left out, or a leftover inside edge on
  a convex corner) are still mitred, which leaves a ridge where the rims meet.
- Where an inside fillet is selected next to beveled rims, the rim wraps the
  fillet with straight segments, so its footprint is a polygon and the join
  between rim and fillet shows facets.
- With auto-limit on, a bevel is limited to half the wall or gap next to it;
  with it off the bevel can cut through thin walls.
- A result of more than 20 000 triangles is not checked for crossing triangles
  or inward-facing ones while you edit (the Checks section says so). The crossing
  check, which gates export, runs when you export, whatever the size, and refuses a
  result that crosses itself. The inward-facing check (a thin membrane left between
  two bevels, only a warning) stays limited to 20 000 triangles.
- Undo and redo cover the edge selection only, not the bevel parameters.

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): threads, data flow, invariants.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): setup, conventions, review checklist.
- [`CHANGELOG.md`](CHANGELOG.md): release notes.
- [`SECURITY.md`](SECURITY.md): reporting a vulnerability.

## License

[MIT](LICENSE)
