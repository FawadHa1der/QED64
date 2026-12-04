#!/usr/bin/env bash
# All of Mathlib (`full`): add whole Mathlib, the opt-in entry, to a pairing this checkout has adopted
# (HARDENING #100; configurable-libraries PLAN §1, §7). Its own re-entrant step after adopt-release.sh:
#
#   pipeline/release/adopt-full.sh (--stage | --promote) --id <lean-vX.Y.Z-hash> --digest sha256:<hex>
#     --public <the isolated served tree the adoption promoted into> [--from <url> | --from-dir <dir>]
#     [--tools <lean4-wasm64 dir>] [--keep] [--dry-run]
#
# It reads the curated adoption of <id> in THIS checkout (work/adopt/<id>/, work/staging/<buildId>/, --public) and
# writes only under work/adopt/<id>/full/ (--stage), and work/staging/<buildId>/ and --public (--promote; the latter
# through promote-staging.mjs only). No --lib, --artifact or --snap-dir outside work/adopt/<id>/.
# --stage (needs --from or --from-dir, as the adoption had): fetch lean-core, mathlib-essential, mathlib-game-extra,
#   mathlib-rest and the lists; check the receipt; unpack the four packs slim; audit their `import all` edges; check that
#   tests/fixtures/full-edges.lean lists every importer beyond curated; bake `full` with QED64's own runner
#   (HARDENING #96), --opt-in and an 8 GiB ceiling (#99) into a COPY of the staged snapshot set; read the entry back;
#   compare the region with a fresh import of the fat tree (D1: identical messages, errors only on the fixtures'
#   `-- expect: error` lines); run a resident cell; build a candidate served tree
#   (a clone of --public with the merged set promoted into it, plus the overlays full-alone and full-plain, whose full
#   has no optIn) for the lanes. Nothing under work/staging or --public changes. Ends `STAGED full: …`.
# --promote (after the lanes, docs/TESTING.md "All of Mathlib"): swap the staged set in (the curated one kept as
#   snapshots.curated) and re-run promote-staging, which is additive and idempotent. Ends `PROMOTED full into …`.
# A failure of --stage or --promote prints exactly one `DROPPED full (<reason>)` line and exits 1; the curated set
# stays as it was. A failed --promote puts the curated set back in work/staging/<buildId>/snapshots and re-promotes it
# into --public, so --public serves no full until a promote succeeds, and --promote can be retried (a signal during
# that put-back still prints the one line: what the put-back finished, or that a signal cut it short and how to finish
# it). Once the promote succeeded, a signal only cuts short what follows (the landing text, the cleanup), and --promote
# exits 0. At a pairing already promoted, the earlier merged set is not kept. There is no remove mode: the kill switch is docs/DEPLOY.md's index edit.
# Each free-space floor measures the volume its write lands on: work/, and --public's for the promote. A re-run removes
# the previous work/adopt/<id>/full first: a failed one counts as free (measured again once it is gone), a STAGED or
# PROMOTED one never does, so a re-run that cannot fit without it drops and keeps it, verdict and all.
# Refusals, before anything is written (usage, the host lock, a symlink under work/, no completed adoption of <id>
# here, the record's pin, the umbrella; --promote: nothing staged, or a set changed since --stage): one stderr line
# (`adopt-full: …` or `adopt-release: …`), exit 2, no DROPPED line.
# --dry-run validates the inputs and prints the plan, writing nothing. --keep keeps the fat tree after D1 and, after
# --promote, everything under work/adopt/<id>/full/.
# It serves full only from a checkout whose lib/snapshots.ts exports OPT_IN_RULES >= 1 and
# frontend/src/library-choice.ts OPT_IN_PAGE >= 1: never inert. Run it under the host lock (lane
# qed64-adopt-full-<mode>, MIN_FREE_GB=16); a watchdog stops only its own heavy process when reclaimable memory stays
# under 2 GiB for 30 s.
# Env: QED64_PUBLIC_DIR (the served tree, default public/; read only), QED64_ADOPT_IGNORE_DISK=1 (skip the free-space
# floors), QED64_ADOPT_NO_LOCK=1 (a host without the lock). Tests only: QED64_ADOPT_WATCH_MIB, QED64_ADOPT_WATCH_S.
set -u
Q=$(cd "$(dirname "$0")/../.." && pwd -P); cd "$Q" || exit 2
H=(node "$Q/pipeline/release/adopt-helper.mjs"); F=(node "$Q/pipeline/release/full-checks.mjs")
refuse() { echo "adopt-full: $1" >&2; exit 2; }
say() { echo "== $1 == $(date +%H:%M:%S)"; }
USAGE="usage: adopt-full.sh (--stage | --promote) --id <id> --digest sha256:<hex> --public <dir> [--from <url> | --from-dir <dir>] [--tools <dir>] [--keep] [--dry-run]"
MODE=""; ID=""; DIG=""; SRC=""; FROMDIR=0; PUB=""; T=""; KEEP=0; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in --id|--digest|--from|--from-dir|--public|--tools) [ $# -ge 2 ] && [ -n "$2" ] || refuse "$1 needs a value";; esac
  case "$1" in
    --stage|--promote) [ -z "$MODE" ] || refuse "--stage and --promote are exclusive"; MODE=${1#--}; shift;;
    --id) ID=$2; shift 2;; --digest) DIG=$2; shift 2;; --public) PUB=$2; shift 2;; --tools) T=$2; shift 2;;
    --from|--from-dir) [ -z "$SRC" ] || refuse "--from and --from-dir are exclusive"; SRC=$2; [ "$1" = --from-dir ] && FROMDIR=1; shift 2;;
    --keep) KEEP=1; shift;; --dry-run) DRY=1; shift;;
    -h|--help) echo "$USAGE"; exit 0;;
    *) refuse "unknown argument $1 — $USAGE";;
  esac
done
[ -n "$MODE" ] || refuse "one of --stage or --promote is required — $USAGE"
[ -n "$ID" ] || refuse "--id <release id> is required"
[ -n "$DIG" ] || refuse "--digest sha256:<64 hex> is required: a release is pinned by id AND digest"
echo "$ID" | grep -Eq '^lean-v[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*$' || refuse "--id $ID is not a release id (lean-v<x.y.z>-…)"
echo "$DIG" | grep -Eq '^sha256:[0-9a-f]{64}$' || refuse "--digest $DIG is not sha256:<64 lowercase hex>"
[ -n "$PUB" ] || refuse "--public <the isolated served tree the adoption promoted into> is required"
TV=""
if [ "$MODE" = stage ]; then
  [ -n "$SRC" ] || refuse "--stage needs --from <release URL> or --from-dir <release dir>, as the adoption had"
  if [ $FROMDIR = 1 ]; then [ -f "$SRC/release.json" ] || refuse "--from-dir $SRC holds no release.json"; SRC=$(cd "$SRC" && pwd -P)
  else echo "$SRC" | grep -Eq '^https://' || refuse "--from $SRC is not an https:// URL (a local release dir is --from-dir)"; fi
  T=${T:-${LEAN4_WASM64_DIR:-$Q/node_modules/lean4-wasm64}}
  node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name === "lean4-wasm64" ? 0 : 1)' "$T/package.json" 2>/dev/null && [ -f "$T/cli.mjs" ] \
    || refuse "lean4-wasm64 not found at $T — pass --tools <the release's own tools, as the adoption used>"
  T=$(cd "$T" && pwd -P); TV=$(node "$T/cli.mjs" --version 2>/dev/null) || refuse "node $T/cli.mjs --version failed: not a usable lean4-wasm64"
fi
[ $DRY = 1 ] || [ -n "${HOST_BROWSER_LOCK_FILE:-}" ] || [ -n "${QED64_ADOPT_NO_LOCK:-}" ] \
  || refuse "run it under the host lock: MIN_FREE_GB=16 <with-browser-lock.sh> qed64-adopt-full-$MODE pipeline/release/adopt-full.sh … (QED64_ADOPT_NO_LOCK=1 on a host without the lock)"
for d in work work/adopt work/staging; do [ ! -L "$d" ] || refuse "$Q/$d is a symlink: the step writes only into this checkout's own work/"; done
MAIN=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); MAIN=${MAIN%/.git}
FORBID=(--forbid "$Q/public" --forbid "$Q/work/adopt" --forbid "$Q/work/staging"); [ -n "$MAIN" ] && FORBID+=(--forbid "$MAIN/public"); [ $FROMDIR = 1 ] && FORBID+=(--forbid "$SRC")
"${H[@]}" confine --public "$PUB" "${FORBID[@]}" || exit 2
PUB=$(cd "$PUB" && pwd -P)
W="$Q/work/adopt/$ID"; L="$W/logs"; FV="$W/full"; SERVED=${QED64_PUBLIC_DIR:-$Q/public}
[ -f "$W/release/release.json" ] && [ -d "$L" ] || refuse "no adoption of $ID in this checkout ($W): run pipeline/release/adopt-release.sh here first"
LINE=$("${H[@]}" record --release "$W/release/release.json" --id "$ID" --digest "$DIG" --served "$SERVED" --allow-served) || exit 2
IFS=$'\t' read -r _ _ BID PATCH _ LEANVER _ _ <<< "$LINE"
STAGING="$Q/work/staging/$BID"
for d in "$W" "$STAGING"; do # no symlink 3 levels down: a rerun's rm -rf, clones and promote would follow it
  [ -d "$d" ] && [ ! -L "$d" ] || refuse "$d is not a directory of this checkout's work/: run pipeline/release/adopt-release.sh here first"
  l=$(find "$d" -mindepth 1 -maxdepth 3 -type l -print -quit); [ -z "$l" ] || refuse "$l is a symlink: a rerun would delete, clone or promote through it"
done
CURATED=$("${F[@]}" adoption --work "$W" --staging "$STAGING" --public "$PUB" --build-id "$BID") || exit 2
"${H[@]}" umbrella --umbrella "$W/lib-tree-slim" --base-tree "$W/base-tree.json" || exit 2 # the umbrella the curated bake used
UROOTS=$(node --input-type=module -e 'const { pathToFileURL } = await import("node:url"); console.log((await import(pathToFileURL(process.argv[1]).href)).LEGACY_UMBRELLA_ROOTS.join(","))' "$Q/lib/snapshots.ts" 2>/dev/null) && [ -n "$UROOTS" ] \
  || refuse "cannot read LEGACY_UMBRELLA_ROOTS from $Q/lib/snapshots.ts (it must stay import-free, and Node must strip its types)"

# The opt-in entry (configurable-libraries PLAN §7; HARDENING #96, #99, #100; docs/REBUILD.md §3c): these constants
# are the single source of the plan, the bake and the entry's read-back.
FULL_PROBE=$'import QED64.Essential\nimport Mathlib'
FULL_IMPORTS=QED64.Essential,Mathlib
FULL_RESERVE=3221225472
FULL_INITIAL=3758096384
FULL_MAXIMUM=8589934592
FULL_LABEL="All of Mathlib (experimental)"
FULL_MIN_PATCH=0050
FAT_MAXIMUM=17179869184 # D1's fat arm: its import loads every part the tree has, .olean.private too, past the probe's 8 GiB (HARDENING #100, Part 3)
FULL_START_GB=20; FULL_BAKE_GB=14; FULL_FAT_GB=11
WATCH_MIB=${QED64_ADOPT_WATCH_MIB:-2048}; WATCH_S=${QED64_ADOPT_WATCH_S:-30}
FREL="$FV/release"; FSLIM="$FV/lib-tree-slim"; FFAT="$FV/lib-tree"; FSNAP="$FV/snapshot"; FSTG="$FV/staging"; CAND="$FV/candidate"
UNDONE="it may be unfinished: the curated set is in $STAGING/snapshots.curated, or in $STAGING/snapshots once that is gone; rerun --promote (a failure puts it back again), or restore $STAGING/snapshots from it by hand and rerun node pipeline/release/promote-staging.mjs --staging $STAGING --public $PUB"

clone_tree() { cp -cRp "$1" "$2" 2>/dev/null || { rm -rf "$2"; cp -Rp "$1" "$2"; }; } # an APFS clone; a copy elsewhere
free_gb() { df -Pk "${1:-$Q/work}" | awk 'NR==2{print int($4/1048576)}'; } # GB free under a dir (default $Q/work)
fs_of() { df -Pk "$1" | awk 'NR==2{print $1}'; } # the filesystem a dir is on: cp -c clones only within one
reclaimable_mib() { # macOS: free + inactive + speculative pages (Phase 0's); Linux: MemAvailable; else nothing (no watchdog)
  if command -v vm_stat >/dev/null 2>&1; then
    vm_stat | awk '/page size of/{ps=$8} /^Pages free/{f=$3+0} /^Pages inactive/{i=$3+0} /^Pages speculative/{s=$3+0} END{if (ps) print int((f+i+s)*ps/1048576)}'
  elif [ -r /proc/meminfo ]; then awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo; fi
}
DROPPED=0; WHY=""; PUT_BACK=""; FV_OURS=0; FAT_MADE=0; CAND_MADE=0; CUR_PID=""; SWAPPED=0; MOVED=0; PROMOTED=0
WATCHDOG_FIRED=0
cleanup() { # the EXIT trap: the fat tree (unless --keep), and a candidate a dropped stage left (it may fill a shared volume)
  if [ $FAT_MADE = 1 ] && [ $KEEP = 0 ]; then rm -rf "$FFAT"; fi
  if [ $CAND_MADE = 1 ]; then rm -rf "$CAND"; fi
}
trap cleanup EXIT
put_back() { # --promote failed after the swap: the curated set back in work/staging/<buildId>/snapshots, then
  # re-promoted into --public (additive, idempotent), which then serves no full; prints what holds. MOVED=1: this
  # promote moved the curated set to snapshots.curated, so it moves back, and work/staging is as it was before this
  # promote. Else snapshots.curated was there before, and snapshots gets a fresh copy of it: the earlier merged set is
  # not kept. Either way a retry swaps from there again. It runs inside drop's $( ) and never drops, and it prints one
  # line on every path that ends, so an empty capture means a signal cut it short: a signal to the whole group (Ctrl-C,
  # HUP) kills it. A signal to this script alone waits for it, then enters drop again, which prints what it finished.
  # The same signal as the one whose trap is running never enters drop again (bash runs no trap for it meanwhile).
  if [ $MOVED = 1 ]; then rm -rf "$STAGING/snapshots" && mv "$STAGING/snapshots.curated" "$STAGING/snapshots"
  else rm -rf "$STAGING/snapshots" && clone_tree "$STAGING/snapshots.curated" "$STAGING/snapshots"; fi \
    || { echo "the curated set is in $STAGING/snapshots.curated: restore $STAGING/snapshots from it by hand, then rerun node pipeline/release/promote-staging.mjs --staging $STAGING --public $PUB"; return 0; }
  node pipeline/release/promote-staging.mjs --staging "$STAGING" --public "$PUB" > "$L/full-put-back.log" 2>&1 \
    && echo "work/staging and --public are back on the curated set" \
    || echo "--public could not be put back ($L/full-put-back.log): rerun node pipeline/release/promote-staging.mjs --staging $STAGING --public $PUB"
}
drop() { # <reason>: exactly one `DROPPED full (<reason>)` line; --stage's verdict file; exit 1 (the EXIT trap does the rest)
  local why; why=$(printf '%s' "$1" | tr '\n' ' ' | cut -c1-400)
  if [ $DROPPED = 1 ]; then # again, from a signal, before the first call's line was out: its put-back takes seconds
    [ $SWAPPED = 0 ] || why="$why during the put-back: ${PUT_BACK:-$UNDONE}"
    why="$WHY; $why"
  else
    WHY=$why; DROPPED=1
    [ $SWAPPED = 0 ] || { PUT_BACK=$(put_back); why="$why; ${PUT_BACK:-$UNDONE}"; }
  fi
  # The line is decided: from here on INT, TERM and HUP are ignored, so no signal prints a second line or cuts this
  # one off, and the EXIT trap's removals run to their end.
  trap '' INT TERM HUP
  echo "DROPPED full ($why)"
  # $FV is this run's only from its rm on (FV_OURS): a drop before that leaves an earlier run's verdict alone
  if [ $FV_OURS = 1 ] && [ -d "$FV" ]; then echo "DROPPED full ($why)" > "$FV/VERDICT"; fi
  exit 1
}
on_signal() { # <signal>: stop the running step and drop full; once the promote succeeded, keep it and stop (exit 0)
  if [ $PROMOTED = 1 ]; then echo "stopped by SIG$1 after the promote: full stays promoted into $PUB; all in $FV but VERDICT, receipt.json and staged.sha256 may be removed by hand"; exit 0; fi
  [ -z "$CUR_PID" ] || kill -TERM "$CUR_PID" 2>/dev/null; drop "stopped by SIG$1"; }
trap 'on_signal INT' INT; trap 'on_signal TERM' TERM; trap 'on_signal HUP' HUP
need_disk() { # <GB> <what> [<dir>] [<GB more>]: GB free under <dir> (default $Q/work), re-measured each time, the host is
  # shared (adopt #5); <GB more> counts as free too: a re-run's previous $FV, which the stage removes before it writes
  [ -z "${QED64_ADOPT_IGNORE_DISK:-}" ] || return 0
  local d=${3:-$Q/work} more=${4:-0} f; f=$(free_gb "$d")
  [ $(( ${f:-0} + more )) -ge "$1" ] || drop "disk: ${f:-?} GB free under $d$([ "$more" = 0 ] || echo " and $more GB in $FV, which the stage removes first"), $2 needs $1 GB (QED64_ADOPT_IGNORE_DISK=1 overrides)"
}
watched() { # <log> <cmd...>: one EXTERNAL command (never a shell function: its pid must be the process), its output in
  # <log>. A watchdog stops that pid, and only it, when reclaimable memory stays under $WATCH_MIB MiB for $WATCH_S polls
  # a second apart (SIGTERM, then SIGKILL after 10 s): Phase 0's bake watchdog. Returns the command's status;
  # WATCHDOG_FIRED=1 when the watchdog stopped it. The watchdog's own output goes nowhere, so a sleep it leaves behind
  # never holds this script's stdout open.
  local log=$1; shift
  rm -f "$log.watchdog"
  "$@" > "$log" 2>&1 < /dev/null &
  local pid=$!; CUR_PID=$pid
  ( low=0
    while kill -0 "$pid" 2>/dev/null; do
      rec=$(reclaimable_mib)
      if [ -n "$rec" ] && [ "$rec" -lt "$WATCH_MIB" ]; then low=$((low + 1)); else low=0; fi
      if [ "$low" -ge "$WATCH_S" ]; then
        echo "WATCHDOG: reclaimable memory under $WATCH_MIB MiB for $WATCH_S s: SIGTERM to pid $pid" > "$log.watchdog"
        kill -TERM "$pid" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 1; kill -0 "$pid" 2>/dev/null || exit 0; done
        kill -KILL "$pid" 2>/dev/null; exit 0
      fi
      sleep 1
    done ) > /dev/null 2>&1 &
  local wd=$!
  wait "$pid"; local rc=$?
  kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  CUR_PID=""; WATCHDOG_FIRED=0
  if [ -f "$log.watchdog" ]; then WATCHDOG_FIRED=1; cat "$log.watchdog" >> "$log"; rm -f "$log.watchdog"; fi
  return $rc
}
step() { # <name> <cmd...>: watched, in $L/full-<name>.log; a failure or a watchdog stop drops full (the log's tail first)
  local name=$1; shift
  watched "$L/full-$name.log" "$@"; local rc=$?
  if [ "$WATCHDOG_FIRED" = 1 ]; then tail -4 "$L/full-$name.log"; drop "$name: stopped by the memory watchdog (reclaimable memory under $WATCH_MIB MiB for $WATCH_S s; $L/full-$name.log)"; fi
  if [ $rc != 0 ]; then tail -8 "$L/full-$name.log"; drop "$name: exit $rc: $(tail -1 "$L/full-$name.log" | cut -c1-300) ($L/full-$name.log)"; fi
}
upload_text() { local up; up=$(dirname "$PUB")
  if [ "$(basename "$PUB")" = public ] && [ -x "$up/scripts/upload-artifacts.sh" ]; then echo "(cd $up && scripts/upload-artifacts.sh)"
  else echo "first promote $STAGING into the uploading checkout's own real public/ (node pipeline/release/promote-staging.mjs --staging $STAGING --public <checkout>/public: verified, additive), then scripts/upload-artifacts.sh there"; fi; }
served_full() { node -e 'const i = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit((i.snapshots ?? []).some((e) => e && typeof e === "object" && Object.hasOwn(e, "optIn")) ? 0 : 1)' "$SERVED/snapshots/index.json" 2>/dev/null; }

stage() {
  local gate plan grc prc free prev=0 kept="" v
  gate=$("${F[@]}" gate --repo "$Q" 2>&1); grc=$?
  plan=$("${F[@]}" plan --release "$W/release/release.json" --min-patch "$FULL_MIN_PATCH" 2>&1); prc=$?
  free=$(free_gb)
  # A re-run removes the previous $FV before it writes. A set that failed (DROPPED, or no verdict) counts as free at the
  # start floor, which is measured again once it is gone (du counts an APFS clone's blocks as its own, so this can count
  # too much). A STAGED or PROMOTED set never counts: it goes only when the floor passes without it, else the run drops
  # before the rm and keeps it, verdict and all.
  if [ -d "$FV" ]; then
    v=$(head -1 "$FV/VERDICT" 2>/dev/null)
    case "$v" in
      "STAGED full"*|"PROMOTED full"*) kept="not counting the ${v%% *} set in $FV, which a drop keeps";;
      *) prev=$(du -sk "$FV" 2>/dev/null | awk '{print int($1/1048576)}');;
    esac
  fi
  prev=${prev:-0}
  cat <<EOF
adopt-full plan (--stage) for $ID: runtime $BID, Lean $LEANVER, kernel.patch $PATCH; lean4-wasm64 $TV at $T
  work       $FV (the curated adoption: $W)
  staging    $STAGING, read only: the curated set is $CURATED
  public     $PUB, read only
  disk       ${free:-?} GB free under $Q/work$([ "$prev" = 0 ] || echo " and $prev GB in $FV, which the stage removes first")${kept:+, $kept}; floor $FULL_START_GB GB, again $FULL_BAKE_GB GB before the bake and $FULL_FAT_GB GB before the fat tree
  gate       $(printf '%s\n' "$gate" | tail -1)
  record     $(printf '%s\n' "$plan" | tail -1)
  fetch      node $T/cli.mjs fetch --from $SRC --out $FREL --only lean-core,mathlib-essential,mathlib-game-extra,mathlib-rest,lists --id $ID --digest $DIG (the adoption's lean-core and mathlib-essential files, where still present, are cloned in first: the fetch keeps them)
  receipt    node pipeline/release/full-checks.mjs receipt: one import build, the manifests' digests, the four packs disjoint and closed, closure(Mathlib) covered
  slim-tree  node $T/cli.mjs unpack --slim --manifest $FREL/profiles/<pack>.manifest.json --out $FSLIM for lean-core, mathlib-essential, mathlib-game-extra, mathlib-rest; the umbrella from $W/lib-tree-slim/QED64/
  audit      node pipeline/artifacts/olean-imports.mjs --audit $FSLIM --edges-out $L/full-edges.tsv
  coverage   every \`import all\` importer beyond curated is listed in tests/fixtures/full-edges.lean, else DROPPED
  bake       env -u QED64_RUNNER node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact $W/artifact --work $FSNAP --out $FSTG/snapshots --name full --lib $FSLIM --reserve $FULL_RESERVE --probe \$'import QED64.Essential\nimport Mathlib' --roots $UROOTS --label '$FULL_LABEL' --initial-bytes $FULL_INITIAL --maximum-bytes $FULL_MAXIMUM --opt-in ($FSTG/snapshots starts as a copy of $CURATED)
  entry      the written entry read back: optIn true, maximumBytes $FULL_MAXIMUM, roots = mathlib's, more bytes than mathlib, raw <= 2.9e9, .snapz <= 0.9e9; the compactor headroom estimated at 37.45 B per object
  fat-tree   node $T/cli.mjs unpack --manifest … --out $FFAT for the same four packs, the umbrella; removed right after D1$([ $KEEP = 1 ] && echo " (kept: --keep)")
  d1         node --stack-size=8192 pipeline/snapshot/snapshot-probe.mjs --via-mem --snap $FSNAP/full.snap --lib $FSLIM, and --fresh-import --maximum-bytes $FAT_MAXIMUM --lib $FFAT, both --dump-messages on $L/full-d1.lean: identical messages, errors only on the fixtures' \`-- expect: error\` lines, the receipt's module count
  resident   node --stack-size=8192 pipeline/snapshot/resident-probe.mjs --snapshots init,full --mathlib
  candidate  a clone of $PUB (from another volume, a copy: its floor counts $PUB's size) with $FSTG promoted into it: $CAND; overlays snapshots/full-alone and snapshots/full-plain (full without optIn)
  next       the lanes on the candidate (docs/TESTING.md "All of Mathlib"), then: pipeline/release/adopt-full.sh --promote --id $ID --digest $DIG --public $PUB
EOF
  [ $grc = 0 ] || drop "$(printf '%s\n' "$gate" | tail -1)"
  [ $prc = 0 ] || drop "$(printf '%s\n' "$plan" | tail -1)"
  need_disk $FULL_START_GB "the stage${kept:+ ($kept)}" "$Q/work" "$prev"
  if [ $DRY = 1 ]; then echo "DRY RUN — inputs valid, nothing was fetched or written"; exit 0; fi

  FV_OURS=1 # set before the rm: a set it cuts short is no longer the earlier run's to keep
  rm -rf "$FV" && mkdir -p "$FREL/profiles" "$FSNAP" "$FSTG" || drop "cannot create $FV"
  [ "$prev" = 0 ] || need_disk $FULL_START_GB "the stage (measured again without the previous $FV)"
  say full-fetch
  local f m
  for f in "$W/release/profiles"/lean-core.* "$W/release/profiles"/mathlib-essential.*; do # the fetch keeps a present file of the right digest
    [ -f "$f" ] || continue; cp -cp "$f" "$FREL/profiles/" 2>/dev/null || cp -p "$f" "$FREL/profiles/" || drop "cannot copy $f into $FREL"
  done
  step fetch node "$T/cli.mjs" fetch --from "$SRC" --out "$FREL" --only lean-core,mathlib-essential,mathlib-game-extra,mathlib-rest,lists --id "$ID" --digest "$DIG"
  cmp -s "$FREL/release.json" "$W/release/release.json" || drop "the fetched release.json is not the adoption's $W/release/release.json"
  say full-receipt
  step receipt "${F[@]}" receipt --release "$W/release/release.json" --release-dir "$FREL" --lean-version "$LEANVER" --build-id "$BID" --out "$FV/receipt.json"
  grep -E '^(full-receipt ok|note:)' "$L/full-receipt.log"
  say full-slim-tree
  for m in lean-core mathlib-essential mathlib-game-extra mathlib-rest; do
    step "slim-$m" node "$T/cli.mjs" unpack --slim --manifest "$FREL/profiles/$m.manifest.json" --out "$FSLIM"
  done
  mkdir -p "$FSLIM/QED64" && cp -p "$W/lib-tree-slim/QED64/"* "$FSLIM/QED64/" || drop "the umbrella copy into $FSLIM failed"
  say full-audit
  step audit node pipeline/artifacts/olean-imports.mjs --audit "$FSLIM" --edges-out "$L/full-edges.tsv"
  grep -E '^import-all audit|outside Init' "$L/full-audit.log"
  step coverage "${F[@]}" coverage --receipt "$FV/receipt.json" --edges "$L/full-edges.tsv" --fixture "$Q/tests/fixtures/full-edges.lean"
  grep -E '^(d1 coverage ok|note:)' "$L/full-coverage.log"
  say full-bake
  need_disk $FULL_BAKE_GB "the bake, the fat tree and the candidate"
  clone_tree "$CURATED" "$FSTG/snapshots" || drop "cannot copy the curated set $CURATED into $FSTG/snapshots"
  step bake env -u QED64_RUNNER node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact "$W/artifact" --work "$FSNAP" --out "$FSTG/snapshots" \
    --name full --lib "$FSLIM" --reserve "$FULL_RESERVE" --probe "$FULL_PROBE" --roots "$UROOTS" --label "$FULL_LABEL" \
    --initial-bytes "$FULL_INITIAL" --maximum-bytes "$FULL_MAXIMUM" --opt-in
  grep -hE '^baked ' "$L/full-bake.log" | cut -c1-200
  ! grep -q '^bake-snapshot: verdict ' "$L/full-bake.log" || drop "the bake printed a Lean failure line (D6): $L/full-bake.log"
  ! grep -q 'is not made safe (HARDENING #96)' "$L/full-bake.log" || drop "the bake's runner could not split NODEFS transfers on this glue: $L/full-bake.log"
  say full-entry
  step entry "${F[@]}" entry --index "$FSTG/snapshots/index.json" --curated "$CURATED/index.json" --dir "$FSTG/snapshots" \
    --build-id "$BID" --imports "$FULL_IMPORTS" --roots "$UROOTS" --label "$FULL_LABEL" \
    --initial-bytes "$FULL_INITIAL" --maximum-bytes "$FULL_MAXIMUM" --repo "$Q"
  grep -E '^(full entry ok|full region|WARNING)' "$L/full-entry.log"
  say full-fat-tree
  need_disk $FULL_FAT_GB "the fat tree"
  FAT_MADE=1
  for m in lean-core mathlib-essential mathlib-game-extra mathlib-rest; do
    step "fat-$m" node "$T/cli.mjs" unpack --manifest "$FREL/profiles/$m.manifest.json" --out "$FFAT"
  done
  local ufat="$W/lib-tree/QED64"; [ -d "$ufat" ] || ufat="$W/lib-tree-slim/QED64"
  mkdir -p "$FFAT/QED64" && cp -p "$ufat/"* "$FFAT/QED64/" || drop "the umbrella copy into $FFAT failed"
  say full-d1
  step d1-probe "${F[@]}" d1-probe --index "$FSTG/snapshots/index.json" --fixture "$Q/tests/fixtures/full-edges.lean" --fixture "$Q/tests/fixtures/slim-stress.lean" --out "$L/full-d1.lean"
  local sp=(node --stack-size=8192 pipeline/snapshot/snapshot-probe.mjs --artifact "$W/artifact" --dump-messages --probe-file "$L/full-d1.lean")
  local re fe
  watched "$L/full-d1-region.log" "${sp[@]}" --via-mem --lib "$FSLIM" --snap "$FSNAP/full.snap" --budget-ms 600000; re=$?
  [ "$WATCHDOG_FIRED" = 0 ] || drop "d1-region: stopped by the memory watchdog ($L/full-d1-region.log)"
  watched "$L/full-d1-fat.log" "${sp[@]}" --fresh-import --maximum-bytes "$FAT_MAXIMUM" --lib "$FFAT" --budget-ms 1800000; fe=$?
  [ "$WATCHDOG_FIRED" = 0 ] || drop "d1-fat: stopped by the memory watchdog ($L/full-d1-fat.log)"
  if [ $KEEP = 0 ]; then rm -rf "$FFAT"; FAT_MADE=0; fi
  step d1 "${F[@]}" d1-verdict --probe "$L/full-d1.lean" --index "$FSTG/snapshots/index.json" --receipt "$FV/receipt.json" \
    --region "$L/full-d1-region.log" --region-exit "$re" --fat "$L/full-d1-fat.log" --fat-exit "$fe"
  tail -1 "$L/full-d1.log"
  say full-resident
  { ln -f "$W/snapshot/init.snap" "$FSNAP/init.snap" 2>/dev/null || cp -p "$W/snapshot/init.snap" "$FSNAP/init.snap"; } || drop "no init.snap beside full.snap"
  local rp=(node --stack-size=8192 pipeline/snapshot/resident-probe.mjs --artifact "$W/artifact" --lib "$FSLIM" --snap-dir "$FSNAP" --snapshots init,full --budget-ms 900000)
  step resident "${rp[@]}" --mathlib
  grep -q '^RESIDENT PROBE PASS ' "$L/full-resident.log" || drop "the resident cell on init,full printed no PASS ($L/full-resident.log)"
  say full-candidate
  # $CAND is a clone of --public; from another volume it is a byte copy onto work/'s (cp -c falls back), so its floor
  # counts --public's size too
  local pubgb=0; [ "$(fs_of "$PUB")" = "$(fs_of "$Q/work")" ] || pubgb=$(du -sk "$PUB" 2>/dev/null | awk '{print int(($1 + 1048575) / 1048576)}')
  pubgb=${pubgb:-0}
  need_disk $((2 + pubgb)) "the candidate's copy of full's .snapz$([ "$pubgb" = 0 ] || echo " and of --public, on another volume ($pubgb GB)")"
  CAND_MADE=1 # until the stage ends STAGED, the EXIT trap removes $CAND: a partial copy must not keep a volume full
  clone_tree "$STAGING/runtime" "$FSTG/runtime" && { [ ! -d "$STAGING/profiles" ] || clone_tree "$STAGING/profiles" "$FSTG/profiles"; } \
    && clone_tree "$PUB" "$CAND" || drop "the candidate served tree could not be made ($CAND)"
  step candidate node pipeline/release/promote-staging.mjs --staging "$FSTG" --public "$CAND"
  step overlay-alone "${F[@]}" overlay --public "$CAND" --name full-alone --only init,full
  step overlay-plain "${F[@]}" overlay --public "$CAND" --name full-plain
  "${F[@]}" fingerprint --staged "$FSTG/snapshots/index.json" --curated "$CURATED/index.json" > "$FV/staged.sha256" || drop "cannot record the staged set ($FV/staged.sha256)"
  local state; state="STAGED full: $(grep -m1 '^full entry ok: ' "$L/full-entry.log" | sed 's/^full entry ok: //'); $(tail -1 "$L/full-d1.log")"
  echo "$state" > "$FV/VERDICT"; CAND_MADE=0; echo "$state"
  cat <<EOF
  candidate served tree: $CAND (snapshots/index.json: init, mathlib, full with optIn)
    overlays, full without optIn: ?snapshots=snapshots/full-alone (init, full), ?snapshots=snapshots/full-plain (init, mathlib, full)
    serve it, read-only, as ROOT over a shell built from a worktree of this branch with the landing's tracked files
    applied from it (this branch rebased onto the pairing's curated landing: only public/snapshots/index.json =
    $CAND's; otherwise also the record and base tree of $W and $CAND's runtime manifest and profile index): the hardened
    edge answers both indexes from the shell build (docs/REBUILD.md §3c, "The lanes' shell")
  nothing under $STAGING or $PUB changed
  next: the lanes on the candidate (docs/TESTING.md "All of Mathlib"), then: pipeline/release/adopt-full.sh --promote --id $ID --digest $DIG --public $PUB
EOF
}

promote() {
  grep -q '^STAGED full' "$FV/VERDICT" 2>/dev/null || refuse "nothing is staged for $ID ($FV/VERDICT): run --stage first"
  [ "$("${F[@]}" fingerprint --staged "$FSTG/snapshots/index.json" --curated "$CURATED/index.json" 2>/dev/null)" = "$(cat "$FV/staged.sha256" 2>/dev/null)" ] \
    || refuse "the staged set or the curated set changed since --stage ($FV/staged.sha256): run --stage again"
  local gate grc; gate=$("${F[@]}" gate --repo "$Q" 2>&1); grc=$?
  cat <<EOF
adopt-full plan (--promote) for $ID: runtime $BID
  staged     $FSTG/snapshots: $(sed 's/^STAGED full: //' "$FV/VERDICT" | cut -c1-200)
  gate       $(printf '%s\n' "$gate" | tail -1)
  swap       $([ -d "$STAGING/snapshots.curated" ] && echo "$STAGING/snapshots (an earlier merged set) removed, $STAGING/snapshots.curated kept" || echo "$STAGING/snapshots kept as $STAGING/snapshots.curated"); a copy of $FSTG/snapshots becomes $STAGING/snapshots (a failure puts the curated set back there and re-promotes it: $PUB then serves no full)
  promote    node pipeline/release/promote-staging.mjs --staging $STAGING --public $PUB --dry-run, then without --dry-run (additive: copies full's .snapz, switches $PUB/snapshots/index.json)
  cleanup    $([ $KEEP = 1 ] && echo "none (--keep)" || echo "$FV except VERDICT, receipt.json and staged.sha256 (the logs stay in $L)")
  next       the landing steps (printed, not performed); the lanes on the candidate must have passed first
EOF
  [ $grc = 0 ] || drop "$(printf '%s\n' "$gate" | tail -1)"
  need_disk 2 "the promote's copy of full's .snapz" "$PUB"
  if [ $DRY = 1 ]; then echo "DRY RUN — inputs valid, nothing was written"; exit 0; fi
  say full-promote
  local landed=0 first=0 mb # the landing's facts, read before the swap: nothing below changes them
  [ "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).buildId' "$SERVED/runtime/runtime-manifest.json" 2>/dev/null)" = "$BID" ] && landed=1
  served_full || first=1
  mb=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).snapshots.find((e) => e.name === "full").transfer / 1e6 | 0' "$FSTG/snapshots/index.json")
  # SWAPPED=1 from the first change of $STAGING on, so any failure puts the curated set back (put_back; MOVED says how)
  if [ -d "$STAGING/snapshots.curated" ]; then SWAPPED=1; rm -rf "$STAGING/snapshots" || drop "cannot remove $STAGING/snapshots, an earlier merged set"
  else mv "$STAGING/snapshots" "$STAGING/snapshots.curated" || drop "cannot set the curated set aside in $STAGING"; MOVED=1; SWAPPED=1; fi
  clone_tree "$FSTG/snapshots" "$STAGING/snapshots" || drop "cannot copy the staged set into $STAGING/snapshots"
  step promote-dry node pipeline/release/promote-staging.mjs --staging "$STAGING" --public "$PUB" --dry-run
  step promote node pipeline/release/promote-staging.mjs --staging "$STAGING" --public "$PUB"
  PROMOTED=1; SWAPPED=0 # from here on a signal keeps the promote and cuts only what follows short (on_signal, exit 0)
  local state; state="PROMOTED full into $PUB: $(sed 's/^STAGED full: //' "$FV/VERDICT")"
  echo "$state" > "$FV/VERDICT"
  tail -2 "$L/full-promote.log"; echo "$state"
  cat <<EOF
Landing, by the operator (NOT performed here):
 0. Record: the lanes' results under HARDENING #100 (Part 3, Gates); at a new Mathlib pin, docs/SERVER-SLIM-REBAKE.md
    "The whole-Mathlib entry" from $L/full-receipt.log, $L/full-audit.log, $L/full-edges.tsv, $L/full-coverage.log,
    $L/full-d1.log and $L/full-entry.log$([ $first = 1 ] && printf '%s' "; and, at this FIRST landing of full, the checklist of docs/REBUILD.md §3c ('First landing')").
$([ $landed = 1 ] && echo " 1. cp $PUB/snapshots/index.json public/snapshots/index.json   (the pairing is landed here: the index is the only tracked file that changes)" \
  || echo " 1. Land $ID with it: adopt-release.sh's printed steps 1-6, whose step 3 copies $PUB/snapshots/index.json, full included.")
 2. npx vitest run --no-cache --configLoader runner tests/unit/served-index.test.ts && node pipeline/release/release-manifest.mjs --worktree > /dev/null
 3. One commit (the index and step 0's docs). Push nothing to main yet (docs/DEPLOY.md "Promote checklist").
 4. USER: the upload, then the push. scripts/upload-artifacts.sh sends the .snapz the index names, full's (about $mb MB)
    among them: $(upload_text)
    The deploy's guard refuses the push until every .snapz the committed index names, full's included, answers live.
    Before the push, note the commit the live /qed64-build.json names: it is step 5's <rollback-target main>.
 5. USER, from the second adoption that serves full on: delete superseded full.*.snapz from R2 by exact key,
    scripts/r2-full-cleanup.sh --live <live main> --rollback <rollback-target main>, then again with --delete
    (docs/DEPLOY.md "R2 clean-up").
EOF
  if [ $KEEP = 0 ]; then local x; for x in "$FV"/*; do case "${x##*/}" in VERDICT|receipt.json|staged.sha256) ;; *) rm -rf "$x";; esac; done; fi
  return 0 # promoted: a removal that failed above (rm said which) is no failure of --promote
}

case "$MODE" in stage) stage;; promote) promote;; esac
