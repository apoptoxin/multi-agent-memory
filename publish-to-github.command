#!/usr/bin/env bash
set -euo pipefail

PUBLISH_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "${PUBLISH_ROOT}"

for required in git gh python3; do
  command -v "${required}" >/dev/null || { echo "Missing required command: ${required}" >&2; exit 1; }
done

python3 scripts/audit-release.py --tree
python3 scripts/audit-release.py --staged
python3 scripts/audit-release.py --history
if [ -n "$(git status --porcelain)" ]; then
  echo "Publication stopped: the reviewed commit has uncommitted changes." >&2
  exit 1
fi
if git remote get-url origin >/dev/null 2>&1; then
  echo "Publication stopped: origin already exists. Inspect it before a further push." >&2
  exit 1
fi

if ! PUBLISH_OWNER="$(gh api user --jq .login 2>/dev/null)"; then
  echo "GitHub is unavailable or not signed in. Run gh auth login in your terminal, then retry." >&2
  exit 1
fi
case "${PUBLISH_OWNER}" in
  ''|*[!A-Za-z0-9-]*) echo "Unexpected GitHub account identifier." >&2; exit 1 ;;
esac

# The user requested uploading this reviewed source. Always create a private
# repository and fail if the name already exists; never overwrite a remote.
git config core.hooksPath .githooks
gh repo create "${PUBLISH_OWNER}/multi-agent-memory" \
  --private --source . --remote origin --push \
  --description "Local-first shared memory for multiple agents; source and synthetic examples only."

PUBLISH_LOCAL_HEAD="$(git rev-parse HEAD)"
PUBLISH_REMOTE_HEAD="$(git ls-remote origin refs/heads/main | cut -f1)"
if [ "${PUBLISH_LOCAL_HEAD}" != "${PUBLISH_REMOTE_HEAD}" ]; then
  echo "The remote commit could not be verified; inspect GitHub before retrying." >&2
  exit 1
fi
gh repo view "${PUBLISH_OWNER}/multi-agent-memory" --json url,isPrivate --jq '{url: .url, private: .isPrivate}'
