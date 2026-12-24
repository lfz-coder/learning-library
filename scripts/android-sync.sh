#!/usr/bin/env bash
set -euo pipefail
# Build web assets (including offline vendor/drawio/) and sync into Android without bundling desktop public/content/ data.
LEARNING_ANDROID_BUILD=1 npm run build
npx cap sync android
rm -rf android/app/src/main/assets/public/content
if [ ! -f android/app/src/main/assets/public/vendor/drawio/index.html ]; then
  echo "[android-sync] ERROR: vendor/drawio/index.html missing from Android assets!" >&2
  exit 1
fi
echo "[android-sync] Synced web bundle cleanly (excluded desktop public/content/, preserved vendor/drawio/)."
