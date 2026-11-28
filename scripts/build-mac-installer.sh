#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
python3 "${SCRIPT_DIR}/audit-release.py" --tree
OUT_DIR="${1:-${PROJECT_ROOT}/dist}"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT
STAGE_DIR="${WORK_DIR}/image"
mkdir -p "${STAGE_DIR}" "${OUT_DIR}"

# Only explicitly allowlisted ordinary files are copied. No filesystem metadata.
node "${SCRIPT_DIR}/stage-release.mjs" "${PROJECT_ROOT}" "${STAGE_DIR}/payload"
for installer_file in install.sh uninstall.sh merge_configs.mjs; do
  node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], fs.readFileSync(process.argv[1]), { mode: 0o755, flag: "wx" });' \
    "${STAGE_DIR}/payload/installer/${installer_file}" "${STAGE_DIR}/${installer_file}"
done

cat > "${STAGE_DIR}/Install.command" <<'COMMAND'
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"${DIR}/install.sh"
COMMAND
cat > "${STAGE_DIR}/Uninstall.command" <<'COMMAND'
#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"${DIR}/uninstall.sh"
COMMAND
chmod +x "${STAGE_DIR}/Install.command" "${STAGE_DIR}/Uninstall.command"

DMG_PATH="${WORK_DIR}/MultiAgentMemory-macOS.dmg"
hdiutil create -volname 'Multi-Agent Memory' -srcfolder "${STAGE_DIR}" -ov -format UDZO "${DMG_PATH}" >/dev/null

# Fixed ZIP metadata; no ditto resource forks or source timestamps.
python3 - "${DMG_PATH}" "${OUT_DIR}/MultiAgentMemory-macOS-Release.zip" <<'PY'
import sys, zipfile
from pathlib import Path
with zipfile.ZipFile(sys.argv[2], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    info = zipfile.ZipInfo('MultiAgentMemory-macOS.dmg', date_time=(2020, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o100644 << 16
    archive.writestr(info, Path(sys.argv[1]).read_bytes())
print('Built MultiAgentMemory-macOS-Release.zip from the release allowlist')
PY
