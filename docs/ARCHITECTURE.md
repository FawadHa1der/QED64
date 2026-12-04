# QED64 architecture

## Live-verified numbers (in-app Chromium, Apple Silicon)

| Event | Measured |
|---|---|
| Runtime verify + instantiate + Lean init | ~8–10 s |
| `init` snapshot (30 MiB wire / 111 MiB region: the served index, 2026-11-02, wasm64-36d7f415) region-load at boot | **~0.7–0.8 s**; first Init-only check ~300 ms; both times from 2026-08-24, on that day's bake of 107 MB wire / 342 MB region |
| First check, Init only, without the snapshot | ~25–43 s |
| `mathlib` umbrella snapshot (305 MiB wire / 1.04 GiB region: the served index, 2026-11-02, wasm64-36d7f415) — download + region walk + `[init]` replay | **~5–7 s** past the download (repeat visits: **~18 s click-to-✓ total** reading the OPFS-cached bytes, zero network); both times from 2026-08-24, on that day's bake of 806 MiB wire / 2.57 GiB region |
| First Mathlib check after the umbrella load | **71 ms** (light `rw` buffer) – **1.6 s** (first use of linarith/norm_num/ring/positivity) |
| Any later Mathlib check — *any* import combination, including headers never baked (e.g. `Nat.Prime.Basic` + `Topology.Basic` + `Order.Filter.Basic`) | **21–77 ms** |
| The same reals example compiled by importing its closure in-browser (strict-headers mode / no snapshot) | minutes (dominated by the olean closure import) |
| Memory64 heap with the umbrella resident | 2 GiB of 6 GiB max in the 124 L7, L8 and L9 runs (Chrome and release Firefox), from `status().memory`, 2026-11-02, wasm64-36d7f415 |
| App bundle (everything that isn't Lean) | 127 KB gzipped |

Before toolchain patch 0017 the umbrella load took **~128 s** and the first
Mathlib check **~31 s** — see "What the load actually costs" below for what
those seconds really were.

## The worker (public/workers/lean.worker.js)

One persistent Worker owns one Lean process for the whole session:

1. **Capability gate** — Memory64 probe (a 13-byte module validation),
   SharedArrayBuffer, Atomics, `crossOriginIsolated`. Fail-closed.
2. **Verified materialization** — lean.js/lean.wasm are fetched as chunks of
   ≤16 MiB decoded, each SHA-256-checked as served (a v2 runtime's gzip parts,
   `org.lean-browser64.runtime/v2`, then inflated through DecompressionStream),
   then whole-file-checked over the decoded file, then served to Emscripten as
   private object URLs. Content-Encoding transforms are refused.
   A manifest whose schema or file encoding the worker does not read
   (closure.json `runtime.manifestSchemas`) is refused before any fetch.
3. **Memory** — one shared `WebAssembly.Memory({address:"i64"})`, 2 GiB
   initial with the umbrella snapshot (256 MiB without), maximum probed
   downward from the 6 GiB cap (6 → 4 → 3 GiB; under 8 GB a device adds 2, and
   under 4 GB it starts at 4) so constrained machines still boot. An index
   entry may raise the cap for the sessions that load it (`maximumBytes`,
   HARDENING #99: an 8 GiB entry probes 8 → 6 → 4 → 3 GiB), as `full` does:
   3.5 GiB initial under 8 GiB. The module
   was linked with a 16 GiB declared maximum, so any smaller imported maximum
   is type-compatible.
4. **Library mounts** — none since D1 (2026-11): every environment is a
   snapshot, and the library boots with an empty `LEAN_PATH`. For one more
   release the worker still mounts a `boot`'s `packs` (each under its own
   `/lib/packs/<id>`, WORKERFS over an OPFS `File` or MEMFS byte segments)
   for tabs of older releases; WORKERFS mounts shadow the mount directory,
   which is why packs never shared one (see HARDENING.md).
5. **Init sequence** — `lean_initialize_runtime_module → lean_initialize →
   lean_io_mark_end_initialization → lean_init_task_manager_using(n) →
   lean_enable_initializer_execution → lean_init_search_path` (n =
   `worker-constants.js` `leanWorkers`: the hardware concurrency, at most 8;
   HARDENING #69), with `/bin` pre-created because `lean_init_search_path`
   stats the executable directory.
6. **Batch compiles** — `lean_wasm_compile(sourceStr, nameStr)` against
   the fork's per-import-set environment cache, allowed only *before* the
   resident loop opens (the page no longer calls it since D1; the worker
   drops the request one release later; the bakes and the compiler battery
   use the export under Node). Output is claimed
   per compile through a swappable sink (Emscripten reads `print` handlers
   exactly once at startup). Diagnostics arrive as JSON lines with exact
   spans; classic `file:line:col:` text is parsed as a fallback. The IO
   result is decoded at the byte level: tag at +7, value at +8,
   tagged-scalar error count.
7. **Snapshots** — a baked `--incr-header-save` region (produced by the exact
   same binary under Node — its closure relocations are function-table-keyed)
   streams straight into the wasm heap and loads via
   `lean_wasm_load_snapshot_mem`, the browser's only loader (W5 deleted the
   MEMFS + `lean_wasm_load_snapshot` fallback,
   public/workers/lean.worker.js). The loaded environment is registered under
   the normalized header key recorded *inside* the snapshot, so the resolver
   serves a header with that exact key — or one the environment covers —
   instead of importing the closure.
8. **The resident FileWorker** — after boot and the pre-open snapshot loads
   the page arms the worker, and the real `lean --worker` loop runs on an
   application pthread reading a futex stdin ring; see "Transport".

### The snapshot tier (public/snapshots/ + lib/snapshots.ts)

`public/snapshots/index.json` (schema `qed64.snapshot-index/v1`) maps each
baked snapshot to the ordered import list it was baked for. The app fetches it
at install time; `matchSnapshot` is an exact ordered-array match — no subsets,
because the runtime keys its environment cache by the precise import sequence.
Snapshots are gzip-served and **content-addressed** — `url` is
`<name>.<sha256-16>.snapz` with the digest also in the index entry, `transfer`
= wire size, `bytes` = raw region size. Content addressing is load-bearing,
not hygiene: a rebuilt runtime bakes a region of the *identical raw size*
(same env content, different relocation values), so a fixed URL behind
immutable HTTP caching once served a stale snapshot that passed every size
check and trapped "memory access out of bounds" against the new binary
(HARDENING lesson 25). The OPFS cache is keyed by the same digest. Each load,
the page removes the other digests of the entries its index serves
(`sweepStaleRegions`, HARDENING #95). The worker sniffs the gzip magic on the first chunk —
servers that recognise `.gz` add `Content-Encoding: gzip` and the browser
inflates transparently, so the URL cannot be trusted — inflates through
`DecompressionStream` when needed, and streams the region **straight into a
wasm-`malloc`'d buffer**, which the runtime adopts as the region's backing
store (`lean_wasm_load_snapshot_mem`, toolchain patch 0013). No MEMFS staging
copy: a region costs its size in wasm heap (the umbrella, 1.04 GiB on
wasm64-36d7f415 as of 2026-11-02, costs 1.04 GiB), not that plus a
JavaScript-heap duplicate. The MEMFS path remains as the fallback when the
raw size is unknown.

Three snapshots ship. Every session loads the first, and a Mathlib document's
the second too. The third is a library the visitor chooses; such a session
loads it in the second's place:

- imports `[]` → the **init** snapshot, loaded right after boot so the first
  Init-only check is instant;
- `["QED64.Essential"]` → the **mathlib umbrella** snapshot. `QED64.Essential`
  is a pipeline-generated module that imports the entire mathlib-essential
  profile (4,526 modules at Lean 4.36; 5,195 with Init and the umbrella); its
  environment serves every import combination of those modules;
- `["QED64.Essential", "Mathlib"]` → **`full`**, All of Mathlib: the umbrella
  and `import Mathlib`, 11,546 modules. It is an opt-in entry (below), so
  nothing loads or downloads it without a click.

**Covering, in the kernel.** Every loaded snapshot registers its environment
under its normalized import key in the fork's one environment registry
(patch 0032 K1b: Shell's `wasmEnvCache`, read by `Lean.Language.Lean` through
a registered source). A header the user types is resolved *once, inside the
FileWorker* (`setupImports`, see "Transport" below): an exact key hit serves
that environment; otherwise the smallest registered environment whose import
closure covers every named module serves the header **covered** — so after
one umbrella load, every buffer that imports only modules of that profile, in
any combination, is served from the resident environment and rechecks in
milliseconds. This is what makes
arbitrary-import Mathlib editing fast: per-import-set snapshots cannot be
pre-baked for headers users haven't written yet. (Before 2026-09-04 the page
did this itself by rewriting the header text to `import QED64.Essential` —
`src/runtime/umbrella.ts`, retired with the pump transport.)

Playground semantics caveat: under a covered header everything in the
essential profile is in scope regardless of which subset the header names
(code may elaborate here that would need more imports in a real project), and
a user's `inductive Tree` collides with Mathlib's — the collision note below
explains it. Four whole-library aliases the curation drops — `Mathlib`,
`Mathlib.Tactic`, `Batteries` — and Mathematics in Lean's prelude
`MIL.Common` count as covered by the umbrella (one list, `UMBRELLA_ALIASES`
in lib/snapshots.ts; the kernel's resolver, the front door and the compiler
battery hold copies). They serve the curated essential set (4,526
modules at Lean 4.36), not the whole library: tutorial code that imports a
module outside it is refused, and code that needs a tactic outside it
(`polyrith`, `generalize'`: `Mathlib.Tactic.Polyrith` and
`Mathlib.Tactic.Generalize` are not in it) does not parse; docs/PROVENANCE.md
lists the gaps. A header naming a module in no registered closure (a typo, a
module outside the essential profile) is **refused** by the resolver with one
diagnostic on the import line and no allocation; there is no on-thread olean
import in a resident session.

Snapshots are binary-paired: bake them with the *shipped* runtime via `npm run
bake:snapshot` (the bake script gzips and upserts `index.json`);
the fork's `lean4-wasm64 unpack` (run by `adopt-release.sh`, and for the
opt-in `full` by `adopt-full.sh`) reconstructs the olean tree the Node-side
bake mounts via `--lib`. A missing or failed snapshot is a boot failure of
that session (the relay reports it; the page never silently imports the
umbrella's 5,195-module closure from oleans).

**Opt-in entries** (HARDENING #100). An entry with `optIn` is a library the
visitor chooses. QED64's is `full`, whole Mathlib, which the adopt step
(`pipeline/release/adopt-full.sh`) adds to a served set. No boot, widen or
session download reaches it by itself. The visitor's choice reaches the
policy (`makeEditorPolicy(index, choice)`), where the chosen entry shadows
the entries whose roots it covers. A session loads it only from a complete
raw region. Before its runtime boots, it checks the region and the
worker's `capabilities().cachedOnlyLoads`; a stored region it cannot read
at that moment may be held, not gone, so it is left to the worker. It then
loads with `stream: false`, which the worker serves from OPFS or fails
(`SNAPSHOT_NOT_CACHED`, `SNAPSHOT_CACHE_BUSY`), never from the network.

### What the load actually costs (profiled)

Every snapshot load prints its stage split to the worker log. For the
umbrella (profiled 2026-08 on a 2.57 GiB bake; it is 1.04 GiB on
wasm64-36d7f415, 2026-11-02): **region read + relocation walk ≈ 1–2 s; `[init]`
attribute replay over 152 modules ≈ 1–2 s.** The replay streams
`[WASM INIT] i/n module` lines through the otherwise-blocking call, which
the app renders as a live 152-step counter.

The replay used to cost **105–115 s** and read as irreducible interpreted
work (a shared-interpreter-cache experiment measured no change). A
`--profiling-funcs` CPU profile then attributed 173 s of a 180 s load to
Emscripten's JavaScript `dlsym` shim: the IR interpreter probes for a
*native* implementation of every symbol it touches, no Mathlib symbol
exists in the binary, and each miss crossed into JS and allocated an error
string. Toolchain patch 0017 gates the probe on a one-time `Set` of the
module's export names, which collapsed the replay ~100× and cut first
compiles ~8× — the same storm had been throttling every interpreter run
(see HARDENING lesson 24).

### Snapshot cache and the preparation UX

The raw (inflated) region is cached in OPFS as
`qed64-snapshots/<cacheKey>.raw`. Only the disposable prefetch worker writes
it (`snapshot-prefetch.worker.js`: network → gunzip → `<key>.raw.partial` →
rename). The Lean worker sync-reads it straight into the wasm heap in 64 MiB
slices on every session once the prefetch has committed it (the first one too:
the boot prefetches before it loads), so a Mathlib region is downloaded once
per browser, not once per session. The read opens a read-only handle and
retries a busy one for about 3 s (another tab's or a predecessor's worker
mid-read), then logs `[boot] raw cache busy` and streams. A missing,
unopenable or busy `.raw` streams the `.snapz` from the network and inflates
it in the Lean worker (one of the wrong size is discarded first). An opt-in
entry's never streams: its load fails instead (HARDENING #100). A `.raw`
that opens at its size but comes back short, or is not a compacted region,
fails the load as `corrupt`; a read the browser itself throws on fails it too,
classified by its message (often `other`).

Long preparation steps are rendered live by the page (frontend/src/main.ts
`ui.progress` from the worker's `progress` events): the boot overlay and the
status pill name the stage — downloading/reading the snapshot (bytes), loading
it into Lean (indeterminate; the worker posts a phase event before its one
blocking call), then the first check — with elapsed time. The overlay goes at
the first phase in which the workspace is actionable (`ready`, or
`headerRefused` for a restored buffer whose import line needs editing).
Usability-tested as a first-time user: click-to-✓ is ~2m20s on a local server
with every moment explained; repeat visits skip the download.

### Mid-session storage and runtime recovery

The storage behind a mounted pack could die while the session lived (HARDENING
lessons 16–17; no pack is mounted since D1, 2026-11), and a runtime can be
poisoned after hours of idle (lesson 22). On the resident page both surface as
a worker death and take the relay's one recovery path (see "Transport"):
in-flight requests are answered, the session is disposed, and a replacement
boots from scratch (until D1 `ResidentSession.start()` also reinstalled the
memory-backed pack segments a dead worker consumed). Three deaths inside 120 s
trip the breaker instead of looping. (The
batch app and its probe-compile gate, `src/app.ts`, were retired with the
pump transport on 2026-09-04; its `isStaleStorageError` classifier,
`src/runtime/errors.ts`, was deleted with it, having no other consumer.)

### wasm64 pointer discipline

Every i64-typed export parameter must be BigInt; returns are BigInt. The
worker normalizes at exactly two helpers (`asPtr`, `asNum` — the latter
range-checked below 2^53) and reads Lean objects only through `getValue`
(the build does not export the HEAP views).

### Glue internals the worker reads

These names of the Emscripten glue are not exports. They are visible only
because the glue is a classic, non-MODULARIZE script, whose top-level names
are this worker's globals; a MODULARIZE build hides them (`lean.worker.js`
`instrumentRuntimeMailbox`). Since the runtime's emsdk 7 move (patch 0048,
lean-v4.36.0-e4ef493) that is not enough by itself: the -O3 glue is
Terser-compressed, so a top-level name only a host reads keeps no global,
and one the glue uses once may be folded into its use (the kernel's
`EMBED-RUNTIME.md`, [GLUE]). Each name below keeps its global because the
glue itself still uses it by name, and the kernel's gate checks that it does
(below the table). The worker reads everything else on `Module` (`_lean_*`,
`_malloc`, `_free`, `getValue`, `stringToNewUTF8`, `callMain`, `FS`, …): in
e4ef493's glue `_free`, `_main`, every `_lean_*`, `getValue`, `setValue`,
`ccall` and `stringToNewUTF8` have no global.

| Name | Read by | Without it |
|---|---|---|
| the `proxiedFunctionTable` entries equal to `_proc_exit` and `exitOnMainThread` (by identity, any index) | `instrumentRuntimeMailbox` (preRun) | no FileWorker-exit hook: the only detector of `#eval IO.Process.exit` (HARDENING #52); a `[boot] WARNING` names the missing one |
| `waitAsyncPolyfilled`, `checkMailbox` | the same | message mode off: the glue's single waitAsync waiter stays (#52 layer 2); a `[boot] WARNING` |
| `__emscripten_check_mailbox` (a global; from b081e7c on also `Module.__emscripten_check_mailbox`) | `kickMailbox`, every liveness tick | no kick, the only heal for a lost wakeup; silent |
| `PThread.unusedWorkers`, `PThread.pthreads` (`Module.PThread` or the global) | `poolSample` | pool sample −1: #59's pool hold never engages (`lib/edit-coalescer.ts`) |
| `waitAsyncPolyfilled` in each pthread Worker | `pthreadPrelude`, after the glue loads | the thread arms a native waitAsync waiter at start, which outlives it on its freed block (#94); silent |
| `TTY.ttys` (or `Module.TTY`) | `installStdoutTap` | the boot fails loudly |
| `runtimeKeepalivePush` | `onRuntimeInitialized` | `[boot] WARNING: runtimeKeepalivePush not in scope`; the first proxied call exits the runtime |
| `ABORT` | `kickMailbox` guard | none (a guard) |
| `spawnThread` (a top-level `var`, called by its free name from `___pthread_create_js` and the pthread message handler) | `guardThreadSpawns`, from `instrumentRuntimeMailbox` (preRun) | no thread guard: a thread created at the heap's cap overwrites the start of memory and threads start on the zeroed block (a TLS trap); while the loop is open only the tripwire's next tick ends the session, before it opens the session goes on (HARDENING #98); a `[boot] WARNING` |

The kernel's `runtime-contract.mjs` checks the first four rows statically
(K6, kernel side; its gate's `S6 K6` line cites them as rows 1-4, so a new
row goes below them). Its `waitAsyncPolyfilled` check (the flag present and
mutable) also covers the fifth (`EMBED-RUNTIME.md` §5), and S6's other line
checks the last four (its `spawnThread` check holds the binding the guard
wraps, and names the guard from lean-v4.36.0-8143729's tools on). QED64
checks the hook, message mode and the thread guard at every runtime change
with two lanes (docs/REBUILD.md "Test before landing").

## Transport (resident; the page's only transport since 2026-09-04)

One real `lean --worker` runs for the life of the tab. The page never
resolves a header, never mirrors the worker's document, and never decides
liveness from silence except through the worker's own heartbeat. The layers,
top to bottom, and the exact surface between each pair:

```
Monaco / lean4monaco (unchanged)
  │  LSP JSON-RPC over a MessagePort (relay.clientPort); server capability
  │  textDocumentSync.change = 1 (full text) — the wire has no ranged edit
  ▼
L3  lib/lsp-relay.ts — LspRelay: 3 states, 0 timers, 0 regexes
  │  RelaySession: start() · arm() · lsp(msg, replay?) · onLsp · onStatus · onDied(code, reason, message) · dispose()
  ▼
L4' lib/resident-session.ts — ResidentSession (the adapter; ResidentPolicy hooks)
  │  LeanSession: boot(config) · loadSnapshot · writeFiles · lsp · arm → 'lsp-arm' · request('telemetry') · dispose
  ▼
L2  lib/client.ts — LeanSession: the only owner of the Worker and the wire protocol
  │  postMessage: boot, loadSnapshot, write-files, lsp {msg, replay?} (fire-and-forget), lsp-arm, telemetry, dispose
  │  events: progress, log, lsp {msg}, status {…}, heartbeat, died / error
  ▼
L1  public/workers/lean.worker.js + lsp-front-door.js + lsp-frames.js + worker-constants.js
  │  stdin  = futex ring in shared memory; stdout = per-byte tap → Content-Length framer; stderr = log lines
  ▼
L0  the Lean fork (release record kernel.commit; patches 0031/0032) — FileWorker.setupImports is the ONLY header resolver
```

**The front door** (`public/workers/lsp-front-door.js`; design
docs/history/ARCHITECTURE-REEVALUATION-2-2026-09-02.md §2.4) is one pure reducer,
`step(state, frame) → {state, ringWrites, replies, startLoop, statusDelta}`,
run under vitest exactly as it runs in the worker, which only performs the
effects it returns. Frames are `{kind:"client", msg, replay?}`,
`{kind:"server", msg}`, `{kind:"booted"}`, `{kind:"ring", busy}` and
`{kind:"died"}`. Its machine is `booting → ready (loop closed, frames
queued) → open → dead`:

- `initialize` is answered at once from the transcribed watchdog capability
  table (with `change: 1`, and without the providers only the watchdog
  answers (references, call hierarchy, rename, workspace symbols; the page
  answers references and rename for its one document from documentHighlight,
  `frontend/src/editor/single-doc-refs.ts`, HARDENING #90), without color,
  and without two `experimental` members, `moduleHierarchyProvider`
  (watchdog-only) and `rpcProvider.rpcWireFormat` (InfoView 0.11.1 does not
  negotiate it); signature help and the InfoView's trace search are
  advertised, HARDENING #91;
  `tests/unit/server-capabilities.test.ts` compares it with a transcription of
  the pinned tag's `mkLeanServerCapabilities` and names each difference) and
  cached; a *replay* (the relay re-sending after a reboot) is cached only.
  `shutdown` is answered `null`. The FileWorker itself never answers
  `initialize` — in a native setup that is the watchdog's job.
- The first `didOpen` while `ready` starts the loop: `startLoop` (the host
  opens the ring and calls `main --worker`), then `initialize` and the
  `didOpen` go into the ring back to back — the FileWorker reads exactly
  those two, in that order, with nothing between. Queued frames drain
  afterwards through the same rules. A `didOpen` on an *open* loop (the
  relay's replay onto a loop a queued open already started; lean4game's next
  level) becomes a full-text `didChange` with **version rebasing**
  (`base = lastVersion + 1 − newVersion`, added outbound and subtracted from
  every inbound `version` / `textDocument.version`), because the FileWorker
  drops notifications for versions below its own.
- Only the five notifications the FileWorker dispatches are forwarded
  (`textDocument/didChange`, `$/cancelRequest`, `$/lean/staleDependency`,
  `$/lean/rpc/release`, `$/lean/rpc/keepAlive`); any other notification
  (`exit`, `initialized`, `$/setTrace`, `workspace/*`, `didClose`, …) is
  dropped and counted in `status.dropped` — an unknown notification is
  `throwServerError → forceExit 1` in the worker, so a new lean4monaco
  notification must never be able to kill it. Requests all go through. A
  `didChange` at or below the version the worker already holds is dropped
  (it would regress the document). While the host reports the ring parked,
  outbound frames are held with newest-`didChange`-wins coalescing and
  released on drain.
- Two completions are failed fast with `-32801` (ContentModified, which the
  client swallows): one whose position is on an import line — import-path
  completion is the client's (`frontend/src/import-completion.ts`, from the
  pack manifests; the wasm worker has no module inventory) — and any
  completion while the header is refused. Decided by *position*, so it cannot
  race the header status the same keystroke is still producing (HARDENING #45).
- Server frames are version-shifted back and passed through with two reads:
  `$/lean/fileProgress` updates `progress = {version, processing, fatal}`
  where a kind-2 (fatalError) entry counts as terminal, not as work in flight
  (HARDENING #46); `$/qed64/headerStatus` becomes `header`. A
  `publishDiagnostics` under a **covered** header whose messages say
  "already declared" sets the **collision fact** `{names, version}` and
  appends one severity-3 QED64 note to *that same publish* (LSP diagnostics
  are a whole-document replacement, HARDENING #42); the next burst without a
  collision clears the fact.
- `statusOf(state) → {phase, version, header, collision, dropped}` with
  `phase ∈ booting | starting | elaborating | ready | headerRefused | dead`:
  `ready` iff the last progress drained at the last version *written* (worker
  space on both sides) and the header verdict for this setup is not a
  refusal; `headerRefused` when it is, or when progress carries a fatal
  entry; `starting` before the first document/progress; `elaborating`
  otherwise. A body keystroke takes Lean's `unchanged` path and emits no
  `headerStatus`, so `header` is per header setup, not per version.

**The host** (`lean.worker.js`) adds what the machine cannot know and
merges it into one `status` event per change: `ring {bytesQueued, refused}`
and `pool {unused, running}` (pthread pool; −1 = not measured). Booting →
Ready is the page's **`lsp-arm`** request, sent as the *last* step of a
session start — after `boot`, after every pre-open snapshot load and the
host's session files — never the wasm boot's own success: fed at boot
success, a queued `didOpen` opened the loop under a snapshot load (refused
`BAD_STATE` → boot failed → reboot → the same race → breaker). Opening the
loop is `_lean_wasm_shell_mark_preinitialized()` (boot already ran the full
init sequence; `main` must not run it again), `_lean_browser64_configure_input_ring(ptr, cap)`,
then `callMain(argv)` on the application pthread (`PROXY_TO_PTHREAD`, patch 0031), `argv` fixed at boot:
`worker-constants.js`'s `residentArgv(leanOptions)`, the defaults `--worker -Dserver.reportDelayMs=0
-DElab.async=false` (HARDENING #70) with the embedder's `ResidentHost.leanOptions` merged by name (R3). Once open the worker beats every
2 s (`heartbeat` events; the only lifecycle-by-time signal in the system).
After the loop opens, `loadSnapshot` and `compile` are refused `BAD_STATE`
(invariant K-i: no environment is published after open, so Lean's
`unchanged` reuse is sound).

*The stdin ring.* `RESIDENT_RING_CAP` = 64 MiB (one constant in
`lean.worker.js`; raised from 4 MiB on 2026-09-07, the pump-removal
assessment's gap 6, so that whole-document frames over 2 MiB are no longer
refused — `pipeline/snapshot/resident-probe.mjs` pins the same value): a 16-byte control
block (`READ`, `WRITE`, `CLOSED`, `WAKE` as `Int32`, `Atomics.notify` on
`WAKE`) followed by the byte ring, `malloc`'d in the shared Memory64 heap.
The outer worker is Emscripten's main thread (it services Lean's proxied
stdout and filesystem calls) so it must never `Atomics.wait`: writes are
non-blocking, whole frames in FIFO order; a frame that meets a full ring
parks the pump (`setTimeout(…, 2)`) and reports `{kind:"ring", busy:true}`
to the front door; a frame larger than half the ring (32 MiB) is refused
before it is queued and counted in `ring.refused`. Frames are
`Content-Length: N\r\n\r\n` + UTF-8 body.

*stdout.* fd 1 is a per-byte TTY tap (`lsp-frames.js`, shared with the Node
probe): a strict `Content-Length` framer over a growable buffer that copies
out of the heap view, byte-exact bodies, resync at the next `Content-Length:`
inside junk (HARDENING #27). Library progress and `[WASM LSP] prebuilt
lookup HIT|MISS` lines go to stderr as `log` events.

**LeanSession** (`lib/client.ts`) owns the Worker. `lsp(msg, replay?)`
posts without a promise or ack (a booting worker queues it, a dead one drops
it); `arm()` is the `lsp-arm` request; `telemetry()` (the public wrapper of
`request("telemetry")`) answers
`{state, memory:{currentBytes, initialBytes, maximumBytes, regionBytes, …},
status}`. `onDied(code, reason, message)` fires **once** per session from a
worker `error`, an unrecoverable error reply, the worker's `died` event, or
**heartbeat loss** (the window runs from the arm, then from each beat or answered probe; HARDENING #78): 6 s without a beat, then a telemetry probe unanswered for
2 s (a frozen page timer fires late, never falsely). `dispose()` detaches
every listener *first*, then terminates — a deliberate teardown is never a
death.

**The relay** (`lib/lsp-relay.ts`; §2.3) reads four fields of a
message — `method`, `id`, `params.textDocument.version`, and the full text
of a `didOpen` / full-text `didChange` into `lastText` (equal to the
worker's document by construction) — and keeps `initialize`, `doc {uri,
languageId, version}`, `pending: Map<id, method>`, `deaths: number[]` and
counters `stats {reboots, userRestarts, workerDeaths, breakerTrips,
stackPauses, failedInFlight, staleDeaths, rangedChanges}`. States:

| state | what it does |
|---|---|
| `rebooting {reason: boot \| crash \| heartbeat \| user \| bootFailed}` | a fresh session is booting; client messages are recorded and forwarded (the worker queues them) |
| `serving` | steady state; every request id is remembered until its response passes back |
| `halted` | the breaker tripped: ≥ 3 deaths in 120 s. Requests are answered `-32603 "QED64: checker halted after repeated crashes; edit the file to restart it"`, notifications are dropped, and the next `didChange` clears the death window and reboots (`user`). One `ENGINE_STACK_OVERFLOW` death halts the same way at once, uncounted, with its own note and reply (the stack pause, HARDENING #72) |

Events: **BootOk** — after `start()` resolves the relay replays `initialize`
(`replay: true`, cached only) and a `didOpen` carrying `doc` + `lastText`
(re-established from what *this relay* forwarded, never from the editor —
lean4game's editor text is untranslated), then `arm()`; only then `serving`.
**SessionDied** (from `onDied`, current session only — a stale session's
death is counted in `staleDeaths` and ignored): every pending request is
answered in the same turn (`-32900` RpcNeedsReconnect for `$/lean/rpc/*`
so the InfoView reconnects, `-32603` otherwise), the session is disposed,
and a replacement is made after the one wait in the design — a 1.5 s heap
release settle, *injected* by the page so the module owns no timer.
**BootFailed** (`start()` or `arm()` rejects) is a death with reason
`bootFailed`. **restart(opts)** — only while `serving` — is the deliberate
replacement (a self-widen, `api.restart`): counted in `userRestarts`, never
as a death; `opts = {snapshots, initialBytes}` reach the next
`makeSession(opts)`. **unload()** (`pagehide`) disposes the session.
`status()` is the worker's last status with `phase` overridden to `halted`
in that state, plus `relay` (the state kind) and `session` (id); a
replacement session's first status carries no collision fact. Since
2026-09-04 it also carries `lastDeath {reason,
message}` (from `onDied` or the boot rejection; cleared when a session
reaches `ready`), the relay remembers `restartOpts` and reuses them on a
crash reboot while the header (the leading import lines of `lastText`) is
unchanged — so a widened session survives a crash — and the breaker
branch posts one whole-document `publishDiagnostics` with a single
severity-1 QED64 diagnostic on the first import line explaining that the
checker crashed repeatedly on this content, replacing the dead session's
stale markers.

**ResidentSession** (`lib/resident-session.ts`, extracted from
main.ts on 2026-09-04 so lean4game can vendor it) implements `RelaySession`
over one `LeanSession` and takes a `ResidentPolicy {snapshotsFor?(headerText),
initialBytesFor?(headerText, snapshots), maximumBytes?,
maximumBytesFor?(headerText, snapshots)}`. `start()`: an opt-in entry's
region and the worker's `cachedOnlyLoads` are checked first (HARDENING
#100); then `boot` with no pack and an empty `LEAN_PATH` (D1, 2026-11), a
2 GiB initial commit under a 6 GiB cap (probed downward on constrained
machines; the policy can lower both, and `maximumBytesFor` can raise the
cap for the snapshots a session loads: an index entry's `maximumBytes`,
through `makeEditorPolicy(index, choice?)`, whose `choice` is the visitor's
opt-in library (HARDENING #100), HARDENING #99; a session that loads `full`
commits 3.5 GiB under an 8 GiB cap), then load
`opts.snapshots ?? ["init", "mathlib"]` in order, and write the host's
session files. It deliberately does **not** arm: the relay arms after its
replay.

**The kernel resolver** (patch 0032 K1, `FileWorker.setupImports`) runs once
per header setup, before any filesystem access: the header's modules are
normalized to one key (`Init` first, de-duplicated, empty ≡ `#[Init]` —
`qed64HeaderKey`, the same function at every cache push and in the batch
compile path); an **exact** key hit serves that environment; else the
smallest registered environment whose closure **covers** every module
(umbrella aliases count) serves it; else the header is **refused** with one
diagnostic on the import line, zero allocation and no on-thread import. The
diagnostic reads `modules #[…] are not loaded in this session` (consumers
match `are not loaded in this session`; before patch 0046 the text ended
` — use "Load exact imports"`, an action D1 retired).
Each setup emits `$/qed64/headerStatus {version, mode: exact | covered |
refused, key, moduleCount, missing, ms}` on the document's own channel
(serialized with its diagnostics and progress). `version` is the version of
the document whose header setup the status reports (patch 0046, the
architecture review's K3, from lean-v4.36.0-e4ef493). Earlier runtimes,
lean-v4.35.0-0bf1fb2 included, stamp every later setup with the document's
first version (their FileWorker binds `setupImports` to the first
`DocumentMeta`). A body edit reuses the setup and sends no status, so the
last status's `version` can be older than the document's. The front door
shifts it into client space like every other version, and nothing keys on
it: the front door reads `mode` and `key`, the page's self-widen reads
`mode` and `missing`, and the page API's `status().header` leaves it out.

**Collision, explained** (HARDENING #43): a covered header plus an
"already declared" error sets the collision fact and appends one information
note to that publish: the names, why (the preloaded environment can hold more
modules than the header imports), and the way out (rename). The page offers
nothing since D1 (2026-11): the exact-olean restart ("Load exact imports")
was retired with the browser's library packs, and the Node compiler battery
keeps the exact path (`mathlib-name-shadow-faithful-compile`). For a header
that is only one of the four aliases the preloaded environment *is* what the
header names, so there is no collision to explain — the assessment's gap 1,
closed on 2026-09-07: the front door's publish branch gates the fact on
`header.mode === "covered"` AND on the normalized `key` the header status
carries — a key that is `Init` plus only umbrella aliases
(`UMBRELLA_ALIASES`, exported by the front door) produces no collision fact
and no note; the "already declared" error is then simply the user's error.

**The page** (`frontend/src/main.ts`): the pill is `render(status)` —
`PHASE_LABEL[phase]`, busy for `booting | starting | elaborating | dead`,
idle otherwise — plus page facts: widening, wedged, the search hint and, at
`ready`, the count of Lean's stack-guard errors ("ready — N places not
checked (browser stack limit)", HARDENING #92); the boot overlay is
dismissed at the first `ready` or `headerRefused`. The page's relay taps
(`frontend/src/relay-taps.ts`) append QED64's note to Lean's stack-guard
errors before the editor, the InfoView and the page API see them
(`frontend/src/stack-limit-notes.ts`, EMBEDDING §7.10); Lean's words come
first and the error stays an error. A visually hidden polite live region, `#pstatus`, repeats
the pill for screen readers: it hears the labels of `busy` and `idle` and the
page's own notes (a `progress` without `info`), but never the boot's streamed
progress, `elaborating`, or the same label twice, and it stays silent under
`?embed=1`, where the embedder announces. A `halted` status renders in three ways
(HARDENING #72, #88): a stack pause finishes the boot and says so; before any
session served, the boot-failure card ("QED64 could not start", with its advice
for a stale page, a browser without Memory64 or a cut download, else the
message; Reload, none for a browser without Memory64), and the pill says the
same; otherwise the boot finishes (the editor shows), the pill reads
`PHASE_LABEL.halted` (or the cut-connection words) with the death in its
tooltip, and the relay's in-document diagnostic explains. On the plain page the
boot card offers "Show the editor while Lean loads" once the editor exists; it
only hides the card, which a failure brings back. The harness oracle is
`globalThis.qed64 = { artifacts, relay, ui, status: () => relay.status(),
editor }`; `relay.session.lean` is the `LeanSession`
(`relay.session.lean.telemetry()` feeds the heap meter and the e2e memory
rows), `relay.stats` the counters the e2e lane diffs.

**The library choice** (`frontend/src/library-choice.ts`,
`library-store.ts`, `library-settings.ts`; HARDENING #100). When the served
index offers an opt-in entry (`full`, All of Mathlib), the plain page shows a
gear chip after Copy link. Its dialog downloads the region in the
background, with `prefetchRaw(entry, { optIn: true })` and only from a
button that names the size, while the editor stays usable. "Switch now"
stores the choice (`localStorage` `qed64.library`), carries this tab's text
in sessionStorage, and reloads. Each load decides before the relay exists,
in one pure function, one load at a time in the origin (a Web Lock). The
stored choice applies only on the served, paired index (no `?snapshots=` or
`?runtime=`, never `?embed=1`), and only when its region is stored (a stored
one whose size the page cannot read at that moment is not gone: the
session's worker decides it), no crash is pending and no other tab holds it;
otherwise the tab boots curated with one note. The policy carries the choice
(`makeEditorPolicy(index, choice)`, and the self-widen's `widenTarget` too),
and the session boots it cached-only. A per-tab Web Lock
`qed64-heavy:<tab>`, taken before the next load decides and held for the
whole load (a light session keeps it), plus a localStorage marker written
under it while a session loads the library and the tab is visible, catch a
tab that died with the library loaded and a second tab (it boots curated,
with "Use it here too"). A discard takes background tabs and a normal quit
runs the page's exit events, so neither leaves a marker and neither reads
as a crash; a tab that dies while it is hidden goes unnoticed, until one
dies while the visitor has it in view. The page
records each opt-in region it stored (`qed64.optInRegions`) and passes
those names to the sweep, so a withdrawn entry frees every chooser's
copy. This is page policy, in `frontend/`, not library rules: no
library-tier embedder offers an opt-in entry (a page-tier one that serves
QED64's own page, such as the widgets showcase's stock page, runs this
policy with it).

Numbers that are load-bearing: ring 64 MiB (frames > 32 MiB refused);
heartbeat 2 s, loss 6 s + 2 s probe; breaker 3 deaths / 120 s; reboot
settle 1.5 s; boot 2 GiB initial / 6 GiB cap (3.5 GiB / 8 GiB for a session
that loads `full`); measured on the served 0032
pairing: covered header switch 322 ms edit → ready, boot 12.5 s warm, kill
→ ready with all edits present in ~15 s (docs/RESIDENT-WORKER-PLAN.md).

## Library packs (retired from the browser, D1 2026-11)

The packs stay in the toolchain release: the Node bakes read them, and the
stock page's import completion reads the two pack manifests' file tables.
The browser installer, with its stall and OPFS-ceiling handling, is in git
history (`lib/profiles.ts` at 521cf3f).

## Trust model

Nothing executes or mounts that was not named by digest in a same-origin
manifest: runtime chunks, SHA-256 each + whole (library pack parts were
verified the same way until D1).
Diagnostics and share-link content are rendered exclusively through
`textContent`-based escaping.
