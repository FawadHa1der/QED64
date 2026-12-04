#!/usr/bin/env node
// Validate a baked snapshot end to end with the exact shipped runtime: load
// it via lean_wasm_load_snapshot_mem with --via-mem (the export the browser
// worker calls; the default path loader lean_wasm_load_snapshot and
// --via-memfs are deprecated, docs/CLI-CONTRACT.md), then compile a probe
// whose header imports match the snapshot's — which must be FAST (env-cache
// hit) and error-free. Guards against a snapshot that bakes fine but loads
// into the wrong cache key, which would silently degrade the app to the
// minutes-long import path.
//
// Usage: node --stack-size=8192 pipeline/snapshot/snapshot-probe.mjs \
//          --via-mem --snap <work>/mathlib.snap \
//          --probe-file <lean file with the matching imports> \
//          [--lib <olean tree>] [--artifact <dir>] [--budget-ms 90000]
// --artifact / --lib: else $QED64_LEAN_ARTIFACT / $QED64_LIB_TREE, else exit 2.
// Started without --stack-size, it re-execs itself with --stack-size=8192 (same PID).
// Unless --watchdog-ms 0, a worker thread ends the probe past a wall-clock
// deadline (the watchdog below): kernel patch 0037 makes a task that never
// finishes hang lean_wasm_compile, which blocks the main thread.
// (--help lists every flag; the contract is docs/CLI-CONTRACT.md)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { ensureStackSize, resolveToolPath } from "../toolchain/artifact-paths.mjs";
import { parseCli } from "./cli.mjs";
import { hardenNodefs } from "./nodefs-hardening.mjs";

// First, before the contract prints anything: replaces this process (same PID) when
// started without --stack-size, so every line below is printed once.
ensureStackSize("snapshot-probe");

// The contract's grammar (cli.mjs; docs/CLI-CONTRACT.md "How the tools bind"), before any side effect:
// --help/-h prints the help and exits 0, a missing required flag prints the usage line and exits 2, an
// unknown flag is a WARNING, and --flag=value and a repeated value flag are written back into
// process.argv in the first value's two-token form, which this script's own parser reads.
{
  const args = process.argv.slice(2);
  const normalized = parseCli("snapshot-probe", args)?.args ?? args;
  if (normalized.join("\0") !== args.join("\0")) process.argv.splice(2, args.length, ...normalized);
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const snapHost = path.resolve(arg("snap", ""));
const probeFile = arg("probe-file", "");
const probeSource = probeFile ? fs.readFileSync(path.resolve(probeFile), "utf8") : arg("probe", "");
const budgetMs = Number(arg("budget-ms", "90000"));
// Optional host dir NODEFS-mounted at /workspace (the worker cwd) — game
// probes need `.lake/gamedata/*.json` visible to GameServer's Runner.
const workspaceDir = arg("workspace", "") ? path.resolve(arg("workspace", "")) : "";
// --via-memfs (deprecated) copies the snapshot into MEMFS in bounded chunks, then
// loads it with the path loader (instead of reading it through a NODEFS mount: a
// single read() of a >2 GiB file trips Node's per-call I/O limits).
const viaMemfs = process.argv.includes("--via-memfs");
// --via-mem streams the snapshot into a wasm-malloc'd buffer and loads through
// lean_wasm_load_snapshot_mem — the browser worker's direct path.
const viaMem = process.argv.includes("--via-mem");
// --fresh-import: no snapshot at all — the probe's header is imported from
// the mounted --lib tree by lean_wasm_compile (getOrCreateWasmEnvFor), which
// is what a native import with every facet present would produce. Its only
// use is the differential half of the slim-bake audit (docs/REBUILD.md §3):
// the SAME probe file through a slim snapshot and through a fresh import of
// the fat tree must print byte-identical messages. The compile budget is the
// import's, so pass a large --budget-ms.
const freshImport = process.argv.includes("--fresh-import");
if ((!snapHost && !freshImport) || !probeSource) {
  console.error("usage: snapshot-probe.mjs (--snap <file> | --fresh-import --lib <tree>) (--probe-file <file> | --probe <source>)");
  process.exit(2);
}
// After the usage check, before any side effect (the scratch dir below).
const USAGE = "snapshot-probe.mjs (--snap <file> | --fresh-import --lib <tree>) (--probe-file <file> | --probe <source>)";

// The watchdog (docs/CLI-CONTRACT.md §snapshot-probe). From kernel patch 0037 on,
// lean_wasm_compile returns only after every task a command recorded has finished, so a task
// that never finishes (a timed sleep inside an async proof) hangs the call, and the call blocks
// the main thread: no timer on it can fire. A worker thread has its own event loop, so it keeps
// the deadline: past --watchdog-ms it removes the scratch dir, prints one FAIL line and SIGKILLs
// this process. Same process, so the PID, the stdio, the exit status of a run that reaches a
// verdict and every per-PID measure (rusage, /usr/bin/time -l's peak memory footprint) are the
// probe's own, and a caller's signal reaches the probe directly. The verdict and the watchdog
// claim one shared cell (0 running, 1 verdict, 2 watchdog), so a run prints one or the other.
// --watchdog-ms 0 starts no worker, as before the watchdog.
const watchdogArg = arg("watchdog-ms", null);
const watchdogMs = watchdogArg === null ? Math.ceil(Number.isFinite(budgetMs) ? budgetMs : 90000) + 120000 : Number(watchdogArg);
if (!Number.isSafeInteger(watchdogMs) || watchdogMs < 0) {
  console.error(`snapshot-probe: --watchdog-ms takes a whole number of ms, 0 for no watchdog (got ${watchdogArg})`);
  console.error(`usage: ${USAGE}`);
  process.exit(2);
}
// --maximum-bytes: the wasm heap's maximum. The default, 8 GiB, holds every region and a fresh import of a curated fat
// tree. A fresh import loads every part of a module that the tree has, `.olean.private` too (the kernel's
// readModuleDataPartsOfMod), so whole Mathlib's fat tree needs more (HARDENING #100, Part 3). At most what lean.wasm declares.
const WASM_PAGE_BYTES = 65536, INITIAL_PAGES = 4096, RUNTIME_MAXIMUM_BYTES = 262144 * WASM_PAGE_BYTES;
const maximumBytesArg = arg("maximum-bytes", null);
const maximumBytes = maximumBytesArg === null ? 131072 * WASM_PAGE_BYTES : Number(maximumBytesArg);
if (!Number.isSafeInteger(maximumBytes) || maximumBytes % WASM_PAGE_BYTES !== 0 || maximumBytes < INITIAL_PAGES * WASM_PAGE_BYTES || maximumBytes > RUNTIME_MAXIMUM_BYTES) {
  console.error(`snapshot-probe: --maximum-bytes takes a whole number of 64 KiB pages in bytes, from ${INITIAL_PAGES * WASM_PAGE_BYTES} (256 MiB) to ${RUNTIME_MAXIMUM_BYTES} (16 GiB, the runtime's declared maximum) (got ${maximumBytesArg})`);
  console.error(`usage: ${USAGE}`);
  process.exit(2);
}
const watchdogDeadline = Date.now() + watchdogMs;
const verdictCell = watchdogMs > 0 ? new Int32Array(new SharedArrayBuffer(4)) : null;
/** Call before printing a verdict: returns when the verdict is this thread's, else waits for the watchdog's SIGKILL. */
function claimVerdict() {
  if (verdictCell && Atomics.compareExchange(verdictCell, 0, 0, 1) === 2) for (;;) Atomics.wait(verdictCell, 0, 2);
}
/** Start the watchdog thread once the scratch dir exists (it removes it: a SIGKILL skips the exit hook). */
function startWatchdog(scratchDir) {
  if (!verdictCell) return;
  const line = `SNAPSHOT PROBE FAIL: watchdog: no verdict within ${watchdogMs} ms (lean_wasm_compile did not return; a task that never finishes hangs it from kernel 0037 on)`;
  // fs.writeSync(2), not console: a worker's console goes through the (blocked) main thread.
  // setTimeout clamps a delay over 2^31-1 ms to 1 ms, so the deadline is re-armed in steps.
  const guard = new Worker(
    `const fs = require("node:fs");
    const { cell, deadline, scratchDir, line } = require("node:worker_threads").workerData;
    const tick = () => {
      const left = deadline - Date.now();
      if (left > 0) { setTimeout(tick, Math.min(left, 2 ** 31 - 1)); return; }
      if (Atomics.compareExchange(cell, 0, 0, 2) !== 0) return;
      try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {}
      try { fs.writeSync(2, line + "\\n"); } catch {}
      process.kill(process.pid, "SIGKILL");
    };
    tick();`,
    { eval: true, workerData: { cell: verdictCell, deadline: watchdogDeadline, scratchDir, line } },
  );
  guard.on("error", () => {});
  guard.unref();
}
const artifactDir = resolveToolPath({ tool: "snapshot-probe", flag: "artifact", placeholder: "<dir>", value: arg("artifact", null), env: "QED64_LEAN_ARTIFACT", usage: USAGE }).path;
const libDir = resolveToolPath({ tool: "snapshot-probe", flag: "lib", placeholder: "<tree>", value: arg("lib", null), env: "QED64_LIB_TREE", usage: USAGE }).path;
const leanJs = path.join(artifactDir, "bin/lean.js");
// The path loader (lean_wasm_load_snapshot: the default, and --via-memfs) is deprecated (R11a, docs/CLI-CONTRACT.md):
// every executed caller passes --via-mem, the browser worker's export. Its branches go after both consumers re-pin.
const loaderWarning = viaMemfs ? "--via-memfs (a MEMFS copy, then the path loader lean_wasm_load_snapshot)"
  : !freshImport && !viaMem ? "loading without --via-mem (the path loader lean_wasm_load_snapshot)" : null;
if (loaderWarning) console.error(`snapshot-probe: WARNING — ${loaderWarning} is deprecated; pass --via-mem (lean_wasm_load_snapshot_mem, the browser's path) (docs/CLI-CONTRACT.md)`);

// The runtime expects a .deps sidecar next to the snapshot (the worker writes
// "[]"); stage both into a scratch dir so the real snapshot dir stays clean.
// Removed on every exit, a failed link included (an unreadable or cross-device --snap).
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-snap-probe-"));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
startWatchdog(scratch);
if (!freshImport) {
  fs.linkSync(snapHost, path.join(scratch, "probe.snap"));
  fs.writeFileSync(path.join(scratch, "probe.snap.deps"), "[]");
}

const asPtr = (v) => (typeof v === "bigint" ? v : BigInt(Math.trunc(v)));
const asNum = (v) => (typeof v === "bigint" ? Number(v) : v);

let M;
const captured = [];
const DUMP = process.argv.includes("--dump-messages");
const capture = (stream) => (v) => {
  if (DUMP && stream === "stdout") console.log(`[lean:stdout] ${v}`);
  captured.push({ stream, text: String(v), at: performance.now() });
};
const ioTag = (res) => Number(M.getValue(asNum(res) + 7, "i8")) & 0xff;
const ioValue = (res) => BigInt(M.getValue(asNum(res) + 8, "i64"));
function mkString(text) {
  const c = M.stringToNewUTF8(text);
  const obj = M._lean_mk_string(asPtr(c));
  M._free(asPtr(c));
  return asPtr(obj);
}

process.chdir("/");
process.argv[1] = "/bin/lean";

// Provide the Memory64 ourselves (as the browser worker does) so --via-mem
// can write snapshot bytes straight into the heap; the glue does not export
// its own memory object.
const sharedMem = new WebAssembly.Memory({ address: "i64", initial: BigInt(INITIAL_PAGES), maximum: BigInt(maximumBytes / WASM_PAGE_BYTES), shared: true });

globalThis.Module = {
  noInitialRun: true,
  wasmMemory: sharedMem,
  INITIAL_MEMORY: INITIAL_PAGES * WASM_PAGE_BYTES,
  locateFile: (f) => path.join(path.dirname(leanJs), f),
  mainScriptUrlOrBlob: leanJs,
  print: capture("stdout"),
  printErr: capture("stderr"),
  preRun: [
    function mount() {
      // The environment the runtime's getenv reads. Not an `ENV` key of this literal: the glue does `var ENV={}` and
      // then `Module["ENV"]=ENV`, replacing it, so that key never reached the runtime (QED64_PROFILE_INIT was never
      // forwarded; LEAN_PATH only seemed set because the sysroot, /bin/lean → /lib/lean, gives the same root). Only an
      // assignment at preRun reaches getenv, as in node-runner.mjs and the browser worker (HARDENING #66).
      const ENV = globalThis.Module.ENV;
      ENV.LEAN_PATH = "/lib/lean";
      if (process.env.QED64_PROFILE_INIT) ENV.QED64_PROFILE_INIT = process.env.QED64_PROFILE_INIT;
      const FS = globalThis.Module.FS;
      const NODEFS = globalThis.Module.NODEFS ?? FS.filesystems.NODEFS; // emscripten#27940: emsdk >= 6.0.13 has no FS.filesystems
      // The by-path loader reads a whole region in one read(): over 2^31-1 bytes that "succeeds" with the wrong
      // bytes unless NODEFS splits it (nodefs-hardening.mjs, HARDENING #96).
      hardenNodefs(NODEFS, { who: "snapshot-probe" });
      for (const d of ["/lib/lean", "/workspace", "/bin", "/snapshots"]) {
        let cur = "";
        for (const part of d.split("/").filter(Boolean)) {
          cur += `/${part}`;
          try { FS.mkdir(cur); } catch {}
        }
      }
      FS.mount(NODEFS, { root: libDir }, "/lib/lean");
      FS.mount(NODEFS, { root: scratch }, "/snapshots");
      if (workspaceDir) FS.mount(NODEFS, { root: workspaceDir }, "/workspace");
      FS.chdir("/workspace");
    },
  ],
  onRuntimeInitialized() {
    M = globalThis.Module;
    try {
      M._lean_initialize_runtime_module();
      M._lean_initialize();
      M._lean_io_mark_end_initialization();
      if (M._lean_init_task_manager) M._lean_init_task_manager();
      if (M._lean_enable_initializer_execution) M._lean_enable_initializer_execution();
      const sp = M._lean_init_search_path();
      if (ioTag(sp) !== 0) throw new Error("lean_init_search_path failed");

      let lr, t0;
      if (freshImport) {
        console.log(`== fresh import: no snapshot; the header imports from ${libDir} ==`);
      } else {
      console.log(`== load snapshot: ${path.basename(snapHost)} (${fs.statSync(snapHost).size} bytes) ==`);
      let snapPath = "/snapshots/probe.snap";
      if (viaMemfs) {
        const FS = M.FS;
        const total = fs.statSync(snapHost).size;
        const fd = fs.openSync(snapHost, "r");
        const stream = FS.open("/memsnap.snap", "w");
        try { FS.ftruncate(stream.fd, total); } catch {}
        const CHUNK = 64 * 1024 * 1024;
        const buf = new Uint8Array(CHUNK);
        let at = 0;
        while (at < total) {
          const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, total - at), at);
          FS.write(stream, buf, 0, n, at);
          at += n;
        }
        FS.close(stream);
        fs.closeSync(fd);
        FS.writeFile("/memsnap.snap.deps", new Uint8Array([0x5b, 0x5d]));
        snapPath = "/memsnap.snap";
        console.log(`staged ${total} bytes into MEMFS`);
      }
      t0 = performance.now();
      lr;
      if (viaMem) {
        const total = fs.statSync(snapHost).size;
        const heapPtr = M._malloc(asPtr(total));
        if (!heapPtr) throw new Error("malloc failed");
        const fd2 = fs.openSync(snapHost, "r");
        const CH = 64 * 1024 * 1024;
        const b = new Uint8Array(CH);
        let at2 = 0;
        while (at2 < total) {
          const n = fs.readSync(fd2, b, 0, Math.min(CH, total - at2), at2);
          new Uint8Array(sharedMem.buffer, asNum(heapPtr) + at2, n).set(b.subarray(0, n));
          at2 += n;
        }
        fs.closeSync(fd2);
        console.log(`staged ${total} bytes into the wasm heap`);
        t0 = performance.now();
        const initFlags = BigInt(arg("init-flags", "1"));
        lr = M._lean_wasm_load_snapshot_mem(asPtr(heapPtr), asPtr(total), initFlags);
      } else {
        lr = M._lean_wasm_load_snapshot(mkString(snapPath));
      }
      const loadMs = performance.now() - t0;
      const ltag = ioTag(lr);
      const lval = ioValue(lr);
      const lscalar = (lval & 1n) === 1n ? lval >> 1n : null;
      console.log(`load: tag=${ltag} scalar=${lscalar} elapsed=${loadMs.toFixed(0)}ms`);
      for (const l of captured) {
        if (l.text.includes("WASM PROFILE") || l.text.includes("WASM DEBUG")) {
          console.log(`  [+${((l.at - t0) / 1000).toFixed(1)}s] ${l.text.slice(0, 170)}`);
        }
      }
      if (ltag !== 0 || (lscalar !== null && lscalar !== 0n)) {
        for (const l of captured.slice(-6)) console.error(`  [lean:${l.stream}] ${l.text.slice(0, 300)}`);
        throw new Error("snapshot load reported failure");
      }

      }
      console.log(freshImport ? "== compile the probe with a fresh import ==" : "== compile the probe against the seeded environment ==");
      captured.length = 0;
      t0 = performance.now();
      const cr = M._lean_wasm_compile(mkString(probeSource), mkString("/workspace/input.lean"));
      const compileMs = performance.now() - t0;
      const errors = [];
      for (const l of captured) {
        if (!l.text.startsWith("{")) continue;
        try {
          const v = JSON.parse(l.text);
          if (v && v.severity === "error") errors.push(v.data);
        } catch {}
      }
      console.log(`compile: tag=${ioTag(cr)} elapsed=${compileMs.toFixed(0)}ms errors=${errors.length}`);
      for (const e of errors.slice(0, 3)) console.error(`  error: ${String(e).slice(0, 120)}`);
      // An IO error is no Lean message (a fresh import out of heap printed nothing but `tag=1`): the runtime prints its
      // text on stderr, which the tail of a FAIL shows.
      if (ioTag(cr) !== 0 && M._lean_io_result_show_error) M._lean_io_result_show_error(asPtr(cr));
      if (ioTag(cr) !== 0 || errors.length > 0) throw new Error("probe compile failed");
      if (compileMs > budgetMs) {
        throw new Error(
          `probe compiled in ${compileMs.toFixed(0)}ms > ${budgetMs}ms budget — ` +
            "the snapshot likely seeded the WRONG import-set cache key and the compile re-imported the closure",
        );
      }
      claimVerdict();
      console.log("SNAPSHOT PROBE PASS");
      process.exit(0);
    } catch (error) {
      claimVerdict();
      console.error("SNAPSHOT PROBE FAIL:", error.message || error);
      for (const l of captured.slice(-12)) console.error(`  [lean:${l.stream}] ${l.text.slice(0, 160)}`);
      process.exit(1);
    }
  },
  onAbort(what) {
    claimVerdict();
    console.error("ABORT:", what);
    process.exit(3);
  },
};

globalThis.require = createRequire(leanJs);
globalThis.__filename = "/bin/lean.js";
globalThis.__dirname = "/bin";
vm.runInThisContext(fs.readFileSync(leanJs, "utf8"), { filename: leanJs });
