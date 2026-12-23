#!/usr/bin/env bash
# A Windows TEST exe, built on this Linux machine (no Wine, no GitHub). Never a release: releases come from GitHub.
#   scripts/build-win-local.sh        ->  dist/MVP-Echo-Toolbar-<version>-local.exe
# Works in its own folder (default ~/.cache/mvp-echo-winbuild) with Windows copies of the native modules, so
# node_modules/ here keeps its Linux ones. First run downloads about 500 MB; later runs take about 2 minutes.
# Needs: gh signed in to an account that can read the repository, unzip, bzip2.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${MVP_WINBUILD_DIR:-$HOME/.cache/mvp-echo-winbuild}"
APP="$WORK/app"
mkdir -p "$APP" "$WORK/deps"
[ -f "$WORK/deps/mvp-echo-build-deps.zip" ] ||
  gh release download build-deps-v0.0.0 -R mvp-scale/mvp-echo-toolbar --pattern mvp-echo-build-deps.zip --dir "$WORK/deps"
[ -d "$APP/sherpa_onnx_models" ] || unzip -oq "$WORK/deps/mvp-echo-build-deps.zip" -d "$APP"

cp "$SRC/package-lock.json" "$SRC/engines.lock.json" "$APP/"
rm -rf "$APP/app" "$APP/assets"
cp -r "$SRC/app" "$SRC/assets" "$APP/"
mkdir -p "$APP/cactus-bin"; cp "$SRC"/cactus-bin/*.txt "$APP/cactus-bin/"
node "$SRC/scripts/fetch-engines.mjs" --root "$APP"

cp "$SRC/package.json" "$APP/package.json"
if ! cmp -s "$SRC/package-lock.json" "$WORK/installed-lock.json" || [ ! -d "$APP/node_modules" ]; then
  (cd "$APP" && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --os=win32 --cpu=x64 --ignore-scripts --omit=dev --no-audit --no-fund)
  cp "$SRC/package-lock.json" "$WORK/installed-lock.json"
fi
# electron is a dev dependency, so the copy names its version; "-local" keeps the file apart from a GitHub build.
node -e '
  const fs = require("fs"); const [src, out] = process.argv.slice(1);
  const p = JSON.parse(fs.readFileSync(src)); p.build.electronVersion = p.devDependencies.electron; p.build.npmRebuild = false;
  p.build.win.artifactName = "MVP-Echo-Toolbar-${version}-local.${ext}"; fs.writeFileSync(out, JSON.stringify(p, null, 2));
' "$SRC/package.json" "$APP/package.json"

(cd "$SRC" && node_modules/.bin/tsc --noEmit && node_modules/.bin/vite build --outDir "$APP/dist/renderer" --emptyOutDir --logLevel warn)
node "$SRC/scripts/check-dist-assets.mjs" "$APP/dist/renderer"
CSC_IDENTITY_AUTO_DISCOVERY=false "$SRC/node_modules/.bin/electron-builder" --projectDir "$APP" --win portable --x64 --publish=never
VERSION="$(node -p "require('$SRC/package.json').version")"
mkdir -p "$SRC/dist"
cp "$APP/dist/MVP-Echo-Toolbar-$VERSION-local.exe" "$SRC/dist/"
sha256sum "$SRC/dist/MVP-Echo-Toolbar-$VERSION-local.exe"
