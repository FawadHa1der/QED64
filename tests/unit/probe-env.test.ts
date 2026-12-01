// snapshot-probe's runtime environment (HARDENING #66). The Emscripten glue does `var ENV={}` and
// then `Module["ENV"]=ENV`, replacing any ENV key of the Module literal, so only an assignment made
// at preRun reaches getenv. The probe passed its ENV in the literal: QED64_PROFILE_INIT never
// reached the runtime, and LEAN_PATH only seemed set because the sysroot gives the same root.
//
// Safety: no real runtime. The artifact is a FAKE whose bin/lean.js does what the real glue does
// with ENV (replaces it, then runs preRun), prints the environment getenv would read, and then
// answers the exports the probe calls with a passing compile. Every child has a SIGKILL timeout.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(__dirname, "../..");
const probe = path.join(root, "pipeline/snapshot/snapshot-probe.mjs");

// The two FS shapes: emsdk 6.0.5 reaches NODEFS through FS.filesystems; emsdk 6.0.13 removed it
// (emscripten#27940), and a runtime linked with NODEFS in EXPORTED_RUNTIME_METHODS has Module.NODEFS.
// mount() prints which one the probe passed.
// It also prints whether that NODEFS was hardened before the mount (HARDENING #96: its leanHardened marker).
const MOUNT_LOG = `mount(fs) { process.stdout.write("MOUNT " + (fs && fs.via) + " " + (fs && fs.leanHardened === true) + "\\n"); }`;
// Each NODEFS has the members hardenNodefs wraps (HARDENING #96), as the real glues do.
const NODEFS_MEMBERS = "convertNodeCode() {}, stream_ops: { read() {}, write() {} }";
const FS_6_0_5 = `M.FS = { filesystems: { NODEFS: { via: "FS.filesystems", ${NODEFS_MEMBERS} } }, mkdir() {}, ${MOUNT_LOG}, chdir() {} };`;
const FS_7 = `M.NODEFS = { via: "Module.NODEFS", ${NODEFS_MEMBERS} }; M.FS = { mkdir() {}, ${MOUNT_LOG}, chdir() {} };`;

const fakeGlue = (fsShape: string) => `// fake lean.js: the real glue's ENV handling, then a passing compile; no wasm
const M = globalThis.Module;
var ENV = {};
M["ENV"] = ENV; // as the real glue: whatever ENV the literal carried is gone
${fsShape}
for (const f of [].concat(M.preRun || [])) f();
process.stdout.write("GETENV " + JSON.stringify(ENV) + "\\n");
Object.assign(M, {
  getValue: (p, t) => (t === "i64" ? 1n : 0),
  stringToNewUTF8: () => 8, _lean_mk_string: () => 16, _free() {}, _malloc: () => 64,
  _lean_initialize_runtime_module() {}, _lean_initialize() {}, _lean_io_mark_end_initialization() {},
  _lean_init_search_path: () => 32,
  _lean_wasm_load_snapshot: () => 48,
  _lean_wasm_compile: () => { M.print('{"severity":"information","pos":{"line":1,"column":0},"data":"1 : Nat"}'); return 48; },
});
M.onRuntimeInitialized();
`;

let tmp: string;
let art: string;
let art7: string;
let lib: string;
let snap: string;
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-probe-env-")));
  art = path.join(tmp, "artifact");
  fs.mkdirSync(path.join(art, "bin"), { recursive: true });
  fs.writeFileSync(path.join(art, "bin/lean.js"), fakeGlue(FS_6_0_5));
  art7 = path.join(tmp, "artifact-7");
  fs.mkdirSync(path.join(art7, "bin"), { recursive: true });
  fs.writeFileSync(path.join(art7, "bin/lean.js"), fakeGlue(FS_7));
  lib = path.join(tmp, "lib");
  fs.mkdirSync(lib);
  snap = path.join(tmp, "probe-input.snap");
  fs.writeFileSync(snap, "not a real snapshot");
});
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function probeEnv(extra: Record<string, string>, artifact = art) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !["QED64_LEAN_ARTIFACT", "QED64_LIB_TREE", "QED64_PROFILE_INIT", "NODE_OPTIONS"].includes(k)) env[k] = v;
  const r = spawnSync(process.execPath, ["--stack-size=8192", probe, "--snap", snap, "--probe", "#check 1", "--artifact", artifact, "--lib", lib, "--watchdog-ms", "0"], {
    cwd: tmp, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { ...env, TMPDIR: tmp, ...extra },
  });
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("GETENV "));
  const mounts = (r.stdout ?? "").split("\n").filter((l) => l.startsWith("MOUNT ")).map((l) => l.slice("MOUNT ".length));
  return { status: r.status, out: `${r.stdout}${r.stderr}`, env: line ? JSON.parse(line.slice("GETENV ".length)) : null, mounts };
}

describe("snapshot-probe: the runtime environment is set at preRun, where getenv reads it", () => {
  test("LEAN_PATH reaches the runtime; QED64_PROFILE_INIT does when set, and only then", () => {
    const plain = probeEnv({});
    expect(plain.env, plain.out).toEqual({ LEAN_PATH: "/lib/lean" });
    expect(plain.status, plain.out).toBe(0);
    const profiled = probeEnv({ QED64_PROFILE_INIT: "1" });
    expect(profiled.env, profiled.out).toEqual({ LEAN_PATH: "/lib/lean", QED64_PROFILE_INIT: "1" });
    expect(profiled.status, profiled.out).toBe(0);
  });
});

describe("snapshot-probe: NODEFS from either glue (emscripten#27940)", () => {
  test("emsdk 6.0.5 mounts FS.filesystems.NODEFS; a glue without FS.filesystems mounts Module.NODEFS; either is hardened first (HARDENING #96)", () => {
    const old = probeEnv({});
    expect(old.status, old.out).toBe(0);
    expect(old.mounts.length, old.out).toBeGreaterThan(0);
    expect(new Set(old.mounts), old.out).toEqual(new Set(["FS.filesystems true"]));
    const next = probeEnv({}, art7);
    expect(next.status, next.out).toBe(0);
    expect(next.mounts.length, next.out).toBeGreaterThan(0);
    expect(new Set(next.mounts), next.out).toEqual(new Set(["Module.NODEFS true"]));
    expect(next.env, next.out).toEqual({ LEAN_PATH: "/lib/lean" });
  });
});
