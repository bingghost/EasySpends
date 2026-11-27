#!/usr/bin/env bash

set -euo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

APPLICATIONS_DIR="/Applications"
TARGET="$APPLICATIONS_DIR/EasySpends.app"
WORK_DIR="$APPLICATIONS_DIR/.easyspends-install"

if [[ "$(uname -s)" != Darwin || ! -w "$APPLICATIONS_DIR" ]]; then
  echo "安装需要 macOS 和 /Applications 的写入权限。" >&2
  exit 1
fi

if ! mkdir -- "$WORK_DIR"; then
  echo "无法创建安装暂存目录 $WORK_DIR，请检查是否有安装正在执行。" >&2
  exit 1
fi

PREVIOUS="$WORK_DIR/previous.app"
REPLACING=0
OPENED=0

finish() {
  local status=$?
  trap - EXIT
  if (( ! OPENED )); then
    if (( REPLACING )) && [[ -e "$TARGET" || -L "$TARGET" ]] && ! mv -- "$TARGET" "$WORK_DIR/failed.app"; then
      echo "无法移走新应用，旧应用暂存于 $WORK_DIR。" >&2
      exit 1
    fi
    if [[ -d "$PREVIOUS" ]] && ! mv -- "$PREVIOUS" "$TARGET"; then
      echo "无法恢复原应用，旧应用暂存于 $PREVIOUS。" >&2
      exit 1
    fi
  fi
  rm -rf -- "$WORK_DIR"
  exit "$status"
}

trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"$PROJECT_DIR/build.sh"
archive="$(node -p 'const {version, build} = require("./package.json"); build.productName + "-" + version + "-" + process.arch + ".zip"')"
ditto -x -k "$PROJECT_DIR/dist/$archive" "$WORK_DIR"

CANDIDATE="$WORK_DIR/EasySpends.app"
bundle_id() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist"
}

if [[ "$(bundle_id "$CANDIDATE")" != com.easyspends.app ]]; then
  echo "Release 安装包中的应用标识无效。" >&2
  exit 1
fi
codesign --verify --deep --strict "$CANDIDATE"

if [[ -e "$TARGET" || -L "$TARGET" ]]; then
  if [[ -L "$TARGET" || "$(bundle_id "$TARGET")" != com.easyspends.app ]]; then
    echo "无法确认 $TARGET 是 EasySpends，安装已停止。" >&2
    exit 1
  fi

  app_process='^/Applications/EasySpends[.]app/Contents/MacOS/EasySpends([[:space:]]|$)'
  if pgrep -f "$app_process" >/dev/null; then
    echo "正在退出已安装的 EasySpends…"
    if ! pkill -TERM -f "$app_process" && pgrep -f "$app_process" >/dev/null; then
      echo "无法退出已安装的 EasySpends，请手动退出后重试。" >&2
      exit 1
    fi
    for (( attempt=0; attempt<15; attempt++ )); do
      if ! pgrep -f "$app_process" >/dev/null; then
        break
      fi
      sleep 1
    done
    if pgrep -f "$app_process" >/dev/null; then
      echo "EasySpends 尚未退出，请退出应用后重试。" >&2
      exit 1
    fi
  fi
  mv -- "$TARGET" "$PREVIOUS"
fi

REPLACING=1
mv -- "$CANDIDATE" "$TARGET"
open "$TARGET"
OPENED=1
echo "已安装并打开 $TARGET"
"$PROJECT_DIR/clean.sh"
