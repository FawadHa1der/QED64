# Rebuilding the entire toolchain from source

Everything a stranger with a fresh clone needs to reproduce the served
runtime, library packs, and snapshots. Nothing lives only in a Docker
image or on the original author's machine: the patched compiler is the
commit named by the pinned release record `toolchain/lean4-wasm64-release.json`
(`kernel.commit`) on branch `qed64-wasm64` of
`github.com/FawadHa1der/lean4` (real git history on top of
`cauli/lean4@5732b84`; local checkout `~/code/wasm64-lean-kernel`), the
build environment is the Dockerfile under `docker-wasm64/` in that tree, and
every downstream artifact is a function of those, with two caveats:

- A `.snapz`'s bytes, and so its digest name, also depend on the host's zlib
  build. A changed name costs a re-download, never a wrong load, because the
  cache key is the digest.
- Bakes are not yet shown byte-identical across rebuilds: 3 of 14
  proof-sheets entries differed by about 35 bytes in one rebuild on
  2026-10-09 (the proof sheets' README).

> Last checked against the tree on 2026-10-06. The one-command form of
> sections 1-3 for a published (or staged) lean4-wasm64 release is
> `pipeline/release/adopt-release.sh` (§3), which replaced
> `pipeline/release/import-packs.sh` and `bump-chain.sh` in plan step B2a:
> the release already packs, checks the pair, gates, chunks and names the
> build.

## What is where

| Thing | Lives in | Committed? |
|---|---|---|
| The toolchain release QED64 serves and tests against | `toolchain/lean4-wasm64-release.json` (a byte copy of that release's `release.json`, schema `lean4-wasm64.release/v1`) | yes |
| The kernel commit to build | the record's `kernel.commit` (40 hex) and `kernel.patch`; `qed64.release/v1` `toolchain.kernel.commit` (docs/RELEASE-BUNDLE.md). `pipeline/toolchain/KERNEL-PIN` was retired in 2026-10 (plan B2c; it is in git history) | yes |
| The base trees the snapshots were baked from | `embedding/base-tree.json` (`qed64.base-tree/v1`, §3 step 6), and the umbrella's bytes beside it, `embedding/umbrella/QED64/Essential.olean` (the files base-tree.json names; checked against it by `tests/unit/adopt-release.test.ts` and by every runtime-only adoption) | yes |
| Patch series | the fork: `wasm64-build/PATCHES.md` on branch `qed64-wasm64` (a release names its level in `release.json` `kernel.patch`). QED64's old copy (`pipeline/toolchain/patches/`) was deleted in plan B1 (it is in git history); `pipeline/toolchain/PATCHES.md` is now a pointer to the fork | in the fork |
| Build environment (emsdk 7.0.0 from lean-v4.36.0-e4ef493, kernel 0048, and 6.0.5 before it; cmake, ccache; the record's `docker` names the image: `qed64-toolchain:emsdk-7.0.0` on `emscripten/emsdk:7.0.0`) | `docker-wasm64/` in the kernel tree | yes (in the kernel repo) |
| Source checkout | your clone of the fork at `release.json` `kernel.commit` | no |
| Built compiler | the release's `runtime/` (fetched), or `wasm64-build/` output in your fork clone | no — build output |
| Served artifacts | `public/runtime`, `public/profiles`, `public/snapshots` | no — content-addressed; manifests (the digest roots) ARE committed |

## Prerequisites

- Docker with **≥ 10 GB memory for its VM** (the final `wasm-metadce` link
  pass is OOM-killed below ~7 GB free — HARDENING has the war story).
- Node **24+** (Memory64 on by default), ~25 GB free disk.
- ~1.5–3 h wall clock on a modern 8–14-core machine for the compiler;
  add several hours if you also rebuild the Mathlib packs from source.

## 1. The compiler (lean.js + lean.wasm)

The compiler build moved to the fork (plan B1, 2026-10): FawadHa1der/lean4,
branch `qed64-wasm64`, directory `wasm64-build/` (`build.sh`, the generated
export list `gen-exports.py`, the gate, `PATCHES.md`), and it is published as
releases (`release.json`, schema `lean4-wasm64.release/v1`) plus the npm
package `lean4-wasm64` (its CLI: fetch, verify, gate, chunk, pack, unpack,
inspect). QED64 pins the release it serves and tests against in
`toolchain/lean4-wasm64-release.json` and the package as a devDependency by
that release's tgz URL; nothing in QED64 imports the package.

To rebuild the runtime, clone the fork at the record's `kernel.commit` and
follow `wasm64-build/` there; the gate it runs must print `GATE PASSED`. To
use the published one, fetch the release (`npm run fetch:artifacts -- --release
<dir|url>`, or `lean4-wasm64 fetch`); its `runtime/` is already chunked and
its `buildId` (`wasm64-<sha256(lean.wasm)[:16]>`) is `release.json`
`runtime.buildId`. QED64 has no gate or chunker of its own: run the
package's (`node <lean4-wasm64>/cli.mjs gate --artifact <dir>`, `… chunk …`;
`adopt-release.sh --gate` runs the gate). A release's runtime is staged by
`adopt-release.sh` (§3) from the release's own chunks, with no chunker and no
restamp. (The in-repo build scripts, the patch copies, the `gen-exports.py`
stub and the gate, chunk, unpack and inspect forwards are deleted;
docs/CLI-CONTRACT.md's changelog has the dates.)

The resulting `buildId` names the runtime; snapshots are only valid against
the exact binary that baked them.

## 2. The library packs (Lean core + Mathlib oleans)

The wasm runtime consumes `.olean`s that must come from a **64-bit build of
this exact fork revision** (olean regions are pointer-width- and
serialization-compatible; the githash gate is compiled off, compatibility
is enforced by the SHA-256 manifests instead). Two options:

- **Trusted artifacts**: obtain the packs whose digests match the committed
  manifests (`public/profiles/*.manifest.json`) from an existing deployment
  or release, and `npm run verify:release`. `npm run fetch:artifacts` does
  this (from the live site, `--origin <url>` for another deployment, or
  `--release <dir|url>` for a Lean fork release; docs/CLI-CONTRACT.md
  "fetch-artifacts"). (Until 2026-10 `npm run sync:artifacts` copied them
  from the owner's sibling checkout; it was removed with that dependency.) The manifests in git are the
  trust anchor — bytes from anywhere are fine if the digests match.
- **Full rebuild**: build the same fork **natively** (`make -C build/release`
  inside your fork clone, standard Lean build), then build Mathlib at the
  pinned revision in `docs/PROVENANCE.md` with that toolchain
  (`lake build`), collect the `.olean`/`.ir` facets, and pack them with
  `pipeline/artifacts/pack.mjs`. Budget several hours and ~40 GB of disk;
  the resulting manifests will differ from the committed ones only if you
  change the Mathlib revision or fork tree.

## 3. The snapshots (init + the Mathlib umbrella): adopting a release

**When to adopt (the cadence: the user's decision of 2026-11-01,
architecture review D5).** Every new runtime costs a rebake here and in each
consumer, so QED64 adopts a lean4-wasm64 release only at one of two moments:

- a Lean/Mathlib import (§3b);
- a kernel release cut for a visitor-visible or wrong-verdict fix (a crash,
  hang or failed boot a visitor meets, or a proof judged wrongly).

A release cut for anything else (tools only, riders, a fix no visitor
meets) waits for the next of these and is adopted then, with its riders, in
one rebake. Consumers take QED64 pins at the same moments, or for a QED64
fix that is visitor-visible or a wrong verdict for them (the showcase also
at a monthly refresh; the proof sheets are exempt until their site's first
launch); their own docs keep their copy of the rule.

- **A candidate not adopted yet still gets the cheap headless checks.**
  Checks of pins that were never deployed have caught real defects (HARDENING
  #67, #68 and #76; the regressions kernel 0037 and 0041 fixed). Run
  `adopt-release.sh --dry-run`, then a real run into an isolated tree (its
  bake, pairing and promote checks; at a packs change the slim-bake audit),
  then the compiler battery (`node tests/adversarial/compiler-battery.mjs
  --artifact $W/artifact --snap $W/snapshot/mathlib.snap --lib
  $W/lib-tree-slim`) and the integration tier
  (`QED64_LEAN_ARTIFACT=$W/artifact QED64_INIT_SNAP=$W/snapshot/init.snap
  npm run test:integration`) against that run. No browser lane, nothing
  landed or uploaded, one heavy wasm lane at a time. A failure goes to the
  kernel session.
- **A batched adoption carries more change at once.** Once lean4game's
  rebuilt sweep exists (its R12(b), due at the next Lean import), it runs
  on a ten-game rebake of the candidate before a batched adoption lands.
- **One approval per adoption, in this order:** (1) the kernel release is
  published (its owner's `lean4-wasm64/<id>/` upload and GitHub release);
  (2) the landing commit (docs/DEPLOY.md, promote checklist step 1); (3) the
  upload (`scripts/upload-artifacts.sh`, step 3); (4) the push of `main`,
  which is the deploy (step 5). Nothing is pushed to `main` between (2) and
  (3): a push would deploy the landing commit's shell and indexes, whose
  snapshots are not in R2 yet. The deploy guard (`scripts/deploy-guard.mjs`)
  refuses that deploy, so nothing deploys, that push's other changes
  included, until the upload and a 'Run workflow' on `main`. A consumer
  pins only a pushed QED64 commit, so its re-pin follows (4).
- **What it buys:** about 3 of QED64's 9 runtime adoptions in October 2026
  would have waited (8 rebakes would have been 5), but only about 1 of the 6
  runtime switches visitors saw. The gain is fewer rebakes and approvals, not
  fewer outages. The cost: a CLI deprecation window, counted in re-pins,
  lasts longer, and the previous pairing stays the rollback target until
  the next adoption.

`pipeline/release/adopt-release.sh` adopts a lean4-wasm64 release end to
end into a STAGING tree and an ISOLATED served tree. It calls the package
only as a process (`node <tools>/cli.mjs …`; `<tools>` is `--tools`, else
`$LEAN4_WASM64_DIR`, else `node_modules/lean4-wasm64`) and writes only under
`work/adopt/<id>/` (`$W`), `work/staging/<buildId>/` and `--public`:

```sh
# fill an isolated served tree with the tracked manifests and their bytes first; the model is
# another worktree's own real (non-symlinked) public/, e.g. <qed64-wt-a3>/public: its checkout
# can then run the resident gate and the upload against exactly that tree
npm run -s fetch:artifacts -- --out <tree> --with-manifests --release <the SERVED release dir|url>
pipeline/release/adopt-release.sh --id <lean-vX.Y.Z-hash> --digest sha256:<hex> \
  (--from https://github.com/FawadHa1der/lean4/releases/download/<id>/ | --from-dir <release dir>) \
  --public <tree> [--tools <package dir>] [--umbrella <dir with QED64/Essential.olean> | --rebuild-umbrella] \
  [--fat-tree] [--gate] [--init-lib lean-lib|lean-core] [--allow-served] [--dry-run] [--keep]
```

Without either flag a runtime-only release reuses `embedding/umbrella`, the
committed copy of the served umbrella.

Run a release's own tools. An older package may refuse a newer record whole
(`runtime: unknown keys schema` for a v2 runtime, `--only tools` included),
or read it and still fail the new runtime's gate: lean4-wasm64
4.35.0-0bf1fb2 reads lean-v4.36.0-e4ef493's v1 record, but the gate of that
package or an earlier one fails that runtime, in S2 (`_lean_wasm_reset` and
0038's three counters are gone) and in S6 on its emsdk 7.0.0 glue, where the
gate's node-runner also stops at `FS.filesystems`. The 0bf1fb2 gate lists
the R10 flags, so `--gate` does not refuse it up front, and the failure
comes at step 8, after the umbrella compile and the bakes. So install the
release's tgz in a scratch dir and pass `--tools` (the 4.36.0-e4ef493 tools
still pass the published emsdk 6.0.5 runtimes); adopt-release notes a
version difference and hints on a failed record fetch, and installs nothing
itself.

In order (`--dry-run` validates the inputs and prints exactly this plan,
fetching and writing nothing):

1. **fetch** `--only runtime-chunks,lean-lib,lean-core,mathlib-essential` into
   `$W/release` and `--only runtime` into `$W/artifact` (two calls: `bin/` is
   rebuilt from the verified chunks and the build id recomputed), both pinned
   by `--id` AND `--digest`; for a local dir also `lean4-wasm64 verify` of it
   (`--skip-packs` when the packs are the served ones).
2. **checks**: the record's self-digest and pin, `kernel.patch` ≥ closure.json
   `runtime.minKernelPatch` (NNNN, then an optional suffix), and the runtime
   is not the one `public/runtime/runtime-manifest.json` serves (a rehearsal
   passes `--allow-served`, into an isolated tree only). `--public` must not
   be (or lie in) this checkout's or the main checkout's `public/`, the
   release dir or `work/adopt`, `work/staging`; it must hold no symlink
   leaving it, and it must be filled: the three mutable manifests and every
   profile manifest its `profiles/index.json` lists (dry run too), and, in a
   real run before the fetch, a clean `verify-release.mjs --public` (the
   promote demands the same, hours later). `--umbrella` must not lie in
   `work/adopt` or `work/staging` (a rerun deletes the trees it reads), and
   must be the served umbrella: the files `copy_umbrella` puts in the slim
   tree (`Essential.olean`, and its `.olean.server` when present) are exactly
   `embedding/base-tree.json`'s top-level `umbrella`, each with its sha256 and
   size (`adopt-helper.mjs umbrella`; `QED64_BASE_TREE` names another base
   tree, which the tests use). A stale copy, such as the 4.34 umbrella still
   in `work/lib-tree`, is refused before anything is fetched. `$W`
   and the staging dir must be real directories with no symlink three
   levels down (a rerun's `rm -rf`, unpacks and copies would follow it).
   With `--from <URL>` the record is fetched before the rest of the release
   (after the umbrella check), and an id or digest mismatch is a one-line
   refusal before `$W/logs` exists.
3. **artifact-lib**: `lean-lib` (the runtime's own `lib/lean`, the tree the
   release gate passed on) unpacked to `$W/artifact/lib/lean`. It has no
   `.ilean` files, so the persistent-path test's patch-0010 check is skipped
   on that artifact, not failed (logged in `$W/logs/notes.log`).
4. **base-trees**, fresh: `$W/core-lib-slim` (`unpack --slim` of the init lib,
   `lean-lib` by default, the precedent; `--init-lib lean-core` is the
   alternative), `$W/lib-tree-slim` (`--slim` lean-core + mathlib-essential)
   and, with `--fat-tree`, `$W/lib-tree` (the same without `--slim`; the
   showcase's heavy path uses a fat tree).
5. **umbrella**: a runtime-only release (every served pack's raw digest is
   one of `release.packs`) REUSES the served umbrella (`--umbrella`, by default
   the committed `embedding/umbrella`; step 2 checks its bytes): its header
   carries the packs' compiler githash, and a recompile would change the base
   tree's bytes. Otherwise `--rebuild-umbrella` regenerates and compiles it
   against the fat tree (`gen-umbrella.mjs`, `supervised-run.mjs`), runs the
   `olean-imports --audit`, and the packs are staged (`stage-profiles.mjs`).
   `Essential.olean`, with its `.olean.server` when the source has one, is
   copied into each lib tree's `QED64/`, and into the fat tree also
   `Essential.olean.private` when the source has it (`copy_umbrella`). Lean
   writes the two facets only for a split `module`: the 4.34 umbrella was
   compiled before kernel 0034, when every file was read as a `module`
   (HARDENING #51), so it has all three (`.olean.server` in every lib tree,
   `.olean.private` in the fat one, 96 bytes each); compiled since 0034, as
   for 4.35 and 4.36, it is one legacy `.olean` (HARDENING #79).
6. **base-tree**: `$W/base-tree.json` (`qed64.base-tree/v1`): the release id
   and digest, per tree the pack ids and raw digests it came from, the
   umbrella files it carries (sha256 and bytes; top-level `umbrella` is the
   slim tree's: `Essential.olean`, and `.olean.server` for a split umbrella),
   and a tree digest (sha256 over the sorted `"<relpath>\0<sha256>\n"`
   lines of every file) a downstream checks byte identity by.
7. **bake-init / bake-mathlib** (QED64's runner):

   ```sh
   node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact $W/artifact --work $W/snapshot \
     --out work/staging/$BID/snapshots --name init --lib $W/core-lib-slim --reserve 1073741824
   node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact $W/artifact --work $W/snapshot \
     --out work/staging/$BID/snapshots --name mathlib --lib $W/lib-tree-slim --reserve 3221225472 --probe 'import QED64.Essential' \
     --roots <LEGACY_UMBRELLA_ROOTS of lib/snapshots.ts, comma-separated>
   ```

   The mathlib entry thereby declares the umbrella's roots (docs/EMBEDDING.md
   §8; review D10, from the first adoption after 2026-11-01 on); they change
   only `index.json`, not the region. adopt-release reads the list from
   `lib/snapshots.ts` at run time and refuses if it cannot (Node strips the
   types by default from 22.18 on the 22 line and from 23.6 on; the repo's
   floor, Node 24, does).

   A `bake-snapshot: verdict` line in either bake log (the D6 notice) fails
   the adoption (`ADOPT-FAIL`; docs/CLI-CONTRACT.md, bake-snapshot, "Lean
   failure lines").

   The reserves stay below 4 GiB so that they also bake on the runtimes
   built with emsdk 6.0.5 and linked with mimalloc (lean-v4.35.0-0bf1fb2
   among them, HARDENING #93), which the floor (`runtime.minKernelPatch`)
   still admits: there emmalloc fails any single allocation of about 4 GiB
   (emscripten#28028, fixed in emsdk 7.0.0), so a 4 GiB reserve would end
   the bake at "failed to reserve the initial region buffer". From
   lean-v4.36.0-e4ef493 (emsdk 7.0.0, kernel 0048) a reserve of 4 GiB or
   more works, bounded by the runtime's address space.

   The raw `.snap` files land in `$W/snapshot`, never `work/snapshot` (the
   set paired to the served runtime). The raw sizes in the served
   `public/snapshots/index.json` (`bytes`) are the check: for an unchanged
   library a bake within a few percent of them is the right bake; a full-tree bake is 2.5x larger (HARDENING #48).
8. **gate** (`--gate`, recommended for an unpublished release): the
   package's gate on `$W/artifact`, BELOW the bakes and with QED64's inputs
   for its R10 cells (architecture review R10, decided 2026-11-01):
   `--mathlib-lib $W/lib-tree-slim` (the Mathlib header cell),
   `--resident-probe pipeline/snapshot/resident-probe.mjs` (resident Init)
   and `--resident-snap-dir $W/snapshot` (the covered cell, on the raw
   snapshots just baked); ` ok ` lines and `GATE PASSED`. A failure stops
   before the runtime is staged. A gate before lean4-wasm64 4.35.0-0bf1fb2
   ignores these flags and would pass without those cells, so `--gate` first
   reads the gate's usage for them and refuses without: run the release's
   own tools (above).
9. **stage-runtime**: the release's `runtime-manifest.json` and `chunks/`
   copied to `work/staging/$BID/runtime` (no chunker, no restamp).
10. **pairing**: the staged runtime manifest and both snapshot entries name
    `$BID` and the release's Lean version.
11. **promote** into `--public` (dry run, then real), `verify-release.mjs
    --public`, and `cmp` of the promoted runtime manifest with the release's.
12. **next**: the operator's landing steps, printed and not performed. For a
    packs change it starts with step 0, the SLIM-BAKE AUDIT (required at
    every Mathlib pin: §3b step 3). Then: copy
    `$W/release/release.json` to `toolchain/lean4-wasm64-release.json`,
    `$W/base-tree.json` to `embedding/base-tree.json` (for a packs change
    also the new umbrella's files into `embedding/umbrella/QED64/`: `rm -f
    embedding/umbrella/QED64/Essential.olean*; cp $W/umbrella/Essential.olean*
    embedding/umbrella/QED64/`, committed with `embedding/base-tree.json`; once
    pushed it is the umbrella's only off-host copy), and the three tracked
    manifests from the isolated tree into `public/` (then
    `release-manifest.mjs --worktree` checks that the record names the
    served runtime and kernel, that it lists every runtime/profile file the
    hosting rule stores under its prefix, and that the base tree came from
    the served packs); `npm install
    --package-lock-only -D <release tgz URL>` once published; the user
    uploads the new `.snapz` (the indexes ship with the deploy), then pushes.
    `scripts/upload-artifacts.sh` takes no tree argument and reads only its
    own checkout's `public/`, so it runs either in the checkout whose own
    `public/` IS the isolated tree (`cd <that worktree> &&
    scripts/upload-artifacts.sh`; the script prints that when `--public` is
    `<checkout>/public`), or in a checkout whose real `public/` first got
    the same staging promoted into it (`promote-staging.mjs --staging
    work/staging/$BID --public <checkout>/public`: verified, additive).

Disk: the script refuses with less than 12 GB free under `work/` (16 GB with
the fat tree; `QED64_ADOPT_IGNORE_DISK=1` overrides; in a fresh clone
without `work/` it measures the checkout); the measured need is 6-9 GB. Without `--keep`, the release's chunks and pack parts under
`$W/release` are removed after a successful run (they are staged and
promoted by then); the trees, `$W/artifact` and `$W/snapshot` stay.

**Byte identity with the trees QED64 served from** (checked 2026-10-06
against lean-v4.34.0-a8817d0, file by file against the packs' per-artifact
digests, then by tree digest):

- `lib-tree-slim`: `unpack --slim` of lean-core + mathlib-essential gives
  every one of the 20,012 pack files of the served slim tree (main's
  `work/lib-tree-slim` = `work/bump-0035b/slim/lib-tree-slim`); with the
  reused pair the whole tree is identical: 20,014 files, tree digest
  `sha256:8c247f413e97e1b36341d9fa6774f19171dc89486ebd922bc98690e63ddd3d23`.
- `lib-tree` (fat): `unpack` of the same two packs gives all 25,015 pack
  files of main's `work/lib-tree`; with all three umbrella files
  (`--umbrella` naming main's `work/lib-tree`) the whole tree is identical:
  25,018 files, `sha256:57adeb5f0d3e82e3bd94fb70a583135cf8f018ea139c6b5d7c1cc80400e1302e`.
- `core-lib-slim`: `unpack --slim` of the release's `lean-lib` gives all
  10,074 facet files (`.olean`, `.olean.server`, `.ir`, `.ir.sig`) of the
  served `work/bump-0035b/slim/core-lib-slim` byte for byte, but that tree,
  an rsync of the build's `lib/lean`, also holds 20,206 build-side files no
  pack ships (`.ilean`, `*.hash`, `.trace`, static and shared libraries):
  identical on every file an import reads, NOT identical as a tree, so its
  tree digest differs. A runtime release changes this tree anyway (it is
  the new runtime's own library).

**Test before landing.** `tests/adversarial/resident-gate.sh` (preflight,
e2e, latency, compiler battery) takes no arguments and serves only its own
checkout's `public/` (vite's `publicDir` is `../public`). Run it from the
checkout whose own real (non-symlinked) `public/` IS the isolated tree
(`--public <qed64-wt-a3>/public`, the model above), and hand the battery the
new pairing by environment, with the absolute `$W` of the adoption:

```sh
cd <qed64-wt-a3> && QED64_BATTERY_ARGS="--artifact $W/artifact --snap $W/snapshot/mathlib.snap --lib $W/lib-tree-slim" \
  tests/adversarial/resident-gate.sh
```

(or `QED64_LEAN_ARTIFACT`, `QED64_MATHLIB_SNAP`, `QED64_LIB_TREE`). Without
them the battery falls back to the deprecated stage1 + `work/snapshot`,
the runtime being replaced, and passes against it. Then the two crash
gauntlets against `tests/adversarial/resident-url.sh` in that checkout. One gate at a time:
two concurrent runs kill each other's browsers. The kernel commit must be on
`origin/qed64-wasm64` first.

**Two lanes pin the glue internals the worker reads** (docs/ARCHITECTURE.md
"Glue internals the worker reads"; a drift there logs a `[boot] WARNING` or
nothing): `tests/adversarial/liveness-faults.mjs --url <the isolated tree's dev url> --only 'mailbox-mode|exit-detected'`
through the host's browser lock, and
`QED64_LEAN_ARTIFACT=$W/artifact QED64_INIT_SNAP=$W/snapshot/init.snap npx vitest run tests/integration/fileworker-exit.test.ts`.
Both must pass on the new runtime before it lands.

**What one promote moves.** `promote-staging.mjs --staging work/staging/<buildId>`
verifies everything staged before it touches `public/` (sizes, SHA-256,
snapshot ↔ runtime pairing), copies the content-addressed files additively
(chunks, snapshots, pack parts — each via a temp name, so a crash never
leaves a short file under a final name), and only then switches the mutable
files by atomic rename, all written beside their targets first and renamed
back to back: per-build runtime manifest, profile manifests, snapshot index,
default runtime manifest, and `profiles/index.json` last. No mutable file is
ever switched in before every file it names is in place, and the profile
index is the commit record. If `work/staging/<buildId>/profiles/index.json`
exists (a version import: `index.json` with `runtime.buildId` = the staged
runtime, the two manifests, and every part file by basename; part and
manifest URLs must read `/profiles/<file>` and each manifest's `digest` must
be `sha256(JSON.stringify(content))` re-derived after the last edit), the
packs are promoted in the same step; without a staged `profiles/` directory
it is a kernel-only bump and the served packs stay. Either way the promote
owns `public/profiles/index.json` `runtime`: it means "the runtime these
profiles are served with", is re-pointed at the promoted `{buildId,
leanVersion}` on every promote, and a pack whose `content.lean.version` is
not the promoted runtime's is refused (oleans of another Lean version are
not rejected by the runtime, they are misread). `verify:release` checks the
same pairing, so an interrupted promote shows up there; rerun it, it is
idempotent. `--dry-run` prints the exact plan and writes nothing.

## 3b. Importing a new upstream Lean version

A version import is a pairing bump plus everything the library version
touches, in this order:

1. Kernel: merge the upstream tag on an import branch, build, gate; after the
   merge run the fork's `wasm64-build/gen-exports.py --check` —
   `emscripten-exports.wanted.txt` is a historical list that can only shrink,
   so renamed specializations drop out silently and new ones are never added;
   decide deliberately whether the list needs regenerating for the new tree.
2. Packs (section 2, full rebuild): `lean-core` from a native 64-bit build of
   the SAME fork commit, and `mathlib-essential` from Mathlib at the tag that
   matches the new Lean version, with the compat patch re-examined. New pack
   digests mean new committed manifests under `public/profiles/`, a new
   `work/lib-tree`, and a regenerated + recompiled `QED64/Essential` umbrella
   (its module list is the essential manifest's).
3. Snapshots: both bakes as above; the raw sizes (`bytes` in the snapshot
   index) will legitimately change. Both are baked from slim trees (no
   `*.olean.private`), proved harmless only at the Mathlib pins audited so
   far: the SLIM-BAKE AUDIT adopt-release prints as landing step 0 (the
   umbrella import log, the `import all` audit, and a differential of the
   slim snapshot against a fresh import of the fat tree, both through
   `snapshot-probe.mjs`) is required at every new pin and recorded in
   docs/SERVER-SLIM-REBAKE.md; if the messages differ, the adoption does not
   land and the way out is the user's call (a fat snapshot no longer bakes
   on this runtime).
4. Page: the import-completion list and the covered-module set read the
   manifests, so they follow; the compiler battery's golden messages and the
   e2e corpus may need re-goldening where upstream changed message text.
5. Records: `docs/PROVENANCE.md` (toolchain identity, Mathlib revision, pack
   digests), the pinned release record and `embedding/base-tree.json`. The
   release (the fork cuts it: packs, the pair checks, the gate, the chunks)
   is adopted with `pipeline/release/adopt-release.sh --rebuild-umbrella`
   (§3): it stages the new packs with the runtime and snapshots, bakes from
   `$W` trees, and writes the raw `.snap` files to `$W/snapshot`, never
   `work/snapshot` (the set the compiler battery and the Node probes load
   against the SERVED binary). After landing, either point the battery and
   the Node probes at the served pairing explicitly (`--artifact/--snap/--lib`, or
   `QED64_LEAN_ARTIFACT`, `QED64_MATHLIB_SNAP`, `QED64_LIB_TREE`: docs/TESTING.md
   "Environment"), or make the toolchain working directory mirror what is
   served, so their deprecated defaults (`pipeline/toolchain/work/build/stage1`,
   `work/snapshot`, `work/lib-tree-slim`; one WARNING each, gone next cycle)
   test the served pairing: install `$W/artifact`'s `bin/` and `lib/lean`
   into `pipeline/toolchain/work/build/stage1` **with `bin/package.json` =
   `{ "type": "commonjs" }`** (the fetch writes it into `$W/artifact/bin`; the
   glue's pthread workers `require` it, and under this repo's `"type":
   "module"` a bare `.js` is ESM and every probe dies with "require is not
   defined"), and move `$W/{lib-tree,lib-tree-slim,core-lib-slim}` and
   `$W/snapshot/{init,mathlib}.snap` into `work/` (keep the previous sets
   aside as `*-<old version>`).
6. lean4game installs qed64 at its own pin (a git dependency in
   `client/package.json`) and has its own kernel pin and build lane
   (`wasm/build-from-source.sh` there); it is a separate bump.

## 4. Serve

`npm run dev` locally (Vite sets COOP/COEP), or `docs/DEPLOY.md` for the
Cloudflare Workers + R2 deployment. Restart the dev server whenever files
under `public/` change (Vite indexes it at startup).
