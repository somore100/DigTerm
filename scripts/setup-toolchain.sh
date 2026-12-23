#!/usr/bin/env bash
# Digterm: https://github.com/somore100/DigTerm
# SPDX-FileCopyrightText: 2027 somore100
# SPDX-License-Identifier: MIT

# Installs Rust and Node.js into ./.toolchain (project-local, gitignored).
# Usage: scripts/setup-toolchain.sh   then   source scripts/env.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TC="$ROOT/.toolchain"
mkdir -p "$TC"

export RUSTUP_HOME="$TC/rustup" CARGO_HOME="$TC/cargo"
if [ ! -x "$CARGO_HOME/bin/cargo" ]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable
fi

if [ ! -x "$TC/node/bin/node" ]; then
  case $(uname -s) in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "This script is for Linux and macOS" >&2; exit 1 ;; esac
  case $(uname -m) in x86_64) arch=x64 ;; arm64 | aarch64) arch=arm64 ;; *) echo "Unsupported processor: $(uname -m)" >&2; exit 1 ;; esac
  base=https://nodejs.org/dist/latest-v22.x
  sums=$(curl -sf "$base/SHASUMS256.txt")
  file=$(printf '%s\n' "$sums" | grep -o "node-v[0-9.]*-$os-$arch\.tar\.gz" | head -1)
  want=$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f { print $1 }')
  curl -sf "$base/$file" -o "$TC/$file"
  # the download must match the published checksum before anything is unpacked
  if command -v sha256sum >/dev/null; then check="sha256sum"; else check="shasum -a 256"; fi # macOS has shasum
  echo "$want  $TC/$file" | $check -c - || { rm -f "${TC:?}/${file:?}"; echo "Node download does not match its checksum" >&2; exit 1; }
  tar -xz -C "$TC" -f "$TC/$file"
  rm -f "${TC:?}/${file:?}"
  mv "$TC/${file%.tar.gz}" "$TC/node"
fi

"$CARGO_HOME/bin/rustc" --version
"$TC/node/bin/node" --version
