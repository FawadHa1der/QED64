# Testing

## Gates and lanes

Three gates:
- **G0** (every change; no artifacts, no browser): `npx tsc --noEmit && npm
  test && npm run -s typecheck:site && npm run -s build:site && npm pack
  --dry-run --json > /dev/null`.
- **G1** (end to end; the fetched artifacts, a real browser): `npm run
  test:adversarial`, the page lanes, and the integration tier, from the
  table below.
- **G2** (the consumer's view): `npm run test:consumer`.

**Browser lanes run one at a time.** Each starts a browser (a Chromium; the
Firefox boot lane, and the suite under `--browser firefox`, Playwright's
Firefox) that boots a multi-GB runtime. Where several sessions share one machine, run every lane
marked "lock" through the host's browser lock (a FIFO wrapper outside this
repository that admits one browser lane at a time) and never `resident-gate.sh`,
which kills whatever listens on :5184. On a machine of your own, running them
one after another is enough. Between lanes the harness's cool-down
(`harness.mjs cooldown`, below) refuses while a headless Chromium or a
Playwright Firefox is alive. `QED64_FIREFOX_CHANNEL=moz-firefox` (opt-in, since
2026-11-21) makes the Firefox lanes drive the installed release Firefox over
WebDriver BiDi instead of Playwright's own build, a Nightly that runs wasm
several times slower and differs on focus (HARDENING #85): confirm a
Playwright-Firefox focus or timing failure there before calling it a
regression. Neither cool-down sees a release Firefox, or the full Chromium
that the page lane's quit probe runs, so after such a run check by PID that
none is left.

**What a lane is pointed at.** "Dev" means the Vite dev server, `npm run dev`
(http://localhost:5184/), or one started on another port with `PORT=<port>
npm run dev`. The lanes' default URLs are their historical ports, so pass
`--url`. "Served build" means `npm run build:site && npm run preview:prod`
(http://localhost:5185/, the live Worker's own code over `dist/` and
`public/`). Both need `npm run fetch:artifacts` first. Node lanes need the
paired build outputs of "Environment" below.

| Lane | Command | What it proves | Needs | Lock | Pass line (exit 0) |
|---|---|---|---|---|---|
| Unit (G0) | `npm test` | diagnostic parsing, the LSP front door and the framer (the real worker source in a VM); the relay against a fake session; artifact discipline; the CLI contract and the path rule; the edge worker; the package contract; the adversarial harness's pure helpers; the page's element ids, no `color-scheme`, the library choice's markup and CSS (the chip icon-only at 720 px or less, with a dot while a library is in use, and a double border under forced colours; the note strip that wraps; the dialog's own live region, `#libnotice`'s focus, the progress bar's fixed name and description, the chip's `aria-hidden` percentage and the curated card's name), and the editor font and theme names main.ts copies from the installed lean4monaco (`page-look.test.ts`); the page's file keys and refusals (`file-io.test.ts`), the splitter's share (`splitter.test.ts`), the first-library-search hint's tactic families (in code, not comments or strings) and per-session warm indexes keyed on Lean's progress through a version that names the search, replayed from the live trace of 2026-11-13 and a seeded lagging-worker model, and its feed (versions and progress) on the real relay (`search-hint.test.ts`, `tests/fixtures/search-hint-trace-2026-11-13.json`), single-document references and rename over a fake documentHighlight (`single-doc-refs.test.ts`) and its curated-Mathlib words against the umbrella manifest and README (`mathlib-coverage.test.ts`); the engine-stack guard's classifier and note on real captured messages (`stack-limit.test.ts`, `tests/fixtures/stack-limit-messages.json`) and the page's note on the real relay and taps (`stack-limit-notes.test.ts`); the docs' links (`docs-links.test.ts`: every relative Markdown link in README.md and docs/, and every `docs/…` path cited in the code); the opt-in entry rules (HARDENING #100): the reader's per-entry rule, no automatic boot or widen, the choice and its shadow, and the policy's choice across reboots (`opt-in-entries.test.ts`, `overlay-environments.test.ts`); cached-only boots checked before the runtime (an absent region refused, a held one left to the worker), and the worker's capability (`opt-in-boot.test.ts`); the worker's cached-only reads (`raw-cache-busy.test.ts`); prefetchRaw's click guard, the partial cleanup under the writer lock (removeRawPartial, and a cancel's or a silence's removal retried while the dying worker holds the partial, which a new download of the page waits for), the sweep's retired names, and the region probe that tells an absent region from one it cannot read now (`raw-cache.test.ts`); and the gate constant's census (`opt-in-rules.test.ts`); the stock page's library choice (HARDENING #100): every load-time decision, note and word, the marker verdicts, the eviction rule and the short-reservation trigger (`library-choice.test.ts`), the storage and Web Lock helpers, the heavy-tab lock (held for the whole load, so a library tab whose session is light still gates a second tab), its marker (only while the tab is visible; removed for good at `pagehide`: a session after that writes none) and the decision lock, with throwing storage and a fake lock manager (`library-store.test.ts`), the settings over a fake DOM: where they speak (the dialog's own live region while it is open) and in which order (the focus first; a message takes the focus and is said there once; words said again are said again), where the focus goes after an action hides or disables its control, the chip's name and tooltip during a download (waiting or downloading, never rewritten), a refusal, a region held now shown as stored, a refused Remove, a duplicate of a curated tab whose twin runs the library, a Remove that found nothing, a finished download's note while another tab holds the library, and the version line, hidden when the Mathlib or the Lean is unknown (`library-settings.test.ts`), the page rules' census behind `OPT_IN_PAGE`, with main.ts's wiring read as source (`opt-in-page.test.ts`), and the page API's opt-in refusal (`page-api.test.ts`); the All of Mathlib adopt step (HARDENING #100): the receipt, coverage (every importer listed, and how many have a case), entry and D1 (an error on each line the fixtures mark `-- expect: error` and on no other) decisions and the script's stage and promote against fakes, where every drop leaves the curated set untouched with one DROPPED line (a signal during the put-back too, a second Ctrl-C included), a re-stage that cannot fit keeps a staged set and its verdict, a failed or killed promote can be retried, a signal after the promote keeps it and a promote exits 0, each disk floor measures the volume its write lands on, and the watchdog stops only its own process; and the R2 clean-up of superseded regions, which refuses on any failed read, a rollback commit with the live index, or a kept region R2 does not hold (`adopt-full.test.ts`); adopt-release's landing warning while All of Mathlib is served (`adopt-release.test.ts`); the served index's opt-in rules and the kill switch's line (`served-index.test.ts`); and olean-imports `--edges-out` (`import-lane.test.ts`) | nothing (`frontend/node_modules` for its `typecheck:site` pretest) | no | vitest `Test Files … passed` |
| Integration | `npm run test:integration` | the real wasm64 runtime under Node: prelude parse, Init import + `numBits=64` + kernel-checked `rfl`, positioned errors and run verdicts (through `supervised-run`), `sorry`, the persistent path (init sequence, resident recheck, error-count return, survival after failure), the FileWorker exit hook, the thread guard at the heap's cap (HARDENING #98: a thread creation at a 1 GiB cap, with the guard and without it; what it must end in follows the runtime, read before the run: before the kernel's W1 fix a real NULL thread block, which the guard refuses and which without it starts threads on the zeroed block until the tripwire ends the session; with the fix, its `release.json` beside the artifact at `kernel.patch` 0049 or later, Lean's out-of-memory panic in both runs); Lean options reach the FileWorker (`lean-options.test.ts`: resident-probe `--option-check` with and without `--lean-option autoImplicit=false`, on the page's argv and thread setup); the runtime's `lean.wasm` holds both of kernel patch 0036's stack-guard phrases that `lib/stack-limit.ts` matches (`stack-guard-phrases.test.ts`, HARDENING #92: a reword fails here, at the adoption, not silently in the browser) | `QED64_LEAN_ARTIFACT`, `QED64_INIT_SNAP` (`lean-options.test.ts` runs resident-probe on that file's directory unless `QED64_SNAP_DIR` names one; it skips, naming the variable, without them; `stack-guard-phrases.test.ts` reads only `QED64_LEAN_ARTIFACT`); `QED64_RUNTIME_W1_FIXED=1` declares a runtime with the kernel's W1 fix that has no `release.json` beside it (`fileworker-exit.test.ts`) | no (one heavy wasm Node at a time) | vitest `passed`, nothing skipped |
| Slow tier | `QED64_SLOW=1 npm run test:integration` | `import Lean` loads its full closure and runs metaprograms; a snapshot bake produces a valid compacted region | as Integration | no | as Integration |
| Snapshot probe | `node pipeline/snapshot/snapshot-probe.mjs --via-mem --artifact <dir> --lib <tree> --snap <file> --probe-file <lean>` | a baked snapshot loads through `lean_wasm_load_snapshot_mem` (the browser worker's path) and the follow-up compile is an env-cache hit within a budget | a stage1 dir, a raw `.snap` and its tree | no | `SNAPSHOT PROBE PASS` |
| Release audit | `npm run verify:release` | the served runtime's and profiles' digests, re-derived from the bytes in `public/`: runtime chunks and whole files; each profile's parts and inflated raw pack (the largest is multi-GB); and the profile index's pairing with that runtime. The snapshots' digests are not checked here. The browser has installed no pack since D1, so the pack digests audit the release, not anything the browser trusts | fetched artifacts | no | `RELEASE VERIFIED` |
| Mutation | `node tests/mutation/edit-coalescer-mutants.mjs [--only <substring>]` | every back-pressure rule of `lib/edit-coalescer.ts` is pinned: each deliberate wrong rule, applied to a copy under `work/embed/mutants`, fails the coalescer's and the session adapter's suites | nothing | no | `edit-coalescer-mutants: N/N killed` (1 = a survivor, 3 = the baseline fails) |
| Consumer (G2) | `npm run test:consumer -- --work <dir outside the repo>` | the packed tarball alone suffices: every `exports` key resolves from the extracted package (paths outside `exports` refused), `qed64/edge` and the olean reader load, and `tests/consumer/fixture/` (a `qed64/embed` page, docs/EMBEDDING.md §6.1's headless boot and worker staging, a `qed64/edge` Worker) type-checks and builds with the repo's tsc and Vite, and the recipe of docs/EMBEDDING.md §8 ("Offer it in your own page") type-checks; the repo and its node_modules stay untouched | nothing (`--keep` keeps the run dir) | no | `CONSUMER CHECK PASS` |
| Suite | `npm run test:adversarial [-- --skip-compiler] [-- --browser firefox]` (`tests/adversarial/run.mjs`) | pretest (`typecheck:site`), its own Vite on :5187, preflight, the compiler battery, a cool-down, then e2e; one report directory per run. `--browser firefox` (default `chromium`) runs the preflight's boot smoke and every e2e scenario in Playwright's Firefox instead (HARDENING #75; `npx playwright install firefox`); the run directory name ends in `-firefox` and `e2e-report.json` carries `browser`, so a report says which engine ran (the per-run directories are timestamped either way; the legacy `work/adversarial/{report.md,e2e-report.json}` copies are the last run's, whichever engine) | fetched artifacts; the battery's pairing, `-- --snap <file> --artifact <dir> --lib <tree>` or the three variables of the battery's row (else `--skip-compiler`) | lock | `report: …/report.md`, exit 0 (3 = a lane refused, 1 = product failures) |
| Preflight | `node pipeline/release/preflight.mjs --url <page url> [--no-boot]` | the pairing the URL boots: manifest, every chunk (HEAD size, non-HTML type), the snapshot index and files, each entry's `runtime` against the manifest's `buildId`, the profile index, and one headless boot smoke | dev or served build | lock (no browser with `--no-boot`) | `PREFLIGHT OK buildId=… mode=… snapshots=…` (3 = `PREFLIGHT REFUSED: …`) |
| Compiler battery | `node tests/adversarial/compiler-battery.mjs --snap <file> --artifact <dir> --lib <tree> [--jobs 3] [--probe <snapshot-probe.mjs>] [--messages-dir <dir>] [--transport compile\|fileworker [--settle-ms 5000]]` | the corpus's must-succeed, must-error and golden-message cases against the Mathlib snapshot under Node, on the runtime the browser ships (`snapshot-probe --via-mem`, a bounded pool), with no PANIC anywhere. `--transport fileworker` (tier 3, R4) runs each item as the page does: the resident FileWorker (`resident-probe.mjs --probe-file`) on the worker's argv and thread setup, with `init.snap` (beside `--snap`) and `--snap` seeded, no alias rewrite (headers are served covered or refused), and a stable-drain settle (resident-probe's 5 s, or `--settle-ms <ms>`, forwarded: it is part of each item's wall time); `mathlib-name-shadow-faithful-compile` runs on the compile path only (#43), and its pass line reads `compiler battery (fileworker): N/N passed` | the pairing: `--snap`, `--artifact` and `--lib`, or `QED64_MATHLIB_SNAP`, `QED64_LEAN_ARTIFACT`, `QED64_LIB_TREE` (with neither, exit 2 and a `REFUSED` record) | no browser (heavy: `--jobs` wasm Nodes) | `compiler battery: N/N passed` (3 = infra only) |
| e2e | `node tests/adversarial/e2e.mjs --url <dev url> [--only <name>] [--fs-reads]` | boot, golden message batteries, UI-glitch checks, editor action storms with recovery, `module` buffers through the resident FileWorker and the hover docstring of an imported name (kernel 0042, HARDENING #80), the share-link gate (HARDENING #77), `import Lean` on every session path (HARDENING #82), the worker-kill drill, memory telemetry, speed budgets | dev | lock | `e2e: 29/29 passed` |
| Editing latency | `node tests/adversarial/editing-latency.mjs --url <dev url> [--rounds 3]` | header-switch, admit, body-edit, completion and error-clear times, read from `qed64.status()` facts only | dev | lock | `SUMMARY {…}` (3 = no header fact) |
| Crash gauntlet | `node tests/adversarial/crash-gauntlet.mjs <url> [minutes] [mixed\|imports]` | sustained example switches, garbage bursts and header flips: the page survives and the breaker does not halt | dev | lock | the step log, exit 0 (1 = page crash, 2 = halted) |
| Liveness faults | `node tests/adversarial/liveness-faults.mjs --url <dev url> [--only <scenario>]` | HARDENING #52's mailbox, kick, liveness probe and exit hook, each by fault injection into the live worker: mailbox-mode, idle-no-probes, long-silent-command, lost-wakeups-healed, wedge-recovery, exit-detected; and #78's early-death-detected (a fresh session's Worker terminated at its first ready, before any heartbeat, is declared dead by the watchdog the arm starts); and #98's thread-guard (the glue's `spawnThread` is wrapped and has seen the session's spawns, the tripwire is armed with the runtime's table count, and the glue's own create path given `pthread_ptr` 0 returns 6, takes no Worker and kills the session at once, `crash`/`oom`) and thread-tripwire (the first 9,726 bytes zeroed, as a thread at address 0 does: the count reads 0 and the session dies within two ticks) | dev | lock | `liveness-faults: 9/9 pass` |
| Page API | `node tests/adversarial/page-api.mjs --url <dev url> [--only <scenario>]` | `qed64.api` as an embedder uses it (docs/EMBEDDING.md §2–§4): code-top-level, embed-code (with the plain page's own UI silent or not rendered in the frame: the examples menu, `#pageactions`, `#mathlibnote`, `#splitter`, `#pstatus`, the library chip, note and dialog (`#librarybtn`, `#librarynote`, `#librarydialog`, with an opt-in library offered: the served index's, or a copy of curated Mathlib's entry the lane adds), and the boot card's `#bootshow` never shown during the boot; no `#fileinput`, and Ctrl/Cmd+S left to the browser), embed-setdoc, memory (`status().memory` is numbers once settled, read on a later turn; HARDENING #76), events, restart, bad-param | dev or served build (both answer `/embed-host.html`) | lock | `page-api: 7/7 pass` |
| InfoView actions | `node tests/adversarial/infoview-actions.mjs --url <url> [--only <scenario>] [--browser chromium\|firefox]` | the InfoView's editor RPC on the real page (HARDENING #56): capability-flag, try-this-apply, conv-generate, foreign-show, restart-file (the InfoView's Restart File restarts the session), copy-to-comment (the page's "Lean 4: Copy Goal to Comment" action, UX I3.4); focus-return (HARDENING #85: after a click in the InfoView the keys reach the editor; it proves the fix only with `--browser firefox --only focus-return`, and Chromium is its control) | dev or served build | lock | `infoview-actions: 7/7 pass` (Firefox `--only focus-return`: `1/1`) |
| Page UX | `node tests/adversarial/page-ux.mjs --url <url> [--only <scenario>] [--browser chromium\|firefox] [--run-dir <dir>]` | the plain page's own UX (the UX parity batch of 2026-11-06, and HARDENING #92), each scenario on its own page with an Init-only document: a11y-status (the pill's screen-reader echo `#pstatus`; its embed half is page-api's embed-code), share-link (Copy link, HARDENING #77), example-undo and buffer-flush (HARDENING #86), look and layout (HARDENING #87; look also the InfoView frame's name, UX A1.4), show-editor and content-halt (HARDENING #88), file-actions (HARDENING #89), splitter-drag (HARDENING #87's splitter paragraph), references-rename (HARDENING #90), signature-help (HARDENING #91), stack-limit (HARDENING #92: Lean's stack-guard error stays an error and carries QED64's note in the event, hover, InfoView and its RPC reply, the pill counts it, also under `?embed=1`; Chromium at Fin 28, Firefox at Fin 44) | dev or served build | lock | `page-ux: 13/13 pass` |
| Reload storm | `node tests/adversarial/reload-storm.mjs --url <url> [--runs 5] [--embed] [--ballast-mb N] [--headed] [--boot-budget-ms 600000] [--hold-ms 0]` | five reloads 3 s apart per run, a fresh browser per run, `ready` again after them; a crash is classified by the V8 OOM line (HARDENING #53, #55); `--embed` reloads a same-origin host page around the frame; `--ballast-mb N` (with `--embed`) makes that host hold N MiB of live JS objects in the renderer's shared pointer cage, a heavy embedding page (#55 residual: 800 MiB crashed 8/8 and 0 MiB 0/8 on 3ab1c6a9, every dose up to 2400 MiB 0/4 on 36d7f415); each run also counts the `.snapz` requests after the first ready and the `[boot] raw cache busy` lines | dev or served build (stock and `--embed`) | lock | `RELOAD-STORM <tag>: 0/N crashed …` (1 = a crash, 2 = an unknown flag or a bad `--boot-budget-ms`/`--hold-ms`, 3 = nothing booted) |
| Edit storm | `node tests/adversarial/edit-storm.mjs --url <served url> [--reps 2] [--scenarios …] [--run-dir <dir>] [--tag <label>]` | an edit per keystroke over work that ignores cancellation: no crash, death or reboot, ready at the last version, the pool within tolerance (HARDENING #59; `?edithold=0` is the control arm); the opt-in `pagelong` is `pageslow` with a 133-character example, about 20 s of typing (R16 #59: growth must not trend with typing length); `--tag` names `edit-storm-<tag>.json`, its samples and its log, so interleaved arms share one `--run-dir` | served build | lock | `edit-storm: N/N pass` (1 = a run failed, 2 = a bad `--tag`, 3 = infrastructure) |
| Boot card | `node tests/adversarial/boot-card.mjs --url <served url> [--scenario slow-link\|check-fallback\|all]` | a cold first visit over a shaped link: the boot card shows progress the whole way, and the check fallback appears while an Init-only buffer elaborates (HARDENING #54) | served build | lock | `boot-card: N/N passed` |
| Unpaired snapshot | `node tests/adversarial/unpaired-snapshot.mjs --url <served url> [--scenario unpaired\|rescued]` | a snapshot of another runtime is refused before the runtime starts and before a byte of it downloads (HARDENING #62); `rescued`: a mispaired served index is replaced by the pinned runtime's per-build copy (HARDENING #64; a server without the copy gets the served index's own bytes for it) | served build | lock | `unpaired-snapshot: PASS (n/n checks, <scenario>)` |
| Stale regions | `node tests/adversarial/stale-regions.mjs --url <served url> [--browser chromium\|firefox] [--wait-ms 300000]` | earlier releases' OPFS regions are swept (HARDENING #95). On a fresh profile the default Mathlib example puts the init and Mathlib raw regions in OPFS; the live set is what that boot left. The lane then plants files beside them: other digests of `init` and `mathlib` (raw, compressed, partials), plus foreign ones (an unlisted name, `mathlib.dev.*`, `notes.txt`). A `?snapshots=snapshots` load must remove nothing. A plain load must remove exactly the stale files (logged once, by name), keep the foreign files, and leave the live regions untouched: same size and `lastModified`, and no `.snapz` request after the first boot (a removed live region would be hidden by the boot's re-download otherwise). Each load ends `ready` (not `headerRefused`) with 0 deaths. It also records, without gating, what the browser's `dir.keys()` walk does when entries are removed during it (`walkProbe`). Exit 2 for a usage error; exit 3 `REFUSED` when a ready first boot left no complete Mathlib region to compare | served build | lock | `stale-regions: PASS 5 stale files swept on the plain load, none under ?snapshots=, 3 foreign files kept, the live regions untouched (0 .snapz after the first boot); loads …, 0 deaths; walk probe: N of 8 removed inside one keys() walk (<browser> <version>)` |
| Library settings | `node tests/adversarial/library-settings.mjs --url <served url> --out <dir> [--browser chromium\|firefox] [--only <scenario>] [--server-log <file>] [--wait-ms 600000] [--beyond <module>] [--keep-profiles] [--firefox-private]` | the stock page's library choice (HARDENING #100, part 2) over a served build whose main index offers an opt-in `full` (a preflight refuses any other): a first visit is unchanged (curated, no `full` request, the download figure written by the page and computed from the served runtime and index, never the markup's own, an icon-only chip); the chip and the dialog (the version line, the warning, the size-naming button, focus, `#mathlibnote` opens it, the bar fits); a background download with progress and Cancel while the editor works (the chip's name the same throughout, the bar named; the focus on Cancel, then on the cancel's message), its partial and writer's lock gone within 3.5 s of a cancel, a Download clicked within 200 ms of a Cancel that waits for this tab's own stopping download (never "waiting", never "Another QED64 tab"), and a reload mid-download asked about first and leaving no partial; download, then Switch now, carries an opened shared snippet and boots from storage; a cached reload (`#mathlibnote` hidden under an unknown name that shows it on curated), and a reload once the library's boot reads its regions, with no crash note and no worker death after it; switch back; remove (said in the dialog's own live region); a second tab (curated with "Use it here too", Remove refused, also in a dialog painted before the other tab took the library, one tab's download waited for in the other, this tab's text carried although another tab saved later) and two loads at once from an import-free text, their decisions queued together behind a held decision lock (one boots it light and keeps its lock, so the other gets "Use it here too"; each then widens to its own library); a renderer crash, then Try again; a tab's own reload after a discard is no crash (emulated: the lane defines Chromium's `document.wasDiscarded`, which Firefox lacks, in both browsers), and a tab that navigated away left no marker; a withdrawn and an updated entry free the region (an updated one, beside a tab that still runs the old digest, offers the new download in the note and the dialog, never "Use it here too", and keeps the choice until that tab has gone); a region gone under a full tab reloads once into curated, and gone again in that tab after a new download reloads no more (the breaker halts, and the halted note and pill say why); a halt under full offers curated; a short reservation gets its note; Chromium's in-memory OPFS allows one attempt; `?embed=1` shows, reads and writes nothing, and `api.restart` refuses an opt-in name there. A fresh persistent profile per scenario; a seeded scenario checks that its seed ran; a renderer crash is the page's `crash` event or, in Firefox, a minidump in the profile (release Firefox emits no `crash` event; the dumps are copied out before the profile goes); a reported quit probe per browser (Chromium quits gracefully, by SIGTERM to the full Chromium's own process; Firefox closes its context) | a served build whose `/snapshots/index.json` offers `full` with `optIn`: the adopt step's candidate, or a lane tree built as the header comment of `tests/adversarial/library-settings.mjs` says (Setup (a): hard links, the shell built with `--configLoader native`, the lane index copied over `<dist>/snapshots/index.json`, then the lane's served-index preflight); `--server-log` for any Firefox run | lock | `library-settings: 17/17 pass (chromium <version>)`, `library-settings: 8/8 pass (firefox <version>, moz-firefox)` (the channel as given; without `QED64_FIREFOX_CHANNEL`, `(Playwright firefox <version>)`, which is not release Firefox), and a quit-probe line each with the same browser words, `pagehide ran`, `read as a crash` or `inconclusive (…)`: any but `pagehide ran` goes to the user before the first `--promote` |
| Snapshot network cut | `node tests/adversarial/snapshot-network-cut.mjs --url <served url> [--scenarios once,lasting,manifest] [--cut-mode truncate\|abort]` | a single cut `.snapz` response is absorbed (ready, 0 deaths); a lasting cut halts the relay with a `network` death after one runtime start, not three, the boot card says "the download was interrupted" (HARDENING #88), and a reload after the network returns is ready, in both cut modes (truncate: a body that ends early is `network`; abort: "Failed to fetch") (HARDENING #63) | served build | lock | `snapshot-network-cut: 2/2 pass` |
| Search hint | `node tests/adversarial/search-hint.mjs --url <served url> [--browser chromium\|firefox] [--only typed\|race\|warm] [--hint-ms 8000] [--search-ms 300000]` | the first library search's pill hint in a real browser (HARDENING #88, 2026-11-14; #93), each case in a fresh Lean session, the pill read by a MutationObserver. The search line sleeps first (`... by sleep 5000; exact?`): since the runtime links mimalloc a first search's index builds in seconds, often under the hint's 3 s, so the sleep keeps a search that has not run yet on screen past 3 s on any runtime. `typed`, that line typed at 40 ms a key under `import Mathlib`: the hint shows within 8 s, stays until Lean's "Try this", then goes (the 2026-11-13 race is recorded, but this case can no longer produce it: the version before the "?" sleeps 5 s too; `race` covers it); `race`, the race forced: the line checked as `... by exact` (no search), then a trailing newline whose `elaborating` status makes the page replace that `exact` with `sleep 5000; exact?` in one edit, so Lean's `ready` for the older version arrives with the search on screen: the case first proves the race happened (else REFUSED, exit 3), then the same checks (the page code before 2026-11-14 fails it); `warm`, `race`'s session: a second search plus `#eval IO.sleep 7000`, a stretch of 6 s or more with no hint. 0 deaths, no renderer crash. About 3 min in Chromium on the dlmalloc runtime (two cold searches), under a minute on the mimalloc one | served build | lock | `search-hint: PASS typed hint at N ms, Try this at N ms; race hint at N ms, Try this at N ms, raced; warm N ms, no hint true (<browser> <version>)` |
| Deep recursion | `node tests/adversarial/deep-recursion.mjs --url <served url> [--scenarios seeded,typing,legal,theorems,pause] [--legal <lean source>]` | deep `decide` recursion ends in Lean's own error with the checker alive, not a pthread JS-stack overflow (HARDENING #60); `legal` (opt-in, needs `--legal`): a proof that is deep but within a browser's stack CHECKS, no error diagnostic (no "stack is exhausted"), no death or halt (the other side of the guard: kernel 0036's probe reserved 128 KiB of a Chrome Worker's stack, 2026-10-09); its calibrated cases (HARDENING #67, Init only): `--legal 'theorem deepLegal : ∀ n : Fin K, ∀ m : Fin K, n * m = m * n := by decide'` with K = 16 (must pass: the runtime's default probe with #70's synchronous elaboration), K = 18 (passes since lean-v4.35.0-b081e7c, 2026-10-23, and on lean-v4.36.0-e4ef493 in 4 of 4 runs, 2026-11-21; on the 4.34 runtimes it ended in the error K = 20 still gives), K = 20 (Lean's "stack is exhausted", 0 deaths: an accepted limit, HARDENING #71), K = 28 (must FAIL with Lean's error and 0 deaths: the over-deep side); `theorems` (opt-in, HARDENING #70): 20 Mathlib theorems and a wrong 21st, seeded, settle with exactly one error, on the last line, and no renderer crash (Lean's default Elab.async held ~46 pthreads and crashed the tab); `pause` (opt-in, HARDENING #72): an Init-only `#eval deep 100000` of a recursive `def`, seeded, overruns the engine stack in the IR interpreter (a 25-step `<;>` chain did until kernel 0040): exactly 1 death, relay halted with `lastDeath` code `ENGINE_STACK_OVERFLOW`, still 1 death 10 s later (no reboot loop), the QED64 note with that code published; then `setDocument("example : True := trivial")` settles ready with no further death | served build | lock | `deep-recursion: 2/2 pass`. It passed both scenarios on wasm64-57ae00dc5f6ce958 (kernel patch 0036, adopted with lean-v4.34.0-41ec565) and fails on 0035b and earlier: it is #60's regression check |
| Firefox boot | `node tests/adversarial/firefox-boot.mjs --url <served url> [--wait-ms 180000] [--check-ms 120000]` | Playwright's Firefox (`npx playwright install firefox`), or release Firefox with `QED64_FIREFOX_CHANNEL=moz-firefox`, boots a served build to ready, then a correct proof settles with 0 errors and a wrong one with exactly 1, with 0 deaths and no failed request; it counts Firefox's legacy-EH deprecation warnings (one per instantiation) and prints console and page errors; exit 3 `REFUSED` when Firefox did not launch or the served page is not cross-origin isolated (no Firefox flag fakes COOP/COEP), exit 1 only for the product (never ready, wrong diagnostics, deaths). No prefs are passed: Memory64 is on since Firefox 134 and the `javascript.options.wasm_memory64` pref is gone since 141. Until 2026-10-16 no Playwright Firefox boot ever reached ready: `installProfile` awaited `navigator.storage.persist()`, which never settled there (Firefox prompts for persistent storage; the wait on the prompt is inferred, HARDENING #75); a Chromium lane cannot see a Firefox-only stall, which is why this lane is in the regular gate | served build | lock | `firefox-boot: PASS ready in N s, good check N ms (0 errors), bad check N ms (1 error), 0 deaths, N Workers, N legacy-EH warnings (Firefox <version>)` |
| Resident gate | `tests/adversarial/resident-gate.sh` | the post-rebuild gate: typecheck, a restarted dev server on :5184, preflight, e2e, latency, battery, with cool-downs | the staged pairing (`resident-url.sh`); the battery's pairing, `QED64_BATTERY_ARGS` or the three variables (else the battery's `REFUSED` line) | not on a shared host (it kills the :5184 listener) | each lane's line; `GATE-REFUSED: …` exit 3 |

Helpers, not lanes: `tests/adversarial/harness.mjs run-dir|cooldown` (the run
directory, the cool-down), `resident-url.sh` (the dev URL of the staged
pairing), `buffer-probe.cjs <url> <file> <line> <regex> …` (type files into
the served editor and match the InfoView), `renderer-sampler.py`,
`reload-storm-summary.py` and `reload-storm-timeline.py` (the reload storm's
process sampling and A/B statistics).

## Environment: where the lanes find the runtime and the snapshots

Every lane that needs a built artifact takes it from a flag, else from the
variable below; with neither, a tool exits 2 naming the flag and the
variable, and an integration test skips naming the variable
(docs/CLI-CONTRACT.md "Path resolution"). No lane falls back to this
checkout's old repo-relative defaults (removed in contract 5) or to another
project's checkout. From a worktree without build outputs, point the
variables at an adoption's outputs (below).

| Variable | Used by | After a release adoption (`$W` = `work/adopt/<id>`) |
|---|---|---|
| `QED64_LEAN_ARTIFACT` | `npm run test:integration` (all five files), node-runner, snapshot-probe, persistent-probe, bake-snapshot, the compiler battery, resident-probe | `$W/artifact` (the release runtime, its `lean-lib` as `lib/lean`) |
| `QED64_INIT_SNAP` | `tests/integration/fileworker-exit.test.ts`, `tests/integration/lean-options.test.ts` (its directory, when `QED64_SNAP_DIR` is unset) | `$W/snapshot/init.snap` |
| `QED64_MATHLIB_SNAP` | the compiler battery (`--snap`; `run.mjs --snap` forwards) | `$W/snapshot/mathlib.snap` |
| `QED64_LIB_TREE` | the compiler battery (`--lib`: the tree the snapshot was baked from), snapshot-probe | `$W/lib-tree-slim` (the battery's; snapshot-probe of the mathlib snapshot too) |
| `QED64_SNAP_DIR` | resident-probe (`--snap-dir`), `tests/integration/lean-options.test.ts` (over `QED64_INIT_SNAP`'s directory) | `$W/snapshot` |
| `QED64_WORK` | bake-snapshot and node-runner (`--work`) | a scratch dir of your own (a bake for another runtime must not use the paired set) |
| `QED64_STAGING` | bake-snapshot (`--out` = `<it>/<buildId>/snapshots`) | `work/staging` (adopt-release.sh stages into `work/staging/<buildId>/`) |
| `QED64_SLOW` | `npm run test:integration` (unset: the slow tier is off) | — |

**After a release adoption** (`pipeline/release/adopt-release.sh`, docs/REBUILD.md
§3) the paired build outputs are the adoption's, under `work/adopt/<id>/`
(`$W`): `QED64_LEAN_ARTIFACT=$W/artifact` (the release runtime with its
`lean-lib` as `lib/lean`), the battery's `--snap $W/snapshot/mathlib.snap`
and `--lib $W/lib-tree-slim` (`QED64_MATHLIB_SNAP`, `QED64_LIB_TREE`),
`QED64_INIT_SNAP=$W/snapshot/init.snap` (the integration tier's; its
`lean-options.test.ts` runs resident-probe on that file's directory,
`$W/snapshot`). Since contract 5 no tool under the path rule, and none of
the lanes above, reads the main checkout's
`pipeline/toolchain/work/build/stage1` or `work/snapshot` by default any
more. Only the tier-3 `thread-storm-probe.mjs` and `fileworker-exit-probe.mjs`
still default to them, silently, so pass those two their paths. The
directories stay the OLD runtime's after a switch: a variable pointed at
them makes the battery and the Node probes, and a tier-3 probe's default
makes that probe, test a runtime that is no longer served.

**Before adopting an emsdk or a Node version** (HARDENING #96), bake a region
over 2 GiB (whole Mathlib) with bake-snapshot: it must pass the region check.
Then load it by path with snapshot-probe (no `--via-mem`). A NODEFS transfer
over 2^31-1 bytes once "succeeded" with the wrong bytes, and no smaller
region exercises that path.

`npm test` itself needs none of them: `tests/unit/tool-paths.test.ts` runs
the tools from a scratch copy of the checkout, with every variable cleared,
and never loads a runtime.

The browser lanes need none of them either: they read the **served tree**
under `public/` (the tracked manifests plus the bytes they pin), which `npm
run fetch:artifacts` fills (docs/CLI-CONTRACT.md "fetch-artifacts"). What the
variables name is different: build outputs (a stage1 dir, raw `.snap`
regions, the olean trees they were baked from) that no served file contains
and fetch:artifacts does not produce.

## A fresh clone

A fresh clone runs G1 after `npm run fetch:artifacts`, in two halves:

1. **The page lanes, from the clone alone.**
   ```sh
   npm ci && npm --prefix frontend ci && npx playwright install chromium firefox
   npm run fetch:artifacts          # public/: runtime chunks, profile parts, snapshots (~2.3 GB), verified
   npm test                         # G0's unit suite
   npm run test:adversarial -- --skip-compiler   # preflight, cool-down, e2e (29/29)
   ```
   and the page lanes below against a dev server on the same tree (page-api,
   infoview-actions, page-ux, liveness-faults, reload-storm stock and embedded,
   edit-storm against `npm run build:site` + `npm run preview:prod`). A
   second `fetch:artifacts` downloads nothing (every file present with its
   digest is skipped); a file that fails its digest is never renamed into
   place, so a half-finished run is resumed by running it again.
2. **The Node lanes, with the paired build outputs.** The compiler battery
   (`npm run test:adversarial` without `--skip-compiler`) and the integration
   tier (`npm run test:integration`) load the runtime under Node from a stage1
   dir and raw snapshots, which a clone does not have and fetch:artifacts does
   not produce: set `QED64_LEAN_ARTIFACT`, `QED64_MATHLIB_SNAP`,
   `QED64_LIB_TREE` and `QED64_INIT_SNAP` (the table above) to a pairing built
   per docs/REBUILD.md, or to another checkout's. Without them the battery
   refuses (exit 2, the `no-path` line, a REFUSED row in report.md) and the
   integration tests skip naming the variable; nothing falls back to an
   owner-only directory.

`fetch:artifacts --origin <url>` takes the bytes from another deployment
(a local `npm run preview:prod`, a staging Worker); `--release <dir|url>`
takes the runtime and the profile packs from a Lean fork release in the
served layout (its `release.json` is checked too), and the snapshots, which
the site owns, still from `--origin`.

`npm run preview:prod` (`scripts/serve-dist.mjs`) is the live Worker's own
code (`infra/worker.js`) behind a Node server, with `dist/` and `public/` as
its bindings (docs/DEPLOY.md, "Local preview: the Worker's own code"); the
lanes that name it run against it unchanged. Its default `QED64_EDGE=hardened`
is `infra/worker.js`, what is deployed: the hardened edge-worker defaults, the
pinned record, and the two indexes from `dist/` (D2: the build copies the
tracked `public/snapshots/index.json` and `public/profiles/index.json` in).
`QED64_EDGE=legacy` is the Worker deployed before 2026-11, a rollback target,
which reads the two indexes from `public/`. A `dist/` built before this change
has no indexes (they answer 404 under the default): rebuild it.

## Adversarial suite (`npm run test:adversarial`, tests/adversarial/)

Harness trust rules (docs/history/ARCHITECTURE-REEVALUATION-2026-09-02.md C7,
HARDENING #32-#35): the harness must be able to tell infrastructure from
product, and a run that cannot boot must refuse rather than fail scenarios.

- **Pretest.** `npm test` and `run.mjs` first run `npm run typecheck:site`
  (the root `tsc` does not cover `frontend/`) and refuse on failure; `npm
  test` skips it with a printed notice when `frontend/node_modules` is absent
  (a fresh clone — run `npm --prefix frontend ci`), `run.mjs` never skips. tests/unit/lean4monaco-fixes.test.ts likewise skips its installed-file suites with a printed notice when frontend/node_modules is absent, except under CI (`CI` set); .github/workflows/ci.yml installs the frontend before `vitest run tests/unit`.
- **Preflight** (`pipeline/release/preflight.mjs --url <page url> [--no-boot]`): for the
  pairing the URL will boot (`?runtime=`, `?snapshots=` exactly as
  qed64-boot.ts reads them; the page has one transport, so `mode` in every
  report is the constant `resident`) it verifies the manifest is JSON with chunks,
  every chunk answers HEAD with its manifest size and a non-HTML type (vite's
  SPA fallback once served index.html as chunk 0), the snapshot index and
  each snapshot file, the `runtime` pairing of every index entry against the
  manifest's `buildId` (absent = "no pairing fact", a warning), the profile
  index, and one headless boot smoke. Any failure: `PREFLIGHT REFUSED: …`,
  exit 3, zero rows. `run.mjs` and `resident-gate.sh` call it first.
- **Outcomes.** Every report row has `outcome ∈ {pass, fail, infra, refused,
  aborted}` (`pass: boolean` is kept for old readers). In e2e a page that
  cannot boot (`freshPage`) is one `infra` row and the rest of the plan is
  `aborted` (exit 3). The battery decides `infra` from ITS OWN inputs and
  lines only — a missing `--snap` file or `<artifact>/bin/lean.wasm`
  before any probe spawns (every row infra), a spawn error, or a probe that
  died before its `compile:` line without a wasm panic — never from the
  compiler's message text: Lean's unresolvable-import wording is literally
  "No directory 'X' or file 'X.olean'", which is the verdict the four
  `mustError` header items depend on (`classify` in compiler-battery.mjs,
  pinned by tests/unit/adversarial-harness.test.ts). Infra-only → exit 3.
  When no pairing resolves at all (no flag, no variable) the battery exits 2,
  but first writes compiler.log in `--run-dir`
  and a fresh all-infra `compiler-report.json` (work/adversarial/ and the run
  dir) whose `refused` field and rows carry the `no-path` line; `run.mjs`
  counts that 2 as a refusal (exit 3) and its report.md shows the lane with a
  `REFUSED` line. `--probe <file>` runs any snapshot-probe with the same CLI
  in place of QED64's (the bake move's acceptance, 2026-10-08, ran the corpus
  through QED64's probe and the lean4-wasm64 package's; the package deletes
  its bake-snapshot, snapshot-probe and their index writer at its next
  runtime release, review D4 a), a missing one being the same exit 2 with a
  fresh all-infra report; `--messages-dir <dir>` writes each item's message
  JSON lines (`<name>.jsonl`, the `{"caption":…}` lines in order), so two
  runs of one transport diff file by file (a fileworker line has only
  caption, severity, pos, endPos and data, its endPos is LSP's `range` end
  and silent messages are kept, so compare the two transports on severity,
  start line and data). With `--transport fileworker` the report records
  `transport`, `--probe` is refused (exit 2, a fresh all-infra report), a
  missing `init.snap` beside `--snap` is the all-infra refusal (exit 3), the
  probe's `resident: reached elaboration` marker counts as reaching the
  compile step, and a `RESIDENT PROBE FAIL` after it (budget, abort, an exit
  before the drain settled) is a `fail`, never `infra`. `--settle-ms <ms>` is
  passed to resident-probe as its stable-drain settle (without it,
  resident-probe's 5000): an item's `compile:` line comes only once progress
  has stayed drained that long, and the probe exits 500 ms later, so the
  default adds about 5.5 s to every item's wall time, which a wall-time
  comparison with the compile lane has to allow for. The settle also runs
  inside the probe's budget (the item's plus 30 s). A shorter settle can end
  an item on a momentary drain, so keep it long enough that verdicts match a
  default run. A value that is
  not a number of milliseconds >= 0, and `--settle-ms` under
  `--transport compile` (which has no settle), are refused (exit 2, a fresh
  all-infra report). Measured 2026-11-02 against the compile lane (review R4,
  QED64 9a9b052, runtime wasm64-36d7f415): 60/61 verdicts equal (the one
  difference was a battery `classify()` defect, fixed in 57f1f96), wall 1.60×
  at `--settle-ms 1000` (about 3.7× at the default 5 s, estimated), peak summed
  RSS 1.03×; the lane stays opt-in (tier 3). A lane that ran and wrote no
  report at all is a `REFUSED` / `NO REPORT` line, never silently left out
  (tests/unit/tool-paths.test.ts,
  tests/unit/adversarial-harness.test.ts).
  In e2e, `infra` means the page never became interactive within
  `--boot-budget-ms`; a page that is interactive but slow to settle under
  machine load is logged and judged by its scenario.
- **Corpus keys.** Editor-action items use `panicFree`, `mustSucceed`,
  `settleMs`, `zeroErrors`, `terminal ∈ {ready, headerUnresolvable, halted}`,
  `actionOffered` (boolean: a `#action` button beside the pill must be present
  or absent; none since D1, which retired "Load exact imports" and the
  `clickAction`/`waitAction` ops), `noteContains` (a substring the InfoView
  shows within 15 s of the settle) and `stats` (max allowed deltas of the relay's counters,
  `globalThis.qed64.relay.stats`: `reboots`, `userRestarts`, `workerDeaths`,
  `breakerTrips`, `stackPauses`, `failedInFlight`, `staleDeaths`, `rangedChanges` — e.g.
  `{"reboots": 0}` pins "no reboot happened"). Battery-only keys
  (`containsMsgs`, `budgetMs`, `mustError`) on an action item are a load error.
- **The oracle.** `terminal` is read from `qed64.status().phase` (the relay's
  status: the front door's phase with `halted` on top) — `ready`,
  `headerRefused → headerUnresolvable`, `halted`; the pill label is only the
  fallback for a page without the tap (`harness.settleClass`, which also
  reads the "halted — <reason>" pill). Three rows used to pass vacuously and
  no longer can: `import-composition` requires the refused-header FACT
  (`status().header.mode === "refused"` while the line is incomplete, a
  non-refused verdict after it is finished) AND the kernel's refusal NOTE
  (`… are not loaded in this session …`, pinned once as `REFUSED_NOTE`) to
  be shown in the InfoView and then withdrawn (the old check matched a
  string only the pump shim ever emitted); `final-memory` reads
  `qed64.relay.session.lean.telemetry()` and FAILS when
  `memory.currentBytes` is not a number (a missing tap or a dead worker is a
  failure, not an empty sample); `worker-kill-recovery` terminates
  `qed64.relay.session.lean.worker` and requires, besides the `ready` pill
  and the replayed diagnostics, that the status phase left `ready` within
  30 s (the heartbeat-loss path: 6 s + a 2 s probe, ×3 for load), that
  `relay.stats` moved by exactly `workerDeaths: 1, reboots: 1, userRestarts: 0`,
  and that `relay.session.id` changed — unreadable counters fail the row.
  `import-lean-sessions` (HARDENING #82) seeds the buffer before each of
  three visits and requires `status()` ready with header mode `covered` for
  the header it set (`header.key` names the import) and
  `relay.session.snapshots` holding `mathlib`: after a light (Init-only)
  session gains `import Lean` (exactly one user restart, no worker death), on
  a fresh page with `import Lean` restored (no user restart, no worker death),
  and after a Mathlib session switched to it is killed (one worker death, no
  user restart, a new session). It puts back the buffer the earlier scenarios
  saved.
- **Run directories.** Each run writes to
  `work/adversarial/runs/<ts>-<buildId>-<mode>/` (preflight.json, e2e.log,
  e2e-report.json, compiler.log, gauntlet-*.log, latency-*.json, report.md);
  the legacy `work/adversarial/{e2e-report,compiler-report}.json` and
  `report.md` are still written for existing scripts. `--only <name>` runs
  exactly one scenario after `boot` (whole-name match; a corpus item or a
  fixed scenario such as `import-composition`, `worker-kill-recovery`).
  `resident-url.sh` prints the dev URL for the staged pairing
  (`?runtime=<buildId>&snapshots=snapshots-0031`); `resident-gate.sh` is the
  post-rebuild gate (typecheck, dev server restart, preflight, e2e, latency,
  battery, with cool-downs).
- **`--fs-reads`** (e2e; R15's measurement, `tests/adversarial/fs-reads.mjs`)
  instruments every lean.worker's Emscripten FS (`open`/`stat`/`readdir`, hit
  or miss, with the session's `LEAN_PATH`; an open with write access, such as
  a memory-mode pack mount, counts as a write, not a read) and adds one last
  `fs-reads` row (the pass line then counts one more row). The row fails when
  a stock session opened, or found through `stat`, a library file (`.olean*`,
  `.ir*`, `.ilean`) under `/lib`, with `.` and `..` resolved first (Lean's
  sysroot is `/bin/..`, so its own library directory is `/bin/../lib/lean`); a
  session whose `LEAN_PATH` includes `/lib/packs/essential` ("Load exact
  imports", retired by D1 in 2026-11) is reported, never failed. Since D1
  every session's `LEAN_PATH` is empty (L1's run before it measured 0
  stock-session library reads). A worker that was never instrumented, a failed
  install or a stock session's overflowing record (more than 2,000 distinct
  op+path keys) makes the row `infra`, never a pass. The row's `fsReads` field
  in `e2e-report.json` carries the hits, misses and the 20 most frequent
  library, other `/lib` and outside paths per session.
- **Cool-down.** Between browser lanes `harness.mjs cooldown` REFUSES while
  any `chrome-headless-shell` or Playwright Firefox is alive (matched on the
  executable, on macOS the path it was started as, never the command text, so
  a shell that only mentions the name does not count; listing pid +
  executable: on this machine it may be a sibling worktree's or an interactive
  session's live e2e, not a leak) and waits until free+inactive memory is above
  `--cooldown-gb` (6 GB). Playwright's linux-arm64 headless shell
  (`chrome-linux/headless_shell`) is not matched, here or by the host lock. A
  process list it cannot read refuses too (`cool-down: REFUSED — cannot read
  the process list (…)`). `--kill-strays` opts into SIGKILL of the listed PIDs
  for unattended re-runs: a shell that mentions the name is safe, but a real
  browser of another session still dies under this flag. Every probe closes
  its browser in `finally`. The memory reading is macOS `vm_stat` (free +
  inactive + speculative pages), else Linux
  `/proc/meminfo` (`MemAvailable`; `MemFree + Buffers + Cached` on kernels
  without it), else `os.freemem()` (free pages only, so it waits longer, never
  shorter); the first line after the stray check names the source
  (`cool-down: memory from …`). With no reading at all it prints
  `cool-down: REFUSED — no memory reading (<what each probe said>)`. Exit
  codes of `harness.mjs cooldown`: 0 fit to start a browser, 3 refused (a
  stray browser, a process list it cannot read, memory not back within
  `--cooldown-max-s`, or no reading), 2 usage. The parsers are unit-tested on
  a captured `vm_stat` and on `/proc/meminfo` samples
  (`tests/unit/adversarial-harness.test.ts`).
- **Latency.** `editing-latency.mjs` measures header gestures from
  `qed64.status()` facts only: `switchAdmitMs` = header edit → the first
  status change after it (the front door admits the didChange: the document
  version moves and the phase leaves `ready`) — the transport's admit
  latency, about one 50 ms poll, not the worker's first
  `$/lean/fileProgress`; the design's ≤ 300 ms covered-switch metric (ux
  item 4) is not measured by this lane — and
  `headerSwitchMs` = edit → the version has advanced past the edit AND the
  phase is `ready` again; each round also records `headerMode`
  (exact / covered / refused). A page whose status carries no header fact
  after boot (`status().header === null`, i.e. no `$/qed64/headerStatus`
  reached the page) is an infrastructure refusal — `latency: REFUSED — …`,
  exit 3, `outcome: "infra"` in the JSON — never a number. There is no pill
  fallback and no progress clock any more; `resident-gate.sh` runs one lane.
- **Boot card** (`boot-card.mjs --url <prod preview> [--scenario
  slow-link|check-fallback|all] [--mbps 16] [--rtt 40]`, HARDENING #54): a
  cold first visit through its own link-shaping TCP proxy (one shared
  downlink bucket; CDP network emulation does not reach the Lean worker's
  downloads), sampled every second. `slow-link` fails when the card is hidden
  or the pill reads idle before `status().phase` is `ready`, and reports
  each stage's start, the longest stretches without numbers and without
  any change on the card, the bytes carried, and RSS per process type at
  ready. `check-fallback` restores an Init-only buffer that elaborates for
  60 s and requires the card to go ~30 s after the relay serves, while the
  phase is still `elaborating`. Each scenario's `<name>-console.log` keeps
  the page's `[qed64]` and raw-prefetch lines. Serve
  `dist/` (`npm run build:site`, then `PORT=… node scripts/serve-dist.mjs`),
  not the dev server: unbundled modules over a shaped link measure Vite,
  not the product.
- **Reload storm** (`reload-storm.mjs --url <dev url> [--runs 5] [--headed]
  [--embed] [--sample-ms 100] [--ready-each] [--console-log]
  [--boot-budget-ms 600000] [--hold-ms 0]`, HARDENING #53,
  #55; a release gate, the first lane of the pyramid): a fresh browser per
  run, boot to `ready`, five reloads 3 s apart (`waitUntil: "commit"`), then
  `ready` again. A crash is the page `crash` event, classified by the V8 OOM
  line in the browser's stderr (V1 semi-space copy, V2 young object promotion
  failed; kept in `reload-storm-<tag>-<n>.browser.log`). `--headed` is
  Chrome for Testing in a window — V2 is a headed-Chrome crash and
  chrome-headless-shell almost never shows it. `--embed` loads the page as
  the only iframe of `public/embed-host.html` (served by the dev server and,
  locally only, by `scripts/serve-dist.mjs`; same origin, same COOP/COEP) and reloads the host, as an embedding site does.
  `--sample-ms` runs `renderer-sampler.py` (per child process: RSS,
  footprint, threads — a Worker's thread exits only when its isolate is
  disposed — and the macOS pressure level). For an A/B, interleave arms with
  one `--runs 1 --tag <arm>-r<n>` invocation per run into one `--run-dir`,
  then `reload-storm-summary.py <run dir>` (crash counts, Fisher tests,
  per-reload process facts); `reload-storm-timeline.py <report>` lines one
  run up against its samples. V2 is rare on the stock page: gate embedded
  AND stock, headed AND headless, with a release control arm in the same
  window. On wasm64-36d7f415 a 3 s reload already finds a ready predecessor;
  a sub-boot `--interval-ms` (R16: 664 ms embedded, the warm boot's snapshot
  step) is what catches a runtime mid-boot. An unknown flag exits 2, before
  any browser. R16's `--wait-ms` arm and its arm check left with the wait
  (HARDENING #55's R16 note; restore from git `b9a222c`).
  `--boot-budget-ms` bounds the first boot (default 600000).
  `--hold-ms N` idles N ms after the first ready; with `--reloads 0
  --sample-ms 500` it measures the renderer at ready and at steady state
  (`readyEpoch`, `steadyEpoch`, `atReady`/`atSteady` with `status().pool`
  and `api.status().memory`). Every run also records its `.snapz` requests
  (the context's request events, never a route, which would turn the HTTP
  cache off) and its `[boot] raw cache busy` lines; the per-run line prints
  `.snapz after first ready N` (a warm reload refetching a snapshot) and
  `(COUNTER BLIND)` when the counter saw no `.snapz` before the first ready,
  which a fresh profile's cold boot always fetches. The summary's second
  table gives these per arm, with the main renderer's peak footprint and
  footprint at ready and steady state.
- **InfoView actions** (`infoview-actions.mjs --url <url> [--only <scenario>]
  [--browser chromium|firefox]`, HARDENING #56): the InfoView's editor RPC on
  the real page, each scenario on
  its own page (an `--only` that selects no scenario exits 3). `capability-flag`
  (`qed64.api` = `{version: 1, capabilities.editorRpc}` as an init script's
  DOMContentLoaded listener sees it, and again, frozen, at load),
  `try-this-apply` (init only: click the core "Try this" `[apply]` link of
  `simp?`, the line must read `by simp only [Nat.add_zero]` and elaborate
  without errors), `conv-generate` (Mathlib: the `conv?` ProofWidgets panel
  renders — an `mk_rpc_widget%` panel, sendClientRequest with an abortSignal —
  then shift-click `c + b` and "Generate conv" must write a `conv => … enter …`
  block), `foreign-show` (init only: showDocument sent from inside the
  InfoView iframe, as the InfoView's own RPC puts it on the wire, for a
  Mathlib file must leave the text, the selection and the focus alone; the
  same call for the editor's document must select and focus it — the
  control), `focus-return` (init only, HARDENING #85: four rounds with real
  clicks, each starting from a click on the page's bar and then on the
  editor; after a click on `[apply]`, Ctrl/Cmd+Z with no other click must undo
  it; after a click in blank InfoView space, a click on the editor must take
  the focus and typed text must land; a round fails unless the editor held the
  focus before the InfoView click and, in a click round, that click took it
  into the iframe; it proves the fix only under `--browser firefox`, as in the
  suite (HARDENING #75), and in Chromium it is the control), `restart-file`
  (init only, HARDENING #56's F1.13 note: `#eval IO.monoNanosNow` and an
  `omega` example; a click on the InfoView's own Restart File button must
  reboot the session with reason `user`, settle `ready` on a new session,
  print a new `#eval` value and show the goal again, the detail saying whether
  that took a cursor move; before the fix it re-checked nothing),
  `copy-to-comment` (init only, UX I3.4, HARDENING #56's I3.4 note: the
  page's editor action "Lean 4: Copy Goal to Comment" is registered and among
  the editor's supported actions, which the F1 palette lists; run through
  `getAction().run()` with the cursor on `omega`, the InfoView's
  `insertText("above")` lands the goal as a `/- … -/` block above it,
  indented like it, which checks to ready with no error, and one Ctrl/Cmd+Z
  restores the text). The scenario
  selection, the in-browser probes and the verdicts are pinned by
  tests/unit/infoview-actions.test.ts.
- **Page UX** (`page-ux.mjs --url <url> [--only <scenario>] [--browser
  chromium|firefox] [--run-dir <dir>]`): the plain page's own controls and
  look from the UX parity batch of 2026-11-06, each scenario on its own page
  and every one Init-only (no Mathlib download; the boot budget is 300 s, 600 s
  under `--browser firefox`). The opener seeds the stored buffer once per tab
  (a `sessionStorage` guard, so a reload keeps what the page itself saved),
  and Playwright's temporary profiles go under the run directory. Embed-mode
  checks live in page-api's `embed-code`, which already frames the page.
  `a11y-status` (UX A1.3: `#pstatus` is `role="status"`, clipped and not
  hidden, and `#pill`, `#ptext` and `#ptime` are not live; the boot's
  announcements include the restored-buffer note and end on "ready", never
  the worker's streamed progress or `elaborating`; three edits after ready
  announce nothing while the pill visibly flips to `elaborating`).
  `share-link` (UX F1.8, Chromium; HARDENING #77's third follow-up): the bar's
  Copy link shows on the plain page without raising the bar, and a click puts
  `<page>#codez=<raw base64>` on a clipboard stubbed by an init script (no run
  writes the OS clipboard) and says "Copied", then goes back; with the stub
  refusing, the link comes up in `window.prompt`; typing never changes the
  page's URL; in a fresh visit with a buffer of its own the link opens behind
  the gate and that stored buffer stays.
  `example-undo` (UX F1.2, Chromium and Firefox; HARDENING #86): picking the
  Init example is one undoable edit with the cursor at 1:1, and the autosave
  stores it; Ctrl/Cmd+Z in the editor brings the visitor's text back and the
  autosave stores that again; a re-pick of the loaded example edits nothing
  and leaves no busy pill. `buffer-flush` (UX FILL-A13, Chromium and Firefox;
  HARDENING #86): an edit still inside the 400 ms save debounce is stored the
  moment the tab goes hidden (a synthetic `visibilitychange`), and across a
  reload scheduled right after an edit; the opener's once-per-tab seed keeps
  what the page saved. `look` (UX S1.2, I3.6, E8.3, HARDENING #87; Chromium,
  Firefox once per change): in a dark context the goal is in the editor's
  JuliaMono, not Menlo (read before any theme change, which re-copies the
  font); the editor is dark (in Chromium from the start; Playwright's Firefox
  does not show a context's `colorScheme` to this cross-origin-isolated page,
  so there `emulateMedia` after load gives the page a change); the InfoView
  pane and its frame paint the editor's background and the InfoView's text
  reads at 4.5:1 on it; the page declares no `color-scheme`; `emulateMedia`
  to light follows in the same session; after an edit, Fold All hides lines
  and no `textDocument/foldingRange` reaches the relay (counted with
  `qed64.test.lsp.on("in")`, which must see the edit's `didChange`); the
  InfoView's iframe has `aria-label` "Lean InfoView" (UX A1.4).
  `layout` (UX L1.4, L1.6, L1.7; Chromium, Firefox once per change): one boot
  resized to 1400, 768, 721 and 375 px wide, the bar with its buttons shown
  (Open…, Download, Copy link; the title gives way first): no
  scroll either way, the bar fits, `#split` runs from the bar to the window's
  bottom, Monaco fills its pane; side by side down to 721 px, at 375 the
  InfoView below the editor with the goal shown; the pill given the longest
  label (the refused-import one, through `qed64.ui.idle`) never widens the
  bar and its tooltip holds the whole label; the splitter sits between the
  panes side by side and is not displayed when stacked.
  `show-editor` (UX P1.1, P1.15, HARDENING #88; Chromium and Firefox): a
  restored `#eval IO.sleep 60000` keeps Lean busy behind the card; once the
  editor exists the card offers "Show the editor while Lean loads" with the
  boot still running and says later visits start in "a few seconds"; a click
  hides the card and gives the editor the keyboard; Ctrl/Cmd+A and typing
  replace the document, which checks to ready, and the card is gone. Its
  embed half (no button under `?embed=1`) is page-api's `embed-code`.
  `content-halt` (UX FILL-A6, HARDENING #88; Chromium): a restored
  `#eval (IO.Process.exit 3 : IO Unit)` ends the worker after every serve, so
  the breaker halts; the boot finishes (`status().boot` done, not failed; no
  failure card), the pill reads the halted phase's words with the death in its
  tooltip, the relay's one `diagnostics` note (origin `qed64`) says the checker
  crashed repeatedly on this file and blames no import, and an edit re-arms it
  to ready. The relay's "the Lean checker died (exit)" and "checker halted"
  errors are expected there.
  `file-actions` (UX F1.5, F1.3, HARDENING #89; Chromium and Firefox): Open…
  and Download show in the bar; Ctrl/Cmd+S downloads the editor's text as
  `QED64.lean` and Ctrl/Cmd+O opens a file chooser (Playwright's `download`
  and `filechooser` events; both keys `defaultPrevented` at `window`, seen
  by a capture listener added after the page's); the chosen file replaces
  the text as one undoable edit (Ctrl/Cmd+Z brings the text back), the
  Open… button opens the chooser too, the next download keeps the file's
  name, the autosave keeps the file, and a binary file reads "not a text
  file" on the Open… button for 2 s with the text left alone. Its embed
  half (no `#fileinput`, Ctrl/Cmd+S left alone) is page-api's `embed-code`. The
  curated-Mathlib note (`#mathlibnote`) and the version tooltip have no
  scenario (a Mathlib boot for one line of wiring); `coverageHint` is
  unit-tested.
  `splitter-drag` (UX L1.2, HARDENING #87's splitter paragraph; Chromium and
  Firefox): the editor starts at 55 % of the row; a drag with the real mouse
  goes to 30 % (the InfoView iframe then has `pointer-events: none`) and, in
  one jump over the iframe, to 80 %; Monaco and the iframe follow their
  panes, the goal still shows, and after the release the iframe takes the
  pointer again; a drag past the left edge stops at 15 %; the share is
  `--split` on `#split`, never an inline `flex`; the drags leave the editor's
  selection alone. Its embed half (no splitter under `?embed=1`) is
  page-api's `embed-code`. lean4web's InfoView defaults (UX S1.7: the
  expected type collapsed, later goals smaller, tooltips on click) have no
  scenario (InfoView DOM internals); they were checked once by a probe.
  `references-rename` (UX E5.3, E5.4, HARDENING #90; Chromium, Firefox once
  per change): in the study's namespace example (`Nat` for `ℕ`), Shift+F12 on
  `def bar` lists 5 rows in the peek view; F2 offers `bar` (the keys wait
  until the rename box has the keyboard, 100 ms after it shows), and `baz`
  gives native Lean's text, `Foo.bar` outside the namespace included; one
  Ctrl/Cmd+Z restores it; on `return`, whose documentHighlight answers its
  `do`, Shift+F12 says "No references found" and the cursor stays. The
  rename's ready gate has no scenario (timing; unit-tested).
  `signature-help` (UX E3.6, HARDENING #91; Chromium): a space typed after
  `Nat.add_comm 2` sends `textDocument/signatureHelp` (counted with
  `qed64.test.lsp.on("in")`) and shows Lean's parameter popup
  (`∀ (m : Nat), 2 + m = m + 2`); Escape closes it and Ctrl/Cmd+Shift+Space
  shows it again; the space is in the text. The console's error lines are
  recorded, not judged. The InfoView's trace search (UX I4.13, the other
  capability) has no scenario: an InfoView DOM internal, pinned by
  tests/unit/server-capabilities.test.ts.
  `stack-limit` (HARDENING #92): an Init-only file with a native
  maxRecDepth error (`set_option maxRecDepth 64 in` a `decide` over
  `List.range 100`), then a valid `decide` over `Fin K × Fin K` deeper than a
  browser Worker's stack allows (K 28 in Chromium, the calibrated over-deep
  case; K 44 under `--browser firefox`, whose Worker has about twice the
  stack: K 40 checks there and K 48 can get past the guard and pause), then
  a plain theorem. Exactly one guard error, on `deepLegal`, stays severity 1
  with Lean's words first, and the native error is exactly Lean's; QED64's
  note follows Lean's words once in the page API's `diagnostics` event (and
  equals the pill tooltip's), the editor's hover, the InfoView's messages at
  the cursor and the InfoView's `getInteractiveDiagnostics` reply (asked
  through the test hatch); the pill reads "ready — 1 place not checked
  (browser stack limit)" with the note in its tooltip, and `#pstatus`
  announces that once, last, with no plain "ready" before it (first check
  only: after an edit the pill can show the previous publish's count for a
  moment, HARDENING #92); 0 deaths. An edit to Fin 4 brings plain "ready"
  back with only the native error left. Then the same document in a fresh
  `?embed=1` page (top level, through `setDocument`): its `diagnostics`
  event carries the note, its pill reads the same label with the note in its
  tooltip, and `#pstatus` stays silent; it is the only check that the page's
  note and count are not gated to the plain page. Each check named "(a)" passes on a build without the note too,
  so the failing "(b)" checks of a negative control fail for the right
  reason. The label and the note's first words the lane matches are pinned
  to the page's constants by tests/unit/page-ux.test.ts.
  Verdicts are inline check maps; the selection (an `--only` that selects
  nothing exits 3) is pinned by tests/unit/page-ux.test.ts, and each change
  runs its new scenarios once against the build before it, which must fail
  them. The page's colours (UX A1.5) and its icon and link-preview meta
  (B1.4) have no scenario: `grep 4f6df5` over `frontend/` finds nothing, and
  `dist/index.html` has one `rel="icon"` data-URI line.
- **Page API** (`page-api.mjs --url <dev url> [--only <scenario>]`,
  docs/EMBEDDING.md §2–§4): `qed64.api` used the way an embedder uses it,
  never the internal taps. `embed-code` (`?embed=1#code=`: that document,
  booted light, `qed64:api` before boot, the plain page's own controls
  (`PAGE_ONLY_IDS`: the examples menu, `#pageactions`, the curated-Mathlib
  note `#mathlibnote`, the splitter `#splitter`, the library chip, note and
  dialog (`#librarybtn`, `#librarynote`, `#librarydialog`; HARDENING #100))
  present but not rendered, the library's ids read while an opt-in library
  is offered (the served index's, or, where it offers none, a copy of
  curated Mathlib's entry marked `optIn` that the lane adds: on an index
  that offers none they would prove only their default hidden state; a
  stored choice under `?embed=1` is library-settings' `embed` scenario), the file actions not
  installed (no `#fileinput`, and a synthetic Ctrl+Cmd+S keydown is not
  `defaultPrevented`: UX F1.5, F1.3), the boot card's `#bootshow` in the markup and never unhidden
  during the boot (watched from the end of parsing: the card is removed at
  the end of the boot), the stored buffer
  neither read nor written, the plain page's screen-reader echo
  `#pstatus` empty: the embedder announces, UX A1.3, and, in a dark context,
  the frame's editor light, also after a scheme change: HARDENING #87's
  2026-11-07 note), `embed-setdoc` (setDocument from the
  `qed64:api` listener becomes the boot document), `memory`
  (`status().memory.currentBytes`/`maximumBytes` are positive numbers once
  settled, read on a later turn: the page requests the worker's telemetry
  when the relay enters ready, not only on its 12 s meter tick, HARDENING
  #76), `events` (boot stages
  ending in done; setDocument → settled at its version with a `document`, an
  error `diagnostics` and a `ready` event; identical text resolves
  unchanged), `restart` (a `reboot` event to a new session, settled again),
  `bad-param` (`?snapshots=/attacker.example/x` fails the boot naming the
  parameter, with no off-origin request).
- **Edit storm** (`edit-storm.mjs --url <prod preview> [--reps 2]
  [--scenarios sleep,sleepreq,pagesleep,pagecadence,fast,pageslow]
  [--grow-tolerance 4] [--run-dir <dir>] [--tag <label>]`, HARDENING #59;
  docs/EMBEDDING.md §7.8): an edit per keystroke over work that ignores
  cancellation, measured by the worker's pool sample every 100 ms. Hatch
  scenarios send one full-text didChange per typed character through
  `qed64.test.lsp.notify`, the library path past the page's own client
  (`fast`, `slow`, `heavy`; `sleep` above `#eval IO.sleep 3000`; `sleepreq`
  with a goal request after every change); page scenarios type into the
  page's Monaco with the InfoView open on the line above the sleep
  (`pagesleep` at 10 ms/char, `pageslow` at 150 ms/char) or above a cheap
  `#eval` (`pagecadence`, which reports the changes and requests that pace
  sends). `pagelong`, opt-in and not in the default list, is `pageslow`
  with a 133-character example, about 20 s of typing: growth must not
  trend with typing length (R16 #59). A run passes when the typing
  happened, the renderer did not crash, no death or reboot, the checker is
  ready at the last typed version, and the pool total grew by at most the
  tolerance; it also counts the didChanges and requests that reached the
  relay and the session's back-pressure holds, releases, caps and longest
  hold. `--url …/?edithold=0` runs the same build with the hold off (the
  control arm for `pageslow`, which crashed on every build without it).
  `--tag <label>` (`[A-Za-z0-9._-]`, at most 80, not starting with `-`;
  exit 2 otherwise) names the report `edit-storm-<label>.json`, its
  `-<scenario>-<rep>-samples.json` files and its log, so interleaved arms
  (one invocation each, as in `--url …/?edithold=0 --tag holdoff-r1` then
  `--url … --tag default-r1`) can share one `--run-dir`; without it the
  names stay `edit-storm.json` and `edit-storm.log`. A change that makes the
  client ask while typing (a capability, HARDENING #91) runs
  `pagecadence,pageslow,pagesleep --reps 2` in two arms, the build just
  before it (`--tag base`) and the build with it, sharing one `--run-dir`:
  it passes with 6/6 in both arms, the pool within `--grow-tolerance 4`,
  and `pageslow`'s `readyAfterTypingMs` within 20 % of the base arm's.
  Serve a build (`scripts/serve-dist.mjs`), not the dev server, and run it
  through the host browser lock.
- **Unpaired snapshot** (`unpaired-snapshot.mjs --url <served build>
  [--scenario unpaired|rescued] [--runtime wasm64-0000000000000000]
  [--buffer <text>] [--wait-ms 90000 (rescued: 180000)] [--headed]`,
  HARDENING #62 and #64; docs/EMBEDDING.md §7.2): the page refuses a
  snapshot of another runtime before the runtime starts and before a byte of
  the snapshot downloads. It serves nothing and writes nothing under
  `public/`: Playwright's route answers the snapshot index request (served
  or `?snapshots=` overlay) with a copy whose every entry's `runtime` is
  `--runtime`, and, since HARDENING #64, does the same to the served
  index's per-build copy `/snapshots/index.<buildId>.json` that a shell reads
  when `index.json` names another runtime (a server without the copy gets
  the rewritten `index.json`'s bytes for it, so no 404 line). PASS: the copy
  was read and named the other runtime too, no `.snapz` request, no
  `lean.wasm` chunk request and
  no `runtime-initialized` log, the relay halted (three `bootFailed`
  deaths), `api.status().boot` `{failed: true}` with a message,
  `lastDeath.reason` `bootFailed` and `cause.kind` `unpaired`, the boot
  card failed, no renderer crash, and no console error or warning outside
  the three shapes the showcase's C9 allowlists ("QED64: the Lean checker
  died (bootFailed)", "QED64: checker halted after repeated crashes",
  "Error: ?snapshots=<dir>: …"). The halt comes about 3 s after the relay
  is constructed, often before the client's `initialize`, which is then
  answered with the halted line, so the died line may appear fewer than
  three times or not at all. Every console line is printed, with the time
  to halt, the relay's states, when `initialize` reached the relay and each
  shape's count. `--scenario rescued` replays the #64 incident (an old shell
  meeting a new mutable index): only `index.json` is rewritten, the copy is
  served as the server has it, and the page boots from the copy. A server
  without the copy (QED64 publishes none since its indexes ship in each
  deploy, architecture review D2, and `fetch-artifacts` writes none) gets
  the served `index.json`'s own bytes for it, unrewritten: the pairing the
  shell pins, which a site's copy would hold (`synthesized` in the
  intercepted list). PASS: the copy was read (200), ready, 0 deaths and no
  `lastDeath`, a `.snapz` request, exactly 1 runtime start, no renderer
  crash and the same console rule, plus the empty `console.error` of a boot
  that reaches elaborating, known only when paired one-to-one with its own
  -32800 reply
  (`tests/adversarial/empty-console.mjs`, shared with the network-cut lane).
  Exit 0 PASS, 1 FAIL. Run it through the host browser lock.
- **Snapshot network cut** (`snapshot-network-cut.mjs --url <served build>
  [--scenarios once,lasting,manifest] [--cut-bytes 1000000] [--cut-mode
  truncate|abort] [--buffer <text>] [--wait-ms 300000] [--headed]`,
  HARDENING #63; docs/EMBEDDING.md §7.2): a lasting network failure in a
  `.snapz` response costs the relay's retries no runtime. It serves nothing
  and writes nothing under `public/`: Playwright's context route answers a
  cut `.snapz` request with the first `--cut-bytes` of the real response
  under its full content-length (the body ends mid-stream: in Chromium a
  clean short end, which both snapshot streams name "the transfer of …
  ended early", a `network` cause), or aborts it with `connectionreset`
  (`--cut-mode abort`); the requests it does not cut continue. Run both
  modes: they expect the same verdicts. `once` cuts the first response: PASS is ready, 0 deaths,
  exactly one cut, the "raw prefetch error" warning (the checker streamed
  the snapshot itself) and one runtime start. `lasting` cuts every
  response until the relay halts: PASS is halted, `lastDeath` `bootFailed`
  with cause kind `network`, more than one cut, exactly one runtime start
  (the `[mem] runtime-initialized` lines; three before the fix) and the boot
  card failed, its label "the download was interrupted …" (HARDENING #88);
  then it stops cutting and reloads the page: ready, 0 deaths.
  `manifest` (HARDENING #65; not in the default list) refuses the pinned
  `/runtime/runtime-manifest.<buildId>.json` with `connectionreset` and cuts
  no `.snapz`: PASS is the pinned request refused, the mutable
  `runtime-manifest.json` read, ready, 0 deaths and one runtime start (before
  #65 the refused fetch failed the boot). All: no renderer crash, and no console error or warning outside the
  shapes the showcase's C11 allowlists (the relay's died and halted lines,
  `Failed to load resource: net::ERR_…`, the prefetch warning; the reload
  lines "Session disposed." and "Outdated RPC session" are known, and so
  is the EMPTY `console.error` of a boot that reaches elaborating, which
  is monaco-vscode-api's NotificationService printing Lean's own
  empty-message -32800 reply, but only when it comes from the page's main
  bundle and takes its own unused -32800 reply, seen by the lane's LSP tap
  in the 3 s before it or the 0.5 s after: one reply per line, in time
  order, as the showcase pairs). Every console line (with
  its arguments and source location when its text is empty), the LSP error
  replies, the `.snapz` requests, the runtime starts and the relay's
  states are printed. Exit 0 when every scenario passes, 1 FAIL. Run it
  through the host browser lock.

## Pipeline CLI contract (docs/CLI-CONTRACT.md, tests/unit/cli-contract.test.ts)

- Every Tier 1/2 tool runs as a child process with a SIGKILL timeout, with
  `QED64_LEAN_ARTIFACT` and `--artifact` naming a missing path (no runtime
  can boot) and every path flag inside a temp tree. `--help`/`-h` must exit
  0 and print the help generated from SPECS, with its synopsis first, and
  leave the tree byte-for-byte unchanged. That tree includes the raw `.snap`
  a bake would unlink first.
- A missing required flag must exit 2 with `usage: <synopsis>` after the
  unknown-flag WARNINGs, again without touching the tree.
- Every stable marker's template is grepped verbatim from the script source,
  and its regex must match a line that template prints. The doc must name
  every flag, exit code and marker regex.
- Every tool imports `parseCli` from `pipeline/snapshot/cli.mjs` and carries
  no inline prelude; its `--help` prints `formatHelp(<tool>)` byte for byte
  (tests/unit/cli-contract.test.ts).
- The path rule (tests/unit/tool-paths.test.ts): each tool, run from a scratch
  copy of the checkout with the rule's variables cleared, exits 2 with the
  `no-path` line and its usage line when nothing resolves, with no WARNING
  and the old repo-relative defaults planted in the scratch checkout ignored
  (bake-snapshot's `--out` and `--work` and node-runner's `--work` included),
  and honours its variable. Most cases that run a tool stop at a cheap check
  (a missing lib tree, a foreign index, a missing `--snap`, a `bin/lean.js`
  that is a directory, a bad flag); the bakes that complete run a fake
  node-runner. The `--stack-size` re-exec keeps the PID, the stdio and the
  exit code, a SIGKILL of that PID leaves nothing behind, and supervised-run's
  runner is not re-exec'd. No tracked file but the two provenance notes names
  the sibling codex checkout.

## Artifact discipline (pipeline/, tests/unit/artifact-discipline.test.ts)

- `bake-snapshot.mjs` takes `--out` or `QED64_STAGING`
  (`<QED64_STAGING>/<buildId>/snapshots`; neither is exit 2 since contract 5),
  `stage-profiles.mjs` keeps its own default `work/staging/<buildId>/profiles`,
  and both hard-error (exit 2) on any `--out` inside `public/`; bake-snapshot
  never deletes anything it produced before.
- Every snapshot index entry carries `runtime: <buildId>` (the sha256 of the
  baking artifact's lean.wasm, the identity the release's runtime manifest
  names); `lib/snapshots.ts` accepts it, preflight checks it, and
  `promote-staging.mjs --staging work/staging/<buildId> [--dry-run]` refuses
  a mismatch, re-derives every staged chunk's and snapshot's sha256 against
  the manifest/index (a truncated staging file is refused at plan time, not
  in the browser), copies chunks and snapshots additively, and switches the
  default manifest and index by atomic rename. Nothing referenced by a
  manifest under `public/runtime` is ever deleted by a promote.
- `bake-snapshot.mjs` checks the target index BEFORE launching the runner:
  siblings paired with another runtime, or with none (pre-field bakes), are
  refused with the `--name`s to rebake. It always passes its resolved
  `--artifact` to the runner so the stamped `runtime` is the binary that baked;
  an unreadable or corrupt `index.json` is refused, never replaced (it would
  drop every sibling), and the pairing is re-checked under the index lock
  (`tests/unit/bake-snapshot.test.ts`, which also pins the runner's stripped
  environment, its unbuffered output, a runner killed by a signal or exiting
  non-zero, and the bake's signals, HARDENING #83; and the `--work` lock, the
  stale-temp removal, the `--name`, `--lib` and `--entry-fields` refusals and
  the `build environment` line, D4 a; and R5a's completion rule: a runner that
  never exits is stopped once its `.snap` is unchanged across two polls, a
  growing `.snap` is not complete, a failure line with no save in progress and
  `--quiet-ms` of quiet is exit 1, a save in progress is exempt, the
  `--give-up-ms` deadline, and the refusals of the three timing flags,
  HARDENING #84; and D6's notice: a failure line in a run whose `.snap` is
  complete prints the `notice` WARNING and one `verdict` JSON line on stderr
  and still exits 0, while another file's error or a probe.lean warning prints
  nothing; and HARDENING #96's region check: a `.snap` that is not one whole
  v3 region exits 1 with `not-a-region` before D6's notice, and nothing is
  compressed or indexed; and HARDENING #99's `--maximum-bytes`: written right
  after `initialBytes`, anything but whole 64 KiB pages up to 16 GiB refused
  with exit 2 before any side effect, and the key refused in
  `--entry-fields`; and HARDENING #100's `--opt-in`: written right after
  `maximumBytes`, refused without `--roots` or for `--name init` (exit 2
  before any side effect), and the key refused in `--entry-fields`).
  `tests/unit/region-file.test.ts` checks the layout to the file's end,
  including a sparse 2.15 GB region, and
  `tests/unit/nodefs-hardening.test.ts` pins the runner's 1 GiB NODEFS slices
  and its EIO fallback (HARDENING #96).
  `tests/unit/cli-contract.test.ts` pins the bake's failure classifier against
  supervised-run's. `tests/unit/runner-parent.test.ts` pins node-runner's
  `--exit-with-parent` and `--parent-pid` (the kernel runner's cases: a parent
  SIGKILLed while the fake runtime runs, one SIGKILLed before the runner's
  Node has started, and the exit-2 refusals, which create nothing), a
  SIGKILLed bake whose runner (QED64's real one, over a fake `lean.js` that
  never exits) is gone within 1.5 s, the three `LEAN_WASM_*` knobs the
  runner copies into the runtime's environment at preRun, and the host
  `LEAN_PATH` it pins to `/lib/lean` (a fake `lean.js` that runs lean_main's
  prologue copy after preRun reads `/lib/lean` with and without a host value;
  the previous runner gave the host's) (HARDENING #83).
- `infra/worker.js` serves `runtime-manifest*.json` and every `index.json`
  with `must-revalidate`; only digest-named chunks/`.snapz`/`.part-*` files
  are `immutable` (the per-build manifest's NAME is sha256(lean.wasm) but
  its chunk digests change on a lean.js-only relink).
- `public/snapshots/index.json` is tracked (`.gitignore`: `public/snapshots/*`
  + `!public/snapshots/index.json`); the snapshot files beside it are not.

## Edge worker (infra/, tests/unit/edge-worker.test.ts)

- Equivalence: a request matrix (GET/HEAD/POST/…, shell, assets, every
  artifact prefix, missing keys, odd paths, Range headers) runs through the
  ORIGINAL worker (`tests/fixtures/edge-worker/worker-47f50e8.js`,
  sha256-pinned) and `createWorker(QED64_LEGACY)` against fake ASSETS/R2
  bindings; status, statusText, headers, body and every binding call must be
  identical. Flipping any legacy switch fails it.
- The shipped `infra/worker.js` is pinned over the same matrix as
  `createWorker({ release })` (the hardened defaults and the pinned record)
  plus its index route: GET and HEAD of `/snapshots/index.json` and
  `/profiles/index.json` are answered from ASSETS with no R2 call, every
  other request exactly as the reference answers it (a POST on an index is a
  405, an overlay's index and a `.snapz` stay in R2, every error is
  no-store).
- The hardened defaults (ranges/If-Range/416, metadata HEAD, 405 + Allow,
  unsafe keys, r2Prefix validation, rootRedirect, extraRoutes + kit,
  decorate, isolation overrides, no-store errors) are pinned against the
  same fakes, whose ranged `get()` throws where R2 would be leaned on.
- The local preview (`tests/unit/serve-dist.test.ts`): `scripts/serve-dist.mjs`
  answers through the worker itself, in-process on port 0 over a scratch
  `dist/` and `public/` in the OS temp dir. Pinned per `QED64_EDGE` mode
  (`hardened`, `infra/worker.js`; `legacy`, the Worker deployed before
  2026-11): the isolation headers and the cache rule on the shell, an asset
  and artifacts (through a symlinked `chunks/`), the two indexes (from
  `dist/` when hardened, from `public/` when legacy), 404s, HEAD lengths as
  on the live site,
  doubled slashes and `/index` answering one 307 as live (no `Location`
  starting with `//`), a mode-000 file answering 500 with the isolation
  headers,
  traversal refusal (encoded `..`, symlinks out of `dist/`), the local-only
  `/embed-host.html`, Range (hardened 206/416, legacy a full 200), and
  `QED64_EDGE=bogus` exiting 2 before listening. A parity matrix answered by
  serve-dist and by the worker's own `fetch` with in-memory bindings over the
  same bytes must agree on status, headers (apart from content-length, etag,
  date and Node's connection headers) and body.

## All of Mathlib (`full`): the adopt step's gates (HARDENING #100)

`full` reaches a served index only through `pipeline/release/adopt-full.sh`
(docs/REBUILD.md §3c). In order, each under the host lock, one heavy process at
a time:

| Gate | Command | What it proves | Pass |
|---|---|---|---|
| Stage | `MIN_FREE_GB=16 <lock> qed64-adopt-full-stage pipeline/release/adopt-full.sh --stage --id … --digest … (--from … \| --from-dir …) --public <tree> --tools <the release's tools>` | the receipt, the `import all` coverage of `tests/fixtures/full-edges.lean`, the bake and its read-back, D1 (the region against a fresh import of the fat tree, with the region's module count), a resident cell on `init,full`, and a candidate served tree | `STAGED full: …` (exit 0) |
| First landing (PLAN §8), on the candidate | the orchestrator's lane harness (gitignored copies of Phase 0's and #99's), serving `ROOT=<candidate>` read-only through a copy of #99's `serve.mjs`, over a shell built with `vite build --configLoader native` from a worktree of the landing (docs/REBUILD.md §3c, "The lanes' shell": the hardened edge answers both indexes from the shell build); and `QED64_FIREFOX_CHANNEL=moz-firefox node tests/adversarial/library-settings.mjs --url <candidate origin> --out <dir> --server-log <serve log>` | at 8 GiB in Chromium (a persistent profile) and release Firefox (`moz-firefox`): 20 cold boots (`?snapshots=snapshots/full-alone`) and 10 switches (`full-plain`) per browser, heavy b3, the footprint at ready; one heavy switch-back per browser (after b3's peak, a reload into curated, which the tab booted first: a visitor has it stored, and only then do the two heaps meet); the page's library settings on the main index; the 16 GB memory-constrained run (the user's method); and the three runs HARDENING #99 names for the entry (#100 Part 3): a death near 8 GiB on `full-alone`, with the renderer sampled every 0.5 s through the relay's reboots; a reload storm on full, in Chromium in a persistent profile (the stock `reload-storm.mjs` uses a fresh context, whose in-memory OPFS cannot hold the 2.16 GB region, so each reload would stream it) and in release Firefox (the harness's storm scenario), 3 s apart and 664 ms apart (the second is inside the library's boot); and one heavy F5 and one heavy Restart File into full, each after b3's peak | 0 renderer deaths in 20 cold boots and 10 switches per browser; heavy b3 with 0 worker deaths; peak committed ≤ 6.5 GiB; footprint ≤ 3.5 GiB at ready for cold boots (each switch's recorded); the heavy switch-back with 0 renderer deaths (its footprint recorded); `library-settings.mjs` passes every scenario of both browser sets (its two lines, `library-settings: 17/17 pass (chromium <version>)` and `library-settings: 8/8 pass (firefox <version>, moz-firefox)`, "Library settings" above); the constrained run passes; the death near 8 GiB, the storm, and the heavy F5 and Restart File each with 0 renderer deaths (the renderer's peak recorded) |
| Later pairings, on the candidate `adopt-full.sh --stage` printed for that pairing | the same harness and page command | heavy b3 at 8 GiB in both browsers, then the heavy switch-back; 3 cold boots per browser; the page's library settings | 0 worker deaths and peak ≤ 6.5 GiB; 0 renderer deaths (footprint recorded); 0 renderer deaths and footprint ≤ 3.5 GiB at ready; the two pass lines |
| Promote | `MIN_FREE_GB=16 <lock> qed64-adopt-full-promote pipeline/release/adopt-full.sh --promote --id … --digest … --public <tree>` | the staged set, unchanged since the stage, goes into the isolated tree | `PROMOTED full into …` (exit 0) |
| Live | `curl -sI <site><full's url>` | the upload landed | 200, immutable, `content-length` = its `transfer` |

Before the first `--promote`, two results go to the user with the open
questions, and the promote waits for the answers (HARDENING #100 Part 3 records
those of 2026-12-04; docs/REBUILD.md §3c, "First landing"):
- the switch footprints at ready, which the gate records but does not bound
  (Phase 0 recorded some above 3.5 GiB);
- each browser's `library-settings: quit probe: …` line, recorded under
  HARDENING #100 Part 2, when one is not `pagehide ran`: a `read as a crash`,
  or an `inconclusive (…)` that a rerun with `--only quit` did not settle.

Lanes that drive `full` with `api.restart({ snapshots: ["init", "full"] })` use
the candidate's overlays (`full-alone`: init and full; `full-plain`: all three),
whose `full` has no `optIn`: the stock page refuses a restart onto an opt-in
entry the visitor did not choose. Chromium's default Playwright context keeps
OPFS in memory and caps a file at 2000 MiB, and a Firefox private window has no
OPFS, so storing the 2.16 GB region needs a persistent profile. The candidate
is read-only to every lane, and no lane writes into another served tree (Phase
0's included). The page's lane names the region file from the served entry
(`snapshotCacheKey(full) + ".raw"`): each pairing bakes a new `full`. The
kernel's row-18 acceptance lane, if it runs on a candidate, uses `full-alone`;
tell the kernel session first. Results go under HARDENING #100, Part 3.

## Conventions

- Unit tests execute the REAL worker source (vm sandbox) and the REAL
  published manifests — refactors cannot silently diverge from shipped code.
- Integration tests skip cleanly when the runtime artifact is absent, and
  say which variable to set (`QED64_LEAN_ARTIFACT`, `QED64_INIT_SNAP`; the
  table above). Those two also skip, with a printed reason, when the
  artifact is too old for what they assert: runtime-smoke when it predates patch 0020 (that CLI exits on its own and is not the runtime the
  browser runs), and persistent-path's parse-error test when it predates
  patch 0010 (its `wasmCompile` drops parser diagnostics). 0010 changes only
  compiled Lean code, so the check reads the build's
  `lib/lean/Lean/Shell.ilean`: a patched `wasmCompile` references
  `Lean.Parser.parseCommand`. When that file is missing the test runs: an
  adopted release's `$W/artifact` has none (its `lib/lean` is the `lean-lib`
  pack, which ships no `.ilean`), so there the 0010 check is skipped, not
  failed. To run both against the paired runtime from a worktree, set
  `QED64_LEAN_ARTIFACT` to the adoption's `work/adopt/<id>/artifact`.
- Every live-debugging failure class gained a pinned regression test the same
  day (see raw-cache.test.ts and network-preboot.test.ts).
