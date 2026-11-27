#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

rm -rf -- "$PROJECT_DIR/out" "$PROJECT_DIR/dist" "$PROJECT_DIR/.vite"
echo "已清理开发构建、Release 安装包及项目构建缓存。"
