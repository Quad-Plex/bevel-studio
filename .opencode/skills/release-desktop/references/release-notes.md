# Bevel Studio <version>

Portable desktop release.

**Windows** — `Bevel-Studio-<version>-windows-x86_64.exe`
Single portable executable, no installer. Requires the WebView2 runtime
(included with Windows 10 and 11) but not the VC++ redistributable. Unsigned,
so SmartScreen may ask for confirmation.

**Linux** — `Bevel-Studio-<version>-linux-x86_64.AppImage`
Single portable executable. `chmod +x` and run, or use
`--appimage-extract-and-run` where FUSE is unavailable. Built on Ubuntu 22.04
for a wide glibc baseline.

<One or two sentences on what changed in this release.>
