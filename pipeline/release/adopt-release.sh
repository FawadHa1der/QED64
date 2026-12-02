#!/usr/bin/env bash
# Adopt a lean4-wasm64 release (plan step B2a): fetch and verify it, unpack the base trees, bake
# the two snapshots against its runtime (the mathlib entry declares the umbrella's roots, read from
# lib/snapshots.ts; docs/EMBEDDING.md §8), stage runtime + snapshots (+ packs when they change) under
# work/staging/<buildId>, promote them into an ISOLATED served tree and write base-tree.json.
# Replaces import-packs.sh and bump-chain.sh: the release already did packing, the
# pair/closure checks, the gate, chunking and the build id (docs/REBUILD.md §3).
#
#   pipeline/release/adopt-release.sh --id <lean-vX.Y.Z-hash> --digest sha256:<hex>
#     (--from <https://github.com/FawadHa1der/lean4/releases/download/<id>/> | --from-dir <release dir>)
#     --public <isolated served tree> [--tools <lean4-wasm64 dir>]
#     [--umbrella <dir with QED64/Essential.olean> (default embedding/umbrella) | --rebuild-umbrella] [--fat-tree]
#     [--gate] [--init-lib lean-lib|lean-core] [--allow-served] [--dry-run] [--keep]
#
# lean4-wasm64 runs only as a process: node <tools>/cli.mjs … (<tools>: --tools, else
# $LEAN4_WASM64_DIR, else node_modules/lean4-wasm64). Writes go to work/adopt/<id>/ ($W),
# work/staging/<buildId>/ and --public, never under the release dir, this checkout's or main's public/.
# An older package refuses a v2 release record whole (it fails closed), and its gate fails a newer runtime
# (lean4-wasm64 4.35.0-0bf1fb2's on lean-v4.36.0-e4ef493: S2, S6), so such a release is adopted with
# its own tools: a version difference is a note, a failed record fetch hints at the tgz; nothing is installed here.
# A runtime-only release (every served pack's raw digest is in release.packs) reuses the umbrella
# (--umbrella; default embedding/umbrella, the committed copy of the served one, review D9); otherwise
# --rebuild-umbrella recompiles it and the packs are staged too. The umbrella
# is QED64/Essential.olean plus the facets Lean wrote beside it: .olean.server (and .olean.private,
# fat tree only) exist only when it was compiled as a split `module`, which the 4.34 umbrella was
# (HARDENING #51); a legacy compile, as from 4.35 on, writes the one .olean (HARDENING #79).
# A reused umbrella must be the one embedding/base-tree.json names (every file of its top-level
# umbrella, by sha256 and size; review R6a), checked before anything is fetched: a stale copy is refused.
# --fat-tree also writes $W/lib-tree (no --slim). --dry-run validates and prints the plan, fetching
# and writing nothing. --keep keeps $W/release's chunks and pack parts after a successful run.
# --gate runs the package's gate on the new runtime BELOW the bakes, with QED64's slim lib tree, its
# resident-probe and the raw snapshots just baked (the R10 cells: the Mathlib header, resident Init, and
# the covered cell on these snapshots; architecture review R10, decided 2026-11-01). A gate that predates
# those flags (lean4-wasm64 before 4.35.0-0bf1fb2) ignores them and passes without those cells, so --gate
# first reads the gate's usage for them and refuses without: use the release's own tools.
# All of Mathlib (`full`, the opt-in entry; HARDENING #100) is never baked here: pipeline/release/adopt-full.sh adds it
# to a pairing this script adopted (docs/REBUILD.md §3c). While the served index serves an opt-in entry, the landing
# warns that landing this pairing as printed removes it, and prints adopt-full.sh's stage and promote for the pairing.
# Refusals: one stderr line `adopt-release: …`, exit 2. A failed step: ADOPT-FAIL <step>, exit 1.
# Env: QED64_PUBLIC_DIR (the served tree a release is compared with, default public/; read only),
# QED64_BASE_TREE (the served base tree a reused --umbrella must match, default embedding/base-tree.json;
# read only), QED64_ADOPT_IGNORE_DISK=1 (skip the free-space floor: 12 GB under work/, 16 GB with the fat tree).
set -u
Q=$(cd "$(dirname "$0")/../.." && pwd -P); cd "$Q" || exit 2
H=(node "$Q/pipeline/release/adopt-helper.mjs")
refuse() { echo "adopt-release: $1" >&2; exit 2; }
fail() { echo "ADOPT-FAIL $1"; exit 1; }
say() { echo "== $1 == $(date +%H:%M:%S)"; }
USAGE="usage: adopt-release.sh --id <id> --digest sha256:<hex> (--from <url> | --from-dir <dir>) --public <dir> [--tools <dir>] [--umbrella <dir> (default embedding/umbrella) | --rebuild-umbrella] [--fat-tree] [--gate] [--init-lib lean-lib|lean-core] [--allow-served] [--dry-run] [--keep]"
ID=""; DIG=""; SRC=""; FROMDIR=0; PUB=""; T=""; UMBD=""; REBUILD=0; FAT=0; GATE=0; INITLIB=lean-lib; ALLOW=(); DRY=0; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in --id|--digest|--from|--from-dir|--public|--tools|--umbrella|--init-lib) [ $# -ge 2 ] && [ -n "$2" ] || refuse "$1 needs a value";; esac
  case "$1" in
    --id) ID=$2; shift 2;; --digest) DIG=$2; shift 2;; --public) PUB=$2; shift 2;; --tools) T=$2; shift 2;;
    --from|--from-dir) [ -z "$SRC" ] || refuse "--from and --from-dir are exclusive"; SRC=$2; [ "$1" = --from-dir ] && FROMDIR=1; shift 2;;
    --umbrella) UMBD=$2; shift 2;; --init-lib) INITLIB=$2; shift 2;; --rebuild-umbrella) REBUILD=1; shift;; --fat-tree) FAT=1; shift;;
    --gate) GATE=1; shift;; --allow-served) ALLOW=(--allow-served); shift;; --dry-run) DRY=1; shift;; --keep) KEEP=1; shift;;
    -h|--help) echo "$USAGE"; exit 0;;
    *) refuse "unknown argument $1 — $USAGE";;
  esac
done
[ -n "$ID" ] || refuse "--id <release id> is required"
[ -n "$DIG" ] || refuse "--digest sha256:<64 hex> is required: a release is pinned by id AND digest"
echo "$ID" | grep -Eq '^lean-v[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*$' || refuse "--id $ID is not a release id (lean-v<x.y.z>-…)"
echo "$DIG" | grep -Eq '^sha256:[0-9a-f]{64}$' || refuse "--digest $DIG is not sha256:<64 lowercase hex>"
[ -n "$SRC" ] || refuse "--from <release URL> or --from-dir <release dir> is required"
[ -n "$PUB" ] || refuse "--public <isolated served tree> is required"
case "$INITLIB" in lean-lib|lean-core) ;; *) refuse "--init-lib is lean-lib or lean-core, not $INITLIB";; esac
[ -z "$UMBD" ] || [ $REBUILD = 0 ] || refuse "--umbrella and --rebuild-umbrella are exclusive"
UMB_DEFAULT=0; [ -n "$UMBD" ] || [ $REBUILD = 1 ] || { UMBD="$Q/embedding/umbrella"; UMB_DEFAULT=1; } # D9: the committed copy of the served umbrella
T=${T:-${LEAN4_WASM64_DIR:-$Q/node_modules/lean4-wasm64}}
node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name === "lean4-wasm64" ? 0 : 1)' "$T/package.json" 2>/dev/null && [ -f "$T/cli.mjs" ] \
  || refuse "lean4-wasm64 not found at $T — pass --tools <package dir>, set LEAN4_WASM64_DIR, or install it: npm i -D <release tgz URL> (toolchain/lean4-wasm64-release.json names it)"
T=$(cd "$T" && pwd -P); TV=$(node "$T/cli.mjs" --version 2>/dev/null) || refuse "node $T/cli.mjs --version failed: not a usable lean4-wasm64"
if [ $FROMDIR = 1 ]; then [ -f "$SRC/release.json" ] || refuse "--from-dir $SRC holds no release.json"; SRC=$(cd "$SRC" && pwd -P)
else echo "$SRC" | grep -Eq '^https://' || refuse "--from $SRC is not an https:// URL (a local release dir is --from-dir)"; fi
MAIN=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); MAIN=${MAIN%/.git}
for d in work work/adopt work/staging; do [ ! -L "$d" ] || refuse "$Q/$d is a symlink: the adoption writes only into this checkout's own work/"; done
FORBID=(--forbid "$Q/public" --forbid "$Q/work/adopt" --forbid "$Q/work/staging"); [ -n "$MAIN" ] && FORBID+=(--forbid "$MAIN/public"); [ $FROMDIR = 1 ] && FORBID+=(--forbid "$SRC")
"${H[@]}" confine --public "$PUB" "${FORBID[@]}" || exit 2 # also: the served layout is filled (every listed profile manifest)
PUB=$(cd "$PUB" && pwd -P)
case "$Q/" in "$SRC/"*) refuse "this checkout lies inside the release dir $SRC, which is never written";; esac
W="$Q/work/adopt/$ID"; SERVED=${QED64_PUBLIC_DIR:-$Q/public}; FLOOR=$(node -p 'require("./embedding/closure.json").runtime.minKernelPatch')
BT=${QED64_BASE_TREE:-$Q/embedding/base-tree.json}
# The roots the stock umbrella entry declares (docs/EMBEDDING.md §8; review D10): the shared list the page falls back to, read from its one definition.
UROOTS=$(node --input-type=module -e 'const { pathToFileURL } = await import("node:url"); console.log((await import(pathToFileURL(process.argv[1]).href)).LEGACY_UMBRELLA_ROOTS.join(","))' "$Q/lib/snapshots.ts" 2>/dev/null) && [ -n "$UROOTS" ] \
  || refuse "cannot read LEGACY_UMBRELLA_ROOTS from $Q/lib/snapshots.ts (the file must stay import-free and export the list, and Node must strip its types: by default from 22.18 and 23.6 on; this is $(node --version))"
patch_ge() { echo "$1 $2" | awk '{ if ($1 !~ /^[0-9][0-9][0-9][0-9][a-z]?$/ || $2 !~ /^[0-9][0-9][0-9][0-9][a-z]?$/) exit 2;
  na = substr($1, 1, 4) + 0; nb = substr($2, 1, 4) + 0; exit (na > nb || (na == nb && substr($1, 5) >= substr($2, 5))) ? 0 : 1 }'; }
realdir() { # <dir under work/>: absent, or a real dir with no link 3 levels down (rm -rf, unpack and cp would go through it)
  [ ! -L "$1" ] || refuse "$1 is a symlink: the adoption writes only into this checkout's own work/"
  [ -d "$1" ] || return 0; [ "$(cd "$1" && pwd -P)" = "$1" ] || refuse "$1 resolves outside $Q/work"
  local l; l=$(find "$1" -mindepth 1 -maxdepth 3 -type l -print -quit); [ -z "$l" ] || refuse "$l is a symlink: a rerun would delete, unpack or copy through it into another tree"
}
checkrecord() { # <release.json>: the pin, the floor, the served check and the umbrella mode
  LINE=$("${H[@]}" record --release "$1" --id "$ID" --digest "$DIG" --served "$SERVED" --init-lib "$INITLIB" ${ALLOW[@]+"${ALLOW[@]}"}) || exit 2
  IFS=$'\t' read -r _ _ BID PATCH KCOMMIT LEANVER MODE RTV <<< "$LINE" # RTV, the record's tools.version, may be empty: last, as tab is IFS whitespace
  patch_ge "$PATCH" "$FLOOR" || refuse "the release's kernel.patch $PATCH is below embedding/closure.json runtime.minKernelPatch $FLOOR"
  if [ "$MODE" = runtime-only ]; then
    [ $REBUILD = 0 ] || refuse "a runtime-only release reuses the served umbrella: pass --umbrella <dir>, not --rebuild-umbrella (a recompile changes the base tree's bytes)"
  else
    [ $REBUILD = 1 ] || refuse "the release's packs are not the served ones: pass --rebuild-umbrella (the umbrella is compiled from the new packs)"
    FAT=1
  fi
}
own_tools() { # <version>: how to run a release's own tools, printed and never run here. Where its tgz lies is the package's layout
  # rule: a GitHub release's assets are flat, a served tree keeps tools/, and a local dir is served when it holds runtime/
  local d=tools/
  if [ $FROMDIR = 1 ]; then [ -d "$SRC/runtime" ] || d=; else case "$SRC" in */releases/download/*) d=;; esac; fi
  echo "install the release's own tgz in a scratch dir (npm install --prefix <scratch dir> ${SRC%/}/${d}lean4-wasm64-$1.tgz) and pass --tools <scratch dir>/node_modules/lean4-wasm64"
}
tools_note() { # a note, not a refusal: older tools still read a v1 record, and an adoption may use another tools version
  [ -z "$RTV" ] || [ "$RTV" = "$TV" ] || echo "note: the tools here are lean4-wasm64 $TV, the record names $RTV (an older package refuses a v2 record whole, and its gate fails a newer runtime): to run those, $(own_tools "$RTV")"
}
copy_umbrella() { # <src> <W> <fat 0|1> <notes>: the umbrella into each lib tree's QED64/ (HARDENING #79): Essential.olean,
  # its .olean.server when the source has one (a split `module` compile), and into the fat tree its .olean.private
  local src=$1 w=$2 fat=$3 notes=$4 t
  [ -s "$src/Essential.olean" ] || { echo "umbrella: $src/Essential.olean is absent or empty"; return 1; }
  for t in lib-tree-slim $([ "$fat" = 1 ] && echo lib-tree); do
    { mkdir -p "$w/$t/QED64" && cp "$src/Essential.olean" "$w/$t/QED64/" && { [ ! -f "$src/Essential.olean.server" ] || cp "$src/Essential.olean.server" "$w/$t/QED64/"; }; } \
      || { echo "umbrella: the copy into $w/$t failed"; return 1; }
  done
  [ -f "$src/Essential.olean.server" ] || echo "note: $src has no Essential.olean.server: the umbrella is one legacy .olean (Lean splits a \`module\` only)" | tee -a "$notes"
  [ "$fat" = 1 ] || return 0
  if [ -f "$src/Essential.olean.private" ]; then cp "$src/Essential.olean.private" "$w/lib-tree/QED64/" || { echo "umbrella: the copy into $w/lib-tree failed"; return 1; }
  else echo "note: $src has no Essential.olean.private: $w/lib-tree carries the slim tree's umbrella files only" | tee -a "$notes"; fi
}
full_warning() { # HARDENING #100: the landing's WARNING while the served index serves an opt-in entry (All of Mathlib):
  # $PUB's index, which landing step 3 copies, lacks it, so landing as printed would remove it from the site
  node -e 'const i = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit((i.snapshots ?? []).some((e) => e && typeof e === "object" && Object.hasOwn(e, "optIn")) ? 0 : 1)' "$SERVED/snapshots/index.json" 2>/dev/null || return 0
  cat <<EOF
 WARNING: the served index serves All of Mathlib (full), and $PUB/snapshots/index.json does not: step 3 would remove it
    from the site (the kill switch, docs/DEPLOY.md "All of Mathlib"). Before step 1, add it to this pairing, each step
    under the host lock (docs/REBUILD.md §3c, "Later pairings"):
      MIN_FREE_GB=16 <the host lock script> qed64-adopt-full-stage pipeline/release/adopt-full.sh --stage --id $ID --digest $DIG $([ "$FROMDIR" = 1 ] && echo --from-dir || echo --from) $SRC --public $PUB --tools $T
      the later-pairing lanes on the candidate it prints (docs/TESTING.md "All of Mathlib"), then
      MIN_FREE_GB=16 <the host lock script> qed64-adopt-full-promote pipeline/release/adopt-full.sh --promote --id $ID --digest $DIG --public $PUB
    Landing without it needs the user's OK.
EOF
}
BID="?"; PATCH="?"; KCOMMIT="?"; LEANVER="?"; MODE="?"; RTV=""
if [ $FROMDIR = 1 ]; then checkrecord "$SRC/release.json"; fi
if [ -n "$UMBD" ]; then [ -s "$UMBD/QED64/Essential.olean" ] || refuse "$([ $UMB_DEFAULT = 1 ] && echo "$UMBD (the default --umbrella: the committed copy of the served umbrella) has no QED64/Essential.olean — restore it (git checkout -- embedding/umbrella) or pass --umbrella <dir>" || echo "--umbrella $UMBD has no QED64/Essential.olean")"; UMBD=$(cd "$UMBD" && pwd -P)
  case "$UMBD/" in "$Q/work/adopt/"*|"$Q/work/staging/"*) refuse "--umbrella $UMBD lies inside $Q/work/adopt or work/staging, which an adoption deletes and rewrites: copy the umbrella out first";; esac
  "${H[@]}" umbrella --umbrella "$UMBD" --base-tree "$BT" || exit 2; fi # R6a: the served umbrella's bytes, before hours of bakes
# R10's flags need a gate that knows them: an older one looks its flags up and ignores the rest, so its GATE PASSED would
# hold none of block 7's cells. Asked before anything is fetched, from the gate's own usage text.
if [ $GATE = 1 ] && ! node "$T/cli.mjs" gate --help 2>&1 | grep -q -- '--resident-snap-dir'; then
  refuse "--gate needs a gate that runs the R10 cells (--mathlib-lib, --resident-probe, --resident-snap-dir); lean4-wasm64 $TV's gate does not list them and would pass without them: $(own_tools "${RTV:-${ID#lean-v}}")"
fi
derive() { # what follows from the record: re-run once a URL release's record is fetched
  STAGING="$Q/work/staging/$BID"; NEED_GB=12; [ $FAT = 1 ] && NEED_GB=16
  SKIP=""; [ "$MODE" = runtime-only ] && SKIP=" --skip-packs"; TREES="core-lib-slim lib-tree-slim"; [ $FAT = 1 ] && TREES="$TREES lib-tree"
  USRC="$UMBD/QED64"; [ $REBUILD = 1 ] && USRC="$W/umbrella"
  BAKE=(node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact "$W/artifact" --work "$W/snapshot" --out "$STAGING/snapshots")
  realdir "$W"; [ "$BID" = "?" ] || realdir "$STAGING"
}
derive; R="$W/release/profiles"
free_kb() { df -Pk "$([ -d "$Q/work" ] && echo "$Q/work" || echo "$Q")" | awk 'NR==2{print $4}'; }; FREE_KB=$(free_kb) # work/ may not exist yet
cat <<EOF
plan for $ID: runtime $BID, Lean $LEANVER, kernel $KCOMMIT (patch $PATCH, floor $FLOOR), $MODE; lean4-wasm64 $TV at $T
  work     $W
  staging  $STAGING
  public   $PUB
  disk     $((${FREE_KB:-0} / 1048576)) GB free under $Q/work, floor $NEED_GB GB
  fetch           node $T/cli.mjs fetch --from $SRC --out $W/release --only runtime-chunks,lean-lib,lean-core,mathlib-essential --id $ID --digest $DIG
                  node $T/cli.mjs fetch --from $SRC --out $W/artifact --only runtime --id $ID --digest $DIG
  verify          $([ $FROMDIR = 1 ] && echo "node $T/cli.mjs verify --release $SRC$SKIP" || echo "skipped: --from is a URL (the fetch verifies every file against the pinned record)")
  checks          the --id/--digest pin, kernel.patch >= $FLOOR, runtime not the served one${ALLOW[@]+" (--allow-served: a rehearsal)"}, umbrella mode$([ -n "$UMBD" ] && echo " (--umbrella = $BT's umbrella, by sha256 and size)"); before the fetch: node pipeline/release/verify-release.mjs --public $PUB (read only)
  artifact-lib    rm -rf $W/artifact/lib; node $T/cli.mjs unpack --manifest $R/lean-lib.manifest.json --out $W/artifact/lib/lean
  base-trees      rm -rf $(for t in $TREES; do printf '%s ' "$W/$t"; done)
                  node $T/cli.mjs unpack --slim --manifest $R/$INITLIB.manifest.json --out $W/core-lib-slim
                  node $T/cli.mjs unpack --slim --manifest $R/{lean-core,mathlib-essential}.manifest.json --out $W/lib-tree-slim$([ $FAT = 1 ] && printf '\n                  node %s unpack --manifest %s/{lean-core,mathlib-essential}.manifest.json --out %s/lib-tree' "$T/cli.mjs" "$R" "$W")
  umbrella        $([ $REBUILD = 1 ] && echo "node pipeline/artifacts/gen-umbrella.mjs --manifest $R/mathlib-essential.manifest.json --out $USRC/Essential.lean; node pipeline/snapshot/supervised-run.mjs --target $USRC/Essential.olean -- --artifact $W/artifact --work $USRC --lib $W/lib-tree -- -o /work/Essential.olean /work/Essential.lean; then " || echo "reuse ")cp $USRC/Essential.olean$(if [ $REBUILD = 1 ]; then echo " (+ .olean.server if the compile writes one)"; elif [ -f "$USRC/Essential.olean.server" ]; then echo "{,.server}"; fi) → $(for t in $TREES; do [ $t = core-lib-slim ] || printf '%s ' "$W/$t/QED64/"; done)$([ $FAT = 1 ] && echo " (+ Essential.olean.private into lib-tree: $([ $REBUILD = 1 ] && echo "if the compile writes one" || { [ -f "$USRC/Essential.olean.private" ] && echo present || echo "ABSENT in the source"; }))")$([ $REBUILD = 1 ] && echo "; node pipeline/artifacts/olean-imports.mjs --audit $W/lib-tree")
  base-tree       node pipeline/release/adopt-helper.mjs base-tree → $W/base-tree.json (packs, umbrella sha256/bytes, tree digests of: $TREES)
  bake-init       ${BAKE[*]} --name init --lib $W/core-lib-slim --reserve 1073741824
  bake-mathlib    ${BAKE[*]} --name mathlib --lib $W/lib-tree-slim --reserve 3221225472 --probe 'import QED64.Essential' --roots $UROOTS  (a 'bake-snapshot: verdict' line in either bake log fails the adoption: the D6 notice)
  gate            $([ $GATE = 1 ] && echo "node $T/cli.mjs gate --artifact $W/artifact --mathlib-lib $W/lib-tree-slim --resident-probe $Q/pipeline/snapshot/resident-probe.mjs --resident-snap-dir $W/snapshot > $W/logs/gate.log (' ok ' lines and GATE PASSED; below the bakes: its covered cell runs on them)" || echo "skipped (no --gate; recommended for an unpublished release)")
  stage-runtime   cp $W/release/runtime/runtime-manifest.json + chunks/ → $STAGING/runtime/ (no chunker, no restamp)
  stage-profiles  $([ "$MODE" = packs-change ] && echo "node pipeline/release/stage-profiles.mjs --packs $R --build-id $BID --lean-version $LEANVER --expect-modules $W/release/lists/essential-modules.txt --out $STAGING/profiles" || echo "none: the served packs stay (a kernel-only promote re-points profiles/index.json)")
  pairing         the staged runtime manifest and both snapshot entries name $BID, Lean $LEANVER
  promote         node pipeline/release/promote-staging.mjs --staging $STAGING --public $PUB --dry-run, then without --dry-run
                  node pipeline/release/verify-release.mjs --public $PUB; cmp $PUB/runtime/runtime-manifest.json $W/release/runtime/runtime-manifest.json
  next            print the operator's landing steps (not performed)$([ "$MODE" = packs-change ] && echo ", led by the required slim-bake audit")
EOF
[ $FROMDIR = 0 ] || tools_note # after every refusal of the plan: a refusal prints nothing on stdout
if [ $DRY = 1 ]; then echo "DRY RUN — inputs valid, nothing was fetched or written"; exit 0; fi
pkg() { node "$T/cli.mjs" "$@"; }
RECLOG=""
if [ $FROMDIR = 0 ]; then # the record first: the package writes nothing before the pin holds; a pin mismatch is a refusal
  say fetch-record
  RECLOG=$(pkg fetch --from "$SRC" --out "$W/release" --only lists --id "$ID" --digest "$DIG" 2>&1) || {
    E=$(printf '%s\n' "$RECLOG" | grep -E '^fetch: (release is |release\.json digest is )' | head -1); [ -z "$E" ] || refuse "$E"
    printf '%s\n' "$RECLOG" | tail -8
    # The record went unread, so its tools.version is unknown; the id carries the same version (the kernel's rule S5, formats/release.md).
    # Tools already of that version have nothing to install: the failure is something else, so no hint.
    [ "$TV" = "${ID#lean-v}" ] || echo "hint: an older package refuses a newer release record whole: if that is what failed here (these tools are lean4-wasm64 $TV), $(own_tools "${ID#lean-v}")"
    fail "fetch-record (the release record at $SRC)"; }
  checkrecord "$W/release/release.json"; derive; FREE_KB=$(free_kb); echo "record: runtime $BID, kernel.patch $PATCH, $MODE"; tools_note
fi
[ "${FREE_KB:-0}" -ge $((NEED_GB * 1048576)) ] || [ -n "${QED64_ADOPT_IGNORE_DISK:-}" ] || fail "disk: less than $NEED_GB GB free under $Q/work (set QED64_ADOPT_IGNORE_DISK=1 to override)"
mkdir -p "$W/logs" || fail "cannot create $W"; L="$W/logs"; [ -z "$RECLOG" ] || printf '%s\n' "$RECLOG" > "$L/fetch-record.log"
step() { local name=$1; shift; "$@" > "$L/$name.log" 2>&1 || { tail -8 "$L/$name.log"; fail "$name ($L/$name.log)"; }; }
say verify-public # the isolated tree must already pass what the promote and the final verify demand
node pipeline/release/verify-release.mjs --public "$PUB" > "$L/verify-public-before.log" 2>&1 || refuse "--public $PUB fails verify-release.mjs ($L/verify-public-before.log: $(grep -m1 -E '^FAIL|Error' "$L/verify-public-before.log" | cut -c1-120)) — fill the isolated tree first: npm run -s fetch:artifacts -- --out $PUB --with-manifests [--release <the served release>]"
say fetch
step fetch-release pkg fetch --from "$SRC" --out "$W/release" --only runtime-chunks,lean-lib,lean-core,mathlib-essential --id "$ID" --digest "$DIG"
step fetch-artifact pkg fetch --from "$SRC" --out "$W/artifact" --only runtime --id "$ID" --digest "$DIG"
[ "$MODE" = runtime-only ] || step fetch-lists pkg fetch --from "$SRC" --out "$W/release" --only lists --id "$ID" --digest "$DIG"
checkrecord "$W/release/release.json"; [ "$STAGING" = "$Q/work/staging/$BID" ] || fail "the fetched record names runtime $BID, not the one planned"
if [ $FROMDIR = 1 ]; then say verify; step verify pkg verify --release "$SRC"${SKIP}; grep -E '^RELEASE' "$L/verify.log"; fi
say artifact-lib; rm -rf "$W/artifact/lib"; step artifact-lib pkg unpack --manifest "$R/lean-lib.manifest.json" --out "$W/artifact/lib/lean"
[ -n "$(find "$W/artifact/lib/lean" -name '*.ilean' -print -quit)" ] || echo "note: lean-lib carries no .ilean files: the persistent-path test's patch-0010 check (docs/TESTING.md) is skipped on $W/artifact, not failed (the test runs)" | tee -a "$L/notes.log"
say base-trees; for t in $TREES; do rm -rf "${W:?}/$t"; done
step core-lib-slim pkg unpack --slim --manifest "$R/$INITLIB.manifest.json" --out "$W/core-lib-slim"
for m in lean-core mathlib-essential; do
  step "lib-tree-slim-$m" pkg unpack --slim --manifest "$R/$m.manifest.json" --out "$W/lib-tree-slim"
  [ $FAT = 0 ] || step "lib-tree-$m" pkg unpack --manifest "$R/$m.manifest.json" --out "$W/lib-tree"
done
say umbrella
if [ $REBUILD = 1 ]; then
  rm -rf "$USRC"; mkdir -p "$USRC"; step umbrella-gen node pipeline/artifacts/gen-umbrella.mjs --manifest "$R/mathlib-essential.manifest.json" --out "$USRC/Essential.lean"
  step umbrella-compile node pipeline/snapshot/supervised-run.mjs --target "$USRC/Essential.olean" -- --artifact "$W/artifact" --work "$USRC" --lib "$W/lib-tree" -- -o /work/Essential.olean /work/Essential.lean
fi
copy_umbrella "$USRC" "$W" "$FAT" "$L/notes.log" || fail "umbrella copy"
[ $REBUILD = 0 ] || { step audit node pipeline/artifacts/olean-imports.mjs --audit "$W/lib-tree"; grep -E '^import-all audit|outside Init' "$L/audit.log"; }
say base-tree; step base-tree "${H[@]}" base-tree --work "$W" --release "$W/release/release.json" --init-lib "$INITLIB" --umbrella-source "$([ $REBUILD = 1 ] && echo "rebuilt with $BID" || echo "reused from ${UMBD#"$Q"/}")" $([ $FAT = 1 ] && echo --fat); cat "$L/base-tree.log"
rm -rf "$STAGING"; mkdir -p "$STAGING/runtime" || fail "cannot create $STAGING"
say bake-init; step bake-init "${BAKE[@]}" --name init --lib "$W/core-lib-slim" --reserve 1073741824
say bake-mathlib; step bake-mathlib "${BAKE[@]}" --name mathlib --lib "$W/lib-tree-slim" --reserve 3221225472 --probe 'import QED64.Essential' --roots "$UROOTS"
grep -hE '^baked' "$L/bake-init.log" "$L/bake-mathlib.log" | cut -c1-200
# D6 notice: a Lean failure line fails QED64's own adoption now (the bake itself exits 1 on one after one downstream re-pin)
if grep -h '^bake-snapshot: verdict ' "$L/bake-init.log" "$L/bake-mathlib.log"; then fail "a bake printed a Lean failure line (docs/CLI-CONTRACT.md, bake-snapshot): $L/bake-init.log, $L/bake-mathlib.log"; fi
# R10: one gate run below the bakes, so its covered cell runs on the raw snapshots just baked; a failure stops before staging the runtime
[ $GATE = 0 ] || { say gate; pkg gate --artifact "$W/artifact" --mathlib-lib "$W/lib-tree-slim" --resident-probe "$Q/pipeline/snapshot/resident-probe.mjs" --resident-snap-dir "$W/snapshot" > "$L/gate.log" 2>&1; GRC=$?
  grep -E '^(FAIL| ok )' "$L/gate.log"
  [ $GRC != 2 ] || { echo "note: the gate refused its inputs (exit 2):"; grep -m3 '^gate: ' "$L/gate.log"; }
  grep -q '^ ok ' "$L/gate.log" && grep -q '^GATE PASSED' "$L/gate.log" || fail "gate ($L/gate.log)"; }
say stage-runtime; cp "$W/release/runtime/runtime-manifest.json" "$STAGING/runtime/" && cp -R "$W/release/runtime/chunks" "$STAGING/runtime/" || fail "stage-runtime"
[ "$MODE" = runtime-only ] || { say stage-profiles; step stage-profiles node pipeline/release/stage-profiles.mjs --packs "$R" --build-id "$BID" --lean-version "$LEANVER" --expect-modules "$W/release/lists/essential-modules.txt" --out "$STAGING/profiles"; tail -1 "$L/stage-profiles.log"; }
say pairing
node -e '
  const fs = require("fs"); const [dir, id, ver] = process.argv.slice(1);
  const rt = JSON.parse(fs.readFileSync(`${dir}/runtime/runtime-manifest.json`, "utf8"));
  const sn = JSON.parse(fs.readFileSync(`${dir}/snapshots/index.json`, "utf8"));
  const bad = [];
  if (rt.buildId !== id) bad.push(`runtime manifest is ${rt.buildId}`);
  if (rt.leanVersion !== ver) bad.push(`runtime manifest says Lean ${rt.leanVersion}`);
  for (const name of ["init", "mathlib"]) {
    const e = sn.snapshots.find((s) => s.name === name);
    if (!e) bad.push(`no ${name} snapshot in the staged index`);
    else if (e.runtime !== id) bad.push(`${name} snapshot is paired with ${e.runtime}`);
  }
  if (bad.length) { console.error(bad.join("; ")); process.exit(1); }
  console.log(`staged pairing ${id}: ` + sn.snapshots.map((s) => `${s.name} ${s.bytes} raw / ${s.transfer} wire`).join(", "));
' "$STAGING" "$BID" "$LEANVER" || fail "the staged pairing under $STAGING is not complete"
say promote
step promote-dry node pipeline/release/promote-staging.mjs --staging "$STAGING" --public "$PUB" --dry-run; tail -2 "$L/promote-dry.log"
step promote node pipeline/release/promote-staging.mjs --staging "$STAGING" --public "$PUB"; tail -3 "$L/promote.log"
step verify-public node pipeline/release/verify-release.mjs --public "$PUB"; tail -2 "$L/verify-public.log"
cmp "$PUB/runtime/runtime-manifest.json" "$W/release/runtime/runtime-manifest.json" || fail "the promoted runtime manifest is not the release's bytes"
[ $KEEP = 1 ] || rm -rf "$W/release/runtime/chunks" "$R"/*.part-[0-9]*
cat <<EOF

ADOPT-STAGED $ID — runtime $BID promoted into $PUB (nothing under this checkout's or main's public/ was touched)
  artifact $W/artifact   base trees $(for t in $TREES; do printf '%s ' "$W/$t"; done)  raw snapshots $W/snapshot
Landing, by the operator (NOT performed here):
EOF
[ "$MODE" = runtime-only ] || cat <<EOF
 0. SLIM-BAKE AUDIT, required at every Mathlib pin (docs/SERVER-SLIM-REBAKE.md): both snapshots were baked from trees WITHOUT *.olean.private.
    a. $L/bake-mathlib.log: every module of the umbrella imported (a Lean failure line already failed the bake step).
    b. $L/audit.log: the \`import all\` edges; new ones outside Init/Std/Lean reach into private facets (\`import all M\` fails on slim).
    c. Differential (kernel reduction, rfl / decide / simp unfolding a non-@[expose] def, is where slim and fat disagree: "unknown
       constant"): compare the slim snapshot with a FRESH IMPORT of the fat tree (a fat snapshot no longer bakes on this runtime:
       docs/SERVER-SLIM-REBAKE.md), messages byte for byte, on the battery's Mathlib cases and a stress file:
         node --stack-size=8192 pipeline/snapshot/snapshot-probe.mjs --via-mem --artifact $W/artifact --lib $W/lib-tree-slim --snap $W/snapshot/mathlib.snap --probe-file <stress.lean>
         node --stack-size=8192 pipeline/snapshot/snapshot-probe.mjs --fresh-import --budget-ms <large: the import's> --artifact $W/artifact --lib $W/lib-tree --probe-file <stress.lean>
       Identical: ship slim and record the audit (pin, date, counts) in docs/SERVER-SLIM-REBAKE.md. Different: do not land; record
       both outputs there and take it to the user (the fat-bake fallback went with the fat snapshot).
EOF
full_warning
UPDIR=$(dirname "$PUB"); if [ "$(basename "$PUB")" = public ] && [ -x "$UPDIR/scripts/upload-artifacts.sh" ]; then UPLOAD="(cd $UPDIR && scripts/upload-artifacts.sh)"
else UPLOAD="first promote the same staging into the uploading checkout's own real public/ (node pipeline/release/promote-staging.mjs --staging $STAGING --public <checkout>/public: verified, additive), then scripts/upload-artifacts.sh there"; fi
cat <<EOF
 1. cp $W/release/release.json toolchain/lean4-wasm64-release.json
 2. cp $W/base-tree.json embedding/base-tree.json   (release-manifest.mjs reads both; the record's kernel.commit is the kernel pin)
$([ $REBUILD = 1 ] && echo "    and the umbrella's committed copy, its only off-host one once pushed (D9): rm -f embedding/umbrella/QED64/Essential.olean*; cp $USRC/Essential.olean* embedding/umbrella/QED64/" || echo "    (embedding/umbrella/QED64/ stays: the reused umbrella was checked against embedding/base-tree.json)")
 3. cp $PUB/runtime/runtime-manifest.json public/runtime/; cp $PUB/snapshots/index.json public/snapshots/; cp $PUB/profiles/index.json public/profiles/$([ "$MODE" = runtime-only ] || echo " (+ the two pack manifests)")
 4. once published: npm install --package-lock-only -D https://github.com/FawadHa1der/lean4/releases/download/$ID/lean4-wasm64-${RTV:-$TV}.tgz
 5. nothing more for the Worker: infra/worker.js imports the record of step 1 (plan B2b); check: npx vitest run tests/unit/toolchain-pin.test.ts
    and node pipeline/release/release-manifest.mjs --worktree > /dev/null (refuses a record, base tree and served manifests that disagree)
 6. USER: the release's owner uploads lean4-wasm64/$ID/ to R2 first; then upload, then push and deploy. scripts/upload-artifacts.sh
    reads only its own checkout's public/ and uploads only the .snapz the snapshot index names (the runtime and the packs are
    the release's, under lean4-wasm64/$ID/; the two indexes ship with the deploy), so the new .snapz must be in that public/: $UPLOAD
    Commit steps 1-3 in one commit first; the push then deploys the shell, the Worker's record and both indexes in one Worker
    version, and its guard (scripts/deploy-guard.mjs) refuses the deploy until every .snapz the committed index names answers
    on the live origin (docs/DEPLOY.md "Atomic deploys")
EOF
