# Embedding QED64 — contract v1

Status: **v1, final.** The page API is `1.0.0` (`frontend/src/page-api.ts`
`API_REVISION`), and `qed64/embed` is `EMBED_API_REVISION` `1.6.0` (final
at `1.0.0`, declared 2026-11-01, architecture review D13; `1.1.0` adds the
v2 runtime manifest's fields, `1.2.0` the stack-limit helpers of §7.10,
`1.3.0` their reading of the guard's LSP `code`, `1.4.0` the raw cache's
`sweepStaleRegions` of §7.4, `1.5.0` an index entry's memory ceiling
`maximumBytes` of §8, with `ResidentPolicy.maximumBytesFor` and
`maximumBytesForEntries` of §7.0, `1.6.0` opt-in entries (§8 "Opt-in
entries": the `optIn` field, `libraryView`, the visitor's choice in
`makeEditorPolicy`, `chooseSnapshots` and `widenTarget`, and cached-only
loads, §7.4); §12).
The v1 draft (daf9b63) was reviewed by the two consumers of the time:
- the widgets showcase: `qed64-showcase/docs/QED64-EMBEDDING-V1-REVIEW.md`;
- lean4game: 24 items, adversarially verified.

Their requests are folded in below. §12 lists what changed from `1.0.0` on; what
changed from the draft to it is in the repository's
`docs/history/EMBEDDING-PRE-V1.md`, which the package does not ship.

QED64 is consumed in two ways, and this document is the contract for both:

| Tier | Who | What they use | Where |
|------|-----|---------------|-------|
| **Page API** | an embedder of the QED64 *page*. The widgets showcase frames QED64's own `dist/` on its origin. | `globalThis.qed64.api`, boot parameters, embed mode, the dist layout | §2 – §5 |
| **Library** | an embedder of QED64's *modules*. lean4game and the proof sheets build their own pages on the runtime. | the npm package's `qed64/embed`, `qed64/edge`, `qed64/workers/*`, `qed64/pipeline/*` | §6 – §8 |

§6 says how each of the three consumers holds QED64 today, and §6.1 is the
recipe for a new one (a Vite page with or without the editor).

Everything not named here is internal and may change in any commit (§9).
For `qed64/embed` the barrel agrees: §7.0 names every value export of
`lib/index.ts` except those marked `@internal`, and the contract includes
every type those exports' signatures use.

---

## 1. Principles and versioning

1. **Additive within a major.** v1 only ever gains optional fields, new events,
   new methods and new capability flags. A break is handled per tier:
   - **page API** (§2 – §5): a breaking change is `version: 2`, shipped
     alongside v1 until the page-tier consumer has re-pinned past it: one
     re-pin cycle, since QED64 has no release tags yet (principle 6).
   - **library** (`qed64/embed`, §6 – §8, final at `1.0.0`): a break is the
     next major (`2.0.0`) with a migration note in §12, and no 1.x ships
     beside it. Both library consumers pin full commit SHAs and compile the
     barrel, so a break reaches them only at their own re-pin (a removed or
     retyped name fails their build there), never in a deployed page. QED64
     tells them before such a commit lands.
   - **workers** (§7.7): tabs cross deploys, so the worker protocol keeps its
     own rules: additive messages, the revision check, and a removal
     deprecated one release ahead. A changed policy value (§7.7) keeps
     `REVISION` and `EMBED_API_REVISION`: it is a semantics change with a
     §12 row, not a break.
2. **Feature-detect with `capabilities`** (page tier) and with
   `capabilities().requests` (worker tier). Never compare versions or
   commits. `api.version === 1` has existed since 47f50e8 with only
   `capabilities.editorRpc`, so a version check would assume methods that page
   does not have.
3. **Plain data across the boundary.** Every event payload and method result
   is JSON (structured-clone-safe).
4. **The embedder never needs the DOM.** Labels are prose for humans and are
   not API. Every fact an embedder scraped before has a structured equivalent.
5. **Same-origin only in v1.** Lean source is script execution on the QED64
   origin: widget modules run in the same-origin InfoView iframe.
6. **A release** is one `main` commit that the user tagged and deployed. Its
   page and its worker scripts are served together.
   - Until tags exist, consumers pin pushed commit SHAs (full 40 hex).
   - The two-release rule in §7.7 counts releases, not commits.

---

## 2. The page API: `globalThis.qed64.api`

### 2.1 Discovery

`globalThis.qed64.api` is defined **synchronously at module start**, before
the relay, the editor or any network request.
- It is frozen: `Object.isFrozen(api) && Object.isFrozen(api.capabilities)`.
- Its methods work at any time. Those that need the editor or the relay wait
  for them (`whenReady`) or say so (`status()`).

At the same moment, **once per page document and before the boot document is
read** (§3.1), the page dispatches:
- `new CustomEvent("qed64:api", {detail: api})` on its own `window`;
- when framed by a same-origin parent,
  `new CustomEvent("qed64:frame-api", {detail: {api, frame}})` on
  `window.parent`, where `frame === iframe.contentWindow`.

"The relay exists" is `whenReady()` or `status().relay`. Neither
`!!window.qed64` nor `typeof qed64.api.status === "function"` tells you
anything, because both are true at module start. An embedder's own InfoView
message rewriting must stand down on `capabilities.editorRpc` (and on
`capabilities.widgetSourceCache` for widget-source coalescing).

```ts
interface Qed64ApiV1 {
  readonly version: 1;
  readonly revision: string;                 // "1.0.0": semver of this API
  readonly capabilities: Readonly<Capabilities>;
  build(): BuildInfo | null;                 // null until the runtime manifest loaded

  status(): ApiStatus;                       // synchronous, never throws, valid before boot
  whenReady(): Promise<ApiStatus>;           // editor mounted + relay bound (not "elaborated")
  settled(opts?: { version?: number; afterSession?: string; timeoutMs?: number }): Promise<ApiStatus>;

  on<E extends EventName>(type: E, fn: (payload: Events[E]) => void): () => void; // returns unsubscribe
  off<E extends EventName>(type: E, fn: (payload: Events[E]) => void): void;

  getDocument(): { uri: string; version: number | null; text: string } | null;
  setDocument(text: string, opts?: { cursor?: Cursor; focus?: boolean; undoable?: boolean }): Promise<{ version: number | null; unchanged: boolean }>;
  getCursor(): Cursor | null;
  setCursor(cursor: Cursor, opts?: { focus?: boolean; reveal?: boolean }): boolean;
  focus(): boolean;                          // focus the editor without moving the cursor
  restart(opts?: { snapshots?: string[]; initialBytes?: number }): { accepted: boolean; fromSession: string | null };
  acceptOffer(kind?: "exactImports"): boolean;
}

type Cursor = { lineNumber: number; column: number }; // 1-based; columns in UTF-16 code units (Monaco)

interface Capabilities {
  editorRpc: boolean;          // the InfoView's editor RPC is native (abortSignal, applyEdit, insertText, showDocument) — HARDENING #56
  widgetSourceCache: boolean;  // Lean.Widget.getWidgetSource coalesced by hash per session (§2.5)
  documents: boolean;          // getDocument / setDocument / getCursor / setCursor / focus
  events: boolean;             // on / off and §2.4
  restart: boolean;            // restart()
  embedMode: boolean;          // ?embed=1 (§3)
  snapshotRoots: boolean;      // overlay indexes may declare roots; the page boots and widens by itself (§8)
  liveness: boolean;           // status().liveness and the liveness event
  memory: boolean;             // ?memory=, restart({initialBytes}), status().memory
  offers: boolean;             // status().offer, the offer event, acceptOffer(); false on the stock page since D1 (it offers nothing)
  postMessage: boolean;        // false in v1 (§5)
}

interface BuildInfo { buildId: string; leanVersion: string; sourceRevision: string | null; shell: string | null }
```

### 2.2 `ApiStatus`, the stable projection

```ts
interface ApiStatus {
  phase: "booting" | "starting" | "elaborating" | "ready" | "headerRefused" | "dead" | "halted";
  relay: "serving" | "rebooting" | "halted";
  rebootReason: null | "boot" | "crash" | "heartbeat" | "wedged" | "user" | "bootFailed";
  session: string | null;             // opaque id of the current Lean session
  version: number | null;             // document version the checker last received
  header: { mode: "exact" | "covered" | "refused"; missing: string[]; moduleCount: number } | null;
  collision: { names: string[]; version: number | null } | null;
  lastDeath: DeathInfo | null;
  boot: { stage: BootStage; label: string; done: boolean; failed: boolean; message: string | null;
          overlay: boolean };         // overlay: the page's own boot card is visible
  snapshots: string[] | null;         // the environments the current session loaded, e.g. ["init", "mathlib"]
  liveness: LivenessInfo | null;      // null until the session's loop is open
  memory: { initialBytes: number | null; currentBytes: number | null; maximumBytes: number | null } | null;
  offer: { kind: "exactImports"; label: string } | null;
}

interface DeathInfo {
  kind: "crash" | "exit" | "abort" | "wedged" | "heartbeat" | "bootFailed" | "other";
  reason: string;                     // the raw relay reason, verbatim
  message: string;
  cause: FailureCause | null;         // §7.2; null = no evidence
  seq: number;                        // this page's death count: identity that survives copies
  session: string;                    // the session that died
  exitCode: number | null;
}

interface LivenessInfo {              // the worker's liveness machine (HARDENING #52), projected
  stalled: boolean;                   // a probe is unanswered past wedgeAfterMs; death follows graceMs later
  lastAnswerAgoMs: number | null;     // since this session's Lean side last answered a liveness probe; null until it has
  lastFrameAgoMs: number | null;      // since this session's Lean side last sent any frame (QED64's own frames excluded); null until its first
  probeAfterMs: number; wedgeAfterMs: number; graceMs: number; // the worker's timings: 6000, 12000, 4000
}
```

- **`ready`** means "this document version is fully elaborated": phase
  `ready` or `headerRefused` while the relay is `serving`.
- **Superseded statuses are never reported.** A status of a session the page
  has already replaced inside the same turn is dropped. The page's self-widen
  of §8 restarts the session from inside the status sink, so a
  `headerRefused` that is about to be widened never reaches `status`,
  `ready` or `settled`.

### 2.3 Methods

* **`setDocument(text, opts)`**
  * Before the page has read its boot document (§3.1), the text **becomes**
    the boot document. It outranks `#code=`. It is a boot input: it decides
    which environment boots. The promise resolves once the page is up.
  * After that, it replaces the editor's text. `undoable: true` (the default)
    pushes one undo step; `false` uses `setValue`. It resolves with
    `{version, unchanged: false}` once the relay has forwarded the editor's
    text as of this edit or a later one: the first didOpen/didChange whose
    version reaches the editor's version id after the edit.
  * The LSP client syncs full text and coalesces: an edit only queues the
    document, and one didChange carries the text current at flush time (250
    ms after the last edit, or before the next request). A text replaced
    inside that window (a second `setDocument`, a keystroke, an InfoView
    edit) is never forwarded on its own; its promise still resolves, with
    the version of the forward that carried the later text, and
    `getDocument()` and the `document` event show that text. Nothing
    rejects for being superseded.
  * Identical text (compared with the editor's buffer) sends nothing and
    resolves with `unchanged: true`: at once when the relay has already
    forwarded that text, otherwise when the earlier edit's pending forward
    goes out, with that forward's version.
  * Line endings are compared in the model's terms: Monaco stores one EOL,
    so CRLF or a lone CR in `text` is normalized.
* **Before the page is up** (the relay bound and the editor mounted, which
  is what `whenReady` waits for), `whenReady`, `settled` and a pre-boot
  `setDocument` reject with `{code: "BOOT_FAILED"}` when the boot fails (a
  refused parameter, a missing index, the editor failing to start), whether
  they were called before the failure or after it.
* **`settled({version, afterSession, timeoutMs})`**
  * Resolves with the status once the phase is `ready` or `headerRefused` at a
    document version `>= version`. The default `version` is the current
    document's version; before the first didOpen, it is the boot document's
    first verdict.
  * With `afterSession`, it resolves only on a different (replacement)
    session.
  * It keeps waiting through reboots.
  * It resolves with its own `ApiStatus` (what `status()` returns at that
    moment), never the `status` event's payload; a status a `status`
    listener superseded by restarting the session does not settle it.
  * The version it resolves with may never reach the checker: the session
    coalesces full-text changes (§7.8) and forwards the newest. Wait for a
    verdict with `settled({version})`, which accepts any later version.
  * Called while the relay is halted, it rejects `HALTED` at once.
  * Each check runs a microtask after the status that triggered it (and
    after the call), so a restart made by any listener of that status, or
    later in the same turn, supersedes it.
  * It rejects with `Error & {code: "HALTED"}` when the crash-loop breaker
    trips or the relay pauses for a stack overflow (§7.2; tell them apart by
    `status().lastDeath.cause.code`), and with `{code: "TIMEOUT"}` after
    `timeoutMs`.
* **`restart({snapshots, initialBytes})`**
  * With no `snapshots`, it reuses **the current session's boot inputs** under
    the relay's own rule: the remembered restart options (a self-widen's
    snapshots, a commit) while the import lines still match, otherwise the
    snapshot list the session loaded.
  * `initialBytes` is normalized: rounded to 256 MiB and clamped to
    [1, 6] GiB. It sticks for every later session (crash reboots, widens,
    header changes) until the next explicit `restart()`, which resets it to
    the page default (`?memory=`, else the index policy).
  * A commit is never larger than the largest reservation the device will
    try: the page and the worker both clamp it to the reservation ladder.
    `status().memory.initialBytes` is the commit the worker actually made
    once the session has booted (so it never exceeds `maximumBytes`); before
    boot it is the request, clamped to the ladder. `currentBytes` and `maximumBytes`
    are the current session's meter readings: null after a session change
    until its first reading.
    The page requests one when the relay enters `ready`, so it arrives one
    worker round-trip later: a `ready` listener or a `settled()` continuation
    that reads `status()` synchronously still sees the previous value (read it
    on a later turn).
  * On a halted relay, `restart()` with no arguments re-arms it on the
    default session, as an edit would.
  * It returns `{accepted: false}` while a boot is in flight.
  * It throws `TypeError` for a snapshot name the served index lacks, and
    (since 2026-12-01, HARDENING #100) for an opt-in entry (§8 "Opt-in
    entries") other than this load's library: the entry the visitor chose in
    the plain page's settings, which this load boots. Under `?embed=1` the
    page has no library, so every opt-in name throws. Without `snapshots`,
    `restart()` reuses the current session's list as above, the library
    included. The page API's `API_REVISION` stays `1.0.0`: no served index
    declared an opt-in entry before this rule, so no existing call changes.
* **`setCursor`** clamps the line to `[1, lineCount]` and the column to
  `[1, lineLength + 1]`. It returns false only before the editor mounts.
* **`acceptOffer()`** runs the page's current offer as its button would. It
  returns false when nothing is offered, always on a page whose
  `capabilities.offers` is false (the stock page since D1).

### 2.4 Events

Listeners are called synchronously, each in its own `try/catch`. Payloads are
fresh plain objects: copies of the page's state and of the LSP message, so
editing one in place changes neither what the editor receives nor
`status()`. All listeners of one event share its payload.

| Event | Payload | When |
|-------|---------|------|
| `status` | `ApiStatus` | every relay status change (superseded ones excepted) |
| `boot` | `{stage, phase, subject, label, loaded, total, unit, done, failed, message, error}` | every boot step: the first boot, every reboot, widen and restart, the snapshot prefetch included (§7.1) |
| `ready` | `{session, version, refused, header}` | once per (session, version), at a final verdict |
| `document` | `{uri, version, length, text}` | every didOpen/didChange the relay forwards. This is the persistence hook in embed mode. The checker sees the newest of these; a text replaced inside the session's coalescing window (§7.8) never reaches it, so wait per version with `settled({version})` (which accepts a later one), never for a verdict at that exact version. |
| `diagnostics` | `{uri, version, diagnostics, origin: "lean" \| "qed64"}` | every `publishDiagnostics` the editor receives. `qed64` = the page's own notes. A `lean` error may end in QED64's stack-limit note (§7.10). |
| `fileProgress` | `{uri, version, processing}` | `$/lean/fileProgress`, coalesced to at most one per 100 ms on a timer (rAF does not run in hidden frames), and flushed before the next `status` |
| `death` | `{session, kind, reason, message, cause, seq, exitCode, willReboot, halted}` | a session died (once per session); `cause.kind` `"stale"`: the site was updated under the page, offer a reload (§7.2) |
| `reboot` | `{reason, fromSession, toSession}` | the relay replaced the session |
| `liveness` | `{session, kind: "answered" \| "stall" \| "resumed" \| "rescue"}` | each step of the worker's liveness counters (`rescue` is no longer emitted since 2026-11: the worker stopped counting rescues, R7a; the kind stays in the type) |
| `offer` | `{kind, label} \| null` | the page's offer appears or is withdrawn (never on the stock page since D1) |

### 2.5 Widget sources

Every rendered user widget fetches its JS module by hash
(`Lean.Widget.getWidgetSource`). The page coalesces these requests:
- The first request for a hash goes to the worker; later ones wait for its
  reply.
- A result is cached for the session that produced it. A new session starts
  empty.
- An error reply releases every waiter with it. The one exception is a
  cancellation of the leader alone, which promotes the next waiter.
- A waiter's own `$/cancelRequest` is answered `RequestCancelled` locally.

Since HARDENING #56 the InfoView's RPC crosses the iframe as
`startClientRequest`/`awaitClientRequest`/`cancelClientRequest`, not
`sendClientRequest`. An embedder bridge that matched the old names silently
stops matching.

---

## 3. Embed mode: `?embed=1`

In embed mode the page:
1. **does not read or write `localStorage["qed64.buffer"]`** (the embedder
   owns persistence through the `document` event and `setDocument`);
2. hides the examples menu and the plain page's own controls (the bar's
   `#pageactions`: Open…, Download, Copy link; the curated-Mathlib note
   `#mathlibnote` beside the pill; the library chip `#librarybtn` after
   Copy link, its dialog `#librarydialog`, the library note `#librarynote`
   under the bar and the boot card's `#bootcurated` (HARDENING #100); the
   boot card's `#bootshow`: Show the editor while Lean loads; the splitter
   `#splitter` between the editor and the InfoView, so the editor keeps
   55 % of the row). They are in the markup, never rendered, and none of
   their listeners is installed: no `#fileinput`, and Ctrl/Cmd+S and
   Ctrl/Cmd+O reach the frame as before;
3. never reads or writes the library choice or its records (§9), and never
   applies one: a frame boots the default library, Mathlib Essentials (the
   index's `mathlib`; README "Which Mathlib"), the served index's opt-in
   entries are never offered, and `restart()` refuses their names (§2.3).

### 3.1 The boot document (both modes)

The first match in this list wins:
1. a `setDocument` call made before the boot document is read;
2. `#code=<encodeURIComponent(text)>` or `#codez=<LZ-string>` in the fragment
   (lean4web's two spellings; `codez` is its default writer,
   `compressToBase64(text)` with the `=` padding stripped, padding tolerated,
   percent-encoded or raw (live.lean-lang.org's address bar writes `%2B` and
   `%2F`; the Zulip bot writes raw), the URI-safe alphabet recognised by a
   `-` or `$`; `code` outranks `codez`;
   at most 2 MiB of text), **only when the page is framed by a same-origin
   parent**.
   - A boot document is code. Lean source can define a widget module whose
     JS runs in the same-origin InfoView iframe with no click.
   - So a top-level link (anyone can send one) never supplies it. On the
     plain page the fragment is a **share link** instead (HARDENING #77):
     the page boots exactly as it would without it and shows a panel
     (`#sharedlink`, from module start, centered over the page and the boot
     card, the rest dimmed, and still there after the boot) with
     the decoded text (first 12 lines; "show all" expands), its size, the
     note that opening it runs Lean on it as any typed text would, a stronger
     notice when the text contains `widget_module`, `#html`, `#widget`,
     `#eval`, `IO.`, `run_cmd`, `run_elab`, `initialize` or `javascript`
     (`sharedLinkFlags` in page-api.ts: a label, not a blocker), and two
     buttons. **Open in editor** calls `setDocument(text)` (it queues until
     the editor is ready), drops the fragment, and switches persistence off
     for that page load: an edit of the visitor's still waiting in the 400 ms
     save debounce is written first, then no edit is written to
     `localStorage["qed64.buffer"]`, so the visitor's own buffer survives (a
     first visit, with nothing saved, stores nothing), and the pill says so once.
     **Dismiss** drops the fragment and nothing else. A boot that fails
     removes the panel; the fragment stays, so Reload offers it again (a
     browser that cannot run QED64, Safari or any iOS browser, gets a card
     naming desktop Chrome and Firefox). The same link pasted into a plain
     page that is already open changes only the fragment, which reloads
     nothing: the page shows the panel for it then (`hashchange`; not after
     a failed boot), one panel at a time, focused. A
     top-level `?embed=1` page still ignores the fragment and logs that it
     did.
   - A cross-origin frame cannot boot at all (no isolation).
   - In a frame it is **read once**: the page drops the fragment with
     `history.replaceState`, keeping the query, so a reload does not
     resurrect stale text. On the plain page the fragment is dropped when a
     button is clicked, so a reload before that shows the gate again (the
     link stays shareable until acted on);
3. in embed mode, a `setDocument` that arrives at most 5 s after module start
   (the wait runs in parallel with the manifest fetches), else the empty
   document; on the plain page, the stored buffer, else the default example.

Changing only `#code=` / `#codez=` on a live frame is a same-document navigation and does
**not** reboot it (on the top-level plain page it shows the share panel, §3.1 above). To switch documents use `setDocument`. To replace the
runtime (one QED64 per page), navigate the frame away first, e.g. to
`about:blank`, which also releases the old heap.

---

## 4. Boot parameters and page-tier facts

| Parameter | Meaning | Validation |
|-----------|---------|-----------|
| `embed=1` | §3 | exactly `1` |
| `#code=` | §3.1 | URI-decoded, ≤ 2 MiB |
| `#codez=` | §3.1 | LZ-string base64 (lean4web's writer; `=` padding optional; percent-decoded first; the URI-safe alphabet by its `-`/`$`), ≤ 2 MiB decoded; `#code=` outranks it |
| `snapshots=<dir>` | boot from a snapshot set served at `/<dir>/index.json` on **this origin** | `^(?:snapshots/)?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, resolving on this origin |
| `profiles=<dir>` | accepted and validated, then ignored (D1: no library pack is read) | `^(?:profiles/)?…` (same rule) |
| `runtime=<buildId>` | an unpromoted runtime | `^wasm64-[0-9a-f]{16}$` |
| `memory=<GiB>` | the initial Memory64 commit of **every** session | `^(?:[1-9]\d*\|0)(?:\.\d{1,3})?$`, rounded to 256 MiB and clamped to [1, 6] GiB |
| `edithold=<n>` | the edit back-pressure's threshold for **every** session (§7.8): full-text changes are held while fewer than `n` preallocated Workers are free; `0` disables the hold | `^(?:0\|[1-9]\d?)$`, at most 24; maps to `ResidentHost.editBackPressure.minFreeWorkers` |

Refusals:
- A refused value is a **boot failure that names the parameter**: a `boot`
  event `{stage: "failed", message: "refused ?snapshots=…", error}`.
- An overlay index that is missing, malformed or off-origin is also a named
  failure, with cause `{kind: "missing" | "network" | "corrupt" | "other",
  stage: "manifests", subject: "<dir>"}`. It is never a silent "no snapshots".

Page-tier facts (stable, for preflights and deploy tools):
- **The snapshot index.** Schema `qed64.snapshot-index/v1`. Each entry
  carries `name`, `url`, `digest` (`sha256:` of the served bytes), `bytes`
  (raw), `transfer`, `imports`, `runtime` (the buildId that baked it), and
  optionally `roots`, `label`, `initialBytes`, `maximumBytes` and `optIn`
  (§8). Entry URLs must resolve on the page's origin. Any other entry key
  (`bake-snapshot --entry-fields`) is ignored by the page. The writer's
  rules: docs/SNAPSHOT-INDEX.md.
- **Re-rooting.** Under `?snapshots=<dir>`, an entry URL starting with
  `/snapshots/` is re-rooted to `/<dir>/`.
- **The runtime manifest.** `/runtime/runtime-manifest.<buildId>.json`
  (immutable, fetched first by a shell built for that buildId) and
  `/runtime/runtime-manifest.json` (mutable).
- **The per-build index copies** (HARDENING #64).
  `/snapshots/index.<buildId>.json` is the snapshot index of that runtime's
  pairing. A shell built for that buildId reads the mutable
  `/snapshots/index.json` first; only when it names another runtime (an
  upload of the next pairing ran ahead of its deploy) does it read its
  runtime's copy, used when it is an index paired with that runtime (a 404,
  HTML, a network error, a malformed body or a copy naming any other runtime
  keeps the mutable one). A paired site (the showcase's origin, lean4game's,
  a local tree) is never asked for a copy. `?snapshots=<dir>` reads only its
  own `index.json`. (No page reads the profile index's copy,
  `/snapshots/profiles-index.<buildId>.json`, since D1.) A page that reads the
  snapshot index itself gets the same rule from `loadSnapshotIndex` with
  `pairedBuildId` (§7.0): the copy is `index.<buildId>.json` in the
  directory of the index it was given.
  The option is only half of the protection: it reads a copy, and the site
  must publish one. Without it the copy request answers 404, the mutable
  index is kept and the page refuses its entries `SNAPSHOT_UNPAIRED`, as
  before. Writers: QED64's own site publishes none since 2026-11. Its two
  indexes are static assets of each deploy (docs/DEPLOY.md "Atomic
  deploys"), always paired with the shell deployed with them, so the stock
  page never asks for a copy. The copies it published before stay at its
  bucket root, frozen, while a Worker version from before is a rollback
  target. A site that uploads its indexes ahead of its deploy still needs
  copies. `bake-snapshot` writes
  `index.<buildId>.json` beside the `index.json` it upserts (same bytes;
  docs/CLI-CONTRACT.md), but that is the STAGING index, holding only the
  entries baked into that `<out>`: it suits only a site that serves its
  staging dir unmerged (uploads the baked dir as it is). A site that merges
  staged entries into its served index, keeping other names (lean4game's
  `scripts/stage-snapshots.py`), publishes a copy derived from its MERGED
  index instead: written with the merged
  index's bytes when every entry names one runtime (a mixed merge has no
  pairing to pin, so it gets none), uploaded before the mutable
  `index.json`, never overwriting another runtime's copy already
  published (stale local copies of other runtimes removed before the
  upload), and gitignored locally. A pinned page reading the bake's
  staging copy there would miss every entry not rebaked in that run.
- **`dist/` layout.**
  - `index.html`, `assets/*`, `workers/*`, `infoview/*`, and
    `qed64-build.json`;
  - `profiles/index.json` and `snapshots/index.json`, byte copies of the
    tracked indexes, are built into it (since 2026-11), so one deploy
    carries the shell and the indexes it pairs with. Every other file under
    `runtime/`, `profiles/` and `snapshots/` is served beside it, never
    built in. An embedder that serves this dist behind its own Worker and
    routes `/profiles/` and `/snapshots/` to its own store first (the
    showcase) never serves the two, and may drop them when it stages its
    assets.
- **`dist/qed64-build.json`** `{schema: "qed64.build/v1", buildId,
  leanVersion, sourceRevision, commit, dirty, shell, apiRevision,
  embedApiRevision}`.
  - `embedApiRevision`: the `qed64/embed` barrel's `EMBED_API_REVISION`
    (§7); additive, so `qed64.build/v1` readers ignore it.
  - `shell` is `"shell-" + 16 hex` of the sha256 of the dist listing. The
    listing is one `<sha256>  <path>` line per file, byte-sorted, covering
    every file except `qed64-build.json` itself.
  - That is exactly the release manifest's `shell.shellId`
    (docs/RELEASE-BUNDLE.md), which refuses a dist whose build file
    disagrees.
  - Deploy and pin tools read it instead of scraping bundles.
  - It is written last, after every other file of the build, and only by a
    build that succeeded: a failed build writes none, and a previous build's
    `dist/` keeps its own. `commit`/`dirty` are null only outside a git
    checkout.

**Security (HARDENING #57).**
- *Before.* These parameters were spliced into fetch URLs unchecked.
  `?snapshots=/attacker.example/x` is protocol-relative, so it loaded an
  environment from another origin, whose widget modules then ran in the
  same-origin InfoView iframe.
- *Now.* The parameters are validated before any fetch. The index loader,
  `prefetchRaw`, the prefetch worker and the Lean worker's `loadSnapshot` all
  refuse an off-origin URL (`SNAPSHOT_URL_REFUSED`). §11 covers what this
  means for caches written before the fix.

---

## 5. Hosting facts, and what v1.1 adds

The page tier's consumer today is the widgets showcase (§6 has the whole
picture). It builds QED64's shell from the QED64 sources it pins (`npm run
build:site` in its submodule), serves that `dist/` at its origin root, and
frames it as `/?embed=1&snapshots=snapshots/<overlay>#code=…`, driving it only
through the page API (§2) and reading `dist/qed64-build.json` (§4). A new
page-tier embedder does the same: §6.1 (b).

These hold already:
- **Cross-origin isolation.** QED64 needs `crossOriginIsolated`. The top
  document must send COOP `same-origin` and COEP `require-corp`.
  - A same-origin frame inherits `cross-origin-isolated`.
  - A cross-origin frame (v1.1) needs `allow="cross-origin-isolated"`.
  - Clipboard access needs `allow="clipboard-read; clipboard-write"`.
- **One QED64 per top-level page** (HARDENING #55).
- **Encoding and ranges.**
  - No `Content-Encoding` on runtime chunks or `.snapz`. They are hashed and
    sized as served. `.snapz` and a v2 runtime's parts
    (`org.lean-browser64.runtime/v2`) are already gzip, and the worker
    inflates them after the check. Serve them as `application/octet-stream`
    under their own names (`.part-NNN`, `.snapz`), never renamed `.gz`
    (HARDENING #19).
  - `Range` support on `.snapz` is recommended, so an interrupted first visit
    can resume.
- **Missing artifacts 404.** A missing `index.json` or manifest must 404,
  never fall back to HTML (an HTML answer is classified `missing`, §7.2).

v1.1 adds:
- a postMessage transport for cross-origin iframes. It needs a deployment
  allowlist served as `/embed-config.json`, never URL parameters;
  `frame-ancestors` and `Cross-Origin-Resource-Policy: cross-origin` on the
  HTML shell only; and a statement that cross-site frames get partitioned
  storage (a separate ~460 MB first visit);
- `layout=split|stack|auto` and an embed `escape` key event (`#codez=`
  landed with HARDENING #77).

---

## 6. The library: the `qed64` npm package

The three consumers hold QED64 in these ways (checked 2026-10-06 in their
repositories, lean4game's cells again on 2026-11-01, and the proof sheets'
cells on 2026-11-01 at `website-v4.35` 5468694):

| | lean4game (library tier) | the proof sheets (library tier) | the widgets showcase (page tier, and the tools) |
|---|---|---|---|
| holds QED64 as | an npm **git dependency** pinned by a full SHA: `"qed64": "github:FawadHa1der/QED64#<40-hex>"` in `client/package.json` (branch `wasm64-port`). npm fetches the codeload tarball, with no git or SSH needed, and honours `files`. | the same kind of **git dependency**, in `website/site/package.json`; `website/build.sh` refuses a `sources.json` QED64 commit that the lockfile does not resolve | a **git submodule**, `deps/qed64`, checked out at the pinned commit (`pins/<id>/QED64.lock.json`); a pin under test is a worktree of that submodule |
| imports | `qed64/embed` only: every runtime name it uses is in §7.0 (`tests/unit/embed-barrel.test.ts` pins the list). Its tsconfig maps `qed64/embed` to closure.json `entry`, and `scripts/stage-workers.sh` checks that mapping against the installed package. Its tests also load `lib/edit-coalescer.ts` by path (`client/src/wasm/game-translation-guard.test.ts`), an internal path (§9). | `qed64/embed`: twelve runtime names, among them `chooseSnapshots`, `importedModulesOf`, `initialBytesForEntries` and `DEFAULT_MAXIMUM_BYTES` (§7.0; `tests/unit/embed-barrel.test.ts` pins the list), under `moduleResolution: "bundler"`; and `qed64/edge`: its Cloudflare Worker is `createWorker` with its release record; its relay tests bundle `lib/lsp-relay.ts` by path (`website/site/test/stubs/qed64-embed-real.mjs`), an internal path (§9) | nothing from `qed64/embed`. Its Cloudflare Worker reuses QED64's edge code: `qed64/edge` (§6 exports, docs/DEPLOY.md "Using qed64/edge in your own Worker") was cut for it; today the Worker imports `isImmutable` from the submodule's `infra/worker.js`. |
| workers | `scripts/stage-workers.sh` copies closure.json `workers` into `client/public/workers/` (exactly that set) and compares `runtime.minKernelPatch` with its own kernel pin | `website/site/scripts/stage.mjs` copies closure.json `workers` into `public/workers/` before every dev start and build, and adds the course's Lean options to the staged `lean.worker.js` | the shell's `dist/workers/` |
| editor | its own page: lean4monaco's client, behind its translation layer, on `LspRelay.clientPort` (§7.9) | its own page: the Waterproof editor (CodeMirror) and `@leanprover/infoview`, on `LspRelay.clientPort` | QED64's own page in an iframe, `?embed=1` (§3) |
| pipeline CLIs (docs/CLI-CONTRACT.md) | `wasm/build-from-source.sh` runs bake-snapshot and snapshot-probe from `node_modules/qed64` (or `$QED64_DIR`); its trees and runtime come from the lean4-wasm64 package | `website/build.sh` runs bake-snapshot from `node_modules/qed64` (or `$QED64_DIR`); its bake fingerprint hashes that package's `pipeline/snapshot/node-runner.mjs`, so a change there means a rebake | bake-snapshot, snapshot-probe, supervised-run, preflight and olean-imports, from the submodule |
| Vite | a COOP/COEP middleware, `optimizeDeps.exclude: ["qed64"]`, `__QED64_BUILD_ID__` defined from its runtime manifest | a COOP/COEP middleware and `optimizeDeps.exclude: ["qed64"]`; its dev and preview servers serve `/runtime/` and `/snapshots/` from its build output | — (it builds QED64's own `frontend/`) |

The package:

`package.json` (pinned by `tests/unit/package-contract.test.ts`):
- `"license": "MIT"`, zero runtime dependencies, and `"sideEffects":
  ["./public/workers/memory64-probe.js"]`: every module is side-effect free
  except the probe script, which `lib/client.ts` imports for its side
  effect (§7.0). Under `"sideEffects": false` Vite drops that import, and the
  built page throws reading the probe at load.
- **No script npm treats as "prepare me".** pacote runs `npm install
  --include=dev` in a temporary clone of a git dependency whose root
  `package.json` has `workspaces`, or any of `build`, `prepare`, `prepack`,
  `preinstall`, `install` or `postinstall`. QED64's build script is therefore
  `build:all`, and CI uses `build:site`.
- `exports`:
  - `"./embed"` → `lib/index.ts` (closure.json `entry`);
  - `"./edge"` → `infra/edge-worker.js` (types `infra/edge-worker.d.ts`):
    the edge-worker library of docs/DEPLOY.md, dependency-free;
  - `"./workers/*"`;
  - `"./pipeline/*"`;
  - `"./embedding/closure.json"`;
  - `"./package.json"`.
- `files`: exactly the closure below, plus the license, README and this
  document (`npm pack --dry-run` lists them). `npm run test:consumer`
  (tests/consumer/check-consumer.mjs) proves the packed files alone resolve
  and build.

Notes for consumers:
- **Copied workers go stale on a pin bump.** A consumer that copies
  closure.json `workers` into its own public directory (lean4game's
  `scripts/stage-workers.sh`, §6.1 step 3) must re-stage them after every
  pin bump. Run the copy before every build and dev start, not once after an
  install: installing the new pin leaves the old copies in place, and a plain
  build serves them (§6.1 step 3 has a `prebuild` example). Scripts from two
  pins of different `REVISION`s are refused at run time as
  `WORKER_DEP_MISMATCH`, kind `stale`. A whole set from the previous pin is
  not refused.
- The embed closure is TypeScript source with **relative imports only** (no
  bare specifiers, no `node:`). A bundler transpiles it (Vite does; `tsc`
  needs `moduleResolution: "bundler"`).
- Node's own type stripping refuses `.ts` under `node_modules`, and the closure
  uses parameter properties. A Node test runner needs a transpile hook.
- The pipeline scripts imported through the package resolve a relative
  `--work` or `--out` against the **package root**, which is inside
  `node_modules`. Run them from a copy, or pass absolute paths. Every path a
  tool needs comes from its flag, else its variable (`QED64_LEAN_ARTIFACT`,
  `QED64_WORK`, `QED64_STAGING`, `QED64_LIB_TREE`), else exit 2
  (docs/CLI-CONTRACT.md "Path resolution"); pass them all and nothing lands in
  the package.
- `pipeline/release/fetch-artifacts.mjs` (tier 1) ships, but the tracked
  manifests it reads do not (the profile manifests are 12 MB): run it with
  `--manifests <a QED64 checkout's public/ at your pin> --out <your
  publicDir> --with-manifests` to get QED64's own served set, verified, for
  §6.1 step 4. Without `--manifests` it refuses (exit 2) before writing
  anything (docs/CLI-CONTRACT.md "fetch-artifacts"). A `qed64/embed` page
  reads no library pack: with `--only runtime,snapshots` it fetches 1.13 GB
  instead of 2.29 GB.
- **That set includes `full`, All of Mathlib: 664 MB to fetch and to host.**
  Your page loads Mathlib Essentials and never `full`, unless you pass a
  `choice` (§8, "Offer it in your own page"). If you don't offer it, leave it
  out: delete its entry from that checkout's `public/snapshots/index.json`
  (the first command under "The kill switch" in docs/DEPLOY.md, run at the
  checkout's root).
  - Do it before the fetch. Of the snapshots, the fetch then takes `init` and
    `mathlib` alone, and writes an index of those two: 0.46 GB with the
    runtime. It removes nothing, so delete a `snapshots/full.*.snapz` that an
    earlier fetch left in your public directory.
  - If you serve QED64's own page (§6.1 (b)), do it before `npm run
    build:site` too: the build copies that index into `dist/`.
- The page-API setup (`globalThis.qed64.api`, the `qed64:*` events, `#code=`,
  the buffer) lives only in site modules that are not in the package.

`embedding/closure.json` (schema `qed64.closure/v1`) lists:
- `embed`: the TS closure of `qed64/embed`, the 11 files of `lib/`:
  `index.ts` (the barrel, `entry`), `params.ts`, `failure.ts`,
  `qed64-boot.ts`, `raw-cache.ts`, `urls.ts`, `resident-session.ts`,
  `edit-coalescer.ts`, `lsp-relay.ts`, `client.ts` and `snapshots.ts`. They import only each other, plus `client.ts`'s
  side-effect import of `../public/workers/memory64-probe.js`;
- `workers`: `{path, serveAs}`. `lean.worker.js` `importScripts`
  `lsp-frames.js`, `memory64-probe.js`, `worker-constants.js` and
  `lsp-front-door.js` from its own directory, so all six ship together.
  `memory64-probe.js` is also in the embed closure's reach: `lib/client.ts`
  imports it for its side effect (it publishes `globalThis.Qed64Memory64`,
  the probe of §7.0);
- `infra`: the edge-worker library behind `qed64/edge`;
- `pipeline` and `pipelineData`;
- `runtime.minKernelPatch`: `"0032"`, the oldest kernel patch level these
  workers drive correctly. Compare it against your release.json
  `kernel.patch` (lean4-wasm64's `comparePatchIds` ordering: `NNNN`, then an
  optional lowercase suffix; QED64 pins its own in
  `toolchain/lean4-wasm64-release.json`);
- `runtime.manifestSchemas`: the runtime manifest schemas the worker reads,
  today `["org.lean-browser64.runtime/v1", "org.lean-browser64.runtime/v2"]`
  (v2: gzip runtime parts, §7.7). It refuses any other schema, or a file
  `encoding` it does not read, before it fetches a byte
  (`RUNTIME_MANIFEST_MISMATCH`, §7.2). A consumer pairing these workers with
  its own runtime compares that runtime's schema with this list at staging,
  as it compares `kernel.patch` with `runtime.minKernelPatch`: release.json
  `runtime.schema` when the record carries it, else `runtime-manifest.json`
  `schema` (absent = v1). A closure without the key reads v1 only;
- `workerProtocol`: §7.7.

### 6.1 Minimal Vite consumer

`tests/consumer/fixture/` is the runnable form of this section: `npm run
test:consumer` packs QED64, installs the tarball into a scratch consumer and
type-checks and builds the fixture with Vite against it (`main.ts`: the
capability check; `headless.ts`: the boot below; `worker.ts`: a Worker on
`qed64/edge`; `vite.config.mjs`: step 2's settings), together with the (a)
code block below, extracted verbatim from the packed `docs/EMBEDDING.md`.

**Both shapes need the same four things.**

1. **The dependency.** In `package.json`:
   `"qed64": "github:FawadHa1der/QED64#<40-hex>"` (a pushed commit: §1,
   principle 6).
   TypeScript reads the `exports` map under `"moduleResolution": "bundler"`,
   which gives `qed64/embed` its types (the closure is `.ts` source). Under
   `"node"`, add a `paths` entry from `qed64/embed` to closure.json `entry`
   (`node_modules/qed64/lib/index.ts`), as lean4game does,
   and re-check it on each bump (its `scripts/stage-workers.sh` does).
2. **Cross-origin isolation and Vite's pre-bundler.** The top document must
   be `crossOriginIsolated` (§5), in development too:

   ```js
   // vite.config.js
   const isolate = (_req, res, next) => {
     res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
     res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
     next();
   };
   export default {
     plugins: [{
       name: "cross-origin-isolation",
       configureServer: (server) => { server.middlewares.use(isolate); },
       configurePreviewServer: (server) => { server.middlewares.use(isolate); },
     }],
     optimizeDeps: { exclude: ["qed64"] },   // serve the closure as source modules, as lean4game does
     build: { target: "es2022" },   // top-level await, as in (a); every Memory64 browser has it (Vite's default target does not)
     // optional: define: { __QED64_BUILD_ID__: JSON.stringify("<runtime buildId>") } makes the boot ask for
     // /runtime/runtime-manifest.<buildId>.json first (docs/DEPLOY.md "Atomic deploys"); without it the
     // boot reads the mutable /runtime/runtime-manifest.json.
   };
   ```

   In production your host sends the same two headers on the HTML (with
   `qed64/edge`: `createWorker` does, docs/DEPLOY.md).
3. **The workers at `/workers/`, re-staged before every build.** Copy
   closure.json's `workers` (all six: `lean.worker.js` loads its siblings
   from its own directory, §6) to the `serveAs` paths. The copies in your
   public directory are generated files (gitignore them): installing a new
   pin does not refresh them, and a build serves whatever they hold.
   lean4game found exactly that: after a pin bump a plain build shipped the
   previous `lean.worker.js` beside the new library. So stage them as a step
   of every build and every dev start, not once after an install:

   ```js
   // scripts/stage-qed64-workers.mjs: the prebuild/predev step below
   import fs from "node:fs";
   import path from "node:path";
   import { createRequire } from "node:module";
   const pkg = path.dirname(createRequire(import.meta.url).resolve("qed64/package.json"));
   const closure = JSON.parse(fs.readFileSync(path.join(pkg, "embedding/closure.json"), "utf8"));
   if (closure.schema !== "qed64.closure/v1") throw new Error(`closure schema ${closure.schema}`);
   fs.rmSync("public/workers", { recursive: true, force: true });   // exactly the closure's set
   for (const { path: from, serveAs } of closure.workers) {
     if (!serveAs.startsWith("/workers/")) throw new Error(`unexpected serveAs ${serveAs}`);
     fs.mkdirSync(path.dirname(`public${serveAs}`), { recursive: true });
     fs.copyFileSync(path.join(pkg, from), `public${serveAs}`);
   }
   ```

   ```json
   {
     "scripts": {
       "stage:qed64": "node scripts/stage-qed64-workers.mjs",
       "predev": "npm run stage:qed64",
       "prebuild": "npm run stage:qed64",
       "dev": "vite",
       "build": "vite build"
     }
   }
   ```

   npm runs `prebuild` before `npm run build` and `predev` before `npm run
   dev`. A pipeline that calls `vite build` directly runs the staging script
   first itself. (These hooks belong in your package. QED64's own
   `package.json` has no `build` or `prepare` script, §6, because npm would
   then build QED64 as a git dependency.)

   The worker revision is checked at run time, so a mixed set (scripts from
   two pins, of different `REVISION`s) is refused: the session dies with
   `WORKER_DEP_MISMATCH`, cause kind `stale` (§7.2, §7.7), and the page
   should offer a reload. A whole set left from the previous pin carries one
   revision, so it is not refused. It runs, and you are serving the previous
   pin's workers under the new library, which only re-staging prevents.
   `npm run test:consumer` runs this script, from the packed copy of this
   document, over a stale set in a scratch consumer.
4. **The artifacts at `/runtime/` and `/snapshots/`,** on the page's origin
   (§4 "Page-tier facts"; an off-origin source is refused, §11): the runtime
   manifest and its chunks, the snapshot index and its `.snapz` regions,
   served without `Content-Encoding` and with `404` for anything missing
   (§5). No library pack is read since D1; the stock page alone also reads
   the two pack manifests under `/profiles/` for import completion (a
   missing one only narrows it). The snapshots are binary-paired to the
   runtime: serve them as one set (docs/DEPLOY.md "Consistency rule"). In
   development, put them in Vite's `publicDir` (and add them to
   `server.watch.ignored`; they are gigabytes); in production,
   docs/DEPLOY.md is the layout QED64 itself serves (the shell and its two
   indexes as Workers static assets, everything else in R2, behind
   `qed64/edge` on one origin).

**(a) Without the editor: drive a session headlessly.** Your code is the
language client. It boots a `ResidentSession` behind an `LspRelay` and
speaks JSON-RPC on `relay.clientPort` (§7.9). A module with top-level
`await`, so it needs step 2's `build.target`. `npm run test:consumer`
type-checks and builds this block as written (it reads it from the packed
copy of this document); `tests/consumer/fixture/headless.ts` is the same
boot inside an async function, with an `edit()`:

```ts
import { LspRelay, MEMORY64_PROBE, ResidentSession, installArtifacts, makeEditorPolicy, type StatusSink } from "qed64/embed";

if (!crossOriginIsolated || !WebAssembly.validate(MEMORY64_PROBE)) throw new Error("needs COOP/COEP and Memory64");
const ui: StatusSink = {   // progress as data (§7.1)
  busy: (label, info) => console.log("busy", label, info?.stage),
  progress: (label, info) => console.log(label, info?.loaded, info?.total),
  idle: (label) => console.log("idle", label),
};
const artifacts = await installArtifacts(ui, { overrides: "none" });   // manifest, snapshot index
const policy = makeEditorPolicy(artifacts.snapshots);                    // snapshots and memory per header
let current = "import Mathlib\n\nexample : 2 + 2 = 4 := by norm_num\n";   // what a (re)boot serves
const relay = new LspRelay(
  (opts) => new ResidentSession({ artifacts, ui, policy, headerText: current }, opts ?? {}),
  { status: (s) => console.log(s.relay, s.phase, s.lastDeath?.cause?.kind ?? "") },   // deaths, §7.2
  () => new Promise((r) => setTimeout(r, 1500)),
);
addEventListener("pagehide", () => relay.unload(), { once: true });

const port = relay.clientPort, uri = "file:///project/Probe.lean";
port.onmessage = (e) => { if (e.data.method === "textDocument/publishDiagnostics") console.log(e.data.params.diagnostics); };
port.postMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } });
port.postMessage({ jsonrpc: "2.0", method: "initialized", params: {} });
port.postMessage({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "lean4", version: 1, text: current } } });
// an edit: update `current`, then a full-text didChange (coalesced, §7.8)
```

The relay keeps the document across reboots and replays it, so the port is
the only connection you make (§7.9). A page that wants files beside the
document, or one step before the loop opens, passes `files` /
`beforeArm` in the `ResidentSession` host (§7.3).

**(b) With the editor.** Two ways:
- **QED64's own page in an iframe** (page tier). Build QED64's shell
  (`npm run build:site` in a QED64 checkout at the pinned commit; it writes
  `dist/` and `dist/qed64-build.json`), serve it at your origin root beside
  the artifacts above, and frame `/?embed=1` (§3). Drive it through
  `globalThis.qed64.api` (§2): `setDocument`, `settled`, the `boot`,
  `diagnostics` and `death` events. Same origin only in v1 (§1.5). This is
  the widgets showcase's shape. The frame always loads Mathlib Essentials.
  The same page at your `/`, without `?embed=1`, also offers All of Mathlib
  while the index it was built with lists it (§6 says how to leave it out).
- **Your own page with lean4monaco** (library tier). Boot exactly as in (a),
  then hand `relay.clientPort` to the language client instead of posting
  on it yourself. With lean4monaco, the `WorkerDirect` connection the stock
  page uses (`frontend/src/main.ts`):

  ```ts
  await leanMonaco.start({
    websocket: { $type: "WorkerDirect", worker: { postMessage() {} }, messagePort: relay.clientPort } as unknown as { url: string },
    // ...your vscode settings
  });
  ```

  lean4game does this behind a translation layer of its own
  (`GameTranslation.attachServer(relay.clientPort)`). To add QED64's note
  to Lean's stack-guard errors on this wiring, put the port pair of §7.10
  between the relay and the language client. The InfoView's static
  files (`@leanprover/infoview/dist`, lean4monaco's `webview.js`) are
  lean4monaco's to serve: copy them as QED64's `frontend/vite.config.ts`
  and lean4game's `client/vite.config.ts` do.

---

## 7. The library API: `qed64/embed`

`EMBED_API_REVISION` is the semver of this section (minor = additive; a
break is the next major, with a migration note in §12; §1). A built shell
records it as `embedApiRevision` in `dist/qed64-build.json` (beside the page
API's `apiRevision`), so a deploy or pin tool reads which library contract a
dist was built from without opening the bundle.

### 7.0 Exports

Every value export of `qed64/embed` is named below (and
`EMBED_API_REVISION` above), and the contract holds every type their
signatures use (lean4game imports `SnapshotEntry`, `Qed64Artifacts`,
`PrefetchRawResult`, `StatusSink`, `ProgressInfo`, `BootOverrides` and
`FailureCause`; the proof sheets `SnapshotEntry`, `Qed64Artifacts`,
`StatusSink` and `ProgressInfo`); one marked `@internal` is outside the
contract (§9). `tests/unit/embed-barrel.test.ts` checks the value exports and
pins the names lean4game, the proof sheets and the stock page import.

- **runtime:** `LeanSession`, `probeMemory64`, `MEMORY64_PROBE`
  (the 13 probe bytes `probeMemory64` and the worker validate; a fixed-shape
  `Uint8Array`, read-only by convention: refuse an incapable browser before
  loading anything with `WebAssembly.validate(MEMORY64_PROBE)`), and the
  types. Both come from one file, `public/workers/memory64-probe.js`: a
  classic script that publishes `globalThis.Qed64Memory64 = { MEMORY64_PROBE,
  probeMemory64, REVISION }` (frozen). `lean.worker.js` `importScripts` it
  for its capabilities report, and `lib/client.ts` imports it for its
  side effect and re-exports the two members, so a page's check is the
  worker's, byte for byte. Since `1.6.0` (§7.4): `Capabilities.cachedOnlyLoads`
  and `LeanSession.loadSnapshot`'s seventh parameter `{ stream?: boolean }`.
- **snapshots:**
  - the index: `loadSnapshotIndex` (throws, naming the fault) and
    `snapshotCacheKey`;
    ```ts
    loadSnapshotIndex(url = "/snapshots/index.json", opts?: IndexOptions): Promise<SnapshotIndex>;
    interface IndexOptions {
      allowCrossOrigin?: boolean; // default false: the index and its entry URLs must be on `origin`
      origin?: string;            // default location.origin
      pairedBuildId?: string;     // the runtime the page boots ("wasm64-" + 16 hex; anything else is ignored)
    }
    ```
    With `pairedBuildId` (HARDENING #64): the index at `url` is read as
    without it; when an entry's `runtime` names another runtime,
    `<directory of url>/index.<pairedBuildId>.json` is read with the same
    checks and returned when every one of its entries is paired with
    `pairedBuildId`. A 404, HTML, a network error, a malformed body or a
    copy that is empty, mixed or of another runtime keeps the index at
    `url`, and the boot then refuses its unpaired entries as it always did
    (`SNAPSHOT_UNPAIRED`, §7.2). A paired index, an index without `runtime`
    fields and a missing one (which still throws) cost no extra
    request; without the option nothing changes. `installArtifacts` and
    `fetchSnapshotIndexFor` pass the shell's own `__QED64_BUILD_ID__`; a
    page that reads the index itself (lean4game's game boot) passes the
    buildId of the runtime it boots (the one it pins, or its runtime
    manifest's `buildId` once resolved). lean4game's boot catches the
    off-site refusal (`SNAPSHOT_URL_REFUSED`) to raise its own coded SEC1
    refusal. The option reads a copy only where the site publishes one
    (§4);
  - the overlay helpers of §8, pure functions of an index (`base` defaults
    to `BASE_SNAPSHOTS`, `["init"]`, the entries every session loads first;
    an entry's roots are read as §8 says, so a rootless `mathlib` has the
    umbrella's):
    - `chooseSnapshots(index, modules, base?, choice?)`: the boot list for a
      header's modules, by §8's "Boots" rule: the base plus the smallest
      entry whose roots cover every module the base does not (`Init` needs
      none), else the one covering the most (ties: the smaller), else the
      base alone. It matches roots, not the order of the imports; never an
      opt-in entry (§8), except `choice` when it names a choosable one, which
      then replaces the entries it shadows;
    - `widenTarget(index, missing, loaded, headerModules?, base?, choice?)`:
      the entry §8's "Widens" rule restarts a session onto after the kernel
      refused `missing` with `loaded` loaded (the smallest entry not loaded
      that covers every missing module and every header module some entry
      claims and the base does not), or null; never an opt-in entry (§8),
      except `choice` when it names a choosable one, which then replaces the
      entries it shadows (a loaded entry's roots count whatever its flag);
    - `libraryView(index, choice?)` (since `1.6.0`):
      `{ chosen, offers, optInNames }`, §8 "Opt-in entries"; pure, and no
      entry loses its `optIn`; `index` may be null;
    - `initialBytesForEntries(index, names, base?)`: §8's "Sizes" rule: the
      largest `initialBytes` an entry among `names` declares (capped at
      6 GiB), else 2 GiB with any non-base entry, else 256 MiB; `index` may
      be null;
    - `maximumBytesForEntries(index, names)` (since `1.5.0`): §8's "Caps"
      rule as data: the largest `maximumBytes` an entry among `names`
      declares (a positive finite number; anything else counts as none),
      clamped to 16 GiB, or `undefined` when none declares one; `index` may
      be null. It is what `makeEditorPolicy`'s `maximumBytesFor` returns, and
      a session never takes it below its own ceiling;
    - `coversModule(roots, module)`: whether `module` is a root or lies
      under one on a component boundary;
    - `entryLabel(entry)`: the pill and card name: `label`, else `Mathlib`
      for `mathlib`, else the name.
- **raw cache (§7.4):** `prefetchRaw`, `isRawCached`, `removeRawRegion`,
  `isCacheKeyOf`, `sweepStaleRegions`, `SNAPSHOT_CACHE_DIR`,
  `PREFETCH_SILENCE_MS`, `isRawRegionWriting` and `removeRawPartial`.
  `prefetchRaw`'s `optIn` and `sweepStaleRegions`' `retired` are since
  `1.6.0` (§7.4).
- **boot:** `installArtifacts`, `resolveRuntimeManifest`,
  `fetchSnapshotIndexFor` and `loadSnapshotByName`.
- **parameters:** `validateBootOverrides` and `BootParamError` (`code:
  "BOOT_PARAM_REFUSED"`, `param`).
- **session:** `ResidentSession`, `ResidentPolicy`, `ResidentHost`,
  `SessionFile`, `makeEditorPolicy(index, choice?)` (the stock page's policy
  over a served index, §8; `null` gives the policy without one; `choice`: a
  choosable opt-in entry the visitor chose, §8; the commit and the ceiling
  still read `index` by name),
  `DEFAULT_MAXIMUM_BYTES` (6 GiB: the reservation ceiling, `maximumBytes`,
  that policy sets and a `ResidentSession` uses when its policy sets none; an
  index entry may raise it for the sessions that load it, §8 "Caps")
  and `importedModulesOf(headerText)` (the module each import line names,
  the first if a line names several, in order; an `import` with nothing
  after it yields nothing).
  - `ResidentPolicy`'s hooks are all optional: `snapshotsFor(headerText)`,
    `initialBytesFor(headerText, snapshots)`, `maximumBytes`, and since
    `1.5.0` `maximumBytesFor(headerText, snapshots)`: a raised ceiling for
    the snapshots the session will load, or `undefined`.
  - `maximumBytesFor` is raise-only. A session takes its value only when it
    is a positive finite number above the session's own ceiling
    (`maximumBytes`, else `DEFAULT_MAXIMUM_BYTES`), clamps it to 16 GiB, and
    otherwise ignores it. So a policy spread from `makeEditorPolicy`'s keeps
    its own `maximumBytes` as the floor. `makeEditorPolicy(index)` sets the
    hook to `maximumBytesForEntries(index, snapshots)`; `makeEditorPolicy(null)`,
    the policy without an index, has none.
  - A session whose ceiling the hook raised logs one warning when the browser
    reserves less (§8 "Caps").
  - A session whose list holds an opt-in entry checks its region and its
    worker's `cachedOnlyLoads` before its runtime boots (§7.4).
- **relay:** `LspRelay` (its contract members in §7.9: `clientPort`,
  `unload()`, `status()`, `rearm()`, `restart()`), `RelaySession`,
  `RelayStatus`, `RestartOptions` and `Death`.
- **causes (§7.2):** `failureCauseOf`, `deathCause`,
  `WORKER_SCRIPT_LOAD_FAILED` and `ENGINE_STACK_OVERFLOW` (a stale cause's
  code is the string `"WORKER_DEP_MISMATCH"`, §7.2: compare with the
  literal), and since `1.6.0` `SNAPSHOT_NOT_CACHED` and `SNAPSHOT_CACHE_BUSY`
  (§7.2, §7.4; kind `storage`: the region is gone, or held).
- **offline:** `runtimeUrls(manifest)` and `WORKER_URLS`.
- **stack limit (§7.10):** `isStackLimitDiagnostic`, `annotateStackLimit`
  and `STACK_LIMIT_NOTE` (Lean's engine-stack guard errors: recognise them,
  and append QED64's note), with the type `StackLimitDiagnostic`.
- **internal re-exports** (`/** @internal */` in the barrel):
  `LEGACY_UMBRELLA_ROOTS`, the roots the stock page gives a rootless index
  entry named `mathlib` (§8). It stays in the barrel but outside the
  contract: its contents follow the served umbrella (R1). It is also the
  editor's policy without an index, so it does not leave with D10. The
  eleven that `1.0.0-pre.5` marked left the barrel: three with D1 in
  `1.0.0-pre.10`, the other eight in `1.0.0-pre.11` (the rows are in
  `docs/history/EMBEDDING-PRE-V1.md`).

### 7.1 Structured progress

`ProgressInfo` has these fields:
- `stage`: a `BootStage`, one of `manifests | profile | runtime | memory |
  snapshot | modules | warm | files | done | failed` (`profile` and `warm`
  are not emitted since D1);
- `subject`: a snapshot name or runtime file;
- `step`: `check | download | inflate | commit | verify | read | load | init
  | write`;
- `error`: a `FailureCause`;
- the legacy `phase`, `loaded`, `total` and `unit`.

`StatusSink.busy(label, info?)`. Every call QED64 makes carries `stage`.

Units:
- `loaded`/`total` cover **the whole stage**. The runtime reports one combined
  total across `lean.js` and `lean.wasm`, in bytes as served (a v2 runtime's
  gzip parts count their wire bytes, not the decoded size); `subject` names
  the current file.
- For a snapshot, `loaded` is the bytes of the **inflated** region written so
  far and `total` is the entry's raw size.
- `step: "inflate"` means the source is a local compressed copy (no network).
- A `snapshot`/`download` call without `loaded` is `onBusyWait`'s wait for
  another tab's writer (§7.4). A call that downloads carries `loaded`, `0`
  before the first byte.

### 7.2 Failure causes and deaths

```ts
type FailureKind = "network" | "missing" | "corrupt" | "unpaired" | "oom" | "storage" | "stale" | "other";
interface FailureCause { kind: FailureKind; httpStatus?: number; stage?: BootStage; subject?: string; code?: string; message: string; line?: number }
```

| kind | meaning | e.g. |
|------|---------|------|
| `network` | the fetch was rejected, the stream was cut, the body ended before the bytes it announced, or 5xx/429 (retrying can help) | `Failed to fetch`, `HTTP 503`, `the transfer of <file> ended early: received <n> of <expected> bytes` |
| `missing` | the server does not have it: a deploy problem, so retrying cannot help | every 4xx except 408/425/429; an HTML answer where JSON or binary belongs (the workers and the index loader sniff it); `SNAPSHOT_NOT_IN_INDEX` |
| `corrupt` | it arrived in full but is wrong | chunk length or SHA-256 mismatch; a runtime chunk served with a `Content-Encoding`, refused on its response headers, before the body is read (`<label> chunk <n> was transformed by Content-Encoding: <enc>.`; `RUNTIME_FETCH_FAILED`); a gzip/DecompressionStream error of a body that arrived in full; "not a compacted-region file"; a size the index does not declare; "raw size mismatch"; `SNAPSHOT_LOAD_RESULT` (the Lean loader refused the region); `RUNTIME_MANIFEST_MISMATCH` (a runtime manifest whose `buildId` is not `wasm64-` + the first 16 hex digits of its own `files["lean.wasm"].sha256`: the runtime/v1 and v2 invariant (over the decoded `lean.wasm`) every reader may check; the page refuses it before fetching, the worker before booting; also a manifest whose `schema`, or a file's `encoding`, this worker does not read (`closure.json` `runtime.manifestSchemas`, §7.7), or a v2 manifest whose parts' `decodedBytes` break the format, refused before anything is fetched); a v2 runtime part that passed its SHA-256 but does not inflate, or inflates to another size than its `decodedBytes` (`RUNTIME_FETCH_FAILED`; not refetched: it was served as pinned) |
| `unpaired` | a snapshot baked by another runtime build | `SNAPSHOT_UNPAIRED` |
| `oom` | an allocation or reservation failed | `MEMORY_FAILED`, `could not allocate`, `Cannot enlarge memory`; a death at the heap's cap whose words begin `out of memory:` (a thread that got no memory, HARDENING #98) |
| `storage` | OPFS or quota; or a cached-only load (§7.4) that found no usable region: nothing was fetched | `QuotaExceededError`; `SNAPSHOT_NOT_CACHED` (not stored, the wrong size, no OPFS); `SNAPSHOT_CACHE_BUSY` (stored, but held past about 3 s) |
| `stale` | the site was deployed under this page: the worker scripts it loaded are of different revisions (§7.7), or a lazily imported chunk of the page's own bundle (`/assets/<name>-<hash>.js`) could not be fetched (the browser's `Failed to fetch dynamically imported module: …/assets/…`; a deploy that replaced the assets under the open page explains it, and a connection cut during that import reads the same; HARDENING #74). **Reload the page.** A lost chunk is a boot failure (`stage: "failed"`, `boot.failed`, every `settled()` waiter rejects): nothing serves until the reload. For the worker scripts, retrying in place does not help: the relay heals by itself (its replacement worker loads the new scripts, and the relay replays `initialize` and the document, so the language client never re-initializes), but it then serves under this page's older bundle, which holds only while the worker protocol changes additively | `WORKER_DEP_MISMATCH` (`code` is always the string `"WORKER_DEP_MISMATCH"`: compare with the literal) |
| `other` | the checker's own failure, with **one exception**: `code: "WORKER_SCRIPT_LOAD_FAILED"` means a worker script never ran, which looks the same offline as on a 404, so probe the link | `abort`, `wedged`, `SNAPSHOT_URL_REFUSED`, `ENGINE_STACK_OVERFLOW` |

An `unpaired` failure is decided by the page wherever it holds both facts,
the index entry's `runtime` and the runtime manifest's `buildId`: the same
cause and projection as the worker's refusal, now without the runtime
starting or a byte of the snapshot downloading (the session's Worker object
is created and disposed, but no `boot` request, `lean.wasm` fetch or
Memory64 reservation happens; `ResidentSession.start()` rejects first;
`loadSnapshotByName` returns false before fetching; an entry without
`runtime` is still the worker's to decide; HARDENING #62).

A session whose list holds an opt-in entry (§8) whose region is absent
(not stored, or another size) fails before its runtime starts and before
any download: `ResidentSession.start()` rejects with `SNAPSHOT_NOT_CACHED`
(kind `storage`, `stage: "snapshot"`, `subject` the entry), and no `boot`
request, Memory64 reservation or `.snapz` fetch happens. A region whose
lookup fails is absent, as the worker's own lookup reads it. A stored region
whose size the page cannot read at that moment is not refused there:
another tab's handle may hold it, so the worker's open decides it, with a
bounded wait while it is held (§7.4). A worker that predates cached-only
loads is refused there too, as `stale` (`WORKER_DEP_MISMATCH`), before its
runtime boots (HARDENING #100).

A boot that fails with a `network` cause is remembered by the page for 60 s
(per snapshot, in module state every session shares): the next session, the
relay's reboot, downloads each pre-open snapshot the cache lacks before it
boots its runtime, and rejects with the download's `network` cause before
any runtime exists, so a lasting cut costs the relay's three retries one
runtime, not three. A first attempt and a cached snapshot boot as before
(HARDENING #63).

A body that ends early is `network`, whatever a decoder then says about
the short input: both snapshot streams (the raw prefetch and the Lean
worker's own) count the compressed bytes against the response's
Content-Length (both also against the index entry's `transfer` when there
is none and the body is gzip) and fail a short one with "the transfer of
<file> ended early: received <n> of <expected> bytes". `corrupt` means the bytes
arrived in full and failed a check (HARDENING #63, follow-up 1).

Classification is per throw, from the error code **and** message:
`RUNTIME_FETCH_FAILED` covers a 404, a cut and a SHA mismatch alike. The page
classifies, so the same table holds against every worker version.

A lost chunk is `stale` only when its URL has an `/assets/` segment (Vite's
default `assetsDir`). A module under another path is `network`, in Chrome's
words and in Firefox's (`error loading dynamically imported module: <url>`),
unless its URL holds a word an earlier rule matches: the classifier reads the
whole message, so `/lib/gzip.js` reads `corrupt`. A 404 reads `network` too,
because its words are the same as a cut's. This `network` is the exception to
"retrying can help": the module map keeps the failure for the document, so only
a reload recovers it.

**Deaths.**
- `cause` **null or absent = no evidence**. This happens only for a bare
  worker error event (no message, after the worker said hello).
- A sibling script of another revision is `stale` with `code:
  "WORKER_DEP_MISMATCH"`: by the worker's error code, or by the refusal's
  own words ("a deploy mixed versions") on the same throw's uncaught error
  event, which can arrive first and before the hello. What to do: offer a
  reload (the stock page shows a standing "Updated — reload" button beside
  its pill; a halt before any session served gets the failure card's
  Reload).
  The relay reboots meanwhile and usually serves again; `lastDeath` clears
  at that `ready`, so keep the fact yourself (the page API's `death` event
  carries the cause, §2.4, and a boot that halts carries it as
  `boot.error`).
- A worker that never said hello, or a `WORKER_DEP_MISSING`, is
  `WORKER_SCRIPT_LOAD_FAILED`. A sibling that does not load at all is not
  `stale`: offline it looks the same as a deploy that dropped the file, and
  a reload offline would lose the page, so it means "probe the link".
- An unrecoverable error code (`RUNTIME_FETCH_FAILED`, `MEMORY_FAILED`,
  `INIT_FAILED`, `CAPABILITY_MISSING`, `WRITE_FILES_FAILED`, …) is
  classified by the table.
- An uncoded death whose words name an engine-stack overflow ("Maximum
  call stack size exceeded", "too much recursion") is `other` with `code:
  "ENGINE_STACK_OVERFLOW"` (exported as `ENGINE_STACK_OVERFLOW`): the
  worker turns a Lean thread's overflow into one death named so (HARDENING
  #72). Its `line`, when known, is the 0-based line Lean was checking (the
  first processing range, not a fatal error, of the last
  `$/lean/fileProgress`), in the coordinates of the document the relay
  forwarded: a consumer that translates its text (lean4game's offset) maps
  it back. No other cause sets `line`. The relay does not reboot it: it
  **pauses** at once (`relay: "halted"`, not counted toward the breaker,
  restart options kept). The contract:
  - **Recognize** the pause as `relay === "halted" &&
    lastDeath.cause.code === "ENGINE_STACK_OVERFLOW"`.
  - **The note**: one severity-1 diagnostic, source `QED64`, `code:
    "ENGINE_STACK_OVERFLOW"`, on `line` (else the first import line, else
    line 0): "Lean ran out of the browser's stack while checking here, so
    checking is paused. A browser gives Lean far less stack than desktop
    Lean has, so the proof may still be correct. Edit the file to check it
    again."
  - **The reply** to a request while paused: `reason: "stack limit"`
    (below). The page API's `settled()` rejects `HALTED` in the pause's
    words.
  - **Resume**: any `didChange`, `rearm()`, or the page API's `restart()`
    with no arguments (with `snapshots` or `initialBytes` it answers
    `accepted: false` while halted, as for the breaker). A `didOpen` of
    another document does not resume: a consumer that switches documents
    calls `rearm()`.
  - Lean's own stack-guard errors, with the checker alive, are not this
    pause: §7.10.
- Every other death is `other`, or `oom` when its message says so.
- A death while booting carries the boot `stage`. Booting lasts until the
  relay's `arm()` resolves, so a death during the replay and the arm carries
  `files`, the last stage.
- Every `bootFailed` death carries a cause: the step's own (runtime,
  snapshot), or one classified at the step that threw. The host's
  `files()`, `beforeArm` and an arm the worker refuses are `stage: "files"`.

The cause travels through `LeanSession.onDied(code, reason, message, facts)`,
then `ResidentSession` (which classifies), then
`RelaySession.onDied(…, cause)`.

`Death` (the relay's) is `{reason, message, seq, session, exitCode?,
cause?}`:
- `seq` is the relay's death count;
- `exitCode` is set when the worker reported one;
- the object is the **same object until the next death**, and is cleared
  when a session reports phase `ready`. It outlives its own reboot: a
  serving relay with no document never reaches `ready`, so use `seq` to
  compare across copies.

Errors the relay invents carry
`error.data.qed64 = {kind: "orphaned" | "halted" | "restart", reason}`. A
halted relay answers every request -32603 with `reason: "repeated crashes"`
(the breaker) or `reason: "stack limit"` (the stack pause: "QED64: checking
paused: Lean ran out of the browser's stack; edit the file to check it
again"). A deliberate restart (`LspRelay.restart`, whoever calls it: a
self-widen, the page API's `restart()`, an embedder) answers each in-flight
request with `kind: "restart"` and `reason: "restarting the checker"`
("restarting with exact imports" before D1, for every restart): match on
`kind`, not on the words. The message prefix `QED64:` stays as a fallback.
`LspRelay.rearm()` re-arms a halted relay without an edit; it returns false
unless the relay is halted.

### 7.3 Session files and the pre-arm hook

```ts
interface ResidentHost {
  artifacts; ui; policy?; headerText;                     // unchanged
  files?: SessionFile[] | (() => SessionFile[] | Promise<SessionFile[]>);
  beforeArm?(session: LeanSession): Promise<void>;
  busyWaitMs?: number;                                    // §7.4; default PREFETCH_SILENCE_MS
  leanOptions?: readonly string[];                        // each boot's Lean options (R3)
  editCoalesceMs?; editBackPressure?;                     // §7.8
}
type SessionFile = { path: string; text: string } | { path: string; bytes: Uint8Array };
```

Both run on **every** boot (first and reboots), after the snapshots,
immediately before the relay arms the loop. The front door
queues every frame until `lsp-arm`, so Lean never sees the document before the
files. `LeanSession.writeFiles(files)` is public. Bytes are copied, not
transferred. A throw from either is a `bootFailed` death whose cause is
classified at `stage: "files"` (a `files()` fetch that fails is `network`; an
`HTTP 404` message is `missing`). The members `ResidentSession` gained in v1
are ECMAScript-private (`#`), so a subclass can keep its own `files` or
`beforeArm` (lean4game's `GameSession`) with no TS2415 collision and no
second write.

A direct `LeanSession` user keeps `arm()` the last runtime step. Until the
loop opens, a `loadSnapshot` after it blocks the worker, and that reads as
heartbeat loss (HARDENING #78); once the loop is open, the worker refuses it
with `BAD_STATE`.

**`busyWaitMs`.** Each boot loads its snapshots through `loadSnapshotByName`,
which first prefetches the raw region with `onBusy: "wait"` (§7.4). While
ANOTHER tab holds that region's writer lock, the boot waits for it at most
`busyWaitMs` (default `PREFETCH_SILENCE_MS`, 3 min; 0 does not wait for that
writer), then re-probes the cache, and if the region is still missing the
session's Lean worker streams it itself (the heavier path the prefetch exists
to avoid, so a short bound trades memory for latency). The bound is counted
from the lock request; the other tab's progress does not extend it.
`loadSnapshotByName` takes the same option as its fifth argument
(`LoadSnapshotOptions`). The member is ECMAScript-private in
`ResidentSession`, like `files`. An opt-in entry (§8; §7.4 "Cached-only
loads") is the exception: its load neither prefetches, waits for a writer
nor streams. `ResidentSession` refuses an absent region with
`SNAPSHOT_NOT_CACHED` before its runtime starts, and a direct
`loadSnapshotByName` fails at the worker's cached-only read, so a session
never waits for another tab's download of it, whatever `busyWaitMs` says.
Wait for that download yourself before booting the entry:
`isRawRegionWriting(entry)` until it is false, then `isRawCached(entry)`;
or, on the visitor's click, `prefetchRaw(entry, { optIn: true, onBusy:
"wait", busyWaitMs })`, which waits for it and downloads only if the region
is still missing then. Give it a `busyWaitMs` longer than the download (the
stock page passes an hour): past it, the call answers `busy` and downloads
nothing. Separately, the Lean worker's own open of a finished region
retries a busy handle for about 3 s, for every entry (§7.4).

**`leanOptions`** (architecture review R3). Lean options for the resident
FileWorker, as `name=value` strings (`"autoImplicit=false"`,
`"weak.verso.code.warnLineLength=100"`).
- They are applied on every boot like `files`, never through
  `RestartOptions`, which the relay forgets when the header changes.
- The worker merges them by name over its defaults
  (`public/workers/worker-constants.js`: `server.reportDelayMs=0` for
  latency, `Elab.async=false` for HARDENING #70); yours win, and each `-D`
  appears once.
- A malformed entry or a repeated name fails the boot (`INVALID_MESSAGE`,
  before the worker fetches the runtime; a `ResidentSession` may have
  downloaded snapshots by then: HARDENING #63's pre-boot download). An
  unknown name that is not `weak.`-prefixed is Lean's own header error.
- A worker script older than the field ignores it. The session then fails as
  `stale` (offer a reload) instead of running Lean without your options;
  `ReadyInfo.argv` is the command line the worker will run.
- Code only: there is no URL parameter (HARDENING #57's class).
- `Elab.async=true` is a gated exception: record peak pthreads and pool
  growth on your heaviest content first (HARDENING #70).

### 7.4 The raw snapshot cache

```ts
function prefetchRaw(entry, opts?: { onProgress?; signal?; silenceMs?; workerUrl?; onBusy?: "wait" | "return"; busyWaitMs?; onBusyWait?; optIn? }):
  Promise<{ status: "cached" | "done" | "unavailable" | "busy" | "silent" | "aborted" | "error"; bytes?; error?: FailureCause }>;
```

- **Single-flight in the page.** Callers of one cache key share one worker.
  Each keeps its own `onProgress`, `signal`, `onBusy`, `busyWaitMs` and
  `onBusyWait`; `silenceMs` and `workerUrl` are the first caller's. An abort
  detaches only that caller; the worker is terminated when every caller has
  aborted. An already-aborted signal spawns nothing, and an abort that
  leaves no caller before the worker starts (including during the re-probe
  under the lock, or the wait below) spawns nothing. Since `1.6.0`, a new
  flight of a key starts only once this page's previous flight of it has
  ended, including its cleanup after a silence or an abort ("Silence or
  abort").
- **Across tabs.** The writer holds the Web Lock `qed64-raw:<cacheKey>` for
  its whole life. A flight first asks for it with `ifAvailable`, so `busy`
  and `onBusyWait` mean another tab really holds it (a free lock is granted
  a task later, never at once). Then, per caller: `onBusy: "return"` (the
  default) answers `busy` at once, including when it joins a flight of this
  page that is already waiting; `"wait"` calls `onBusyWait` once as it
  starts waiting, waits up to its own `busyWaitMs` (default
  `PREFETCH_SILENCE_MS`), then re-probes `.raw`. The lock request is
  withdrawn when the last waiting caller leaves. `loadSnapshotByName` uses
  `"wait"`, with `ResidentHost.busyWaitMs` (§7.3) as its `busyWaitMs`
  (never for an opt-in entry, which it does not prefetch).
- **Durable storage.** A fresh write asks `navigator.storage.persist()`
  first and never waits for the answer (HARDENING #75); Firefox may show its
  persistent-storage prompt on a site's first region download. A region found
  cached before the write, a caller the Web Lock answers `busy` (at once,
  after its `busyWaitMs`, or with its wait cut short), and a waiter that
  finds another tab's write done ask nothing; a `busy` or cached answer from
  the prefetch worker itself comes after the ask.
- **It needs the raw size.** The prefetch worker refuses a message without a
  positive `rawBytes` (the entry's `bytes`) with `error` (`corrupt`). Its
  compressed-only mode, which fetched without the redirect and HTML
  refusals, is gone.
- **The Lean worker's read.** `loadSnapshot` opens `<key>.raw` with a
  read-only sync handle (`{mode: "read-only"}`: readers share one where the
  browser knows the mode, and other browsers ignore the member). While
  another context holds the file (an older worker's exclusive handle, or a
  predecessor tab's worker mid-read until Blink terminates it, within about
  2 s), it retries for about 3 s on `NoModificationAllowedError`, or on any
  open error for a file of the expected size. It then logs
  `[boot] raw cache busy: …` and streams the `.snapz` itself. A missing
  `.raw` streams at once. This wait is independent of `busyWaitMs`, which
  bounds the wait for another tab's write.
- **A `.raw` of the wrong size** (another bake's, or a torn one) is
  discarded with one line, `[boot] raw cache discarded: <key> holds N bytes,
  the index says M; streaming the snapshot instead`, and the region is
  streamed (HARDENING #97). It is a worker log line, as `raw cache busy` is:
  the stock page prints those with `console.debug`, which Chrome shows only
  at the Verbose level.
- **Cached-only loads (since `1.6.0`, HARDENING #100).**
  `LeanSession.loadSnapshot(…, transferBytes, { stream: false })` asks the
  worker to read `<key>.raw` only. It never fetches or inflates. A miss
  fails the load, recoverably, with one of two codes, both kind `storage`:
  - `SNAPSHOT_NOT_CACHED`: no region to read. Either there is no OPFS or no
    cache key; or the region is not stored; or it is unopenable at a size
    other than the index's; or it has the wrong size (discarded first, with
    the `raw cache discarded` line ending "the load is cached-only, so it
    fails").
  - `SNAPSHOT_CACHE_BUSY`: the region is there at its size but stayed held
    (another tab's or worker's handle, or an open the browser refused) for
    about 3 s (the `raw cache busy` line, same ending). It may still be
    good: do not treat it as gone.

  `capabilities().cachedOnlyLoads` says a worker honours the option; an
  older one ignores it and streams. `ResidentSession` loads every opt-in
  entry this way, and never prefetches one, #63's pre-boot download
  included. Before its runtime boots it checks the region (failing
  `SNAPSHOT_NOT_CACHED` when there is no OPFS or the region is absent: its
  lookup fails, which the worker's own lookup reads as not stored too, or it
  has another size) and the capability (failing `stale`). A stored region it
  cannot size then is not refused, since another tab's handle may hold it:
  the worker decides it, with a bounded wait while it is held.
  `loadSnapshotByName` sends `stream: false` for an opt-in entry but checks
  no capability: check `ReadyInfo.capabilities.cachedOnlyLoads` before
  calling it for one.
- **Every write is checked (HARDENING #97).** A write whose returned count
  is not its length ends the prefetch with `error` and a `storage` cause;
  nothing is committed, and the partial is removed. Chromium keeps a private
  window's OPFS in memory and caps one file there at 2000 MiB: a write that
  crosses the cap stores the part below it and answers a bogus count
  (4294967288) instead of an error. Such a window cannot cache a larger
  region, so the Lean worker streams it. An opt-in entry is never streamed:
  its download ends there, and the stock page says that the window refused to
  store it.
- **Silence or abort.**
  1. The worker is terminated.
  2. `<key>.raw.partial` is removed (never `.raw`). The terminated worker
     can still hold it for a moment: Blink force-terminates a busy worker
     only 2 s after `terminate()`. So since `1.6.0` (HARDENING #100) a
     refused removal is retried every 100 ms for up to about 3 s, until the
     file is removed or gone (`NotFoundError`). A partial still held then
     stays until a later `prefetchRaw` of the entry (its worker removes it
     first), `removeRawPartial`, `removeRawRegion` or a sweep.
  3. `.raw` is re-probed, so a commit that beat the bail reports `done`.

  With Web Locks, the flight holds the writer's lock until these steps end:
  meanwhile `isRawRegionWriting` is true and `removeRawPartial` resolves
  false. An aborting caller resolves `aborted` at once, before these steps;
  on a silence, the callers resolve when they end. A new flight of the key
  in this page waits for them before it asks for the lock or starts a
  worker, so this page's own cleanup never makes it answer `busy` or call
  `onBusyWait`, and its worker meets the old one's handle only if that
  outlives the retries.
- **After settling,** no message or timer has any effect.
- **Load failure.** A worker that fails to load resolves `error` with
  `WORKER_LOAD_FAILED` at once.
- **Same origin only.** An off-origin `entry.url` is refused
  (`SNAPSHOT_URL_REFUSED`) before any worker starts.
- **Opt-in entries (since `1.6.0`, HARDENING #100).** `prefetchRaw`
  downloads an opt-in entry (§8) only with `optIn: true`, the visitor's
  click that named its size. Without it such an entry resolves `error`
  (`code: "SNAPSHOT_OPT_IN"`, kind `other`) before any worker starts, unless
  it is already complete (`cached`). For a background download,
  `onProgress` reports the inflated bytes written (`loaded`) of
  `entry.bytes` (`total`) every 500 ms while bytes arrive, so
  `loaded / total` is the share stored. `signal` cancels it (the caller
  resolves `aborted` at once; the last caller's abort terminates the worker
  and removes the partial, retried while the dying worker holds it, never
  `.raw`: "Silence or abort"). `onBusy: "return"` answers `busy`
  at once while another tab writes the region. `isRawRegionWriting(entry)`
  says whether any tab of this origin is writing it, or still removing the
  partial of a write that gave up (its Web Lock is held; null without Web
  Locks). `removeRawPartial(entry)` removes a left-over
  `.raw.partial` under that lock (ifAvailable), so a running download is
  never touched.
- **It only ever produces `.raw`.** It never throws.

Helpers: `isRawCached(entry)` (null when there is no OPFS),
`removeRawRegion(entry)` (resolves whether anything was removed: false when
the files were absent **or** held by another tab),
`isCacheKeyOf(fileName, index)` (for sweeping stale bakes) and
`SNAPSHOT_CACHE_DIR`.

`sweepStaleRegions(index)` is a sweep of the stale bakes of `index`'s own
entries (HARDENING #95). Cache keys name a bake's digest, so each runtime
release writes its regions under new keys, and nothing reads the old ones
again. It resolves the names it removed and never throws.
- **Removed:** every file in `SNAPSHOT_CACHE_DIR` of a name `index` lists
  whose key is not one of `index`'s: another digest of that name, whether
  raw, compressed or a partial.
- **Kept:**
  - every file of a live key, partials included;
  - a name `index` does not list;
  - a key shape it does not know;
  - a file another tab holds (skipped).
  A consumer whose entry names change between releases (the proof sheets'
  names change with every Lean version) must therefore still remove the
  names its index no longer lists itself.
- **Order:** it collects the names first and removes them after. What a
  `dir.keys()` walk yields after an entry is removed during it is
  unspecified. Current Chromium and Firefox finish such a walk, but the
  standard does not promise it (HARDENING lesson 25, #95).
- **Which index:** call it with the index your page serves, and only when
  that index is paired with the runtime you booted. Never pass an unpromoted
  `?snapshots=<dir>` index: its keys differ from the served ones by design.
  A page booted under `?snapshots=` therefore sweeps nothing.
- **`retired` (since `1.6.0`, HARDENING #100):**
  `sweepStaleRegions(index, { retired })`. A retired name that `index` does
  not list loses every key-shaped file (raw, compressed, partials; a held
  one is skipped). One it lists behaves as above. A name that is not
  `^[A-Za-z0-9][A-Za-z0-9._-]*$` is ignored. The stock page passes the
  opt-in names it stored, so an entry the index stops serving (the kill
  switch, a dropped or renamed entry) frees them at each visitor's next
  plain load.
- **Overlays on a shared origin:** every index lists `init`. So on an origin
  that also serves plain loads, a plain load removes an overlay's `init` of
  another digest, and any overlay entry that reuses a served name; the next
  overlay visit downloads it again. An overlay there should reuse the served
  `init` entry byte for byte and give its other entries names the served
  index does not use.
- **Old tabs:** a tab of an older release that is still open downloads its
  region again if it reboots.

The stock page runs it once per load, off the boot's path, with the served
index when that index is paired with its runtime.

**Integrity.**
- A region is trusted by its cache key, and the key comes from the index.
- `digest` (SHA-256 of the served compressed bytes) is **not** verified while
  streaming today; the workers check the magic and the size.
- The same-origin rule is what keeps a foreign region out. Streaming digest
  verification is planned for v1.1.

### 7.5 Offline URL list

`runtimeUrls(manifest)` returns `{manifests, chunks, workers}`:
- `manifests`: the immutable manifest, then the mutable one;
- `chunks`: every chunk URL of `lean.js` and `lean.wasm`, deduplicated, in
  order;
- `workers`: the six worker scripts (`WORKER_URLS`).

### 7.6 Installing artifacts

```ts
installArtifacts(ui, opts?: {
  overrides?: "url" | "none" | Partial<BootOverrides>;   // default "url": ?snapshots/runtime, validated (§4); ?profiles= validated, then ignored
  profiles?: "core" | "none" | string[];                 // accepted and ignored since D1: no library pack, no profile index
  runtime?: RuntimeManifest;                              // already resolved: used as is
  snapshots?: SnapshotIndex | null;                       // already resolved: used as is
});
resolveRuntimeManifest(overrides, { pinnedBuildId? }): Promise<RuntimeManifest>;
fetchSnapshotIndexFor(overrides): Promise<SnapshotIndex | null>;   // a requested overlay that fails is a named error
```

The boot's fetches, in order: the runtime manifest, the snapshot index. The runtime manifest is
the pinned buildId's `/runtime/runtime-manifest.<buildId>.json` first; a
404, a non-JSON answer or a fetch that rejects (a dead link while
`navigator.onLine` is still true, a refusing proxy) is a miss, and the
mutable `/runtime/runtime-manifest.json` decides, its own failure being the
boot's (HARDENING #65). `?runtime=` overrides both. With a pinned buildId
(`__QED64_BUILD_ID__` defined by the bundler, §6.1), a snapshot index whose
mutable path names another runtime is followed by its per-build copy
(`/snapshots/index.<buildId>.json`, §4), used when it is an index paired
with that buildId (through `loadSnapshotIndex`'s `pairedBuildId`, §7.0); a
paired index, and every index without a pinned buildId, is read from its
mutable path only, as before. A `runtime` or `snapshots`
passed in is not fetched. A page that fetches the snapshot index itself
(not through `fetchSnapshotIndexFor` or `installArtifacts`) passes
`pairedBuildId` to get the same order, and its site publishes the copy
derived from the index it serves (§4), or serves its indexes from its own
deploy, as QED64's does, which needs none. installArtifacts also removes, once
and off the boot's path, the OPFS pack store (`qed64-packs/`) and
`localStorage["qed64.opfs.byteCeiling"]` that releases before D1 wrote
(best effort; it never fails the boot).

A game page wants `{overrides: "none"}` (`profiles: "none"` is still accepted), or its own
overrides routed through `validateBootOverrides` (lean4game parses its URL
itself).

### 7.7 Workers: compatibility across deploys

- `/workers/*.js` names are stable. A new worker is a new name.
- **One revision for the five scripts.** `lean.worker.js`, `lsp-frames.js`,
  `lsp-front-door.js`, `memory64-probe.js` and `worker-constants.js` carry
  the same `REVISION`. `lean.worker.js` refuses a sibling of another
  revision (`WORKER_DEP_MISMATCH`, a death whose cause is `stale`, §7.2:
  offer a reload) instead of running mixed versions. It loads
  `lsp-frames.js`, `memory64-probe.js` and `worker-constants.js` eagerly, so
  one that is not served is `WORKER_DEP_MISSING` at script load, before the
  hello.
- **What changes the revision.** It names the interface between the
  scripts, and it changes when a pairing of two versions would misbehave.
  `memory64-probe.js` (2026-10-06, plan step A3c) left it at `"1"`: the
  probe's bytes and check moved out of `lean.worker.js` unchanged, the three
  older scripts talk to each other exactly as before, and the page sees the
  same `capabilities()` reply, messages and `PROTOCOL`. Every mix stays
  safe. An older `lean.worker.js` beside the new set never loads the probe
  and keeps its own copy. A newer one beside an older set finds no
  `memory64-probe.js` and dies `WORKER_DEP_MISSING`: a named cause, not a
  hang or a wrong answer. The page bundles its own copy of the file, so it
  never pairs with a served one. A bump here would only have refused the
  harmless pairing of a new `lean.worker.js` with an old `lsp-frames.js` or
  front door.
  The front door loads lazily, so this check catches a deploy that lands
  between the two loads. A front door that cannot be loaded at that point
  (not served, or the link dropped) is `WORKER_DEP_MISSING`, unrecoverable
  like the eager import (so `WORKER_SCRIPT_LOAD_FAILED`); after either
  refusal the worker drops every later frame and never throws an uncaught
  error the page would read as the checker's crash.
- **The Lean policy (`worker-constants.js`, 2026-11, architecture review R3)**
  holds the resident loop's default command line (`RESIDENT_ARGV`,
  `residentArgv(leanOptions)`) and the thread budget (`LEAN_WORKERS_MAX`,
  `PARKED_DEDICATED`, `leanWorkers(hc)`).
  - `lean.worker.js` and QED64's Node twins read it. A headless driver of
    yours should import it (`import "qed64/workers/worker-constants.js"`
    publishes `globalThis.Qed64WorkerConstants`), never parse
    `lean.worker.js`.
    Your driver applies the thread budget itself, as the worker does:
    `LEAN_WASM_PARKED_DEDICATED = PARKED_DEDICATED` at preRun, then
    `_lean_init_task_manager_using(leanWorkers(n))`.
  - Its arrival left `REVISION` at "1", as `memory64-probe.js` did: an older
    `lean.worker.js` never loads it, and a newer one beside an older set dies
    `WORKER_DEP_MISSING`.
  - A new or renamed export bumps `REVISION`. A changed value does not: it is
    a semantics change (the argv or thread budget your content runs under),
    listed in §12. Re-gate your content at that pin (lean4game's sweep, the
    proof sheets' chrome-check). It is not "breaking" in §1's sense: one argv
    cannot ship as v1 and v2 side by side.
  - Test Lean code of your own that elaborates tactic blocks and runs linters
    on them under the default `Elab.async=false` (HARDENING #70): lean4game's
    `Runner` (its levels' tactic checker) had its linters flag every tactic,
    so no correct proof completed on 8 of 10 games, until it set
    `set_option Elab.async true` on the `Runner` line of its worker document.
  - Messages change additively: `boot`'s `config.leanOptions` and
    `ready.argv` are new optional fields.
- **Feature flags.** `capabilities()` reports `protocolRevision` and
  `requests`, the request types the worker answers. A page detects a request
  with `requests?.includes(type)` and keeps its old path otherwise.
  Since `1.6.0` (HARDENING #100) it also reports `cachedOnlyLoads: true`:
  the worker honours `loadSnapshot`'s optional `input.stream: false`, a
  cached-only load (§7.4). A worker before it ignores that input and
  reports no field, so a page checks the field first. `REVISION` stays "1":
  the change is additive.
- **An unknown request is recoverable** (`UNSUPPORTED_REQUEST`). The request
  fails and the session lives. It used to be a death on every reboot, so an
  old tab against a new worker halted.
- **Messages change additively.** A removal is listed in
  `closure.json` → `workerProtocol.deprecated` with the release it went
  unused in, and leaves the worker one release later. Long-lived tabs are
  covered by the recoverable refusal above and by the revision check.
  Listed today: `compile` (D1, 2026-11). The library no longer sends it,
  and the worker still answers it, and still mounts a `boot`'s `packs`, for
  one more release: a tab of an older release reboots onto the new worker
  and still sends both.
- **Runtime manifest formats.** The worker reads the schemas `closure.json`
  lists under `runtime.manifestSchemas` (today v1 and v2) and refuses any
  other schema, or a file `encoding` its schema does not allow, before any
  fetch (`RUNTIME_MANIFEST_MISMATCH`, `corrupt`). v2 (the fork owns the
  format; its `formats/runtime-manifest.md` gains the v2 section with the
  first v2 release, and this is the shape it accepted on 2026-11-01): each
  file names its `encoding` (`gzip` or `identity`, a closed set) and its
  `bytes`/`sha256` are the decoded file's; each part keeps `url`, `bytes`
  and `sha256` as served and adds `decodedBytes`. Every part but the last
  decodes to exactly 16,777,216 bytes, the `decodedBytes` sum to the file's
  `bytes`, and an `identity` part's `decodedBytes` is its `bytes`; the
  worker refuses a v2 manifest that breaks these before any fetch. It
  verifies each part as served, then inflates a gzip part
  (DecompressionStream) and checks the whole file over the decoded bytes,
  so the buildId rule (§7.2) is unchanged. A worker older than this check
  has no list: on another format it downloads the parts and fails every
  boot on the whole-file size, so consumers check the list at staging (§6).
  A schema joins the list in a QED64 commit before any runtime uses it, and
  leaves it the way a request does (`workerProtocol.deprecated`).
- **A `telemetry` request may be answered after a `status` event.** The
  worker re-samples its status before replying and emits the event when
  the status changed (the pool sample included); an unchanged status emits
  nothing. The session relies on it while it holds an edit for the pool
  (§7.8); a page that only reads the reply sees no difference, and the
  status event stays the one channel for pool samples. Not a protocol
  change: no new message, field or request type.

### 7.8 Edit coalescing

`ResidentSession` forwards a full-text `didChange` to the worker at most once
per window (`ResidentHost.editCoalesceMs`, default 300 ms; 0 forwards every
frame at once). Embedders do not need their own throttle.
- The first change of a burst goes at once and opens the window. Later
  changes inside it are held, the newest replacing the held one. When the
  window ends, the held change goes and opens the next window. Each change
  carries the whole text, so Lean always sees the newest version.
- While a change is held, every other frame (requests, other notifications)
  waits behind it in arrival order and goes right after it. Nothing is
  reordered relative to the text. The cost: a frame sent during a burst
  waits up to the window. A `$/cancelRequest` never waits: one naming a
  request still queued answers that request `RequestCancelled` (-32800,
  `error.data.qed64.kind: "cancelled"`) at once, what Lean would answer,
  and the request never reaches the worker; one naming a request already
  forwarded goes at once (the request it names is already there).
- A request queued behind a change that a newer change then replaces is
  answered against the newer text, which is the client's view by then:
  editors cancel or re-issue their position-bound requests on every content
  change (hover, inlay hints, code actions, highlights, folding, symbols),
  and the InfoView keeps only its latest answer. The exceptions are the
  requests whose reply Monaco rebases by the edits made since the request,
  so a reply computed on the newer text would get the edit applied twice:
  document semantic tokens (`textDocument/semanticTokens/full`, `/full/delta`,
  `/range`) and `textDocument/completion` (Lean's option-name and error-name
  items also carry an edit range on the server's text). A queued one of
  those whose change a newer change replaces is answered `ContentModified`
  (-32801, `error.data.qed64.kind: "superseded"`) the moment that happens:
  the LSP code clients treat as "ask again" (vscode-languageclient returns
  the feature's default and logs nothing; Lean 4.34 itself does not emit it
  for an edit under a request, and the front door already answers completion
  with it). The client refetches the tokens, and the next keystroke
  re-triggers the completion.
  lean4monaco logs every error reply it receives to the console (its own
  TODO; the relay's death and restart errors already go there), so typing
  with the suggest widget open can print one such line per superseding
  change. A queued request the client cancels prints the coalescer's
  -32800 answer ("QED64: the client cancelled this request before it
  reached the checker") the same way; since the front door advertised
  signature help, these are most of the lines while typing (HARDENING #91
  has the counts).
- Every forwarded change opens the window again. A barrier (didOpen,
  didClose, a ranged change) or another document's change forwards a held
  change at once, inside the window its predecessor opened: barriers never
  wait. The change after that waits a full window. So the rate limit holds
  for a stream of changes to one document, not for a client that alternates
  documents or interleaves ranged edits.
- `didOpen`, `didClose`, a ranged or multi-part `didChange`, a replay, and a
  full-text change of another document first send the held change and its
  queue, then go (or are held) themselves.
- With nothing held, every frame goes at once.
- `dispose()` drops a held change and its queue. The relay replays its last
  full text into the replacement session and answers every request it
  forwarded that the dead session did not.
- Why: each full-text change starts a new elaboration, and Lean abandons the
  previous one only at its next cancellation check. Work that never checks
  (`IO.sleep`, a long kernel check, a blocking `#eval`) keeps its pthread, so
  a change per keystroke grows the runtime's pool past its preallocated
  Workers until V8 runs out of memory (docs/HARDENING.md #59). A client's own
  coalescing does not prevent it: vscode-languageclient holds a full-text
  change for 250 ms but flushes it before every request, and lean4monaco's
  requests (the InfoView's goals on a cursor move, inlay hints, code actions,
  semantic tokens) follow a keystroke whenever typing is slow enough for
  their debounces to fire between keys. Measured on the stock page (the
  edit-storm lane counts the frames reaching the relay): a burst at 10
  ms/char reaches it as one change and 17 requests (the delayer); at 150
  ms/char, 57 keystrokes arrive as 54 changes and about 250 requests, four
  to five per key. lean4game's client sent one change per keystroke at 25
  ms/char. Queuing those requests behind the held change, instead of
  letting them flush it, is what keeps the coalescing effective.
- The window caps bursts, not a sustained pace, and it limits the rate,
  not the number of threads. Keystrokes 150 ms apart rarely share a window,
  so at that pace nearly every change is forwarded (delayed more than
  merged), each one a new elaboration, and each keystroke's requests that
  wait on a snapshot hold threads too. Measured on the stock page before
  the back-pressure below: typing at 150 ms/char above an `#eval IO.sleep
  3000` with the InfoView open crashed the tab on every build
  (docs/HARDENING.md #59).
- **Back-pressure on the worker's pool** (`ResidentHost.editBackPressure`;
  the page maps `?edithold=<n>` onto it, §4). The session feeds the
  coalescer the pool sample of every worker status (`status.pool`:
  preallocated Workers free, pthreads alive). The pool is *pressured* while
  the last sample shows fewer than `minFreeWorkers` free (default 6 of the
  runtime's 24, so while more than 18 pthreads are alive), and for
  `pressureMemoryMs` (default 1000) after the last such sample: request
  threads live for milliseconds, so the free count flaps between 2 and 12
  inside one 100 ms interval, and a window's end that happened to see a
  drained sample would forward another elaboration. A sample that did not
  measure the pool never pressures. Samples arrive only with the worker's
  status events, and an idle worker emits none, so while a change is held
  the session asks the worker for telemetry every 250 ms (the worker then
  re-emits its status when the pool changed), and a hold that only the
  memory keeps is re-checked when the memory expires.
  - A change held when its window ends stays held while the pool is
    pressured, and the frames behind it with it. The next status showing
    the pool drained releases it at once: the newest change, then the
    queue, and a new window opens. A change arriving with no window open
    while the pool is pressured is held the same way instead of going at
    once. Newest wins during the hold as inside the window, with the same
    `ContentModified` answers for the superseded requests.
  - The hold is capped: `maxHoldMs` (default 5000) after it began the
    newest change goes regardless, and a newer change replacing the held
    one does not restart the cap. A sustained pace under sustained pressure
    therefore reaches Lean once per window plus cap, never not at all.
    Samples arrive only with the worker's status events (every server
    frame; there is no timer), so a silent worker is what the cap is for.
  - Barriers, replays and another document's change flush a hold as they
    flush a window; `dispose()` drops it. `{ minFreeWorkers: 0 }` disables
    it, and with no status observed the coalescer behaves as without it.
- **Requests in flight** (`editBackPressure.maxInFlightRequests`, default
  6). Each request Lean is handling is a task on its own dedicated thread
  while it waits for its snapshot, and a thread is a Worker: ~90 requests
  released at once above a 3 s `IO.sleep` grew the pool 24 → 64 within
  400 ms (the hold alone, HARDENING #59 addendum). So at most that many
  requests are at the worker unanswered; the next waits at the head of the
  queue and every frame behind it waits in order, and each reply admits the
  next. A full-text change never waits for a slot: it goes ahead of the
  waiting requests, which are answered against the newer text (the rule
  above, `ContentModified` for the ones Monaco rebases). A
  `$/lean/rpc/keepAlive` never waits for a slot either: Lean handles it
  synchronously, ignores one for a session it does not know, and expires an
  RPC session 30 s after its last keep-alive, so one held behind requests
  waiting out a long silent check cost the InfoView its session ("Outdated
  RPC session", -32900, when the check ended). It still waits behind a held
  change (at most the window or the hold's cap). `$/lean/rpc/release` keeps
  its place: a queued call may still use the references it frees. Barriers
  and replays flush the whole queue past the cap. `0` is no cap. Under a
  responsive checker the cap is never reached (the stock page sends four to
  five requests per keystroke, answered in milliseconds); under one that
  is not, the requests wait here instead of each on its own thread there.
- The session logs each hold, release and cap to the console
  (`[qed64] edit back-pressure: …`) and keeps a record
  (`ResidentSession.backPressure`: `holds`, `releases`, `caps`, `waits`
  (requests that waited for a slot), `cancelled`, `superseded`).
- The cost: under pressure an edit waits for the pool, up to the cap, and
  the InfoView follows when the change goes; past the cap a request waits
  for a reply to an earlier one. That trades latency for a smaller pool:
  without the hold it grew by 12-13 Workers in the first 4-7 s of typing,
  about one per keystroke at its fastest, and never shrank (R16: 24 → 36-37
  on `pagelong`, 24 → 26 with it; docs/HARDENING.md #59). Measured with the
  edit-storm lane's `pageslow` scenario, the typing above: see
  docs/HARDENING.md #59 (addendum).
- What it does not do: it keys on the pool and on the requests, not on the
  work. Threads taken before the pool was pressured run to their end, and a
  single command that spawns more threads than the pool has free is out of
  its reach. That gap is accepted: no kernel cap on live threads is coming,
  since no safe one exists (docs/HARDENING.md #55, the note of 2026-11-01).
  The worker's thread budget (#69) and synchronous elaboration (#70) limit
  the other known sources of threads. A document or an embedder that turns
  `Elab.async` back on gives up the second, and should measure its own
  thread growth.

### 7.9 The relay: the members an embedder uses

```ts
new LspRelay(makeSession: (opts?: RestartOptions) => RelaySession, sink: { status(s: RelayStatus): void }, settle: () => Promise<void>);
relay.clientPort: MessagePort;   // the language client's end of the LSP channel
relay.unload(): void;            // the synchronous teardown, from `pagehide`
relay.status(): RelayStatus;     // the projection (§7.2: lastDeath, its cause)
relay.rearm(): boolean;          // re-arm a halted relay without an edit (§7.2)
relay.restart(opts: RestartOptions): void;  // a deliberate replacement, not a death
```

- **`clientPort`** is the `MessagePort` a language client connects to: the
  editor's LSP client (lean4monaco's `WorkerDirect` `messagePort`, the stock
  page's wiring) or a translation layer in front of it (lean4game's
  `GameTranslation.attachServer(relay.clientPort)`). Every JSON-RPC message
  posted on it is a client message (the relay records `initialize`,
  `didOpen` and full-text `didChange` for its replay, then forwards it to
  the session, whose booting worker queues it; a halted relay answers a
  request itself, §7.2); every message the relay sends back (the
  worker's replies and notifications, the relay's own error replies and
  halted note) arrives on it. It is the same port for the relay's whole
  life: a reboot replaces the session behind it, never the port, so a
  client connects once. The relay creates its first session in the
  constructor, so connect right after constructing it.
- **`unload()`** disposes the live session and terminates its worker
  **inside the caller's turn**: nothing is awaited or deferred, because a
  closing document runs no later timer (`dispose()` alone terminates 250 ms
  later, and reload storms stacked dead multi-GiB heaps until the OS killed
  the renderer). Call it once, from `pagehide` (`addEventListener("pagehide",
  () => relay.unload(), { once: true })`), or when the embedder discards the
  relay for good. Nothing reboots a killed session that was serving (a
  disposed session reports no death). An `unload()` during a boot with a
  worker request pending rejects that request, though: the relay counts a
  `bootFailed` death and, unless the breaker halts, builds the replacement
  session at once, inside `pagehide`. Its boot then waits for `settle`,
  which a closing document never reaches, but your `makeSession` runs: a
  side effect there must be harmless after `pagehide` (the stock page's
  removal of its heavy marker there is final, HARDENING #100). In a page that
  stays open, that replacement does boot once `settle` has passed, so do not
  call `unload()` there while a session boots. Discard the relay afterwards
  and build a new one to check again.
- **`settle`** is the one wait the relay makes: it awaits it after
  disposing a session and before booting the replacement, on every
  `restart()`, death reboot and `rearm()` (never on the first boot, and a
  page reload is no reboot). The stock page passes 1.5 s; lean4game passes
  its own 1.5 s; the proof sheets pass 2 s. On a `restart()` of a runtime
  that is still alive, the value also decides what compiled code the new
  runtime starts with (HARDENING #71, 2026-11-05):
  - **Under about 2 s** the new runtime compiles while the old one's Workers
    are still open (they close about 2 s after an idle or busy restart, about
    4.3 s after a frozen one), and V8 hands it the old runtime's already
    optimized module. Its first check then reads like a re-check: a deep
    proof that passed before the restart passes after it.
  - **A death reboot inherits nothing, at any settle.** The dead runtime's
    Workers are gone before the settle starts, so the replacement compiles
    fresh and reads like a fresh page load. lean4game measured it after
    out-of-memory deaths at its 1.5 s settle (4 of 4 cold). A `rearm()`
    after a stack pause (§7.2) was not measured; it comes after the death and
    an edit, so it most likely reads cold too.
  - **At 2 s or more** under `Elab.async=true`, idle and busy restarts start
    from a fresh compile and read exactly like a fresh page load: a proof
    near the stack limit that passed before can fail on the first check
    after the restart, the same way every time, until the next edit.
  - **At 2 s or more** under `Elab.async=false` (the stock page's setting),
    the first check after a restart reads warm in some restarts and cold in
    others (13 of 30 warm at 2 s), so it is neither deeper nor more
    reproducible.

  | first check after a restart reads warm | 1.5 s | 2 s |
  |---|---|---|
  | `Elab.async=false` (stock page, showcase) | 20 of 20 | 13 of 30 |
  | `Elab.async=true` (proof sheets, lean4game's `Runner`) | 18 of 18 | 0 of 18 |

  Every miss is the stack guard's own error, never a wrong pass. Choose 2 s
  or more under `Elab.async=true` when the same result on every restart
  matters more than depth; keep 1.5 s for the deepest restarts. A settle
  far below 1.5 s is not measured: the wait also gives the old runtime's
  heap time to go (HARDENING #55). The measurements and their scope (one
  host, headless Chromium 151, an Init-only `decide` ladder) are in
  HARDENING #71's note of 2026-11-05.
- The relay's other fields (`state`, `session`, `lastDeath`, `doc`,
  `pending`, `stats`, `fromClient`, `toClient`, …) are internal and may
  change in any commit; read `status()` instead.

### 7.10 Lean's engine-stack guard errors

When a browser's engine stack runs low, the runtime's Lean (kernel patch
0036) does not die: it reports an error of its own on the command it was
checking, and that command was **not checked** (HARDENING #71, #92). It is
an ordinary severity-1 diagnostic, and a verdict that counts errors counts
it, as it should: the proof is not verified. Its words hold
one of two phrases, alone or nested in another error ("failed to synthesize
…", "Tactic `simp` failed with a nested error: …", `decide`'s report of a
kernel failure):
- "the WebAssembly runtime's stack is exhausted" (the elaborator: "maximum
  recursion depth has been reached: the WebAssembly runtime's stack is
  exhausted (…)");
- "the WebAssembly engine's stack is exhausted" (the kernel: "(kernel) the
  WebAssembly engine's stack is exhausted: …").

Upstream Lean has neither phrase. Lean's limits that desktop Lean has too
are other errors and do not match: maxRecDepth's "maximum recursion depth
has been reached" followed by "use `set_option maxRecDepth <num>` to
increase limit" (the same first six words, and the same
`runtime.maxRecDepth` tag), maxHeartbeats' timeout, the kernel's
"(kernel) deep recursion detected" and the interpreter's "deep recursion
was detected". Recursion that gets past the guard kills the checker
instead: that is the stack pause of §7.2.

```ts
interface StackLimitDiagnostic { severity?: number; message?: unknown; isSilent?: boolean; code?: unknown }
isStackLimitDiagnostic(d: StackLimitDiagnostic): boolean;
annotateStackLimit<D extends StackLimitDiagnostic>(diagnostics: D[]): D[];
STACK_LIMIT_NOTE: string;
```

- **`isStackLimitDiagnostic(d)`**: true for an error (`severity` 1, not
  `isSilent`) with an LSP `code` of `wasm.stackExhausted`, or whose message
  holds either phrase. Runtimes from lean-v4.35.0-0bf1fb2 (kernel patch
  0044) set the code, earlier ones do not; where it is set it decides even
  if the words change, and Monaco shows it in the hover and the F8 peek as
  `Lean 4(wasm.stackExhausted)`. The message is an LSP
  `Diagnostic`'s string, or the TaggedText (JSON) of an entry of a
  `Lean.Widget.getInteractiveDiagnostics` reply, where Lean puts the words
  inside `expr` embeds; it reads both, and classifies a reply's entry as it
  does the same diagnostic's publish. A warning or info that quotes the
  words (an `#eval` printing them) is not one; an error that quotes a
  phrase (a string literal in a type mismatch, `#guard_msgs`' expected
  text) is taken for one on any runtime while the phrases stay: a quote
  carries no code, and the words alone cannot tell a quote from the guard.
  The code adds recognition when the words change. A count is
  `diagnostics.filter(isStackLimitDiagnostic).length`.
- **`annotateStackLimit(diagnostics)`** appends `"\n\n" + STACK_LIMIT_NOTE`
  after Lean's words on each such error that does not carry it yet: a string
  gains the text, a TaggedText gains a `{text}` node at the end of its
  `append` (or a new `append` around it). Severity, range and every other
  field stay, so every error count stays and the verdict stays "error". It
  returns its input when nothing needs the note (a second call changes
  nothing), otherwise a new array, and never mutates.
- **`STACK_LIMIT_NOTE`** is QED64's explanation: the command was not
  checked, because Lean ran out of the browser's stack; this is a limit of
  running Lean in a browser, not a mistake found in the proof, and the proof
  is not verified; what helps (a long file in smaller parts, a long proof in
  helper lemmas, a deep `decide` or computation in smaller cases, desktop
  Lean or live.lean-lang.org). `lib/stack-limit.ts` holds its one wording;
  compare with the constant, not a copy of its text.

`LspRelay` forwards these errors untouched. A library consumer adds the note
where it reads messages, one call each: `params.diagnostics =
annotateStackLimit(params.diagnostics)` in its `publishDiagnostics` handler,
and `result = annotateStackLimit(result)` on a `getInteractiveDiagnostics`
reply or any other RPC result that is a diagnostic array. Or it says the
same in its own words, keyed on `isStackLimitDiagnostic`.

A consumer that hands `relay.clientPort` straight to lean4monaco (§6.1 (b))
has no such handler: it puts a `MessageChannel` between the two (a sketch,
not run by any lane):

```ts
const { port1, port2 } = new MessageChannel();
relay.clientPort.onmessage = ({ data: m }) => {
  if (m.method === "textDocument/publishDiagnostics") m.params = { ...m.params, diagnostics: annotateStackLimit(m.params.diagnostics) };
  else if (m.method === undefined && Array.isArray(m.result)) m.result = annotateStackLimit(m.result);
  port1.postMessage(m);
};
port1.onmessage = ({ data }) => relay.clientPort.postMessage(data);
// lean4monaco's WorkerDirect gets port2 as its messagePort
```

The stock page, in both modes, does both through its relay taps, before its
page API and the editor see the frame: the editor's hover and markers, the
InfoView's messages and the `diagnostics` event (origin `lean`) show Lean's
error followed by the note. At `ready`, while Lean's latest publish holds N
such errors, its pill reads "ready — N place(s) not checked (browser stack
limit)" with the note in its tooltip (labels are internal, §9), and
`#pstatus` announces that once on the plain page. `status()`, `settled()`
and the `ready` event are unchanged: `ready` says the check finished, not
that every command was verified. A page-tier embedder that compares, counts
or strips such messages imports `STACK_LIMIT_NOTE` and
`isStackLimitDiagnostic` from `qed64/embed` (in an event's message the
note is the suffix `"\n\n" + STACK_LIMIT_NOTE`, never added twice).

Not covered: a tactic that catches the guard's error and reports one of its
own (Mathlib's `ennreal_num`; Verso's `tryCatchRuntimeEx`, the proof
sheets' "Could not prove:") leaves no words or code to match.

---

## 8. Overlay environments

A snapshot index entry may declare, additively under
`qed64.snapshot-index/v1`:
- `roots: string[]`: module-name roots on a component boundary. `HasseView`
  covers `HasseView.Foo` but never `HasseView2`;
- `label`: e.g. "Mathlib + widgets";
- `initialBytes`: the initial commit when the entry is loaded;
- `maximumBytes` (since `1.5.0`, HARDENING #99): the reservation ceiling of a
  session that loads the entry. The page reads any positive finite number
  (anything else makes the index malformed, as for `initialBytes`) and clamps
  it to 16 GiB, the runtime's declared maximum. Declare a ladder rung above
  6 GiB (8, 12 or 16 GiB), and only on the heavy entry: never on the base
  (`init`), which every session loads. `bake-snapshot --maximum-bytes` writes
  it and refuses anything but whole 64 KiB pages up to 16 GiB
  (docs/SNAPSHOT-INDEX.md).
- `optIn` (since `1.6.0`, HARDENING #100): `true` makes the entry opt-in
  (below).

An entry may have **any name**. The page then:
- **Boots** the base (`init`) plus at most **one** other entry for a header:
  1. the smallest entry whose roots cover every module the base does not;
  2. failing that, the one covering the most (a mixed header still boots the
     umbrella, and the kernel names the module it cannot cover);
  3. if none covers any, the base alone.

  The kernel serves a header from one environment, and every region is a
  full-size heap allocation, so a second heavy region never helps.
- **Sizes** the commit: the largest declared `initialBytes`; else 2 GiB with
  any non-base entry; else 256 MiB. `?memory=` overrides it.
- **Caps** the reservation: the largest `maximumBytes` among the entries the
  session loads when it is above the editor's 6 GiB
  (`DEFAULT_MAXIMUM_BYTES`), else 6 GiB; never above 16 GiB. An index raises
  a ceiling, never lowers it. The ceiling follows the entries a session
  loads, whatever chose them (the header, a widen, `restart({snapshots})`, a
  reboot), so one index serves curated sessions at 6 GiB and whole Mathlib at
  8 GiB. A session whose raised ceiling the browser does not reserve in full
  (a refused reservation, or a device whose ladder stops lower) boots anyway
  on the rung it got, and logs one `[qed64] … asks for a memory ceiling of …`
  warning per boot; a ceiling that is not a rung settles on the rung below
  it, and so warns on every boot. `?memory=` and `restart({initialBytes})`
  set the commit only.
- **Widens** a running session once, when the kernel refuses its header and
  an entry not yet loaded covers **every** missing module, plus every header
  module that some entry's roots claim and the base does not serve (the
  replacement serves the whole header from one environment). For example, a
  Mathlib session gaining `import HasseView` widens to an overlay whose
  roots include both, whatever else the header imports from the umbrella's
  closure, provided the overlay claims every root the umbrella entry claims
  (`Aesop`, `Qq`, `Lean.*` are umbrella roots; see below); a module no root
  names is the kernel's to judge. It never widens when every missing module
  is Init or claimed by a loaded entry's roots: the kernel has just refuted
  that claim (a prefix being typed, a typo), and no snapshot would change the
  verdict. The decision is stateless, so a session a reboot booted without
  the entry (the header changed, then a crash) widens again.

It is **opt-in.** Without `roots`, the entry named `mathlib` serves the
umbrella roots (the stock page's list, `LEGACY_UMBRELLA_ROOTS` in
`lib/snapshots.ts`, an internal re-export, §7.0): `Mathlib`, `Batteries`,
`MIL` and `QED64` (the aliases' roots and the umbrella module), and `Lean`, `Std`,
`Aesop`, `Qq`, `Plausible` and `LeanSearchClient` (packages whose root module
is in the umbrella's closure; since 2026-11, HARDENING #82). `ProofWidgets`,
`Lake` and `ImportGraph` are not claimed: the umbrella holds some of their
modules but not their roots. No other entry serves any, and the editor's
policy without an index uses the same list. An overlay built on
`QED64.Essential` that declares `roots` and is served beside the stock entry
must claim a superset of these roots: otherwise a Mathlib session whose
header also names, say, `Aesop` never widens to it (the umbrella claims
`Aesop`, the overlay does not, so no entry is known to serve the whole
header). An index without `roots` therefore decides exactly as the editor's
policy does; the unit tests pin this parity on the stock index and drive the
page's self-widen (`frontend/src/self-widen.ts`) over the real relay.
QED64's own index declares these ten roots on `mathlib` (since 2026-11-15)
and on `full`: `pipeline/release/adopt-release.sh` and `adopt-full.sh` pass
`bake-snapshot --roots`, read from `LEGACY_UMBRELLA_ROOTS` (review D10). The
roots are claims, not membership: the kernel's header verdict stays
authoritative.

**Opt-in entries (since `1.6.0`, HARDENING #100).** `optIn: true`, written
only by `bake-snapshot --opt-in` (which needs `--roots` and refuses
`--name init`), makes the entry a library the visitor chooses. The page
never reaches it by itself. Nor does an embedder's policy: without a `choice`,
`makeEditorPolicy(index)` boots the default library, which QED64's page calls
Mathlib Essentials (the index's `mathlib`).
- **No automatic use.** `chooseSnapshots` and `widenTarget` skip every entry
  that carries the `optIn` key, whatever its value, unless it is the
  `choice` they are given. So no header, refusal or widen boots or restarts
  onto it. A loaded opt-in entry's roots still count as loaded: a refusal
  under them never widens.
- **The choice.** It names an entry with `optIn: true` and non-empty
  `roots`; anything else is no choice. Under a choice, the chosen entry
  replaces every non-base entry whose roots it covers on component
  boundaries (it shadows the curated `mathlib` under `full`): a header it
  serves boots it, and a widen reaches it. Every other decision is
  unchanged.
  - Under a choice, an overlay that also claims roots of its own is not
    shadowed. It can still win a tie by size for a header both cover, so
    serve opt-in entries only beside entries they shadow or that claim
    other roots.
  - `makeEditorPolicy(index, choice)` carries the choice into every session
    the relay builds (after a header change, a crash, a breaker re-arm).
    Restart options cannot do that: the relay forgets them when the imports
    change.
  - The commit (`initialBytes`) and the ceiling (`maximumBytes`) are read by
    name, whatever chose the list.
  - `libraryView(index, choice)` gives a page the `chosen` entry as served,
    the `offers` and the `optInNames`.
- **Cached-only loads (§7.4).** A session loads an opt-in entry only from a
  complete raw region in this browser's storage, never streamed. It reads
  `optIn` from the index it was given (`Qed64Artifacts.snapshots`), by name:
  give sessions the served index, never a view of it.
- **Downloads only on a click.** `prefetchRaw` refuses an opt-in entry
  without `optIn: true` (§7.4).
- **Strict per entry, never per index.** An `optIn` other than `true`, or
  `true` without `roots`, is not a malformed index. The entry stays opt-in
  by its key (no automatic use, cached-only, no download without `optIn`).
  It is neither offered nor chosen, and the reader warns once
  (`[qed64] <url>: entry "<name>" declares optIn … so the entry is neither
  offered nor chosen`). A later shape of the field therefore never takes a
  1.6.0 reader's index down.
- **Never on the base**, which every session loads: a cached-only base
  would refuse every boot that has not stored it. Declare `optIn`, like
  `maximumBytes`, on the heavy entry only. Its `roots` must cover every root
  of the entry it is to replace.
- **Readers before `1.6.0`** ignore the key, and an opt-in entry looks
  ordinary to them. QED64 serves one only in a deploy whose shell reads it
  (docs/DEPLOY.md, "Opt-in entries").

**Offer it in your own page.** QED64's served index already holds `full`, so
nothing needs a bake. Your page remembers the visitor's choice, and at each
load passes it on only if the download is complete in this browser (`npm run
test:consumer` type-checks this block as written):

```ts
import { isRawCached, libraryView, makeEditorPolicy, prefetchRaw, removeRawRegion, type Qed64Artifacts } from "qed64/embed";

const KEY = "my-page.library"; // a key of your own: the stock page owns qed64.*

/** At each load, after installArtifacts and before the first session: the policy to give every ResidentSession. */
export async function libraryPolicy(artifacts: Qed64Artifacts) {
  const all = libraryView(artifacts.snapshots).offers[0] ?? null; // `full`, or null: this index offers nothing
  const choice = all && localStorage.getItem(KEY) === all.name && (await isRawCached(all)) ? all.name : null;
  return { all, choice, policy: makeEditorPolicy(artifacts.snapshots, choice) }; // choice null: Mathlib Essentials
}
type Offered = NonNullable<Awaited<ReturnType<typeof libraryPolicy>>["all"]>;

/** The click on a button that names the download: `all.transfer` bytes, about 664 MB. */
export async function useAllOfMathlib(all: Offered, show: (share: number) => void): Promise<string> {
  const r = await prefetchRaw(all, {
    optIn: true, onBusy: "wait", busyWaitMs: 3_600_000,
    onProgress: ({ loaded, total }) => show(loaded / total),
  });
  if (r.status !== "cached" && r.status !== "done") return r.error?.message ?? r.status; // say so; nothing has changed
  localStorage.setItem(KEY, all.name);
  location.reload(); // the choice is the policy's, so it takes a new page
  return r.status;
}

/** Back to Mathlib Essentials. `forget` also frees the 2.2 GB this browser stores. */
export async function useMathlibEssentials(all: Offered, forget: boolean): Promise<void> {
  localStorage.removeItem(KEY);
  if (forget) await removeRawRegion(all); // only while no other tab of yours runs it
  location.reload();
}
```

- **Keep the `isRawCached` test.** A session never downloads an opt-in entry.
  Without its region (the browser evicted it, or a new release changed its
  digest) every boot ends with `SNAPSHOT_NOT_CACHED`, and so does each
  reboot, until the relay halts. With the test, such a load boots Mathlib
  Essentials, and your page can offer the download again. If a death in a
  running page has that `cause.code`, reload: the test decides again.
- **Say what it costs before the click:** the download, the 2.2 GB of
  storage, and several GB of memory per tab (README, "All of Mathlib"). Run
  it in one tab at a time.
- **Clean up at each load.** `removeRawPartial(all)` removes what a reload or
  a closed tab left of an unfinished download (§7.4). `sweepStaleRegions(index,
  { retired })` removes the regions of earlier releases. `retired` is the
  names your page has stored: the sweep otherwise keeps the region of an
  entry you stop serving in every browser that stored it (§7.4). Call it only
  when the served index is the one paired with your runtime.
- **An opt-in library of your own** works the same way, once you bake it with
  `--opt-in --roots …`. Give sessions the served index, never a view of it.

---

## 9. Internal, and the test hatch

These are internal and may change in any commit:
- every other member of `globalThis.qed64` (`relay`, `ui`, `artifacts`,
  `editor`, `status()`);
- the `qed64.buffer` key, and the library choice's (HARDENING #100): the
  localStorage keys `qed64.library`, `qed64.optInRegions` and
  `qed64.heavy.<tab>`; the sessionStorage keys `qed64.tab`,
  `qed64.library.here`, `qed64.library.carry`, `qed64.library.evicted` and
  `qed64.library.refused`; the Web Locks `qed64-heavy:<tab>` and
  `qed64-library-decide`. None of them is read, written or taken under
  `?embed=1`;
- every DOM id/class and every label string;
- `globalThis.__qed64InfoviewEditorApi`;
- every path not in `exports` / `closure.json`;
- every `qed64/embed` re-export marked `@internal` (§7.0).

Embedders may add their own listeners to the framed window (e.g. a capture
`keydown` for an F6 escape). The `__qed64*` namespace is reserved for QED64.

**`globalThis.qed64.test`** is the harnesses' hatch. It is **explicitly
unstable**, versioned only by `test.revision`, and must not be used by
product code:
- `stats()`, `rawStatus()` (with the ring/pool/liveness counters),
  `telemetry()` and `session()`;
- `lsp.on("in" | "out", fn)`;
- `lsp.request(method, params, timeoutMs = 30000)`, whose reply is swallowed
  and returned. On timeout the promise rejects and the hatch sends
  `$/cancelRequest` for its id; the late reply is still swallowed;
- `lsp.notify(method, params)`;
- `library()` (since `0.2.0`): the stock page's library choice
  (HARDENING #100), `{active, choice, offers, note, loadNote, download}`.

The worker's `self.__qed64TestExports` is its test hook, under the same
terms. Its `liveness` member holds the mailbox internals; no fault injection
(`inject`/`freeze`) or pool hook was built.

---

## 10. Migration notes

The notes for moving onto v1 (the widgets showcase's table, the Memory64 probe's
move, lean4game's list) moved to `docs/history/EMBEDDING-PRE-V1.md` on
2026-11-03, as written. It is in the repository, at the commit you pin:
`docs/history/` is not in the package's `files`. A break from `1.0.0` on carries
its migration note in §12 (§1).

---

## 11. Security notes

- **HARDENING #57 (fixed in this branch).** Off-origin snapshot and profile
  sources could be loaded through a crafted link. These are now refused,
  including when the off-origin source is reached through a redirect:
  - every boot parameter;
  - the snapshot index loader;
  - the profile loaders (index, manifests, parts; removed with the library
    packs by D1, 2026-11);
  - `prefetchRaw` and both workers.

  A boot document in the URL (`#code=` / `#codez=`) is honoured only inside
  a same-origin frame; on the plain page it opens behind a consent gate
  (§3.1, HARDENING #77).
- **Caches written before the fix.** A region fetched from another origin
  before #57 was committed under the key the hostile index named. A copied
  `name` and `digest` would persist under a genuine key, and later visits
  would load it.
  - The fix stops new poisoning but does not purge.
  - Purging (re-keying the cache namespace) costs every visitor a one-time
    re-download of about 430 MB.
  - Whether to do it is **the user's decision** and is open.
  - Streaming digest verification (v1.1) would make the key self-checking.

---

## 12. Changes from `1.0.0` on

The rows before `1.0.0`, from the draft (daf9b63) to `1.0.0-pre.11`, are in the
repository's `docs/history/EMBEDDING-PRE-V1.md`: a re-pin from an older commit
reads them there, because `docs/history/` is not in the package's `files`.

- **`qed64/embed` v1 is final (architecture review D13, option (b),
  2026-11-01):**
  - From here a minor is additive, and a break is `2.0.0` with a migration
    note in this section and no 1.x beside it (§1). Both library consumers
    pin full SHAs and compile the barrel, so a break reaches them at their
    own re-pin.
  - §1's principle 1 states the break rule per tier: the page API's
    `version: 2` ships beside v1 for one re-pin cycle (it said "at least one
    release"; QED64 has no release tags), and the workers keep §7.7's rules.
    A worker-policy value change (a Lean option or the thread budget) keeps
    `REVISION` and `EMBED_API_REVISION` and gets a dated row here (§7.7).
  - §7.0 now names every export: the seven it did not are
    `chooseSnapshots`, `widenTarget`, `initialBytesForEntries`,
    `coversModule`, `entryLabel`, `BASE_SNAPSHOTS` and
    `DEFAULT_MAXIMUM_BYTES`, each with a prose contract, and
    `importedModulesOf` (named since `1.0.0-pre.11`) gains one.
  - `LEGACY_UMBRELLA_ROOTS` is marked `@internal`: still exported, outside
    the contract, because its contents follow the served umbrella (R1). It
    stays as the editor's policy without an index (§8); no consumer imports
    it through the barrel.
  - `tests/unit/embed-barrel.test.ts` pins the proof sheets' twelve runtime
    imports beside lean4game's and the stock page's, and checks that §7
    names every export not marked `@internal`. §6 gains the proof sheets'
    column.
  - No code behaviour changes. A built shell's `dist/qed64-build.json`
    records `embedApiRevision` `1.0.0` from its next build.
  - `EMBED_API_REVISION` → `1.0.0`.
- **Gzip runtime parts: the worker reads `org.lean-browser64.runtime/v2`
  (architecture review M3, 2026-11):**
  - The kernel, which owns the format (the fork's
    `formats/runtime-manifest.md`), accepted QED64's proposed v2 shape
    verbatim on 2026-11-01. closure.json `runtime.manifestSchemas` lists v1
    and v2 (§6), and `lean.worker.js` reads both (§7.7).
  - The worker refuses before any fetch (`RUNTIME_MANIFEST_MISMATCH`,
    `corrupt`) a v2 file that names no `encoding` or one outside
    `gzip`/`identity`, a part without a positive integer `decodedBytes`, a
    part but the last that does not decode to exactly 16,777,216 bytes (or a
    last one that decodes to more), `decodedBytes` that do not sum to the
    file's `bytes`, and an `identity` part whose `decodedBytes` is not its
    `bytes`.
  - It verifies each part as served (length, SHA-256, the cache-bypassing
    retry), then inflates a gzip part through DecompressionStream to exactly
    its `decodedBytes`. A part that does not inflate, or inflates to another
    size, fails the boot `corrupt` and is not refetched (it was served as
    pinned). The whole-file check, and so the buildId rule, is over the
    decoded file.
  - Progress counts the bytes that cross the wire: the runtime stage's
    `total` is the sum of the parts' served bytes, which for v1 is the
    files' `bytes` as before (§7.1).
  - `RuntimeManifest` gains optional `schema`, a file's `encoding` and a
    chunk's `decodedBytes` (additive).
  - `pipeline/release/release-manifest.mjs` describes a v2 runtime with each
    file's `encoding` and each chunk's `decodedBytes`, only for v2: a v1
    runtime's section, and so `artifactSetId`, are byte-identical. It
    refuses a record whose `runtime.schema` (additive in
    `lean4-wasm64.release/v1`, absent = v1) is not the served manifest's.
    fetch-artifacts and verify-release read v2 too (docs/CLI-CONTRACT.md,
    contract 4).
  - Gzip bytes depend on the zlib that wrote them, so nothing in QED64
    compares served gzip parts across builds: only the decoded identity
    (each file's `sha256`, and so the buildId) is compared.
  - Nothing served changes yet: QED64 serves a v1 runtime, and the kernel
    publishes no v2 runtime before this reader is on QED64's main. A
    consumer that pairs these workers with a v2 runtime takes a worker bump,
    no rebake.
  - The worker scripts keep `REVISION` "1", and `PROTOCOL` is unchanged.
  - `EMBED_API_REVISION` → `1.1.0`.
- **The v1 contract names its types (docs, 2026-11):** `qed64/embed`'s
  contract is every value export §7.0 names and every type those exports'
  signatures use, so a breaking change to `SnapshotEntry`, `Qed64Artifacts`,
  `StatusSink` or another such type is a break like any other (§1); an
  additive one is a minor. No code change: `EMBED_API_REVISION` is unchanged.
- **A malformed runtime manifest gets its one error reply again (2026-11,
  review of the v2 reader):** a v1 chunk entry that is null (for example
  `chunks: [null]`) no longer throws in the boot's wire-byte total, which
  left the boot with no reply; it fails as before 1.1.0, with
  `RUNTIME_FETCH_FAILED`. No served manifest can reach it
  (release-manifest validates them). `EMBED_API_REVISION` and the worker
  `REVISION` are unchanged.
- **`status().pool` loses the pool-growth diagnostic's fields (2026-11,
  R7b):** the worker no longer reports `grown`, `starts` or `lifetimes`, and
  its `[pool]` log lines are gone (docs/HARDENING.md #55). The three fields
  stay declared optional on `WorkerStatus`, so v1 readers still type-check;
  `unused`, `running` and `parked` are unchanged. No API change:
  `EMBED_API_REVISION` is unchanged.
- **A replacement no longer names or waits for its predecessors (2026-11,
  HARDENING #68, R16):** a relay restart or reboot no longer waits for every
  Worker of the runtime it replaced; the tolerance of 12 applies to restarts
  as to reloads (0/24 start-up crashes with the tolerance alone; the wait
  cost 0.53-2.38 s per restart). `LeanSession` no longer sends
  `instance.predecessors`, newer workers ignore it, and an older worker reads
  the missing field as none. The `[boot] waited` line loses its "; a → b of
  them replaced by this page" suffix; its start and the " — budget spent"
  group are unchanged. No API change: `EMBED_API_REVISION` and the worker
  `REVISION` are unchanged.
- **No boot waits for stopping runtimes (2026-11, HARDENING #55, R16):** a
  runtime allocates beside whatever a reloaded or replaced runtime still has
  alive. It used to wait, for up to 6 s, while more than 12 of their Workers
  were alive. With no wait there was no crash in 20 mid-boot storms or in 16
  frozen restarts beside all 25 Workers of the old runtime; the wait cost
  228-490 ms on a mid-boot boot that waited. `LeanSession`'s boot sends
  `instance: {id}`, newer workers ignore `instance.waitMs`, and an older
  worker reads the missing field as its 6 s budget, so mixed caches still
  boot. An embedder that boots a replacement right after `dispose()` no
  longer waits either (the 2026-10-09 row, in
  `docs/history/EMBEDDING-PRE-V1.md`). The `[boot] waited` line is gone.
  The `qed64-wanted:` and `qed64-alive:` Web Locks stay, as lifetime signals
  nothing waits on. An embedding page's own heap has at least 2400 MiB of
  headroom at a 3 s reload cadence on wasm64-36d7f415 (chrome-headless-shell;
  headed not measured); a heavy page reloaded mid-boot was not measured.
  No API change: `EMBED_API_REVISION` and the worker `REVISION` are unchanged.
- **resident-probe ships (2026-11, architecture review R4 item 4):** no library
  change. The package gains one tier-1 CLI, `pipeline/snapshot/resident-probe.mjs`
  (in `files` and closure.json `pipeline`). Only its surface is tier 1
  (docs/CLI-CONTRACT.md, "Tiers"). `EMBED_API_REVISION` and the worker `REVISION`
  are unchanged.
- **A runtime chunk served with a `Content-Encoding` is `corrupt` (2026-11-02,
  lean4game's report):** the worker refuses such a chunk, on both attempts, with
  `<label> chunk <n> was transformed by Content-Encoding: <enc>.` under
  `RUNTIME_FETCH_FAILED`. `failureKindOf` read that as `network`, unless `<enc>`
  was `gzip`, whose name already matched the corrupt rule. So lean4game showed
  "The download was interrupted — waiting for the connection" with the link up,
  and the relay's reboots first downloaded any pre-open snapshot the cache lacked
  (HARDENING #63). It is now `corrupt`, for every encoding (§7.2); there is no new
  kind, and the worker is untouched. The stock page's failure card and pill do
  not change: they show the message for both kinds. Its reboots no longer show
  "preparing the <name> environment before the checker starts (the last attempt
  lost the network)". No API change: `EMBED_API_REVISION` and the worker
  `REVISION` are unchanged.
- **§10 and the rows before `1.0.0` moved to `docs/history/` (2026-11-03,
  architecture review R9a):** docs only. `docs/history/EMBEDDING-PRE-V1.md` holds
  them verbatim, §10 is a pointer, and this section starts at the `1.0.0` row.
  Seven facts the move would have taken out of the package gain a sentence:
  `status().memory` at `ready` (§2.3), the progress call of a wait for another
  tab (§7.1), a lost chunk outside `/assets/` (§7.2), `arm()` as a
  `LeanSession`'s last runtime step (§7.3), Firefox's persistent-storage prompt
  (§7.4), a headless driver's thread setup and linters under `Elab.async=false`
  (§7.7). No code change: `EMBED_API_REVISION` and the worker `REVISION` are
  unchanged.
- **A lost module outside `/assets/` on Firefox is `network` (2026-11-03):**
  Firefox's words for it, `error loading dynamically imported module: <url>`,
  read `other`, which §7.2 defines as the checker's own failure, while Chrome's
  words for the same event read `network`. `failureKindOf`, `failureCauseOf` and
  a coded `deathCause`, which goes through the table, now read `network` for both
  (§7.2). Under `/assets/` both stay `stale`. Off `/assets/`, an uncoded
  `deathCause` still reads `other` for both: that path takes only `oom` from the
  table. No API change: `EMBED_API_REVISION` and the worker `REVISION` are
  unchanged.
- **What the relay's `settle` decides (2026-11-06):** §7.9 now documents the
  `settle` argument. Besides giving the old heap time to go, it decides whether
  a restarted runtime inherits the old one's optimized wasm code, and so how a
  proof near the stack limit reads on the first check after a restart: on a
  `restart()` of a live runtime, under about 2 s it inherits; at 2 s or more
  under `Elab.async=true` every restart reads like a fresh load. A death reboot
  never inherits, because the old Workers are already gone (lean4game measured
  this after out-of-memory deaths; HARDENING #71, 2026-11-05). The stock page keeps
  1.5 s (the user's decision, 2026-11-06); the value stays each embedder's
  choice. Docs only: `EMBED_API_REVISION` and the worker `REVISION` are
  unchanged.
- **The stock page's do-now UX batch (2026-11-06, page tier; HARDENING #77's
  third follow-up, #85, #86, #87):** what a `?embed=1` frame shows or does
  differently.
  - **Restart File restarts the session** (F1.13). In both modes the
    InfoView's Restart File now calls `restart()` with no arguments (before,
    it re-checked nothing). An embedder sees a `reboot` with reason `"user"`
    that it did not ask for, and a sticky `initialBytes` from its own
    `restart()` resets to the page default, as after any explicit restart
    (§2.3).
  - **Firefox focus** (FILL-A1, #85): a click on the framed page while the
    InfoView holds the focus first focuses the page's window, so the keys
    reach the editor; the InfoView's actions do the same.
  - **`#codez=` is percent-decoded** before it is decompressed (F1.9), so a
    link copied from live.lean-lang.org's address bar (`%2B`, `%2F`) opens,
    as a boot document in a same-origin frame and behind the gate on the plain
    page; raw values are unchanged (§3.1, §4).
  - **Page-only controls stay hidden** (§3): the bar's `#pageactions` (Copy
    link) is in the markup and never shown or installed under `?embed=1`; the
    undoable example pick and the save written on leaving (#86) are plain-page
    only. A visually hidden `#pstatus` (`role="status"`) is at the end of
    `<body>` and stays empty under `?embed=1`: the embedder announces.
  - **The look stays light in a frame** (S1.2, #87): the plain page now
    follows the OS scheme, but a `?embed=1` frame keeps Visual Studio Light,
    as before, and does not follow a change: it cannot know its embedder's
    scheme (a dark OS turned the frame dark inside a light gallery; the
    widgets session's review, 2026-11-07). A scheme an embedder chooses
    belongs with v1.1's URL parameters (§5). The InfoView pane paints the
    editor theme's background. The bar and pill stay dark and the boot card
    light; the page's blue is `#4664ee` and pending boot-stage text `#6b7190`
    (A1.5). The page declares no `color-scheme`.
  - **The layout** (L1.4, L1.6, L1.7, #87): the page is a flex column, and
    `#split` no longer subtracts a fixed bar height. At 720 px wide or less
    (the frame's own width) the bar wraps and the InfoView goes below the
    editor, so a frame that narrow now stacks whoever frames it; an embedder
    that injects its own stack rule at that width can drop it (v1.1's
    `layout=`, §5, is still the planned control). A long pill label ends in an
    ellipsis instead of widening the bar. The page has a viewport meta.
  - **The editor** (I3.6, E8.3): goals in the InfoView use the editor's
    JuliaMono, not Menlo; the editor folds by indentation, computed in the
    browser (a fold gutter; no `textDocument/foldingRange` reaches Lean).
  - The page's head gains a description, `og:` tags and an inline SVG icon
    (B1.4; not visible in a frame). Every element id is unchanged.
  - No API change: `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
- **The stock page's do-soon UX batch, and two front-door capabilities
  (2026-11-07; HARDENING #88, #89, #90, #91, and the 2026-11-07 notes on #87
  and #56):** what a `?embed=1` frame shows or does differently, and, for the
  first item, every client of the front door; for the second item's halted
  note, every `LspRelay` user.
  - **Signature help and the InfoView's trace search** (E3.6, I4.13, #91;
    worker tier: the stock page, a `?embed=1` frame, lean4game, the proof
    sheets). The front door's `initialize` now also answers upstream's
    `signatureHelpProvider` (`{workDoneProgress: false, triggerCharacters:
    [" "]}`) and `experimental.rpcProvider.highlightMatchesProvider`.
    `moduleHierarchyProvider`, `rpcWireFormat` and `colorProvider` stay out
    (`tests/unit/server-capabilities.test.ts` names each difference).
    - A Monaco client (lean4monaco) now shows Lean's parameter popup after a
      space that follows a function or theorem, and on Ctrl/Cmd+Shift+Space;
      the FileWorker answers it. lean4game's FileWorker is stock Lean's
      request handling, so its editor mode shows the popup too; its
      typewriter's one-line editor has an in-memory model outside
      lean4monaco's `file:///levels` document selector, so it sends nothing
      (inferred from code, not measured). For lean4game, the Load and Console
      items below are about its editor mode.
    - **Load.** While the popup shows, Monaco asks again on each key and
      cancels the request before. In QED64's edit-storm lane (57 keys at
      150 ms each under `import Mathlib`) typing sent 0.6-0.8 more requests
      per key, most of them answered cancelled by the edit coalescer before
      they reached Lean; the pool did not grow, and `ready` after the typing
      came within 1 % of the time without the entry (#91). Each answered
      request waits for the command at the cursor, so in a slow proof it
      holds one of the coalescer's in-flight slots meanwhile, as the
      InfoView's goal request does (§7.8).
    - **Console.** A cancelled request comes back as an error reply, which
      lean4monaco prints with `console.error`: Lean's empty RequestCancelled,
      or the coalescer's "QED64: the client cancelled this request before it
      reached the checker" (both -32800). Typing prints more of these lines
      (#91 has the count); an allowlist that pairs only the empty line with
      -32800 may need the coalescer's text too.
    - **Opt-outs.** Monaco's `editor.parameterHints.enabled: false` in
      lean4monaco's `vscode` options keeps only the shortcut: typing then
      sends no signatureHelp. Deleting `signatureHelpProvider` from the
      `initialize` result in a client's own translation layer removes the
      popup and the shortcut (lean4game: next to its
      `semanticTokensProvider.range` edit in `game-translation.ts`). A
      `?embed=1` frame has neither, so it has no opt-out; Escape closes the
      popup.
    - An InfoView 0.11.1 shows a magnifier on trace messages; its search runs
      the FileWorker's own `Lean.Widget.highlightMatches`. A screenshot of
      trace messages shows one more icon.
    - Re-run your typing and console lanes at the pin that brings this. The
      worker `REVISION` stays "1": an older front door in a mixed cache
      advertises less, nothing more.
  - **Boot and crash messages** (FILL-A2, P1.1, P1.15, B1.1, FILL-A6,
    FILL-A7, #88). `LspRelay`'s halted note (library tier: every `LspRelay`
    user) now reads "the checker crashed repeatedly on this file (it may have
    run out of memory), so checking is paused. Edit the file to check it
    again."; its position, severity, source and the halted request error are
    unchanged. **Served, not ready, decides** (both modes): the failure card
    shows only for a halt before any session served. A halt after a serve,
    even before the first `ready`, finishes the boot (`status().boot` is
    `done`, not `failed`; no card), and `phase: "halted"`, `lastDeath` and
    the `death` event carry the cause as before (§7.2). The pill then reads
    "the checker keeps crashing on this content — edit the file to retry"
    (for a network-like cause, "the connection dropped while Lean was loading
    — edit the file to retry"; for a stale cause, §7.2, "QED64 was updated
    while this page was open — reload to use the new version") with the
    death in its tooltip; before a serve it reads "could not start — " and
    the card's words. The card says "the
    download was interrupted — …" for a network-like cause (kind `network`,
    or `WORKER_SCRIPT_LOAD_FAILED`), the no-Memory64 card keeps only its
    advice, later visits start in "a few seconds", and the first library
    search's hint names the restart an edit causes; `boot.message` is still
    the death's message. `#bootshow` is in the frame's markup, hidden and not
    installed (§3). No automatic retry on `online`.
  - **Files and the curated Mathlib** (F1.5, F1.3, M1.5, F1.11, #89). Open…
    and Download (`#fileopen`, `#filesave` in `#pageactions`) and the note
    `#mathlibnote` (after `#pill`; the stale page's "Updated — reload"
    button now lands between them) are in the frame's markup, hidden and not
    installed: no `#fileinput`, and Ctrl/Cmd+S and Ctrl/Cmd+O reach the frame
    as before (§3). In both modes the bar's title gives way first (an
    ellipsis) and the pill keeps at least 13ch; the version tooltip
    (`#buildinfo`'s title) keeps the provenance after `ready` and names the
    Mathlib (a build-time define from the toolchain record).
  - **Panes and the InfoView's look** (L1.2, S1.7, A1.4; #87's 2026-11-07
    paragraph). `#splitter` sits between `#editor` and `#infoview`, hidden and
    not installed in the frame, so the editor keeps 55 % of the row
    (`#editor` is now `flex: 0 0 var(--split, 55%)`; a sibling selector such
    as `#editor + #infoview` no longer matches). In both modes the InfoView
    uses lean4web's display defaults: the expected type starts collapsed,
    goals after the first are smaller and dimmed, and a subterm's type
    tooltip opens on click, not on hover (a widget whose instructions say
    "hover" now needs a click; a click works under both settings). Its
    iframe is labelled "Lean InfoView" (`aria-label`).
  - **New editor menu entries** (I3.4, E5.3, E5.4; #56's 2026-11-07 note,
    #90). In both modes the right-click menu and F1 palette offer "Lean 4:
    Copy Goal to Comment" (the goal as a `/- … -/` block above the cursor's
    line), "Go to References" and "Peek References" (Shift+F12), and "Rename
    Symbol" (F2) for `lean4`. References and rename are answered from the
    FileWorker's `textDocument/documentHighlight`, sent through the editor's
    own client only when used. A rename is refused (an inline message) until
    `status()` is `ready` on the editor's current version, and lands as one
    undoable edit. Each of these edits reaches the embedder as one `document`
    event. The front door still leaves `referencesProvider` and
    `renameProvider` out.
  - No API change: `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
- **The first-library-search hint counts every search and each index
  (2026-11-07, page tier; HARDENING #88's 2026-11-07 note):** the pill's
  hint, in a frame too, now also shows for `try?` and Mathlib's `hint` and
  `observe`, and for the first search of each of a Lean session's three
  indexes (the `exact?` family, `rw?`, `rw??`), so a first `rw?` after an
  `exact?` gets it; for `rw??` alone it says "about half a minute". No API
  change.
- **Lean's engine-stack guard errors say why (2026-11-07, HARDENING #92):**
  what the stock page and a `?embed=1` frame show, and three additive library
  exports with their type.
  - **Library tier.** `qed64/embed` exports `isStackLimitDiagnostic`,
    `annotateStackLimit`, `STACK_LIMIT_NOTE` and the type
    `StackLimitDiagnostic` (§7.10). `LspRelay` is unchanged: its publishes
    and replies still carry Lean's text untouched, so a library consumer
    (lean4game, the proof sheets) sees nothing new until it calls the
    helpers.
  - **Page tier** (both modes). A guard error carries QED64's note after
    Lean's words: in the editor, in the InfoView (the page annotates every
    array reply, which only changes `getInteractiveDiagnostics`) and in the
    `diagnostics` event, whose origin stays `lean` with the same severity,
    range and count. A byte-for-byte comparison of such a message with
    Lean's must strip the `"\n\n" + STACK_LIMIT_NOTE` suffix (the constant
    from `qed64/embed`, §7.10). At `ready`,
    while Lean's latest publish holds N of them, the pill reads "ready — N
    place(s) not checked (browser stack limit)" with the note in its tooltip,
    a frame's pill too; a test that records `#ptext` records that label on
    such content. `#pstatus` stays silent in a frame. `status()`,
    `settled()`, `ready` and every other event are unchanged.
  - `API_REVISION` and the worker `REVISION` are unchanged.
  - `EMBED_API_REVISION` → `1.2.0`.
- **The stack-limit helpers read the guard's LSP `code` (2026-11-08, library
  tier; HARDENING #92):** `isStackLimitDiagnostic` and `annotateStackLimit`
  also recognise an error whose `code` is `wasm.stackExhausted`, and
  `StackLimitDiagnostic` gains the optional `code` (§7.10). The phrases still
  work, so nothing changes on today's runtimes, none of which sets the code.
  - `API_REVISION` and the worker `REVISION` are unchanged.
  - `EMBED_API_REVISION` → `1.3.0`.
- **The runtime links mimalloc (2026-11-15, lean-v4.35.0-0bf1fb2, runtime
  `wasm64-b1a92327853fa212`; HARDENING #93):** a runtime change a consumer
  meets at its re-pin, with no API or worker-policy change.
  - A Lean session's first library search builds its index in seconds
    (2.4 s at 8 Lean workers on an Apple M4 Max) instead of about a
    minute, and more Lean workers make it faster instead of slower.
  - Committed wasm memory (`memory.currentBytes`, counted against the cap
    and the 4 / 3 GiB levels) is 0.14-0.32 GiB higher after work; physical
    RAM is the same or lower.
  - On this runtime a single allocation of about 4 GiB fails (emsdk 6.0.5,
    emscripten#28028): keep a bake's `--reserve` below 4 GiB. QED64 bakes
    with 1 GiB (init) and 3 GiB (Mathlib).
  - The stock page's first-search hint names no duration: "first library
    search in this Lean session builds its index; editing this proof
    restarts it".
  - The same release's kernel 0044 gives both stack-guard errors the LSP
    `code` `wasm.stackExhausted`, which the §7.10 helpers already read, and
    `decide +kernel` reports the kernel guard's error without its "Tactic
    `decide` failed" wrapper (the words inside are unchanged).
  - `API_REVISION`, `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
- **The runtime moves to Lean 4.36.0 on Emscripten 7.0.0 (2026-11-20,
  lean-v4.36.0-e4ef493, runtime `wasm64-24f92aa50d027c97`; kernel patches
  0045-0048):** a runtime change a consumer meets at its re-pin, with no API
  or worker-policy change.
  - Lean 4.36.0 changes persisted layouts, and Mathlib moves to v4.36.0
    (`fc4f59e577`). Rebake every snapshot of yours against this buildId.
    Never load an earlier toolchain release's packs or snapshots with this
    runtime, or this one's with an earlier runtime. Re-run your stack
    calibrations at this pin. docs/PROVENANCE.md lists what the import
    changed for users.
  - A refused header's one error reads
    `modules #[…] are not loaded in this session`. The ending
    ` — use "Load exact imports"` is gone (kernel 0046, K3). These are
    unchanged: its severity and range, the phase `headerRefused`,
    `header.mode` and `header.missing`, and the stock page's pill. Match on
    `phase` or `header`, not the words. A text match should look for the
    substring `are not loaded in this session`, which both runtimes print.
  - `WorkerStatus.header.version` (`HeaderStatus`, and so
    `relay.status().header`; the page API's `status().header` has no
    `version`) is the version of the document whose header setup the
    verdict reports. It uses the client's version numbers, as
    `WorkerStatus.version` does. On earlier runtimes (kernel 0032 to 0044),
    every later setup carried the first setup's version. On both, a body
    edit, or any change that leaves the header's syntax as it was, sends no
    new verdict. So the field can be older than `WorkerStatus.version`: it
    names a setup, not the current text.
  - Code of yours that drives the runtime (a headless driver, §7.7): emsdk
    7.0.0's glue has no `FS.filesystems`.
    - Mount `Module.NODEFS` and `Module.WORKERFS`. While you also run 6.0.5
      runtimes, read `Module.X ?? FS.filesystems.X`, as QED64's worker and
      probes do.
    - `getValue`, `setValue`, `ccall` and `stringToNewUTF8` are on `Module`
      only.
    - Of the exports, only `_malloc`, `_pthread_self`,
      `__emscripten_proxy_main` and `__emscripten_check_mailbox` keep a
      global: call `_free`, `_main` and every `_lean_*` through `Module`.
  - A consumer that stages these workers, or runs the pipeline CLIs, beside a
    runtime of its own (§6) takes this runtime only with QED64 from 1815db1
    on (18363fd, which this adoption builds on, also carries HARDENING #94,
    recommended but not required by 7.0.0).
    - Pipeline CLIs before 1815db1 (node-runner, and so bake-snapshot;
      snapshot-probe; resident-probe) mount `FS.filesystems.NODEFS` and stop
      there, in preRun, on this runtime.
    - Workers before 58e1918 look for the FileWorker's exit entries at fixed
      positions of `proxiedFunctionTable`, and 7.0.0 reorders the table.
      They hook no exit, so `#eval (IO.Process.exit 1 : IO Unit)` leaves the
      session `elaborating`.
    - Workers before 1815db1 mount a boot's Blob pack through
      `FS.filesystems`, so such a boot fails on this runtime.
    - `runtime.minKernelPatch` stays `"0032"`: these workers still drive
      lean-v4.35.0-0bf1fb2.
  - Allocations and compactor reserves of 4 GiB or more work
    (emscripten#28035). The mimalloc row's `--reserve` limit applies to
    0bf1fb2 only. QED64 still bakes with 1 GiB (init) and 3 GiB (Mathlib).
  - `snapshot-probe --init-flags` does nothing on this runtime: under kernel
    0045 every snapshot load runs the `[init]` replay, which
    `lean_wasm_load_snapshot_mem` (`--via-mem`) ran on earlier runtimes only
    with bit 0 set, so its default stays `1`. Under 0045
    `QED64_ALLOW_LEGACY_IMPORTS` has no reader. It and
    `bake-snapshot --allow-legacy-imports` changed nothing on 0bf1fb2
    either, whose wasm target admits legacy oleans by itself (patch 0030).
    All three stay accepted (docs/CLI-CONTRACT.md).
  - `API_REVISION`, `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
- **Stale snapshot regions are swept (2026-11-24, library and page tiers;
  HARDENING #95):** `sweepStaleRegions(index)` joins the raw cache (§7.4).
  - **The bug it fixes.** The stock page never removed an earlier release's
    regions from OPFS. Each runtime release that a returning visitor loaded
    Mathlib under left about 1.2 GB behind.
  - **The stock page** calls it once per load with the index it serves, when
    that index is paired with the booted runtime and the page is not under
    `?snapshots=`, off the boot's path.
  - **lean4game** can call it in place of `sweepStaleSnapshots`, which keeps
    the same listed-names rule.
  - **The proof sheets** should not swap their sweep for it. Their entry names
    change with every Lean version, and this sweep keeps names the index does
    not list. They still need their own removal of unlisted names, with the
    names collected before any removal.
  - Both consumers' sweeps remove inside their `dir.keys()` walk. Current
    Chromium and Firefox finish such a walk (HARDENING #95's probe), so they
    work today. The standard does not promise it, so collect the names
    first when you next touch them.
  - **The widgets showcase** gets nothing from this change: its pages always
    carry `?snapshots=`, where the stock page does not sweep. Its regions from
    earlier pins stay until it calls `sweepStaleRegions` itself.
  - **An overlay served on the same origin as plain loads** should reuse the
    served `init` entry byte for byte and give its other entries names the
    served index does not use (§7.4).
  - `API_REVISION` and the worker `REVISION` are unchanged.
  - `EMBED_API_REVISION` → `1.4.0`.
- **The raw prefetch checks every OPFS write (2026-12-01, worker tier;
  HARDENING #97):** a write that stores fewer bytes than it was given now ends
  the prefetch with `error` and a `storage` cause; before, the region was
  committed torn and then discarded without a word at every boot (§7.4).
  - **Where it shows:** Chromium keeps a private window's OPFS in memory and
    caps one file at 2000 MiB. A larger region cannot be cached there, so
    `prefetchRaw` resolves `error` and the Lean worker streams it. None was
    served at this change (the largest, the showcase's, was 1.26 GB). All of
    Mathlib, 2.16 GB, is the first, from 2026-12-04 on (the last row), and
    nothing streams an opt-in entry.
  - **The Lean worker** logs `[boot] raw cache discarded: …` when it discards
    a `.raw` of the wrong size.
  - **Consumers** get both at their next pin, with nothing to change: a
    `prefetchRaw` caller already handles `error`.
  - `API_REVISION`, the worker `REVISION` and `EMBED_API_REVISION` are
    unchanged.
- **A thread created at the heap's cap ends the session (2026-12-01, worker
  tier; HARDENING #98):** at the wasm heap's cap, Emscripten's thread creation
  overwrote the start of memory, the runtime's native-symbol table included,
  and reported success (every runtime before lean-v4.36.0-8143729). The
  session then wedged, trapped, or went on checking with the table wiped. The
  worker now kills it at once.
  - **What you see:** a death with reason `crash` and a cause of kind `oom`
    (`code: "crash"`). Its message is `out of memory: a new thread got no
    memory (pthread_ptr 0)`, or the tripwire's `out of memory: the runtime's
    memory at address 0 was overwritten (native-symbol table N → M entries)`.
    The relay reboots as for any crash, and three deaths in 120 s halt it
    (§7.2).
  - **A request in flight** gets no error reply of its own, as with every
    crash death, and the death does not stop it: a compile or a snapshot load
    running when the guard fired can still finish and post its normal result,
    computed on the overwritten memory, and a session still attached resolves
    it. So dispose the session synchronously inside `onDied`, as the relay
    does: that settles every pending request (`DISPOSED`), and a disposed
    session ignores what its worker posts later. Discard anything a request
    of that session settles after `onDied`. A later worker error or an
    unrecoverable reply still rejects pending requests; only the death itself
    is reported once.
  - **The boot log** gains `[boot] thread guard: spawnThread wrapped;
    tripwire armed at N native-symbol table entries`. A glue the worker
    cannot wrap logs a `[boot] WARNING` instead.
  - **On a runtime with the kernel's fix** (lean-v4.36.0-8143729 on) neither
    fires: a thread created at the cap ends in Lean's "out of memory" panic, a
    death with reason `exit` and code 1.
  - **Two exits are no longer missed, on every runtime.** Lean exiting inside
    a compile or a snapshot load (its panic there) used to come back as a
    recoverable `COMPILE_CRASHED` or `SNAPSHOT_FAILED`. Now that reply is
    unrecoverable, and the session dies with reason `exit` and the status. A
    loop whose start exited, because Lean's main thread was not created
    (status 6 on the kernel's fix), used to sit until the 22 s `wedged`
    verdict. Now it dies at once, with reason `start` and code 6. Both are
    kind `other`.
  - **Consumers** get it at their next pin, with nothing to change.
  - `API_REVISION`, the worker `REVISION` and `EMBED_API_REVISION` are
    unchanged.
- **An index entry may raise its sessions' memory ceiling (2026-12-01,
  library and page tiers; HARDENING #99):** a snapshot index entry may
  declare `maximumBytes`, and a session that loads that entry reserves up to
  it instead of the editor's 6 GiB (§8, "Caps").
  - **Why:** in a heavy editing session whole Mathlib needs about 6.25 GiB
    of heap. At the 6 GiB ceiling the Lean worker died in all 3 of Phase 0's
    heavy whole-Mathlib sessions; at 8 GiB all 3 finished (and 3 of 3 at
    10 GiB, which bought nothing more). The user's decision of 2026-12-01,
    "give the whole mathlib build an 8 GB limit", is applied as the measured
    8 GiB rung (8,589,934,592 B, not 8e9: that is not a rung and would settle
    on 6 GiB), and only to sessions that load the whole-Mathlib entry.
  - **The index:** `SnapshotEntry` gains the optional `maximumBytes`, written
    by `bake-snapshot --maximum-bytes` (docs/CLI-CONTRACT.md), which accepts
    only whole 64 KiB pages up to 16 GiB. The page's reader refuses a value
    that is not a positive finite number, as for `initialBytes`, and the use
    clamps it to 16 GiB.
  - **The library:** `ResidentPolicy.maximumBytesFor(headerText, snapshots)`,
    raise-only; `maximumBytesForEntries(index, names)`; and
    `makeEditorPolicy(index)` sets the hook from its index (§7.0). A session
    whose ceiling was raised logs one `[qed64] … asks for a memory ceiling …`
    warning when the browser reserves less, and boots anyway.
    `DEFAULT_MAXIMUM_BYTES` stays 6 GiB.
  - **Consumers:** nothing changes for an index that declares no
    `maximumBytes` or for a policy without the hook, which covers lean4game's
    and the proof sheets' own policies. To follow an index's ceilings, add
    `maximumBytesFor: (_h, s) => maximumBytesForEntries(index, s)` to your
    policy. Your `maximumBytes` stays the floor, raised only for a session
    that loads an entry declaring more.
  - **The stock page** served no such entry at this change, so every
    session's ceiling stayed 6 GiB. All of Mathlib (`full`) is the first, from
    2026-12-04 on (the last row).
  - `API_REVISION` and the worker `REVISION` are unchanged.
  - `EMBED_API_REVISION` → `1.5.0`.
- **All of Mathlib: opt-in index entries
  (2026-12-01, library, worker and page tiers; HARDENING #100):** a snapshot
  index entry may declare `optIn: true` (§8 "Opt-in entries"). It is then a
  library the visitor chooses: nothing boots, widens to or downloads it by
  itself, and a session loads it only from this browser's storage.
  - **Why:** whole Mathlib (`full`: 2.16 GB raw, 0.66 GB to download,
    3.5-8 GiB of memory) claims curated Mathlib's roots. The tie rule kept
    plain boots on curated, but nothing kept a restart, a widen without
    curated beside it, a prefetch, #63's pre-boot download or the worker's
    own fallback stream from loading it without a click. The user approved
    it as an opt-in library on 2026-12-01.
  - **The index:** `SnapshotEntry.optIn`, written only by
    `bake-snapshot --opt-in` (docs/CLI-CONTRACT.md). An entry whose `optIn`
    the reader does not understand stays opt-in and is never offered or
    chosen; the index is not refused.
  - **The library:**
    - `chooseSnapshots` and `widenTarget` take an optional `choice`;
    - `libraryView(index, choice)`; `makeEditorPolicy(index, choice?)`;
    - cached-only loads: `LeanSession.loadSnapshot`'s `{ stream: false }`
      and `Capabilities.cachedOnlyLoads`; `ResidentSession` checks the
      region and the worker before its runtime boots;
    - `SNAPSHOT_NOT_CACHED` and `SNAPSHOT_CACHE_BUSY` (§7.2, §7.4);
    - `prefetchRaw`'s `optIn`; `isRawRegionWriting`; `removeRawPartial`;
      `sweepStaleRegions(index, { retired })`;
    - for every entry, a silence or the last caller's abort retries the
      partial's removal for up to about 3 s and holds the writer's lock
      until its cleanup ends; a new flight of that key in the page waits for
      the cleanup (§7.4 "Silence or abort").
  - **The worker:** `loadSnapshot`'s optional `input.stream`, and
    `capabilities().cachedOnlyLoads` (§7.7).
  - **Consumers:** nothing changes for an index without `optIn` (lean4game's,
    the proof sheets', the showcase's overlays) except that cleanup. Every
    decision, load, download and sweep is otherwise as before, and every new
    parameter is optional. A consumer that mirrors QED64's served index
    takes `full` with it once QED64 serves it. The showcase's stock pair
    copies `public/snapshots/index.json` and every `.snapz` it names, so its
    next pin takes it too: about 0.66 GB more per pairing in its uploads
    and in each bootstrap of such a pin, and the All of Mathlib chip on its
    stock page. To offer All of Mathlib, or an opt-in library of your own, in
    your own page: §8, "Offer it in your own page".
    - A policy of your own passes `choice` to `chooseSnapshots` and
      `widenTarget`.
    - A Remove control calls `removeRawRegion(entry)` only while no other tab
      of yours runs the entry: it takes no lock, and a running session's
      worker closed its handle after the boot read.
  - A direct `loadSnapshotByName` of an opt-in entry needs a worker whose
    `capabilities().cachedOnlyLoads` is true.
  - `API_REVISION`, the worker `REVISION`, `PROTOCOL` and `CONTRACT_VERSION`
    are unchanged.
  - **The stock page (page tier):**
    - When the served, paired index offers an opt-in entry (and the URL has
      no `?snapshots=` or `?runtime=`), the plain page shows a gear chip after
      Copy link. Its dialog downloads the entry in the background on a click
      that names the size, and "Switch now" reloads into it. The choice is
      remembered per browser (§9's keys). It boots only from a complete region,
      with no crash pending and no other tab holding it; otherwise the tab
      boots curated with a note.
    - The page calls the default library Mathlib Essentials (2026-12-04;
      "curated" in these docs). A name only: the index entry is still
      `mathlib`, its module `QED64.Essential`, and the page API has no name for
      it.
    - Under `?embed=1` none of it renders, nothing of it is read or written,
      and the frame boots the default library (§3).
    - `restart({snapshots})` refuses an opt-in name other than this load's
      library with `TypeError` (§2.3); the page API's `API_REVISION` stays
      `1.0.0`.
    - The test hatch is `0.2.0`: `library()` (§9).
  - `EMBED_API_REVISION` → `1.6.0`.
- **The runtime moves to a stage2 core (2026-12-03, lean-v4.36.0-8143729,
  runtime `wasm64-72345f402955b510`; kernel patches 0049 and 0050):** a
  runtime change a consumer meets at its re-pin, with no API or worker-policy
  change. Lean stays 4.36.0 and Mathlib `fc4f59e577`.
  - **Pair by `runtime.buildId`, never by the Lean version.** This release and
    lean-v4.36.0-e4ef493 both say Lean 4.36.0 with the same Mathlib, but every
    core olean differs, and the pack-to-runtime rule compares the version
    only. Rebake every snapshot of yours against this buildId, and recompile
    every olean you built against e4ef493's packs or with its native64.
  - **Rebuild a Lake workspace from clean**, or give `lake` a `LEAN_GITHASH` of
    your own for this release. Both releases' native64 have an empty githash,
    so Lake sees no change and replays the oleans built on the old core.
  - **Core's exported definitions unfold as on stock Lean again** (HARDENING
    #101). On e4ef493, the exported names of 454 of core's 2,584 modules
    differed from stock's, so an `unfold` could leave a `match` where stock
    reduces it. Re-run your own proofs: one adapted to e4ef493's goals can need
    its stock form back. A definition whose body its `module` file keeps private
    (`Nat.toDigits`) still stays closed in a plain file, as before.
  - **A thread created at the heap's cap ends in Lean's out-of-memory panic**
    (kernel 0049): a death with reason `exit`, code 1 and a cause of kind
    `other` ("lean --worker exited with code 1"). On earlier runtimes the guard
    of HARDENING #98 reports `crash` and kind `oom`, so code that looks for
    `oom` no longer sees this case. Lean's own words, "INTERNAL PANIC: out of
    memory", go to the session's log (`onLog`, stderr). Keep the guard for the
    runtimes you still pin. A `spawnThread` wrapper of your own must not refuse
    a spawn by returning 6 (EAGAIN): on this runtime that becomes the panic.
  - **The download** is larger: QED64's two snapshots are 30.7 MB (init) and
    321.5 MB (Mathlib), from 27.9 and 316.3 MB.
  - **The whole of Mathlib** is in the release: a fourth pack, `mathlib-rest`,
    completes lean-core, mathlib-essential and mathlib-game-extra. QED64 bakes
    `full` from the four (the next row). The site serves neither
    `mathlib-game-extra` nor `mathlib-rest`.
  - `API_REVISION`, `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
- **QED64 serves All of Mathlib (2026-12-04; HARDENING #100):** the served
  index's third entry, `full`, is its first opt-in entry and its first with a
  `maximumBytes`. Only the index changed: no API, worker or policy change.
  - **The entry:** imports `QED64.Essential` and `Mathlib`, 2.16 GB raw,
    0.66 GB to download, 3.5 GiB initial under 8 GiB. It is paired with
    `wasm64-72345f402955b510`, as the other two are.
  - **The stock page** now shows the gear chip after Copy link. An embed
    (`?embed=1`) still boots the default library and offers no choice (§3).
  - **A consumer that copies QED64's served index** takes `full` at its next
    pin. With an embed API from `1.6.0` on, nothing loads or downloads it
    without a click. An older one ignores `optIn` and treats `full` as an
    ordinary entry (§8): leave it out of the copy (§6 says how), or re-pin the
    library with it. docs/REBUILD.md §3c ("First landing") has what it costs.
  - **A consumer with its own index** changes nothing.
  - `API_REVISION`, `EMBED_API_REVISION` and the worker `REVISION` are
    unchanged.
