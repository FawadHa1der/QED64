# Artifact provenance

Everything the browser executes or mounts arrives through a digest chain:

```
runtime-manifest.json ──sha256──► lean.js/lean.wasm chunks (1 + 7) ──whole-file sha256──► importScripts
snapshot index        ──sha256──► <name>.<digest16>.snapz ──runtime field──► refused unless it names the served buildId
```

The library packs left that chain with D1 (2026-11): the browser installs no
pack, and the stock page's import completion reads the two pack manifests only
for their module names. The Node bakes still read the packs, and
`npm run verify:release` audits them:

```
profile manifest      ──sha256──► gzip transport parts (8 + 67) ──gunzip──► raw pack
                                    │                                         │
                                    └── byteLength + part digests             └── raw length + digest
                                        re-derived by verify-release              re-derived by verify-release
```

## Where the served pairing comes from

QED64 compiles nothing. The served runtime and the two served library packs
are a release of the Lean fork, pinned by the record
`toolchain/lean4-wasm64-release.json`, which is a byte copy of that release's
`release.json` (schema `lean4-wasm64.release/v1`). The snapshots are QED64's
own bakes against that runtime. Four tracked files hold the whole identity:

- `toolchain/lean4-wasm64-release.json`: the release id, its digest,
  `kernel.commit` and `kernel.patch`, `runtime.buildId`, and every pack's raw
  digest.
- `public/runtime/runtime-manifest.json` and `public/profiles/*.json`: every
  chunk and transport part of the runtime and the packs, by sha256.
- `public/snapshots/index.json`: every snapshot's digest and the `runtime`
  that baked it.
- `embedding/base-tree.json` (`qed64.base-tree/v1`): the olean trees the init
  and mathlib snapshots were baked from (per-tree pack ids, raw digests, the
  umbrella module's bytes and the tree digests); the umbrella's bytes are
  committed beside it, `embedding/umbrella/QED64/Essential.olean`
  (`231fc957…`, 417,640 B for this landing). It has no tree for `full`:
  docs/RELEASE-BUNDLE.md says which packs and umbrella files make that one.

| Served from this landing on (lean-v4.37.0-4da0c71, adopted 2026-12-16) | Identity | Source |
|---|---|---|
| **Release** | `lean-v4.37.0-4da0c71`, digest `sha256:fc68071b…`, a full release (its own runtime, packs, native64 and lists) | GitHub release on FawadHa1der/lean4, mirrored in R2 at `lean4-wasm64/lean-v4.37.0-4da0c71/` (docs/DEPLOY.md "The toolchain release prefix") |
| **Kernel** | `FawadHa1der/lean4@4da0c71f68b22ac83eeac054c515850914ed298c`, branch `qed64-wasm64`, patch level `0051` (0051: `lean-emscripten 7.0.3` Profile A with Tier-1 flags + Surgical Elastic Stack on `*lean::type_checker::*,*lean::ir::interpreter::*`, IR `stack_space_exception` catch in `ir_interpreter.cpp`, `Lean.Parser` recursion guard with `wasm.stackExhausted`, and vendored `libuv v1.53.0` / `.olean` v4 adaptations, HARDENING #102; on top of 0050's stage2 core, 0049's thread-OOM panic, and the series before) | upstream `v4.37.0` (`8ace68f13a`) with the wasm64 series (the fork's `wasm64-build/PATCHES.md`), built in `qed64-toolchain:lean-emscripten-7.0.3` (zero upstream Python Emscripten, zero Binaryen `wasm-opt`); its release gate passed 92/92 checks on this commit, and QED64's adoption gate 135/135 |
| **Runtime `wasm64-6f18dd381cee78a1`** | lean.js `bb684c65…` (149,323 B, 1 chunk), lean.wasm `6f18dd38…` (115,718,898 B, 7 chunks) | the release's `runtime/`, byte-identical to the served chunks; the buildId is `wasm64-` + the first 16 hex of sha256(lean.wasm); defines Elastic Stack spill memory (`mem[1]`: 0..1024 pages, 64 MiB max) |
| `lean-core` (4.37.0) | pack release `lean-core-4.37.0-wasm64-6f18dd381cee78a1`, raw `53d1e126…` (416,227,590 B), 678 modules | the release's pack, cut from this release's stage2 core build |
| `mathlib-essential` (4.37.0) | pack release `mathlib-essential-b19a33d-wasm64-6f18dd381cee78a1`, raw `091329a6…` (3,947,901,912 B), 4,604 modules | Mathlib `b19a33d` (tag `v4.37.0`) and its Lake dependencies plus the kernel's `Lean`/`Std`, built natively on that core |
| `mathlib-game-extra` and `mathlib-rest` (4.37.0) | pack releases `mathlib-game-extra-b19a33d-wasm64-6f18dd381cee78a1`, raw `f8ee4daf…` (704,012,294 B), 772 modules, and `mathlib-rest-b19a33d-wasm64-6f18dd381cee78a1`, raw `39945a8c…` (3,693,056,813 B), 5,650 modules | the release's packs, cut from the same build. With the two above they hold all of Mathlib (11,704 modules). Only `full` is baked from them, and the site serves neither |
| Snapshots | init `318450eb…` (116,317,333 B raw, 31,411,549 B download), mathlib `f1f589b7…` (1,187,736,317 B raw, 326,169,327 B download) | slim bakes (no `*.olean.private`) against `wasm64-6f18dd381cee78a1` by `pipeline/release/adopt-release.sh` in packs-change mode (`--rebuild-umbrella`): init from the release's `lean-lib` tree, mathlib from lean-core + mathlib-essential with the `QED64.Essential` umbrella rebuilt for this release (one legacy `.olean` over all 4,604 essential modules, HARDENING #79; `embedding/base-tree.json`); the slim audit passed with byte-identical messages (docs/SERVER-SLIM-REBAKE.md) |
| Snapshot `full` (All of Mathlib, opt-in) | pending bake on a >=16 GiB RAM host | receipt (11,704 pack modules, 11,705 with umbrella), `import all` audit (333 edges, 46 outside Init/Std/Lean/Lake), and coverage (`tests/fixtures/full-edges.lean`, 17/17 listed, 9 with a case) passed; baking `full.snap` requires >=16 GiB RAM (docs/DEPLOY.md) |

The release also carries `lean-lib` (the runtime's own `lib/lean`, 2,657
modules, the tree the init snapshot is baked from), which the site does not
serve. `mathlib-game-extra` is also lean4game's.

Toolchain identity: Lean `4.37.0`, target `wasm64-unknown-emscripten`,
built with `lean-emscripten 7.0.3` (LLVM 23, Profile A: Tier-1 flags
including `-mtail-call`, `-mrelaxed-simd`, `-mmultivalue`, native Wasm ExnRef
EH, and Surgical Elastic Stack on `*lean::type_checker::*,*lean::ir::interpreter::*`,
with zero upstream Python Emscripten and zero Binaryen `wasm-opt`),
`USE_GMP=OFF`, `USE_MIMALLOC=OFF` (Lean's own allocator; since kernel 0043
the C allocator is Emscripten's mimalloc, `-sMALLOC=mimalloc`, a link flag
that leaves the oleans unchanged). Packs and snapshots are only compatible
with this exact triple: native x86-64 oleans, or a rebuilt runtime with a
different function table, must ship their own packs and snapshots. Pair by
`runtime.buildId`, as the manifests do.

## How to verify it

- `node pipeline/release/release-manifest.mjs --commit HEAD` derives the
  `qed64.release/v1` manifest of a commit from its tracked files
  (docs/RELEASE-BUNDLE.md). It refuses, with exit 1 and a one-line reason,
  unless the record's self-digest holds and the record, the runtime manifest,
  every snapshot's `runtime`, the base tree's packs and every
  toolchain-hosted file agree. Its `toolchain` section is this page's table
  as data.
- `npm run verify:release` re-derives the served runtime's and profiles'
  digests from the bytes in `public/`: runtime chunks and whole files; each
  profile's parts and inflated raw pack (the largest is multi-GB); and the
  profile index's pairing with that runtime. The snapshots' digests are not
  checked here. The browser has installed no pack since D1, so the pack
  digests audit the release, not anything the browser trusts.
- `tests/unit/toolchain-pin.test.ts` (in `npm test`) pins the record to the
  tracked manifests: the record's digest, the runtime and snapshot buildIds,
  and every Worker-routed file byte for byte.
- The release itself: `node <lean4-wasm64>/cli.mjs verify --release <release
  dir>` (the fork's package, as `pipeline/release/adopt-release.sh` runs it)
  checks a fetched release against its `release.json`, and
  `npm run fetch:artifacts -- --release <dir|url>` checks every file it takes
  from one against the release's `files[]`.

`npm run promote:staging` verifies every byte against these manifests as it
publishes (the retired `npm run sync:artifacts`, removed 2026-10, did the
same for copies from the owner's sibling checkout), and the worker
re-verifies every chunk before `importScripts`. Trust therefore never rests
on file paths or names, only on digests recorded in manifests served from the
same origin.

## Earlier served runtimes

| Runtime | Served | Kernel |
|---|---|---|
| `wasm64-72345f402955b510` | 2026-12-03 (adopted 2026-12-03; `full` from 2026-12-04) until this landing; release `lean-v4.36.0-8143729` (gate 87/87), a full release (Lean 4.36.0, Mathlib `fc4f59e`), emsdk 7.0.0, stage2 core (HARDENING #101), snapshots init `3ec8fc04…`, mathlib `901269dc…`, full `744ccc4c…` | `8143729e52`, patch 0050 |
| `wasm64-24f92aa50d027c97` | 2026-11-23 (QED64 d2a1bfb, adopted 2026-11-20; live with the 472ceeb push) until 2026-12-03; release `lean-v4.36.0-e4ef493` (gate 83/83), a full release (Lean 4.36.0, Mathlib v4.36.0), emsdk 7.0.0, a stage1 core (HARDENING #101), snapshots init `d7602b5c…`, mathlib `28e10c40…` | `e4ef4939d6`, patch 0048 |
| `wasm64-b1a92327853fa212` | 2026-11-16 (QED64 87b4289, adopted 2026-11-15; live with the 220d710 push) until 2026-11-23 (the lean-v4.36.0-e4ef493 landing); release `lean-v4.35.0-0bf1fb2` (gate 90/90), a runtime release (its own runtime and `lean-lib`, on lean-v4.35.0-b081e7c's other packs and lists), allocator mimalloc, emsdk 6.0.5, snapshots init `55954ef1…`, mathlib `20a3b0f9…` | `0bf1fb2f79`, patch 0044 |
| `wasm64-36d7f415704473d9` | 2026-10-23 (QED64 add01f8) until 2026-11-16 (the lean-v4.35.0-0bf1fb2 landing); release `lean-v4.35.0-b081e7c` (gate 61/61), a full release (Lean 4.35.0, Mathlib v4.35.0), allocator dlmalloc, snapshots init `81276a74…`, mathlib `79936198…` | `b081e7c041`, patch 0042 |
| `wasm64-5650321f3f58aeb0` | 2026-10-16 (QED64 d1646ae, adopted 2026-10-15) until 2026-10-23 (the lean-v4.35.0-b081e7c landing); release `lean-v4.34.0-53cb11e` (gate 56/56), a runtime release by reference of `lean-v4.34.0-e1a79c1`, snapshots init `ecf69553…`, mathlib `b1ffb871…` | `53cb11e6d6`, patch 0041 |
| `wasm64-086ef19b1135d43b` | the lean-v4.34.0-64d6ebb landing (feature/adopt-64d6ebb 2708239, 2026-10-13), withdrawn before deploy: since kernel 0039 Binaryen had folded `lean_apply_16` and `lean_apply_m` into `lean_apply_n` and the proof sheets' bake died of it (HARDENING #71; fixed by 0041, the lean-v4.34.0-53cb11e landing); snapshots init `ecf69553…`, mathlib `b1ffb871…` | `64d6ebb7b4`, patch 0040 |
| `wasm64-f69cca24d0878a58` | 2026-10-08 (QED64 fc945e4, adopted 2026-10-07; live with the 8c461a8 push) until 2026-10-16 (the 53cb11e landing); release `lean-v4.34.0-e1a79c1` (gate 33/33), snapshots init `fcbe485f…`, mathlib `6ca0fa64…` | `e1a79c1ce9`, patch 0037 |
| `wasm64-57ae00dc5f6ce958` | the lean-v4.34.0-41ec565 landing (feature/land-41ec565), superseded by e1a79c1's; snapshots init `c185aafb…`, mathlib `bfda2b55…` | `41ec56530d`, patch 0036 |
| `wasm64-3ab1c6a9da03bc29` | 2026-10-02 (QED64 3b42714) until 2026-10-08 (e1a79c1's landing); release `lean-v4.34.0-a8817d0` (gate 13/13), snapshots init `b6d945e3…`, mathlib `265cd10c…` | `a8817d01f9`, patch 0035b |
| `wasm64-4b025db7729c5f89` | 2026-09-30 to 2026-10-01, and again for a few hours on 2026-10-02 | `9fbb45afcb`, patch 0034 (HARDENING #51) |
| `wasm64-2c18773ecfba45bb` | 2026-10-01 to 2026-10-02, withdrawn (HARDENING #53: page-reload OOM with parked threads) | `3ae65d36f9`, patch 0035 |
| `wasm64-36a96239e08fd2e0` | 2026-09-22 to 2026-09-30, the first Lean 4.34.0 pairing (packs cut then, still served) | `8d91aadcda` |
| `wasm64-c645477e817ac857` | 2026-09-07 to 2026-09-22, the last Lean `4.33.0-pre` pairing | series through 0033 on `cauli/lean4@5732b84` |
| `wasm64-5dcdda005a7c5ae0` | 2026-09-03 to 2026-09-07 | patch 0032 on `cauli/lean4@5732b84` |

Before 2026-09-03, the runtimes were QED64's clean-room builds of
`cauli/lean4@5732b84` plus the 10- to 31-patch series, with the core and
Mathlib `de3a9cf` packs of that time. This file's git history before 2026-10
lists them with their digests.

## What Lean 4.37.0 and lean-emscripten 7.0.3 changed for users (2026-12-16)

The landing of `lean-v4.37.0-4da0c71` serves Lean `4.37.0` and Mathlib at tag
`v4.37.0` (`b19a33d`), on a runtime built with `FawadHa1der/lean-emscripten`
`7.0.3` (Profile A: Tier-1 flags + Surgical Elastic Stack, zero upstream
Emscripten or Binaryen `wasm-opt`):

- **Deep proofs and `#eval` survive browser worker stacks.** With `97,433` Wasm
  tail calls (`return_call`) and Surgical Elastic Stack over the kernel type
  checker and IR interpreter, `Fin 20 × Fin 20` by `decide`, `Fin 600` and
  `Fin 1200` by `decide +kernel`, `#eval` recursion to depth `8000`, and 8
  parallel dedicated `#eval` tasks at depth `6000` all succeed inside a
  browser's worker stack without exhausting it. Extreme `#eval` depth
  (`100,000`) now returns a clean Lean error instead of crashing the worker
  with an uncaught `WebAssembly.Exception`, and `250` unbalanced `(` hits
  `wasm.stackExhausted` in Chromium (`0` deaths) or pauses gracefully in
  Firefox (`0` tab crashes).
- **Faster library search.** First-time `exact?` search is ~12% faster in both
  Chromium 151 (`19.1 s` → `16.8 s`) and Firefox 153 (`70.2 s` → `61.2 s`)
  despite 88 more curated modules.
- **`deriving Fintype` works out of the box.** Upstream Mathlib `v4.37.0`
  adapted the `Fintype` deriving handler, so
  `inductive Foo | a | b deriving Fintype, DecidableEq` compiles cleanly
  without `set_option backward.isDefEq.respectTransparency false in`.
- **More of Mathlib is served.** Curated Mathlib Essentials holds 4,604 modules
  (up from 4,526; umbrella closure 5,283). Snapshots are 31.4 MB (`init`,
  116.3 MB raw) and 326.2 MB (`mathlib`, 1,187.7 MB raw) compressed; a
  returning visitor downloads both once.
- **All of Mathlib (`full`)** requires baking on a >=16 GiB RAM host before
  promotion (`adopt-full.sh --stage` + `--promote`); all 4 packs (`11,704`
  modules), `full-receipt`, `import all` audit, and `tests/fixtures/full-edges.lean`
  coverage (`17/17` listed, `9` with cases) are ready for this release.

## What All of Mathlib changed for users (2026-12-04)

- **Nothing without a click.** Mathlib Essentials, the curated part, stays the
  default, and no visitor downloads anything new by itself.
- **A ⚙ button after "Copy link"** offers All of Mathlib: every one of the
  8,712 modules of the same Mathlib (`fc4f59e`), where Essentials has 2,462. It is
  marked experimental: a 664 MB download, 2.2 GB of browser storage, and 3.5 to
  8 GiB of memory in its tab.
- **Not changed:** import completion still lists Mathlib Essentials' modules, and
  private windows cannot store the library.

## What the stage2 core changed for users (2026-12-03)

The landing of lean-v4.36.0-8143729 serves the same Lean 4.36.0, Mathlib
(`fc4f59e`) and 4,526 modules, with a core library built as upstream builds
it:

- **Core's exported definitions unfold as in an installed Lean.** From
  2026-11-23 until this landing, an `unfold` of some of them left a `match`
  that stock Lean 4.36.0 reduces (`Float.Model.UnpackedFloat.pack` is one), in
  plain and `module` files alike. A proof written elsewhere could fail here,
  and the other way round. It changed the goals a tactic sees, not what Lean's
  kernel accepts (HARDENING #101).
- **Unchanged:** a definition whose body its `module` file keeps private
  (`Nat.toDigits`) stays closed in a plain file. `unfold`, `delta`, `simp only`
  and `decide` fail on it, where an installed Lean opens it
  (docs/SERVER-SLIM-REBAKE.md, HARDENING #80).
- **Running out of memory** while Lean starts a thread now ends in Lean's own
  panic instead of the page's guard (HARDENING #98). The page still says that
  the checker crashed and is restarting; the panic's words are only in the
  browser's console. No test session of Mathlib Essentials has reached that
  point.
- **Downloads** are a little larger: the snapshots are 30.7 MB (init) and
  321.5 MB (Mathlib) compressed, from 27.9 and 316.3 MB. A returning visitor
  downloads both once.

## What Lean 4.36.0 changed for users (2026-11-20)

The landing of lean-v4.36.0-e4ef493 serves Lean `4.36.0` and Mathlib at tag
`v4.36.0` (`fc4f59e`), on a runtime built with Emscripten 7.0.0. Visible
differences from the 4.35 pairing:

- **More of Mathlib is served.** The curated essential set has 4,526 modules
  (4,438 at 4.35) and now holds `Mathlib.Tactic.Cases` (`cases'`,
  `induction'`), `Mathlib.Tactic.Have` (a `have h : t` with no proof),
  `Mathlib.Tactic.NormNum.Prime` (`norm_num` proves `Nat.Prime 37`),
  `Mathlib.Combinatorics.Pigeonhole` and
  `Mathlib.Topology.Instances.Real.Lemmas`.
- **Mathematics in Lean** (the book's checkout 2bf0e10): every module that
  chapters 1-8 import is served but `Mathlib.Analysis.Calculus.Taylor`, so
  C06 S02 and C08 S02 are no longer refused and C05 S04 still is;
  `tests/unit/mil-coverage.test.ts` keeps the served ones in the manifest.
  `Mathlib.Tactic.Polyrith` and `Mathlib.Tactic.Generalize` are still outside
  the set. Of chapters 9-13, C11 S01 (filters), whose only other import is
  `Mathlib.Topology.Instances.Real.Lemmas`, is no longer refused; the rest
  still are.
- **Module names.** `Mathlib.Tactic.Linter.AuxLemma` and
  `Mathlib.Tactic.Linter.OldObtain` moved to lean4game's `mathlib-game-extra`,
  and `Mathlib.MeasureTheory.Measure.Typeclasses.NoAtoms` (a shim at 4.35,
  the set's only MeasureTheory module) left every pack. The others that left
  the set were deleted upstream with no shim (`Mathlib.Order.Bounded`,
  `Mathlib.Data.NNRat.Order`, `Mathlib.Algebra.Field.Power`, …). An import of
  one is refused with the usual note, which no longer ends by naming an
  action (kernel 0046: `modules #[…] are not loaded in this session`).
- **Unchanged from 4.35:** `decide` still cannot unfold a definition whose
  body a `module` file keeps private (`Nat.toDigits`;
  docs/SERVER-SLIM-REBAKE.md).
- **Downloads** are smaller: the snapshots are 27.9 MB (init) and 316.3 MB
  (Mathlib) compressed, from 31.7 and 319.6 MB.

## What the mimalloc runtime changed for users (2026-11-15)

The landing of lean-v4.35.0-0bf1fb2 serves the same Lean, Mathlib and
modules on a new runtime:

- **The first library search of a Lean session takes seconds**, not about
  a minute (`exact?` in 2.4 s with the default 8 Lean workers on an Apple M4
  Max), and more Lean workers make such work faster instead of slower; the
  answers are the same (HARDENING #93). The search hint names no duration.
- **Memory**: committed wasm memory is 0.14-0.32 GiB higher after work;
  physical RAM is about the same or lower.
- **The stack-limit errors carry an LSP code**, `wasm.stackExhausted`: the
  editor's hover shows `Lean 4(wasm.stackExhausted)` after the words, which
  are unchanged. `decide +kernel` reports the kernel guard's error without
  its "Tactic `decide` failed" wrapper (HARDENING #92).

## What Lean 4.35.0 changed for users (2026-10-23)

The landing of lean-v4.35.0-b081e7c serves Lean `4.35.0` and Mathlib at tag
`v4.35.0` (`56a0058`). Visible differences from the 4.34 pairing, as they
were then (the 4.36.0 section above says which of the Mathematics in Lean
gaps still hold):

- **`module` files work.** A buffer that starts with `module` sees its
  `public import`s (and Init, with no import at all), and `public meta
  import` with `public meta def` elaborates; on 4.34 every one failed with
  "Unknown identifier … imported privately" (HARDENING #80, kernel 0042).
  What such a buffer sees publicly is a superset of stock Lean's: every
  module the session's environment loaded counts as public.
- **Hovers show docstrings** of imported declarations (`List.map`,
  `Finset.sum`, …); on 4.34 a hover showed the signature and the defining
  module only. Go-to-definition still finds nothing for an imported name:
  no `.lean` sources are served.
- **Messages move toward stock**: `@[inherit_doc X]` no longer warns about a
  missing docstring, and doc commands see imported docstrings.
- **Module names.** 87 modules of the 4.34 packs are gone: 70 removed
  upstream, 14 `deprecated_module` shims whose targets left every closure
  (`Mathlib.MeasureTheory.Measure.MeasureSpace`, `Mathlib.Data.Real.Hom`,
  `Mathlib.Data.Real.StarOrdered`, `Mathlib.Topology.Algebra.Module.WeakDual`,
  …) and 3 Batteries modules nothing imports any more
  (`Batteries.Control.LawfulMonadState`, `Batteries.Control.OptionT`,
  `Batteries.Tactic.OpenPrivate`). No example or test of this repository used
  one. An import of a removed name is refused with the usual note.
- **Unchanged from 4.34:** `deriving Fintype` on an enum still needs
  `set_option backward.isDefEq.respectTransparency false in` (Mathlib
  v4.35.0's handler is not adapted; the compiler battery pins both cases),
  and `decide` still cannot unfold a definition whose body a `module` file
  keeps private (`Nat.toDigits`; docs/SERVER-SLIM-REBAKE.md).
- **Mathematics in Lean** (checked 2026-11-01 by module lists; elaborated
  2026-11-02 through the compile path, arch review M1): `import MIL.Common`,
  `import Mathlib` and `import Mathlib.Tactic` serve the curated essential
  set (4,438 modules), not all of Mathlib.
  - It lacks `Mathlib.Tactic.Cases` (`cases'`, `induction'`),
    `Mathlib.Tactic.Have` (a `have h : t` with no proof),
    `Mathlib.Tactic.NormNum.Prime` (`norm_num` proving `Nat.Prime 17`;
    unchanged from 4.34), `Mathlib.Tactic.Polyrith` and
    `Mathlib.Tactic.Generalize`.
  - Against the book's checkout 2bf0e10 (Lean v4.21, older than the current
    book), 38 of the 58 files of chapters 1-8 avoid these gaps, but only 3 of
    the 14 in chapters 5-6. Elaborated, 26 of the 58 compile with no error.
    Most of the others also trip Mathlib names that changed after v4.21
    (`abs_add`, `pow_eq_zero`, `Int.ediv_add_emod`, the orientation of
    `add_le_add_left`/`right`, …), which are not QED64 gaps; one proof (C07
    S01's `field_simp`) leaves `1 + 1 = 2`, unverified against stock.
  - C05 S04, C06 S02 and C08 S02 import a module outside the set
    (`Mathlib.Analysis.Calculus.Taylor`, `Mathlib.Combinatorics.Pigeonhole`,
    `Mathlib.Topology.Instances.Real.Lemmas`) and are refused, as are all of
    chapters 9-13.
  - `tests/unit/mil-coverage.test.ts` keeps the 16 served modules that
    chapters 1-8 import in the manifest.
- **Deep but legal proofs go a little further**: `∀ n m : Fin 18, n * m = m * n
  := by decide` now checks (it ended in Lean's "stack is exhausted" on the 4.34
  runtimes); `Fin 20` still does, with no crash (HARDENING #71).
- **Downloads** are slightly smaller: the snapshots are 31.7 MB (init) and
  319.6 MB (Mathlib) compressed, from 32.6 and 321.5 MB.

## What Lean 4.34.0 changed for users (2026-09-22)

The playground served Lean `4.34.0` and Mathlib at tag `v4.34.0` from
2026-09-22 until the 4.35.0 landing (this section moved here from the README
in 2026-10). Visible differences from the earlier 4.33 pairing, as they were
then (the section above says which still hold):

- **Module renames.** Mathlib moved its most-imported modules under
  `Mathlib.Basic.*` (`Mathlib.Data.Real.Basic` → `Mathlib.Basic.Real.Basic`,
  `Data.Complex.Basic` → `Basic.Complex.Basic`, …). The old names still
  resolve here, because the library ships upstream's deprecated shims, but a
  few were removed outright with no shim (`Mathlib.Logic.Basic` →
  `Mathlib.Basic.Logic.Basic`), exactly as on live.lean-lang.org. A header
  served from the preloaded Mathlib environment does not show upstream's
  deprecation warning for an old name.
- **`deriving Fintype` needs an option.** Upstream Lean 4.34 turned
  `backward.isDefEq.respectTransparency` on by default and Mathlib's
  `Fintype` deriving handler was not adapted, so
  `inductive Foo | a | b deriving Fintype` fails in any file
  ("Application type mismatch … `Foo.enumList.Nodup`"). Write
  `set_option backward.isDefEq.respectTransparency false in` before the
  `inductive`, as Mathlib's own tests do. Not a playground defect; the
  compiler battery pins both behaviours.
- **`norm_num` for primality** (`Nat.Prime 37`) needs
  `Mathlib.Tactic.NormNum.Prime`, which is outside the preloaded environment,
  as it was before; `decide` and `norm_num` on arithmetic are unaffected.
