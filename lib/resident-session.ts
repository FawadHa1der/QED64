// The resident session adapter (docs/history/ARCHITECTURE-REEVALUATION-2-2026-09-02.md
// §2.2 L4; §7 day 5): one `LeanSession` behind the relay's `RelaySession`
// contract. A Worker exists from construction — the relay always has a
// target and a booting worker queues every frame (§6 amendment 20) — and
// `start()` runs the boot on the page's artifacts and leaves the worker's
// loop CLOSED: the relay arms it (`arm()`) only after its BootOk replay
// (§2.3), so the machine's `booted` fact can never precede the snapshot loads
// below (§2.4 Booting → Ready is the page's fact, not the wasm boot's).
//
// The boot inputs a host decides are behind `ResidentPolicy` (§6 amendment
// 15: an Init-only document boots light — the init snapshot and a 256 MiB
// initial commit — and a Mathlib one boots the umbrella at 2 GiB; a game
// environment passes its own snapshot map and a tighter memory cap). The
// header text the policy reads is the document this session will serve:
// the initial text at first boot, the relay's last full text on a reboot.
import { downloadBeforeBoot, loadSnapshotForBoot, noteBootNetworkFailure, refuseUncachedOptIn, refuseUnpairedSnapshot, type Qed64Artifacts, type Qed64Session, type StatusSink } from "./qed64-boot";
import type { RelaySession, RestartOptions } from "./lsp-relay";
import { LeanSession, memoryCandidates, type Capabilities, type JsonRpcMessage, type WorkerStatus } from "./client";
import { deathCause, failureCauseOf, stageOfWorkerPhase, ENGINE_STACK_OVERFLOW, WORKER_DEP_MISMATCH, type BootStage, type FailureCause } from "./failure";
import { BASE_SNAPSHOTS, LEGACY_UMBRELLA_ROOTS, RUNTIME_MAXIMUM_BYTES, chooseSnapshots, coversModule, initialBytesForEntries, isOptIn, maximumBytesForEntries, type SnapshotIndex } from "./snapshots";
import { CANCELLED, createEditCoalescer, DEFAULT_EDIT_COALESCE_MS, type BackPressureEvent, type BackPressureOptions, type EditCoalescer } from "./edit-coalescer";

const MiB = 1048576;
const GiB = 1073741824;
/** The telemetry poll while a change is held for the pool (docs/EMBEDDING.md §7.8). */
export const HOLD_POLL_MS = 250;

/** Per-host boot policy: every hook is optional, so a consumer that only
 * wants the editor's defaults passes `{}`. `headerText` is the document text
 * (the leading import lines are what a policy reads). */
export interface ResidentPolicy {
  /** Boot-only snapshot names, loaded in order before the loop opens. */
  snapshotsFor?(headerText: string): string[];
  /** Initial commit of the shared Memory64 (bytes). `snapshots` is the list
   * this session WILL load — explicit restart options win over
   * `snapshotsFor` — so a policy sizes the commit for what is streamed, not
   * for what the header alone suggests (an umbrella boot on an Init-only
   * header, e.g. an `api.restart({snapshots})` that names the umbrella, must
   * not commit small and then grow by gigabytes through the repeated-grow
   * path). */
  initialBytesFor?(headerText: string, snapshots: readonly string[]): number;
  /** Ceiling for the reservation ladder (bytes): the address space a dead-
   * but-not-yet-reclaimed page keeps holding across reloads. */
  maximumBytes?: number;
  /** A raised ceiling for the snapshots the session will load (bytes; `snapshots` as for `initialBytesFor`), or
   * undefined to keep the ceiling. Raise-only (HARDENING #99): the session takes it only when it is a positive
   * finite number above its own ceiling (`maximumBytes`, else DEFAULT_MAXIMUM_BYTES), clamped to the runtime's
   * 16 GiB, so a policy that spreads another's keeps its own `maximumBytes` as the floor. makeEditorPolicy sets it
   * from the index (an entry's `maximumBytes`, docs/EMBEDDING.md §8 "Caps"). It is keyed on the list, not on
   * restart options: the relay forgets those when the header changes, and every path that chooses a list (the
   * header, a widen, a restart, a reboot) reaches the constructor with it. */
  maximumBytesFor?(headerText: string, snapshots: readonly string[]): number | undefined;
}

/** What a session needs from its host besides the policy. */
export interface ResidentHost {
  artifacts: Qed64Artifacts;
  ui: StatusSink;
  policy?: ResidentPolicy;
  /** The document this session will serve (see the module note). */
  headerText: string;
  /** Files written into the worker's filesystem on EVERY boot of this session
   * (first and reboots alike: each reboot is a new session built from the same
   * host), after the snapshots, immediately before
   * the relay arms the loop (docs/EMBEDDING.md §7.3). Absolute paths. */
  files?: SessionFile[] | (() => SessionFile[] | Promise<SessionFile[]>);
  /** The last step of every boot, after `files`; a throw is a bootFailed death. */
  beforeArm?(session: LeanSession): Promise<void>;
  /** Full-text didChanges reach the worker at most once per this many ms, the
   * newest last; other frames sent while a change is held wait behind it, and
   * a request whose text a newer change replaces is answered ContentModified
   * (edit-coalescer.ts, docs/EMBEDDING.md §7.8). Default 300; 0 forwards
   * every frame at once. */
  editCoalesceMs?: number;
  /** Back-pressure on full-text didChanges, keyed on the worker's pool
   * sample (edit-coalescer.ts, docs/EMBEDDING.md §7.8): a change is
   * held, with the frames behind it, while the last `status` showed fewer
   * than `minFreeWorkers` preallocated Workers free (default 6 of the
   * runtime's 24: while more than 18 pthreads are alive), until a later
   * status shows the pool drained (for `pressureMemoryMs`, default 1000,
   * after the last pressured one) or `maxHoldMs` (default 5000) pass; and
   * at most `maxInFlightRequests` (default 6) requests are at the worker
   * unanswered, the rest waiting in order (each is a dedicated thread while
   * it waits). `{ minFreeWorkers: 0 }` disables the hold,
   * `{ maxInFlightRequests: 0 }` the cap. */
  editBackPressure?: Pick<BackPressureOptions, "minFreeWorkers" | "maxHoldMs" | "pressureMemoryMs" | "maxInFlightRequests">;
  /** How long each boot's snapshot load waits for ANOTHER tab that is writing
   * the same raw region (its Web Lock; the prefetch's `onBusy: "wait"` bound,
   * docs/EMBEDDING.md §7.3, §7.4) before this session's Lean worker streams
   * the region itself. Default PREFETCH_SILENCE_MS (3 min); 0 does not wait
   * for the writer (the worker's read of a finished region still retries a
   * busy handle for about 3 s, docs/EMBEDDING.md §7.4). An opt-in entry never
   * waits for a writer: its load reads storage or fails (docs/EMBEDDING.md §7.4). */
  busyWaitMs?: number;
  /** Lean options for the FileWorker, `name=value` ("autoImplicit=false"), applied on EVERY boot like `files`;
   * never through RestartOptions, which the relay forgets when the header changes (docs/EMBEDDING.md §7.3). Merged
   * by name over the worker's defaults (public/workers/worker-constants.js): yours win, each -D appears once. A
   * malformed entry fails the boot; a worker script older than this field fails it as `stale`. Code only: never
   * from a URL parameter (HARDENING #57's class). */
  leanOptions?: readonly string[];
}

/** One file for the worker's filesystem (`LeanSession.writeFiles`). */
export type SessionFile = { path: string; text: string } | { path: string; bytes: Uint8Array };

/** Only the import lines of a header (what a policy reads; the FileWorker
 * elaborates the body once the loop opens). */
const IMPORT_LINE = /^\s*(?:public\s+|private\s+)?(?:meta\s+)?import\s+/;
export const importLinesOf = (text: string): string[] => text.split("\n").filter((l) => IMPORT_LINE.test(l));

/** The module name each import line names (`import Mathlib.Data.Real.Basic`
 * → `Mathlib.Data.Real.Basic`); a line with nothing after `import` yields
 * nothing. Comment-only lines are not import lines. */
export function importedModulesOf(text: string): string[] {
  const out: string[] = [];
  for (const line of importLinesOf(text)) {
    const m = /import\s+([A-Za-z_«][\w.«»']*)/.exec(line);
    if (m && m[1]) out.push(m[1]);
  }
  return out;
}

/** True for a module under one of the umbrella's roots (snapshots.ts
 * `LEGACY_UMBRELLA_ROOTS`, the one list), on a component boundary. A
 * near-miss root (`Mathlib2`) is NOT one of these: the kernel refuses it and
 * no snapshot would change that. */
export const isUmbrellaModule = (name: string): boolean => coversModule(LEGACY_UMBRELLA_ROOTS, name);

/** True when any import line names a module the umbrella serves. */
export const needsMathlib = (headerText: string): boolean => importedModulesOf(headerText).some(isUmbrellaModule);

/** The editor's default policy (§6 amendment 15): an Init-only document
 * boots light — the init snapshot only — and anything naming a module under
 * an umbrella root (Mathlib, Lean, Std, … — snapshots.ts LEGACY_UMBRELLA_ROOTS)
 * boots the umbrella too. A header that later grows a Mathlib import on a light
 * session is refused by the kernel (nothing loaded covers it); the page then
 * restarts with the umbrella (frontend/src/self-widen.ts, called from main.ts). */
export const snapshotsForHeader = (headerText: string): string[] => (needsMathlib(headerText) ? ["init", "mathlib"] : ["init"]);

/** The umbrella-sized initial commit (2 GiB) whenever the umbrella snapshot
 * is among the boot loads; 256 MiB otherwise. Growing a shared Memory64 by
 * gigabytes in many steps while streaming the snapshot is where
 * nondeterministic renderer crashes were observed; one large initial commit
 * sidesteps the repeated-grow path. Keyed on the snapshot list, not the
 * header: an explicit umbrella boot over an Init-only header (a restart that
 * names the umbrella) streams the same ~1.1 GB region. */
export const initialBytesForSnapshots = (snapshots: readonly string[]): number => (snapshots.includes("mathlib") ? 2048 * MiB : 256 * MiB);
/** The header form: what the editor's policy commits for a document it boots by its own snapshot choice. */
export const initialBytesForHeader = (headerText: string): number => initialBytesForSnapshots(snapshotsForHeader(headerText));

/** 6 GiB: the editor's reservation ceiling, about 1.8x the heaviest curated
 * session measured (3.26 GiB after Phase 0's heavy sequence, 2026-11-30;
 * 3.29 GiB on the 4.35 runtime, HARDENING #93). An index entry may raise it
 * for the sessions that load it, never lower it (`maximumBytes`,
 * docs/EMBEDDING.md §8 "Caps"; HARDENING #99: whole Mathlib peaks at about
 * 6.25 GiB, and its entry is to declare 8 GiB). Growth past the cap ends the
 * session: Lean's out-of-memory panic, a failed C++ new's abort, or the
 * worker's thread guard (HARDENING #98). The relay reboots, which beats the
 * renderer dying first. */
export const DEFAULT_MAXIMUM_BYTES = 6 * GiB;

/** The editor's policy as one object: the page passes it, the unit tests pin
 * it. The commit is sized by what the session WILL load (explicit restart
 * options included), not by the header alone. */
export const EDITOR_POLICY: ResidentPolicy = {
  snapshotsFor: snapshotsForHeader,
  initialBytesFor: (_header, snapshots) => initialBytesForSnapshots(snapshots),
  maximumBytes: DEFAULT_MAXIMUM_BYTES,
};

/** The editor's policy over a served snapshot index (docs/EMBEDDING.md §8):
 * the snapshot list is the base plus the one entry whose `roots` cover the
 * header (`chooseSnapshots`), the commit the largest `initialBytes` an entry
 * declares (else 2 GiB with any non-base entry, 256 MiB without), and the
 * ceiling DEFAULT_MAXIMUM_BYTES, raised to the largest `maximumBytes` a loaded
 * entry declares (§8 "Caps", HARDENING #99). On an index without `roots` or
 * `maximumBytes` this decides exactly as EDITOR_POLICY (the entry named
 * `mathlib` serves the umbrella roots); without an index, it IS EDITOR_POLICY.
 * With `choice`, the name of a choosable opt-in entry the visitor chose (§8 "Opt-in entries"), headers boot that
 * entry wherever it covers them, in place of the entries it shadows; the commit and the ceiling still read `index` by
 * the names a session loads, whatever chose them. The choice lives here, not in RestartOptions: the relay forgets
 * those when the imports change or the breaker trips. A choice that names no choosable opt-in entry changes nothing. */
export function makeEditorPolicy(index: SnapshotIndex | null, choice: string | null = null): ResidentPolicy {
  if (!index) return EDITOR_POLICY;
  return {
    snapshotsFor: (headerText) => chooseSnapshots(index, importedModulesOf(headerText), BASE_SNAPSHOTS, choice),
    initialBytesFor: (_header, snapshots) => initialBytesForEntries(index, snapshots),
    maximumBytes: DEFAULT_MAXIMUM_BYTES,
    maximumBytesFor: (_header, snapshots) => maximumBytesForEntries(index, snapshots),
  };
}

/** A ceiling a policy hook may raise to: finite and above 0 (anything else is ignored, never a failed boot). */
const isPositiveFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** `err`, its message unchanged, with a FailureCause attached at `at`. */
const failedAt = (err: unknown, at: { stage: BootStage; subject?: string }): Error =>
  Object.assign(err instanceof Error ? err : new Error(String(err)), { cause: failureCauseOf(err, at) });

export class ResidentSession implements RelaySession {
  readonly lean = new LeanSession();
  readonly id: string;
  /** The boot-only snapshot list this session loads (the page reads it to
   * know whether a session booted light). */
  readonly snapshots: string[];
  readonly maximumBytes: number;
  private readonly artifacts: Qed64Artifacts;
  private readonly ui: StatusSink;
  // Members added after consumers subclassed this class are ECMAScript-private
  // (#): a TS `private` name collides with a subclass's own member of that name
  // (TS2415, and at runtime the subclass's field replaces it — lean4game's
  // GameSession declares `files`, which made the base write them a second time).
  readonly #files: ResidentHost["files"];
  readonly #beforeArm: ResidentHost["beforeArm"];
  readonly #busyWaitMs: ResidentHost["busyWaitMs"];
  readonly #leanOptions: ResidentHost["leanOptions"];
  readonly #edits: EditCoalescer<JsonRpcMessage>;
  /** The policy's maximumBytesFor raised this session's ceiling above its own (HARDENING #99): a smaller
   * reservation is then worth one warning (#boot). */
  readonly #ceilingRaised: boolean;
  /** The initial commit: requested (clamped to the ladder) until boot, then
   * the one the worker made — its per-rung clamp can commit less. */
  #initialBytes: number;
  get initialBytes(): number { return this.#initialBytes; }

  constructor(host: ResidentHost, private readonly opts: RestartOptions = {}) {
    this.artifacts = host.artifacts;
    this.ui = host.ui;
    this.#files = host.files;
    this.#beforeArm = host.beforeArm;
    this.#busyWaitMs = host.busyWaitMs;
    this.#leanOptions = host.leanOptions;
    this.#edits = createEditCoalescer<JsonRpcMessage>({
      forward: (m, replay) => this.lean.lsp(m, replay),
      // A superseded or cancelled request's answer takes the worker's own path to the relay (which drops its pending entry and forwards it).
      reject: (req, error) => { this.backPressure[error.code === CANCELLED.code ? "cancelled" : "superseded"] += 1; this.lean.onLsp({ jsonrpc: "2.0", id: req.id, error }); },
      ms: host.editCoalesceMs ?? DEFAULT_EDIT_COALESCE_MS,
      backPressure: { ...host.editBackPressure, onEvent: (ev) => this.#backPressure(ev) },
    });
    // Every worker status feeds the coalescer its pool sample before the
    // host's own hook (the relay attaches its hook after construction, through
    // the setter below, so the sample path cannot be the hook itself).
    this.lean.onStatus = (st) => { this.#edits.observe(st.pool); this.#statusHook(st); };
    // Every reply settles its request's slot before the host sees it (the local answers above take this path too, and settle nothing).
    // Each fileProgress records the line Lean is checking (kind 2, a fatal error, is not checking): a stack-overflow death names it (HARDENING #72).
    this.lean.onLsp = (m) => {
      if (m.id !== undefined && m.method === undefined) this.#edits.settle(m.id);
      else if (m.method === "$/lean/fileProgress") this.#checkingLine = (m.params as { processing?: { kind?: number; range?: { start?: { line?: number } } }[] } | undefined)?.processing?.find((r) => r?.kind !== 2)?.range?.start?.line ?? null;
      this.#lspHook(m);
    };
    const policy = host.policy ?? {};
    this.snapshots = opts.snapshots ?? policy.snapshotsFor?.(host.headerText) ?? ["init", "mathlib"];
    // The ceiling, like the commit, is sized by the list this session WILL load (HARDENING #99): maximumBytesFor may
    // raise the policy's maximumBytes (else the default), never lower it, and never past the runtime's 16 GiB. A
    // value that is not a positive finite number is ignored. Without the hook, this is maximumBytes as before.
    const fallback = policy.maximumBytes ?? DEFAULT_MAXIMUM_BYTES;
    const raised = policy.maximumBytesFor?.(host.headerText, this.snapshots);
    this.maximumBytes = isPositiveFinite(raised) ? Math.max(fallback, Math.min(raised, RUNTIME_MAXIMUM_BYTES)) : fallback;
    this.#ceilingRaised = this.maximumBytes > fallback;
    // The commit can never exceed the largest reservation this device will try
    // (the worker clamps per rung too): ?memory=6 on a 4 GiB-ladder device commits 4.
    const wanted = opts.initialBytes ?? policy.initialBytesFor?.(host.headerText, this.snapshots) ?? 2048 * MiB;
    const rungs = memoryCandidates().filter((b) => b <= this.maximumBytes);
    this.#initialBytes = Math.min(wanted, rungs[0] ?? this.maximumBytes);
    this.id = this.lean.id;
    this.lean.onLog = (stream, text) => console.debug(`[lean:${stream}] ${text}`);
    this.lean.onProgress = (p) => this.ui.progress(p.label ?? p.phase, { phase: p.phase, loaded: p.loaded, total: p.total, unit: p.unit, ...this.#workerStage(p.phase, p.label) });
  }
  #lspHook: (msg: JsonRpcMessage) => void = () => {};
  get onLsp() { return this.#lspHook; }
  set onLsp(f: (msg: JsonRpcMessage) => void) { this.#lspHook = f; }
  #statusHook: (s: WorkerStatus) => void = () => {};
  get onStatus() { return this.#statusHook; }
  set onStatus(f: (s: WorkerStatus) => void) { this.#statusHook = f; }
  /** The back-pressure's record (docs/EMBEDDING.md §7.8): holds begun, holds a drained pool released, holds the cap ended,
   * requests that waited for a slot, requests answered RequestCancelled here, requests answered ContentModified here. */
  readonly backPressure = { holds: 0, releases: 0, caps: 0, waits: 0, cancelled: 0, superseded: 0 };
  /** While a change is held for the pool: a telemetry request every 250 ms, which makes the worker re-sample
   * the pool and emit a status when it changed. An idle worker emits no server frame, and without one the
   * sample that would release the hold never arrives (the hold ran to its cap with the pool drained). */
  #holdPoll: ReturnType<typeof setInterval> | undefined;
  #backPressure(ev: BackPressureEvent) {
    this.backPressure[ev.kind === "hold" ? "holds" : ev.kind === "release" ? "releases" : ev.kind === "cap" ? "caps" : "waits"] += 1;
    if (ev.kind === "wait") return; // one line per request would be noise; the counter tells
    if (ev.kind === "hold") this.#holdPoll ??= setInterval(() => { this.lean.telemetry().catch(() => {}); }, HOLD_POLL_MS);
    else { if (this.#holdPoll !== undefined) clearInterval(this.#holdPoll); this.#holdPoll = undefined; }
    const state = `pool unused ${ev.pool.unused}, running ${ev.pool.running}; ${ev.queued} frame${ev.queued === 1 ? "" : "s"} queued, ${ev.inFlight} request${ev.inFlight === 1 ? "" : "s"} in flight`;
    console.debug(`[qed64] edit back-pressure: ${ev.kind === "hold" ? "holding the newest change" : ev.kind === "release" ? `released after ${Math.round(ev.heldMs ?? 0)} ms` : `cap at ${Math.round(ev.heldMs ?? 0)} ms, forwarding the newest change`} (${state})`);
  }
  /** The death fact with its cause (docs/EMBEDDING.md §7.2): classified here
   * from what LeanSession knows, with the boot stage when the session died
   * booting; null only for a bare worker error event (no evidence). */
  #diedHook: (code: number | null, reason: string, message: string, cause?: unknown) => void = () => {};
  get onDied() { return this.#diedHook; }
  set onDied(f: (code: number | null, reason: string, message: string, cause?: unknown) => void) {
    this.#diedHook = f;
    this.lean.onDied = (code, reason, message, facts) => {
      const cause = deathCause(reason, message, facts, this.#bootStage ? { stage: this.#bootStage } : {});
      if (cause?.code === ENGINE_STACK_OVERFLOW && this.#checkingLine !== null) cause.line = this.#checkingLine; // the relay's note sits there (HARDENING #72)
      f(code, reason, message, cause);
    };
  }
  /** The start line of the first processing range (not a fatal error) of the last fileProgress forwarded; null when it listed none. */
  #checkingLine: number | null = null;
  /** The boot step in progress, null once armed: the relay's boot ends with
   * the arm, so a death or a refusal between start() and the arm is a boot's. */
  #bootStage: BootStage | null = "runtime";
  /** To the worker through the edit coalescer (a burst of full-text changes reaches Lean as its newest). */
  lsp(msg: JsonRpcMessage, replay?: boolean) { this.#edits.send(msg, replay); }
  arm() {
    return this.lean.arm().then(() => { this.#bootStage = null; }, (err: unknown) => { throw failedAt(err, { stage: this.#bootStage ?? "files" }); });
  }
  dispose() { this.#edits.dispose(); this.#stopHoldPoll(); this.lean.dispose(); }
  #stopHoldPoll() { if (this.#holdPoll !== undefined) clearInterval(this.#holdPoll); this.#holdPoll = undefined; }
  /** The synchronous kill (Unload only): the relay's `unload()` calls
   * `dispose()` then `terminate()` inside the pagehide handler's own turn.
   * `LeanSession.dispose()` alone hard-terminates 250 ms later behind a timer
   * a closing document never runs — reload storms stacked dead multi-GiB
   * heaps until the OS jetsammed the renderer (the pump shim's
   * `disposeForUnload`); `LeanSession.terminate()` kills the Worker NOW. */
  terminate(): void { this.#edits.dispose(); this.#stopHoldPoll(); this.lean.terminate(); }

  /** The snapshot a worker progress event belongs to (set while one loads). */
  #loading: string | null = null;
  #workerStage(phase: string, label?: string) {
    const st = stageOfWorkerPhase(phase);
    const verifying = /^Verifying (\S+)/.exec(label ?? "")?.[1];
    const subject = st.stage === "snapshot" || st.stage === "modules" ? this.#loading ?? undefined : st.stage === "runtime" ? verifying : undefined;
    return { ...st, ...(subject ? { subject } : {}) };
  }

  /** Every boot failure carries its cause (docs/EMBEDDING.md §7.2), not only
   * the runtime's and the snapshots': the host's `files()` fetch,
   * `beforeArm` — classified at the step it failed in (a cause the step
   * attached itself wins). The message is unchanged. */
  async start(): Promise<void> {
    try {
      await this.#boot();
    } catch (err) {
      const subject = this.#loading;
      const failed = failedAt(err, { stage: this.#bootStage ?? "files", ...(subject ? { subject } : {}) });
      // HARDENING #63: the relay's reboot of this page downloads these first.
      if ((failed.cause as FailureCause).kind === "network") noteBootNetworkFailure(this.artifacts, this.snapshots);
      throw failed;
    }
  }

  async #boot(): Promise<void> {
    const a = this.artifacts;
    const ui = this.ui;
    // A pre-open snapshot of another runtime fails the boot HERE (HARDENING
    // #62), with the cause the worker's refusal gives: before the runtime's
    // 2 GiB commit and a byte of any snapshot. The worker refused
    // it only after both, and the relay's three retries paid them three times.
    for (const name of this.snapshots) {
      const cause = refuseUnpairedSnapshot(a, name, ui);
      if (cause) throw Object.assign(new Error(`snapshot '${name}' failed to load`), { cause });
    }
    // HARDENING #100: an opt-in entry boots only from a complete raw region (docs/EMBEDDING.md §7.4 "Cached-only
    // loads"), checked here, before any download and before the runtime commits memory. A session never downloads or
    // streams one: only the visitor's click does (prefetchRaw's `optIn`). A stored region whose size this page cannot
    // read now passes: it may be held, not gone, and the worker's open decides it (a bounded wait while it is held).
    for (const name of this.snapshots) {
      const cause = await refuseUncachedOptIn(a, name, ui);
      if (cause) throw Object.assign(new Error(`snapshot '${name}' failed to load`), { cause });
    }
    // The previous boot of this page failed with a network-kind cause
    // (HARDENING #63): download each pre-open snapshot the cache lacks BEFORE
    // the runtime, and reject with the download's network cause before any
    // runtime exists. The relay's reboots of a lasting cut each booted a 2 GiB
    // runtime that died at its first snapshot. A first attempt, and a
    // snapshot already cached, boot as before.
    // A pre-boot prefetch that could not decide (silence, another tab's
    // write, a non-network error) is not run again by the load below: the
    // checker streams the region at once instead of a second 3 min wait.
    const prefetched = new Set<string>();
    this.#bootStage = "snapshot";
    for (const name of this.snapshots) {
      this.#loading = name;
      const r = await downloadBeforeBoot(a, name, ui, this.#busyWaitMs !== undefined ? { busyWaitMs: this.#busyWaitMs } : {});
      this.#loading = null;
      if (r === "undecided") prefetched.add(name);
      else if (r) throw Object.assign(new Error(`snapshot '${name}' failed to load`), { cause: r });
    }
    this.#bootStage = "runtime";
    // HARDENING #100: a worker older than cached-only loads ignores `stream: false` and would stream an opt-in region.
    // Ask this session's fresh worker before its runtime commits a byte (an opt-in commit is gigabytes, lib #15), and
    // refuse an older one as the stale page it is, as R3's guard below refuses one that ignored leanOptions. The relay's
    // replacement session loads the current scripts.
    const cachedOnly = this.snapshots.filter((n) => { const e = a.snapshots?.snapshots.find((s) => s.name === n); return e !== undefined && isOptIn(e); });
    if (cachedOnly.length > 0) {
      const caps = await this.lean.request<Capabilities>("capabilities");
      if (caps?.cachedOnlyLoads !== true) {
        throw Object.assign(new Error(`lean.worker.js cannot load ${cachedOnly.join(", ")} from this browser's storage only: the served worker scripts predate cached-only loads (a deploy mixed versions; reload)`), { code: WORKER_DEP_MISMATCH });
      }
    }
    // The device-derived reservation ladder under the cap; a cap below every
    // rung becomes the sole candidate, so a small cap never yields an empty
    // ladder (which would make boot fail instead of reserving less).
    const under = memoryCandidates().filter((b) => b <= this.maximumBytes);
    ui.busy("starting Lean", { stage: "runtime" });
    const ready = await this.lean.boot({
      runtime: a.runtime,
      memory: { initialBytes: this.#initialBytes, maximumCandidates: under.length ? under : [this.maximumBytes] },
      // D1: no library pack, empty LEAN_PATH: every environment is a snapshot, and a resident FileWorker never
      // imports an olean (the kernel refuses a header nothing loaded covers).
      leanPath: "",
      packs: [],
      ...(this.#leanOptions !== undefined ? { leanOptions: this.#leanOptions } : {}),
    });
    // R3's guard: a worker script older than leanOptions ignores them and runs Lean without them. It echoes no
    // argv, so refuse it here, before any snapshot loads, as the stale page it is (the relay's replacement
    // session loads the current scripts).
    const requested = Array.isArray(this.#leanOptions) ? this.#leanOptions : [];
    const ignored = requested.filter((o) => !ready?.argv?.includes(`-D${o}`));
    if (ignored.length > 0) {
      throw Object.assign(new Error(`lean.worker.js ignored leanOptions ${ignored.join(", ")}: the served worker scripts predate them (a deploy mixed versions; reload)`), { code: WORKER_DEP_MISMATCH });
    }
    const committed = ready?.memory?.initialBytes;
    if (typeof committed === "number" && committed > 0) this.#initialBytes = committed;
    // HARDENING #99: a session whose environment raised its ceiling says so once when the browser reserved less (a
    // refused rung, or a device ladder that stops lower; the worker reports the rung it made). It boots anyway, and
    // heavy work may then reach the smaller cap. A ceiling that is not a ladder rung warns on every boot, which is
    // how a mistyped value shows.
    const reserved = ready?.memory?.maximumBytes;
    if (this.#ceilingRaised && typeof reserved === "number" && reserved > 0 && reserved < this.maximumBytes) {
      console.warn(`[qed64] this session's environment (${this.snapshots.join(" + ")}) asks for a memory ceiling of ${+(this.maximumBytes / GiB).toFixed(2)} GiB; the browser reserved ${+(reserved / GiB).toFixed(2)} GiB, so heavy work may restart the checker`);
    }
    const qs: Qed64Session = { session: this.lean, loadedSnapshots: new Set() };
    this.#bootStage = "snapshot";
    for (const name of this.snapshots) {
      this.#loading = name;
      const ok = await loadSnapshotForBoot(a, qs, name, ui, this.#busyWaitMs !== undefined ? { busyWaitMs: this.#busyWaitMs } : {}, prefetched.has(name));
      this.#loading = null;
      if (!ok) {
        throw Object.assign(new Error(`snapshot '${name}' failed to load`), {
          cause: qs.lastFailure ?? { kind: "other", stage: "snapshot", subject: name, message: `snapshot '${name}' failed to load` },
        });
      }
    }
    this.#bootStage = "files";
    const files = typeof this.#files === "function" ? await this.#files() : this.#files;
    if (files && files.length > 0) {
      ui.progress(`preparing ${files.length} session file${files.length === 1 ? "" : "s"}`, { stage: "files", step: "write" });
      await this.lean.writeFiles(files);
    }
    if (this.#beforeArm) await this.#beforeArm(this.lean);
    // Deliberately no arm() here: the relay arms after its replay (§2.3 BootOk).
  }
}
