#!/usr/bin/env node
// fileworker-exit-probe.mjs — browser-free proof that a resident FileWorker
// exit is a precise, immediate `died` reason "exit" (docs/HARDENING.md #52, the exit hook).
//
// It runs the REAL public/workers/lean.worker.js under Node in the glue's own
// global scope — exactly the browser's arrangement, where the worker
// importScripts() the classic-script glue into its global — and drives it with
// the page's protocol: `boot` → `loadSnapshot` (init) → `lsp-arm` → `lsp`
// initialize/didOpen. Only the network is stubbed (`materialize` and `fetch`
// read the local stage1 artifact and init snapshot). Everything the exit path
// touches is the shipped code: the preRun mailbox instrumentation and exit
// hook, the runtime keepalive push, the front door, residentOpenLoop, die().
//
// Scenarios (one per process: the glue evaluates once per global):
//   eval-exit      page didChange with `#eval (IO.Process.exit 3 : IO Unit)`:
//                  the user-reachable exit. C exit() is the glue's `exit`
//                  import (exitJS), which on a pthread proxies
//                  the table's `exitOnMainThread` entry (async) → expect code 3.
//   exit           raw `exit` notification into the ring: the main loop
//                  returns, workerMain calls IO.Process.forceExit 0 → _Exit →
//                  proc_exit, proxied as the table's `_proc_exit` entry (SYNC) → code 0.
//                  (Not page-reachable: the front door never forwards `exit`.)
//   shutdown-exit  raw `shutdown` request (no params) then `exit`: the
//                  FileWorker's main loop has no case for a param-less request
//                  ("Got invalid JSON-RPC message"), so it dies of the
//                  shutdown with forceExit 1 → `_proc_exit`, code 1.
//   null-thread    HARDENING #98, the thread guard on the real glue: the heap
//                  is capped low (--cap-mib, default 1 GiB; the session holds
//                  0.5-0.6 GiB when the trigger comes), and a didChange
//                  appends the kernel's M1 program as an
//                  `#eval` (--threads dedicated tasks, one every 20 ms, each
//                  holding its ~8 MiB thread block for 6 s), so a thread
//                  creation meets the cap. What it then expects depends on the
//                  runtime, a fact read before the run (`w1Fix` in the
//                  verdict), never on how the run ends:
//                  - before the kernel's W1 fix (every runtime up to
//                    lean-v4.36.0-e4ef493): __pthread_create zeroes the start
//                    of memory and hands spawnThread pthread_ptr 0, proxied
//                    from the elaborating pthread. Expect exactly one `died`,
//                    the guard's ("crash", "out of memory: a new thread got no
//                    memory (pthread_ptr 0)") with each such spawn answered 6
//                    and the native-symbol table at 0; nothing unclean (a
//                    RuntimeError, a pthread's "worker sent an error!", an
//                    uncaught exception) before it, and no wedge;
//                  - with the fix (kernel patch 0049: the release.json beside
//                    the artifact, describing its lean.wasm, has kernel.patch
//                    0049 or later; or --w1-fixed for a runtime without a
//                    record): __pthread_create refuses before its memset.
//                    Expect exactly one `died`, Lean's "INTERNAL PANIC: out of
//                    memory" (exit 1), no NULL block, the table intact, and
//                    nothing unclean before it; the same with --no-guard.
//                  A run that never exercises this (no NULL block before the
//                  fix; no death and no NULL block with it) exits 2 and says
//                  what happened instead: it is never a pass.
//
//   --no-hook      restore the glue's original table entries after the
//                  worker's preRun (the behaviour before the exit hook): the control that
//                  shows the silent stall. With --edit-after-idle the probe
//                  then edits and waits for the liveness layer's verdict.
//   --no-guard     restore the glue's own spawnThread after the worker's
//                  preRun (the behaviour before the thread guard; the
//                  tripwire stays armed): with null-thread before the W1 fix,
//                  the control that shows threads started on the zeroed block,
//                  something unclean after them, and the tripwire's death
//                  within two liveness ticks of the first NULL block.
//   --w1-fixed     null-thread: declare a runtime with the kernel's W1 fix
//                  that has no release.json beside it (a prototype or a build
//                  tree); refused (exit 2) when a record for this lean.wasm
//                  says otherwise.
//   Every scenario records each spawnThread call (its pthread_ptr and the
//   answer) through a pass-through wrapper outside the worker's, and the
//   worker's own guard state (`threadGuard`).
//
//   node --stack-size=8192 pipeline/snapshot/fileworker-exit-probe.mjs --scenario exit
//     [--no-hook] [--no-guard] [--idle-ms 20000] [--edit-after-idle] [--json <out.json>]
//     [--cap-mib <MiB>] [--threads 48] [--w1-fixed] (null-thread only)
//     [--artifact <stage1>] [--lib <tree>] [--snap <init.snap>]
//     [--min-free-gb 14] [--wait-slot-s 1800]
// Prints `EXIT-PROBE {json}` last. exit 0 = the scenario's expectation held,
// 1 = it did not, 2 = setup error (null-thread: also a run that did not
// exercise the scenario), 3 = host rule (no slot within the wait).
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const has = (f) => process.argv.includes(`--${f}`);
// `via`: the proxied-function table entry the exit goes through, by name (K6: the worker finds it by identity).
// null-thread expects a death, not an exit: its own checks are below.
const SCENARIOS = {
  "eval-exit": { code: 3, via: "exitOnMainThread" },
  exit: { code: 0, via: "_proc_exit" },
  "shutdown-exit": { code: 1, via: "_proc_exit" },
  "null-thread": { code: null, via: null },
};
const SCENARIO = arg("scenario", "exit");
if (!SCENARIOS[SCENARIO]) { console.error(`unknown --scenario ${SCENARIO} (${Object.keys(SCENARIOS).join(", ")})`); process.exit(2); }
const HOOK = !has("no-hook");
const GUARD = !has("no-guard");
// null-thread: the heap's cap and the number of dedicated tasks. On lean-v4.36.0-e4ef493 the session holds 0.5-0.6 GiB
// at the trigger, and 1 GiB (the kernel's M1 cap) fits only part of the 48 thread blocks: the first NULL block came at
// the 22nd or 23rd spawn after the trigger (2026-12-01; at 1152 MiB, the 29th). Other scenarios keep the page's ladder.
const CAP_MIB = Number(arg("cap-mib", "1024"));
const THREADS = Number(arg("threads", "48"));
if (SCENARIO === "null-thread" && !(Number.isInteger(CAP_MIB) && CAP_MIB >= 256 && Number.isInteger(THREADS) && THREADS >= 1)) {
  console.error(`--cap-mib takes whole MiB >= 256 and --threads a count >= 1 (got ${arg("cap-mib", "")} and ${arg("threads", "")})`);
  process.exit(2);
}
const NULL_WINDOW_MS = 120_000; // trigger to death: the #eval's elaboration and its spawns take seconds; a wedge takes 22 s
const IDLE_MS = Number(arg("idle-ms", "20000"));
const EDIT_AFTER_IDLE = has("edit-after-idle");
const POST_DEATH_MS = Number(arg("post-death-ms", "5000"));
const MIN_FREE_GB = Number(arg("min-free-gb", process.env.QED64_MIN_FREE_GB ?? "14"));
const WAIT_SLOT_S = Number(arg("wait-slot-s", "1800"));
const JSON_OUT = arg("json", "") && path.resolve(process.cwd(), arg("json", ""));
const artifactDir = path.resolve(arg("artifact", path.join(repoRoot, "pipeline/toolchain/work/build/stage1")));
const libLean = path.resolve(arg("lib", path.join(artifactDir, "lib/lean")));
const snapPath = path.resolve(arg("snap", path.join(repoRoot, "work/snapshot/init.snap")));
const leanJs = path.join(artifactDir, "bin/lean.js");
const leanWasm = path.join(artifactDir, "bin/lean.wasm");
const workersDir = path.join(repoRoot, "public/workers");

const t0 = Date.now();
const log = (s) => console.log(`[exit-probe +${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const f of [leanJs, leanWasm, snapPath]) if (!fs.existsSync(f)) { console.error(`error: ${f} not found`); process.exit(2); }
const sizeOf = (f) => fs.statSync(f).size;
// The manifest describes the artifact truthfully: the worker refuses one whose buildId is not
// "wasm64-" + sha256(lean.wasm)[:16] (RUNTIME_MANIFEST_MISMATCH, docs/EMBEDDING.md §7.2).
const sha256Of = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const wasmSha = sha256Of(leanWasm);

// null-thread (HARDENING #98): whether this runtime carries the kernel's W1 fix (patch 0049, a backport of
// emscripten#28402: __pthread_create refuses a thread block it could not get, before its memset, and Lean panics). A
// fact about the runtime, read before the run and never taken from its outcome: the release record an adoption fetches
// beside the artifact (work/adopt/<id>/artifact/release.json), when it describes this lean.wasm; its `kernel.patch` is
// the release's patch level (NNNN, then an optional lowercase suffix). A runtime without one is declared by --w1-fixed.
const W1_FIX_PATCH = "0049";
const patchAtLeast = (p, floor) => {
  const a = Number(p.slice(0, 4));
  const b = Number(floor.slice(0, 4));
  return a !== b ? a > b : p.slice(4) >= floor.slice(4);
};
function w1FixOf() {
  const declared = has("w1-fixed");
  const file = path.join(artifactDir, "release.json");
  let r = null;
  try { r = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* no record, or not one: the flag decides */ }
  const patch = r?.kernel?.patch;
  if (r?.runtime?.buildId !== `wasm64-${wasmSha.slice(0, 16)}` || typeof patch !== "string" || !/^\d{4}[a-z]?$/.test(patch)) {
    const none = r === null ? "no release.json beside the artifact" : `the release.json beside the artifact (${r?.id ?? "no id"}) names no kernel.patch for this lean.wasm`;
    return { fixed: declared, source: declared ? `--w1-fixed (${none})` : `${none}: a runtime before the fix (--w1-fixed declares one with it)` };
  }
  const fixed = patchAtLeast(patch, W1_FIX_PATCH);
  if (declared && !fixed) {
    console.error(`--w1-fixed contradicts ${file}: ${r.id} has kernel.patch ${patch}, before the fix (${W1_FIX_PATCH})`);
    process.exit(2);
  }
  return { fixed, source: `release.json ${r.id}: kernel.patch ${patch}` };
}
const W1 = SCENARIO === "null-thread" ? w1FixOf() : null;

// ---------- host rules (shared 36 GB host) ----------
// One heavy wasm process at a time: wait while a browser, a node-runner, or
// another `node --stack-size=8192` probe runs, or reclaimable memory is low.
function freeInactiveGB() {
  if (fs.existsSync("/usr/bin/vm_stat")) {
    const t = execFileSync("/usr/bin/vm_stat").toString();
    const page = Number(/page size of (\d+) bytes/.exec(t)[1]);
    const get = (k) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(t)?.[1] ?? 0);
    return ((get("Pages free") + get("Pages inactive")) * page) / 1e9;
  }
  if (fs.existsSync("/proc/meminfo")) {
    const t = fs.readFileSync("/proc/meminfo", "utf8");
    const avail = Number(/^MemAvailable:\s+(\d+)/m.exec(t)?.[1] ?? 0);
    if (avail > 0) return (avail * 1024) / 1e9;
    const free = Number(/^MemFree:\s+(\d+)/m.exec(t)?.[1] ?? 0);
    const buffers = Number(/^Buffers:\s+(\d+)/m.exec(t)?.[1] ?? 0);
    const cached = Number(/^Cached:\s+(\d+)/m.exec(t)?.[1] ?? 0);
    return ((free + buffers + cached) * 1024) / 1e9;
  }
  return Infinity;
}
// This process and its ancestors are not peers: the shell that launched the
// probe carries the same `node --stack-size=8192` in its command line.
const self_ = new Set();
for (let pid = process.pid; pid > 1 && !self_.has(pid);) {
  self_.add(pid);
  try { pid = Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)]).toString().trim()); } catch { break; }
}
// Nor are its own children: on macOS the host lock runs a command as `caffeinate -i <command>`, and caffeinate execs
// the command in its own process and keeps a forked watcher, a child of this probe that carries the same command line.
function heavyPeers() {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="]).toString().split("\n");
  return rows.map((r) => r.trim()).filter((r) => {
    const [pid, ppid] = r.split(/\s+/, 2);
    if (!pid || self_.has(Number(pid)) || Number(ppid) === process.pid) return false;
    return /chrome-headless-shell|node-runner\.mjs|\bnode\b.*--stack-size=8192/.test(r);
  }).map((r) => r.slice(0, 140));
}
async function waitForSlot() {
  const deadline = Date.now() + WAIT_SLOT_S * 1000;
  let said = "";
  for (;;) {
    const peers = heavyPeers();
    const free = freeInactiveGB();
    if (peers.length === 0 && free >= MIN_FREE_GB) {
      await sleep(1000 + Math.floor(Math.random() * 2000)); // two waiters freed at once: re-check after a jitter
      if (heavyPeers().length === 0) return free;
      continue;
    }
    const why = peers.length ? `heavy peer running: ${peers[0]}` : `free+inactive ${free.toFixed(1)} GB < ${MIN_FREE_GB} GB`;
    if (why !== said) { log(`waiting for the heavy slot — ${why}`); said = why; }
    if (Date.now() > deadline) { console.error(`refusing: no heavy slot within ${WAIT_SLOT_S} s (${why})`); process.exit(3); }
    await sleep(5000);
  }
}

// ---------- the worker's global scope ----------
// The glue is a classic script: its top-level vars and functions become
// properties of this global (`proxiedFunctionTable`, `_proc_exit`, ...), the
// worker's `self.*` reads see them, and the worker's own top-level bindings
// are reachable by name from runInThisContext — the probe reads them there.
const events = []; // every message the worker posted: { t, msg }
const waiters = new Map(); // requestId -> { resolve }
const listeners = { message: [], unhandledrejection: [] };
const st = { triggeredAt: 0, died: [], progress: { version: 0, processing: -1 }, diags: [], logsAfterDeath: [], uncaught: [], unclean: [], errors: [], panics: [] };
const QUIET_LOG = /^\s*$|^\[DEBUG:PROGRESS\]|^\[WASM INIT\]/;
// An unclean ending's marks (HARDENING #98): a wasm trap or abort on any thread, a pthread's error the glue reports
// ("worker sent an error!"). Each is kept with its time, to tell what came before the death from what followed it.
const UNCLEAN_LOG = /RuntimeError|worker sent an error|memory access out of bounds|Aborted\(|null function|signature mismatch|unreachable/;

globalThis.self = globalThis;
// A dedicated worker's `self.location`: the worker refuses a snapshot URL off
// its origin (HARDENING #57), so the stubbed snapshot is a path on this one.
// The glue never reads it here (`__filename` names its script first).
globalThis.location = new URL("http://qed64-probe.localhost/workers/lean.worker.js");
globalThis.postMessage = (msg) => {
  const t = Date.now();
  events.push({ t, msg });
  if (msg.type === "ready" || msg.type === "result" || msg.type === "error") {
    const w = waiters.get(msg.requestId);
    if (w) { waiters.delete(msg.requestId); w.resolve(msg); }
    if (msg.type === "error") {
      st.errors.push({ t, requestId: msg.requestId ?? null, code: msg.error?.code, recoverable: msg.error?.recoverable, message: String(msg.error?.message ?? "").slice(0, 200) });
      log(`worker error reply (${msg.requestId}): ${msg.error?.code} ${msg.error?.message}`);
    }
    return;
  }
  if (msg.type !== "event") return;
  if (msg.kind === "died") {
    st.died.push({ t, code: msg.code, reason: msg.reason, mode: msg.mode, message: msg.message });
    log(`DIED ${JSON.stringify({ code: msg.code, reason: msg.reason, mode: msg.mode, message: msg.message })}${st.triggeredAt ? ` ${t - st.triggeredAt} ms after the trigger` : ""}`);
  } else if (msg.kind === "log") {
    const text = String(msg.text ?? "");
    if (st.died.length) st.logsAfterDeath.push(text.slice(0, 200));
    if (UNCLEAN_LOG.test(text)) st.unclean.push({ t, text: text.slice(0, 300) });
    if (/INTERNAL PANIC: out of memory/.test(text)) st.panics.push({ t, text: text.slice(0, 200) });
    if (!QUIET_LOG.test(text)) log(`worker ${msg.stream}: ${text.slice(0, 220)}`);
  } else if (msg.kind === "lsp") {
    const m = msg.msg;
    if (m.method === "$/lean/fileProgress") {
      st.progress = { version: m.params?.textDocument?.version ?? 0, processing: (m.params?.processing ?? []).length };
    } else if (m.method === "textDocument/publishDiagnostics") {
      st.diags = (m.params?.diagnostics ?? []).map((d) => d.message.slice(0, 120));
    }
  }
};
globalThis.addEventListener = (type, fn) => (listeners[type] ??= []).push(fn);
globalThis.close = () => {};
process.on("unhandledRejection", (reason) => {
  st.uncaught.push(`unhandledRejection: ${String(reason?.stack ?? reason).slice(0, 200)}`);
  for (const fn of listeners.unhandledrejection) fn({ reason, preventDefault() {} });
});
process.on("uncaughtException", (e) => {
  st.uncaught.push(`uncaughtException: ${String(e?.stack ?? e).slice(0, 300)}`);
  st.unclean.push({ t: Date.now(), text: `uncaughtException: ${String(e?.stack ?? e).slice(0, 300)}` });
  log(`UNCAUGHT ${String(e?.stack ?? e).slice(0, 300)}`);
});

// `spawns`: every spawnThread call the probe's own pass-through wrapper saw (outside the worker's guard, or around the
// glue's own spawnThread under --no-guard): when, the pthread_ptr it carried, and the answer (0 = a thread started).
const harness = { proxiedExits: [], onExitCalls: [], hookInstalled: null, glueSpawnThread: null, spawns: [] };
globalThis.importScripts = (...urls) => {
  for (const url of urls) {
    const file = path.isAbsolute(url) ? url : path.join(workersDir, url);
    if (file === leanJs) prepareGlue();
    vm.runInThisContext(fs.readFileSync(file, "utf8"), { filename: file });
  }
};

/** Just before boot evaluates the glue: Node-side globals the glue reads,
 * and one preRun after the worker's own two (its mailbox instrumentation and
 * mounts): the library tree, and the table entries this probe observes. */
function prepareGlue() {
  globalThis.require = createRequire(leanJs);
  globalThis.__filename = "/bin/lean.js";
  globalThis.__dirname = "/bin";
  const M = globalThis.Module;
  // The worker starts every pthread from its browser-only prelude (a blob: URL that calls importScripts and takes a
  // Web Lock; HARDENING #94). Node's worker_threads takes only a file path and has no importScripts, so under Node
  // the pthreads start from the glue file itself, as they did before #94, and keep Node's own mailbox mode.
  M.mainScriptUrlOrBlob = leanJs;
  const workerOnExit = M.onExit;
  M.onExit = (code) => { harness.onExitCalls.push({ t: Date.now(), code }); return workerOnExit(code); };
  // Before the worker's own preRun wraps it (HARDENING #98): the glue's spawnThread as the glue built it.
  M.preRun.unshift(function glueSpawnThread() { harness.glueSpawnThread = globalThis.spawnThread; });
  M.preRun.push(function exitProbe() {
    const FS = globalThis.Module.FS;
    const NODEFS = globalThis.Module.NODEFS ?? FS.filesystems.NODEFS; // emscripten#27940: emsdk >= 6.0.13 has no FS.filesystems
    FS.mount(NODEFS, { root: libLean }, "/lib/lean");
    // `lean --worker` stats its own executable's directory at startup (the
    // glue reports the stage1 path); without it main dies at once with
    // forceExit 1 — which the hook reports, but it is not the scenario.
    let dir = "";
    for (const part of artifactDir.split("/").filter(Boolean)) { dir += `/${part}`; try { FS.mkdir(dir); } catch { /* exists */ } }
    FS.mount(NODEFS, { root: artifactDir }, artifactDir);
    const T = globalThis.proxiedFunctionTable;
    // The worker's own record (K6: its exit entries, found by identity at any index), read in the shared global.
    const mailbox = globalThis.__qed64TestExports.liveness.runtimeMailbox;
    const entries = mailbox.exitEntries;
    const originals = { _proc_exit: globalThis._proc_exit, exitOnMainThread: globalThis.exitOnMainThread };
    harness.hookInstalled = mailbox.exitHooked && entries.every(({ name, index }) => T[index] !== originals[name]);
    for (const { name, index } of entries) {
      // The control: the glue's own entries, i.e. no exit hook (the rest of
      // the worker's instrumentation, message mode, stays).
      const inner = HOOK ? T[index] : originals[name];
      T[index] = function exitObserved(code) {
        harness.proxiedExits.push({ t: Date.now(), name, index, code: Number(code) });
        return inner.apply(this, arguments);
      };
    }
    // The thread guard (HARDENING #98): the worker's wrapper, or under --no-guard the glue's own spawnThread (the
    // control: a NULL block's thread then starts), seen through a pass-through wrapper. The glue calls it by its free
    // name, so the global is what every spawn reaches.
    const spawnInner = GUARD ? globalThis.spawnThread : harness.glueSpawnThread;
    if (typeof spawnInner === "function") {
      globalThis.spawnThread = function spawnObserved(threadParams) {
        const rec = { t: Date.now(), ptr: Number(threadParams?.pthread_ptr), rc: null };
        harness.spawns.push(rec);
        rec.rc = spawnInner.apply(this, arguments);
        return rec.rc;
      };
    }
  });
}

// ---------- the page side ----------
let seq = 0;
let PROTOCOL = null;
function post(msg) {
  const data = { protocol: PROTOCOL, ...msg };
  setTimeout(() => { for (const fn of listeners.message) fn({ data }); }, 0);
}
function request(type, extra = {}, timeoutMs = 300_000) {
  const requestId = `${type}-${(seq += 1)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { waiters.delete(requestId); resolve({ type: "timeout", requestId }); }, timeoutMs);
    waiters.set(requestId, { resolve: (m) => { clearTimeout(timer); resolve(m); } });
    post({ type, requestId, ...extra });
  });
}
const URI = "file:///workspace/Probe.lean";
const BASE = ["def f (n : Nat) : Nat := n + 1", "theorem t1 : f 2 = 3 := rfl", "example : (12 : Nat) ∣ 132 := by decide", ""].join("\n");
const EVAL_EXIT = "#eval (IO.Process.exit 3 : IO Unit)\n";
// The kernel's M1 program (wasm64-build/work/oom-cap-2026-11-30/evidence/heavy/m1/prog-m1.lean) as an `#eval`: one
// dedicated task first, so the natives the loop uses are warm before the heap is near the cap; then `n` dedicated
// tasks, one every 20 ms, each holding its own pthread (an ~8 MiB thread block) for 6 s.
const NULL_THREAD_EVAL = (n) => [
  "def holdThreads (n : Nat) : IO Nat := do",
  "  let w ← IO.asTask (prio := .dedicated) (IO.sleep 1)",
  "  let _ ← IO.wait w",
  "  let mut ts : Array (Task (Except IO.Error Unit)) := #[]",
  "  for _ in [0:n] do",
  "    ts := ts.push (← IO.asTask (prio := .dedicated) (IO.sleep 6000))",
  "    IO.sleep 20",
  "  let mut errors := 0",
  "  for t in ts do",
  "    match ← IO.wait t with",
  "    | .ok _ => pure ()",
  "    | .error _ => errors := errors + 1",
  "  return errors",
  `#eval holdThreads ${n}`,
  "",
].join("\n");
let version = 1;
const lsp = (msg) => post({ type: "lsp", msg: { jsonrpc: "2.0", ...msg } });
const didChange = (text) => lsp({ method: "textDocument/didChange", params: { textDocument: { uri: URI, version: (version += 1) }, contentChanges: [{ text }] } });
/** Not page-reachable: what the browser drill does — a frame straight into the ring. */
const ringRaw = (msg) => {
  const R = globalThis.__qed64TestExports.resident;
  R.residentRingWrite(R.residentFrame(JSON.stringify({ jsonrpc: "2.0", ...msg })));
};
async function until(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await sleep(20); }
  return pred();
}
const glue = () => vm.runInThisContext(`({ EXITSTATUS, keepalive: runtimeKeepaliveCounter, ABORT, runtimeExited,
  pthreads: Object.keys(PThread.pthreads).length, unused: PThread.unusedWorkers.length, threadAtZero: Object.hasOwn(PThread.pthreads, "0") })`);
const worker = () => ({ ...globalThis.__qed64TestExports.resident.snapshot(), frontDoor: globalThis.__qed64TestExports.frontDoor.status() });
const MiB = (bytes) => (typeof bytes === "number" ? Math.round(bytes / 1048576) : null);
const heapMiB = () => { try { return MiB(globalThis.Module.wasmMemory.buffer.byteLength); } catch { return null; } };
/** The runtime's native-symbol table count, as the worker's tripwire reads it (kernel 0039; 0 once a NULL block's
 * memset has cleared the start of memory). */
const symtabCount = () => { try { return Number(globalThis.Module._lean_wasm_symtab_stats(8)); } catch { return null; } };
const guardState = () => globalThis.__qed64TestExports?.threadGuard?.state() ?? null;

// ---------- run ----------
let verdict = null;
function finish(code, why) {
  const exp = SCENARIOS[SCENARIO];
  const r = {
    ok: code === 0, why, scenario: SCENARIO, hook: HOOK, hookInstalled: harness.hookInstalled,
    // HARDENING #98: the worker's thread guard on the real glue (wrapped, the session's spawns seen, the tripwire armed).
    guard: GUARD, threadGuard: guardState(),
    expected: { code: exp.code, entry: exp.via },
    proxiedExits: harness.proxiedExits.map((p) => ({ ...p, t: p.t - t0 })),
    onExitCalls: harness.onExitCalls.map((p) => ({ ...p, t: p.t - t0 })),
    died: st.died.map((d) => ({ ...d, t: d.t - t0, afterTriggerMs: st.triggeredAt ? d.t - st.triggeredAt : null })),
    ...verdict, uncaught: st.uncaught, wallMs: Date.now() - t0,
  };
  log(`EXIT-PROBE ${JSON.stringify(r)}`);
  if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(r, null, 2));
  process.exit(code);
}
const free = await waitForSlot();
// The budget starts with the slot: waiting for it is the host's time, not the run's.
setTimeout(() => finish(2, "probe budget (15 min) exceeded"), 15 * 60_000).unref();
log(`slot acquired (free+inactive ${free.toFixed(1)} GB); scenario ${SCENARIO}, exit hook ${HOOK ? "ON (shipped)" : "OFF (control)"}, thread guard ${GUARD ? "ON (shipped)" : "OFF (control)"}${W1 ? `, heap cap ${CAP_MIB} MiB, ${THREADS} threads, a runtime ${W1.fixed ? "with" : "before"} the kernel's W1 fix (${W1.source})` : ""}`);
process.chdir("/");
process.argv[1] = "/bin/lean"; // thisProgram: IO.appPath reports /bin/lean (the worker mkdirs /bin)
vm.runInThisContext(fs.readFileSync(path.join(workersDir, "lean.worker.js"), "utf8"), { filename: path.join(workersDir, "lean.worker.js") });
PROTOCOL = vm.runInThisContext("PROTOCOL");
// The network, stubbed: the runtime from the stage1 tree, the snapshot from disk.
globalThis.materialize = async (_file, label) => (label === "lean.js" ? leanJs : leanWasm);
const SNAP_URL = "/snapshots/init.snap"; // on the worker's origin (see `location` above)
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => (url === SNAP_URL
  ? new Response(Readable.toWeb(fs.createReadStream(snapPath, { highWaterMark: 8 << 20 })), { status: 200 })
  : realFetch(url, init));

const booted = await request("boot", { config: {
  runtime: { buildId: `wasm64-${wasmSha.slice(0, 16)}`, leanVersion: "stage1", files: {
    "lean.js": { bytes: sizeOf(leanJs), sha256: sha256Of(leanJs), chunks: [] }, "lean.wasm": { bytes: sizeOf(leanWasm), sha256: wasmSha, chunks: [] } } },
  memory: { initialBytes: 134217728, maximumCandidates: SCENARIO === "null-thread" ? [CAP_MIB * 1048576] : [17179869184, 8589934592] },
  leanPath: "/lib/lean", packs: [],
} });
if (booted.type !== "ready") finish(2, `boot failed: ${JSON.stringify(booted.error ?? booted)}`);
log(`booted; exit hook installed by the worker: ${harness.hookInstalled}; thread guard ${JSON.stringify(guardState())}; glue ${JSON.stringify(glue())}`);
const snap = await request("loadSnapshot", { input: { url: SNAP_URL, name: "init.snap", expectedBytes: sizeOf(snapPath) } });
if (snap.type !== "result" || !snap.result?.success) finish(2, `snapshot load failed: ${JSON.stringify(snap.error ?? snap.result)}`);
log(`init snapshot loaded in ${Math.round(snap.result.elapsedMs)} ms`);

const armed = await request("lsp-arm");
if (armed.type !== "result") finish(2, `arm failed: ${JSON.stringify(armed.error ?? armed)}`);
lsp({ id: 1, method: "initialize", params: { processId: null, rootUri: null, capabilities: {} } });
lsp({ method: "textDocument/didOpen", params: { textDocument: { uri: URI, languageId: "lean4", version: 1, text: BASE } } });
if (!(await until(() => st.progress.version >= 1 && st.progress.processing === 0, 180_000))) finish(2, `document never drained (${JSON.stringify(st.progress)})`);
log(`document open and drained; diagnostics ${JSON.stringify(st.diags)}; glue ${JSON.stringify(glue())}`);
await sleep(500);
const atDrain = { heapMiB: heapMiB(), symtabCount: symtabCount(), spawns: harness.spawns.length };
log(`at the trigger: heap ${atDrain.heapMiB} MiB, native-symbol table ${atDrain.symtabCount} entries, ${atDrain.spawns} spawns so far; thread guard ${JSON.stringify(guardState())}`);

st.triggeredAt = Date.now();
if (SCENARIO === "null-thread") {
  log(`trigger: didChange appending the M1 program as an #eval (${THREADS} dedicated tasks holding their threads, heap cap ${CAP_MIB} MiB)`);
  didChange(BASE + NULL_THREAD_EVAL(THREADS));
} else if (SCENARIO === "eval-exit") {
  log("trigger: didChange appending `#eval (IO.Process.exit 3 : IO Unit)` (through the front door)");
  didChange(BASE + EVAL_EXIT);
} else if (SCENARIO === "exit") {
  log("trigger: raw `exit` notification into the ring");
  ringRaw({ method: "exit" });
} else {
  log("trigger: raw `shutdown` request (no params), then `exit`, into the ring");
  ringRaw({ id: 900, method: "shutdown" });
  ringRaw({ method: "exit" });
}

if (SCENARIO === "null-thread") {
  const GUARD_DEATH = globalThis.__qed64TestExports.threadGuard.NULL_THREAD_DEATH;
  const TRIPWIRE_DEATH = "out of memory: the runtime's memory at address 0 was overwritten";
  // The first death, or the window's end: a wedge is a death too (22 s of silence), a session that went on with its
  // table wiped has none.
  await until(() => st.died.length > 0, NULL_WINDOW_MS);
  const d = st.died[0] ?? null;
  const atDeath = { heapMiB: heapMiB(), symtabCount: symtabCount(), glue: glue(), worker: worker(), threadGuard: guardState() };
  // After the death the runtime is not quiescent: the creating thread got EAGAIN (guarded), or threads run on the
  // zeroed block (the control). What follows is recorded; only "nothing dies twice" is judged.
  await sleep(POST_DEATH_MS);
  const rel = (t) => t - st.triggeredAt;
  const nulls = harness.spawns.filter((s) => s.ptr === 0);
  const firstNull = nulls[0] ?? null;
  const g = guardState();
  // guard: the worker's refusal; tripwire: its tick read the wiped table (under --no-guard; guarded, only when a tick
  // lands between the memset and the proxied spawn reaching this thread, a race of a few ms); panic: Lean's documented
  // out-of-memory exit, what a creation at the cap ends in on a runtime with the kernel's fix.
  const death = d === null ? null
    : d.reason === "crash" && d.message === GUARD_DEATH ? "guard"
    : d.reason === "crash" && String(d.message).startsWith(TRIPWIRE_DEATH) ? "tripwire"
    : d.reason === "exit" && d.code === 1 && st.panics.length > 0 ? "panic"
    : `other (${d.reason}${d.code === null || d.code === undefined ? "" : ` ${d.code}`}: ${String(d.message).slice(0, 120)})`;
  const uncleanBefore = st.unclean.filter((u) => d === null || u.t < d.t);
  const after = (x) => d !== null && x.t >= d.t;
  verdict = {
    nullThread: {
      capMiB: CAP_MIB, threads: THREADS, w1Fix: W1, death, latencyMs: d ? rel(d.t) : null,
      atTrigger: atDrain, atDeath, end: { heapMiB: heapMiB(), symtabCount: symtabCount(), glue: glue() },
      spawns: {
        total: harness.spawns.length,
        afterTrigger: harness.spawns.filter((s) => s.t >= st.triggeredAt).length,
        nullBlocks: nulls.map((s) => ({ n: harness.spawns.indexOf(s) + 1, afterTriggerMs: rel(s.t), rc: s.rc })),
      },
      firstNullToDeathMs: firstNull && d ? d.t - firstNull.t : null,
      uncleanBeforeDeath: uncleanBefore.map((u) => ({ afterTriggerMs: rel(u.t), text: u.text })),
      afterDeath: {
        unclean: st.unclean.filter(after).map((u) => ({ afterDeathMs: u.t - d.t, text: u.text })).slice(0, 12),
        errors: st.errors.filter(after).map((e) => ({ afterDeathMs: e.t - d.t, code: e.code, recoverable: e.recoverable, message: e.message })),
        logs: st.logsAfterDeath.slice(0, 30),
      },
      panics: st.panics.map((p) => ({ afterTriggerMs: rel(p.t), text: p.text })),
    },
  };
  const tick = globalThis.__qed64TestExports.liveness.LIVENESS.tickMs;
  // The expectations follow the runtime (W1, read before the run), never the outcome.
  const checks = W1.fixed
    ? {
      // With the kernel's fix, guarded or not: the creation is refused before its memset and Lean panics, so no NULL
      // block reaches the glue, the table stays whole, and nothing unclean comes first.
      died: d !== null,
      once: st.died.length === 1,
      panic: death === "panic",
      noNullBlock: nulls.length === 0 && (g?.nullSpawns ?? 0) === 0,
      tableIntact: atDeath.symtabCount === atDrain.symtabCount,
      nothingUncleanBefore: uncleanBefore.length === 0,
    }
    : GUARD
      ? {
        // Before the fix: the guard saw each NULL block and answered 6, so no thread ran on one; the memset had
        // cleared the table; the one death is the guard's (or the tripwire's, by the race above), and clean.
        died: d !== null,
        once: st.died.length === 1,
        clean: death === "guard" || death === "tripwire",
        guardSawEach: (g?.nullSpawns ?? 0) === nulls.length,
        refused: nulls.every((s) => s.rc === 6) && !atDeath.glue.threadAtZero,
        tableWiped: atDeath.symtabCount === 0,
        nothingUncleanBefore: uncleanBefore.length === 0,
      }
      : {
        // The control, before the fix: the glue starts threads on the zeroed block, something unclean follows (a trap,
        // a pthread's error, an uncaught exception), and the tripwire, still armed, ends the session within two ticks
        // of the first NULL block: the backup on a real wipe.
        nullBlockStarted: nulls.some((s) => s.rc === 0),
        guardOut: (g?.nullSpawns ?? 0) === 0,
        unclean: firstNull !== null && st.unclean.some((u) => u.t >= firstNull.t),
        once: st.died.length === 1,
        tripwire: death === "tripwire",
        withinTwoTicks: firstNull !== null && d !== null && d.t - firstNull.t < 2 * tick,
        tableWiped: atDeath.symtabCount === 0,
      };
  verdict.checks = checks;
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  // Exercised: before the fix, a NULL block reached the glue; with it, a death came (a NULL block there is the fix
  // failing, which the checks report). Anything else exits 2 and says what happened: never a pass.
  const exercised = W1.fixed ? d !== null || nulls.length > 0 : nulls.length > 0;
  const fix = W1.fixed ? "with the W1 fix" : "before the W1 fix";
  const why = !exercised
    ? d === null
      ? `not exercised: no thread creation met the cap within ${NULL_WINDOW_MS / 1000} s (heap ${heapMiB()} of ${CAP_MIB} MiB, ${harness.spawns.length} spawns): lower --cap-mib`
      : `not exercised: the session died (${death}) before a NULL block reached the glue${death === "panic" ? `; Lean's own allocator met the cap first, or this runtime carries the kernel's W1 fix and nothing says so (${W1.source})` : ""}`
    : failed.length ? `${GUARD ? "" : "control "}expectation failed: ${failed.join(", ")} (death ${death ?? "none"}; ${fix})`
    : W1.fixed ? `died "exit" 1 (Lean's out-of-memory panic) ${d.t - st.triggeredAt} ms after the trigger${GUARD ? "" : " without the guard"}: no NULL block, the table whole (${fix})`
    : GUARD ? `died "${d.reason}" (${death}) ${d.t - st.triggeredAt} ms after the trigger; ${nulls.length} NULL block(s), each answered 6 (${fix})`
    : `control: ${nulls.filter((s) => s.rc === 0).length} thread(s) started on the zeroed block, ${st.unclean.length} unclean mark(s); the tripwire's death ${d.t - firstNull.t} ms after the first NULL block (${fix})`;
  finish(!exercised ? 2 : failed.length ? 1 : 0, why);
}

const expected = SCENARIOS[SCENARIO];
if (HOOK) {
  await until(() => st.died.length > 0, 15_000);
  const d = st.died[0] ?? null;
  const atDeath = { glue: glue(), worker: worker() };
  // After the death: the runtime is NOT quiescent —
  // the exiting thread is parked in its proxied call, the others run on. The
  // death path must hold anyway: a page edit is dropped, a raw ring write is
  // refused, nothing dies twice, the liveness tick and heartbeat are stopped.
  const before = events.length;
  didChange(BASE + "example : True := trivial\n");
  let ringAfter = "accepted";
  try { ringRaw({ id: 901, method: "textDocument/hover", params: { textDocument: { uri: URI }, position: { line: 0, character: 4 } } }); } catch (e) { ringAfter = `refused: ${e.message}`; }
  await sleep(POST_DEATH_MS);
  const after = events.slice(before).map((e) => e.msg);
  const count = (k) => after.filter((m) => m.type === "event" && m.kind === k).length;
  verdict = {
    latencyMs: d ? d.t - st.triggeredAt : null, atDeath, end: { glue: glue(), worker: worker() },
    postDeath: { windowMs: POST_DEATH_MS, lsp: count("lsp"), status: count("status"), heartbeat: count("heartbeat"), died: count("died"), log: count("log"),
      livenessLogs: st.logsAfterDeath.filter((l) => l.startsWith("[liveness]")), ringWriteAfterDeath: ringAfter },
  };
  const checks = {
    died: d !== null,
    reason: d?.reason === "exit",
    code: d?.code === expected.code,
    mode: d?.mode === "resident",
    immediate: d !== null && d.t - st.triggeredAt < 5000,
    once: st.died.length === 1,
    proxied: harness.proxiedExits.some((p) => p.code === expected.code && (expected.via === null || p.name === expected.via)),
    onExitSilent: harness.onExitCalls.length === 0, // the glue's own path never fires with the keepalive held
    editDropped: (atDeath.worker.frontDoor.dropped ?? 0) < (verdict.end.worker.frontDoor.dropped ?? 0),
    ringRefused: ringAfter.startsWith("refused"),
    timersStopped: count("heartbeat") === 0 && verdict.postDeath.livenessLogs.length === 0,
    noUncaught: st.uncaught.length === 0,
  };
  verdict.checks = checks;
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  finish(failed.length ? 1 : 0, failed.length ? `expectation failed: ${failed.join(", ")}` : `died "exit" code ${d.code} in ${d.t - st.triggeredAt} ms`);
} else {
  // The control: the exit happens (the proxied call runs on this thread and
  // EXITSTATUS is set) but nothing reports it.
  await until(() => st.died.length > 0, IDLE_MS);
  const idle = { diedWithinIdle: st.died.length > 0, glue: glue(), worker: worker() };
  log(`idle window ${IDLE_MS} ms: ${idle.diedWithinIdle ? `died ${JSON.stringify(st.died[0])}` : "NO death reported"}; glue ${JSON.stringify(idle.glue)}`);
  let afterEdit = null;
  if (EDIT_AFTER_IDLE && st.died.length === 0) {
    const at = Date.now();
    log("edit after idle: a didChange — only now is work owed, so only now can the liveness layer notice");
    didChange(BASE + "example : True := trivial\n");
    await until(() => st.died.length > 0, 45_000);
    afterEdit = st.died[0] ? { reason: st.died[0].reason, code: st.died[0].code, afterEditMs: st.died[0].t - at } : null;
  }
  verdict = { idle, afterEdit };
  const exited = harness.proxiedExits.some((p) => p.code === expected.code) && idle.glue.EXITSTATUS === expected.code;
  const silent = SCENARIO === "eval-exit" ? !st.died.some((d) => d.reason === "exit") : !idle.diedWithinIdle;
  verdict.checks = { exited, silent, onExitSilent: harness.onExitCalls.length === 0 };
  const failed = Object.entries(verdict.checks).filter(([, v]) => !v).map(([k]) => k);
  finish(failed.length ? 1 : 0, failed.length ? `control expectation failed: ${failed.join(", ")}` : "control: the exit ran and nothing reported it as an exit");
}
