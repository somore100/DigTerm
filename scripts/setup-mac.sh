#!/usr/bin/env bash
# Digterm: https://github.com/somore100/DigTerm
# SPDX-FileCopyrightText: 2027 somore100
# SPDX-License-Identifier: MIT

# macOS: installs Rust and Node into ./.toolchain (nothing in your home folder), then builds and runs Digterm.
#   bash scripts/setup-mac.sh          install, then run the app
#   bash scripts/setup-mac.sh test     install, then run the Rust tests
#   bash scripts/setup-mac.sh build    install, then make the .dmg
#   bash scripts/setup-mac.sh setup    install only
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
mode=${1:-run}
case $mode in run | test | build | setup) ;; *) echo "Use: bash scripts/setup-mac.sh [run|test|build|setup]" >&2; exit 1 ;; esac

if ! xcode-select -p >/dev/null 2>&1; then
  xcode-select --install || true
  echo "Apple's command line tools are being installed. Run this script again when that has finished."
  exit 1
fi

bash scripts/setup-toolchain.sh
source scripts/env.sh
npm ci
case $mode in
  run) npm run tauri dev ;;
  test) npm run build && cargo test --manifest-path src-tauri/Cargo.toml ;;
  build) npm run tauri build -- --bundles dmg ;;
esac
