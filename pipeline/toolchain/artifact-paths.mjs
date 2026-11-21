// Artifact discipline shared by every producer (bake-snapshot, stage-profiles)
// and the promote step — review C6 / migration phase 1 — and the path rule
// every pipeline tool resolves its inputs and outputs by (plan step A3):
//   - ONE runtime identity function (`wasm64-<sha256(lean.wasm)[:16]>`), so a
//     bake stamps the same `runtime` into its index entries that
//     lean4-wasm64's chunker writes into the manifest, and the worker can
//     refuse an unpaired load;
//   - producers stage under work/staging/<buildId>/ and hard-error on any
//     --out that resolves inside public/ (HARDENING #32: the chunker once
//     destroyed the served chunks); only promote writes public/, additively;
//   - ONE path-resolution rule (resolveToolPath, docs/CLI-CONTRACT.md "Path
//     resolution"): the flag, else its environment variable, else exit 2;
//   - the --stack-size=8192 the wasm-booting tools need (ensureStackSize).
// Node built-ins only and no relative imports (closure.json `pipeline`; the
// showcase imports it from its submodule for buildIdOfArtifact).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The runtime buildId (`wasm64-<sha256(lean.wasm)[:16]>`), the identity lean4-wasm64's chunker and the release record use. */
export function runtimeBuildId(wasmBytes) {
  return `wasm64-${createHash("sha256").update(wasmBytes).digest("hex").slice(0, 16)}`;
}

/** Read lean.wasm from a stage1-style artifact dir (`<dir>/bin/lean.wasm`) or a
 * bin dir (`<dir>/lean.wasm`) and return its buildId; null when absent. */
export function buildIdOfArtifact(dir) {
  for (const candidate of [path.join(dir, "bin/lean.wasm"), path.join(dir, "lean.wasm")]) {
    if (fs.existsSync(candidate)) return runtimeBuildId(fs.readFileSync(candidate));
  }
  return null;
}

/** work/staging/<buildId>/<kind> — stage-profiles' default --out. */
export function stagingDir(root, buildId, kind) {
  return path.join(root, "work/staging", buildId, kind);
}

/** True when `target` is public/ itself or anything beneath it. Symlinks are
 * resolved as far as they exist so `public/snapshots-0031 -> ../work/...` and
 * a symlink INTO public/ are both judged by where the bytes would land. */
export function isInsidePublic(root, target) {
  const publicDir = realpathAsFar(path.resolve(root, "public"));
  const resolved = realpathAsFar(path.resolve(target));
  return resolved === publicDir || resolved.startsWith(publicDir + path.sep);
}

function realpathAsFar(p) {
  // realpath of the deepest existing ancestor + the remaining segments, so a
  // not-yet-created output dir is still resolved through existing symlinks.
  let head = p;
  const tail = [];
  while (!fs.existsSync(head)) {
    tail.unshift(path.basename(head));
    const parent = path.dirname(head);
    if (parent === head) return p;
    head = parent;
  }
  return path.join(fs.realpathSync(head), ...tail);
}

/** Exit 2 with a one-line reason when a producer would write into public/. */
export function refuseInsidePublic(root, target, who) {
  if (!isInsidePublic(root, target)) return;
  console.error(`${who}: refusing --out ${target}: it resolves inside public/. ` +
    "Producers stage under work/staging/<buildId>/; use `npm run promote:staging` to publish (HARDENING #32).");
  process.exit(2);
}

/**
 * Where a tool's path comes from, without printing anything: the explicit
 * flag value (a relative one resolves against `base`, default the cwd), else
 * the environment variable `env` (non-empty; relative to the cwd), else
 * nothing: null, and resolveToolPath exits 2. `envTo` maps the variable's
 * value to the path (QED64_STAGING names a root: <root>/<buildId>/<kind>).
 * Returns `{ path, source }` with source "flag" | "env", or null. There is no
 * repo-relative default: contract 5 removed the deprecated ones.
 */
export function toolPath({ value, env, envTo = null, base = process.cwd(), environment = process.env }) {
  if (value) return { path: path.resolve(base, value), source: "flag" };
  const fromEnv = env ? environment[env] : undefined;
  if (fromEnv) return { path: path.resolve(envTo ? envTo(fromEnv) : fromEnv), source: "env" };
  return null;
}

/**
 * The one path-resolution rule of the pipeline tools (docs/CLI-CONTRACT.md
 * "Path resolution"): toolPath(), plus what the tool prints. The flag, else
 * the variable, resolves silently; else the tool prints one line naming the
 * flag and the variable (`no-path`), then `usage: <synopsis>`, and exits 2
 * before any side effect.
 * `o`: { tool, flag, placeholder, value, env, envTo, base, usage }.
 */
export function resolveToolPath(o, io = { err: (s) => console.error(s), exit: (c) => process.exit(c), environment: process.env }) {
  const r = toolPath({ ...o, environment: io.environment ?? process.env });
  if (r) return r;
  io.err(`${o.tool}: no --${o.flag} given and ${o.env} is unset — pass --${o.flag} ${o.placeholder} or set ${o.env}`);
  io.err(`usage: ${o.usage}`);
  io.exit(2);
  return null;
}

const STACK_SIZE_FLAG = /^--stack[-_]size(=|$)/;

/**
 * The tools that boot the wasm runtime in their own process need V8's
 * --stack-size=8192 (docs/CLI-CONTRACT.md "Runtime"). Started without any
 * --stack-size, this replaces the process with itself plus that flag through
 * process.execve: the same PID, the same stdin/stdout/stderr, the new image's
 * exit code, nothing printed, so a supervisor that pipes and SIGKILLs the PID
 * (supervised-run, bake-snapshot, gate's timeout) sees one process. An
 * explicit --stack-size of any size is respected. Where execve is unavailable
 * (Windows, a Node without it) or would drop an IPC channel, one WARNING says
 * how to run the tool and it continues as before. Call it before printing.
 */
export function ensureStackSize(tool, kib = 8192, proc = process) {
  if (proc.execArgv.some((a) => STACK_SIZE_FLAG.test(a))) return "present";
  const how = `run it as node --stack-size=${kib} ${path.basename(proc.argv[1] ?? tool)} (docs/CLI-CONTRACT.md)`;
  if (typeof proc.execve !== "function" || proc.channel) {
    console.error(`${tool}: WARNING — started without --stack-size and cannot re-exec itself with it; ${how}`);
    return "absent";
  }
  try {
    proc.execve(proc.execPath, [proc.execPath, ...proc.execArgv, `--stack-size=${kib}`, ...proc.argv.slice(1)], { ...proc.env });
  } catch (e) {
    console.error(`${tool}: WARNING — started without --stack-size and the re-exec failed (${e?.code ?? e?.message}); ${how}`);
  }
  return "absent";
}
