# Contributing

Thanks for taking a look. This document covers the local setup, the house rules
and what a change needs before it is merged.

## Setup

Requirements are Node 26+ and npm 11+. The desktop build additionally needs
Rust stable. Linux needs the WebKitGTK 4.1 development packages; Windows needs
the MSVC toolchain, Visual Studio Build Tools (C++ workload) and the WebView2
runtime. Cross-building the Windows exe from Linux uses `cargo-xwin`, the
`x86_64-pc-windows-msvc` target, and Clang/LLVM/LLD.

```bash
npm ci
npm run dev        # http://localhost:5183
```

Run `npm run typecheck`, `npm test` and `npm run build` before opening a pull
request; if you touched `src-tauri/`, also `cargo fmt`, `cargo clippy -- -D warnings`
and `cargo test` there (CI runs them on Linux and Windows). `npm run acceptance`
must stay green when you touch geometry, and `npm run stress` must not fail more
often than before (`SEEDS=30 CLAMP=on`
is the run to compare; it prints the failing cases so they can be replayed).

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server on port 5183 |
| `npm run build` | Typecheck, then build `dist/` (serve it from the origin root) |
| `npm run preview` | Serve the production build |
| `npm test` | Vitest suite |
| `npm run typecheck` | `tsc --noEmit` over `src/` and `tools/` |
| `npm run check` | Typecheck and tests |
| `npm run acceptance` | Reference bevel gate, exits non-zero on drift |
| `npm run stress` | Random selections, widths and profiles over 38 shapes; lists every invalid result |
| `npm run hostile` | Damaged and awkward files through import and kernel; `ONLY=` and `SET=extra` subset it |
| `npm run bench` | 1.08 M-triangle import and bevel benchmark |
| `npm run desktop:linux` | Portable Linux AppImage in `dist-desktop/` |
| `npm run desktop:windows` | Portable Windows `.exe` in `dist-desktop/` (cross-built on Linux with `cargo-xwin`) |
| `npm run desktop:all` | Both, on a Linux host |
| `npm run tauri -- dev` | The desktop shell against the dev server |
| `npm run version:set -- <version>` | Sync package, Cargo and Tauri versions |
| `npm run version:check -- <version>` | Verify those versions agree |

`tools/e2e-*.mjs` drive the built app in headless Chrome: start
`npm run preview -- --port 4173`, then run one (`node tools/e2e-controls.mjs`).
`tools/shot.mjs <url> <out.png>` takes a screenshot once the worker round trip has
finished, and `tools/render-stl.py` renders STL files in headless Blender (usage in
its header).

## Layout

| Path | What lives there |
|---|---|
| `src/engine/` | Pure geometry code: STL I/O, repair, topology, bevel kernel, worker |
| `src/viewport/` | three.js scene, edge overlay, picking, selection gestures |
| `src/app/` | App shell and global keyboard shortcuts |
| `src/panels/` | Inspector, toolbar, hint bar, shortcuts dialog |
| `src/ui/` | Shared controls (glass component kit) |
| `src/state/` | zustand store, engine client, live preview, export |
| `src-tauri/` | Desktop shell and portable packaging |
| `tools/` | Acceptance, benchmark and browser checks |
| `public/fixtures/` | Reference models used by the app and acceptance |

## Ground rules

1. **Keep the engine pure.** `src/engine/**` must not import three.js, React or
   the DOM. It runs in a worker, in Node tools and in tests.
2. **Respect the contracts.** `src/engine/types.ts` and
   `src/engine/protocol.ts` are shared by every layer. Propose a change in an
   issue before editing them.
3. **Repair before topology.** Edge ids are only canonical for a repaired mesh;
   anything that calls the kernel must go through the repair pipeline first.
4. **Never ship bad geometry.** A result that fails the watertight check stays
   export-blocked. Do not weaken the check to make a test pass.
5. **Deterministic output.** The same mesh and parameters must produce the same
   mesh and STL bytes.
6. **Measure before claiming.** Performance numbers in the docs and the changelog
   come from `npm run bench` and the browser runs in `tools/`. Do not add
   estimates.
7. **Dependencies are a decision, not a detail.** Open an issue before adding
   one; the engine deliberately has a small dependency set.
8. **No per-frame allocations** and no O(n) passes over the full mesh in code
   that runs on pointer or frame events.

## Tests

- Unit tests live next to the code (`*.test.ts`) and run with `npm test`.
- Geometry changes need a test that would fail without the change.
- `npm run acceptance` compares against the hand-made Blender reference and is
  the release gate for the kernel.
- Browser checks in `tools/e2e-*.mjs` need `npm run preview` and Chrome; they
  are manual, not part of CI.

## Commits and pull requests

- Write an imperative subject (`Fix preview coalescing on import`), keep the
  body focused on why the change is needed.
- One logical change per pull request; keep refactors out of feature branches.
- Describe the verification you ran. A pull request that changes geometry must
  say whether `npm run acceptance` passed.
- Update `README.md` or `docs/ARCHITECTURE.md` when behaviour or contracts
  change. Release-visible changes also get a `CHANGELOG.md` entry.
- Bump all manifests with `npm run version:set -- <version>`; do not edit the
  version fields by hand. Releases are cut with the manual `Release desktop`
  workflow, which uploads assets directly to GitHub without Actions artifacts
  or caches. Reuse it via `workflow_call` only within this repository and grant
  the calling job `permissions: contents: write`.

## Reporting bugs

Include the STL (or a minimal reproducer), the parameters, the browser or
desktop build, and what the Inspector reported (watertight, warnings). For
security issues, follow [`SECURITY.md`](SECURITY.md) instead of opening a
public issue.
