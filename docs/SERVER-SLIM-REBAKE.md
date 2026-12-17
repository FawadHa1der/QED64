# Server-slim snapshot rebake — experiment results (2026-08-27)

Branch: `experiment/server-slim-rebake`. The umbrella and init snapshots were
rebaked against library trees with every `.olean.private` facet removed
(Lean's importer opportunistically reads and retains them; elaboration never
needs them at this Mathlib pin — see docs/history/UPSTREAM-NOTES.md #2).

## Measured results (same runtime `wasm64-0fdfd698a0e97fac`, same probes)

| metric | fat (shipped) | slim | delta |
|---|---:|---:|---:|
| mathlib snapshot raw | 2,755 MB | 1,114 MB | **−60%** |
| mathlib download (gz) | 806 MB | 304 MB | **−62%** |
| init snapshot raw | 342 MB | 121 MB | **−64%** |
| init download (gz) | 107 MB | 33 MB | **−69%** |
| first-visit snapshot payload | 913 MB | 337 MB | **−63%** |
| wasm pre-commit (mathlib session) | 3584 MiB | 2048 MiB | −1.5 GiB |
| heap after full library search | 4.07 GiB | 2.48 GiB | **−39%** |
| first `exact?` (index build) | ~110–230 s | 58 s | ~2–4× faster |
| snapshot load (probe, via-mem) | 1799 ms | 1258 ms | −30% |
| example switch back to Mathlib | 18.9 s | 13.5 s | −29% |

## No-regression evidence

- **Bake = the strongest differential**: the slim bake itself imports all
  4,822 modules of the umbrella through the private-free tree — zero errors.
- **snapshot-probe** (via-mem, init-flags 1) on a 14-theorem stress file
  (rw chains, linarith, norm_num, decide, simp, field inverses, omega,
  `#check`/`#eval`): compiler messages **byte-identical** to the fat
  snapshot, including the one intentional failure (`Nat.Prime 37 by
  norm_num` is unprovable in this umbrella on BOTH — a closure limitation,
  not a slim effect).
- **In-browser battery** on slim: the 7-error catalogue byte-identical
  (positions, wording, error-code chrome); goals at cursor identical; hover
  identical (server facets are KEPT — docstring/signature metadata intact);
  completion rows identical; example switches both directions; `exact?`
  finds the same lemma (`add_comm'`).

## Honest downsides / residual risks

1. `import all M` (module-system syntax) cannot work without private
   facets. Zero Mathlib usage at pin de3a9cf; user-facing failure is loud.
2. Kernel reduction through private bodies of *module-ized* files would
   fail with "unknown constant". Effectively no module-ized files at this
   pin; **must be re-audited at every future Mathlib pin bump** (module
   adoption is growing upstream).
3. Every deployed user re-downloads once (content-addressed names change) —
   but the new payload is 63% smaller, so the re-download is cheaper than a
   single old cold visit.
4. Browser packs still CARRY private bytes (the worker hides them from
   mounts); repacking the packs (core 370→124 MiB raw) is a separate
   follow-up that only affects real-import users' downloads.

## How the slim trees were produced (2026-08)

Since plan B2a (2026-10) `pipeline/release/adopt-release.sh` produces the slim
trees itself, with `unpack --slim` from the release's packs into
`work/adopt/<id>/{core-lib-slim,lib-tree-slim}`, and bakes both snapshots from
them (docs/REBUILD.md §3). The commands below are the original method, kept
as the record. They read the toolchain working directory
`pipeline/toolchain/work/build/stage1`, which QED64 no longer builds (the
compiler is the fork's release; `--artifact` names any stage1 dir). Both
bakes relied on the old default `--work` (`work/snapshot`): since contract 5
(2026-11-21) each also needs `--work <dir>` or `QED64_WORK`.

```sh
# Umbrella tree (from the profile lib tree):
rsync -a --exclude='*.olean.private' --link-dest=$PWD/work/lib-tree \
  work/lib-tree/ work/lib-tree-slim/
# Core tree (from the toolchain artifact):
rsync -a --exclude='*.olean.private' \
  --link-dest=$PWD/pipeline/toolchain/work/build/stage1/lib/lean \
  pipeline/toolchain/work/build/stage1/lib/lean/ work/core-lib-slim/

npm run bake:snapshot -- --name mathlib --lib work/lib-tree-slim \
  --out work/slim-snapshots --reserve 3221225472 \
  --probe 'import QED64.Essential' --artifact pipeline/toolchain/work/build/stage1
npm run bake:snapshot -- --name init --lib work/core-lib-slim \
  --out work/slim-snapshots --reserve 1073741824 \
  --artifact pipeline/toolchain/work/build/stage1
```

Add the `--exclude` steps to the ship chain before its bake steps. The
runtime worker's `HIDE_PRIVATE_FACETS` mount filter (already on main) keeps
runtime real-imports consistent with the bake.

## Promote checklist (when merging this branch)

1. Merge; the only code delta is the 2048 MiB pre-commit in
   `frontend/src/qed64-boot.ts` (now `lib/qed64-boot.ts`) (sized to the 1.11 GiB region + headroom).
2. Copy `work/slim-snapshots/*.snapz` + merge index into `public/snapshots`.
3. `scripts/upload-artifacts.sh` (additive; old snapshots stay for the
   currently-deployed shell), then push — the pinned-manifest scheme keeps
   the window closed as usual.

## Audit at Mathlib `5ed2965` (v4.34.0), 2026-09-22 — slim ships

Runtime `wasm64-36a96239e08fd2e0`, essential 4,354 modules (incl. 80
deprecated shims), umbrella of 5,004 modules. Static half: 308 `import all`
edges in the tree, 14 outside Init/Std/Lean/Lake, all library-internal
(Batteries.Control.*, Batteries.Tactic.Lint.Simp, a few Mathlib.Tactic files
importing Lean.Meta.*); the slim bake imported every umbrella module with
zero errors. Differential half (`work/slim-stress.lean`: rw chains, linarith,
norm_num, decide, simp, field lemmas, omega, term proofs, `#check`, `#eval`):
the **slim snapshot** versus a **fresh import of the fat tree** through the
same `lean_wasm_compile` path (`pipeline/snapshot/snapshot-probe.mjs
--fresh-import --lib <fat tree>`, added for this audit) print byte-identical
messages — 4 lines each, one of them the same "unsolved goals ⊢ Nat.Prime 37"
in both (norm_num's `Prime` extension is outside the essential closure, as it
was at de3a9cf; a scope fact, not a slim effect). A fat SNAPSHOT can no
longer be baked on this runtime: the compactor's object-offset table
(patch 0012, 16-byte slots, doubling at 70% load) crosses 2^27 → 2^28 slots
for the 5,004-module fat tree, and the 6 GiB rehash transient plus the
output reserve no longer fit the 16 GiB space — recorded in the kernel
repo's PATCHES.md; the fat-import differential is the audit method from now
on. Repeat this audit at every Mathlib pin.


## Audit at Mathlib `56a0058` (v4.35.0), 2026-10-23 — slim ships

Runtime `wasm64-36d7f415704473d9` (kernel patch 0042, which imports at the
`.server` level), essential 4,438 modules (incl. 82 deprecated shims),
umbrella of 5,092 modules, now one legacy `.olean` (HARDENING #79). Static
half: 302 `import all` edges in the tree, 15 outside Init/Std/Lean/Lake, all
library-internal: Batteries.Control.{AlternativeMonad,Lemmas} and
Batteries.Tactic.Lint.Simp, ImportGraph.{Lean.Syntax,Shake.DeclNeeds,
Shake.EnvExtension}, and Mathlib.{Data.Nat.Digits.Defs, Tactic.ClickSuggestions.Apply,
Tactic.FieldSimp.Discharger, Tactic.ToDual, Tactic.WLOG}, each opening an
Init or Lean module; the slim bake imported every umbrella module with zero
errors. Differential half (`work/slim-stress-435.lean`: the 4.34 file plus
`Nat.digits` by `norm_num` and `#eval`, `Nat.toDigits` by `decide`, and an
`OrderDual.toDual` term, the targets of the new edges): the slim snapshot
(`--via-mem`) and a fresh import of the fat tree print byte-identical
messages, 6 lines each: the unused-variable linter on the `linarith` case,
"unsolved goals ⊢ Nat.Prime 37" (outside the closure, as before), the
`#check`, the two `#eval`s, and `decide` stuck at `Nat.toDigits 10 123`. The
last is the import level, not slim: a non-`@[expose]` body of a `module`
file lives in its `.olean.private`, which an import at `.server` does not
use from either tree (stock Lean imports a legacy file at `.private`; the
fork's wasm level is `.server` since kernel 0042, `.exported` before it). Repeat
this audit at every Mathlib pin.

## Audit at Mathlib `fc4f59e` (v4.36.0), 2026-11-20 — slim ships

Runtime `wasm64-24f92aa50d027c97`: kernel patch 0048, Emscripten 7.0.0, imports still at the `.server` level as since 0042. The essential pack has 4,526 modules, 98 of them deprecated shims; the umbrella's closure is 5,195 modules, still one legacy `.olean`.

Static half:
- 310 `import all` edges in the tree, 16 outside Init/Std/Lean/Lake.
- The one new module among those 16 is `Mathlib.Tactic.Cases → import all Lean.Elab.Tactic.Induction`. Tactic.Cases is a new essential root at this pin.
- The rest are v4.35's, and all of them are library-internal:
  - Batteries.Control.{AlternativeMonad,Lemmas}, Batteries.Tactic.Lint.Simp;
  - ImportGraph.{Lean.Syntax, Shake.DeclNeeds, Shake.EnvExtension};
  - Mathlib.{Data.Nat.Digits.Defs, Tactic.ClickSuggestions.Apply, Tactic.FieldSimp.Discharger, Tactic.ToDual, Tactic.WLOG}.
- Each opens an Init or Lean module. The slim bake imported every umbrella module with zero errors.

Differential half, on `work/slim-stress-436.lean`: the 4.35 file plus `cases'` and `induction'` proofs, which target the new edge. It is committed as `tests/fixtures/slim-stress.lean` (2026-11-21: the same lines under a header comment; the 4.34 and 4.35 files were never committed). Use it, with a block added for the new edges, at the next pin.
- Both runs used `--dump-messages`, so the comparison is of full message text, not the probe's 160-character echo.
- The slim snapshot (`--via-mem`) and a fresh import of the fat tree print byte-identical messages, 5 each:
  - the unused-variable linter on the `linarith` case;
  - the `#check`;
  - the two `#eval`s;
  - `decide` stuck at `Nat.toDigits 10 123`. That one is the import level, not slim, as at v4.35.
- v4.35's "unsolved goals ⊢ Nat.Prime 37" is gone on both sides, because `Mathlib.Tactic.NormNum.Prime` is now in the essential closure.
- The `cases'` and `induction'` proofs elaborate without a message on both sides.

Repeat this audit at every Mathlib pin.

## Audit at kernel 0050's stage2 core (Mathlib `fc4f59e`, v4.36.0), 2026-12-03 — slim ships

Runtime `wasm64-72345f402955b510`: kernel patch 0050, Emscripten 7.0.0, imports still at the `.server` level. Mathlib and the served modules are those of the audit above. The core library is not: a stage2 core (HARDENING #101) changes every core olean, and with it what a core module keeps private, so the audit was repeated without a new pin.

Static half:
- 310 `import all` edges over 5,195 modules, 16 of them outside Init/Std/Lean/Lake: the list above, edge for edge.
- The slim bake imported every umbrella module with zero errors.

Differential half, on `tests/fixtures/slim-stress.lean`:
- The slim snapshot (`--via-mem`) and a fresh import of the fat tree print byte-identical messages with `--dump-messages`, 5 each.
- They are the audit above's 5, word for word. `decide` is still stuck at `Nat.toDigits 10 123`: that is the import level, not how the core was built.

This audit compares slim with fat on one core, so it cannot see a core that differs from stock Lean's. e4ef493's did: its slim snapshot and a fresh import of its fat tree leave the same `match` after `unfold Float.Model.UnpackedFloat.pack`, where stock reduces it, because an import at `.server` uses nothing from a module's `.olean.private`, in either tree (2026-12-03). The battery's two `core-exports` cases hold the served core to stock's own goal.

## Audit at Mathlib `b19a33d` (v4.37.0), 2026-12-16 — slim ships

Runtime `wasm64-6f18dd381cee78a1`: kernel patch 0051, `lean-emscripten 7.0.3` (Profile A), stage2 core, imports at `.server`, `.olean` format v4 (`OLEAN_VERSION = 4`). The essential pack has 4,604 modules; the umbrella's closure is 5,283 modules, still one legacy `.olean` (`QED64/Essential.olean`, 417,640 B).

Static half:
- 303 `import all` edges over 5,283 modules, 16 outside Init/Std/Lean/Lake — all library-internal:
  - `Batteries.Control.{AlternativeMonad,Lemmas}`, `Batteries.Linter.Simp` (renamed from `Batteries.Tactic.Lint.Simp`);
  - `ImportGraph.{Lean.Syntax, Shake.DeclNeeds, Shake.EnvExtension}`;
  - `Mathlib.{Data.Nat.Digits.Defs, Tactic.Cases, Tactic.ClickSuggestions.Apply, Tactic.FieldSimp.Discharger, Tactic.ToDual, Tactic.WLOG}`.
- Each opens an Init or Lean module. The slim bake imported every umbrella module with zero errors (`init` 116.3 MB raw / 31.4 MB transfer; `mathlib` 1,187.7 MB raw / 326.2 MB transfer).

Differential half, on `tests/fixtures/slim-stress.lean`:
- The slim snapshot (`--via-mem`, 1,246 ms) and a fresh import of the fat tree (51,579 ms) print byte-identical messages with `--dump-messages`, 5 each (`EXACT_STDOUT_MATCH=YES`), matching v4.36.0's 5 messages.

Repeat this audit at every Mathlib pin.

## The whole-Mathlib entry (`full`, HARDENING #100)

`full` is baked from slim trees too: lean-core, mathlib-essential,
mathlib-game-extra and mathlib-rest, 11,546 modules at fc4f59e in Phase 0's
bake, with far more `import all` edges than curated's.
`pipeline/release/adopt-full.sh` runs its audit itself at every pairing that
serves it:
- the static half: `olean-imports --audit --edges-out`;
- a coverage check: every importer beyond curated, Init/Std/Lean/Lake ones
  included, must be listed on an `-- importer:` line of
  `tests/fixtures/full-edges.lean`, or the step drops `full` (an empty edge
  list too). It checks the list, not the cases: an importer no case reaches
  is listed with `(no case: <why>)`, and the step prints how many are listed
  and how many have a case. It is per importer, so a new edge of a listed
  importer shows only in the edge count: compare `full-edges.tsv` with the
  previous pairing's;
- the differential on the region visitors load: `snapshot-probe --via-mem` on
  `full.snap` against a fresh import of the fat tree, both on one probe whose
  header is the entry's own (`import QED64.Essential`, `import Mathlib`), with
  the bodies of `full-edges.lean` and `slim-stress.lean`, and the region's
  module count. Both must print an error on each line the fixtures mark
  `-- expect: error` (at fc4f59e, `decide` stuck at `Nat.bitwise` and at
  `Nat.toDigits`) and on no other line, and no unknown name: two arms that
  agree on a case that stopped elaborating prove nothing.

Phase 0 (fc4f59e on e4ef493 with stage2 oleans, a measurement): 340
`import all` edges, 46 outside Init/Std/Lean/Lake, 30 of them new in 17
importers beyond curated. Two fresh imports printed identical messages, and so
did the region with its scope. Record each Mathlib pin's numbers below, as for
curated.

**fc4f59e on lean-v4.36.0-8143729 (2026-12-03): `full` ships.**
- Four packs, 11,545 modules: lean-core 668, mathlib-essential 4,526,
  mathlib-game-extra 746 and mathlib-rest 5,605. With the umbrella, the region
  holds 11,546.
- 340 `import all` edges, 46 outside Init/Std/Lean/Lake. 17 importers are beyond
  curated, with 30 of the edges, none of them in core: all listed, 8 with a
  case. Phase 0 counted the same.
- The region (`--via-mem`) and a fresh import of the fat tree print identical
  messages, 12 each, with an error on the two marked lines and on no other.

**b19a33d on lean-v4.37.0-4da0c71 (2026-12-16): receipt/audit/coverage pass; `full.snap` bake deferred to >=16 GiB RAM host.**
- Four packs, 11,704 modules: lean-core 678, mathlib-essential 4,604,
  mathlib-game-extra 772 and mathlib-rest 5,650 (`closure(Mathlib)` with Init
  11,307, `Mathlib.*` 8,786). With the umbrella, the region holds 11,705.
- 333 `import all` edges, 46 outside Init/Std/Lean/Lake. 17 importers are beyond
  curated, with 30 of the edges, none of them in core: `Batteries.Data.Array.QSort`
  replaces removed `Batteries.Data.Float.Lemmas`. All 17 are listed in
  `tests/fixtures/full-edges.lean`, 9 with a case.
- The `full.snap` compaction step loaded all 11,705 modules on the 7.8 GiB RAM
  devbox before hitting Linux kernel OOM at 11.56 GiB total (`AnonPages + Swap`);
  run `pipeline/release/adopt-full.sh --stage` + `--promote` on a >=16 GiB RAM
  host (docs/DEPLOY.md) to stage and promote `full`.
