#!/bin/sh
# 在独立 sandbox HOME 里加载本地插件，验证 Magpie 标准加载路径，不碰真实 magpie。
# 用法: scripts/try-local.sh plugin        # 列出插件、工具、page
#       scripts/try-local.sh plugin dump   # 查看插件状态
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
sb="$root/.sandbox/local"
mkdir -p "$sb"
m=${MAGPIE:-magpie}
run() { env -i PATH="$PATH" HOME="$sb" USERPROFILE="$sb" XDG_CONFIG_HOME="$sb/.config" XDG_CACHE_HOME="$sb/.cache" "$m" "$@"; }
if [ ! -f "$sb/.added" ]; then
  run plugin add "$root" </dev/null
  touch "$sb/.added"
fi
run "$@" </dev/null
