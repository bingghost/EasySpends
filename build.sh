#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

if [[ "$(uname -s)" != Darwin ]]; then
  echo "请在 macOS 上构建 EasySpends 安装包。" >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "请先安装 pnpm，再运行 ./build.sh。" >&2
  exit 1
fi

if [[ ! -f node_modules/electron-builder/package.json || ! -f node_modules/electron-vite/package.json || ! -f node_modules/better-sqlite3-multiple-ciphers/package.json ]]; then
  pnpm install --frozen-lockfile
fi

exec pnpm dist:mac "$@"
