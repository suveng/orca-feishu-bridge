#!/usr/bin/env bash
#
# 把当前的提交更新到 Git 安装的 Orca 插件（suveng.feishu-bridge）。
#
# 用法：
#   scripts/update-plugin.sh                    # 只检查：告诉你要装哪个提交、指纹是什么
#   scripts/update-plugin.sh ap1-xxxx           # 带上确认过的指纹执行安装
#   scripts/update-plugin.sh ap1-xxxx --ref v1.2.0
#
# 这个脚本故意不会自动 --approve：Orca 的授权指纹绑定到具体文件与访问权限，
# 只有人能确认。没给指纹时它把指纹和要执行的命令打出来，退出码 3。
set -euo pipefail

REPO="${FEISHU_BRIDGE_REPO:-https://github.com/suveng/orca-feishu-bridge}"
PLUGIN_KEY="suveng.feishu-bridge"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FINGERPRINT=""
REF=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      REF="${2:-}"
      shift 2
      ;;
    ap1-*)
      FINGERPRINT="$1"
      shift
      ;;
    *)
      echo "看不懂的参数：$1" >&2
      exit 2
      ;;
  esac
done

cd "$ROOT"

# 装的是 GitHub 上的提交：本地没推上去，安装只会拿到旧代码。
if git rev-parse --git-dir >/dev/null 2>&1 && git rev-parse --verify --quiet origin/main >/dev/null; then
  head="$(git rev-parse HEAD)"
  remote="$(git rev-parse origin/main)"
  if [[ "$head" != "$remote" ]]; then
    echo "⚠️  本地 HEAD ${head:0:7} 和 origin/main ${remote:0:7} 不一致：Git 安装只会拿到已推送的那份。" >&2
    echo "    先 git push，或者确认就是要装远端那个提交。" >&2
  fi
fi

# 一次 install 的机器可读结果 → 四行：status / 指纹 / 来源 / 说明。
parse() {
  python3 -c '
import json, sys

raw = sys.stdin.read()
# A fresh install prints progress before the JSON; the payload starts at the first "{" line.
lines = raw.splitlines()
start = next((i for i, line in enumerate(lines) if line.lstrip().startswith("{")), None)
if start is None:
    print("error")
    print("")
    print("")
    print(raw.strip()[:400] or "orca plugin install 没有任何输出")
    raise SystemExit
try:
    data = json.loads("\n".join(lines[start:]))
except json.JSONDecodeError as error:
    print("error")
    print("")
    print("")
    print(f"读不懂 install 的输出：{error}")
    raise SystemExit

error = data.get("error") or {}
detail = error.get("data") or {}
code = error.get("code") or ""
result = data.get("result") or {}
source = result.get("source") or {}
commit = source.get("commit") or ""
repository = source.get("repository") or ""

if data.get("ok") and not code:
    print("ok")
    print("")
    print(repository + " @ " + commit[:7] if commit else repository)
    print(" ".join(x for x in (result.get("pluginKey") or "", result.get("version") or "") if x).strip())
elif code in ("approval_required", "approval_stale"):
    print("approval")
    print(detail.get("approvalFingerprint") or "")
    print(str(detail.get("repository") or "") + " @ " + str(detail.get("commit") or "")[:7])
    print((error.get("message") or "").splitlines()[0])
else:
    print("error")
    print("")
    print(repository)
    print((error.get("message") or "").splitlines()[0] if error.get("message") else "安装失败")
'
}

if [[ -n "$FINGERPRINT" ]]; then
  echo "用指纹 $FINGERPRINT 安装 ${REF:-默认分支 HEAD} …"
  install_args=(plugin install "$REPO")
  [[ -n "$REF" ]] && install_args+=(--ref "$REF")
  install_args+=(--approve "$FINGERPRINT")
  orca "${install_args[@]}"
  orca plugin restart "$PLUGIN_KEY" >/dev/null 2>&1 || true
  echo
  echo "已更新，最近日志："
  orca plugin logs --plugin "$PLUGIN_KEY" 2>&1 | tail -5
  echo
  echo "数据（机器人 / Secret / 绑定 / 设置）一直在"
  echo "  ~/Library/Application Support/orca/plugins-data/$PLUGIN_KEY/"
  echo "更新只换代码，不动这些。"
  exit 0
fi

check_args=(plugin install "$REPO")
[[ -n "$REF" ]] && check_args+=(--ref "$REF")
check_args+=(--json)
raw="$(orca "${check_args[@]}" 2>/dev/null || true)"
result="$(printf '%s' "$raw" | parse)"
status="$(sed -n 1p <<<"$result")"

case "$status" in
  ok)
    # install 在没有新指纹时会直接装（授权沿用），所以这条路径也可能真的更新了代码。
    echo "✅ 已安装 $(sed -n 4p <<<"$result")（$(sed -n 3p <<<"$result")）"
    ;;
  approval)
    echo "这个提交要重新授权：$(sed -n 4p <<<"$result")"
    echo
    echo "  指纹  $(sed -n 2p <<<"$result")"
    echo "  来源  $(sed -n 3p <<<"$result")"
    echo
    echo "确认后再执行一次（指纹每次提交都会变）："
    echo "  npm run update-plugin -- $(sed -n 2p <<<"$result")${REF:+ --ref $REF}"
    exit 3
    ;;
  *)
    echo "❌ 安装没成功：$(sed -n 4p <<<"$result")" >&2
    exit 1
    ;;
esac
