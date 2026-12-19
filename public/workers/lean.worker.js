/* QED64 Lean worker — runs the real wasm64 Lean 4 compiler in this Worker.
 *
 * Two execution modes over one Emscripten runtime:
 *
 *  - persistent: boot once (runtime init + WORKERFS pack mounts), then serve
 *    repeated `compile` requests through the fork's `lean_wasm_compile`
 *    export. The first compile for an import set pays the import; later
 *    compiles reuse the resident environment and take milliseconds.
 *
 *  - oneshot: a full CLI run (argv → main → exit) for batch checking. The
 *    runtime tears itself down afterwards (EXIT_RUNTIME=1), so the host must
 *    discard this Worker after a oneshot completes.
 *
 * Pointer discipline (wasm64): every i64-typed wasm export parameter MUST be
 * a BigInt, and i64 returns come back as BigInt. JS-side helpers normalize at
 * the boundary; addresses are < 2^53 (16 GiB cap), so Number is safe for
 * arithmetic once converted. Verified-materialization and WORKERFS patterns
 * follow the Browser64 evidence (wasm64-lean-codex, Apache-2.0).
 */

"use strict";

const PROTOCOL = 1;
const PAGE = 65536;

let state = "idle"; // idle → booting → ready → compiling | exhausted | dead
let M = null; // the live Emscripten module (window.Module is the glue's)
// Emscripten reads print/printErr ONCE at startup; route through this sink so
// each compile can claim the output stream.
let sink = null;

// ---------------------------------------------------------------------------
// LSP mode (the resident FileWorker, patch 0031; opened by the front door
// below once the page arms it)
//
// The Lean FileWorker writes Content-Length-framed JSON-RPC to stdout. Frames
// are read BYTE BY BYTE (spec W1): `installStdoutTap` swaps the stdout TTY's
// ops so every byte reaches the shared decoder in lsp-frames.js the moment
// it is written. The glue's default `put_char` buffers until byte 10 and a
// frame body has no trailing newline, so under the old print() path the last
// frame of every burst sat in the TTY buffer until the NEXT write — the
// "stuck last frame" that the resident probe's tickler existed to flush
// (bug 1, HARDENING #27). Frames are byte-exact now: no newline heuristics,
// no CR/LF skipping, no orphan resync. Non-frame stdout bytes (library
// progress lines until the kernel's trace import lands, spec K3) surface as
// `log` events and are counted for the gate's `nonFrameStdoutBytes === 0`
// assertion.
// ---------------------------------------------------------------------------
// The decoder is shared with Node's resident-probe (one parser, not two that
// drift — architecture review A1). Absent only under the vitest vm harness,
// which loads lsp-frames.js into the sandbox itself. memory64-probe.js
// (globalThis.Qed64Memory64) is loaded the same way, eagerly: it is the one
// source of the Memory64 probe bytes, shared with the page library
// (lib/client.ts imports the same file), and capabilities() needs it.
// worker-constants.js (globalThis.Qed64WorkerConstants), the Lean policy (the
// resident loop's default command line and the thread budget, architecture
// review R3), is loaded the same way, eagerly, and shared with resident-probe
// and thread-storm-probe.
//
// lsp-front-door.js is deliberately NOT loaded here: it is imported lazily by
// `frontDoorApply` on the first `lsp`/`lsp-arm` message. A consumer that only
// ever compiles (batch `compile` + `write-files`; a consumer stages
// closure.json's `workers` set from its own pin (lean4game's
// scripts/stage-workers.sh), so an older pin's set lacks newer scripts) never
// loads it; an unconditional import of a file such a closure lacks would
// throw at script load, never post {type:"boot"}, and hang every session
// (review fix 3). The three eager loads below post WORKER_DEP_MISSING before
// they throw, so a closure without one of them dies with a named cause
// instead of hanging.
// The worker-script set's interface revision (docs/EMBEDDING.md §7.7): the
// five scripts are served by stable names and cached independently, so a
// deploy between this script's load and a sibling's can pair two versions; a
// sibling of another revision is refused (WORKER_DEP_MISMATCH), never run.
const WORKER_REVISION = "1";
function checkSibling(name, mod) {
  if (mod && mod.REVISION === WORKER_REVISION) return;
  const error = new Error(`${name} is revision ${mod ? JSON.stringify(mod.REVISION) : "missing"}, lean.worker.js needs ${WORKER_REVISION} (a deploy mixed versions; reload)`);
  fail(undefined, error, "WORKER_DEP_MISMATCH", false);
  throw error;
}
function loadSibling(name, load, published) {
  try {
    load();
  } catch (error) {
    fail(undefined, new Error(`lean.worker.js needs ${name} served beside it: ${error && error.message ? error.message : error}`), "WORKER_DEP_MISSING", false);
    throw error;
  }
  checkSibling(name, published());
}
if (typeof importScripts === "function") {
  loadSibling("lsp-frames.js", () => importScripts("lsp-frames.js"), () => globalThis.Qed64LspFrames);
  loadSibling("memory64-probe.js", () => importScripts("memory64-probe.js"), () => globalThis.Qed64Memory64);
  loadSibling("worker-constants.js", () => importScripts("worker-constants.js"), () => globalThis.Qed64WorkerConstants);
}
let lspMode = false;
let lspFrames = null; // Qed64LspFrames.LspFrameDecoder, created by installStdoutTap

/** Route stdout bytes: frames to the decoder in LSP mode, otherwise the
 * glue's line-buffered path (batch compile diagnostics, boot output, and the
 * `[WASM INIT]` progress the snapshot loader parses all consume LINES —
 * HARDENING #5). Installed after FS.init has opened the standard streams:
 * `/dev/stdout` is a symlink to `/dev/tty` (device 5,0) whose ops object is
 * shared by every open stream, and `TTY.stream_ops.write` calls
 * `ops.put_char` once per byte — including writes proxied from pthreads. The
 * glue does NOT honour `Module.stdout` (verified: zero occurrences in the
 * served lean.js), so this internal is the only per-byte hook; a missing
 * TTY fails the boot loudly rather than silently reverting to line framing. */
function installStdoutTap() {
  const ttys = typeof TTY !== "undefined" && TTY.ttys ? TTY.ttys : (M.TTY && M.TTY.ttys);
  const dev = M.FS && typeof M.FS.makedev === "function" ? M.FS.makedev(5, 0) : (5 << 8) | 0;
  const tty = ttys && ttys[dev];
  if (!tty || !tty.ops || typeof tty.ops.put_char !== "function") {
    throw new Error("stdout tap: the glue's TTY for /dev/stdout is not in scope (per-byte LSP framing impossible)");
  }
  lspFrames = new Qed64LspFrames.LspFrameDecoder({
    onFrame: (body) => {
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        event(null, "log", { stream: "stderr", text: `lsp: unparseable ${body.length}-char frame` });
        return;
      }
      // Liveness first (HARDENING #52): any frame proves the Lean side
      // alive, and a probe's answer is the host's own — never the machine's
      // or the page's.
      if (liveness !== null) {
        const seen = livenessServerFrame(liveness, msg, performance.now());
        if (seen.resumedAfterMs !== null) livenessLog(`output resumed ${Math.round(seen.resumedAfterMs)} ms into the stall's grace window`);
        if (seen.probe || seen.resumedAfterMs !== null) publishLiveness();
        if (seen.probe) return;
      }
      // Every server frame goes through the machine (inbound version
      // rebasing, status from fileProgress/headerStatus — §2.2(e)): the loop
      // only ever opens from the front door, so one exists whenever the tap
      // is live.
      frontDoorApply({ kind: "server", msg });
    },
    onJunk: (line) => event(null, "log", { stream: "stdout", text: line }),
  });
  const orig = tty.ops;
  tty.ops = {
    ...orig,
    put_char(t, val) {
      if (!lspMode) {
        orig.put_char(t, val);
        return;
      }
      // A line begun before LSP mode started still belongs to the line path.
      if (t.output && t.output.length > 0) orig.fsync(t);
      // `null` is the glue's flush signal, never data; every other value is
      // one stream byte — NUL included, unlike the glue's default sink, so
      // Content-Length accounting stays byte-exact (Json.compress escapes
      // control characters today; the invariant is kept explicit anyway).
      if (val !== null) lspFrames.push(val);
    },
  };
}

// ---------------------------------------------------------------------------
// Resident FileWorker transport (patch 0031, docs/RESIDENT-WORKER-PLAN.md):
// the REAL `lean --worker` loop runs on the application pthread and reads
// stdin from a futex ring in shared memory; stdout keeps the normal proxied
// path, so the per-byte tap above serves it unchanged.
// ---------------------------------------------------------------------------
// 64 MiB (spec W4; pump-removal assessment gap 6): the wire is full-text
// (change=1), so every didChange carries the whole document, and a frame over
// half the ring (32 MiB) is refused with a structured error instead of
// parking the pump forever. The old 4 MiB cap refused documents past 2 MiB —
// an order of magnitude outside the product envelope, but a refusal the
// editor could not explain. The ring is one wasm allocation per session.
const RESIDENT_RING_CAP = 64 << 20;
const RESIDENT_IDX = { READ: 0, WRITE: 1, CLOSED: 2, WAKE: 3 };
let residentRingPtr = 0; // control words at ptr, byte ring at ptr + 16
let residentMode = false;
/** The resident loop's command line, fixed at boot: worker-constants.js's defaults with the page's `leanOptions`
 * merged by name (R3); echoed in `ready.argv`. null until a boot. */
let loopArgv = null;
const residentEncoder = new TextEncoder();

function residentViews() {
  const buf = bootMemory.buffer; // re-take every call: shared-memory growth swaps it
  return {
    ctrl: new Int32Array(buf, residentRingPtr, 4),
    bytes: new Uint8Array(buf, residentRingPtr + 16, RESIDENT_RING_CAP),
  };
}

/** Non-blocking ring write. This outer worker IS the Emscripten main thread
 * (it services proxied stdout/FS from Lean's pthreads), so it must never
 * Atomics.wait; a full ring is polled instead. Frames are small. */
// FIFO: frames are written whole and in order. A frame that meets a full ring
// parks the pump (setTimeout) and NOTHING else may write meanwhile — without
// the queue, the next send's bytes landed between two halves of the parked
// frame and the worker's LSP stream was corrupted (architecture review C11).
const residentQueue = [];
let residentPumping = false;
/** A frame larger than half the ring could never be written without the
 * consumer draining mid-frame, and a parked pump blocks every later send:
 * refuse it (with `.bytes`) before it is queued. The front door counts the
 * refusal (`status.ring.refused`) and logs it; the machine's version
 * bookkeeping already moved on, so the next full-text didChange resyncs the
 * FileWorker's document. */
function residentCheckFrame(payload) {
  if (payload.length > RESIDENT_RING_CAP / 2) {
    throw Object.assign(
      new Error(`frame of ${payload.length} bytes exceeds half the ${RESIDENT_RING_CAP}-byte stdin ring`),
      { bytes: payload.length },
    );
  }
  return payload;
}
/** Enqueue one whole frame; `done` fires after its LAST byte is in the ring
 * (the completion ack, spec W4). `abort(error)` fires instead if the worker
 * dies while the frame is queued or parked — the ack must FAIL then, not
 * hang until the port terminates the worker. */
function residentRingWrite(payload, done, abort) {
  residentCheckFrame(payload);
  if (died) throw new Error("resident FileWorker is dead; dispose and boot a new worker");
  residentQueue.push({ payload, done, abort, off: 0 });
  if (!residentPumping) residentPump();
}
function residentPump() {
  residentPumping = true;
  const { ctrl, bytes } = residentViews();
  while (residentQueue.length > 0) {
    const item = residentQueue[0];
    while (item.off < item.payload.length) {
      const read = Atomics.load(ctrl, RESIDENT_IDX.READ);
      const write = Atomics.load(ctrl, RESIDENT_IDX.WRITE);
      const free = (read - write - 1 + RESIDENT_RING_CAP) % RESIDENT_RING_CAP;
      if (free === 0) {
        // Parked: the front door holds later didChanges (newest wins) until
        // the ring drains instead of queueing one elaboration per keystroke
        // behind a full ring (§2.4). Stay pumping; resume this item.
        if (frontDoor && !ringBusy) { ringBusy = true; frontDoorApply({ kind: "ring", busy: true }); }
        setTimeout(residentPump, 2);
        return;
      }
      const n = Math.min(free, RESIDENT_RING_CAP - write, item.payload.length - item.off);
      bytes.set(item.payload.subarray(item.off, item.off + n), write);
      item.off += n;
      Atomics.store(ctrl, RESIDENT_IDX.WRITE, (write + n) % RESIDENT_RING_CAP);
      Atomics.add(ctrl, RESIDENT_IDX.WAKE, 1);
      Atomics.notify(ctrl, RESIDENT_IDX.WAKE);
    }
    residentQueue.shift();
    if (item.done) item.done();
  }
  residentPumping = false;
  // Drained after a park: release the front door's backlog (it re-enters
  // residentRingWrite → residentPump, which is fine now that pumping is off).
  if (ringBusy) { ringBusy = false; if (frontDoor) frontDoorApply({ kind: "ring", busy: false }); }
}

function residentFrame(json) {
  const body = residentEncoder.encode(json);
  const header = residentEncoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
  const frame = new Uint8Array(header.length + body.length);
  frame.set(header, 0);
  frame.set(body, header.length);
  return frame;
}

/** Open the resident loop: ring + callMain("--worker"), for the front door
 * (§2.4 Ready → Open); the caller writes the opening sequence. Throws before
 * any state change, except for a start that exited (a non-zero status from
 * callMain), after which the runtime is spent and the caller dies. */
function residentOpenLoop() {
  if (state !== "ready") throw new Error(`Worker is '${state}', not ready.`);
  // One worker, one session (W2): after `died` the runtime's session is gone
  // and the latch has fired, so a second loop here could never report its
  // own death — refuse rather than swallow it (the C10 class).
  if (died) throw new Error("worker already died; dispose and boot a new worker");
  if (typeof M._lean_browser64_configure_input_ring !== "function" ||
      typeof M._lean_wasm_shell_mark_preinitialized !== "function" ||
      typeof M.callMain !== "function") {
    throw new Error("runtime lacks the resident transport exports (patch 0031)");
  }
  if (residentMode) throw new Error("resident FileWorker already started in this process");
  lspMode = true;
  // Boot already ran the full Lean initialization sequence; main must not
  // initialize (or ever finalize) again.
  M._lean_wasm_shell_mark_preinitialized();
  const raw = M._malloc(asPtr(16 + RESIDENT_RING_CAP));
  residentRingPtr = Number(asPtr(raw));
  const status = M._lean_browser64_configure_input_ring(asPtr(raw), RESIDENT_RING_CAP);
  if (Number(status) !== 0) throw new Error(`resident stdin ring rejected (${status})`);
  residentMode = true;
  // Fixed at boot (R3); a loop opened without a boot (the unit harnesses) runs the defaults.
  const started = M.callMain([...(loopArgv ?? Qed64WorkerConstants.RESIDENT_ARGV)]);
  // HARDENING #98: callMain starts Lean's main thread (PROXY_TO_PTHREAD) and returns 0 while the loop runs there.
  // When that thread cannot be created, the glue swallows the exit and returns its status instead: 6 (EAGAIN) with
  // no panic line on a runtime with the kernel's W1 fix (on an earlier one the thread guard has already died). The
  // loop never ran, so this is the session's death now, not a 22 s wedge verdict later.
  if (typeof started === "number" && started !== 0) {
    throw Object.assign(new Error(`Lean's main thread was not created: lean --worker exited with code ${started} as it started`), { exitStatus: started });
  }
}

// ---------------------------------------------------------------------------
// Resident front door (§2.4; pure machine in lsp-front-door.js). The page's
// `lsp` request is fire-and-forget — no requestId, no per-message ack: the
// machine queues from script load, opens the loop on the first didOpen once
// ARMED, and this host performs exactly the effects `step` returns. The host
// also owns the two data the machine cannot know — ring backpressure and the
// pthread pool — and merges them into one `status` event per change
// (§2.2(e)) plus a 2 s heartbeat once the loop is open (§2.2(f)); their loss
// is the ONLY death signal the page derives from time (§2.2 L2).
//
// Booting → Ready is an explicit `lsp-arm` request from the PAGE, not the
// wasm boot's success: the page still loads its snapshots (init, mathlib)
// AFTER `boot` resolves, and lean4monaco's initialize/didOpen arrive while
// that happens. Fed at wasm-boot success, a queued didOpen opened the loop
// before the page's loadSnapshot calls, which the K-i guard then refused
// (BAD_STATE → BootFailed → reboot → the same race → breaker), or the loop
// start met `state === "compiling"` and killed the session. The page arms as
// the LAST step of its session start (§2.3 BootOk: replay, then arm), so
// `booted` cannot precede a snapshot load (review fix 1).
// ---------------------------------------------------------------------------
let frontDoor = null; // machine state; null until the page speaks `lsp`
let frontDoorArmed = false; // set by `lsp-arm`; the one Booting → Ready fact
let frontDoorRefused = false; // lsp-front-door.js missing or of another revision (posted once)
let ringBusy = false;
let heartbeat = null;
let hostStatus = { phase: "booting", version: null, header: null, dropped: 0 };
let lastStatusJson = "";
let ringRefused = 0; // frames over cap/2 the ring refused (a > 32 MiB document)

// ---------------------------------------------------------------------------
// Lean-side liveness (docs/HARDENING.md #52). The heartbeat above proves only
// that THIS JS thread runs; every Lean pthread can be frozen behind it — the
// observed failure: a proxied call from a Lean pthread to this (Emscripten
// main) thread whose mailbox wakeup is never delivered leaves the caller
// blocked forever, and the mailbox's notification flag stays PENDING, so no
// later sender notifies again: every Lean thread stops at its next proxied
// call (thread creation, an output frame). The page then shows "elaborating"
// forever with the heartbeat ticking.
//
// Four mechanisms:
//  * MESSAGE MAILBOX (from boot, `instrumentRuntimeMailbox`): pthreads notify
//    this thread's mailbox by postMessage, never Atomics.waitAsync. In EITHER
//    mode a lost notification leaves the flag PENDING until something serves
//    the mailbox. The difference is what remains after that: the glue arms ONE
//    waitAsync waiter here and re-arms it only from that waiter's own
//    resolution, so a lost resolution also leaves no waiter armed and every
//    later wakeup is lost too (storm E1: one dropped wakeup, a raw mailbox
//    check served the queue and the session froze again at once). In message
//    mode — the glue's own mode where waitAsync is missing (pre-91 Chromium,
//    older Firefox) — each NONE→PENDING edge posts its own message, so once
//    the mailbox has been served the next send notifies normally again.
//  * MAILBOX KICK (every tick while the loop is open): serve this thread's
//    mailbox directly (`_emscripten_check_mailbox`: one store and an
//    empty-queue check when nothing is pending). It is the mechanism that
//    heals a lost notification; a delivered one is unaffected (whoever runs
//    first finds the queue, the other finds nothing). A healed wakeup is not
//    counted: the count read the notification word through a regex over the
//    glue's source text, and it never fired in the field (architecture
//    review R7a, 2026-11). `status().liveness.rescues` stays 0.
//  * PROBE: while work is owed (phase `elaborating`; `starting` with the
//    document open, i.e. the loop open and no first fileProgress yet; a
//    forwarded client request unanswered) and no server frame has arrived for
//    `probeAfterMs`, write a request the FileWorker answers at once whatever
//    it is elaborating (an unknown method, with params: the main loop's
//    error reply through the normal output path). A frame — any frame —
//    proves the Lean side alive. No frame for `wedgeAfterMs` after the probe
//    is a STALL (logged); still nothing `graceMs` later, the session is dead
//    (`died` reason "wedged") and the relay reboots and replays the text as
//    for any crash. A long or even non-terminating elaboration answers the
//    probe, so it is never mistaken for a wedge. The probe's id is a private
//    string the machine and the page never see, and it is only ever written
//    after the didOpen (the FileWorker reads initialize and didOpen before its
//    main loop; anything else in their place kills it).
//  * EXIT: a FileWorker exit reaches this thread as a proxied `_proc_exit` /
//    `exitOnMainThread`; with the runtime keepalive held (load-bearing, see
//    onRuntimeInitialized) the glue never calls `onExit` and swallows the
//    ExitStatus, leaving the exiting thread blocked. The instrumented
//    proxied-function table reports it as `died` reason "exit" (the table's
//    `_proc_exit` and `exitOnMainThread` entries, matched by identity at any
//    index).
// ---------------------------------------------------------------------------
const LIVENESS = {
  tickMs: 1000,
  probeAfterMs: 6000,
  wedgeAfterMs: 12000,
  graceMs: 4000,
  requestTtlMs: 10 * 60 * 1000, // forget a forwarded request never answered (not a liveness signal)
};
const LIVENESS_PROBE_PREFIX = "qed64:liveness:";
const LIVENESS_PROBE_METHOD = "$/qed64/liveness";

/** Pure liveness bookkeeping (tests drive it with a fake clock). */
function createLiveness(now, cfg = LIVENESS) {
  return {
    cfg, lastFrameAt: now, outstanding: new Map(), probe: null, stalledAt: 0, seq: 0,
    counters: { probes: 0, answered: 0, stalls: 0, resumed: 0, rescues: 0 }, // rescues: always 0 since R7a (kept for v1 readers of status().liveness)
  };
}
/** A request the host wrote to the ring on the client's behalf. `initialize`
 * is consumed by the FileWorker without an answer, so it is not tracked. */
function livenessClientRequest(L, msg, now) {
  if (msg && msg.id !== undefined && typeof msg.method === "string" && msg.method !== "initialize") L.outstanding.set(msg.id, now);
}
/** A frame decoded from the FileWorker's stdout. `probe`: the frame is a
 * liveness probe's answer (the host swallows it); `resumedAfterMs`: the
 * frame ended a stall, this long after it began (else null). */
function livenessServerFrame(L, msg, now) {
  L.lastFrameAt = now;
  let resumedAfterMs = null;
  if (L.stalledAt) { resumedAfterMs = now - L.stalledAt; L.stalledAt = 0; L.counters.resumed += 1; }
  let probe = false;
  if (msg && msg.id !== undefined && msg.method === undefined) {
    L.outstanding.delete(msg.id);
    if (typeof msg.id === "string" && msg.id.startsWith(LIVENESS_PROBE_PREFIX)) {
      if (L.probe && L.probe.id === msg.id) L.probe = null;
      L.counters.answered += 1;
      probe = true;
    }
  }
  return { probe, resumedAfterMs };
}
/** One watchdog tick → null | {kind:"probe", msg} | {kind:"stall", silentMs} | {kind:"dead", silentMs}.
 * `docOpen`: the didOpen is in the ring (the front door has a document). */
function livenessTick(L, now, phase, docOpen) {
  for (const [id, at] of L.outstanding) if (now - at > L.cfg.requestTtlMs) L.outstanding.delete(id);
  const owed = phase === "elaborating" || (phase === "starting" && docOpen === true) || L.outstanding.size > 0 || L.probe !== null;
  if (!owed) return null;
  const silentMs = now - L.lastFrameAt;
  if (L.stalledAt) return now - L.stalledAt >= L.cfg.graceMs ? { kind: "dead", silentMs } : null;
  if (L.probe === null) {
    if (silentMs < L.cfg.probeAfterMs) return null;
    L.seq += 1;
    L.probe = { id: `${LIVENESS_PROBE_PREFIX}${L.seq}`, sentAt: now };
    L.counters.probes += 1;
    return { kind: "probe", msg: { jsonrpc: "2.0", id: L.probe.id, method: LIVENESS_PROBE_METHOD, params: {} } };
  }
  if (now - Math.max(L.probe.sentAt, L.lastFrameAt) >= L.cfg.wedgeAfterMs) {
    L.stalledAt = now;
    L.counters.stalls += 1;
    return { kind: "stall", silentMs };
  }
  return null;
}

let liveness = null; // createLiveness(...) while the resident loop is open
let livenessTimer = null;
let livenessPublished = "";

// The runtime thread's mailbox as instrumented at boot: its notification mode and the FileWorker exit hook.
// `exitEntries`: each hooked table entry, `{ name, index }` (K6).
const runtimeMailbox = { mode: "as built", exitHooked: false, exitEntries: [] };

/** The glue's two entries a FileWorker exit reaches this thread through (HARDENING #52): `_proc_exit` (the main
 * loop's own exit, proxied SYNC) and `exitOnMainThread` (a C `exit()` on any thread, proxied async). Found in the
 * proxied-function table by identity, wherever the glue put them; never by position (K6). */
const EXIT_ENTRY_NAMES = Object.freeze(["_proc_exit", "exitOnMainThread"]);

/** Boot (preRun, i.e. before initRuntime: the main thread's mailbox init, a
 * static constructor, arms the first waiter and reads the mode then). The
 * glue is a classic script, so its top-level vars are properties of this
 * global; a MODULARIZE glue keeps them factory-local, and then everything
 * is left as built (logged; the probe still applies). It also puts the
 * thread guard on the glue's spawnThread (HARDENING #98) before any thread
 * exists. */
function instrumentRuntimeMailbox() {
  const T = self.proxiedFunctionTable;
  if (Array.isArray(T)) {
    const nameOf = new Map();
    for (const name of EXIT_ENTRY_NAMES) if (typeof self[name] === "function") nameOf.set(self[name], name);
    for (let i = 0; i < T.length; i++) {
      const fn = T[i];
      const name = typeof fn === "function" ? nameOf.get(fn) : undefined;
      if (name === undefined) continue; // every other entry is left as the glue built it
      runtimeMailbox.exitEntries.push({ name, index: i });
      // Both throw ExitStatus (swallowed by the glue); report the death first.
      T[i] = function proxiedExit(code) {
        if (residentMode && !died) die(Number(code), "exit", `lean --worker exited with code ${Number(code)}`);
        return fn.apply(this, arguments);
      };
    }
  }
  // Hooked only when BOTH are: one missing is a death nobody reports, and the boot line names which.
  runtimeMailbox.exitHooked = EXIT_ENTRY_NAMES.every((n) => runtimeMailbox.exitEntries.some((e) => e.name === n));
  if (typeof self.waitAsyncPolyfilled === "boolean" && typeof self.checkMailbox === "function") {
    self.waitAsyncPolyfilled = true;
    runtimeMailbox.mode = "message";
  }
  guardThreadSpawns(); // HARDENING #98
  return runtimeMailbox;
}

/** The instrumentation's boot line. The widgets showcase's field capture matches only its prefix
 * (`[boot] runtime mailbox` / `[boot] WARNING`). */
function mailboxBootLine(m) {
  const where = EXIT_ENTRY_NAMES.map((n) => {
    const at = m.exitEntries.filter((e) => e.name === n).map((e) => `[${e.index}]`);
    return at.length ? `${n} at ${at.join(", ")}` : `${n} not found`;
  }).join(", ");
  return m.mode === "message" && m.exitHooked
    ? `[boot] runtime mailbox: message notifications (no Atomics.waitAsync); FileWorker exit hooked (${where})`
    : `[boot] WARNING: runtime mailbox partly instrumented (mode ${m.mode}; exit hook: ${where})`;
}

// ---------------------------------------------------------------------------
// Thread guard (docs/HARDENING.md #98; the kernel's W1). At the wasm heap's
// cap, Emscripten's __pthread_create (pthread_create.c:160-161, emsdk 6.0.5
// and 7.0.0 alike) gets NULL for the new thread's ~8 MiB block and zeroes it
// anyway: the start of memory, with the runtime's native-symbol table header
// (kernel 0039) in it. It builds the thread at address 0, reports success,
// and the glue's spawnThread gets pthread_ptr 0. No allocation returns
// address 0, so pthread_ptr 0 IS that failure, and the memory is already
// overwritten: the session dies (reason "crash", in words lib/failure.ts reads
// as `oom`) and nothing is spawned (6 = EAGAIN, the glue's own answer when it
// has no Worker; __pthread_create undoes its bookkeeping for it). The
// tripwire is a backup for the guard: each liveness tick reads the table's
// entry count through the runtime's own export and dies when it has left its
// boot value, which catches a wipe that no spawn reported. A runtime with the
// kernel's fix (EAGAIN before the memset: Lean's own out-of-memory panic)
// trips neither.
// ---------------------------------------------------------------------------
const NULL_THREAD_DEATH = "out of memory: a new thread got no memory (pthread_ptr 0)";
const THREAD_GUARD_ODD_SPAWN = "[boot] WARNING: thread guard: a spawn without a numeric pthread_ptr (the glue changed shape); passed through unguarded";
/** `spawns`: spawnThread calls the wrapper saw; `nullSpawns`: those with pthread_ptr 0; `oddSpawns`: those without a
 * number or BigInt pthread_ptr (passed through); `armedCount`: the table count at boot, null without a tripwire. */
const threadGuard = { wrapped: false, spawns: 0, nullSpawns: 0, oddSpawns: 0, armedCount: null };

/** Wrap the glue's spawnThread where the glue reads it: a classic script's top-level `var` is a property of this
 * global, and the glue calls it by its free name at call time (___pthread_create_js; the pthread message handler's
 * spawn command), so the wrapper sees every spawn, a pthread's own (proxied to this thread) included. Once, from
 * instrumentRuntimeMailbox. A glue without a writable global spawnThread is left as built (the boot line warns). */
function guardThreadSpawns() {
  const spawn = self.spawnThread;
  if (threadGuard.wrapped || typeof spawn !== "function") return threadGuard;
  const guarded = function guardedSpawnThread(threadParams) {
    threadGuard.spawns += 1;
    const ptr = threadParams !== null && threadParams !== undefined ? threadParams.pthread_ptr : undefined;
    if (typeof ptr !== "number" && typeof ptr !== "bigint") {
      // A glue that renamed or moved the field: nothing here can tell a NULL block, so the spawn goes on as built,
      // counted and named once rather than guarded by a guess.
      threadGuard.oddSpawns += 1;
      if (threadGuard.oddSpawns === 1) {
        try {
          event(null, "log", { stream: "stderr", text: THREAD_GUARD_ODD_SPAWN });
        } catch { /* a log line must never cost the spawn */ }
      }
      return spawn.apply(this, arguments);
    }
    if (Number(ptr) !== 0) return spawn.apply(this, arguments);
    threadGuard.nullSpawns += 1;
    try {
      memCheckpoint("null-thread"); // posted before `died`: a line after it is lost once the page disposes the session
      die(null, "crash", NULL_THREAD_DEATH);
    } catch {
      /* the creating thread waits on this reply inside a proxied call: it gets 6 whatever the death's own report did */
    }
    return 6; // EAGAIN: no Worker taken, PThread.pthreads untouched, no thread on the zeroed block
  };
  try {
    self.spawnThread = guarded;
  } catch {
    /* a read-only binding: left as built */
  }
  threadGuard.wrapped = self.spawnThread === guarded;
  return threadGuard;
}

/** The runtime's native-symbol table entry count: kernel 0039's `lean_wasm_symtab_count` through the export
 * `lean_wasm_symtab_stats(8)`, a lock-free read from any thread; null without the export or on a failed read. The
 * export finds the count where each runtime linked it (0x400 on lean-v4.36.0-e4ef493; 0x520 on b081e7c and 0x540 on
 * 0bf1fb2, whose 0x400 holds the runtime thread's live TLS), so no address is assumed and no heap view outlives a
 * memory growth. */
function symtabCount(mod) {
  const stats = mod && typeof mod._lean_wasm_symtab_stats === "function" ? mod._lean_wasm_symtab_stats : null;
  if (stats === null) return null;
  try {
    const n = Number(stats(8));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Boot (the runtime-initialized hook, before Lean starts a thread): arm with the count the runtime starts with. No
 * export, or no positive count: no tripwire. */
function armThreadTripwire(mod = M) {
  const n = symtabCount(mod);
  threadGuard.armedCount = n !== null && n > 0 ? n : null;
  return threadGuard;
}

/** The liveness tick's first check, the guard's backup: true when the count has left its boot value, which is the
 * session's death. A read that fails is not a trip. */
function threadTripwire(mod = M) {
  if (died || threadGuard.armedCount === null) return false;
  const n = symtabCount(mod);
  if (n === null || n === threadGuard.armedCount) return false;
  memCheckpoint("tripwire");
  die(null, "crash", `out of memory: the runtime's memory at address 0 was overwritten (native-symbol table ${threadGuard.armedCount} → ${n} entries)`);
  return true;
}

/** The guard's boot line (one per boot, from the runtime-initialized hook). Only a glue it cannot wrap is a WARNING,
 * the prefix the showcase's capture and the heavy lanes match. */
function threadGuardBootLine(g) {
  const tripwire = g.armedCount === null ? "no tripwire (the runtime reports no native-symbol table)" : `tripwire armed at ${g.armedCount} native-symbol table entries`;
  return g.wrapped
    ? `[boot] thread guard: spawnThread wrapped; ${tripwire}`
    : `[boot] WARNING: thread guard: the glue has no writable global spawnThread, left as built; ${tripwire}`;
}

/** Serve this (Emscripten main) thread's mailbox now: the work a lost
 * wakeup would strand. The glue's `checkMailbox` minus its re-arm of a
 * waitAsync waiter (a re-arm per call would multiply waiters) and minus its
 * `callUserCallback`/`maybeExit` wrapper (this worker holds the runtime
 * keepalive; nothing here may exit the runtime), with the glue's exception
 * policy otherwise: an unwind is benign, an ExitStatus is the FileWorker's
 * exit, anything else thrown by a proxied function means the runtime is
 * broken. */
function kickMailbox() {
  const check = typeof __emscripten_check_mailbox === "function" ? __emscripten_check_mailbox
    : M && typeof M.__emscripten_check_mailbox === "function" ? M.__emscripten_check_mailbox : null;
  if (check === null) return { kicked: false };
  if (typeof ABORT !== "undefined" && ABORT) return { kicked: false };
  try {
    check();
  } catch (error) {
    if (error && error.name === "ExitStatus") {
      if (residentMode && !died) die(Number(error.status), "exit", `lean --worker exited with code ${Number(error.status)}`);
    } else if (error !== "unwind") {
      die(null, "crash", `a proxied call failed on the runtime thread: ${error && error.message ? error.message : String(error)}`);
    }
  }
  return { kicked: true };
}

/** Publish the counters when they changed (never a per-tick status: the
 * status carries the pool sample, whose drift would defeat the dedup). */
function publishLiveness() {
  if (liveness === null) return;
  const json = JSON.stringify(liveness.counters);
  if (json === livenessPublished) return;
  livenessPublished = json;
  emitStatus({ liveness: { ...liveness.counters } });
}

function startLiveness() {
  stopLiveness(); // idempotent: one timer per open loop
  liveness = createLiveness(performance.now());
  livenessPublished = "";
  livenessTimer = setInterval(livenessStep, LIVENESS.tickMs);
}
function stopLiveness() {
  if (livenessTimer !== null) { clearInterval(livenessTimer); livenessTimer = null; }
}
function livenessLog(text) {
  event(null, "log", { stream: "stderr", text: `[liveness] ${text}` });
}
function livenessStep() {
  if (died || liveness === null) return;
  if (threadTripwire()) return; // HARDENING #98: first; a trip is the session's death
  kickMailbox(); // every tick (R7a): what heals a lost wakeup, uncounted
  if (died) return;
  const st = frontDoor && typeof Qed64LspFrontDoor !== "undefined" ? Qed64LspFrontDoor.statusOf(frontDoor) : null;
  const action = livenessTick(liveness, performance.now(), st ? st.phase : "unknown", !!st && st.version !== null);
  if (action !== null && action.kind === "probe") {
    try {
      residentRingWrite(residentFrame(JSON.stringify(action.msg)));
    } catch (error) {
      livenessLog(`probe not written: ${error && error.message}`);
    }
  } else if (action !== null && action.kind === "stall") {
    livenessLog(`probe unanswered and no server frame for ${Math.round(action.silentMs / 1000)} s; ${LIVENESS.graceMs / 1000} s grace before the session counts as wedged (the mailbox is served every tick)`);
  } else if (action !== null && action.kind === "dead") {
    livenessLog(`the Lean side stopped: no server frame for ${Math.round(action.silentMs)} ms, liveness probe unanswered`);
    die(null, "wedged", `the Lean runtime stopped answering (no output for ${Math.round(action.silentMs / 1000)} s while work was owed; liveness probe unanswered)`);
    return;
  }
  publishLiveness();
}

/** The glue's pthread pool object. In a MODULARIZE glue `PThread` is factory-local; only an EXPORTED_RUNTIME_METHODS
 * build publishes it as `Module.PThread`. Prefer that, fall back to a global, null otherwise. */
function poolThreads() {
  return M && M.PThread ? M.PThread : typeof PThread !== "undefined" ? PThread : null;
}

function poolSample() {
  // Report -1 (not measured) when the pool is not reachable, so the §6 attack-3 gauntlet can tell "≤ 20 running"
  // from "never sampled".
  const PT = poolThreads();
  // `parked`: dedicated threads the task manager keeps parked for reuse
  // (kernel 0035) — live pthreads in `running` that carry no work; -1 on a
  // runtime without the export (a lock-free atomic read, safe from here).
  const parkedFn = M && typeof M._lean_wasm_task_manager_parked_threads === "function" ? M._lean_wasm_task_manager_parked_threads : null;
  return {
    unused: PT && PT.unusedWorkers ? PT.unusedWorkers.length : -1,
    running: PT ? Object.keys(PT.pthreads || {}).length : -1,
    parked: parkedFn ? Number(parkedFn()) : -1,
  };
}

function ringQueuedBytes() {
  return residentQueue.reduce((n, item) => n + item.payload.length - item.off, 0);
}

function emitStatus(delta) {
  if (delta) Object.assign(hostStatus, delta);
  const s = { ...hostStatus, ring: { bytesQueued: ringQueuedBytes(), refused: ringRefused }, pool: poolSample() };
  const json = JSON.stringify(s);
  if (json === lastStatusJson) return;
  lastStatusJson = json;
  event(null, "status", s);
}

function frontDoorApply(frame) {
  // Lazy load (see the import note at the top): synchronous and legal at any
  // time in a classic worker; the vitest vm harness injects the file itself.
  // One that does not load (not served beside this script, the link dropped)
  // or is of another revision is posted as a structured death, like the eager
  // import's, and every later frame is dropped: never an uncaught throw, which
  // the page could only read as the checker's own crash.
  if (frontDoorRefused) return;
  if (typeof Qed64LspFrontDoor === "undefined" && typeof importScripts === "function") {
    try {
      importScripts("lsp-front-door.js");
    } catch (error) {
      frontDoorRefused = true;
      fail(undefined, new Error(`lean.worker.js needs lsp-front-door.js served beside it: ${error && error.message ? error.message : error}`), "WORKER_DEP_MISSING", false);
      return;
    }
    try { checkSibling("lsp-front-door.js", globalThis.Qed64LspFrontDoor); } catch { frontDoorRefused = true; return; }
  }
  const FD = Qed64LspFrontDoor;
  if (frontDoor === null) {
    frontDoor = FD.initialState();
    // The page may speak `lsp` before or after the arm; the machine starts in
    // Booting either way and moves on with the fact it missed. Only the
    // arm (never the wasm boot) supplies `booted`.
    if (state === "dead") frontDoor = FD.step(frontDoor, { kind: "died" }).state;
    else if (frontDoorArmed && frame.kind !== "booted") frontDoor = FD.step(frontDoor, { kind: "booted" }).state;
  }
  const r = FD.step(frontDoor, frame);
  frontDoor = r.state;
  if (r.startLoop) {
    try {
      residentOpenLoop();
      // The beat is the liveness fact only (§2.2(f)); status is emitted per
      // machine change (every server frame samples ring + pool) and on ring
      // park/drain, not on a 2 s cadence that would re-render the pill and
      // spam the harness's status stream with pool drift.
      heartbeat = setInterval(() => {
        event(null, "heartbeat", { t: Math.round(performance.now()) });
      }, 2000);
      startLiveness();
    } catch (error) {
      // The loop never opened: that is a session death, not a request error.
      event(null, "log", { stream: "stderr", text: `[front-door] loop start failed: ${error && error.message}` });
      die(error && typeof error.exitStatus === "number" ? error.exitStatus : null, "start", error && error.message ? error.message : String(error));
      return;
    }
  }
  for (const msg of r.replies) event(null, "lsp", { msg });
  for (const msg of r.ringWrites) {
    if (liveness !== null) livenessClientRequest(liveness, msg, performance.now());
    try {
      residentRingWrite(residentFrame(JSON.stringify(msg)));
    } catch (error) {
      ringRefused += 1;
      event(null, "log", { stream: "stderr", text: `[front-door] frame refused: ${error && error.message}` });
    }
  }
  emitStatus(r.statusDelta);
}

/** `lsp-arm`: the page's Booting → Ready fact (§2.4), sent as the LAST step
 * of its session start — after boot AND after every pre-open snapshot load
 * (§2.3 BootOk order: replay into the queue, then arm). Refused while any
 * runtime-owning request is in flight so a queued didOpen can never open
 * the loop under a snapshot load; idempotent once armed (a repeated
 * `booted` is a no-op in the machine). */
function frontDoorArm(msg) {
  if (state !== "ready") {
    fail(msg.requestId, new Error(`Worker is '${state}', not ready; arm after boot and the pre-open snapshot loads.`), "BAD_STATE", state !== "dead");
    return;
  }
  frontDoorArmed = true;
  frontDoorApply({ kind: "booted" });
  post({ type: "result", requestId: msg.requestId, result: { operation: "lsp-arm", open: residentMode } });
}

/** Write host-provided files into the worker's virtual FS (MEMFS). Game
 * builds use this to place `.lake/gamedata/*.json` where GameServer's
 * `Runner` reads them at proof-check time; generic for any small aux file.
 * input: { files: [{ path: string, text?: string, bytes?: Uint8Array }] } */
function writeFiles(msg) {
  try {
    const FS = M.FS;
    let written = 0;
    for (const f of msg.input?.files ?? []) {
      if (typeof f?.path !== "string" || !f.path.startsWith("/")) {
        throw new Error(`writeFiles: bad path ${String(f?.path)}`);
      }
      mkdirp(FS, f.path.slice(0, f.path.lastIndexOf("/")));
      FS.writeFile(f.path, f.bytes instanceof Uint8Array ? f.bytes : String(f.text ?? ""));
      written += 1;
    }
    post({ type: "result", requestId: msg.requestId, result: { operation: "write-files", written } });
  } catch (error) {
    fail(msg.requestId, error, "WRITE_FILES_FAILED", false);
  }
}

let bootConfig = null;
let bootMemory = null; // the shared Memory64 this worker created; heap writes re-read .buffer after growth
let currentRequest = null;
let compileSeq = 0;

// ---------------------------------------------------------------------------
// RPC plumbing
// ---------------------------------------------------------------------------

function post(msg) {
  self.postMessage({ protocol: PROTOCOL, ...msg });
}
function event(requestId, kind, payload) {
  post({ type: "event", requestId, kind, ...payload });
}
function progress(requestId, phase, label, loaded, total, unit) {
  event(requestId, "progress", { phase, label, loaded, total, unit });
}
/** `extra` carries structured data beside the code (e.g. `{bytes}` for a
 * refused frame, the two build ids for SNAPSHOT_UNPAIRED) so callers act on
 * facts, not on message text. */
function fail(requestId, error, code, recoverable, extra) {
  post({
    type: "error",
    requestId,
    error: {
      code: code || "UNKNOWN",
      message: error && error.message ? error.message : String(error),
      stack: error && error.stack,
      recoverable: Boolean(recoverable),
      ...(extra || {}),
    },
  });
}

// One death event (spec W2): `died` is emitted AT MOST ONCE per worker, from
// whichever of onAbort (post-boot), onExit, an unhandled rejection, or an
// engine-stack overflow (HARDENING #72, at any stage) fires first. It replaces
// `resident-exit`; other pre-boot failures keep their error replies (the boot's
// settled-once guard) and are not deaths of a session.
// The payload carries `mode` because not every death is a crashed LSP
// session: `reason:"exit"` with code 0 is `lean --worker` returning normally
// (a watchdog restart request), and mode "batch" means no resident session
// existed — the port must key on {mode, reason, code}, not on the event's
// presence.
// Emscripten's abort(what) passes the raw `what`: "" for a plain abort(), whose
// engine words ("RuntimeError: unreachable") reach only the console (HARDENING #73).
const ABORT_NO_REASON = "no reason given; the engine's error is in the console";

let died = false;
function die(code, reason, message) {
  if (died) return;
  died = true;
  const mode = residentMode ? "resident" : "batch";
  residentMode = false;
  if (heartbeat !== null) { clearInterval(heartbeat); heartbeat = null; }
  stopLiveness();
  if (frontDoor) frontDoorApply({ kind: "died" });
  // The consumer is gone: nothing queued for the ring will ever drain. Fail
  // every pending ack now (the port's FailPending-on-Died covers requests it
  // tracks; these are the ones only the worker knows about) and let a parked
  // pump find an empty queue instead of re-arming its 2 ms timer forever.
  const stranded = residentQueue.splice(0, residentQueue.length);
  const cause = new Error(`resident FileWorker died (${reason}${code === null || code === undefined ? "" : ` ${code}`}): ${message}`);
  for (const item of stranded) if (item.abort) item.abort(cause);
  event(null, "died", { code, reason, message, mode });
}

/** Lean called exit() inside a host call (`_lean_wasm_compile`, `_lean_wasm_load_snapshot_mem`; HARDENING #98): its
 * out-of-memory panic is status 1, which is how a thread created at the heap's cap ends on a runtime with the kernel's
 * W1 fix (0049), and a pthread's exit that reaches this thread while the call waits ends the same way. The glue holds
 * the runtime keepalive, so it calls no onExit: it throws an ExitStatus out of the call. Emscripten 7.0.1 no longer
 * makes it an Error, so it is told by its name. */
function isExitStatus(error) {
  return error !== null && typeof error === "object" && error.name === "ExitStatus";
}
/** The runtime cannot run again after such an exit: the request fails unrecoverable and the worker dies once, as
 * after a post-boot onAbort (an error reply first, then `died`). */
function hostCallExited(requestId, exit, code, during) {
  const status = Number(exit.status);
  const message = `Lean exited with code ${status} during ${during}`;
  state = "dead";
  fail(requestId, new Error(message), code, false);
  die(Number.isFinite(status) ? status : null, "exit", message);
}

// A rejection nobody awaits (e.g. an allocation failure inside Emscripten's
// async materialization) must not strand the host mid-phase with no signal:
// observed live as a boot hung forever at "Mounting verified library packs"
// after "RangeError: Array buffer allocation failed" went uncaught. Fail the
// in-flight request so the app can show a real error instead of a spinner.
// `inFlightBootFail` routes through boot's settled-once guard while a boot
// is pending; a compile in flight fails per-request; anything else is logged.
let inFlightBootFail = null;
self.addEventListener("unhandledrejection", (e) => {
  e.preventDefault();
  const error = e.reason instanceof Error ? e.reason : new Error(String(e.reason));
  if (inFlightBootFail) {
    inFlightBootFail(error);
    return;
  }
  if (currentRequest !== null && state === "compiling") {
    const inFlight = currentRequest;
    currentRequest = null;
    state = "ready";
    fail(inFlight, error, "UNHANDLED_REJECTION", true);
  } else {
    // Post-boot with nothing in flight: a fact the port must hear once (W2)
    // rather than a log line it cannot act on. No exit code exists here.
    // Only a worker with an open resident loop (`lspMode`) can die of it — a
    // batch worker's stray rejection (e.g. a best-effort OPFS `removeEntry`
    // in openRawSnapshot's self-heal) is a log line, not a false death.
    event(null, "log", { stream: "stderr", text: `unhandled rejection: ${error.message}` });
    if (lspMode && state !== "idle" && state !== "booting") die(null, "unhandled", error.message);
  }
});

// HARDENING #72: a pthread that overflows the browser's engine stack throws
// "RangeError: Maximum call stack size exceeded" (Firefox: "InternalError: too
// much recursion"), which Emscripten's per-pthread `worker.onerror` rethrows
// here. Keep it from the page (an ordinary "crash" there) and die once, in words
// lib/failure.ts classifies as ENGINE_STACK_OVERFLOW; any other error propagates.
const STACK_OVERFLOW = /Maximum call stack size exceeded|too much recursion|WebAssembly\.Exception/;
self.addEventListener("error", (e) => {
  let text = [e.error && e.error.message, e.message].find((t) => typeof t === "string" && STACK_OVERFLOW.test(t));
  if (text === undefined && typeof WebAssembly === "object" && typeof WebAssembly.Exception === "function" && e.error instanceof WebAssembly.Exception) {
    text = "WebAssembly.Exception";
  }
  if (text === undefined) return;
  e.preventDefault();
  die(null, "crash", `a Lean thread ran out of the browser's stack (${text.replace(/^Uncaught /, "")})`);
});

// ---------------------------------------------------------------------------
// wasm64 pointer helpers
// ---------------------------------------------------------------------------

/** Coerce any pointer-like value to BigInt for an i64 wasm parameter. */
function asPtr(v) {
  return typeof v === "bigint" ? v : BigInt(Math.trunc(v));
}
/** Coerce any pointer-like value to a JS Number address (< 2^53 by cap). */
function asNum(v) {
  if (typeof v === "bigint") {
    if (v > 9007199254740991n) throw new RangeError(`Address ${v} exceeds 2^53-1.`);
    return Number(v);
  }
  return v;
}
/** Call a wasm export whose parameters are all i64 pointers. */
function callP(fn, ...args) {
  return fn(...args.map(asPtr));
}

/** Read one byte of a Lean object header/payload. The build exports getValue
 * (not the HEAP views), so all memory reads go through it. */
function peekU8(addr) {
  return Number(M.getValue(asNum(addr), "i8")) & 0xff;
}
/** Read a pointer-sized field (8 bytes, little-endian) as BigInt. */
function peekU64(addr) {
  return BigInt(M.getValue(asNum(addr), "i64"));
}

/** Lean IO.Result inspection: constructor tag byte lives at offset 7. */
function ioResultTag(resPtr) {
  return peekU8(asNum(resPtr) + 7);
}
/** First object field (offset 8, pointer width). */
function ioResultValue(resPtr) {
  return peekU64(asNum(resPtr) + 8);
}
/** Decode a Lean tagged scalar (odd ⇒ boxed scalar n = v >> 1). */
function unboxScalar(v) {
  return (v & 1n) === 1n ? v >> 1n : null;
}

/** Build a Lean string object from a JS string; returns a BigInt pointer.
 * stringToNewUTF8 returns 0 when its malloc fails (near the heap's cap; emsdk
 * 6.0.5 and 7.0.0 alike). That NULL must never reach lean_mk_string, so the
 * request fails here: a compile then reports a recoverable COMPILE_CRASHED.
 * `mod` is the live module; the unit test passes a fake. */
function mkLeanString(text, mod = M) {
  const cstr = mod.stringToNewUTF8(text);
  // "could not allocate" is the page's out-of-memory wording (lib/failure.ts), as for the snapshot's _malloc.
  if (asPtr(cstr) === 0n) throw new Error(`mkLeanString: could not allocate the copy of a ${text.length}-character string in the wasm heap`);
  const obj = callP(mod._lean_mk_string, cstr);
  mod._free(asPtr(cstr));
  return asPtr(obj);
}

// ---------------------------------------------------------------------------
// Capability probe
// ---------------------------------------------------------------------------

/** Every request type the dispatcher below answers ("lsp" is fire-and-forget). */
const WORKER_REQUESTS = Object.freeze(["capabilities", "boot", "compile", "loadSnapshot", "telemetry", "lsp-arm", "write-files", "dispose", "lsp"]);

function capabilities() {
  // The probe bytes and their check are memory64-probe.js's (one source with the page library).
  const memory64 = typeof BigInt === "function" && Qed64Memory64.probeMemory64();
  // What boot actually needs is a working SHARED Memory64 — probe by
  // construction. crossOriginIsolated is normally its precondition, but
  // proxied environments (cypress strips COOP/COEP) can still grant SAB via
  // the SharedArrayBuffer feature flag; refusing to boot there only breaks
  // test harnesses. Report COI honestly, gate on the constructive probe.
  let sharedMemory64 = false;
  try {
    new WebAssembly.Memory({ initial: 1n, maximum: 2n, shared: true, address: "i64" });
    sharedMemory64 = true;
  } catch {
    sharedMemory64 = false;
  }
  return {
    memory64,
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    atomics: typeof Atomics === "object",
    crossOriginIsolated: self.crossOriginIsolated === true,
    sharedMemory64,
    // The worker protocol (docs/EMBEDDING.md §7.7): a page feature-detects a
    // request type by `requests.includes(type)` before using it.
    protocolRevision: WORKER_REVISION,
    requests: WORKER_REQUESTS,
    // loadSnapshot's `stream: false` is honoured, a cached-only load (docs/EMBEDDING.md §7.4; HARDENING #100): an
    // optional input an older worker ignores, so a page checks this field before it relies on it.
    cachedOnlyLoads: true,
    ok:
      memory64 &&
      typeof SharedArrayBuffer === "function" &&
      typeof Atomics === "object" &&
      sharedMemory64,
  };
}

// ---------------------------------------------------------------------------
// Verified runtime materialization (chunks → SHA-256 → a v2 gzip part inflated → Blob URLs)
// ---------------------------------------------------------------------------

/** The runtime manifest schemas this worker reads (embedding/closure.json runtime.manifestSchemas; pinned equal by
 * tests/unit/package-contract.test.ts; docs/EMBEDDING.md §7.7), and the file encodings each allows, a closed set
 * (absent: identity in v1, refused in v2). A manifest without `schema` (an embedder's own object; every served one
 * carries it) is read as v1, never v2. v2 (the fork's formats/runtime-manifest.md, architecture review M3): a file's
 * bytes/sha256 are the decoded file's, a part's bytes/sha256 are as served, and its decodedBytes is its inflated size. */
const RUNTIME_MANIFEST_SCHEMAS = Object.freeze(["org.lean-browser64.runtime/v1", "org.lean-browser64.runtime/v2"]);
const RUNTIME_PART_ENCODINGS = Object.freeze({
  "org.lean-browser64.runtime/v1": Object.freeze(["identity"]),
  "org.lean-browser64.runtime/v2": Object.freeze(["identity", "gzip"]),
});
/** A v2 part's decoded size, every part but the last (the v1 chunk size); the last decodes to at most that. */
const RUNTIME_DECODED_SLICE = 16 * 1024 * 1024;

/** null when this worker reads the manifest's format, else why not. Refused before anything is fetched
 * (RUNTIME_MANIFEST_MISMATCH): a worker that cannot read a format would download its parts and fail every boot on
 * the whole-file size (materialize). v2 adds the part rules: every part has a positive integer decodedBytes (its
 * bytes, for identity), exactly RUNTIME_DECODED_SLICE but the last, and they sum to the file's bytes. */
function runtimeFormatFault(runtime) {
  const schema = runtime.schema ?? RUNTIME_MANIFEST_SCHEMAS[0];
  if (!RUNTIME_MANIFEST_SCHEMAS.includes(schema)) {
    return `runtime manifest schema ${JSON.stringify(runtime.schema)} is not one this worker reads (${RUNTIME_MANIFEST_SCHEMAS.join(", ")}): pair the runtime with QED64 workers that read it`;
  }
  const v1 = schema === RUNTIME_MANIFEST_SCHEMAS[0];
  for (const name of ["lean.js", "lean.wasm"]) {
    const f = runtime.files[name];
    const encoding = f.encoding ?? (v1 ? "identity" : undefined);
    if (!RUNTIME_PART_ENCODINGS[schema].includes(encoding)) {
      return `runtime manifest ${name}: encoding ${f.encoding === undefined ? "(none)" : JSON.stringify(f.encoding)} is not one this worker reads in ${schema}`;
    }
    if (v1) continue;
    let decoded = 0;
    for (let i = 0; i < f.chunks.length; i += 1) {
      const c = f.chunks[i];
      const d = c && c.decodedBytes;
      if (!Number.isSafeInteger(d) || d <= 0 || (encoding === "identity" && d !== c.bytes)) {
        return `runtime manifest ${name}: part ${i}'s decodedBytes ${JSON.stringify(d) ?? "(none)"} is malformed`;
      }
      if (i < f.chunks.length - 1 ? d !== RUNTIME_DECODED_SLICE : d > RUNTIME_DECODED_SLICE) {
        return `runtime manifest ${name}: part ${i} decodes to ${d} bytes; every part but the last decodes to exactly ${RUNTIME_DECODED_SLICE}, the last to at most that`;
      }
      decoded += d;
    }
    if (decoded !== f.bytes) return `runtime manifest ${name}: its parts decode to ${decoded} bytes, the file is ${f.bytes}`;
  }
  return null;
}

function hex(buffer) {
  let out = "";
  for (const b of new Uint8Array(buffer)) out += b.toString(16).padStart(2, "0");
  return out;
}
async function sha256(blobOrBytes) {
  const bytes = blobOrBytes instanceof Blob ? await blobOrBytes.arrayBuffer() : blobOrBytes;
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

async function fetchChunkOnce(chunk, index, label, cacheMode, onBytes) {
  const response = await fetch(chunk.url, { cache: cacheMode });
  if (!response.ok) throw new Error(`${label} chunk ${index}: HTTP ${response.status}`);
  const encoding = response.headers.get("Content-Encoding");
  if (encoding && encoding !== "identity") {
    throw new Error(`${label} chunk ${index} was transformed by Content-Encoding: ${encoding}.`);
  }
  // Read the body as it arrives so the page can show bytes INSIDE a chunk:
  // one 16 MiB chunk is ~56 s at 300 kB/s, and a count that moves only at
  // chunk boundaries reads as stuck (HARDENING #54). Verification is
  // unchanged: exact length, then SHA-256 over the whole chunk as served.
  let bytes;
  if (response.body) {
    bytes = new Uint8Array(chunk.bytes);
    let received = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > chunk.bytes) {
        reader.cancel().catch(() => {});
        throw new Error(`${label} chunk ${index}: more than ${chunk.bytes} bytes, expected ${chunk.bytes}.`);
      }
      bytes.set(value, received);
      received += value.byteLength;
      onBytes(received);
    }
    if (received !== chunk.bytes) {
      throw new Error(`${label} chunk ${index}: ${received} bytes, expected ${chunk.bytes}.`);
    }
  } else {
    bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== chunk.bytes) {
      throw new Error(`${label} chunk ${index}: ${bytes.byteLength} bytes, expected ${chunk.bytes}.`);
    }
  }
  if ((await sha256(bytes)) !== chunk.sha256) {
    throw new Error(`${label} chunk ${index} failed SHA-256 verification.`);
  }
  return bytes;
}

/** One gzip member (a v2 runtime part, already verified as served) → exactly `decodedBytes` bytes, or an error that
 * lib/failure.ts classifies corrupt (its words: "gzip inflate", "bytes, expected"). */
async function inflatePart(wire, decodedBytes, index, label) {
  const out = new Uint8Array(decodedBytes);
  let n = 0;
  let over = false;
  const reader = new Blob([wire]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.byteLength > decodedBytes) {
        over = true;
        break;
      }
      out.set(value, n);
      n += value.byteLength;
    }
  } catch (error) {
    throw new Error(`${label} chunk ${index}: gzip inflate failed (${error && error.message ? error.message : error}).`);
  }
  if (over) {
    reader.cancel().catch(() => {});
    throw new Error(`${label} chunk ${index} inflates to more than ${decodedBytes} bytes, expected ${decodedBytes}.`);
  }
  if (n !== decodedBytes) throw new Error(`${label} chunk ${index} inflates to ${n} bytes, expected ${decodedBytes}.`);
  return out;
}

async function fetchChunk(chunk, index, label, requestId, running, encoding = "identity") {
  // In-chunk progress, every 500 ms while bytes arrive (the chunk-boundary
  // report below stays: it is the verified count, so a complete chunk is
  // left to it).
  let reportedAt = performance.now();
  const onBytes = (received) => {
    const now = performance.now();
    if (now - reportedAt < 500 || received === chunk.bytes) return;
    reportedAt = now;
    progress(requestId, "runtime", `Verifying ${label}`, running.loaded + received, running.total, "bytes");
  };
  let bytes;
  try {
    bytes = await fetchChunkOnce(chunk, index, label, "force-cache", onBytes);
  } catch {
    // The HTTP cache can hold a poisoned response for this URL (e.g. an SPA
    // fallback page cached before the artifact was deployed). Content
    // addressing makes the retry safe: bypass the cache once and re-verify.
    bytes = await fetchChunkOnce(chunk, index, label, "reload", onBytes);
  }
  // A v2 gzip part is verified as served (above), then inflated: the decoder never sees an unverified byte, and a
  // part that fails here was served as pinned, so a cache-bypassing refetch cannot fix it and none is made.
  if (encoding === "gzip") bytes = await inflatePart(bytes, chunk.decodedBytes, index, label);
  running.loaded += chunk.bytes; // progress counts the bytes that crossed the wire
  progress(requestId, "runtime", `Verifying ${label}`, running.loaded, running.total, "bytes");
  return bytes;
}

// The name and argument order stay: pipeline/snapshot/fileworker-exit-probe.mjs replaces it by name.
async function materialize(file, label, mime, requestId, running) {
  const pieces = [];
  for (let i = 0; i < file.chunks.length; i += 1) {
    pieces.push(await fetchChunk(file.chunks[i], i, label, requestId, running, file.encoding ?? "identity"));
  }
  // Over the decoded parts: a v2 file's bytes/sha256 are the decoded file's (a v1 file's parts are the file).
  const whole = new Blob(pieces, { type: mime });
  if (whole.size !== file.bytes) {
    throw new Error(`${label}: reconstructed ${whole.size} bytes, expected ${file.bytes}.`);
  }
  if ((await sha256(whole)) !== file.sha256) {
    throw new Error(`${label} failed whole-file SHA-256 verification.`);
  }
  return URL.createObjectURL(whole);
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

function createSharedMemory64(initialBytes, maxCandidatesBytes) {
  for (const maxBytes of maxCandidatesBytes) {
    const maximum = BigInt(Math.floor(maxBytes / PAGE));
    // A requested commit above this rung's reservation would make the rung
    // throw (and a small device's whole ladder fail): commit at most the rung.
    const initial = BigInt(Math.ceil(Math.min(initialBytes, maxBytes) / PAGE));
    try {
      const memory = new WebAssembly.Memory({
        initial,
        maximum,
        shared: true,
        address: "i64",
      });
      return { memory, initialBytes: Number(initial) * PAGE, maximumBytes: Number(maximum) * PAGE };
    } catch {
      // Try the next, smaller reservation.
    }
  }
  throw new Error("Could not allocate a shared Memory64 heap at any candidate size.");
}

// Wasm memory never shrinks, so the latest byteLength IS the session's
// high-water; labeled checkpoints attribute growth to boot phases (a
// browser64 measurement technique) and survive an OOM kill as the last
// sample the host saw.
const memCheckpoints = [];
function memCheckpoint(label) {
  try {
    // M.wasmMemory attaches late; bootMemory is the same Memory object from
    // the moment we created it.
    const mem = (M && M.wasmMemory) || bootMemory;
    const b = mem ? mem.buffer.byteLength : 0;
    memCheckpoints.push({ label, t: Math.round(performance.now()), bytes: b });
    if (memCheckpoints.length > 64) memCheckpoints.shift();
    event(null, "log", { stream: "stderr", text: `[mem] ${label}: ${(b / 1048576) | 0} MiB` });
  } catch { /* telemetry must never break the runtime */ }
}

// Aggregate accounting for the page's honest memory line: raw region bytes
// living inside the wasm heap, and pack bytes copied into MEMFS (zero when
// packs are Blob-backed WORKERFS mounts, the normal healthy-OPFS path).
let regionBytesTotal = 0;
let memfsPackBytesTotal = 0;

function memoryTelemetry() {
  try {
    const buffer = M && M.wasmMemory ? M.wasmMemory.buffer : null;
    if (!buffer) return undefined;
    return {
      currentBytes: buffer.byteLength,
      initialBytes: bootConfig ? bootConfig.memory.initialBytes : undefined,
      maximumBytes: bootConfig ? bootConfig.memory.maximumBytes : undefined,
      shared: typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer,
      regionBytes: regionBytesTotal,
      memfsPackBytes: memfsPackBytesTotal,
      checkpoints: memCheckpoints.slice(-16),
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Filesystem
// ---------------------------------------------------------------------------

function mkdirp(FS, dirPath) {
  let current = "";
  for (const part of dirPath.split("/").filter(Boolean)) {
    current += `/${part}`;
    try {
      FS.mkdir(current);
    } catch {
      /* exists */
    }
  }
}

function validatePackEntry(file, blobSize, label) {
  if (typeof file.filename !== "string" || !file.filename.startsWith("/")) {
    throw new TypeError(`${label}: pack filename must be absolute: ${file.filename}`);
  }
  if (/[\u0000-\u001f\u007f]/.test(file.filename) || file.filename.includes("..")) {
    throw new TypeError(`${label}: unsafe pack filename: ${file.filename}`);
  }
  if (
    !Number.isSafeInteger(file.start) ||
    !Number.isSafeInteger(file.end) ||
    file.start < 0 ||
    file.end < file.start ||
    file.end > blobSize
  ) {
    throw new RangeError(`${label}: invalid byte range for ${file.filename}`);
  }
}

// Lean's importer opportunistically opens EVERY companion facet present and
// retains every opened region (browser64's audited finding on the same
// pinned Lean): `.olean.private` alone is ~60% of our pack bytes (core
// 246/370 MiB, essential 2006/3328 MiB) and elaboration output is identical
// without it — hiding it from the mount cuts resident import memory by half
// or more. Flip to false to compare behavior.
const HIDE_PRIVATE_FACETS = true;

function mountPacks(FS, packs, defaultMountPoint) {
  const grouped = new Map();
  for (const pack of packs) {
    let files = pack.metadata && pack.metadata.files;
    if (!Array.isArray(files) || files.length === 0) {
      throw new TypeError(`Pack ${pack.id}: missing pack metadata.`);
    }
    if (HIDE_PRIVATE_FACETS) {
      const before = files.length;
      files = files.filter((f) => !String(f.filename).endsWith(".olean.private"));
      if (files.length !== before) {
        event(null, "log", { stream: "stderr", text: `[packs] ${pack.id}: hiding ${before - files.length} .olean.private facets from the mount` });
      }
    }
    const mountPoint = pack.mountPoint || defaultMountPoint;
    if (pack.bytes) {
      // Byte-backed segment: write each file into MEMFS. Contents live in the
      // worker's JS heap (not wasm linear memory, not Blob storage); Lean's
      // region loader copies bytes into the wasm heap on open, exactly as it
      // would from a WORKERFS read.
      const bytes = pack.bytes instanceof Uint8Array ? pack.bytes : new Uint8Array(pack.bytes);
      memfsPackBytesTotal += bytes.byteLength;
      for (const file of files) validatePackEntry(file, bytes.byteLength, pack.id);
      mkdirp(FS, mountPoint);
      for (const file of files) {
        const target = `${mountPoint}${file.filename}`;
        mkdirp(FS, target.slice(0, target.lastIndexOf("/")));
        FS.writeFile(target, bytes.subarray(file.start, file.end));
      }
      continue;
    }
    if (!(pack.blob instanceof Blob)) throw new TypeError(`Pack ${pack.id}: no payload.`);
    for (const file of files) validatePackEntry(file, pack.blob.size, pack.id);
    if (!grouped.has(mountPoint)) grouped.set(mountPoint, []);
    grouped.get(mountPoint).push({ metadata: { ...pack.metadata, files }, blob: pack.blob });
  }
  for (const [mountPoint, packages] of grouped) {
    mkdirp(FS, mountPoint);
    // emsdk 6.0.13 removed FS.filesystems (emscripten#27940): a runtime built with it exports WORKERFS
    // on Module (the kernel's EXPORTED_RUNTIME_METHODS); an older one has only FS.filesystems.
    FS.mount(self.Module.WORKERFS ?? FS.filesystems.WORKERFS, { packages }, mountPoint);
  }
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

const DIAG_RE = /^(.*?):(\d+):(\d+):\s+(error|warning|information):\s?([\s\S]*)$/;

function parseDiagnostic(text, fallbackFile) {
  // The CLI's --json mode emits one JSON object per diagnostic; the persistent
  // shell prints classic `file:line:col: severity: message` lines.
  if (text.startsWith("{")) {
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && value.severity) {
        return {
          fileName: value.fileName || fallbackFile,
          line: value.pos ? value.pos.line : 1,
          column: value.pos ? value.pos.column : 0,
          endLine: value.endPos ? value.endPos.line : undefined,
          endColumn: value.endPos ? value.endPos.column : undefined,
          severity: value.severity,
          message: typeof value.data === "string" ? value.data : value.message || "",
        };
      }
    } catch {
      /* fall through to the plain form */
    }
  }
  const match = DIAG_RE.exec(text);
  if (!match) return null;
  return {
    fileName: match[1] || fallbackFile,
    line: Number(match[2]),
    column: Number(match[3]),
    severity: match[4],
    message: match[5] || "",
  };
}

/** Stream collector: groups multi-line diagnostics (continuation lines are
 * indented or lack the file:line:col prefix) under the last diagnostic. */
function makeOutputCollector(requestId, fallbackFile) {
  const diagnostics = [];
  const raw = [];
  let importProgressSeen = 0;
  function push(stream, value) {
    const text = String(value);
    const m = /\[DEBUG:PROGRESS\]\s*(\d+)\/(\d+)/.exec(text);
    if (m) {
      progress(requestId, "import", "Importing modules", Number(m[1]), Number(m[2]), "modules");
      return;
    }
    if (/^\s*-\s+\/.*\.olean\s*$/.test(text)) {
      importProgressSeen += 1;
      if (importProgressSeen % 25 === 0) {
        progress(requestId, "import", "Importing modules", importProgressSeen, undefined, "modules");
      }
      return;
    }
    if (/^\s*\[(WASM DEBUG|DEBUG|PROFILE|PWORKER|COMPILE)/.test(text)) return;
    const diagnostic = parseDiagnostic(text, fallbackFile);
    if (diagnostic) {
      diagnostics.push(diagnostic);
    } else if (diagnostics.length > 0 && /^\s/.test(text)) {
      // Continuation of the previous message (goal states are multi-line).
      diagnostics[diagnostics.length - 1].message += `\n${text}`;
    } else {
      raw.push({ stream, text });
    }
    event(requestId, "log", { stream, text });
  }
  return { diagnostics, raw, push };
}

// ---------------------------------------------------------------------------
// Runtime lifetime locks (HARDENING #55)
//
// A Worker blocked inside wasm outlives the page that terminated it: Blink
// force-terminates a busy worker only after a 2 s grace, and tells a nested
// (pthread) Worker to terminate only when its parent's own shutdown task
// runs, so the pthreads of a lean.worker caught inside wasm (mid-boot) live
// up to ~4 s past a reload. Their V8 heaps share the renderer's one
// pointer-compression cage with the next runtime's 25 glue-parsing Workers.
// Two Web Locks per runtime id make the dying runtime visible: the page holds
// `qed64-wanted:<id>` exactly while it wants that runtime (client.ts), and
// every Worker of the runtime — this one and each pthread Worker, through
// the prelude below — holds `qed64-alive:<id>` (shared) until Blink destroys
// its context. The locks stay as lifetime signals; nothing waits on them since
// R16 (HARDENING #55 note): a runtime allocates beside whatever a stopping one
// still has alive.
// ---------------------------------------------------------------------------

const ALIVE_LOCK = "qed64-alive:";
const WANTED_LOCK = "qed64-wanted:";

function holdAliveLock(id) {
  try {
    navigator.locks.request(ALIVE_LOCK + id, { mode: "shared" }, () => new Promise(() => {})).catch(() => {});
  } catch {
    /* no Web Locks here: nothing to hold */
  }
}

/** The pthread Worker script: hold the runtime's alive lock when the boot
 * named an instance (#55), run the glue in the same global scope (so it still
 * sees `name === "em-pthread"`), then put the thread's mailbox in message mode
 * (#94), as instrumentRuntimeMailbox does for the runtime thread (#52). Every
 * pthread arms a native Atomics.waitAsync on its own block when it starts;
 * the waiter outlives the thread on the freed block (emscripten#27492), and
 * the glue's clean-up (#27501, emsdk 6.0.7+) is gated on the runtime thread's
 * flag, which #52 forces true. A glue without the flag is left as built. */
function pthreadPrelude(id, glueUrl) {
  const lock = id
    ? `try{navigator.locks.request(${JSON.stringify(ALIVE_LOCK + id)},{mode:"shared"},()=>new Promise(()=>{})).catch(()=>{})}catch(e){}`
    : "";
  return `"use strict";${lock}importScripts(${JSON.stringify(glueUrl)});if(typeof globalThis.waitAsyncPolyfilled==="boolean")globalThis.waitAsyncPolyfilled=true;\n`;
}

// ---------------------------------------------------------------------------
// Boot (persistent runtime)
// ---------------------------------------------------------------------------

async function boot(msg) {
  if (state !== "idle") {
    fail(msg.requestId, new Error(`Worker is '${state}'; boot requires a fresh Worker.`), "BAD_STATE", true);
    return;
  }
  // Validate the config shape before any state transition: a malformed boot
  // must produce exactly one error reply, never a silently wedged worker.
  const cfg = msg.config;
  const filesOk =
    cfg && cfg.runtime && cfg.runtime.files &&
    cfg.runtime.files["lean.js"] && Array.isArray(cfg.runtime.files["lean.js"].chunks) &&
    cfg.runtime.files["lean.wasm"] && Array.isArray(cfg.runtime.files["lean.wasm"].chunks) &&
    cfg.memory && Number.isFinite(cfg.memory.initialBytes) && Array.isArray(cfg.memory.maximumCandidates) &&
    typeof cfg.leanPath === "string";
  if (!filesOk) {
    fail(msg.requestId, new Error("Malformed boot config."), "INVALID_MESSAGE", false);
    state = "dead";
    return;
  }
  // The format (docs/EMBEDDING.md §7.7): a schema or file encoding this worker does not read, or v2 parts whose
  // decodedBytes break the format's rules, are refused before the buildId rule and before any fetch.
  const formatFault = runtimeFormatFault(cfg.runtime);
  if (formatFault) {
    fail(msg.requestId, new Error(formatFault), "RUNTIME_MANIFEST_MISMATCH", false);
    state = "dead";
    return;
  }
  // Pairing (phase 0; runtime/v1 and v2 invariant, over the decoded lean.wasm,
  // docs/EMBEDDING.md §7.2): a manifest's buildId IS "wasm64-" + sha256(lean.wasm)[:16]. materialize()
  // verifies the bytes against files["lean.wasm"].sha256, so this string
  // check ties the id snapshots are paired by (SNAPSHOT_UNPAIRED) to the
  // verified hash with no extra hashing. A manifest that fails it was edited
  // or mis-generated: refuse it before anything is fetched.
  const wasmSha = cfg.runtime.files["lean.wasm"].sha256;
  const ownId = typeof wasmSha === "string" && /^[0-9a-f]{64}$/.test(wasmSha) ? `wasm64-${wasmSha.slice(0, 16)}` : null;
  if (!ownId || cfg.runtime.buildId !== ownId) {
    fail(msg.requestId, new Error(`runtime manifest buildId '${cfg.runtime.buildId}' is not the id of its own lean.wasm (${ownId ?? "no valid sha256"})`), "RUNTIME_MANIFEST_MISMATCH", false);
    state = "dead";
    return;
  }
  // The resident loop's command line is a boot input (R3): worker-constants.js's defaults with the page's
  // `leanOptions` merged by name. A malformed entry fails here, before anything is fetched; `ready.argv` echoes
  // the result, so a page can refuse a worker that ignored them (an older one does).
  try {
    loopArgv = Qed64WorkerConstants.residentArgv(cfg.leanOptions);
  } catch (error) {
    fail(msg.requestId, new Error(`Malformed boot config: ${error && error.message}`), "INVALID_MESSAGE", false);
    state = "dead";
    return;
  }
  state = "booting";
  const caps = capabilities();
  if (!caps.ok) {
    state = "dead";
    fail(
      msg.requestId,
      new Error("Missing capability: Memory64, SharedArrayBuffer, Atomics, or cross-origin isolation."),
      "CAPABILITY_MISSING",
      false,
    );
    return;
  }

  bootConfig = msg.config;
  const requestId = msg.requestId;
  const files = bootConfig.runtime.files;
  // Progress counts the bytes that cross the wire: the parts as served (a v1 file's parts sum to its bytes, so the
  // total is unchanged there; a v2 gzip file's are fewer than its decoded bytes). A malformed chunk entry counts 0
  // here and then fails in materialize, which posts the boot's one error reply (RUNTIME_FETCH_FAILED, as before
  // ef7a0d7).
  const wireBytes = (file) => file.chunks.reduce((n, c) => n + (c && Number.isSafeInteger(c.bytes) ? c.bytes : 0), 0);
  const running = {
    loaded: 0,
    total: wireBytes(files["lean.js"]) + wireBytes(files["lean.wasm"]),
  };
  // HARDENING #55: this runtime's lifetime signal, from its first moment. An older page's instance.waitMs is ignored.
  const instanceId = msg.instance && typeof msg.instance.id === "string" ? msg.instance.id : null;
  if (instanceId) holdAliveLock(instanceId);

  let scriptUrl;
  let wasmUrl;
  try {
    scriptUrl = await materialize(files["lean.js"], "lean.js", "text/javascript", requestId, running);
    wasmUrl = await materialize(files["lean.wasm"], "lean.wasm", "application/wasm", requestId, running);
  } catch (error) {
    state = "dead";
    fail(requestId, error, "RUNTIME_FETCH_FAILED", false);
    return;
  }
  // Always the prelude: it holds the alive lock only with an instance, and puts every thread in message mode (#94).
  const pthreadUrl = URL.createObjectURL(new Blob([pthreadPrelude(instanceId, scriptUrl)], { type: "text/javascript" }));

  let mem;
  try {
    mem = createSharedMemory64(bootConfig.memory.initialBytes, bootConfig.memory.maximumCandidates);
  } catch (error) {
    state = "dead";
    fail(requestId, error, "MEMORY_FAILED", false);
    return;
  }
  // What was made, not what was asked: a rung below the request commits at
  // most the rung, and telemetry (ready.memory included) reports this pair.
  bootConfig.memory.initialBytes = mem.initialBytes;
  bootConfig.memory.maximumBytes = mem.maximumBytes;
  bootMemory = mem.memory;
  progress(requestId, "memory", `Shared Memory64 heap: ${(mem.initialBytes / 1048576) | 0} MiB → ${(mem.maximumBytes / 1073741824)} GiB max`);

  const collector = makeOutputCollector(requestId, "<boot>");
  sink = collector;

  await new Promise((resolve) => {
    let settled = false;
    const finishBoot = (ok, error) => {
      if (settled) return;
      settled = true;
      inFlightBootFail = null;
      if (ok) {
        state = "ready";
        post({
          type: "ready",
          requestId,
          ready: {
            buildId: bootConfig.runtime.buildId,
            leanVersion: bootConfig.runtime.leanVersion,
            capabilities: caps,
            memory: memoryTelemetry(),
            mode: "persistent",
            argv: [...loopArgv],
          },
        });
        // NOT Booting → Ready for the front door: the page's snapshot loads
        // follow this reply; only its `lsp-arm` moves the machine (see above).
      } else {
        state = "dead";
        fail(requestId, error || new Error("Lean runtime failed to initialize."), "INIT_FAILED", false);
      }
      resolve();
    };
    inFlightBootFail = (error) => finishBoot(false, error);

    self.Module = {
      wasmMemory: mem.memory,
      INITIAL_MEMORY: mem.initialBytes,
      noInitialRun: true,
      locateFile(p) {
        return p.endsWith(".wasm") ? wasmUrl : new URL(p, scriptUrl).href;
      },
      mainScriptUrlOrBlob: pthreadUrl,
      // Resident mode: `lean --worker`'s main returning (a watchdog-restart
      // request, a fatal header error) is a death FACT for the port (W2) —
      // the runtime keepalive keeps every environment resident, but the
      // session is gone.
      onExit: (code) => die(code, "exit", `lean --worker exited with code ${code}`),
      // Line-buffered stdout only ever reaches print() outside LSP mode
      // (installStdoutTap takes the bytes first); batch parsing is unchanged.
      print: (v) => sink && sink.push("stdout", v),
      printErr: (v) => {
        if (sink) sink.push("stderr", v);
        // Outside a compile (LSP mode, background tasks) stderr still matters:
        // surface it as log events instead of dropping it.
        else event(null, "log", { stream: "stderr", text: String(v) });
      },
      // No `ENV` key here: the glue does `var ENV={}` then `Module["ENV"]=ENV`, replacing it, so only an assignment
      // at preRun (mountEverything below) reaches getenv (HARDENING #66).
      preRun: [
        function runtimeMailboxMode() {
          // HARDENING #52: before initRuntime arms this thread's first
          // mailbox waiter (see instrumentRuntimeMailbox).
          event(null, "log", { stream: "stderr", text: mailboxBootLine(instrumentRuntimeMailbox()) });
        },
        function mountEverything() {
          progress(requestId, "filesystem", "Mounting verified library packs");
          const FS = self.Module.FS;
          // /bin must exist: lean_init_search_path stats the executable's
          // virtual directory (IO.appPath reports /bin/lean).
          mkdirp(FS, "/bin");
          mkdirp(FS, "/workspace");
          mkdirp(FS, "/snapshots");
          for (const dir of String(bootConfig.leanPath).split(":")) mkdirp(FS, dir);
          mountPacks(FS, bootConfig.packs || [], String(bootConfig.leanPath).split(":")[0]);
          self.Module.ENV.LEAN_PATH = bootConfig.leanPath;
          // LEAN_WASM_STACK_PROBE_SLOTS stays unset: QED64 does not tune the runtime's engine-stack guard (HARDENING #71).
          self.Module.ENV.LEAN_WASM_PARKED_DEDICATED = Qed64WorkerConstants.PARKED_DEDICATED;
          try {
            FS.chdir("/workspace");
          } catch {
            /* mkdirp reported the real problem */
          }
        },
      ],
      onRuntimeInitialized() {
        memCheckpoint("runtime-initialized");
        try {
          progress(requestId, "initialize", "Initializing the Lean runtime");
          M = self.Module;
          // HARDENING #98: the tripwire arms with the table count this runtime starts with, before Lean starts a
          // thread; the boot line says what guards the session.
          event(null, "log", { stream: "stderr", text: threadGuardBootLine(armThreadTripwire(M)) });
          // After initRuntime's FS.init (the standard streams exist) and
          // before any Lean output: the per-byte stdout sink (W1).
          installStdoutTap();
          // Persistent embedding: no main() ever runs, so the runtime
          // keepalive counter is 0 and the FIRST event-loop-serviced proxied
          // call from a pthread would end in maybeExit() → _exit(): the glue's
          // callUserCallback wraps the mailbox check, tearing down the runtime
          // and terminating the caller thread mid-emscripten_proxy_sync (the
          // proxied op runs, its ACK never lands). One keepalive ref makes the
          // runtime persistent, which is exactly what this worker is.
          if (typeof runtimeKeepalivePush === "function") {
            runtimeKeepalivePush();
            event(null, "log", { stream: "stderr", text: "[boot] runtime keepalive pushed" });
          } else {
            event(null, "log", { stream: "stderr", text: "[boot] WARNING: runtimeKeepalivePush not in scope" });
          }
          M._lean_initialize_runtime_module();
          M._lean_initialize();
          M._lean_io_mark_end_initialization();
          // The task manager's size is fixed here (main never initializes again: _lean_wasm_shell_mark_preinitialized).
          if (M._lean_init_task_manager_using) {
            const n = Qed64WorkerConstants.leanWorkers(typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined);
            M._lean_init_task_manager_using(n);
            event(null, "log", { stream: "stderr", text: `[boot] task manager: ${n} worker(s) (hardware concurrency ${typeof navigator !== "undefined" ? navigator.hardwareConcurrency : "?"}, at most ${Qed64WorkerConstants.LEAN_WORKERS_MAX}); parked dedicated threads: ${Qed64WorkerConstants.PARKED_DEDICATED}` });
          } else if (M._lean_init_task_manager) M._lean_init_task_manager();
          if (M._lean_enable_initializer_execution) M._lean_enable_initializer_execution();
          const sp = M._lean_init_search_path();
          if (ioResultTag(sp) !== 0) {
            try {
              callP(M._lean_io_result_show_error, sp);
            } catch {
              /* diagnostics already flowed through printErr */
            }
            throw new Error("lean_init_search_path failed (see log).");
          }
          finishBoot(true);
        } catch (error) {
          finishBoot(false, error);
        }
      },
      onAbort(reason) {
        memCheckpoint("abort");
        if (!settled) {
          finishBoot(false, new Error(`Lean aborted during boot: ${reason || ABORT_NO_REASON}`));
          return;
        }
        // A post-boot abort means the wasm runtime is gone for good: report
        // the in-flight request (if any) as unrecoverable and go dead. The
        // error reply settles the batch caller (compile / loadSnapshot);
        // `died` is the one death fact (W2) for the resident port.
        state = "dead";
        fail(currentRequest, new Error(`Lean runtime aborted: ${reason || ABORT_NO_REASON}`), "RUNTIME_ABORTED", false);
        die(null, "abort", reason ? String(reason) : `the Lean runtime aborted: ${ABORT_NO_REASON}`);
      },
    };

    try {
      progress(requestId, "runtime", "Starting the Emscripten runtime");
      importScripts(scriptUrl);
    } catch (error) {
      finishBoot(false, error);
    }
  });
}

// ---------------------------------------------------------------------------
// Persistent compile
// ---------------------------------------------------------------------------

function compile(msg) {
  if (residentMode) {
    // K-i: once the loop is open the header verdict must stay a pure function
    // of the header text — no publish, no compile on the main thread that the
    // loop's pthreads are proxying through. Exact sessions compile BEFORE open.
    fail(msg.requestId, new Error("the resident loop is open; compile is pre-open only."), "BAD_STATE", true);
    return;
  }
  if (state !== "ready") {
    fail(msg.requestId, new Error(`Worker is '${state}', not ready.`), "BAD_STATE", state === "compiling");
    return;
  }
  if (!msg.input || typeof msg.input.source !== "string") {
    fail(msg.requestId, new Error("Malformed compile input."), "INVALID_MESSAGE", true);
    return;
  }
  state = "compiling";
  currentRequest = msg.requestId;
  const started = performance.now();
  compileSeq += 1;
  const fileName = msg.input.fileName || `/workspace/input${compileSeq}.lean`;
  const collector = makeOutputCollector(msg.requestId, fileName);
  const savedSink = sink;
  sink = collector;

  let exitCode = 1;
  let runtimeError = null;
  try {
    // The short file name first: if the source's copy then fails, only that small string is left unreleased.
    const nameObj = mkLeanString(fileName);
    const codeObj = mkLeanString(String(msg.input.source || ""));
    const res = callP(M._lean_wasm_compile, codeObj, nameObj);
    const tag = ioResultTag(res);
    if (tag === 0) {
      const scalar = unboxScalar(ioResultValue(res));
      // The shell returns a UInt32: 0 = clean, otherwise the error count. A
      // 64-bit build boxes UInt32 as a tagged scalar; treat a non-scalar value
      // conservatively as success-with-diagnostics.
      exitCode = scalar === null ? 0 : Number(scalar);
    } else {
      try {
        callP(M._lean_io_result_show_error, res);
      } catch {
        /* already logged */
      }
      const tail = (collector.raw || [])
        .filter((l) => l.stream === "stderr" && l.text.trim() && !l.text.startsWith("[WASM"))
        .slice(-3)
        .map((l) => l.text.trim().slice(0, 220));
      runtimeError = new Error(
        "lean_wasm_compile returned an IO error" + (tail.length ? `: ${tail.join(" · ")}` : " (see log)."),
      );
    }
  } catch (error) {
    runtimeError = error;
  } finally {
    // Keep the sink on this compile's collector: Emscripten pthreads can
    // proxy output back after the call returns, and late lines belong to the
    // last compile rather than the boot log. (savedSink is only restored if
    // a newer collector never replaces it — i.e. never.)
    void savedSink;
    if (state === "compiling") state = "ready";
    currentRequest = null;
  }
  if (state === "dead") {
    // onAbort already reported the failure; do not also post a result.
    return;
  }
  if (isExitStatus(runtimeError)) {
    hostCallExited(msg.requestId, runtimeError, "COMPILE_CRASHED", "a compile"); // HARDENING #98
    return;
  }

  if (runtimeError && collector.diagnostics.length === 0) {
    fail(msg.requestId, runtimeError, "COMPILE_CRASHED", true);
    return;
  }
  const hasErrors =
    exitCode !== 0 || collector.diagnostics.some((d) => d.severity === "error") || Boolean(runtimeError);
  post({
    type: "result",
    requestId: msg.requestId,
    result: {
      operation: "compile",
      success: !hasErrors,
      exitCode,
      elapsedMs: performance.now() - started,
      diagnostics: collector.diagnostics,
      raw: collector.raw,
      memory: memoryTelemetry(),
    },
  });
}

// ---------------------------------------------------------------------------
// Snapshot loading (optional fast boot)
// ---------------------------------------------------------------------------
// Exactly two load paths, both ending in the wasm heap and both handed to
// `_lean_wasm_load_snapshot_mem` — the only browser loader (architecture
// re-evaluation 2, §2.2 L0/L1 (a); T9 "one writer, one reader"):
//
//   1. warm: the prefetch worker (snapshot-prefetch.worker.js) is the SOLE
//      OPFS producer of `qed64-snapshots/<cacheKey>.raw` (network → gunzip
//      → OPFS in a disposable heap); this worker only ever sync-reads that
//      inflated region straight into a wasm allocation — no gunzip, no
//      per-chunk JS buffer;
//   2. cold / no OPFS: fetch → sniff → DecompressionStream → the same wasm
//      allocation. Kept as the fallback because embedders lie about storage
//      and an origin's OPFS view can rot mid-session (HARDENING #6, #16), so
//      a missing or unopenable `.raw` must still boot from the network.
//
// Deleted in W5 (dead on the raw path, and a second multi-GB copy in the JS
// heap on the cold path): the compressed `.snapz` OPFS cache and its
// transactional writer, the download tee that fed it, the MEMFS staging
// file, and the `_lean_wasm_load_snapshot` path-loader branch. A raw region
// another context holds open is retried for RAW_BUSY.waitMs first
// (architecture review R2), then logged. A missing, unopenable, wrong-sized
// (discarded) or busy `.raw` ends in a network boot; one that comes back
// short mid-read or is not a compacted region fails the load (`corrupt`),
// and so does a read the browser itself throws on (classified by its
// message, often `other`).
//
// A cached-only load (`input.stream === false`; docs/EMBEDDING.md §7.4, HARDENING #100: an opt-in entry, which the
// page never streams) takes path 1 or fails before any fetch or allocation: SNAPSHOT_NOT_CACHED when there is no
// region to read, SNAPSHOT_CACHE_BUSY when it is there but stayed held past RAW_BUSY.waitMs. It never takes path 2.

async function snapshotCacheDir() {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("qed64-snapshots", { create: true });
  } catch {
    return null;
  }
}

/** How long a load waits for another context's handle on a cached raw region (R2): an older worker's exclusive
 * handle, or a predecessor tab's worker caught mid-read (Blink terminates one within 2 s). Async sleeps. */
const RAW_BUSY = { waitMs: 3000, retryMs: 100 };
/** Busy, not broken: Chromium's lock error, or any open error on a file that is there at the expected size. */
async function rawOpenIsBusy(file, error, expectedBytes) {
  if (error && error.name === "NoModificationAllowedError") return true;
  try { return expectedBytes > 0 && (await file.getFile()).size === expectedBytes; } catch { return false; }
}
/** A cached-only load's miss (HARDENING #100): SNAPSHOT_NOT_CACHED when there is no region to read (no storage, not
 * stored, the wrong size, unopenable at another size), SNAPSHOT_CACHE_BUSY when it is there at its size but stayed held
 * past RAW_BUSY.waitMs. The page tells them apart: only the first means the region is gone. */
function cachedOnlyMiss(code, what, why) {
  return Object.assign(new Error(`cached-only load: ${what} ${why}; nothing was fetched`), { code });
}
/** Sync-readable RAW (inflated) snapshot region cache entry, or null.
 * browser64's audited finding: OPFS sync-handle reads land directly in the
 * wasm heap at near-memory speed (~1.5 GB in ~200 ms of read service) — a
 * warm boot from a raw cache skips gunzip AND every per-chunk JS buffer.
 * With `cachedOnly`, every miss throws its coded error (`cachedOnlyMiss`) instead of answering null. */
async function openRawSnapshot(rawKey, expectedBytes, cachedOnly = false) {
  const instead = cachedOnly ? "the load is cached-only, so it fails" : "streaming the snapshot instead";
  const dir = await snapshotCacheDir();
  if (!dir || !rawKey) {
    if (cachedOnly) throw cachedOnlyMiss("SNAPSHOT_NOT_CACHED", rawKey || "the region", "cannot be read: this browser's storage (OPFS) could not be opened");
    return null;
  }
  let file;
  try { file = await dir.getFileHandle(rawKey); } catch {
    if (cachedOnly) throw cachedOnlyMiss("SNAPSHOT_NOT_CACHED", rawKey, "is not stored in this browser");
    return null; // not cached (NotFoundError): stream at once
  }
  const started = performance.now();
  let handle;
  for (let tries = 1; ; tries++) {
    try {
      // Read-only: readers share it where the browser knows the mode (Chromium 121+); elsewhere the member is
      // ignored and this is the exclusive handle it always was.
      handle = await file.createSyncAccessHandle({ mode: "read-only" });
      break;
    } catch (error) {
      if (!(await rawOpenIsBusy(file, error, expectedBytes))) {
        if (cachedOnly) throw cachedOnlyMiss("SNAPSHOT_NOT_CACHED", rawKey, `could not be opened (${error && error.name}), and its size is not the ${expectedBytes} bytes the index says`);
        return null;
      }
      const waited = performance.now() - started;
      if (waited >= RAW_BUSY.waitMs) {
        event(null, "log", { stream: "stderr", text: `[boot] raw cache busy: ${rawKey} was held by another tab or worker for ${Math.round(waited)} ms (${tries} tries, ${error && error.name}); ${instead}` });
        if (cachedOnly) throw cachedOnlyMiss("SNAPSHOT_CACHE_BUSY", rawKey, `was held by another tab or worker for ${Math.round(waited)} ms (${tries} tries, ${error && error.name})`);
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, RAW_BUSY.retryMs));
    }
  }
  const size = handle.getSize();
  if (size === 0 || (expectedBytes > 0 && size !== expectedBytes)) {
    // Stale (different bake) or torn — self-heal by discarding, and say so: a discard on every boot looked like a
    // slow network until it was logged (HARDENING #97).
    handle.close();
    event(null, "log", { stream: "stderr", text: `[boot] raw cache discarded: ${rawKey} holds ${size} bytes, the index says ${expectedBytes}; ${instead}` });
    dir.removeEntry(rawKey).catch(() => {});
    if (cachedOnly) throw cachedOnlyMiss("SNAPSHOT_NOT_CACHED", rawKey, `held ${size} bytes, not ${expectedBytes}, and was discarded`);
    return null;
  }
  return { handle, size };
}

/** A body that ends before the bytes it announced is a transfer failure, not
 * a corrupt snapshot (HARDENING #63): the page classifies these words as
 * `network` (lib/failure.ts TRANSFER_ENDED_EARLY), whatever the decoder then
 * says about the short input ("Compressed input was truncated."). The same
 * words as snapshot-prefetch.worker.js. */
function transferEndedEarly(target, received, expected) {
  const file = target.pathname.slice(target.pathname.lastIndexOf("/") + 1) || target.pathname;
  return new Error(`the transfer of ${file} ended early: received ${received} of ${expected} bytes`);
}

async function loadSnapshot(msg) {
  if (residentMode) {
    // K-i (see compile): a snapshot published after open would change the
    // verdict for a header Lean already elaborated and reused (`unchanged`).
    fail(msg.requestId, new Error("the resident loop is open; loadSnapshot is pre-open only."), "BAD_STATE", true);
    return;
  }
  if (state !== "ready") {
    fail(msg.requestId, new Error(`Worker is '${state}', not ready.`), "BAD_STATE", true);
    return;
  }
  if (!msg.input || typeof msg.input.url !== "string") {
    fail(msg.requestId, new Error("Malformed loadSnapshot input."), "INVALID_MESSAGE", true);
    return;
  }
  const { url, name, expectedBytes, cacheKey, runtime, transferBytes, stream } = msg.input;
  // A cached-only load (`stream: false`; docs/EMBEDDING.md §7.4, HARDENING #100): an opt-in environment the page
  // loads only from a complete raw region. Never fetched or inflated here; any other value, or none, keeps path 2.
  const cachedOnly = stream === false;
  const safeName = String(name || "boot.snap").replace(/[^A-Za-z0-9._-]/g, "_");
  // Same origin only (HARDENING #57): a region is committed to this site's
  // cache under the key the index names and loaded on every later visit.
  // A host with no `self.location` (a Node harness) is told so by name.
  let target = null;
  try { target = new URL(url, self.location.href); } catch { /* not a URL, or no location */ }
  if (!target || target.origin !== self.location.origin) {
    const where = target ? target.origin : self.location ? "an invalid URL" : "a URL on a host without self.location";
    fail(msg.requestId, new Error(`snapshot '${safeName}': ${where} is not this site`), "SNAPSHOT_URL_REFUSED", true);
    return;
  }
  // Pairing (phase 1): a snapshot is a compacted region of the EXACT runtime
  // that baked it; loading one against another build traps "memory access
  // out of bounds" deep in the region loader. When the index entry names its
  // `runtime` (buildId), refuse a mismatch here with a structured code the
  // page can render (bug class C6). Absent `runtime` = a pre-pairing index,
  // accepted as before.
  const booted = bootConfig && bootConfig.runtime ? bootConfig.runtime.buildId : undefined;
  if (typeof runtime === "string" && runtime.length > 0 && runtime !== booted) {
    fail(
      msg.requestId,
      new Error(`snapshot '${safeName}' was baked for runtime ${runtime}; this worker booted ${booted}`),
      "SNAPSHOT_UNPAIRED",
      true,
      { expectedRuntime: runtime, bootedRuntime: booted },
    );
    return;
  }
  // Both paths write the region into ONE wasm-malloc'd buffer sized from the
  // index entry's RAW byte count (for gzip-served snapshots content-length is
  // only the transfer size) and hand it to the in-memory loader. A runtime
  // without that export, or an index without `bytes`, cannot be served in
  // the browser at all: the MEMFS + path-loader stand-in was deleted (W5),
  // so refuse up front with a message that names the missing datum.
  const total = Number(expectedBytes) || 0;
  if (typeof M._lean_wasm_load_snapshot_mem !== "function" || !bootMemory || total <= 0) {
    fail(
      msg.requestId,
      new Error(`snapshot '${safeName}': needs _lean_wasm_load_snapshot_mem in the runtime and the raw byte count in the index (got ${String(expectedBytes)})`),
      "SNAPSHOT_FAILED",
      true,
    );
    return;
  }
  const started = performance.now();
  state = "compiling"; // snapshot loads own the runtime exactly like a compile
  let heapPtr = null;
  let received = 0;
  let reader = null;
  let rawSource = null;
  let prevSinkRef = null;
  let endedEarly = null; // set when the network body ended short of its Content-Length
  try {
    const rawKey = cacheKey ? `${cacheKey}.raw` : null;
    // Before the fetch and the region's allocation: a cached-only miss frees nothing and fetches nothing.
    if (cachedOnly && !rawKey) throw cachedOnlyMiss("SNAPSHOT_NOT_CACHED", `snapshot '${safeName}'`, "names no cache key");
    rawSource = rawKey ? await openRawSnapshot(rawKey, total, cachedOnly) : null;
    let response = null;
    if (!rawSource) {
      // Fail on HTTP status BEFORE allocating a multi-GB region, so a bad URL
      // costs nothing in the heap.
      response = await fetch(url);
      if (!response.ok || !response.body) throw new Error(`snapshot fetch: HTTP ${response.status}`);
      // The request was on this site; a redirect off it is refused too, and an
      // HTML answer (a router's fallback page) is a deploy problem, not a region.
      if (response.redirected && new URL(response.url).origin !== self.location.origin) throw new Error(`SNAPSHOT_URL_REFUSED: redirected to ${new URL(response.url).origin}, not this site`);
      if (/text\/html/i.test(response.headers.get("content-type") || "")) throw new Error("snapshot fetch: the server answered HTML, not a snapshot");
    }
    heapPtr = asPtr(M._malloc(asPtr(total)));
    regionBytesTotal += total;
    if (heapPtr === 0n) throw new Error(`snapshot: could not allocate ${total} bytes in the wasm heap`);
    const magic = [0x6f, 0x6c, 0x65, 0x61, 0x6e]; // "olean"
    if (rawSource) {
      // Warm fast path: the inflated region sits in OPFS — sync-read it in
      // large slices DIRECTLY into the wasm allocation. Re-derive the heap
      // view per slice (a shared memory's buffer object changes on growth).
      const SLICE = 64 * 1048576;
      let off = 0;
      while (off < total) {
        const n = Math.min(SLICE, total - off);
        const view = new Uint8Array(bootMemory.buffer, Number(heapPtr) + off, n);
        const got = rawSource.handle.read(view, { at: off });
        if (got <= 0) throw new Error("raw snapshot cache truncated mid-read");
        if (off === 0 && magic.some((b, i) => view[i] !== b)) {
          throw new Error("raw snapshot cache is not a compacted-region file");
        }
        off += got;
        progress(msg.requestId, "snapshot-cache", "Loading environment snapshot", off, total, "bytes");
      }
      rawSource.handle.close();
      rawSource = null;
      received = total;
    } else {
      // Cold path. Gzip-served snapshots inflate through DecompressionStream
      // — but only if the bytes that arrive are still gzip. Servers that
      // recognise the .gz extension add `Content-Encoding: gzip` and the
      // browser inflates transparently; trusting the URL would then gunzip
      // plain olean bytes ("incorrect header check", HARDENING #19). Sniff
      // the magic on the first chunk instead.
      //
      // A body that ENDS short of the compressed bytes it should carry errors
      // with the transfer failure instead of closing, so the decoder never
      // flushes a short input into a "corrupt" verdict. The expectation is
      // the response's Content-Length when the body is not content-encoded
      // (an encoded body's length counts other bytes than the stream
      // yields), else the index's transfer size (`transferBytes`, an
      // optional input field: docs/EMBEDDING.md §7.7, messages change
      // additively) once the first chunk shows gzip, exactly as
      // snapshot-prefetch.worker.js does. The boot's cause comes from THIS
      // stream when the prefetch failed first, so it must see a cut the
      // same way (HARDENING #63 follow-up 1).
      const encoding = (response.headers.get("content-encoding") || "").trim().toLowerCase();
      let expectedTransfer = !encoding || encoding === "identity" ? Number(response.headers.get("content-length")) || 0 : 0;
      const rawReader = response.body.getReader();
      const head = await rawReader.read();
      if (head.done || !head.value) {
        if (expectedTransfer > 0) throw transferEndedEarly(target, 0, expectedTransfer);
        throw new Error("snapshot fetch: empty body");
      }
      if (head.value[0] === 0x3c) throw new Error("snapshot fetch: the server answered HTML, not a snapshot");
      const isGzip = head.value.length >= 2 && head.value[0] === 0x1f && head.value[1] === 0x8b;
      if (!expectedTransfer && isGzip && typeof transferBytes === "number" && transferBytes > 0) expectedTransfer = transferBytes;
      let arrived = head.value.length;
      const replay = new ReadableStream({
        start(controller) {
          controller.enqueue(head.value);
        },
        async pull(controller) {
          const { done, value } = await rawReader.read();
          if (!done) {
            arrived += value.length;
            controller.enqueue(value);
          } else if (expectedTransfer > 0 && arrived < expectedTransfer) {
            controller.error((endedEarly = transferEndedEarly(target, arrived, expectedTransfer)));
          } else controller.close();
        },
        cancel(reason) {
          return rawReader.cancel(reason);
        },
      });
      const body = isGzip ? replay.pipeThrough(new DecompressionStream("gzip")) : replay;
      reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (received === 0 && (value.length < 5 || magic.some((b, i) => value[i] !== b))) {
          throw new Error("snapshot is not a compacted-region file");
        }
        if (received + value.length > total) throw new Error("snapshot: more bytes than the index declares");
        // Re-read .buffer each chunk (a shared memory's buffer object changes
        // on growth) and window the view: offsets past 2^32 are fine, a
        // whole-heap view of a multi-GiB buffer is not in every engine.
        new Uint8Array(bootMemory.buffer, Number(heapPtr) + received, value.length).set(value);
        received += value.length;
        progress(msg.requestId, "snapshot", "Loading environment snapshot", received, total, "bytes");
      }
    }
    if (received !== total) throw new Error(`snapshot: received ${received} bytes, index declares ${total}`);
    // The region load below is one synchronous wasm call (1–2 min for a
    // whole-Mathlib environment); tell the host before blocking so it can
    // show an honest "loading into Lean" stage instead of a pegged bar. The
    // runtime streams "[WASM INIT] i/n Module" lines through printErr DURING
    // the call (JS callbacks run synchronously inside it), so a temporary
    // sink turns them into live per-module progress.
    progress(msg.requestId, "snapshot-load", "Loading the environment into Lean", undefined, undefined, "");
    const prevSink = sink;
    prevSinkRef = { sink: prevSink };
    sink = {
      push(stream, text) {
        const m = /^\[WASM INIT\] (\d+)\/(\d+) (.*)$/.exec(text);
        if (m) progress(msg.requestId, "snapshot-init", m[3], Number(m[1]), Number(m[2]), "modules");
        else if (prevSink) prevSink.push(stream, text);
      },
    };
    // The runtime takes ownership of the buffer as the region's backing store.
    const owned = heapPtr;
    heapPtr = null;
    // Third arg: `flags`. On a runtime before kernel 0045, bit 0 (patch 0016)
    // runs the [init] attribute replay, which the app always needs (compiles
    // die without it); from 0045 (lean-v4.36.0-e4ef493) `flags` is ignored
    // and every load replays, but the export keeps its three i64 parameters.
    // So pass 1n on every runtime (the fork's EMBED-RUNTIME.md §2): these
    // workers drive any runtime from embedding/closure.json
    // runtime.minKernelPatch on, not only the one QED64 serves.
    const res = M._lean_wasm_load_snapshot_mem(owned, asPtr(received), 1n);
    sink = prevSink;
    memCheckpoint(`snapshot-loaded:${safeName}`);
    const tag = ioResultTag(res);
    const scalar = unboxScalar(ioResultValue(res));
    const ok = tag === 0 && (scalar === null || scalar === 0n);
    post({
      type: "result",
      requestId: msg.requestId,
      result: { operation: "loadSnapshot", success: ok, elapsedMs: performance.now() - started },
    });
  } catch (error) {
    // A mid-stream failure (allocation, network, torn cache) must not strand
    // a partial multi-GB region in the wasm heap: the fallback import that
    // follows runs under whatever heap this leak would have consumed.
    // An errored stream's cancel() rejects with its error: caught, not an unhandled rejection.
    try { reader?.cancel().catch(() => {}); } catch { /* stream already dead */ }
    try { rawSource?.handle.close(); } catch { /* already closed */ }
    if (isExitStatus(error)) {
      // HARDENING #98: Lean exited inside the load. The region is already the runtime's, and the runtime is spent.
      hostCallExited(msg.requestId, error, "SNAPSHOT_FAILED", `the load of snapshot '${safeName}'`);
      return;
    }
    if (heapPtr !== null) { try { M._free(heapPtr); } catch { /* best effort */ } }
    // Whatever the decoder or the size check made of a short body, it was the transfer.
    const missed = error && (error.code === "SNAPSHOT_NOT_CACHED" || error.code === "SNAPSHOT_CACHE_BUSY") ? error.code : null;
    fail(msg.requestId, endedEarly || error, missed || "SNAPSHOT_FAILED", true); // a cached-only miss keeps its code (HARDENING #100)
  } finally {
    if (prevSinkRef) sink = prevSinkRef.sink;
    if (state === "compiling") state = "ready";
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

self.addEventListener("message", (e) => {
  const msg = e.data;
  // `lsp` is fire-and-forget (§2.2 L2 "postMessage, no promise"): no
  // requestId, no reply — the machine queues it until the loop is open.
  if (msg && msg.protocol === PROTOCOL && msg.type === "lsp") {
    if (msg.msg && typeof msg.msg === "object") frontDoorApply({ kind: "client", msg: msg.msg, replay: msg.replay === true });
    return;
  }
  if (!msg || msg.protocol !== PROTOCOL || typeof msg.requestId !== "string") {
    fail(undefined, new Error("Malformed worker message."), "INVALID_MESSAGE", false);
    return;
  }
  switch (msg.type) {
    case "capabilities":
      post({ type: "result", requestId: msg.requestId, result: capabilities() });
      break;
    case "boot":
      void boot(msg);
      break;
    case "compile":
      compile(msg);
      break;
    case "loadSnapshot":
      void loadSnapshot(msg);
      break;
    case "telemetry":
      // A fresh status first (deduplicated: nothing when unchanged): the session
      // polls telemetry while it holds an edit for the pool, and an idle worker
      // emits no server frame to carry the pool sample that would release it.
      emitStatus();
      post({
        type: "result",
        requestId: msg.requestId,
        result: { operation: "telemetry", state, memory: memoryTelemetry(), status: frontDoor ? { ...hostStatus } : undefined },
      });
      break;
    case "lsp-arm":
      frontDoorArm(msg);
      break;
    case "write-files":
      writeFiles(msg);
      break;
    case "dispose":
      post({ type: "result", requestId: msg.requestId, result: { operation: "dispose" } });
      self.close();
      break;
    default:
      // Recoverable: a page newer than this worker asks for something it lacks;
      // the request fails, the session lives (a death here halted the relay on
      // every reboot). Pages detect requests with `capabilities().requests`.
      fail(msg.requestId, new Error(`Unknown request '${msg.type}'.`), "UNSUPPORTED_REQUEST", true);
  }
});

// Pure internals exposed for the unit-test harness (no effect in production).
self.__qed64TestExports = {
  parseDiagnostic,
  makeOutputCollector,
  validatePackEntry,
  unboxScalar,
  asPtr,
  asNum,
  mkLeanString,
  // The pack mount under test (tests/unit/mount-packs.test.ts): which WORKERFS a Blob pack mounts through.
  mountPacks,
  capabilities,
  createSharedMemory64,
  // Runtime chunk fetch under test (tests/unit/runtime-chunk-progress.test.ts):
  // in-chunk progress over a scripted body, verification unchanged, a v2
  // gzip part verified as served, then inflated.
  fetchChunk,
  // Ring writer under test (tests/unit/ring-writer.test.ts): a fake shared
  // memory stands in for the wasm heap, and `residentMode` is forced so the
  // FIFO, the park/drain and the cap/2 refusal run against the real code;
  // the front-door path on top is driven through `frontDoor.host` + the
  // real `lsp` / `lsp-arm` dispatch.
  resident: {
    RESIDENT_RING_CAP,
    attachRing(memory, ctrlPtr) {
      bootMemory = memory;
      residentRingPtr = ctrlPtr;
      residentMode = true;
    },
    residentRingWrite,
    residentOpenLoop,
    residentFrame,
    die,
    snapshot: () => ({ died, residentMode, lspMode, queued: residentQueue.length, pumping: residentPumping }),
  },
  // Lean-side liveness under test (tests/unit/liveness.test.ts): the pure
  // bookkeeping with a fake clock, the mailbox kick, the boot instrumentation,
  // and the live loop (start, one step, stop) with its state.
  liveness: { LIVENESS, LIVENESS_PROBE_PREFIX, createLiveness, livenessClientRequest, livenessServerFrame, livenessTick, kickMailbox, instrumentRuntimeMailbox, mailboxBootLine, EXIT_ENTRY_NAMES, runtimeMailbox, state: () => liveness, step: () => livenessStep(), start: () => startLiveness(), stop: () => stopLiveness() },
  // The thread guard under test (tests/unit/thread-guard.test.ts, HARDENING #98): the spawnThread wrapper, the
  // tripwire and the boot line, and a copy of their state, which tests/adversarial/liveness-faults.mjs and the
  // fileworker-exit probe read in a live worker.
  threadGuard: { NULL_THREAD_DEATH, state: () => ({ ...threadGuard }), guardThreadSpawns, armThreadTripwire, threadTripwire, threadGuardBootLine },
  // Runtime lifetime locks under test (tests/unit/runtime-locks.test.ts): the
  // lock names and the pthread prelude.
  lifetime: { ALIVE_LOCK, WANTED_LOCK, pthreadPrelude },
  // The raw snapshot cache's busy-handle retry under test (tests/unit/raw-cache-busy.test.ts, review R2): the
  // bound is mutable so a test shortens it in its own sandbox.
  rawCache: { RAW_BUSY, openRawSnapshot },
  // Front-door host wiring under test (tests/unit/front-door.test.ts): the
  // machine's state and the merged status, read-only.
  frontDoor: {
    state: () => frontDoor,
    status: () => ({ ...hostStatus }),
    armed: () => frontDoorArmed,
    open: () => residentMode,
    /** Stand in for the runtime the harness has no wasm for: the host state
     * a snapshot load or a finished boot would leave, a fake module with the
     * four resident-transport exports, and a fake shared heap for the ring. */
    host({ state: s, M: m, memory }) {
      if (s !== undefined) state = s;
      if (m !== undefined) M = m;
      if (memory !== undefined) bootMemory = memory;
    },
  },
};

post({ type: "boot" });
