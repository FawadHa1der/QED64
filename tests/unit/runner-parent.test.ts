// node-runner's --exit-with-parent and --parent-pid (the kernel runner's behaviour, ported as behaviour,
// not imported: architecture review D4 a, P4 deferred A, R9a's node-runner batch; HARDENING #83's
// residual). The one-shot CLI never exits by itself (patches 0020/0031), so a runner whose starter is
// gone must exit by itself, and a --parent-pid that is not a pid, or not the runner's parent, is refused
// before anything is created. The first three cases are the kernel's js/test/runner-parent.test.mjs, run
// against QED64's node-runner.mjs, whose refusals say `node-runner: …` instead of the reserved `error:`
// line start. Then what the flag is for here: a SIGKILLed bake (no handler runs) no longer orphans QED64's
// own runner, which it starts with --exit-with-parent --parent-pid <its pid>. Last, the runtime's
// LEAN_WASM_* knobs the runner copies into the runtime's environment at preRun, and the host LEAN_PATH it pins.
//
// Safety: no runtime boots. Each runner loads a FAKE bin/lean.js: one marks that it was loaded and then
// never exits (patch 0031's wedge) until its own 30 s timer; one runs preRun as the glue does, prints the
// environment and exits. Every child has a SIGKILL timeout (spawnSync's, or a timer and a finally for the
// async bake), and a runner a test recorded is SIGKILLed in a finally if it is still alive (only the PIDs
// the test recorded).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reservedHit } from "../../pipeline/snapshot/cli.mjs";

const root = path.resolve(__dirname, "../..");
const RUNNER = path.join(root, "pipeline/snapshot/node-runner.mjs");
// What the runner and the bake read from the environment, cleared so the host's values never reach a child.
const CLEARED = [
  "QED64_LEAN_ARTIFACT", "QED64_WORK", "QED64_STAGING", "QED64_RUNNER", "QED64_ALLOW_LEGACY_IMPORTS", "QED64_PROFILE_INIT",
  "LEAN_COMPACTOR_RESERVE", "LEAN_PATH", "LEAN_WASM_PARKED_DEDICATED", "LEAN_WASM_STACK_PROBE_SLOTS", "LEAN_WASM_SYMTAB_TRACE",
];
function childEnv(env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env };
  for (const name of CLEARED) delete base[name];
  return { ...base, ...env };
}

let tmp: string;
beforeAll(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-runner-parent-"))); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const write = (file: string, bytes: string | Buffer) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };
async function waitFor(pred: () => boolean, what: string, ms = 15_000) {
  for (const t0 = Date.now(); !pred();) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
/** A lean.js the runner loads: it writes its pid to `marker` (a temp name, then a rename), then never exits (patch 0031's wedge), whatever the test did, for 30 s. */
const wedgedGlue = (marker: string) => `require("fs").writeFileSync(${JSON.stringify(`${marker}.tmp`)}, String(process.pid));
require("fs").renameSync(${JSON.stringify(`${marker}.tmp`)}, ${JSON.stringify(marker)});
setInterval(() => {}, 1000);
setTimeout(() => process.exit(9), 30_000);
`;

/** An artifact, a lib tree, and a --work path (not created). */
function fixture() {
  const dir = fs.mkdtempSync(path.join(tmp, "fixture-"));
  const art = path.join(dir, "art");
  write(path.join(art, "bin", "lean.wasm"), Buffer.from(`\0asm a fake runtime ${dir}`));
  write(path.join(art, "bin", "lean.js"), "// never loaded by these tests\n");
  const lib = path.join(dir, "lib");
  fs.mkdirSync(lib);
  return { dir, art, lib, work: path.join(dir, "work") };
}
/** Every path under `dir` with its size (directories too), so a refusal that touched the filesystem shows. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(`${path.relative(dir, p)} ${e.isDirectory() ? "dir" : fs.lstatSync(p).size}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}
/** A script that starts the runner with `flags` (its own pid as `$PID`), records the runner's pid, then does `then` and SIGKILLs itself. */
function parentScript(f: ReturnType<typeof fixture>, flags: string[], then: string) {
  const file = path.join(f.dir, "parent.mjs");
  fs.writeFileSync(file, `import { spawn } from "node:child_process";
import fs from "node:fs";
const flags = ${JSON.stringify(flags)}.map((x) => (x === "$PID" ? String(process.pid) : x));
const c = spawn(process.execPath, ["--stack-size=8192", ${JSON.stringify(RUNNER)}, ...flags,
  "--artifact", ${JSON.stringify(f.art)}, "--lib", ${JSON.stringify(f.lib)}, "--work", ${JSON.stringify(f.work)}, "--", "/work/x.lean"], { stdio: "ignore", detached: false });
fs.writeFileSync(${JSON.stringify(path.join(f.dir, "runner.pid"))}, String(c.pid));
${then}
process.kill(process.pid, "SIGKILL");
`);
  return file;
}

describe("node-runner --exit-with-parent (the kernel's runner-parent cases)", () => {
  test("a runner whose parent is SIGKILLed while the runtime runs exits by itself", async () => {
    const f = fixture();
    const loaded = path.join(f.dir, "lean-js-loaded");
    fs.writeFileSync(path.join(f.art, "bin", "lean.js"), wedgedGlue(loaded));
    // The parent waits until the runtime runs: only the parent watch can end the runner then.
    const script = parentScript(f, ["--exit-with-parent"], `for (const t0 = Date.now(); !fs.existsSync(${JSON.stringify(loaded)});) {
  if (Date.now() - t0 > 15_000) process.exit(7);
  await new Promise((r) => setTimeout(r, 20));
}`);
    const r = spawnSync(process.execPath, [script], { timeout: 30_000, killSignal: "SIGKILL", env: childEnv() });
    expect(r.error).toBeUndefined();
    expect(r.signal, `the parent exited ${r.status} before the runtime was loaded`).toBe("SIGKILL");
    const pid = Number(fs.readFileSync(path.join(f.dir, "runner.pid"), "utf8"));
    try {
      await waitFor(() => !alive(pid), `runner ${pid} to exit with its parent`, 5000);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL"); // only the PID this test recorded
    }
  });

  test("--parent-pid: a parent SIGKILLed before the runner's Node has even started is seen at once", async () => {
    const f = fixture();
    const loaded = path.join(f.dir, "lean-js-loaded");
    fs.writeFileSync(path.join(f.art, "bin", "lean.js"), wedgedGlue(loaded));
    const script = parentScript(f, ["--exit-with-parent", "--parent-pid", "$PID"], "// at once: the runner's Node is still starting");
    const r = spawnSync(process.execPath, [script], { timeout: 30_000, killSignal: "SIGKILL", env: childEnv() });
    expect(r.error).toBeUndefined();
    expect(r.signal).toBe("SIGKILL");
    const pid = Number(fs.readFileSync(path.join(f.dir, "runner.pid"), "utf8"));
    try {
      await waitFor(() => !alive(pid), `runner ${pid} to see its parent gone`, 10_000);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL"); // only the PID this test recorded
    }
    expect(fs.existsSync(loaded), "seen at once: before the runtime was ever loaded").toBe(false);
    expect(fs.existsSync(f.work), "and before --work was created").toBe(false);
  });

  test("--parent-pid: not a pid, or a live process that is not its parent, is exit 2 with one line and nothing created", () => {
    const f = fixture();
    for (const [value, line] of [
      ["abc", 'node-runner: --parent-pid "abc" is not a pid'],
      ["0", 'node-runner: --parent-pid "0" is not a pid'],
      ["99999999999", 'node-runner: --parent-pid "99999999999" is not a pid'],
      ["1", `node-runner: --parent-pid 1 is not this runner's parent (its parent is ${process.pid})`],
    ] as const) {
      const before = tree(f.dir);
      const r = spawnSync(process.execPath, ["--stack-size=8192", RUNNER, "--exit-with-parent", "--parent-pid", value, "--artifact", f.art, "--lib", f.lib, "--work", f.work, "--", "/work/x.lean"], {
        encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: childEnv(),
      });
      expect(r.status, `${value}: ${r.stderr}`).toBe(2);
      expect(r.stderr.trim()).toBe(line);
      expect(reservedHit(r.stderr), value).toBeNull();
      expect(tree(f.dir), value).toEqual(before);
    }
  });

  test("--parent-pid without --exit-with-parent is one WARNING and is ignored", () => {
    const f = fixture();
    const missing = path.join(f.dir, "no-such-artifact");
    const r = spawnSync(process.execPath, ["--stack-size=8192", RUNNER, "--parent-pid", "1", "--artifact", missing, "--work", f.work, "--", "/work/x.lean"], {
      encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: childEnv(),
    });
    expect(r.status).toBe(2); // the artifact check, which comes next
    expect(r.stderr).toBe([
      "node-runner: WARNING — --parent-pid without --exit-with-parent is ignored",
      `error: ${path.join(missing, "bin/lean.js")} not found — pass --artifact or set QED64_LEAN_ARTIFACT`,
      "",
    ].join("\n"));
    expect(fs.existsSync(f.work)).toBe(false);
  });
});

describe("bake-snapshot starts QED64's own runner with --exit-with-parent --parent-pid <its pid>", () => {
  test("a SIGKILLed bake no longer orphans it: the runner sees its parent gone and exits within about 1 s", async () => {
    // A scratch checkout: the bake, QED64's REAL runner at its default path, the path rule and the contract.
    const s = fs.mkdtempSync(path.join(tmp, "checkout-"));
    for (const f of ["pipeline/snapshot/bake-snapshot.mjs", "pipeline/snapshot/node-runner.mjs", "pipeline/toolchain/artifact-paths.mjs", "pipeline/snapshot/cli.mjs", "pipeline/snapshot/nodefs-hardening.mjs", "pipeline/snapshot/region-file.mjs"]) {
      write(path.join(s, f), fs.readFileSync(path.join(root, f)));
    }
    fs.mkdirSync(path.join(s, "tmp"));
    const art = path.join(s, "art/stage1");
    const loaded = path.join(s, "lean-js-loaded");
    write(path.join(art, "bin/lean.wasm"), Buffer.from(`\0asm${path.basename(s)}`));
    write(path.join(art, "bin/lean.js"), wedgedGlue(loaded));
    fs.mkdirSync(path.join(art, "lib/lean"), { recursive: true });
    const work = path.join(s, "w");
    const out = path.join(s, "out");
    const bake = spawn(process.execPath, [path.join(s, "pipeline/snapshot/bake-snapshot.mjs"), "--artifact", art, "--out", out, "--work", work, "--name", "init"], {
      cwd: s, stdio: ["ignore", "pipe", "pipe"], env: childEnv({ TMPDIR: path.join(s, "tmp") }),
    });
    let stderr = "";
    bake.stderr.on("data", (d) => { stderr += d; });
    bake.stdout.resume();
    const closed = new Promise<NodeJS.Signals | null>((resolve) => bake.on("close", (_code, signal) => resolve(signal)));
    const killer = setTimeout(() => bake.kill("SIGKILL"), 25_000);
    let pid = 0;
    try {
      await waitFor(() => fs.existsSync(loaded), "the bake's runner to load lean.js");
      pid = Number(fs.readFileSync(loaded, "utf8"));
      // the lock names the bake and then its runner: this is the bake's runner
      expect(fs.readFileSync(path.join(work, ".bake.lock"), "utf8")).toBe(`${bake.pid}\n${pid}\n`);
      // While the bake lives the runner runs on: two of its 500 ms checks pass.
      await sleep(1200);
      expect(alive(pid), "the runner exited while its bake was alive").toBe(true);
      const t0 = Date.now();
      bake.kill("SIGKILL");
      expect(await closed).toBe("SIGKILL");
      // About 1 s: the next 500 ms check, with room for a loaded host. Without the flag the runner runs on (here until its 30 s timer).
      await waitFor(() => !alive(pid), `runner ${pid} to exit with its bake`, 1500);
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally {
      clearTimeout(killer);
      bake.kill("SIGKILL");
      if (pid && alive(pid)) process.kill(pid, "SIGKILL"); // only the PID this test recorded
    }
    expect(stderr).toBe(""); // no refusal or WARNING from the runner: it knew both flags
    // A SIGKILLed bake still leaves its --work lock (remove it once no bake uses --work), and wrote no index.
    expect(fs.existsSync(path.join(work, ".bake.lock"))).toBe(true);
    expect(fs.existsSync(path.join(out, "index.json"))).toBe(false);
  });
});

describe("node-runner copies the runtime's LEAN_WASM_* knobs into its environment at preRun", () => {
  test("each non-empty one of the kernel runner's three, and no other variable of the prefix", () => {
    const f = fixture();
    // The glue's ENV handling (HARDENING #66): it replaces any ENV of the Module literal, then runs preRun.
    // This one then prints what getenv would read and exits.
    fs.writeFileSync(path.join(f.art, "bin", "lean.js"), `const M = globalThis.Module;
var ENV = {};
M["ENV"] = ENV;
M.NODEFS = { convertNodeCode() {}, stream_ops: { read() {}, write() {} } }; // what hardenNodefs wraps (HARDENING #96)
M.FS = { mkdir() {}, mount() {}, chdir() {} };
for (const fn of [].concat(M.preRun || [])) fn();
process.stdout.write("GETENV " + JSON.stringify(ENV) + "\\n");
process.exit(0);
`);
    const runWith = (env: Record<string, string>) => {
      const r = spawnSync(process.execPath, ["--stack-size=8192", RUNNER, "--artifact", f.art, "--lib", f.lib, "--work", f.work, "--", "/work/x.lean"], {
        encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: childEnv(env),
      });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(r.stdout).toMatch(/^GETENV \{.*\}\n$/);
      return JSON.parse(r.stdout.slice("GETENV ".length)) as Record<string, string>;
    };
    // LEAN_WASM_STD_SURPLUS_EXIT: a knob kernel 0047 removed, never on the list
    expect(runWith({ LEAN_WASM_PARKED_DEDICATED: "4", LEAN_WASM_STACK_PROBE_SLOTS: "0", LEAN_WASM_SYMTAB_TRACE: "miss:Lean.", LEAN_WASM_STD_SURPLUS_EXIT: "1" }))
      .toEqual({ LEAN_PATH: "/lib/lean", LEAN_WASM_PARKED_DEDICATED: "4", LEAN_WASM_STACK_PROBE_SLOTS: "0", LEAN_WASM_SYMTAB_TRACE: "miss:Lean." });
    expect(runWith({ LEAN_WASM_PARKED_DEDICATED: "", LEAN_WASM_SYMTAB_TRACE: "" })).toEqual({ LEAN_PATH: "/lib/lean" });
  });
});

describe("node-runner hardens the NODEFS it mounts (HARDENING #96)", () => {
  test("before its mounts: a 3 GiB write reaches Node as three 1 GiB slices, and an unmapped Node code is EIO", () => {
    const f = fixture();
    // A glue whose NODEFS records each write; after preRun it makes one 3 GiB write and one unmapped-code lookup.
    fs.writeFileSync(path.join(f.art, "bin", "lean.js"), `const M = globalThis.Module;
var ENV = {};
M["ENV"] = ENV;
const calls = [];
M.NODEFS = { convertNodeCode(e) { return { ENOENT: 44 }[e.code]; }, stream_ops: { read() { return 0; }, write(s, b, o, l, p) { calls.push([o, l, p]); return l; } } };
M.FS = { mkdir() {}, mount() {}, chdir() {} };
for (const fn of [].concat(M.preRun || [])) fn();
const wrote = M.NODEFS.stream_ops.write({}, null, 0, 3 * 2 ** 30, 0);
process.stdout.write("NODEFS " + JSON.stringify({ hardened: M.NODEFS.leanHardened === true, wrote, calls, eio: M.NODEFS.convertNodeCode({ code: "ERR_OUT_OF_RANGE" }) }) + "\\n");
process.exit(0);
`);
    const r = spawnSync(process.execPath, ["--stack-size=8192", RUNNER, "--artifact", f.art, "--lib", f.lib, "--work", f.work, "--", "/work/x.lean"], {
      encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: childEnv({}),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("node-runner: Node error code ERR_OUT_OF_RANGE has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)\n");
    expect(r.stdout).toMatch(/^NODEFS \{.*\}\n$/);
    const GiB = 2 ** 30;
    expect(JSON.parse(r.stdout.slice("NODEFS ".length))).toEqual({
      hardened: true, wrote: 3 * GiB, calls: [[0, GiB, 0], [GiB, GiB, GiB], [2 * GiB, GiB, 2 * GiB]], eio: 29,
    });
  });
});

describe("node-runner pins the host LEAN_PATH, which lean_main's Node prologue copies over --lib", () => {
  test("a host LEAN_PATH never reaches the runtime: Lean's LEAN_PATH stays /lib/lean (the old runner gave the host's)", () => {
    const f = fixture();
    // As the real glue does: preRun, then lean_main's Node prologue (an EM_ASM that runs after preRun) copies
    // process.env.LEAN_PATH, when set, over the wasm environment. This one prints the result and exits.
    fs.writeFileSync(path.join(f.art, "bin", "lean.js"), `const M = globalThis.Module;
var ENV = {};
M["ENV"] = ENV;
M.NODEFS = { convertNodeCode() {}, stream_ops: { read() {}, write() {} } }; // what hardenNodefs wraps (HARDENING #96)
M.FS = { mkdir() {}, mount() {}, chdir() {} };
for (const fn of [].concat(M.preRun || [])) fn();
var lean_path = process.env["LEAN_PATH"]; if (lean_path) ENV["LEAN_PATH"] = lean_path;
process.stdout.write("LEAN_PATH " + ENV["LEAN_PATH"] + "\\n");
process.exit(0);
`);
    for (const env of [{ LEAN_PATH: "/host/another/toolchain/lib/lean" }, {}] as Record<string, string>[]) {
      const r = spawnSync(process.execPath, ["--stack-size=8192", RUNNER, "--artifact", f.art, "--lib", f.lib, "--work", f.work, "--", "/work/x.lean"], {
        encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: childEnv(env),
      });
      expect([r.status, r.stderr, r.stdout], JSON.stringify(env)).toEqual([0, "", "LEAN_PATH /lib/lean\n"]);
    }
  });
});
