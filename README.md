<p align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="">
</p>

<h1 align="center">Bevel Studio</h1>

<p align="center">
  Round off the sharp edges of an STL. Paint them, set a width, export.<br>
  Everything stays on your computer.
</p>

<p align="center">
  <a href="https://github.com/Quad-Plex/bevel-studio/releases/latest"><b>Download</b></a>
  &nbsp;·&nbsp;
  <a href="#run-it-in-the-browser">Run in the browser</a>
  &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <a href="https://github.com/Quad-Plex/bevel-studio/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Quad-Plex/bevel-studio/ci.yml?branch=main&style=flat-square&label=CI"></a>
  <a href="https://github.com/Quad-Plex/bevel-studio/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Quad-Plex/bevel-studio?style=flat-square&label=release"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-lightgrey?style=flat-square"></a>
</p>

<p align="center">
  <img src="renders/final-loaded.png" width="860" alt="Bevel Studio with the sample hook open. The selected edges are outlined and the new bevel is tinted purple.">
</p>

<br>

You have a printable STL and a few edges that are too sharp. They chip, catch on
things, or just look raw. Fixing that usually means going back to the CAD source
or fighting a modifier stack in a mesh editor. Bevel Studio does this one job:
open the file, paint the edges you want rounded, and get a watertight STL back in
the same millimetres and the same origin.

There is no upload, no account and no external service. It runs as a portable
desktop app, or in the browser.

## Using it

1. **Open a model.** Drop an STL into the window, press <kbd>Ctrl</kbd>+<kbd>O</kbd>,
   or try the sample hook. Binary and ASCII files both work. Small damage (flipped
   or duplicate faces, tiny holes, T-junctions, corners that do not quite meet) is
   repaired on the way in and listed afterwards; shells that overlap or touch
   are unioned on import, and a hollow part keeps its cavity.
2. **Pick the edges.** Once the repaired mesh is closed, the outside edges worth
   rounding are selected for you. A brush adds more: click or drag to add,
   right-click to remove. Press <kbd>L</kbd> for loop select: hovering an edge
   previews its whole loop, including the dotted part hidden behind the model;
   a left click adds the whole loop, right-click or <kbd>Alt</kbd>+click removes
   it, and dragging does not paint further loops. <kbd>H</kbd> toggles those
   dotted hidden portions of highlighted edges. Hold <kbd>Space</kbd> to rotate
   the view without leaving the brush.
3. **Set the bevel.** Width, segments and profile update the preview as you drag.
   <kbd>C</kbd> flips between the original and the result.
4. **Check and export.** The inspector tells you whether the result is watertight,
   how much volume changed, and how many edges had to be narrowed or skipped. Export
   with <kbd>Ctrl</kbd>+<kbd>S</kbd>. A result that is not watertight, has a
   zero-area triangle, or crosses itself in a way the bevel added will not be
   written; crossings already in the input are kept and warned about.

Outside edges are rounded and inside edges get a fillet. A chain of edges becomes
one smooth sweep, including around curves cut into many small facets, and corners
where several beveled edges meet are blended into a round corner. By default a
bevel never grows wider than the wall or gap next to it (*Auto-limit width*).

<details>
<summary><b>Keyboard and mouse</b></summary>
<br>

| | |
|---|---|
| Add edges | Click adds the edges under the brush, or the whole loop in loop mode; drag paints edges in brush mode only |
| Remove edges | Right-click or `Alt` + click removes the edges or loop; right-drag paints removals in brush mode only |
| Loop select / brush mode | `L` |
| Brush size (pick radius in loop mode) | `[` and `]` |
| Select / deselect all detected outside edges | `A` / `Shift` + `A` |
| Undo / redo the selection | `Ctrl` + `Z` / `Ctrl` + `Shift` + `Z` (or `Ctrl` + `Y`) |
| Orbit | Hold `Space` and drag, or the Orbit tool (`R`); `S` returns to select |
| Pan / zoom | Middle-drag / wheel, towards the cursor |
| Fit the model | `F`, or double-click empty space |
| Original or bevel | `C` |
| Dotted hidden edges | `H`, or the toolbar button |
| Triangle wireframe | `W` |
| Open / export | `Ctrl` + `O` / `Ctrl` + `S` |

`?` shows the same list in the app.

</details>

## Install

Grab a build from the [latest release](https://github.com/Quad-Plex/bevel-studio/releases/latest).
There is no installer; each build is a single file.

- **Windows:** run the `.exe`. It needs the WebView2 runtime, which ships with
  Windows 10 and 11. The file is unsigned, so SmartScreen may ask you to confirm
  the first launch.
- **Linux:** make the `.AppImage` executable and run it. Where FUSE is not
  available, start it with `--appimage-extract-and-run`.

Exporting opens your system's Save dialog in the desktop build; the browser build
uses the browser's download.

### Run it in the browser

Needs Node 26 or newer.

```bash
git clone https://github.com/Quad-Plex/bevel-studio.git
cd bevel-studio
npm ci
npm run dev
```

Then open <http://localhost:5183>. `npm run build` writes a static copy to `dist/`,
which has to be served from the root of its origin.

## Good to know

- Corners that mix outside and inside bevels are mitred in a few uncommon
  combinations. The inspector says when that happens.
- With *Auto-limit width* off, a bevel can cut through a thin wall.
- Rims cut into many tiny facets get small *Auto-limit* widths from their local
  geometry; turn Auto-limit off for a wider bevel where the kernel can bridge
  the short edges.
- A result of more than 20 000 triangles is not checked for crossing triangles
  while you edit; that check runs when you export. Crossings the input STL
  already had are kept and reported as a warning; only crossings the bevel adds
  block the export.
- Undo covers the edge selection, not the bevel settings.
- Loop select walks the straightest continuation at each vertex, so rims and
  chains close or follow their natural path; it stops where several edges meet
  at a symmetric corner, such as a box corner.
- The browser tab warns before closing with a changed edge selection, and any
  build warns before opening another file over one.

## For developers

TypeScript and React, three.js for the viewport, and
[manifold-3d](https://github.com/elalish/manifold) (WebAssembly) for the boolean
step of the bevel. The geometry engine in `src/engine` has no DOM or UI imports, so
the same code runs in a worker, in Node tools and in tests. The desktop build is a
[Tauri](https://tauri.app) v2 shell around the same app.

```bash
npm run dev          # web app on :5183
npm run check        # typecheck and tests
npm run acceptance   # bevel the sample hook and compare it with a hand-made reference
npm run desktop:linux   # portable AppImage in dist-desktop/ (desktop:windows for the .exe)
```

The desktop build also needs Rust stable and, on Linux, the Tauri WebKitGTK
packages.

- [`CONTRIBUTING.md`](CONTRIBUTING.md): setup, every command, conventions
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): threads, data flow, invariants
- [`SECURITY.md`](SECURITY.md): reporting a vulnerability

## License

[MIT](LICENSE)
