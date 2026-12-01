// The one path-resolution rule of the pipeline tools (docs/CLI-CONTRACT.md
// "Path resolution", plan step A3) and the --stack-size re-exec ("Runtime"),
// pinned without booting a runtime.
//
// Safety: no test here loads a real lean.js or any lean.wasm. The tools run
// from a SCRATCH CHECKOUT (the script, the files it needs,
// pipeline/toolchain/artifact-paths.mjs and pipeline/snapshot/cli.mjs copied
// into a temp dir, so "the repo root" is the test's, and the old defaults a
// case plants there must be ignored) with every environment variable of the
// rule cleared. Most of the
// cases that run a tool stop at a cheap check: a missing lib tree, a foreign
// index, a missing --snap, a bin/lean.js that is a directory, a bad flag. The
// rest run on against a FAKE: the bakes run a node-runner that writes the
// .snap and exits, the R10 block runs the real resident-probe over a glue at
// bin/lean.js, the battery runs a probe or a resident-probe that prints canned
// lines. The ensureStackSize block runs a scratch tool of its own instead,
// once under the repo's supervised-run.
//
// Every child that runs a tool has a SIGKILL timeout: spawnSync's, or (the two
// async spawns) a timer and a finally that kill it, and the scratch tool's
// --hang mode exits by itself after 25 s whatever the test did. Only a
// `node -e` that prints its PID and a `git grep` have none.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ensureStackSize, resolveToolPath, runtimeBuildId, toolPath } from "../../pipeline/toolchain/artifact-paths.mjs";
import { SPECS, formatHelp, reservedHit } from "../../pipeline/snapshot/cli.mjs";
import { batteryInputs } from "../../tests/adversarial/compiler-battery.mjs";

const root = path.resolve(__dirname, "../..");
const pathsModule = path.join(root, "pipeline/toolchain/artifact-paths.mjs");
const RULE_ENV = ["QED64_LEAN_ARTIFACT", "QED64_WORK", "QED64_STAGING", "QED64_LIB_TREE", "QED64_MATHLIB_SNAP", "QED64_SNAP_DIR", "QED64_ALLOW_LEGACY_IMPORTS", "QED64_RUNNER"];
const marker = (tool: string, id: string) => SPECS[tool]!.markers.find((m) => m.id === id)!.regex;
const NO_PATH = marker("bake-snapshot", "no-path");

let tmp: string;
// realpath: a script derives its repo root from import.meta.url, which Node gives as the real path.
beforeAll(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-tool-paths-"))); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A temp checkout holding copies of `files` (repo-relative) at the same paths. */
function checkout(files: string[]): string {
  const s = fs.mkdtempSync(path.join(tmp, "checkout-"));
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(s, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(s, f));
  }
  fs.mkdirSync(path.join(s, "tmp"));
  return s;
}
const TOOLS: Record<string, string[]> = {
  "node-runner": ["pipeline/snapshot/node-runner.mjs", "pipeline/snapshot/nodefs-hardening.mjs"],
  "snapshot-probe": ["pipeline/snapshot/snapshot-probe.mjs", "pipeline/snapshot/nodefs-hardening.mjs"],
  "persistent-probe": ["pipeline/snapshot/persistent-probe.mjs"],
  "bake-snapshot": ["pipeline/snapshot/bake-snapshot.mjs", "pipeline/snapshot/region-file.mjs"],
  "resident-probe": ["pipeline/snapshot/resident-probe.mjs", "public/workers/lsp-frames.js", "public/workers/worker-constants.js", "public/workers/lean.worker.js"],
};
// Every tool imports parseCli from cli.mjs, and every tool under the path rule imports artifact-paths.mjs.
const toolCheckout = (tool: string) => checkout([...TOOLS[tool]!, "pipeline/toolchain/artifact-paths.mjs", "pipeline/snapshot/cli.mjs"]);

/** Run `rel` inside checkout `s` (cwd `s`, TMPDIR inside it) with the rule's variables cleared, then `env`. */
function run(s: string, rel: string, args: string[], env: Record<string, string> = {}, cwd = s) {
  const base: Record<string, string | undefined> = { ...process.env, TMPDIR: path.join(s, "tmp") };
  for (const name of RULE_ENV) delete base[name];
  const r = spawnSync(process.execPath, [path.join(s, rel), ...args], {
    cwd, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { ...base, ...env },
  });
  return { pid: r.pid, status: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "", lines: (r.stderr ?? "").split("\n").filter(Boolean) };
}

/** Every path under `dir`, so a refusal that touched the filesystem shows. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(`${path.relative(dir, p)} ${fs.lstatSync(p).size}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

const legacyStage1 = (s: string) => path.join(s, "pipeline/toolchain/work/build/stage1");
function fakeStage1(dir: string, { js = true, wasm = false, jsIsDir = false } = {}) {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  if (jsIsDir) fs.mkdirSync(path.join(dir, "bin/lean.js"));
  else if (js) fs.writeFileSync(path.join(dir, "bin/lean.js"), "// never loaded by these tests\n");
  if (wasm) fs.writeFileSync(path.join(dir, "bin/lean.wasm"), Buffer.from(`\0asm${path.basename(path.dirname(dir))}`));
  return dir;
}

describe("resolveToolPath: flag, then variable, else exit 2", () => {
  const capture = (environment: Record<string, string | undefined> = {}) => {
    const io = { err: [] as string[], code: null as number | null };
    return { io, sink: { err: (s: string) => io.err.push(s), exit: (c: number) => { io.code = c; }, environment } };
  };
  const base = { tool: "bake-snapshot", flag: "work", placeholder: "<dir>", env: "QED64_WORK", usage: "bake-snapshot.mjs [--work <dir>]" };

  test("the flag wins (relative to the tool's base), then the variable (relative to the cwd); an empty one counts as unset", () => {
    const { io, sink } = capture({ QED64_WORK: "/from/env" });
    expect(resolveToolPath({ ...base, value: "rel", base: "/repo" }, sink)).toEqual({ path: "/repo/rel", source: "flag" });
    expect(resolveToolPath({ ...base, value: null }, sink)).toEqual({ path: "/from/env", source: "env" });
    expect(resolveToolPath({ ...base, value: "" }, sink)).toEqual({ path: "/from/env", source: "env" });
    expect(toolPath({ env: "QED64_WORK", environment: { QED64_WORK: "rel-env" } })).toEqual({ path: path.resolve("rel-env"), source: "env" });
    expect(toolPath({ env: "QED64_WORK", environment: { QED64_WORK: "" } })).toBeNull();
    expect(toolPath({ env: "QED64_STAGING", envTo: (v) => path.join(v, "wasm64-x", "runtime"), environment: { QED64_STAGING: "/stg" } })).toEqual({ path: "/stg/wasm64-x/runtime", source: "env" });
    expect([io.err, io.code]).toEqual([[], null]);
  });

  test("nothing resolves: one line naming the flag and the variable, the usage line, exit 2", () => {
    const { io, sink } = capture();
    expect(resolveToolPath({ ...base, flag: "artifact", env: "QED64_LEAN_ARTIFACT", value: null }, sink)).toBeNull();
    expect(io.code).toBe(2);
    expect(io.err).toEqual([
      "bake-snapshot: no --artifact given and QED64_LEAN_ARTIFACT is unset — pass --artifact <dir> or set QED64_LEAN_ARTIFACT",
      "usage: bake-snapshot.mjs [--work <dir>]",
    ]);
    expect(io.err[0]).toMatch(NO_PATH);
    expect(reservedHit(io.err.join("\n"))).toBeNull();
    const none = capture();
    expect(resolveToolPath({ ...base, value: null }, none.sink)).toBeNull();
    expect(none.io.err[0]).toBe("bake-snapshot: no --work given and QED64_WORK is unset — pass --work <dir> or set QED64_WORK");
    expect(none.io.err[0]).toMatch(NO_PATH);
    // The regex is frozen: it still matches the line contracts 2-4 printed, whose tail named the old default.
    expect("bake-snapshot: no --artifact given and QED64_LEAN_ARTIFACT is unset; the deprecated default /repo/pipeline/toolchain/work/build/stage1 has no bin/lean.wasm — pass --artifact <dir> or set QED64_LEAN_ARTIFACT").toMatch(NO_PATH);
  });
});

describe("the tools in a scratch checkout: nothing resolves → exit 2 + usage, before any side effect", () => {
  const cases: [string, string, string[]][] = [
    ["node-runner", "pipeline/snapshot/node-runner.mjs", ["--", "/work/x.lean"]],
    ["snapshot-probe", "pipeline/snapshot/snapshot-probe.mjs", ["--snap", "x.snap", "--probe", "#check 1"]],
    ["persistent-probe", "pipeline/snapshot/persistent-probe.mjs", []],
    ["bake-snapshot", "pipeline/snapshot/bake-snapshot.mjs", ["--name", "init"]],
    ["resident-probe", "pipeline/snapshot/resident-probe.mjs", []],
  ];
  for (const [tool, rel, args] of cases) {
    test(`${tool}: no --artifact and QED64_LEAN_ARTIFACT unset: exit 2, with the old default stage1 planted and ignored`, () => {
      const s = toolCheckout(tool);
      fakeStage1(legacyStage1(s), { wasm: true });
      const before = tree(s);
      const r = run(s, rel, args);
      expect(r.signal).toBeNull();
      expect(r.status, r.stderr).toBe(2);
      expect(r.stdout).toBe("");
      expect(r.lines).toEqual([
        `${tool}: no --artifact given and QED64_LEAN_ARTIFACT is unset — pass --artifact <dir> or set QED64_LEAN_ARTIFACT`,
        `usage: ${SPECS[tool]!.synopsis}`,
      ]);
      expect(r.lines[0]).toMatch(NO_PATH);
      expect(tree(s)).toEqual(before);
    });
  }

  test("snapshot-probe: --lib, else QED64_LIB_TREE, else exit 2, with the old work/lib-tree planted and ignored (QED64_LEAN_ARTIFACT honoured first)", () => {
    const s = toolCheckout("snapshot-probe");
    fs.mkdirSync(path.join(s, "work/lib-tree"), { recursive: true });
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/snapshot-probe.mjs", ["--snap", "x.snap", "--probe", "#check 1"], { QED64_LEAN_ARTIFACT: path.join(s, "env-artifact") });
    expect(r.status).toBe(2);
    expect(r.lines).toEqual([
      "snapshot-probe: no --lib given and QED64_LIB_TREE is unset — pass --lib <tree> or set QED64_LIB_TREE",
      `usage: ${SPECS["snapshot-probe"]!.synopsis}`,
    ]);
    expect(tree(s)).toEqual(before);
  });

  // Contract 5's new exit-2 causes: the output dirs had a default that always resolved.
  test("bake-snapshot: no --out and QED64_STAGING unset: exit 2 once lean.wasm is hashed, with the old work/staging/<buildId>/snapshots planted and ignored", () => {
    const s = toolCheckout("bake-snapshot");
    const art = fakeStage1(path.join(s, "art/stage1"), { wasm: true });
    const id = runtimeBuildId(fs.readFileSync(path.join(art, "bin/lean.wasm")));
    fs.mkdirSync(path.join(s, "work/staging", id, "snapshots"), { recursive: true });
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--work", path.join(s, "w")]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.lines).toEqual([
      "bake-snapshot: no --out given and QED64_STAGING is unset — pass --out <dir> or set QED64_STAGING",
      `usage: ${SPECS["bake-snapshot"]!.synopsis}`,
    ]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(tree(s)).toEqual(before);
  });

  test("bake-snapshot: no --work and QED64_WORK unset: exit 2 after the index, runner and --lib checks, before the first write, with the old work/snapshot planted and ignored", () => {
    const s = toolCheckout("bake-snapshot");
    // The default runner (not deprecated) resolves first: a stand-in that must never start.
    fs.writeFileSync(path.join(s, "pipeline/snapshot/node-runner.mjs"), "process.exit(99);\n");
    const art = fakeStage1(path.join(s, "art/stage1"), { wasm: true });
    fs.mkdirSync(path.join(s, "work/snapshot"), { recursive: true });
    fs.writeFileSync(path.join(s, "work/snapshot/init.snap"), "the old paired raw snapshot");
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out")]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.lines).toEqual([
      "bake-snapshot: no --work given and QED64_WORK is unset — pass --work <dir> or set QED64_WORK",
      `usage: ${SPECS["bake-snapshot"]!.synopsis}`,
    ]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(tree(s)).toEqual(before);
  });

  test("node-runner: no --work and QED64_WORK unset: exit 2 once the artifact and its lib/lean exist, nothing created (work/runner neither)", () => {
    const s = toolCheckout("node-runner");
    const art = fakeStage1(path.join(s, "art/stage1"));
    fs.mkdirSync(path.join(art, "lib/lean"), { recursive: true });
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/node-runner.mjs", ["--artifact", art, "--", "x.lean"]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.lines).toEqual([
      "node-runner: no --work given and QED64_WORK is unset — pass --work <dir> or set QED64_WORK",
      `usage: ${SPECS["node-runner"]!.synopsis}`,
    ]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(fs.existsSync(path.join(s, "work/runner"))).toBe(false);
    expect(tree(s)).toEqual(before);
  });

  // The case above with no lib/lean: node-runner's own check comes before --work resolves (contracts 2-4
  // pinned it on the deprecated default stage1; since contract 5 the artifact is the flag's).
  test("node-runner: an artifact without lib/lean is exit 2 with the no-lib line, before --work resolves (QED64_WORK unset); nothing created", () => {
    const s = toolCheckout("node-runner");
    const art = fakeStage1(path.join(s, "art/stage1"));
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/node-runner.mjs", ["--artifact", art, "--", "x.lean"]);
    expect(r.signal).toBeNull();
    expect([r.status, r.lines], r.stderr).toEqual([2, [`error: ${art}/lib/lean not found`]]);
    expect(r.lines[0]).toMatch(marker("node-runner", "no-lib"));
    expect(r.stdout).toBe("");
    expect(tree(s)).toEqual(before);
  });
});

test("each SPEC tool's usage literal for the rule's refusal is its synopsis", () => {
  for (const [tool, spec] of Object.entries(SPECS)) {
    const source = fs.readFileSync(path.join(root, spec.script), "utf8");
    if (!source.includes("resolveToolPath(")) continue;
    const literals = [...source.matchAll(/(?:const USAGE = |usage: )"([^"]+)"/g)].map((m) => m[1]);
    expect(literals.length, tool).toBeGreaterThan(0);
    for (const l of literals) expect(l, tool).toBe(spec.synopsis);
  }
});

describe("the tools in a scratch checkout: the variable is honoured", () => {
  test("node-runner, resident-probe: QED64_LEAN_ARTIFACT reaches the tool's own artifact check (exit 2, no WARNING)", () => {
    for (const [tool, rel, line] of [
      ["node-runner", "pipeline/snapshot/node-runner.mjs", (a: string) => `error: ${a}/bin/lean.js not found — pass --artifact or set QED64_LEAN_ARTIFACT`],
      ["resident-probe", "pipeline/snapshot/resident-probe.mjs", (a: string) => `error: ${a}/bin/lean.js not found`],
    ] as const) {
      const s = toolCheckout(tool);
      const before = tree(s);
      const env = path.join(s, "env-artifact");
      const r = run(s, rel, tool === "node-runner" ? ["--", "x.lean"] : [], { QED64_LEAN_ARTIFACT: env });
      expect([r.status, r.lines], tool).toEqual([2, [line(env)]]);
      expect(tree(s)).toEqual(before);
    }
  });

  test("bake-snapshot: QED64_LEAN_ARTIFACT and QED64_STAGING (<root>/<buildId>/snapshots) are honoured, before the runner", () => {
    const s = toolCheckout("bake-snapshot");
    const env = path.join(s, "env-artifact");
    const a = run(s, "pipeline/snapshot/bake-snapshot.mjs", [], { QED64_LEAN_ARTIFACT: env });
    expect([a.status, a.lines]).toEqual([2, [`bake-snapshot: no lean.wasm under ${env} — pass --artifact <stage1 dir>`]]);
    const art = fakeStage1(path.join(s, "art/stage1"), { wasm: true });
    const id = runtimeBuildId(fs.readFileSync(path.join(art, "bin/lean.wasm")));
    const staged = path.join(s, "stg", id, "snapshots");
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, "index.json"), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [{ name: "mathlib", url: "/snapshots/m.snapz", runtime: "wasm64-0000000000000000" }] }));
    const before = tree(s);
    const b = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art], { QED64_STAGING: path.join(s, "stg") });
    expect(b.status).toBe(2);
    expect(b.lines).toEqual([`bake-snapshot: ${path.join(staged, "index.json")} already holds entries for runtime wasm64-0000000000000000 (mathlib) — refusing to mix pairings`]);
    expect(tree(s)).toEqual(before);
  });

  test("snapshot-probe: QED64_LEAN_ARTIFACT and QED64_LIB_TREE resolve silently; a missing --snap then fails the link (exit 1) and the scratch dir is still removed", () => {
    const s = toolCheckout("snapshot-probe");
    const r = run(s, "pipeline/snapshot/snapshot-probe.mjs", ["--snap", path.join(s, "missing.snap"), "--probe", "#check 1", "--via-mem"],
      { QED64_LEAN_ARTIFACT: path.join(s, "env-artifact"), QED64_LIB_TREE: path.join(s, "env-lib") });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("missing.snap");
    expect(r.stderr).not.toMatch(/WARNING|no --\S+ given/);
    expect(fs.readdirSync(path.join(s, "tmp"))).toEqual([]);
  });

  test("persistent-probe: QED64_LEAN_ARTIFACT is the artifact it reads (an unreadable one is the documented exit 1, no WARNING)", () => {
    const s = toolCheckout("persistent-probe");
    const env = path.join(s, "env-artifact");
    const r = run(s, "pipeline/snapshot/persistent-probe.mjs", [], { QED64_LEAN_ARTIFACT: env });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(path.join(env, "bin/lean.js"));
    expect(r.stderr).not.toMatch(/WARNING|no --\S+ given/);
  });

  // batteryInputs takes no checkout and resolves no repo-relative path, so files planted in a checkout cannot reach
  // it here. The battery's CLI test "nothing resolves" (below) plants the old pairing under the script's own root.
  test("compiler-battery: flag, then QED64_MATHLIB_SNAP / QED64_LEAN_ARTIFACT / QED64_LIB_TREE, else exit 2", () => {
    const io = { err: [] as string[], code: null as number | null };
    const sink = (environment: Record<string, string | undefined>) => ({ err: (x: string) => io.err.push(x), exit: (c: number) => { io.code = c; }, environment });
    const noFlags = () => null;
    const refusal = [
      "compiler-battery: no --snap given and QED64_MATHLIB_SNAP is unset — pass --snap <file> or set QED64_MATHLIB_SNAP",
      `usage: compiler-battery.mjs [--corpus <file>] [--jobs 3] [--run-dir <dir>] [--snap <mathlib.snap>] [--artifact <stage1>] [--lib <tree>] [--probe <snapshot-probe.mjs>] [--messages-dir <dir>] [--transport compile|fileworker [--settle-ms 5000]]`,
    ];
    expect(batteryInputs(noFlags, sink({}))).toBeNull();
    expect(io.code).toBe(2);
    expect(io.err).toEqual(refusal);
    io.err.length = 0; io.code = null;
    const env = { QED64_MATHLIB_SNAP: "/e/m.snap", QED64_LEAN_ARTIFACT: "/e/stage1", QED64_LIB_TREE: "/e/slim" };
    expect(batteryInputs(noFlags, sink(env))).toEqual({ snap: "/e/m.snap", artifact: "/e/stage1", lib: "/e/slim" });
    expect(batteryInputs((f) => (f === "lib" ? "/flag/lib" : null), sink(env))).toEqual({ snap: "/e/m.snap", artifact: "/e/stage1", lib: "/flag/lib" });
    expect([io.err, io.code]).toEqual([[], null]);
  });
});

describe("resident-probe: --snap-dir, else QED64_SNAP_DIR, else exit 2", () => {
  // resident-probe resolves --snap-dir after its lean.js check; a bin/lean.js that is a directory
  // then stops it at the read (EISDIR, exit 1) before anything is evaluated.
  const residentStage = (s: string) => fakeStage1(path.join(s, "art/stage1"), { jsIsDir: true });
  test("resident-probe: QED64_SNAP_DIR is honoured (silent), then the unreadable lean.js stops it", () => {
    const s = toolCheckout("resident-probe");
    const r = run(s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", residentStage(s)], { QED64_SNAP_DIR: path.join(s, "env-snaps") });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("EISDIR");
    expect(r.stderr).not.toMatch(/WARNING|no --\S+ given/);
  });
  test("resident-probe: the checkout's old work/snapshot is ignored: no --snap-dir and QED64_SNAP_DIR unset is exit 2", () => {
    const s = toolCheckout("resident-probe");
    fs.mkdirSync(path.join(s, "work/snapshot"), { recursive: true });
    const art = residentStage(s);
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", art]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.lines).toEqual([
      "resident-probe: no --snap-dir given and QED64_SNAP_DIR is unset — pass --snap-dir <dir> or set QED64_SNAP_DIR",
      `usage: ${SPECS["resident-probe"]!.synopsis}`,
    ]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(tree(s)).toEqual(before);
  });
  test("resident-probe: no --snap-dir, QED64_SNAP_DIR unset, no work/snapshot: exit 2 naming the variable, nothing created", () => {
    const s = toolCheckout("resident-probe");
    const art = residentStage(s);
    const before = tree(s);
    const r = run(s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", art]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.lines).toEqual([
      "resident-probe: no --snap-dir given and QED64_SNAP_DIR is unset — pass --snap-dir <dir> or set QED64_SNAP_DIR",
      "usage: resident-probe.mjs [--artifact <stage1>] [--lib <tree>] [--budget-ms 180000] [--snap-dir <dir>] [--snapshots init,mathlib] [--mathlib] [--act2 | --act4 [--act4-ms 500]] [--lean-option <name=value> ...] [--option-check] [--probe-file <file> [--dump-messages] [--settle-ms 5000]]",
    ]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(tree(s)).toEqual(before);
  });
  // R3: --lean-option goes through worker-constants.js's residentArgv, the page's own merge.
  test("resident-probe: a malformed --lean-option, a repeated name and --option-check with --mathlib exit 2 before the snapshot dir resolves", () => {
    const s = toolCheckout("resident-probe");
    const art = residentStage(s);
    const before = tree(s);
    for (const [args, line] of [
      [["--lean-option", "autoImplicit"], 'error: --lean-option: leanOptions entry "autoImplicit" is not "name=value" (e.g. "autoImplicit=false")'],
      [["--lean-option"], 'error: --lean-option: leanOptions entry "" is not "name=value" (e.g. "autoImplicit=false")'],
      [["--lean-option", "x=1", "--lean-option", "x=2"], "error: --lean-option: leanOptions names x twice"],
      [["--option-check", "--mathlib"], "error: --option-check judges one Init document; it cannot be combined with --mathlib, --act2 or --act4"],
    ] as const) {
      const r = run(s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", art, ...args]);
      expect([r.status, r.lines], args.join(" ")).toEqual([2, [line]]);
    }
    expect(tree(s)).toEqual(before);
  });
  // R4: --probe-file runs one document in act 1; its refusals come before the snapshot dir resolves too.
  test("resident-probe: --probe-file with another mode, a missing file or a bad --settle-ms exits 2 before the snapshot dir resolves", () => {
    const s = toolCheckout("resident-probe");
    const art = residentStage(s);
    const doc = path.join(s, "Doc.lean");
    fs.writeFileSync(doc, "#check 1\n");
    const before = tree(s);
    const combined = "error: --probe-file runs one document (act 1 only); it cannot be combined with --mathlib, --act2, --act4 or --option-check";
    for (const [args, line] of [
      [["--probe-file", doc, "--mathlib"], combined],
      [["--probe-file", doc, "--act2"], combined],
      [["--probe-file", doc, "--act4"], combined],
      [["--probe-file", doc, "--option-check"], combined],
      [["--probe-file", path.join(s, "none.lean")], `error: --probe-file ${path.join(s, "none.lean")} not found`],
      [["--probe-file", doc, "--settle-ms", "soon"], "error: --settle-ms must be a number of milliseconds >= 0 (got soon)"],
    ] as const) {
      const r = run(s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", art, ...args]);
      expect([r.status, r.lines], args.join(" ")).toEqual([2, [line]]);
    }
    expect(tree(s)).toEqual(before);
  });
});

// Kernel R10 (tier 1 since R4, docs/CLI-CONTRACT.md "Tiers"): the lean4-wasm64 gate's block 7 runs resident-probe from
// this checkout and parses what it prints. Pinned as the gate runs it (its argv shapes, its RESIDENT_ENV, its
// regexes) with a FAKE glue at bin/lean.js, no wasm: the fake writes each snapshot handed to the loader to
// FAKE_LOG and, after callMain, writes FAKE_LSP's messages as LSP frames (a string as raw bytes) through the
// stdout TTY's put_char, byte by byte, as the real glue does.
describe("resident-probe: the kernel gate's surface (R10, tier 1 since R4)", () => {
  const FAKE_GLUE = `const fs = require("node:fs");
const M = globalThis.Module;
const mem = { buffer: new SharedArrayBuffer(80 << 20) }; // the probe's 64 MiB ring fits
let brk = 64;
const tty = { output: [], ops: { put_char() {}, fsync() {} } };
globalThis.TTY = { ttys: { [5 * 256]: tty } };
Object.assign(M, {
  wasmMemory: mem,
  FS: { makedev: (major, minor) => major * 256 + minor },
  _lean_initialize_runtime_module() {}, _lean_initialize() {}, _lean_io_mark_end_initialization() {},
  _lean_init_task_manager_using() {}, _lean_init_search_path() {}, _lean_wasm_shell_mark_preinitialized() {},
  _malloc(n) { const p = brk; brk += (Number(n) + 15) & ~15; return p; },
  _lean_wasm_load_snapshot_mem(p, n) { fs.appendFileSync(process.env.FAKE_LOG, Buffer.from(mem.buffer, Number(p), Number(n)).toString() + "\\n"); return 0; },
  _lean_browser64_configure_input_ring() { return 0; },
  callMain() {
    const out = (s) => { for (const b of Buffer.from(s)) tty.ops.put_char(tty, b); };
    JSON.parse(process.env.FAKE_LSP).forEach((m, i) => setTimeout(() => {
      if (typeof m === "string") return out(m);
      const body = JSON.stringify(m);
      out("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
    }, 20 * (i + 1)));
  },
});
setTimeout(() => M.onRuntimeInitialized(), 0);
`;
  // The gate's RESIDENT_ENV (the probe's experiment switches, empty = off) and its three regexes.
  const GATE_ENV = { PROBE_HEADER: "", PROBE_MINIMAL: "", SKIP_TASK_MANAGER: "", DUMP_MSGS: "", RAW_TAP: "" };
  const VERDICT = /^RESIDENT PROBE (PASS|FAIL) (\{.*\})$/;
  const MESSAGE = /^(\{"caption":.*\})$/;
  const COMPILE = /^compile: tag=0 /;
  const KEYS = { why: expect.any(String), diagnostics: expect.any(Number), frames: expect.any(Number),
    nonFrameStdoutBytes: expect.any(Number), wallMs: expect.any(Number), argv: expect.any(Array) };
  const uri = "file:///workspace/Probe.lean";
  const at = (line: number, from: number, to: number) => ({ start: { line, character: from }, end: { line, character: to } });
  const progress = (...kinds: number[]) => ({ jsonrpc: "2.0", method: "$/lean/fileProgress",
    params: { textDocument: { uri, version: 1 }, processing: kinds.map((kind) => ({ range: at(0, 0, 9), kind })) } });
  const publish = (...diagnostics: object[]) => ({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
  const INFO = { range: at(0, 0, 6), severity: 3, message: "Nat : Type" };
  const ERROR = { range: at(3, 8, 11), severity: 1, message: "Type mismatch: rfl" }; // the Init run's deliberate error

  function gateCheckout() {
    const s = toolCheckout("resident-probe");
    const art = path.join(s, "art/stage1");
    fs.mkdirSync(path.join(art, "bin"), { recursive: true });
    fs.writeFileSync(path.join(art, "bin/lean.js"), FAKE_GLUE);
    const snaps = path.join(s, "snaps");
    fs.mkdirSync(snaps);
    fs.writeFileSync(path.join(snaps, "init.snap"), "init");
    fs.writeFileSync(path.join(snaps, "mathlib.snap"), "mathlib");
    const doc = path.join(s, "parity.lean");
    fs.writeFileSync(doc, "#check Nat  -- R10:reached\n");
    return { s, art, snaps, doc, runs: 0 };
  }
  /** One gate-shaped run: its exit, the stdout lines the gate parses (in order), the verdicts and the snapshots loaded. */
  function probe(g: ReturnType<typeof gateCheckout>, args: string[], lsp: unknown[]) {
    const log = path.join(g.s, `loaded-${g.runs++}.txt`);
    fs.writeFileSync(log, "");
    const r = run(g.s, "pipeline/snapshot/resident-probe.mjs", ["--artifact", g.art, ...args], { ...GATE_ENV, FAKE_LSP: JSON.stringify(lsp), FAKE_LOG: log });
    const lines = r.stdout.split("\n");
    return {
      status: r.status, out: r.stdout + r.stderr,
      order: lines.flatMap((l) => (MESSAGE.test(l) ? ["message"] : COMPILE.test(l) ? ["compile"] : VERDICT.test(l) ? ["verdict"] : [])),
      messages: lines.filter((l) => MESSAGE.test(l)),
      compile: lines.filter((l) => COMPILE.test(l)),
      verdicts: lines.flatMap((l) => { const m = VERDICT.exec(l); return m ? [{ pass: m[1] === "PASS", ...JSON.parse(m[2]!) }] : []; }),
      loaded: fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
    };
  }

  test("the gate's support check and flags: the text --probe-file is in the script; the usage names each flag the gate passes", () => {
    const source = fs.readFileSync(path.join(root, "pipeline/snapshot/resident-probe.mjs"), "utf8");
    expect(source.includes("--probe-file")).toBe(true); // the gate: fs.readFileSync(residentProbe, "utf8").includes("--probe-file")
    const usage = /const USAGE = "([^"]+)"/.exec(source)![1]!;
    for (const flag of ["--artifact <stage1>", "--budget-ms 180000", "--snap-dir <dir>", "--snapshots init,mathlib", "--mathlib", "--probe-file <file> [--dump-messages"]) {
      expect(usage, flag).toContain(flag);
    }
  });

  test("the Init run (--snap-dir --budget-ms): init.snap alone, one PASS verdict with the gate's keys, exit 0; non-frame stdout is counted", () => {
    const g = gateCheckout();
    const args = ["--snap-dir", g.snaps, "--budget-ms", "180000"]; // residentRun on the gate's own init.snap
    const clean = probe(g, args, [progress(1), publish(ERROR), progress()]);
    expect(clean.status, clean.out).toBe(0);
    expect(clean.verdicts).toEqual([expect.objectContaining({ pass: true, ...KEYS, diagnostics: 1, frames: 3, nonFrameStdoutBytes: 0 })]);
    expect(clean.loaded).toEqual(["init"]);
    // The gate fails this run unless nonFrameStdoutBytes === 0: a line of non-frame stdout shows there.
    const junk = probe(g, args, ["[WASM INIT] 1/2\n", progress(1), publish(ERROR), progress()]);
    expect(junk.status, junk.out).toBe(0);
    expect(junk.verdicts).toEqual([expect.objectContaining({ pass: true, frames: 3, nonFrameStdoutBytes: 16 })]);
  });

  test("the covered run (--mathlib): init then mathlib from --snap-dir; PASS when the drain has no error, exit 0", () => {
    const g = gateCheckout();
    const r = probe(g, ["--snap-dir", g.snaps, "--mathlib", "--budget-ms", "600000"], [progress(1), publish(INFO), progress()]);
    expect(r.status, r.out).toBe(0);
    expect(r.verdicts).toEqual([expect.objectContaining({ pass: true, ...KEYS, diagnostics: 1, nonFrameStdoutBytes: 0 })]);
    expect(r.loaded).toEqual(["init", "mathlib"]);
  });

  test("file mode (--probe-file --dump-messages): a caption line per final diagnostic, then compile: tag=0, then PASS, exit 0 with errors; --snapshots init, else init,mathlib", () => {
    const g = gateCheckout();
    // The gate's resident facts (--snapshots init) and covered facts (the default). --settle-ms 0 only
    // shortens the test: the gate passes none (resident-probe's 5000).
    for (const [args, loaded] of [
      [["--snap-dir", g.snaps, "--snapshots", "init", "--budget-ms", "180000"], ["init"]],
      [["--snap-dir", g.snaps, "--budget-ms", "600000"], ["init", "mathlib"]],
    ] as const) {
      const r = probe(g, [...args, "--probe-file", g.doc, "--dump-messages", "--settle-ms", "0"], [progress(1), publish(INFO, ERROR), progress()]);
      expect(r.status, r.out).toBe(0);
      expect(r.order).toEqual(["message", "message", "compile", "verdict"]);
      expect(r.messages).toEqual([ // severity by name, 1-based lines, LSP's columns, the message as data
        '{"caption":"","severity":"information","pos":{"line":1,"column":0},"endPos":{"line":1,"column":6},"data":"Nat : Type"}',
        '{"caption":"","severity":"error","pos":{"line":4,"column":8},"endPos":{"line":4,"column":11},"data":"Type mismatch: rfl"}',
      ]);
      expect(r.compile[0]).toMatch(/^compile: tag=0 elapsed=\d+ms errors=1$/);
      // The tier-1 markers (SPECS) match these real lines.
      for (const line of r.messages) expect(line).toMatch(marker("resident-probe", "message"));
      expect(r.compile[0]).toMatch(marker("resident-probe", "compile"));
      expect(r.out.split("\n").find((l) => VERDICT.test(l))).toMatch(marker("resident-probe", "verdict"));
      expect(r.verdicts).toEqual([expect.objectContaining({ pass: true, ...KEYS, diagnostics: 2 })]);
      expect(r.loaded).toEqual(loaded);
    }
  });

  test("--help (R4) works with only the files the package ships for it, before any path resolves", () => {
    const s = toolCheckout("resident-probe");
    const before = tree(s);
    for (const flag of ["--help", "-h"]) {
      const r = run(s, "pipeline/snapshot/resident-probe.mjs", [flag]);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, `${formatHelp("resident-probe")}\n`, ""]);
    }
    expect(tree(s)).toEqual(before);
  });

  test("exits: a FAIL verdict is 1 (the budget, before any compile line); a refusal is 2, with no verdict", () => {
    const g = gateCheckout();
    const late = probe(g, ["--snap-dir", g.snaps, "--budget-ms", "1000", "--probe-file", g.doc, "--dump-messages"], []);
    expect(late.status, late.out).toBe(1);
    expect(late.order).toEqual(["verdict"]);
    expect(late.verdicts).toEqual([expect.objectContaining({ pass: false, ...KEYS })]);
    const refused = probe(g, ["--snap-dir", g.snaps, "--probe-file", path.join(g.s, "none.lean"), "--dump-messages"], []);
    expect(refused.status, refused.out).toBe(2);
    expect(refused.order).toEqual([]);
  });

  test("a missing .snap or --snap-dir is no refusal (docs/CLI-CONTRACT.md, resident-probe): one log line, the run goes on, and file mode still ends in PASS, exit 0", () => {
    const g = gateCheckout();
    for (const [dir, snapshots, absent, loaded] of [
      [g.snaps, "init,nosuch", "nosuch", ["init"]],
      [path.join(g.s, "no-such-dir"), "init", "init", []],
    ] as const) {
      const r = probe(g, ["--snap-dir", dir, "--snapshots", snapshots, "--probe-file", g.doc, "--dump-messages", "--settle-ms", "0"], [progress(1), publish(ERROR), progress()]);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`WARNING: ${path.join(dir, `${absent}.snap`)} missing`);
      expect(r.order).toEqual(["message", "compile", "verdict"]);
      expect(r.verdicts).toEqual([expect.objectContaining({ pass: true, ...KEYS })]);
      expect(r.loaded).toEqual(loaded);
    }
  });

  test("the exit table's other corners: a non-numeric --budget-ms is a FAIL at once; a bin/lean.js that never starts the runtime exits 0 with no verdict", () => {
    const g = gateCheckout();
    const nan = probe(g, ["--snap-dir", g.snaps, "--budget-ms", "abc", "--probe-file", g.doc], []);
    expect(nan.status, nan.out).toBe(1);
    expect(nan.verdicts).toEqual([expect.objectContaining({ pass: false, why: "budget exceeded" })]);
    fs.writeFileSync(path.join(g.art, "bin/lean.js"), "");
    const silent = probe(g, ["--snap-dir", g.snaps, "--probe-file", g.doc], []);
    expect([silent.status, silent.order], silent.out).toEqual([0, []]);
  });
});

describe("compiler-battery's CLI refusal leaves a record (no stale or missing report)", () => {
  const BATTERY = ["tests/adversarial/compiler-battery.mjs", "tests/adversarial/harness.mjs", "pipeline/release/page-target.mjs", "pipeline/toolchain/artifact-paths.mjs"];
  function batteryCheckout() {
    const s = checkout(BATTERY);
    const corpus = path.join(s, "corpus.json");
    fs.writeFileSync(corpus, JSON.stringify({ items: ["one", "two"].map((name) => ({ name, category: "c", source: "#check 1", expect: {} })) }));
    // A previous run's report, which a refusal must replace, never leave standing.
    fs.mkdirSync(path.join(s, "work/adversarial"), { recursive: true });
    fs.writeFileSync(path.join(s, "work/adversarial/compiler-report.json"), JSON.stringify({ lane: "compiler", total: 120, failed: 2, infra: 0, results: [] }));
    return { s, corpus, runDir: path.join(s, "runs/r1") };
  }
  const readJson = (f: string) => JSON.parse(fs.readFileSync(f, "utf8"));
  const USAGE_BATTERY = "compiler-battery.mjs [--corpus <file>] [--jobs 3] [--run-dir <dir>] [--snap <mathlib.snap>] [--artifact <stage1>] [--lib <tree>] [--probe <snapshot-probe.mjs>] [--messages-dir <dir>] [--transport compile|fileworker [--settle-ms 5000]]";

  test("nothing resolves: exit 2, the no-path line in compiler.log, a fresh all-infra report in work/adversarial/ and the run dir, nothing spawned; the old default pairing planted under the script's root is ignored", () => {
    const { s, corpus, runDir } = batteryCheckout();
    // The pairing contracts 2-4 fell back to, under the battery's own root (which is also its cwd here). A battery
    // that still resolved it would go on to its probe and refuse with another line, not the no-path line below.
    fs.mkdirSync(path.join(s, "work/snapshot"), { recursive: true });
    fs.writeFileSync(path.join(s, "work/snapshot/mathlib.snap"), "raw");
    fakeStage1(legacyStage1(s), { wasm: true });
    fs.mkdirSync(path.join(s, "work/lib-tree-slim"));
    const r = run(s, "tests/adversarial/compiler-battery.mjs", ["--corpus", corpus, "--run-dir", runDir]);
    expect(r.status, r.stderr).toBe(2);
    const why = "compiler-battery: no --snap given and QED64_MATHLIB_SNAP is unset — pass --snap <file> or set QED64_MATHLIB_SNAP";
    const usage = `usage: ${USAGE_BATTERY}`;
    expect(r.lines).toEqual([why, usage, `compiler battery: REFUSED — ${why}`]);
    expect(r.lines[0]).toMatch(NO_PATH);
    expect(fs.readFileSync(path.join(runDir, "compiler.log"), "utf8").split("\n").filter(Boolean)).toEqual(r.lines);
    const report = readJson(path.join(s, "work/adversarial/compiler-report.json"));
    expect(readJson(path.join(runDir, "compiler-report.json"))).toEqual(report);
    expect(report).toEqual({ lane: "compiler", total: 2, failed: 2, infra: 2, refused: why,
      results: ["one", "two"].map((name) => ({ name, category: "c", wallMs: 0, outcome: "infra", pass: false, failures: [`infra: ${why}`] })) });
    // no probe scratch dir (work/adv-*) was made: beside the report there is only the planted pairing
    expect(fs.readdirSync(path.join(s, "work")).sort()).toEqual(["adversarial", "lib-tree-slim", "snapshot"]);
  });

  test("--probe names the probe the battery runs, with the battery's argv; --messages-dir keeps each item's message JSON lines", () => {
    const { s, corpus, runDir } = batteryCheckout();
    const art = fakeStage1(path.join(s, "art"), { wasm: true });
    fs.writeFileSync(path.join(s, "m.snap"), "a snapshot");
    fs.mkdirSync(path.join(s, "tree"));
    const probe = path.join(s, "other/snapshot-probe.mjs");
    fs.mkdirSync(path.dirname(probe));
    // Prints its argv, two message lines, then a verdict.
    fs.writeFileSync(probe, `const a = process.argv.slice(2);
console.log("argv " + JSON.stringify(a));
console.log('[lean:stdout] {"caption":"one","severity":1,"data":"x"}');
console.log('[lean:stdout] {"caption":"two","severity":1,"data":"y"}');
console.log("SNAPSHOT PROBE PASS");
`);
    const msgs = path.join(s, "msgs");
    const r = run(s, "tests/adversarial/compiler-battery.mjs", ["--corpus", corpus, "--run-dir", runDir, "--snap", path.join(s, "m.snap"), "--artifact", art, "--lib", path.join(s, "tree"), "--probe", probe, "--messages-dir", msgs, "--jobs", "1"]);
    expect(r.stdout).toMatch(/compiler battery: \d+\/2 passed/);
    expect(fs.readdirSync(msgs).sort()).toEqual(["one.jsonl", "two.jsonl"]);
    expect(fs.readFileSync(path.join(msgs, "one.jsonl"), "utf8")).toBe('{"caption":"one","severity":1,"data":"x"}\n{"caption":"two","severity":1,"data":"y"}\n');
    const log = fs.readFileSync(path.join(runDir, "compiler.log"), "utf8");
    expect(log).not.toContain("argv"); // the probe's own stdout is the battery's input, not its log
  });

  test("--probe naming a missing file: exit 2 before anything is spawned, a fresh all-infra report naming it", () => {
    const { s, corpus, runDir } = batteryCheckout();
    const art = fakeStage1(path.join(s, "art"), { wasm: true });
    fs.writeFileSync(path.join(s, "m.snap"), "a snapshot");
    fs.mkdirSync(path.join(s, "tree"));
    const missing = path.join(s, "nowhere/snapshot-probe.mjs");
    const r = run(s, "tests/adversarial/compiler-battery.mjs", ["--corpus", corpus, "--run-dir", runDir, "--snap", path.join(s, "m.snap"), "--artifact", art, "--lib", path.join(s, "tree"), "--probe", missing]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.lines.at(-1)).toBe(`compiler battery: REFUSED — compiler-battery: --probe ${missing} does not exist`);
    const report = readJson(path.join(runDir, "compiler-report.json"));
    expect([report.total, report.infra, report.refused]).toEqual([2, 2, `compiler-battery: --probe ${missing} does not exist`]);
    expect(fs.readdirSync(path.join(s, "work"))).toEqual(["adversarial"]);
  });

  // R4, tier 3: --transport fileworker runs resident-probe (here a FAKE at its path that records how it was started).
  const FAKE_RESIDENT = `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const a = process.argv.slice(2);
const file = a[a.indexOf("--probe-file") + 1];
fs.appendFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "calls.jsonl"), JSON.stringify({ argv: a, text: fs.readFileSync(file, "utf8") }) + "\\n");
console.log("[1.0s] resident: reached elaboration");
console.log('{"caption":"","severity":"information","pos":{"line":2,"column":0},"endPos":{"line":2,"column":6},"data":"1 : Nat"}');
console.log("compile: tag=0 elapsed=900ms errors=0");
console.log('RESIDENT PROBE PASS {"ok":true,"why":"progress drained (file probe)"}');
`;
  test("--transport fileworker: an unknown transport, --probe and a bad --settle-ms exit 2 with a record, as does --settle-ms under --transport compile; a missing init.snap beside --snap is the all-infra refusal (exit 3)", () => {
    const { s, corpus, runDir } = batteryCheckout();
    const art = fakeStage1(path.join(s, "art"), { wasm: true });
    fs.writeFileSync(path.join(s, "m.snap"), "a snapshot");
    fs.mkdirSync(path.join(s, "tree"));
    const pairing = ["--corpus", corpus, "--run-dir", runDir, "--snap", path.join(s, "m.snap"), "--artifact", art, "--lib", path.join(s, "tree")];
    const bad = run(s, "tests/adversarial/compiler-battery.mjs", [...pairing, "--transport", "browser"]);
    expect(bad.status, bad.stderr).toBe(2);
    expect(bad.lines.at(-1)).toBe("compiler battery: REFUSED — compiler-battery: --transport must be compile or fileworker (got browser)");
    const probe = run(s, "tests/adversarial/compiler-battery.mjs", [...pairing, "--transport", "fileworker", "--probe", path.join(s, "p.mjs")]);
    expect(probe.status, probe.stderr).toBe(2);
    const why = "compiler-battery: --probe names a snapshot-probe; the FileWorker lane runs resident-probe";
    expect(probe.lines.at(-1)).toBe(`compiler battery: REFUSED — ${why}`);
    expect(readJson(path.join(runDir, "compiler-report.json"))).toMatchObject({ total: 2, infra: 2, refused: why, transport: "fileworker" });
    // --settle-ms is the FileWorker lane's (resident-probe's settle): the compile lane refuses it, and a value must be a number >= 0.
    for (const [args, refused, transport] of [
      [["--settle-ms", "1000"], "compiler-battery: --settle-ms is resident-probe's stable-drain settle; it applies to --transport fileworker only", "compile"],
      [["--transport", "compile", "--settle-ms", "1000"], "compiler-battery: --settle-ms is resident-probe's stable-drain settle; it applies to --transport fileworker only", "compile"],
      [["--transport", "fileworker", "--settle-ms", "soon"], "compiler-battery: --settle-ms must be a number of milliseconds >= 0 (got soon)", "fileworker"],
      [["--transport", "fileworker", "--settle-ms", "-1"], "compiler-battery: --settle-ms must be a number of milliseconds >= 0 (got -1)", "fileworker"],
      [["--transport", "fileworker", "--settle-ms"], "compiler-battery: --settle-ms must be a number of milliseconds >= 0 (got no value)", "fileworker"],
    ] as const) {
      const r = run(s, "tests/adversarial/compiler-battery.mjs", [...pairing, ...args]);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.lines, args.join(" ")).toEqual([refused, `usage: ${USAGE_BATTERY}`, `compiler battery: REFUSED — ${refused}`]);
      expect(readJson(path.join(runDir, "compiler-report.json")), args.join(" ")).toMatchObject({ total: 2, failed: 2, infra: 2, refused, transport });
      expect(fs.readdirSync(path.join(s, "work")), args.join(" ")).toEqual(["adversarial"]); // no probe scratch dir: nothing was spawned
    }
    fs.mkdirSync(path.join(s, "pipeline/snapshot"), { recursive: true });
    fs.writeFileSync(path.join(s, "pipeline/snapshot/resident-probe.mjs"), FAKE_RESIDENT);
    const noInit = run(s, "tests/adversarial/compiler-battery.mjs", [...pairing, "--transport", "fileworker"]);
    expect(noInit.status, noInit.stderr).toBe(3);
    expect(noInit.lines.at(-1)).toBe(`compiler battery: REFUSED — missing ${path.join(s, "init.snap")} (the FileWorker lane seeds init and --snap from --snap's directory)`);
    expect(readJson(path.join(runDir, "compiler-report.json"))).toMatchObject({ total: 2, infra: 2, transport: "fileworker" });
    expect(fs.existsSync(path.join(s, "pipeline/snapshot/calls.jsonl"))).toBe(false); // nothing was spawned
  });

  test("--transport fileworker runs resident-probe on the item as written (no alias rewrite), seeding init and --snap from its directory; COMPILE_ONLY items are skipped; --settle-ms is forwarded", () => {
    const { s, runDir } = batteryCheckout();
    const corpus = path.join(s, "fw-corpus.json");
    fs.writeFileSync(corpus, JSON.stringify({ items: [
      { name: "alias", category: "c", source: "import Mathlib\n#check 1", expect: { mustSucceed: true } },
      { name: "mathlib-name-shadow-faithful-compile", category: "c", source: "#check 1", expect: {} },
    ] }));
    const art = fakeStage1(path.join(s, "art"), { wasm: true });
    const snaps = path.join(s, "snaps");
    fs.mkdirSync(snaps);
    fs.writeFileSync(path.join(snaps, "umbrella.snap"), "a snapshot");
    fs.writeFileSync(path.join(snaps, "init.snap"), "an init snapshot");
    fs.mkdirSync(path.join(s, "tree"));
    fs.mkdirSync(path.join(s, "pipeline/snapshot"), { recursive: true });
    fs.writeFileSync(path.join(s, "pipeline/snapshot/resident-probe.mjs"), FAKE_RESIDENT);
    const msgs = path.join(s, "msgs");
    const battery = ["--corpus", corpus, "--run-dir", runDir, "--snap", path.join(snaps, "umbrella.snap"), "--artifact", art, "--lib", path.join(s, "tree"), "--transport", "fileworker", "--messages-dir", msgs, "--jobs", "1"];
    const r = run(s, "tests/adversarial/compiler-battery.mjs", battery);
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain("skip mathlib-name-shadow-faithful-compile (compile path only)");
    expect(r.stdout).toContain("compiler battery (fileworker): 1/1 passed");
    const calls = fs.readFileSync(path.join(s, "pipeline/snapshot/calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toHaveLength(1);
    const file = calls[0].argv[calls[0].argv.indexOf("--probe-file") + 1];
    const argv = ["--artifact", art, "--lib", path.join(s, "tree"), "--snap-dir", snaps, "--snapshots", "init,umbrella", "--probe-file", file, "--budget-ms", "50000", "--dump-messages"];
    expect(calls[0].argv).toEqual(argv); // no --settle-ms: resident-probe's own default (5000)
    expect(calls[0].text).toBe("import Mathlib\n#check 1\n");
    expect(fs.readFileSync(path.join(msgs, "alias.jsonl"), "utf8")).toBe('{"caption":"","severity":"information","pos":{"line":2,"column":0},"endPos":{"line":2,"column":6},"data":"1 : Nat"}\n');
    expect(readJson(path.join(runDir, "compiler-report.json"))).toMatchObject({ total: 1, failed: 0, infra: 0, transport: "fileworker" });
    // --settle-ms <ms> reaches resident-probe as given (R4 follow-up: L4 times the lane without the fixed 5 s wait).
    const settled = run(s, "tests/adversarial/compiler-battery.mjs", [...battery, "--settle-ms", "1500"]);
    expect(settled.status, settled.stderr + settled.stdout).toBe(0);
    const again = fs.readFileSync(path.join(s, "pipeline/snapshot/calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(again).toHaveLength(2);
    const file2 = again[1].argv[again[1].argv.indexOf("--probe-file") + 1];
    expect(again[1].argv).toEqual([...argv.map((a) => (a === file ? file2 : a)), "--settle-ms", "1500"]);
  });

  test("the snapshot resolves by its variable but no runtime does: the refusal names --artifact / QED64_LEAN_ARTIFACT", () => {
    const { s, corpus, runDir } = batteryCheckout();
    const r = run(s, "tests/adversarial/compiler-battery.mjs", ["--corpus", corpus, "--run-dir", runDir], { QED64_MATHLIB_SNAP: path.join(s, "m.snap") });
    expect(r.status, r.stderr).toBe(2);
    const report = readJson(path.join(runDir, "compiler-report.json"));
    expect(report.refused).toBe("compiler-battery: no --artifact given and QED64_LEAN_ARTIFACT is unset — pass --artifact <dir> or set QED64_LEAN_ARTIFACT");
    expect([report.total, report.infra]).toEqual([2, 2]);
  });
});

/** The fake runners' save: one whole v3 region (pipeline/snapshot/region-file.mjs), as bake-snapshot checks before it
 * compresses (HARDENING #96): the header with data_size, the data, then 0 closures and 0 libraries. */
const FAKE_REGION = `const region = (data) => {
  const head = Buffer.alloc(96);
  head.write("olean", 0, "latin1");
  head[5] = 3;
  const body = Buffer.from(data, "latin1");
  head.writeBigUInt64LE(BigInt(body.length), 88);
  return Buffer.concat([head, body, Buffer.alloc(8)]);
};
`;

describe("bake-snapshot end to end with a FAKE runner (no wasm): --work's rule and --allow-legacy-imports", () => {
  // The fake stands where node-runner.mjs is: it records how it was started and writes the raw .snap.
  const FAKE_RUNNER = `import fs from "node:fs";
import path from "node:path";
const a = process.argv.slice(2);
const work = a[a.indexOf("--work") + 1];
const save = a.find((x) => x.startsWith("--incr-header-save=")).split("=")[1].replace(/^\\/work\\//, "");
${FAKE_REGION}fs.writeFileSync(path.join(work, save), region("a raw region"));
fs.writeFileSync(path.join(work, "runner.json"), JSON.stringify({ argv: a, ppid: process.ppid, execArgv: process.execArgv, execPath: process.execPath, allow: process.env.QED64_ALLOW_LEGACY_IMPORTS ?? null }));
`;
  function bakeCheckout() {
    const s = toolCheckout("bake-snapshot");
    fs.writeFileSync(path.join(s, "pipeline/snapshot/node-runner.mjs"), FAKE_RUNNER);
    const art = fakeStage1(path.join(s, "art/stage1"), { wasm: true });
    return { s, art };
  }
  const recorded = (work: string, file = "runner.json") => JSON.parse(fs.readFileSync(path.join(work, file), "utf8")) as { argv: string[]; ppid: number; execArgv: string[]; execPath: string; allow: string | null };

  // No --work and no QED64_WORK is exit 2 since contract 5 ("nothing resolves" above).
  test("QED64_WORK is honoured (no WARNING): the bake completes there and the runner starts with --stack-size=8192; --allow-legacy-imports and an inherited QED64_ALLOW_LEGACY_IMPORTS both reach the runner as 1, and neither means no legacy-imports gate", () => {
    const { s, art } = bakeCheckout();
    const w1 = path.join(s, "w1");
    const a = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out1"), "--allow-legacy-imports"], { QED64_WORK: w1 });
    expect(a.status, a.stderr).toBe(0);
    expect(a.stderr).toBe("");
    expect(a.stdout.split("\n").filter((l) => marker("bake-snapshot", "baked").test(l))).toHaveLength(1);
    expect(recorded(w1).execArgv).toEqual(["--stack-size=8192"]);
    // The default runner (QED64's own) is told to exit with the bake (--exit-with-parent, contract 5), which is its parent.
    expect(recorded(w1).argv.slice(0, 7)).toEqual(["--exit-with-parent", "--parent-pid", String(a.pid), "--work", w1, "--artifact", art]);
    expect(recorded(w1).ppid).toBe(a.pid);
    expect(recorded(w1).allow).toBe("1");
    expect(fs.existsSync(path.join(w1, "init.snap"))).toBe(true);
    const w2 = path.join(s, "w2");
    const b = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out2"), "--work", w2], { QED64_ALLOW_LEGACY_IMPORTS: "1" });
    expect(b.status, b.stderr).toBe(0);
    expect(b.stderr).toBe("");
    expect(recorded(w2).allow).toBe("1");
    const w3 = path.join(s, "w3");
    const c = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out3"), "--work", w3]);
    expect([c.status, c.stderr]).toEqual([0, ""]);
    expect(recorded(w3).allow).toBeNull();
    expect(fs.existsSync(path.join(s, "work"))).toBe(false);
  });

  test("--runner <script>, else QED64_RUNNER, else the checkout's own node-runner (no WARNING), and only that one (by realpath) gets --exit-with-parent; a missing one refuses before any side effect", () => {
    const { s, art } = bakeCheckout();
    const other = path.join(s, "other-runner.mjs");
    fs.writeFileSync(other, FAKE_RUNNER.replace('"runner.json"', '"other.json"'));
    const w1 = path.join(s, "w1");
    const a = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out1"), "--work", w1, "--runner", "other-runner.mjs"]);
    expect([a.status, a.stderr]).toEqual([0, ""]);
    expect(fs.existsSync(path.join(w1, "other.json"))).toBe(true);
    expect(fs.existsSync(path.join(w1, "runner.json"))).toBe(false);
    // A custom runner gets nothing new: no --exit-with-parent, which a runner that does not know it would hand to Lean.
    expect(recorded(w1, "other.json").argv.slice(0, 4)).toEqual(["--work", w1, "--artifact", art]);
    const w2 = path.join(s, "w2");
    const b = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out2"), "--work", w2], { QED64_RUNNER: other });
    expect([b.status, b.stderr]).toEqual([0, ""]);
    expect(recorded(w2, "other.json").execArgv).toEqual(["--stack-size=8192"]);
    expect(recorded(w2, "other.json").argv[0]).toBe("--work");
    // A --runner that resolves to QED64's own node-runner.mjs (a symbolic link, as in a linked install) is that runner: compared by realpath.
    const link = path.join(s, "linked-runner.mjs");
    fs.symlinkSync(path.join(s, "pipeline/snapshot/node-runner.mjs"), link);
    const w5 = path.join(s, "w5");
    const e = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out5"), "--work", w5, "--runner", link]);
    expect([e.status, e.stderr]).toEqual([0, ""]);
    expect(recorded(w5).argv.slice(0, 4)).toEqual(["--exit-with-parent", "--parent-pid", String(e.pid), "--work"]);
    // The runner is spawned with the bake's own Node, not PATH's: with a PATH whose `node` exits 99
    // (and nothing else on it), the bake still completes and the runner ran under process.execPath.
    const fakeBin = path.join(s, "fake-bin");
    fs.mkdirSync(fakeBin);
    fs.writeFileSync(path.join(fakeBin, "node"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
    const w4 = path.join(s, "w4");
    const d = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out4"), "--work", w4], { PATH: fakeBin });
    expect([d.status, d.stderr]).toEqual([0, ""]);
    expect(recorded(w4).execPath).toBe(process.execPath);
    expect(recorded(w4).execArgv).toEqual(["--stack-size=8192"]);
    const w3 = path.join(s, "w3");
    fs.mkdirSync(w3);
    fs.writeFileSync(path.join(w3, "init.snap"), "the paired raw snapshot");
    const before = tree(s);
    const missing = path.join(s, "no-such-runner.mjs");
    const c = run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", path.join(s, "out3"), "--work", w3, "--runner", missing]);
    expect(c.status).toBe(2);
    expect(c.lines).toEqual([`bake-snapshot: no runner script ${missing} — pass --runner <script> or set QED64_RUNNER`]);
    expect(c.lines[0]).toMatch(marker("bake-snapshot", "no-runner"));
    expect(tree(s)).toEqual(before);
  });
});

describe("bake-snapshot writes the index's per-build copy (HARDENING #64) with a FAKE runner", () => {
  const FAKE_RUNNER = `import fs from "node:fs";
import path from "node:path";
const a = process.argv.slice(2);
const work = a[a.indexOf("--work") + 1];
const save = a.find((x) => x.startsWith("--incr-header-save=")).split("=")[1].replace(/^\\/work\\//, "");
${FAKE_REGION}if (!fs.existsSync(path.join(work, "FAKE_NO_SNAP"))) fs.writeFileSync(path.join(work, save), region("a raw region " + save));
`;
  const OTHER = "wasm64-0000000000000000";
  function bakeCheckout() {
    const s = toolCheckout("bake-snapshot");
    fs.writeFileSync(path.join(s, "pipeline/snapshot/node-runner.mjs"), FAKE_RUNNER);
    const art = fakeStage1(path.join(s, "art/stage1"), { wasm: true });
    const id = runtimeBuildId(fs.readFileSync(path.join(art, "bin/lean.wasm")));
    return { s, art, id, out: path.join(s, "out") };
  }
  const bake = (s: string, art: string, out: string, name: string, env: Record<string, string> = {}) =>
    run(s, "pipeline/snapshot/bake-snapshot.mjs", ["--artifact", art, "--out", out, "--work", path.join(s, "w"), "--name", name], env);
  /** --out's files other than the .snapz: no lock, temp or stray file is left. */
  const indexFiles = (out: string) => fs.readdirSync(out).filter((f) => !f.endsWith(".snapz")).sort();

  test("copy bytes == index bytes, after a first bake and after a sibling's; one index-copy line each; another runtime's copy untouched", () => {
    const { s, art, id, out } = bakeCheckout();
    fs.mkdirSync(out);
    const otherCopy = path.join(out, `index.${OTHER}.json`);
    fs.writeFileSync(otherCopy, "another runtime's copy: never touched");
    const a = bake(s, art, out, "init");
    expect([a.status, a.stderr]).toEqual([0, ""]);
    const copy = path.join(out, `index.${id}.json`);
    const copyLines = a.stdout.split("\n").filter((l) => marker("bake-snapshot", "index-copy").test(l));
    expect(copyLines).toEqual([`index copy ${copy} written (runtime ${id})`]);
    expect(marker("bake-snapshot", "index-copy").exec(copyLines[0]!)?.slice(2)).toEqual([id, id]);
    expect(fs.readFileSync(copy)).toEqual(fs.readFileSync(path.join(out, "index.json")));
    const b = bake(s, art, out, "mathlib");
    expect([b.status, b.stderr]).toEqual([0, ""]);
    const index = fs.readFileSync(path.join(out, "index.json"));
    expect(fs.readFileSync(copy)).toEqual(index);
    expect(JSON.parse(index.toString()).snapshots.map((e: { name: string; runtime: string }) => [e.name, e.runtime])).toEqual([["init", id], ["mathlib", id]]);
    expect(fs.readFileSync(otherCopy, "utf8")).toBe("another runtime's copy: never touched");
    expect(indexFiles(out)).toEqual([`index.${OTHER}.json`, `index.${id}.json`, "index.json"].sort());
  });

  test("a refused bake (a foreign index) and a failed one (no .snap, exit 1) write neither file", () => {
    const { s, art, id, out } = bakeCheckout();
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, "index.json"), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [{ name: "mathlib", url: "/snapshots/m.snapz", runtime: OTHER }] }));
    let before = tree(s);
    const refused = bake(s, art, out, "init");
    expect(refused.status).toBe(2);
    expect(refused.lines[0]).toMatch(marker("bake-snapshot", "refuse-foreign"));
    expect(tree(s)).toEqual(before);
    const out2 = path.join(s, "out2");
    fs.mkdirSync(out2);
    fs.mkdirSync(path.join(s, "w"), { recursive: true });
    fs.writeFileSync(path.join(s, "w/probe.lean"), "#check (2 + 2 : Nat)\n"); // what the bake writes, so the tree compares
    fs.writeFileSync(path.join(s, "w/FAKE_NO_SNAP"), ""); // the fake's switch: the runner's environment is the bake's own, not the test's
    before = tree(s);
    const failed = bake(s, art, out2, "init");
    expect(failed.status).toBe(1);
    expect(failed.lines).toContain("FAIL: snapshot file was not produced");
    expect(tree(s)).toEqual(before);
    expect(fs.existsSync(path.join(out2, `index.${id}.json`))).toBe(false);
  });

  test("the copy is switched FIRST: when index.json's rename fails, the copy already holds the new index (never behind it); no temp file or lock is left", () => {
    const { s, art, id, out } = bakeCheckout();
    // rename(2) onto index.json fails (EIO) in the bake's process; an index.json that is a directory is refused before the runner
    const noIndexRename = path.join(s, "no-index-rename.mjs");
    fs.writeFileSync(noIndexRename, `import fs from "node:fs";
const rename = fs.renameSync;
fs.renameSync = (from, to) => { if (String(to).endsWith(${JSON.stringify(`${path.sep}index.json`)})) { const e = new Error("EIO: i/o error, rename"); e.code = "EIO"; throw e; } return rename(from, to); };
`);
    const r = bake(s, art, out, "init", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(noIndexRename).href}`.trim() });
    expect(r.status).toBe(1);
    expect(r.stdout).not.toMatch(/^baked /m);
    expect(r.stderr).toContain("bake-snapshot: writing the index failed (EIO)");
    const copy = JSON.parse(fs.readFileSync(path.join(out, `index.${id}.json`), "utf8"));
    expect(copy.snapshots.map((e: { name: string; runtime: string }) => [e.name, e.runtime])).toEqual([["init", id]]);
    expect(fs.existsSync(path.join(out, "index.json"))).toBe(false);
    expect(indexFiles(out)).toEqual([`index.${id}.json`]);
  });

  test("the lock needs no hard link: an --out whose filesystem refuses link(2) (exFAT/FAT, some FUSE/SMB) still gets both files", () => {
    const { s, art, id, out } = bakeCheckout();
    fs.mkdirSync(out);
    const noLink = path.join(s, "no-link.mjs");
    fs.writeFileSync(noLink, `import fs from "node:fs";
fs.linkSync = () => { const e = new Error("EPERM: operation not permitted, link"); e.code = "EPERM"; throw e; };
fs.promises.link = async () => { const e = new Error("EPERM: operation not permitted, link"); e.code = "EPERM"; throw e; };
`);
    const r = bake(s, art, out, "init", { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${pathToFileURL(noLink).href}`.trim() });
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(fs.readFileSync(path.join(out, `index.${id}.json`))).toEqual(fs.readFileSync(path.join(out, "index.json")));
    expect(indexFiles(out)).toEqual([`index.${id}.json`, "index.json"].sort());
  });

  test("the upsert waits for the index's lock while it is held, and goes on once it is released", async () => {
    const { s, art, id, out } = bakeCheckout();
    fs.mkdirSync(out);
    const lock = path.join(out, "index.json.lock");
    fs.writeFileSync(lock, `${process.pid}\n`); // a live holder (this test process): a sibling bake mid-upsert
    const child = spawn(process.execPath, [path.join(s, "pipeline/snapshot/bake-snapshot.mjs"), "--artifact", art, "--out", out, "--work", path.join(s, "w"), "--name", "init"], {
      cwd: s, stdio: ["ignore", "pipe", "pipe"], env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !RULE_ENV.includes(k))), TMPDIR: path.join(s, "tmp") },
    });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      // the .snapz is renamed into place just before the upsert: from then on the bake is at the lock
      for (let t = 0; t < 200 && !fs.readdirSync(out).some((f) => f.endsWith(".snapz")); t += 1) await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setTimeout(r, 400));
      expect(fs.existsSync(path.join(out, "index.json"))).toBe(false);
      expect(fs.existsSync(path.join(out, `index.${id}.json`))).toBe(false);
      fs.rmSync(lock); // the sibling releases it
      expect(await exited).toBe(0);
    } finally {
      clearTimeout(killer);
      child.kill("SIGKILL");
    }
    expect(stdout).toContain(`index copy ${path.join(out, `index.${id}.json`)} written`);
    expect(fs.readFileSync(path.join(out, `index.${id}.json`))).toEqual(fs.readFileSync(path.join(out, "index.json")));
    expect(indexFiles(out)).toEqual([`index.${id}.json`, "index.json"].sort());
  });

  test("a lock is never taken over (a live, a dead or an unreadable holder, however old): past the wait bound exit 1 naming it and printing the entry; the lock and both indexes untouched", () => {
    const { s, art, id, out } = bakeCheckout();
    fs.mkdirSync(out);
    const first = bake(s, art, out, "init");
    expect([first.status, first.stderr]).toEqual([0, ""]);
    const lock = path.join(out, "index.json.lock");
    const index = fs.readFileSync(path.join(out, "index.json"));
    const dead = Number(spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim());
    const old = (Date.now() - 600_000) / 1000;
    for (const [text, who] of [
      [`${process.pid}\n`, `pid ${process.pid} (running on this host)`],
      [`${dead}\n`, `pid ${dead} (not running on this host)`],
      ['{"pid":1,"host":"elsewhere"}\n', 'a holder it cannot read ("{\\"pid\\":1,\\"host\\":\\"elsewhere\\"}\\n")'],
      ["", 'a holder it cannot read ("")'],
    ] as [string, string][]) {
      fs.writeFileSync(lock, text);
      fs.utimesSync(lock, old, old); // a 10-minute-old mtime makes no lock stale
      const r = bake(s, art, out, "mathlib", { QED64_BAKE_LOCK_WAIT_MS: "300" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`index lock ${lock} is held by ${who} for over 300 ms; a lock is never taken over`);
      const printed = r.stderr.split("\n").find((l) => l.startsWith("bake-snapshot: unindexed entry "));
      expect(JSON.parse(printed!.slice("bake-snapshot: unindexed entry ".length))).toMatchObject({ name: "mathlib", runtime: id });
      expect(fs.readFileSync(lock, "utf8")).toBe(text);
      expect(fs.readFileSync(path.join(out, "index.json"))).toEqual(index);
      expect(fs.readFileSync(path.join(out, `index.${id}.json`))).toEqual(index);
    }
    // A dangling symlink or a directory at the lock path: open() answers EEXIST and no read succeeds. Named at once
    // past the bound, never retried (the retry spun at 100% CPU); the path is left as it was.
    fs.rmSync(lock);
    for (const [make, who] of [
      [() => fs.symlinkSync(path.join(out, "nowhere"), lock), "a holder it cannot read (a symlink)"],
      [() => fs.mkdirSync(lock), "a holder it cannot read (a directory)"],
    ] as [() => void, string][]) {
      make();
      const started = Date.now();
      const r = bake(s, art, out, "mathlib", { QED64_BAKE_LOCK_WAIT_MS: "300" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`index lock ${lock} is held by ${who} for over 300 ms; a lock is never taken over`);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(fs.readFileSync(path.join(out, "index.json"))).toEqual(index);
      fs.rmSync(lock, { recursive: true });
    }
    // the documented way out: remove the lock once no bake writes --out, rerun
    const r = bake(s, art, out, "mathlib");
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(JSON.parse(fs.readFileSync(path.join(out, "index.json"), "utf8")).snapshots.map((e: { name: string }) => e.name)).toEqual(["init", "mathlib"]);
    expect(indexFiles(out)).toEqual([`index.${id}.json`, "index.json"].sort());
  });
});

describe("ensureStackSize: the re-exec keeps the PID, the stdio and the exit code", () => {
  /** A scratch tool that calls ensureStackSize first, reports itself, then exits 7 or (--hang) stays alive. */
  function scratchTool(): string {
    const f = path.join(fs.mkdtempSync(path.join(tmp, "stack-")), "tool.mjs");
    fs.writeFileSync(f, `import fs from "node:fs";
import { ensureStackSize } from ${JSON.stringify(pathToFileURL(pathsModule).href)};
const r = ensureStackSize("scratch-tool");
const self = { pid: process.pid, execArgv: process.execArgv, argv: process.argv.slice(2), r };
const at = process.argv.indexOf("--record");
if (at > 0) fs.writeFileSync(process.argv[at + 1], JSON.stringify(self));
const target = process.argv.indexOf("--target");
if (target > 0) fs.writeFileSync(process.argv[target + 1], "the job's output");
process.stdout.write(JSON.stringify(self) + "\\n");
process.stderr.write("to stderr\\n");
// --hang: alive until killed, but never longer than 25 s, whatever the test did.
if (process.argv.includes("--hang")) { setInterval(() => {}, 1000); setTimeout(() => process.exit(9), 25_000); } else process.exit(7);
`);
    return f;
  }
  const dead = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } };

  test("started without --stack-size: replaced in place (same PID) with --stack-size=8192; stdout, stderr and the exit code are the tool's", () => {
    const tool = scratchTool();
    const r = spawnSync(process.execPath, [tool, "a", "--b"], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    expect(r.status).toBe(7);
    const self = JSON.parse(r.stdout);
    expect(self).toEqual({ pid: r.pid, execArgv: ["--stack-size=8192"], argv: ["a", "--b"], r: "present" });
    expect(r.stdout.split("\n").filter(Boolean)).toHaveLength(1);
    expect(r.stderr).toBe("to stderr\n");
  });

  test("an explicit --stack-size of any size is respected (no re-exec)", () => {
    const tool = scratchTool();
    const r = spawnSync(process.execPath, ["--stack-size=2000", tool], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    expect(r.status).toBe(7);
    expect(JSON.parse(r.stdout)).toEqual({ pid: r.pid, execArgv: ["--stack-size=2000"], argv: [], r: "present" });
    expect(ensureStackSize("vitest-worker", 8192, { ...process, execArgv: ["--stack_size=50"] } as NodeJS.Process)).toBe("present");
  });

  test("a SIGKILL of the PID the parent spawned kills the re-exec'd tool: nothing is orphaned (gate's timeout, bake-snapshot's reap)", async () => {
    const tool = scratchTool();
    const child = spawn(process.execPath, [tool, "--hang"], { stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_c, sig) => resolve(sig)));
    let timer: NodeJS.Timeout | undefined;
    try {
      const line = await Promise.race([
        new Promise<string>((resolve) => { let b = ""; child.stdout.on("data", (d) => { b += d; if (b.includes("\n")) resolve(b); }); }),
        new Promise<string>((_, reject) => { timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("no first line from the --hang tool in 10 s")); }, 10_000); }),
      ]);
      const self = JSON.parse(line);
      expect([self.pid, self.execArgv]).toEqual([child.pid, ["--stack-size=8192"]]);
      child.kill("SIGKILL");
      expect(await exited).toBe("SIGKILL");
      expect(dead(self.pid)).toBe(true);
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL"); // harmless when it is already dead
    }
    // spawnSync's timeout path, as a supervisor that runs node-runner without the flag times it out
    const record = path.join(path.dirname(tool), "sync.json");
    const r = spawnSync(process.execPath, [tool, "--hang", "--record", record], { timeout: 3000, killSignal: "SIGKILL", encoding: "utf8" });
    expect(r.signal).toBe("SIGKILL");
    const synced = JSON.parse(fs.readFileSync(record, "utf8"));
    expect([synced.pid, synced.execArgv]).toEqual([r.pid, ["--stack-size=8192"]]);
    expect(dead(synced.pid)).toBe(true);
  });

  test("under supervised-run (which starts its runner with --stack-size=8192): no re-exec, the verdict line, exit 0, the runner reaped", () => {
    const tool = scratchTool();
    const dir = path.dirname(tool);
    const record = path.join(dir, "runner.json");
    const target = path.join(dir, "out.olean");
    const r = spawnSync(process.execPath, [path.join(root, "pipeline/snapshot/supervised-run.mjs"), "--target", target, "--quiet-ms", "300", "--stable-ms", "300", "--give-up-ms", "20000",
      "--runner", tool, "--", "--hang", "--record", record, "--target", target], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines.at(-1)).toMatch(marker("supervised-run", "verdict"));
    expect(lines.at(-1)).toMatch(marker("supervised-run", "done-reaped"));
    const runner = JSON.parse(fs.readFileSync(record, "utf8"));
    expect(runner.execArgv).toEqual(["--stack-size=8192"]);
    expect(dead(runner.pid)).toBe(true);
  });
});

describe("no tracked file points at another project's checkout", () => {
  test("the sibling codex checkout is named only by the two provenance notes, never as a path a tool could resolve", () => {
    const needle = ["wasm64", "lean", "codex"].join("-");
    let hits: string[] = [];
    try { hits = execFileSync("git", ["grep", "-l", "-F", needle], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean); } catch { hits = []; }
    // docs/history/UPSTREAM-NOTES.md: the provenance record; lean.worker.js: its Apache-2.0 attribution comment.
    expect(hits.sort()).toEqual(["docs/history/UPSTREAM-NOTES.md", "public/workers/lean.worker.js"]);
    for (const f of hits) {
      const text = fs.readFileSync(path.join(root, f), "utf8");
      expect(text, f).not.toMatch(new RegExp(`\\.\\./${needle}|${needle}/experiments`));
    }
    expect(fs.readFileSync(path.join(root, "public/workers/lean.worker.js"), "utf8").split(needle)).toHaveLength(2);
  });
});
