#!/usr/bin/env bash
# Run deterministic consolidation locally. No model/API request is performed.
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
exec "${PROJECT_ROOT}/bin/mem" consolidate "$@"
