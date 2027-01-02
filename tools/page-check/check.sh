#!/usr/bin/env bash
# One command for every page check. Run from anywhere:
#   tools/page-check/check.sh            # all pages, all checks
#   tools/page-check/check.sh --pages /  # one page
# Options are passed to check.mjs (see the top of that file).
# Needs Node 22 or newer. The first run installs the pinned, free tools
# into tools/page-check/node_modules (including a copy of Chrome).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Every page has the shared header and footer. Fix a miss with sync.py.
shell=0
python3 "$here/../site-shell/sync.py" --check || shell=1
if [ "$shell" = 1 ]; then
  echo "Shared header or footer: run python3 tools/site-shell/sync.py (see DEPLOY.md, Notes)" >&2
fi
if [ ! -d "$here/node_modules" ]; then
  (cd "$here" && npm ci --no-audit --no-fund)
fi
node "$here/check.mjs" "$@"
exit "$shell"
