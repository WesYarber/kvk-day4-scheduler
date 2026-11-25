#!/usr/bin/env bash
# Re-copy the shared sign-in menu out of yarber-shared.
#
# The planner is stdlib-only Python with no install step, so the shared auth CLIENT
# cannot be vendored here at all - `yarber_auth.py` is the hand-written Python port of
# it. These two files are different: they are browser assets, identical on every site,
# and copying them is the whole integration.
#
#   ./vendor/sync.sh          # from the planner's root
#
# Drift shows up as a git diff rather than as a mystery, which is the point.
set -euo pipefail

SRC="${YARBER_SHARED:?set YARBER_SHARED to a yarber-shared checkout}/auth"
DEST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/yarber"

[ -d "$SRC" ] || { echo "no yarber-shared at $SRC" >&2; exit 1; }
mkdir -p "$DEST"
for f in widget.js widget.css; do
  cp "$SRC/$f" "$DEST/$f"
  echo "vendored $f"
done

if command -v git >/dev/null && git -C "${SRC%/auth}" rev-parse --short HEAD >/dev/null 2>&1; then
  git -C "${SRC%/auth}" rev-parse --short HEAD > "$DEST/VERSION"
  echo "from yarber-shared $(cat "$DEST/VERSION")"
fi
