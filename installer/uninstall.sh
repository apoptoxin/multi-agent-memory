#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${AGENT_MEMORY_INSTALL_DIR:-${HOME}/.local/share/multi-agent-memory}"
MEMORY_HOME="${AGENT_MEMORY_HOME:-${HOME}/.agent-memory}"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
SERVER_PLIST="${LAUNCH_AGENTS_DIR}/com.agent-memory.server.plist"
CONSOLIDATE_PLIST="${LAUNCH_AGENTS_DIR}/com.agent-memory.consolidate.plist"

echo "============================================================"
echo "   Multi-Agent Memory — macOS 卸载程序"
echo "============================================================"
echo ""

# Validate the target before changing any service or user configuration.
if [ ! -d "${INSTALL_DIR}" ] || [ -L "${INSTALL_DIR}" ]; then
  echo "Refusing to uninstall a missing or symbolic-link installation directory." >&2
  exit 1
fi
INSTALL_DIR="$(cd "${INSTALL_DIR}" && pwd -P)"
for protected in "${HOME}" "${MEMORY_HOME}"; do
  case "${protected}/" in
    "${INSTALL_DIR}/"*) echo "Refusing unsafe uninstall target." >&2; exit 1 ;;
  esac
done
if [ "${INSTALL_DIR}" = / ] || [ ! -f "${INSTALL_DIR}/src/cli/mem.mjs" ] || [ ! -f "${INSTALL_DIR}/package.json" ]; then
  echo "Refusing to remove a directory without the expected installation files." >&2
  exit 1
fi

# 1. Stop & remove launchd services
if [ "${AGENT_MEMORY_SKIP_LAUNCHD:-0}" != "1" ]; then
  [ -f "${SERVER_PLIST}" ] && launchctl unload "${SERVER_PLIST}" 2>/dev/null || true
  [ -f "${CONSOLIDATE_PLIST}" ] && launchctl unload "${CONSOLIDATE_PLIST}" 2>/dev/null || true
fi
rm -f "${SERVER_PLIST}" "${CONSOLIDATE_PLIST}"
echo "  [OK] 已停止并移除 launchd 常驻任务"

# 2. Clean Antigravity / Codex config entries safely
NODE_BIN=""
if [ -f "${INSTALL_DIR}/runtime-node-path" ]; then
  NODE_BIN="$(cat "${INSTALL_DIR}/runtime-node-path")"
fi
[ -x "${NODE_BIN}" ] || NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"

MERGER="${INSTALL_DIR}/installer/merge_configs.mjs"
[ -f "${MERGER}" ] || MERGER="${SCRIPT_DIR}/merge_configs.mjs"

if [ -x "${NODE_BIN}" ] && [ -f "${MERGER}" ]; then
  HOME="${HOME}" INSTALL_DIR="${INSTALL_DIR}" NODE_BIN="${NODE_BIN}" \
    "${NODE_BIN}" --no-warnings "${MERGER}" uninstall
fi

# 3. Remove Desktop shortcut & installed runtime
rm -f "${HOME}/Desktop/Agent Memory 控制台.webloc"
rm -rf "${INSTALL_DIR}"
echo "  [OK] 已移除桌面快捷方式与程序目录（${INSTALL_DIR}）"

echo ""
echo "============================================================"
echo "✅ 卸载完成！"
echo "   注意：你的个人历史记忆数据已安全保留在 ${MEMORY_HOME}，未被删除。"
echo "   如需彻底清除历史记忆，请手动删除 ${MEMORY_HOME}。"
echo "============================================================"
