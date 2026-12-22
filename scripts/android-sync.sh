#!/usr/bin/env bash
set -euo pipefail
# Build web assets and sync into Android without bundling desktop public/content/ data.
LEARNING_ANDROID_BUILD=1 npm run build
npx cap sync android
rm -rf android/app/src/main/assets/public/content
echo "[android-sync] Synced web bundle cleanly (excluded desktop public/content/)."
