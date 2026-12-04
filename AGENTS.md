# AGENTS.md

Bevel Studio is a local-first STL bevel editor: a Vite + React 19 web app with a
three.js viewport and a pure TypeScript geometry engine in a module worker
(`manifold-3d` WASM), plus an optional Tauri v2 desktop shell. No backend or
external network calls.

## Commands

Requires Node 26+ and npm 11+ (`.nvmrc`; `nvm use` picks it up).

```bash
npm ci
npm run dev          # http://localhost:5183, strict port (Tauri devUrl is hard-wired)
npm run typecheck    # tsc --noEmit
npm test             # vitest run
npm test -- src/engine/bevel/kernel.test.ts   # one file
npm run build        # typecheck, then vite build -> dist/
npm run check        # typecheck + test
npm run acceptance   # geometry release gate; exits non-zero on drift
npm run stress       # random bevel cases; prints replayable failures (SET=extra: the 76 shapes of tools/shapes-extra.ts)
npm run hostile      # damaged and awkward files through import + kernel (ONLY=comb,hollow to subset; SET=extra|all adds tools/shapes-extra.ts, WRITE=dir WRITE_ALL=1 writes every result for a visual pass)
npm run tauri -- dev # desktop shell against the dev server
npm run desktop:linux    # portable AppImage -> dist-desktop/
npm run desktop:windows  # portable .exe -> dist-desktop/ (cargo-xwin on Linux)
npm run desktop:all      # both, on a Linux host
npm run version:set -- 0.9.0    # sync package/Cargo/Tauri versions
npm run version:check -- 0.9.0  # fail if they disagree
```

- CI (`.github/workflows/ci.yml`) runs `version:check -> typecheck -> test ->
  build -> acceptance`, and a `desktop` job (Linux and Windows) that builds the web
  app, then runs `cargo fmt --check`, `cargo clippy -D warnings` and `cargo test` on
  `src-tauri`. Run the first chain before finishing (`npm run build` does not run
  tests or acceptance); run the Rust commands from `src-tauri/` when you touch it.
  `npm run typecheck` covers `src/` and `tools/*.ts`.
- There is no lint or format script for the web code. Do not look for
  `npm run lint`. Rust is formatted with `cargo fmt` (4 spaces).
- Geometry changes: `npm run acceptance` must stay green, and compare
  `npm run stress` against `SEEDS=30 CLAMP=on` rather than expecting zero
  failures. The hook perf guard defaults to 2000 ms so a loaded runner cannot
  block CI; set `BEVEL_HOOK_BUDGET_MS` to tighten it on a known-fast machine.
  The 100k-triangle analyze guard follows `PERF_BUDGET_MS` (default 8000 ms).
- Browser checks (`tools/e2e-*.mjs`, `tools/shot.mjs`) are manual, not CI. Start
  `npm run preview -- --port 4173`; Chrome is auto-detected (set `CHROME_PATH`
  to override). `tools/e2e-survey.mjs` drives the app on any STL like a person (drop,
  All outside / inside, width, zoom) and `tools/render-stl.mjs` renders STLs with three.js
  for close-ups; both take a JSON spec (see their headers).
- Desktop builds need Rust stable. Linux additionally needs the WebKitGTK 4.1
  dev packages; Windows cross-builds need `cargo-xwin`,
  `rustup target add x86_64-pc-windows-msvc`, and Clang/LLVM/LLD. AppImages can
  only be built on Linux. Cross-linking the Windows exe prints harmless
  `LNK4099` PDB warnings; the `.exe` is still valid, links the static CRT, and
  imports no VC++ redistributable DLLs.
- Releases use `.github/workflows/release.yml` (manual dispatch or
  `workflow_call`; same repository only, the caller grants
  `permissions: contents: write`, and dispatch from `main`). It creates a draft,
  uploads assets directly from the build jobs, and publishes unless `draft` is
  set. Do not add `actions/upload-artifact` or cache steps: Actions storage is
  cumulative per upload, and the large desktop artifacts must not go through
  it.
- `dist/` is served from the origin root (Vite `base` is `/`). Desktop artifacts
  go to the gitignored `dist-desktop/`.

## Architecture

- `src/engine/` — STL I/O, repair, canonical edge table, bevel kernel
  (`plan` -> `sweep` -> `kernel`), worker and client. It must not import
  three.js or React, or touch the DOM: the same code runs in the worker, Node
  tools and tests.
- `src/viewport/` — imperative three.js scene. **Z-up, millimetres, origin
  preserved** (no recentring, rotation or scaling); `camera.up = (0, 0, 1)`.
  Render-on-demand: call `viewport.invalidate()` after mutating the scene. One
  `SceneController` owns the only WebGL context; never create a second renderer.
- `src/state/` — zustand store, `EngineClient`, live preview, export.
- `src/app/` — shell and global shortcuts. `src/panels/` — inspector, toolbar,
  user-facing key map (`panels/shortcuts.ts`). `src/ui/` — glass component kit,
  gallery at `/?gallery=1`. `src-tauri/` — Tauri shell with a strict CSP and the
  portable desktop packaging (AppImage on Linux, bare `.exe` on Windows).
- Deep references: `docs/ARCHITECTURE.md` (data flow, worker contract),
  `src/viewport/README.md` (viewport API), `CONTRIBUTING.md` (house rules).

## Invariants

- **Repair runs before topology.** Edge ids are canonical only for a repaired
  mesh; anything that calls the kernel must go through the repair pipeline
  first. Analyzer and kernel must produce the same edge ids.
- `src/engine/types.ts` and `src/engine/protocol.ts` are shared contracts. Ask
  before changing them.
- Worker protocol: one geometry job at a time; preview bursts coalesce to the
  newest request; `epoch` increments on import and stale jobs return
  `superseded`. `bevelMesh` is synchronous inside the worker and cannot be
  preempted.
- Buffers passed to `postMessage` are copies (`slice()`), never the worker's only
  copy.
- **Deterministic output.** The same mesh and parameters must produce the same
  mesh and identical STL bytes.
- **Watertight is an export gate.** Never weaken the check to make a test pass;
  a non-watertight result stays export-blocked.
- No O(n) full-mesh work on pointer or frame events. The brush projects feature
  edges only and uses a BVH for occlusion; do not allocate per frame.
- **Desktop distribution is portable.** Linux is a single AppImage; Windows is a
  bare `.exe` that expects the WebView2 runtime (not the VC++ redistributable).
  Do not reintroduce NSIS/MSI or `bundle.targets: ["nsis"]`;
  `tauri.windows.conf.json` disables bundling. Release assets are uploaded
  straight to GitHub, never through Actions artifacts or caches.
- **One version everywhere.** `package.json`, `package-lock.json`,
  `tauri.conf.json`, `Cargo.toml` and `Cargo.lock` must agree; use
  `tools/version.mjs` rather than editing them by hand.
- New dependencies are a decision, not a detail. The engine deliberately has a
  small dependency set.

## Conventions

- `.editorconfig`: UTF-8, LF, 2 spaces (4 in Rust), final newline.
- UI colours come from `src/styles/tokens.css`; do not hard-code hex values.
  Readouts use `formatNumber` (thin-space grouping, dot decimal) regardless of
  locale.
- Tests are `*.test.ts` beside the code. A geometry change needs a test that
  fails without it.
- User-visible changes update `CHANGELOG.md`; behaviour or contract changes also
  update `README.md` or `docs/ARCHITECTURE.md`.
- `renders/` is generated tool output; only `final-empty.png` and
  `final-loaded.png` are tracked.
