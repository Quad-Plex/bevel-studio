---
name: Release Desktop
description: Use when cutting or publishing a Bevel Studio desktop release, bumping the app version, dispatching the Release desktop workflow, writing release notes, or troubleshooting the portable Windows exe and Linux AppImage artifacts.
---

# Release Desktop

Cut releases with `.github/workflows/release.yml`; do not build or publish ad
hoc unless GitHub Actions is unavailable. The workflow builds native Linux and
Windows artifacts, uploads them directly to a GitHub release, and uses no
Actions artifact or cache storage.

## Before dispatch

1. Work from a clean, up-to-date `main` and confirm `gh auth status` has `repo`
   and `workflow` scopes.
2. Check that `main` is green before starting:
   `gh run list --workflow=ci.yml --limit 1`. The release workflow re-runs
   typecheck, tests and acceptance on the release commit.
3. Pick the version without a leading `v`, then sync every manifest:
   `npm run version:set -- 0.9.1`
   This updates `package.json`, `package-lock.json`, `tauri.conf.json`,
   `Cargo.toml` and `Cargo.lock`.
4. Add a `CHANGELOG.md` section for user-visible changes. Start the release
   notes from `references/release-notes.md`.
5. Verify and push:
   ```bash
   npm run version:check -- 0.9.1
   npm run check
   npm run acceptance
   git add -A && git commit -m "Release 0.9.1"
   git push origin main
   ```
   CI starts on the release commit; the workflow's `prepare` job repeats the
   gates before creating the draft.
6. Make sure the version is not already released:
   ```bash
   gh release view v0.9.1
   git ls-remote --tags origin v0.9.1
   ```
   A published release blocks reuse; bump the version or delete it
   intentionally.

## Dispatch

Use `draft: true` for the first run so the CI-built assets can be inspected
before publishing:

```bash
gh workflow run release.yml --ref main \
  -f version=0.9.1 \
  -f name='Bevel Studio 0.9.1' \
  -F description=@release-notes.md \
  -f prerelease=false \
  -f draft=true
```

- `-F description=@file` reads multiline notes; use
  `-f description='short text'` otherwise. Omitting it generates notes.
- Boolean inputs are passed as strings with `-f`; `--json` rejects JSON
  booleans.
- Dispatch from `main` after workflow changes are merged: GitHub can refuse
  release writes from a token that also changes workflow files on another ref.
- `draft: false` builds and publishes automatically after both jobs upload.

Watch the run:

```bash
gh run list --workflow=release.yml --limit 1
gh run watch <run-id> --exit-status
```

Jobs: `prepare` (version check, tests, acceptance, draft creation), `linux`
(AppImage), `windows` (exe and VC++ import check), `publish` (only when
`draft: false`).

## Verify before publishing

```bash
gh release view v0.9.1 --json isDraft,tagName,targetCommitish,assets
gh release download v0.9.1 --pattern '*.exe' --dir /tmp/bevel-release --clobber
llvm-objdump -p /tmp/bevel-release/*.exe | grep 'DLL Name'
```

- `targetCommitish` must be the release commit.
- Both assets must be present.
- The Windows exe must not import `VCRUNTIME140.dll` or `MSVCP140.dll`; the
  workflow fails if it does.
- Optionally run the AppImage under Xvfb:
  `chmod +x ...` then `timeout 12s xvfb-run -a ...`.
- Publish the draft: `gh release edit v0.9.1 --draft=false`.
- Confirm: `gh release view v0.9.1 --json isDraft,url,assets`.

## Reusable workflow

Same repository only. The calling job must grant `contents: write`:

```yaml
jobs:
  release:
    uses: ./.github/workflows/release.yml
    permissions:
      contents: write
    with:
      version: 0.9.1
      name: Bevel Studio 0.9.1
      description: Portable desktop release.
      prerelease: false
      draft: false
```

Cross-repo reuse is not supported: `actions/checkout` would build the caller's
repository.

## Retry and failure rules

- Build fails after the draft is created: fix, commit and push, then rerun the
  same version. `prepare` deletes a draft whose `targetCommitish` differs and
  recreates it at the new commit.
- A tag at the wrong commit without a release is refused. Delete the tag or
  bump the version.
- A published release is refused. Bump the version, or deliberately run
  `gh release delete vX.Y.Z --yes --cleanup-tag` first.
- Windows import check fails: fix CRT linking/static build; do not publish.
- Never add `actions/upload-artifact` or cache steps. Actions storage is
  cumulative per upload; assets must go straight to the release.
- Do not reintroduce NSIS/MSI. Artifacts are a Linux AppImage and a bare
  Windows exe.

## Local fallback

Only when Actions is unavailable:

```bash
npm run desktop:all
ls dist-desktop/
```

Local AppImages inherit the build host's glibc; CI uses Ubuntu 22.04 for a
wider baseline. Local Windows builds force the static CRT; the release
workflow verifies the imports.

Create a release manually:

```bash
gh release create v0.9.1 dist-desktop/Bevel-Studio-0.9.1-* \
  --title 'Bevel Studio 0.9.1' --notes-file release-notes.md \
  --target <commit-sha>
```
