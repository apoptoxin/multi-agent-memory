#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Works both when run from DMG (payload/ sibling) and directly from source/installed repo.
if [ -d "${SCRIPT_DIR}/payload/src" ]; then
  PAYLOAD_DIR="${SCRIPT_DIR}/payload"
else
  PAYLOAD_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
fi

INSTALL_DIR="${AGENT_MEMORY_INSTALL_DIR:-${HOME}/.local/share/multi-agent-memory}"
MEMORY_HOME="${AGENT_MEMORY_HOME:-${HOME}/.agent-memory}"
PORT="${AGENT_MEMORY_PORT:-8765}"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
SERVER_PLIST="${LAUNCH_AGENTS_DIR}/com.agent-memory.server.plist"
CONSOLIDATE_PLIST="${LAUNCH_AGENTS_DIR}/com.agent-memory.consolidate.plist"

echo "============================================================"
echo "   Multi-Agent Memory (v1.1) — macOS 一键安装程序"
echo "============================================================"
echo ""

# 1. Auto-detect a Node.js binary with built-in node:sqlite (>= v22.5, recommended v24+)
detect_node() {
  local candidates=()
  if [ -n "${NODE_BIN:-}" ] && [ -x "${NODE_BIN}" ]; then
    candidates+=("${NODE_BIN}")
  fi
  if command -v node >/dev/null 2>&1; then
    candidates+=("$(command -v node)")
  fi
  # Common macOS Node locations (Homebrew Apple Silicon/Intel, Volta, mise, fnm, nvm)
  for p in \
    /opt/homebrew/bin/node \
    /opt/homebrew/opt/node/bin/node \
    /usr/local/bin/node \
    "${HOME}/.volta/bin/node" \
    "${HOME}/.local/share/mise/shims/node" \
    "${HOME}/.asdf/shims/node"; do
    [ -x "$p" ] && candidates+=("$p")
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    while IFS= read -r nvm_node; do
      [ -x "${nvm_node}" ] && candidates+=("${nvm_node}")
    done < <(ls -1d "${HOME}/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -Vr)
  fi

  for bin in "${candidates[@]}"; do
    if "${bin}" --no-warnings -e "const {DatabaseSync}=require('node:sqlite'); new DatabaseSync(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)');" >/dev/null 2>&1; then
      echo "${bin}"
      return 0
    fi
  done
  return 1
}

echo "[1/6] 检测本机 Node.js 环境（需支持内置 node:sqlite，推荐 Node v22.5+ / v24+）..."
NODE_BIN="$(detect_node || true)"
if [ -z "${NODE_BIN}" ]; then
  echo ""
  echo "❌ 未检测到支持内置 node:sqlite 的 Node.js（需要 v22.5+，推荐 v24+）。"
  echo "   请先在终端安装新版 Node.js 后再双击运行本安装器："
  echo "     方式 1（Homebrew）：brew install node"
  echo "     方式 2（nvm）：     nvm install 24 && nvm alias default 24"
  exit 1
fi
NODE_VER="$("${NODE_BIN}" --version)"
echo "  [OK] 使用 Node.js ${NODE_VER} (${NODE_BIN})"

# Refuse destructive installation targets and malformed port values.
"${NODE_BIN}" - "${INSTALL_DIR}" "${MEMORY_HOME}" "${HOME}" "${PORT}" "${NODE_BIN}" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [install, memory, home, port, node] = process.argv.slice(2);
for (const value of [install, memory, home, node]) {
  if (!/^[\p{L}\p{N}._/-]+$/u.test(value)) throw new Error('Installer paths must not contain whitespace or shell/XML metacharacters');
}
const target = path.resolve(install);
const contains = (a, b) => b === a || b.startsWith(a + path.sep);
if (target === path.parse(target).root || contains(target, path.resolve(home)) || contains(target, path.resolve(memory))) {
  throw new Error('Unsafe install directory; it must not contain the home or memory directory');
}
if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Install directory must not be a symlink');
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid server port');
NODE

# 2. Copy clean runtime files into ~/.local/share/multi-agent-memory
echo ""
echo "[2/6] 安装程序文件至 ${INSTALL_DIR}..."
mkdir -p "${INSTALL_DIR}"
if [ "$(cd "${PAYLOAD_DIR}" && pwd)" != "$(cd "${INSTALL_DIR}" && pwd)" ]; then
  for sub in src integrations docs tests scripts; do
    if [ -d "${PAYLOAD_DIR}/${sub}" ]; then
      rm -rf "${INSTALL_DIR}/${sub}"
      cp -R "${PAYLOAD_DIR}/${sub}" "${INSTALL_DIR}/${sub}"
    fi
  done
  cp "${PAYLOAD_DIR}/package.json" "${INSTALL_DIR}/package.json"
  [ -f "${PAYLOAD_DIR}/README.md" ] && cp "${PAYLOAD_DIR}/README.md" "${INSTALL_DIR}/README.md"
  for release_file in release-files.txt .gitignore; do
    [ ! -f "${PAYLOAD_DIR}/${release_file}" ] || cp "${PAYLOAD_DIR}/${release_file}" "${INSTALL_DIR}/${release_file}"
  done
fi

# Persist detected node path for hooks & helper scripts
echo "${NODE_BIN}" > "${INSTALL_DIR}/runtime-node-path"

# Generate portable Antigravity + Codex hook scripts bound to this Mac's exact NODE_BIN and INSTALL_DIR
mkdir -p "${INSTALL_DIR}/hooks"
for pair in \
  "hook-session-start.sh:hook-session-start" \
  "hook-pre-invocation.sh:hook-pre-invocation" \
  "hook-stop-gate.sh:hook-stop-gate" \
  "codex-hook-session-start.sh:codex-hook-session-start" \
  "codex-hook-user-prompt-submit.sh:codex-hook-user-prompt-submit" \
  "codex-hook-stop-gate.sh:codex-hook-stop-gate"; do
  fname="${pair%%:*}"
  subcmd="${pair##*:}"
  cat > "${INSTALL_DIR}/hooks/${fname}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN="${NODE_BIN}"
[ -x "\${NODE_BIN}" ] || NODE_BIN="\$(command -v node || echo /opt/homebrew/bin/node)"
exec "\${NODE_BIN}" --no-warnings "${INSTALL_DIR}/src/cli/mem.mjs" ${subcmd} "\$@"
EOF
  chmod +x "${INSTALL_DIR}/hooks/${fname}"
done

# Render portable reference templates under integrations/ bound to this Mac's paths
mkdir -p "${INSTALL_DIR}/integrations/codex" "${INSTALL_DIR}/integrations/antigravity"
cat > "${INSTALL_DIR}/integrations/codex/run-consolidate-codex.sh" <<EOF
#!/usr/bin/env bash
# 定时任务脚本：先执行确定性冷沉淀，再按需用 codex exec 做深度语义整理（复用 Codex 现有模型，零额外 API）
set -euo pipefail

NODE_BIN="${NODE_BIN}"
[ -x "\${NODE_BIN}" ] || NODE_BIN="\$(command -v node)"
PROJECT_ROOT="${INSTALL_DIR}"
MEM_CMD=("\${NODE_BIN}" --no-warnings "\${PROJECT_ROOT}/src/cli/mem.mjs")

# 1. 跑确定性冷沉淀（过滤 Tier 3 猜测、自动晋升安全事实、冲突进 pending_review、蒸馏经验并归档明确已结项的线程）
"\${MEM_CMD[@]}" consolidate

# 2. 若需进一步用 Codex 模型对 pending_review 生成语义对比建议，可取消下方注释：
# PROMPT="\$("\${MEM_CMD[@]}" consolidate --prepare)"
# codex exec "请使用简体中文审阅以下待沉淀记忆包（表名/字段名/代码符号保留原文），总结需要人工确认的口径冲突，不要直接覆盖权威事实文件：\n\${PROMPT}"
EOF
chmod +x "${INSTALL_DIR}/integrations/codex/run-consolidate-codex.sh"

cat > "${INSTALL_DIR}/integrations/codex/hooks.json" <<EOF
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact|fork",
        "hooks": [
          {
            "type": "command",
            "command": "${INSTALL_DIR}/hooks/codex-hook-session-start.sh",
            "timeout": 5,
            "statusMessage": "Loading shared agent-memory index"
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "${INSTALL_DIR}/hooks/codex-hook-user-prompt-submit.sh",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "${INSTALL_DIR}/hooks/codex-hook-stop-gate.sh",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
EOF

cat > "${INSTALL_DIR}/integrations/antigravity/hooks.json" <<EOF
{
  "agent-memory-sync": {
    "SessionStart": [
      {
        "type": "command",
        "command": "${INSTALL_DIR}/hooks/hook-session-start.sh",
        "timeout": 5
      }
    ],
    "PreInvocation": [
      {
        "type": "command",
        "command": "${INSTALL_DIR}/hooks/hook-pre-invocation.sh",
        "timeout": 5
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "${INSTALL_DIR}/hooks/hook-stop-gate.sh",
        "timeout": 5
      }
    ]
  }
}
EOF

# Create convenient CLI shim
mkdir -p "${INSTALL_DIR}/bin"
cat > "${INSTALL_DIR}/bin/mem" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec "${NODE_BIN}" --no-warnings "${INSTALL_DIR}/src/cli/mem.mjs" "\$@"
EOF
chmod +x "${INSTALL_DIR}/bin/mem" "${INSTALL_DIR}/src/cli/mem.mjs"

# Copy installer scripts for future re-run or clean uninstall
mkdir -p "${INSTALL_DIR}/installer"
if [ "$(cd "${SCRIPT_DIR}" && pwd)" != "$(cd "${INSTALL_DIR}/installer" && pwd)" ]; then
  cp "${SCRIPT_DIR}/merge_configs.mjs" "${INSTALL_DIR}/installer/merge_configs.mjs"
  [ -f "${SCRIPT_DIR}/install.sh" ] && cp "${SCRIPT_DIR}/install.sh" "${INSTALL_DIR}/installer/install.sh" && chmod +x "${INSTALL_DIR}/installer/install.sh"
  [ -f "${SCRIPT_DIR}/uninstall.sh" ] && cp "${SCRIPT_DIR}/uninstall.sh" "${INSTALL_DIR}/installer/uninstall.sh" && chmod +x "${INSTALL_DIR}/installer/uninstall.sh"
fi
echo "  [OK] 运行时与 Antigravity / Codex 双端 Hook 脚本安装完成"

# 3. Initialize ~/.agent-memory (idempotent; never wipes existing user memory!)
echo ""
echo "[3/6] 初始化本地记忆库（${MEMORY_HOME}）..."
AGENT_MEMORY_HOME="${MEMORY_HOME}" AGENT_MEMORY_PORT="${PORT}" \
  "${NODE_BIN}" --no-warnings "${INSTALL_DIR}/src/cli/mem.mjs" init

# 4. Merge Antigravity & Codex configs non-destructively
echo ""
echo "[4/6] 无损合并 Antigravity / Codex 全局配置（MCP + Hooks + 共享协议 + Skill）..."
HOME="${HOME}" INSTALL_DIR="${INSTALL_DIR}" NODE_BIN="${NODE_BIN}" AGENT_MEMORY_PORT="${PORT}" \
  "${NODE_BIN}" --no-warnings "${INSTALL_DIR}/installer/merge_configs.mjs" install

# 5. Install macOS LaunchAgents (auto-start server + daily 23:30 consolidation)
echo ""
echo "[5/6] 配置 macOS 开机常驻服务与每日定时冷沉淀..."
mkdir -p "${LAUNCH_AGENTS_DIR}"
NODE_DIR="$(dirname "${NODE_BIN}")"
LAUNCH_PATH="${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

cat > "${SERVER_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agent-memory.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--no-warnings</string>
    <string>${INSTALL_DIR}/src/cli/mem.mjs</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LAUNCH_PATH}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>AGENT_MEMORY_HOME</key>
    <string>${MEMORY_HOME}</string>
    <key>AGENT_MEMORY_PORT</key>
    <string>${PORT}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${MEMORY_HOME}/runtime/server.log</string>
  <key>StandardErrorPath</key>
  <string>${MEMORY_HOME}/runtime/server.err.log</string>
</dict>
</plist>
EOF

cat > "${CONSOLIDATE_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.agent-memory.consolidate</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--no-warnings</string>
    <string>${INSTALL_DIR}/src/cli/mem.mjs</string>
    <string>consolidate</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${LAUNCH_PATH}</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>AGENT_MEMORY_HOME</key>
    <string>${MEMORY_HOME}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>23</integer>
    <key>Minute</key>
    <integer>30</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${MEMORY_HOME}/runtime/consolidate.log</string>
  <key>StandardErrorPath</key>
  <string>${MEMORY_HOME}/runtime/consolidate.err.log</string>
</dict>
</plist>
EOF

if [ "${AGENT_MEMORY_SKIP_LAUNCHD:-0}" != "1" ]; then
  for old_plist in "${SERVER_PLIST}" "${CONSOLIDATE_PLIST}"; do
    [ -f "${old_plist}" ] && launchctl unload "${old_plist}" 2>/dev/null || true
  done
  launchctl load -w "${SERVER_PLIST}"
  launchctl load -w "${CONSOLIDATE_PLIST}"
  echo "  [OK] launchd 常驻服务已启动（端口 ${PORT}）"
else
  echo "  [SKIP] 已跳过 launchctl 加载（测试模式）"
fi

# 6. Create Desktop shortcut (.webloc) & run live health check
echo ""
echo "[6/6] 创建桌面快捷方式并验证服务连通性..."
if [ -d "${HOME}/Desktop" ]; then
  cat > "${HOME}/Desktop/Agent Memory 控制台.webloc" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>URL</key>
	<string>http://127.0.0.1:${PORT}/</string>
</dict>
</plist>
EOF
  echo "  [OK] 桌面快捷方式已创建: ${HOME}/Desktop/Agent Memory 控制台.webloc"
fi

if [ "${AGENT_MEMORY_SKIP_LAUNCHD:-0}" != "1" ]; then
  sleep 1
  if curl -sf "http://127.0.0.1:${PORT}/v1/health" >/dev/null 2>&1; then
    echo "  [OK] 服务健康检查通过: http://127.0.0.1:${PORT}/"
  else
    echo "  [WARN] 暂未连上 http://127.0.0.1:${PORT}/v1/health，请查看日志: ${MEMORY_HOME}/runtime/server.err.log"
  fi
fi

echo ""
echo "============================================================"
echo "✅ 安装完成！"
echo "   - 可视化控制台：http://127.0.0.1:${PORT}/（也可直接双击桌面图标）"
echo "   - 本地记忆库  ：${MEMORY_HOME}"
echo "   - CLI 快捷路径：${INSTALL_DIR}/bin/mem status"
echo "   - 提示：请新开或重启 Antigravity / Codex 会话以加载共享记忆。"
echo "============================================================"
