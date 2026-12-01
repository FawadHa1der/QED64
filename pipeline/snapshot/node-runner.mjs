#!/usr/bin/env node
// Run the wasm64 Lean CLI under Node with real-filesystem access.
//
// The browser workers mount WORKERFS packs; this driver mounts the host
// filesystem through NODEFS instead, so pipeline jobs (snapshot baking,
// integration tests, artifact probes) can run the exact runtime bytes that
// ship to browsers. Node 24+ has Memory64 on by default.
//
// The vm.runInThisContext + global-Module pattern (instead of require) and
// the argv[0]/cwd adjustments follow the proven cauli-project Node runner:
// the Emscripten glue expects `var Module` at global scope and derives the
// Lean sysroot from the virtual executable path.
//
// Usage:
//   node pipeline/snapshot/node-runner.mjs [--artifact <dir>] [--work <dir>] [--lib <dir>] [--exit-with-parent [--parent-pid <pid>]] [--] <lean args...>
//
//   <dir> must contain bin/lean.js + bin/lean.wasm and lib/lean (the olean tree):
//   --artifact, else $QED64_LEAN_ARTIFACT, else exit 2.
//   The work dir (--work, else $QED64_WORK, else exit 2) is mounted at /work
//   (read-write); the artifact library tree is mounted read-only in practice
//   (Lean only reads it) at /lib/lean.
//   --exit-with-parent: exit 1 once the process that started this one is gone
//   (--parent-pid, else the parent at start); bake-snapshot passes both to this
//   runner, since the CLI never exits by itself.
//   Started without --stack-size, it re-execs itself with --stack-size=8192
//   (same PID; docs/CLI-CONTRACT.md "Runtime").
//   --help/-h among the runner's own flags prints the runner's help; Lean's
//   own help is `-- --help` (docs/CLI-CONTRACT.md).

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { ensureStackSize, resolveToolPath } from "../toolchain/artifact-paths.mjs";
import { parseCli } from "./cli.mjs";
import { hardenNodefs } from "./nodefs-hardening.mjs";

// First, before the contract prints anything: replaces this process (same PID) when
// started without --stack-size, so every line below is printed once.
ensureStackSize("node-runner");

// The contract's grammar (cli.mjs; docs/CLI-CONTRACT.md "Argument grammar"), before any side effect, read
// from parseCli's result as the kernel's runner reads its own: the runner's flags are --artifact, --work,
// --lib and --parent-pid, each taking a value (--flag=value too), and --exit-with-parent, which takes none.
// --help/-h among them prints the help and exits 0; a repeated flag keeps its first value and a flag
// without a value is ignored, one WARNING each. Lean's arguments are everything after `--` (which is not
// passed on) or, with no warning, from the first other token on (an unknown --x, a positional, a
// single-dash flag), verbatim.
const cli = parseCli("node-runner", process.argv.slice(2));
const args = { artifact: cli.values.artifact ?? null, work: cli.values.work ?? null, lib: cli.values.lib ?? null, leanArgs: cli.passthrough };
const USAGE = "node-runner.mjs [--artifact <dir>] [--work <dir>] [--lib <dir>] [--exit-with-parent [--parent-pid <pid>]] [--] <lean args...>";

// --exit-with-parent (the kernel runner's watcher, ported as behaviour; HARDENING #83): the one-shot CLI
// never exits by itself (patches 0020/0031), so a runner whose supervisor died without passing a signal on
// (a SIGKILLed bake runs no handler) would run on, writing into --work. Installed first, before any check:
// the parent is --parent-pid when given (a supervisor passes its own pid, so one that died while this Node
// was still starting is seen at once: the ppid is then another process's), else the ppid now. At once, and
// then every 500 ms: when this process's ppid is no longer the parent, or the parent no longer runs, exit 1.
// The runtime runs on pthreads (Workers); this thread only serves their proxied calls, so the check keeps
// running. The refusals say `node-runner:`, not `error:`, a reserved line start (cli.mjs RESERVED_OUTPUT).
if (cli.values["exit-with-parent"]) {
  const given = cli.values["parent-pid"];
  if (given !== undefined && !(/^[1-9]\d*$/.test(given) && Number(given) <= 0x7fffffff)) {
    console.error(`node-runner: --parent-pid ${JSON.stringify(given)} is not a pid`);
    process.exit(2);
  }
  const parent = given !== undefined ? Number(given) : process.ppid;
  // A live --parent-pid that is not this process's parent is a caller's mistake, not a parent gone.
  if (process.ppid !== parent && process.ppid !== 1 && (() => { try { process.kill(parent, 0); return true; } catch (e) { return e?.code === "EPERM"; } })()) {
    console.error(`node-runner: --parent-pid ${parent} is not this runner's parent (its parent is ${process.ppid})`);
    process.exit(2);
  }
  const gone = () => {
    if (process.ppid !== parent) return true;
    try { process.kill(parent, 0); return false; } catch (e) { return e?.code !== "EPERM"; }
  };
  const check = () => {
    if (!gone()) return;
    console.error(`node-runner: the parent process ${parent} is gone (--exit-with-parent); exiting`);
    process.exit(1);
  };
  check();
  setInterval(check, 500).unref();
} else if (cli.values["parent-pid"] !== undefined) {
  console.error("node-runner: WARNING — --parent-pid without --exit-with-parent is ignored");
}

const artifactDir = resolveToolPath({ tool: "node-runner", flag: "artifact", placeholder: "<dir>", value: args.artifact, env: "QED64_LEAN_ARTIFACT", usage: USAGE }).path;

const leanJs = path.join(artifactDir, "bin/lean.js");
// --lib overrides the library tree (e.g. an unpacked profile pack) so bakes
// run against exactly the artifact set the browser mounts.
const libLean = args.lib ? path.resolve(args.lib) : path.join(artifactDir, "lib/lean");
if (!fs.existsSync(leanJs)) {
  console.error(`error: ${leanJs} not found — pass --artifact or set QED64_LEAN_ARTIFACT`);
  process.exit(2);
}
if (!fs.existsSync(libLean)) {
  console.error(`error: ${libLean} not found`);
  process.exit(2);
}
// --work, else QED64_WORK, else exit 2; created below, only once the inputs exist.
const workDir = resolveToolPath({ tool: "node-runner", flag: "work", placeholder: "<dir>", value: args.work, env: "QED64_WORK", usage: USAGE }).path;
// Created only once the inputs are known to exist: a refused run (exit 2)
// leaves the filesystem as it found it (docs/CLI-CONTRACT.md, exit class 2).
fs.mkdirSync(workDir, { recursive: true });

// The glue chdirs the virtual FS to the host cwd during startup; only '/' is
// guaranteed to exist in the virtual tree, so pin the host cwd to '/'.
process.chdir("/");
// lean_main's Node prologue (the glue, after preRun) also copies a non-empty
// host LEAN_PATH over the wasm environment. --lib's mount (/lib/lean) is on
// Lean's search path only through LEAN_PATH: the built-in entry after it is
// <artifact>/lib/lean, since main runs on a pthread whose app path is lean.js's
// host path (mirrored in preRun below). So a host value would drop --lib, and
// Lean would fall back to the artifact's own library. Pin it, as the kernel's
// runner does.
// bake-snapshot passes no LEAN_PATH (HARDENING #83); supervised-run passes its
// whole environment. The same prologue chdirs to the host cwd ('/' above), so
// Lean's cwd is '/', not /work: callers pass /work/<file> paths.
process.env.LEAN_PATH = "/lib/lean";
// Emscripten forwards process.argv[1] as argv[0]; present the virtual install
// layout so Lean derives /lib/lean as its sysroot.
process.argv[1] = "/bin/lean";

// The runtime's own knobs, the list the kernel's runner forwards (its runtime-knobs.mjs FORWARDED_WASM_ENV;
// ported, not imported): idle dedicated threads kept for reuse (kernel 0035, default 0), the engine-stack
// probe's headroom (0036, for calibration; 0 disables it) and the native-symbol trace (0039). The runtime
// reads each once with getenv, so they are copied at preRun (HARDENING #66). bake-snapshot passes none.
const FORWARDED_WASM_ENV = ["LEAN_WASM_PARKED_DEDICATED", "LEAN_WASM_STACK_PROBE_SLOTS", "LEAN_WASM_SYMTAB_TRACE"];

globalThis.Module = {
  arguments: args.leanArgs,
  locateFile: (file) => path.join(path.dirname(leanJs), file),
  mainScriptUrlOrBlob: leanJs,
  preRun: [
    function mountHost() {
      const FS = globalThis.Module.FS;
      const NODEFS = globalThis.Module.NODEFS ?? FS.filesystems.NODEFS; // emscripten#27940: emsdk >= 6.0.13 has no FS.filesystems
      // Before the first mount: one NODEFS transfer over 2^31-1 bytes otherwise "succeeds" with the wrong bytes
      // (a >2 GiB snapshot save, 2026-11-30). Slices of at most 1 GiB, and EIO for any Node error code NODEFS
      // cannot map (nodefs-hardening.mjs, HARDENING #96).
      hardenNodefs(NODEFS);
      const mkdirTree = (p) => {
        let cur = "";
        for (const part of p.split("/").filter(Boolean)) {
          cur += `/${part}`;
          try {
            FS.mkdir(cur);
          } catch {
            /* exists */
          }
        }
      };
      for (const dir of ["/lib/lean", "/work", "/bin", "/workspace"]) mkdirTree(dir);
      FS.mount(NODEFS, { root: libLean }, "/lib/lean");
      FS.mount(NODEFS, { root: workDir }, "/work");
      // Patch 0031 runs main on a pthread whose Node context derives the app
      // path from HOST argv; Lean then stats that host path inside the VFS.
      // Mirror the stage1 tree at its own host path so discovery succeeds.
      mkdirTree(artifactDir);
      try { FS.mount(NODEFS, { root: artifactDir }, artifactDir); } catch { /* mounted */ }
      globalThis.Module.ENV.LEAN_PATH = "/lib/lean";
      // QED64_ALLOW_LEGACY_IMPORTS is still forwarded (docs/CLI-CONTRACT.md
      // lists it; bake-snapshot sets it to 1 for --allow-legacy-imports or an
      // inherited non-empty value), but it changes nothing: the wasm runtime
      // admits legacy non-`module` packages (the lean4game games) without it
      // (patch 0030), and from kernel patch 0045 on no runtime reads it.
      if (process.env.QED64_ALLOW_LEGACY_IMPORTS) {
        globalThis.Module.ENV.QED64_ALLOW_LEGACY_IMPORTS = "1";
      }
      // Whole-environment saves need the region buffer reserved up front (see
      // toolchain patch 0011); the bake passes the size through this env var.
      if (process.env.LEAN_COMPACTOR_RESERVE) {
        globalThis.Module.ENV.LEAN_COMPACTOR_RESERVE = process.env.LEAN_COMPACTOR_RESERVE;
      }
      if (process.env.QED64_PROFILE_INIT) {
        globalThis.Module.ENV.QED64_PROFILE_INIT = process.env.QED64_PROFILE_INIT;
      }
      // Each non-empty one (FORWARDED_WASM_ENV above).
      for (const name of FORWARDED_WASM_ENV) if (process.env[name]) globalThis.Module.ENV[name] = process.env[name];
      // Undone before Lean runs: lean_main's Node prologue chdirs to the host cwd,
      // pinned to '/' above, so Lean's cwd is '/', not /work.
      FS.chdir("/work");
    },
  ],
  onExit: (code) => {
    process.exitCode = code;
  },
  onAbort: (what) => {
    console.error("ABORT:", what);
    process.exit(3);
  },
};

// CommonJS facilities the glue expects at script scope.
globalThis.require = createRequire(leanJs);
globalThis.__filename = "/bin/lean.js";
globalThis.__dirname = "/bin";

vm.runInThisContext(fs.readFileSync(leanJs, "utf8"), { filename: leanJs });
