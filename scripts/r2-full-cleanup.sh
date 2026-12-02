#!/bin/bash
# Delete superseded All of Mathlib regions (full.<d16>.snapz, HARDENING #100) from R2, by exact key (docs/DEPLOY.md
# "R2 clean-up"):
#
#   scripts/r2-full-cleanup.sh --live <commit> --rollback <commit> [--rollback <commit> …] [--site <origin>] [--delete]
#
# It keeps every key that the live site's own /snapshots/index.json names, and every key that public/snapshots/index.json
# names at --live (the commit the live site was deployed from) and at each --rollback commit (git show, in this
# checkout); every other full.*.snapz under R2's snapshots/ is superseded. It fails closed: a git show, curl, listing
# or parse that fails, an index that names no entry, a listed name that is not full.<16 hex>.snapz, a --rollback whose
# index is --live's (--live's commit, or another with its index: it keeps nothing more), or a kept full region R2 lacks
# (the wrong remote, a commit never deployed, or a region already gone) refuses (one stderr line, exit 2) before
# anything is deleted. Without --delete it prints the keys and rclone's own --dry-run of their deletion; with --delete
# it deletes exactly those keys (`rclone delete --files-from-raw`, never sync). --site defaults to QED64's own origin.
# The rclone remote is upload-artifacts.sh's.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C # sort and comm agree on one order
R2=qed64-r2:qed64-artifacts
USAGE="usage: scripts/r2-full-cleanup.sh --live <commit> --rollback <commit> [--rollback <commit> …] [--site <origin>] [--delete]"
refuse() { echo "r2-full-cleanup: $1" >&2; exit 2; }
LIVE=""; ROLLBACK=""; SITE=https://qed64.fawadworkaddress.workers.dev; DELETE=0
while [ $# -gt 0 ]; do
  case "$1" in --live|--rollback|--site) [ $# -ge 2 ] && [ -n "$2" ] || refuse "$1 needs a value — $USAGE";; esac
  case "$1" in
    --live) [ -z "$LIVE" ] || refuse "--live is given twice"; LIVE=$2; shift 2;;
    --rollback) ROLLBACK="$ROLLBACK $2"; shift 2;;
    --site) SITE=${2%/}; shift 2;;
    --delete) DELETE=1; shift;;
    -h|--help) echo "$USAGE"; exit 0;;
    *) refuse "unknown argument $1 — $USAGE";;
  esac
done
[ -n "$LIVE" ] || refuse "--live <the commit the live site was deployed from> is required — $USAGE"
[ -n "$ROLLBACK" ] || refuse "--rollback <a rollback target's commit> is required, once per target — $USAGE"
for c in $LIVE $ROLLBACK; do case "$c" in -*|*:*) refuse "$c is not a commit";; esac; done
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
: > "$T/keep"

keys() { # <index file> <what>: the index's R2 keys (each url without its leading /), appended to $T/keep
  node -e '
    const [file, what] = process.argv.slice(1);
    let i; try { i = JSON.parse(require("fs").readFileSync(file, "utf8")); } catch (e) { console.error(`${what} is not JSON (${e.message})`); process.exit(1); }
    const s = Array.isArray(i?.snapshots) ? i.snapshots : [];
    if (s.length === 0) { console.error(`${what} names no snapshot entry`); process.exit(1); }
    const bad = s.find((e) => typeof e?.url !== "string" || !/^\/snapshots\/[^/]+$/.test(e.url));
    if (bad) { console.error(`${what} has an entry whose url is not /snapshots/<file>: ${JSON.stringify(bad?.url)}`); process.exit(1); }
    for (const e of s) console.log(e.url.slice(1));
  ' "$1" "$2" >> "$T/keep" 2> "$T/why" || refuse "$(head -1 "$T/why")"
}

n=0
for c in $LIVE $ROLLBACK; do
  n=$((n + 1))
  git show "$c:public/snapshots/index.json" > "$T/index.$n.json" 2> "$T/why" \
    || refuse "git show $c:public/snapshots/index.json failed: $(head -1 "$T/why")"
  if [ $n -gt 1 ] && cmp -s "$T/index.1.json" "$T/index.$n.json"; then # --live's commit, or one with its index
    refuse "--rollback $c has --live's public/snapshots/index.json, so it keeps nothing more: name the commit that set the index before it (docs/DEPLOY.md \"R2 clean-up\")"
  fi
  keys "$T/index.$n.json" "$c:public/snapshots/index.json"
done
curl -fsS "$SITE/snapshots/index.json" > "$T/index.site.json" 2> "$T/why" \
  || refuse "curl $SITE/snapshots/index.json failed: $(head -1 "$T/why")"
keys "$T/index.site.json" "$SITE/snapshots/index.json"
cmp -s "$T/index.1.json" "$T/index.site.json" || echo "note: $SITE/snapshots/index.json is not $LIVE's; the keys of both are kept"
sort -u -o "$T/keep" "$T/keep"

rclone lsf --files-only "$R2/snapshots/" --include 'full.*.snapz' > "$T/listed" 2> "$T/why" \
  || refuse "rclone lsf $R2/snapshots/ failed: $(head -1 "$T/why")"
bad=$(grep -Evm1 '^full\.[0-9a-f]{16}\.snapz$' "$T/listed" || true)
[ -z "$bad" ] || refuse "rclone listed $bad under snapshots/, not a full.<16 hex>.snapz"
sed 's|^|snapshots/|' "$T/listed" | sort -u > "$T/in-r2"
gone=$({ grep '^snapshots/full\.' "$T/keep" || true; } | comm -23 - "$T/in-r2")
[ -z "$gone" ] || refuse "${gone%%$'\n'*} is named by an index this run read, but R2 holds no such key: check the remote $R2, and each --rollback (a commit never deployed, or one whose region was already deleted)"
comm -23 "$T/in-r2" "$T/keep" > "$T/delete"

echo "kept, named by the live site's index or by $LIVE$ROLLBACK:"
grep '^snapshots/full\.' "$T/keep" | sed 's/^/  /' || echo "  no full region"
if [ ! -s "$T/delete" ]; then echo "nothing to delete: R2 holds no other full.*.snapz"; exit 0; fi
echo "superseded, $(wc -l < "$T/delete" | tr -d ' ') key(s):"
sed 's/^/  /' "$T/delete"
if [ $DELETE = 1 ]; then
  rclone delete "$R2" --files-from-raw "$T/delete" || { echo "r2-full-cleanup: rclone delete failed (exit $?)" >&2; exit 1; }
  echo "deleted them"
else
  rclone delete "$R2" --files-from-raw "$T/delete" --dry-run || { echo "r2-full-cleanup: rclone delete --dry-run failed (exit $?)" >&2; exit 1; }
  echo "dry run: nothing was deleted; rerun with --delete to delete these keys"
fi
