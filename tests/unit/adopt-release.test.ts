// pipeline/release/adopt-release.sh --dry-run (plan step B2a), run for real
// against FAKES: a hand-written release dir (release.json with a valid
// self-digest, releaseDigest = sha256(JSON.stringify(rest, null, 2))), a tools
// dir whose cli.mjs only records its argv, a fake served tree
// (QED64_PUBLIC_DIR), a fake served base tree (QED64_BASE_TREE) and an
// isolated --public. Nothing here fetches, unpacks,
// bakes or boots a runtime; a dry run calls the package for --version only.
// Plus adopt-helper.mjs's tree digest and base-tree.json, the committed
// umbrella (embedding/umbrella, review D9) and the mathlib bake's --roots
// (lib/snapshots.ts's shared list, review D10).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TREE_DIGEST_RULE, releaseDigest, treeDigest } from "../../pipeline/release/adopt-helper.mjs";
import { LEGACY_UMBRELLA_ROOTS } from "../../lib/snapshots";

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "pipeline/release/adopt-release.sh");
const helper = path.join(root, "pipeline/release/adopt-helper.mjs");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const SERVED_ID = "wasm64-00000000000000aa";
const NEW_ID = "wasm64-0123456789abcdef";
const RAW = { "lean-core": sha("core"), "mathlib-essential": sha("essential"), "lean-lib": sha("lean-lib") };
const ID = "lean-v9.9.9-abc1234";
const ROOTS = LEGACY_UMBRELLA_ROOTS.join(","); // what the mathlib bake declares (D10)

let tmp: string;
let tools: string;
let served: string;
let pub: string;
let umbrella: string;
let baseTree: string;
let baseTreeLegacy: string;
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-adopt-")));
  tools = path.join(tmp, "tools");
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, "package.json"), JSON.stringify({ name: "lean4-wasm64", version: "0.0.0-fake", type: "module" }));
  fs.writeFileSync(path.join(tools, "cli.mjs"), [
    'import fs from "node:fs";',
    `fs.appendFileSync(${JSON.stringify(path.join(tools, "argv.log"))}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
    'if (process.argv[2] === "--version") console.log("0.0.0-fake");',
    // the gate's usage text, which --gate reads for the R10 flags (FAKE_GATE_USAGE: an older gate's, without them)
    'if (process.argv[2] === "gate" && process.argv[3] === "--help") console.log(process.env.FAKE_GATE_USAGE ?? "usage: gate.mjs --artifact <dir> [--mathlib-lib <olean tree>] [--resident-probe <resident-probe.mjs> [--resident-snap-dir <dir>]]");',
    // FAKE_FETCH_FAIL: every fetch fails the way fetch-release.mjs does (one stderr line, exit 1), before writing
    'if (process.argv[2] === "fetch" && process.env.FAKE_FETCH_FAIL) { console.error(process.env.FAKE_FETCH_FAIL); process.exit(1); }',
    // FAKE_FETCH_RECORD: a fetch writes this record where the package would, under --out
    'if (process.argv[2] === "fetch" && process.env.FAKE_FETCH_RECORD) { const out = process.argv[process.argv.indexOf("--out") + 1]; fs.mkdirSync(out, { recursive: true }); fs.copyFileSync(process.env.FAKE_FETCH_RECORD, `${out}/release.json`); }',
    "",
  ].join("\n"));
  // The served tree adopt-release compares against (QED64's public/, here a fake).
  served = path.join(tmp, "served");
  fs.mkdirSync(path.join(served, "runtime"), { recursive: true });
  fs.mkdirSync(path.join(served, "profiles"), { recursive: true });
  fs.writeFileSync(path.join(served, "runtime/runtime-manifest.json"), JSON.stringify({ buildId: SERVED_ID }));
  fs.writeFileSync(path.join(served, "profiles/index.json"), JSON.stringify({
    schema: "qed64.profile-index/v1",
    profiles: [{ id: "core", manifest: "/profiles/lean-core.manifest.json" }, { id: "essential", manifest: "/profiles/mathlib-essential.manifest.json" }],
  }));
  for (const id of ["lean-core", "mathlib-essential"] as const) {
    fs.writeFileSync(path.join(served, `profiles/${id}.manifest.json`), JSON.stringify({ content: { pack: { digest: `sha256:${RAW[id]}` } } }));
  }
  // The isolated served tree, filled: the three mutable manifests and every profile manifest the index lists.
  pub = path.join(tmp, "public-isolated");
  for (const f of ["runtime/runtime-manifest.json", "snapshots/index.json", "profiles/lean-core.manifest.json", "profiles/mathlib-essential.manifest.json"]) {
    fs.mkdirSync(path.dirname(path.join(pub, f)), { recursive: true });
    fs.writeFileSync(path.join(pub, f), "{}");
  }
  fs.copyFileSync(path.join(served, "profiles/index.json"), path.join(pub, "profiles/index.json"));
  umbrella = path.join(tmp, "umbrella");
  fs.mkdirSync(path.join(umbrella, "QED64"), { recursive: true });
  fs.writeFileSync(path.join(umbrella, "QED64/Essential.olean"), "olean");
  fs.writeFileSync(path.join(umbrella, "QED64/Essential.olean.server"), "server");
  // The served base trees a reused --umbrella is checked against (R6a): the split fixture's two files, and a legacy one.
  const olean = { path: "QED64/Essential.olean", sha256: sha("olean"), bytes: 5 };
  baseTree = path.join(tmp, "base-tree.json");
  fs.writeFileSync(baseTree, JSON.stringify({ schema: "qed64.base-tree/v1", umbrella: [olean, { path: "QED64/Essential.olean.server", sha256: sha("server"), bytes: 6 }] }));
  baseTreeLegacy = path.join(tmp, "base-tree-legacy.json");
  fs.writeFileSync(baseTreeLegacy, JSON.stringify({ schema: "qed64.base-tree/v1", umbrella: [olean] }));
});
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

type Release = Record<string, unknown> & { digest?: string };
/** A release dir holding only release.json, self-digested unless `digest` is given. */
function fakeRelease(name: string, edit: (r: Release) => void = () => {}, digest?: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const r: Release = {
    schema: "lean4-wasm64.release/v1",
    id: ID,
    lean: { version: "9.9.9" },
    kernel: { commit: "ab".repeat(20), patch: "0036" },
    runtime: { buildId: NEW_ID, files: { "lean.wasm": { bytes: 42 } } },
    packs: Object.entries(RAW).map(([id, raw]) => ({ id, release: `${id}-9.9.9`, rawSha256: raw, rawBytes: 1 })),
    tools: { version: "9.9.9-abc1234" },
  };
  edit(r);
  delete r.digest;
  const record = { ...r, digest: digest ?? releaseDigest(r) };
  fs.writeFileSync(path.join(dir, "release.json"), `${JSON.stringify(record, null, 2)}\n`);
  return { dir, digest: record.digest as string };
}

/** Every file under `dir` with its digest: "nothing was written". */
function state(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = e.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : sha(fs.readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

function adopt(args: string[], env: Record<string, string> = {}) {
  const base: Record<string, string | undefined> = { ...process.env, QED64_PUBLIC_DIR: served, QED64_BASE_TREE: baseTree };
  delete base.LEAN4_WASM64_DIR;
  fs.rmSync(path.join(tools, "argv.log"), { force: true });
  const r = spawnSync("bash", [script, ...args], { cwd: root, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { ...base, ...env } });
  const log = fs.existsSync(path.join(tools, "argv.log")) ? fs.readFileSync(path.join(tools, "argv.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", errLines: (r.stderr ?? "").split("\n").filter(Boolean), calls: log };
}
const valid = (rel: { dir: string; digest: string }, extra: string[] = []) =>
  ["--id", ID, "--digest", rel.digest, "--from-dir", rel.dir, "--public", pub, "--tools", tools, "--umbrella", umbrella, "--dry-run", ...extra];
/** A refusal: exit 2, exactly one stderr line, nothing on stdout, the package never ran. */
function refused(r: ReturnType<typeof adopt>, re: RegExp) {
  expect(r.errLines, r.stderr).toHaveLength(1);
  expect(r.errLines[0]).toMatch(/^adopt-release: /);
  expect(r.errLines[0]).toMatch(re);
  expect(r.status).toBe(2);
  expect(r.stdout).toBe("");
  expect(r.calls.filter((c) => c[0] !== "--version")).toEqual([]);
}
// R10: the gate runs below the bakes, so its covered cell runs on the raw snapshots just baked
const STEPS = ["fetch", "verify", "checks", "artifact-lib", "base-trees", "umbrella", "base-tree", "bake-init", "bake-mathlib", "gate",
  "stage-runtime", "stage-profiles", "pairing", "promote", "next"];
const stepNames = (stdout: string) => stdout.split("\n").map((l) => /^ {2}([a-z][a-z-]+) {2,}/.exec(l)?.[1]).filter((s): s is string => !!s && !["work", "staging", "public", "disk"].includes(s));

describe("adopt-release.sh --dry-run", () => {
  test("a valid runtime-only release: the plan names exactly the steps, the package runs only for --version and the gate's usage, nothing is written", () => {
    const rel = fakeRelease("rel-ok");
    const before = state(tmp);
    const r = adopt(valid(rel, ["--fat-tree", "--gate"]));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.trimEnd().split("\n").at(-1)).toBe("DRY RUN — inputs valid, nothing was fetched or written");
    expect(stepNames(r.stdout)).toEqual(STEPS);
    expect(r.calls).toEqual([["--version"], ["gate", "--help"]]);
    const plan = r.stdout;
    expect(plan).toMatch(new RegExp(`^plan for ${ID}: runtime ${NEW_ID}, Lean 9\\.9\\.9, kernel ${"ab".repeat(20)} \\(patch 0036, floor 0032\\), runtime-only; lean4-wasm64 0\\.0\\.0-fake at ${tools}$`, "m"));
    const W = path.join(root, "work/adopt", ID);
    // the exact package commands
    expect(plan).toContain(`node ${tools}/cli.mjs fetch --from ${rel.dir} --out ${W}/release --only runtime-chunks,lean-lib,lean-core,mathlib-essential --id ${ID} --digest ${rel.digest}`);
    expect(plan).toContain(`node ${tools}/cli.mjs fetch --from ${rel.dir} --out ${W}/artifact --only runtime --id ${ID} --digest ${rel.digest}`);
    expect(plan).toContain(`node ${tools}/cli.mjs verify --release ${rel.dir} --skip-packs`);
    expect(plan).toContain(`node ${tools}/cli.mjs unpack --manifest ${W}/release/profiles/lean-lib.manifest.json --out ${W}/artifact/lib/lean`);
    expect(plan).toContain(`node ${tools}/cli.mjs unpack --slim --manifest ${W}/release/profiles/lean-lib.manifest.json --out ${W}/core-lib-slim`);
    expect(plan).toContain(`node ${tools}/cli.mjs unpack --manifest ${W}/release/profiles/{lean-core,mathlib-essential}.manifest.json --out ${W}/lib-tree`);
    expect(plan).toContain(`reuse cp ${umbrella}/QED64/Essential.olean{,.server} → ${W}/lib-tree-slim/QED64/ ${W}/lib-tree/QED64/  (+ Essential.olean.private into lib-tree: ABSENT in the source)`);
    expect(plan).toContain(`node ${tools}/cli.mjs gate --artifact ${W}/artifact --mathlib-lib ${W}/lib-tree-slim --resident-probe ${root}/pipeline/snapshot/resident-probe.mjs --resident-snap-dir ${W}/snapshot > ${W}/logs/gate.log`);
    const staging = path.join(root, "work/staging", NEW_ID);
    expect(plan).toContain(`node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact ${W}/artifact --work ${W}/snapshot --out ${staging}/snapshots --name init --lib ${W}/core-lib-slim --reserve 1073741824`);
    expect(plan).toContain(`--name mathlib --lib ${W}/lib-tree-slim --reserve 3221225472 --probe 'import QED64.Essential' --roots ${ROOTS}  (a 'bake-snapshot: verdict' line in either bake log fails the adoption: the D6 notice)\n`);
    expect(plan).toMatch(/stage-profiles +none: the served packs stay/);
    expect(plan).toContain(`node pipeline/release/promote-staging.mjs --staging ${staging} --public ${pub} --dry-run`);
    expect(plan).toContain(`node pipeline/release/verify-release.mjs --public ${pub}; cmp ${pub}/runtime/runtime-manifest.json ${W}/release/runtime/runtime-manifest.json`);
    // nothing written: not the fixtures, not this checkout's work/
    expect(state(tmp)).toEqual({ ...before, "tools/argv.log": expect.any(String) });
    expect(fs.existsSync(W)).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
  });

  test("--gate with a gate that does not list the R10 flags refuses before anything runs: an older one would ignore them and pass", () => {
    const rel = fakeRelease("rel-old-gate");
    const r = adopt(valid(rel, ["--gate"]), { FAKE_GATE_USAGE: "usage: gate.mjs --artifact <dir> [--baseline-exports <lean.wasm or name list>]" });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.errLines, r.stderr).toHaveLength(1);
    expect(r.errLines[0]).toMatch(/^adopt-release: --gate needs a gate that runs the R10 cells \(--mathlib-lib, --resident-probe, --resident-snap-dir\); lean4-wasm64 0\.0\.0-fake's gate does not list them and would pass without them: install the release's own tgz .*lean4-wasm64-9\.9\.9-abc1234\.tgz/);
    expect(r.calls).toEqual([["--version"], ["gate", "--help"]]);
    // without --gate the gate is not asked
    expect(adopt(valid(rel), { FAKE_GATE_USAGE: "usage: gate.mjs --artifact <dir>" }).calls).toEqual([["--version"]]);
  });

  test("--init-lib lean-core bakes init from lean-core; no --gate says so; --keep and --allow-served change no step", () => {
    const rel = fakeRelease("rel-init");
    const r = adopt(valid(rel, ["--init-lib", "lean-core", "--keep"]));
    expect(r.status, r.stderr).toBe(0);
    expect(stepNames(r.stdout)).toEqual(STEPS);
    expect(r.stdout).toMatch(/unpack --slim --manifest \S+\/lean-core\.manifest\.json --out \S+\/core-lib-slim/);
    expect(r.stdout).toMatch(/ {2}gate +skipped \(no --gate/);
    expect(r.stdout).not.toMatch(/\/lib-tree\b(?!-slim)/);
    refused(adopt(valid(rel, ["--init-lib", "lean-game"])), /--init-lib is lean-lib or lean-core, not lean-game/);
  });

  test("a missing --digest, a malformed one and a mismatch refuse; so does a record edited after it was cut", () => {
    const rel = fakeRelease("rel-pin");
    const args = valid(rel);
    refused(adopt(args.filter((a, i) => a !== "--digest" && args[i - 1] !== "--digest")), /--digest sha256:<64 hex> is required/);
    refused(adopt(args.map((a) => (a === rel.digest ? "sha256:abc" : a))), /--digest sha256:abc is not sha256:<64 lowercase hex>/);
    refused(adopt(args.map((a) => (a === rel.digest ? `sha256:${"0".repeat(64)}` : a))), new RegExp(`release\\.json digest is ${rel.digest}, --digest pins sha256:0{64}`));
    refused(adopt(args.map((a) => (a === ID ? "lean-v9.9.9-fff0000" : a))), /the release is lean-v9\.9\.9-abc1234, --id says lean-v9\.9\.9-fff0000/);
    const edited = fakeRelease("rel-edited", () => {}, `sha256:${"1".repeat(64)}`);
    refused(adopt(valid(edited).map((a) => (a === edited.digest ? `sha256:${"1".repeat(64)}` : a))), /release\.json's digest sha256:1{64} is not its own content's/);
    refused(adopt(valid(rel).filter((a) => a !== "--from-dir" && a !== rel.dir)), /--from <release URL> or --from-dir <release dir> is required/);
  });

  test("a kernel patch below embedding/closure.json runtime.minKernelPatch refuses (NNNN, then an optional suffix)", () => {
    const floor = JSON.parse(fs.readFileSync(path.join(root, "embedding/closure.json"), "utf8")).runtime.minKernelPatch as string;
    expect(floor).toBe("0032");
    for (const patch of ["0031", "0031z"]) {
      const rel = fakeRelease(`rel-floor-${patch}`, (r) => { (r.kernel as { patch: string }).patch = patch; });
      refused(adopt(valid(rel)), new RegExp(`kernel\\.patch ${patch} is below embedding/closure\\.json runtime\\.minKernelPatch 0032`));
    }
    for (const patch of ["0032", "0032a", "0100"]) {
      const rel = fakeRelease(`rel-floor-${patch}`, (r) => { (r.kernel as { patch: string }).patch = patch; });
      expect(adopt(valid(rel)).status, patch).toBe(0);
    }
  });

  test("the already-served runtime refuses unless --allow-served (a rehearsal into an isolated tree)", () => {
    const rel = fakeRelease("rel-served", (r) => { (r.runtime as { buildId: string }).buildId = SERVED_ID; });
    refused(adopt(valid(rel)), new RegExp(`the release's runtime ${SERVED_ID} IS the served runtime \\(${served}/runtime/runtime-manifest\\.json\\) — nothing to adopt; a rehearsal passes --allow-served`));
    const ok = adopt(valid(rel, ["--allow-served"]));
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/runtime not the served one \(--allow-served: a rehearsal\)/);
  });

  test("--public = this checkout's public/ (by any spelling) refuses; so does main's", () => {
    const rel = fakeRelease("rel-public");
    const withPublic = (p: string) => valid(rel).map((a) => (a === pub ? p : a));
    refused(adopt(withPublic(path.join(root, "public"))), /inside .*\/public — adopt into an ISOLATED served tree, never a checkout's public\//);
    refused(adopt(withPublic(path.join(root, "public/runtime/.."))), /never a checkout's public\//);
    const link = path.join(tmp, "link-to-public");
    fs.symlinkSync(path.join(root, "public"), link);
    refused(adopt(withPublic(link)), /resolves to .*\/public, inside/);
    const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).stdout.trim();
    const mainPublic = path.join(path.dirname(common), "public");
    if (fs.existsSync(mainPublic)) refused(adopt(withPublic(mainPublic)), /never a checkout's public\//);
    refused(adopt(withPublic(path.join(tmp, "nope"))), /is not a directory — fill an isolated served tree first/);
    const empty = path.join(tmp, "public-empty");
    fs.mkdirSync(empty);
    refused(adopt(withPublic(empty)), /has no runtime\/runtime-manifest\.json — fill the isolated tree first/);
    // only the three mutable manifests: promote-staging's re-point would refuse it after the bakes, so the precheck does now
    const thin = path.join(tmp, "public-thin");
    fs.cpSync(pub, thin, { recursive: true });
    fs.rmSync(path.join(thin, "profiles/mathlib-essential.manifest.json"));
    refused(adopt(withPublic(thin)), /lists profile essential but has no profiles\/mathlib-essential\.manifest\.json — fill the isolated tree first/);
    fs.writeFileSync(path.join(thin, "profiles/index.json"), "{}");
    refused(adopt(withPublic(thin)), /profiles\/index\.json is not qed64\.profile-index\/v1 — fill the isolated tree first/);
    // the release dir is never written: a --public inside it refuses
    fs.mkdirSync(path.join(rel.dir, "pub"));
    refused(adopt(withPublic(path.join(rel.dir, "pub"))), new RegExp(`inside ${rel.dir}`));
  });

  test("a --public holding a symlink that leaves the tree refuses (this worktree's public/runtime/chunks is one); an inner one is fine", () => {
    const rel = fakeRelease("rel-escape");
    const p = path.join(tmp, "public-escape");
    fs.cpSync(pub, p, { recursive: true });
    fs.mkdirSync(path.join(tmp, "elsewhere"));
    fs.symlinkSync(path.join(tmp, "elsewhere"), path.join(p, "runtime/chunks"));
    refused(adopt(valid(rel).map((a) => (a === pub ? p : a))), /holds 1 symlink\(s\) leaving the tree \(first: runtime\/chunks -> .*\/elsewhere\) — a promote would write through them/);
    const inner = path.join(tmp, "public-inner");
    fs.cpSync(pub, inner, { recursive: true });
    fs.mkdirSync(path.join(inner, "runtime/chunks-real"));
    fs.symlinkSync("chunks-real", path.join(inner, "runtime/chunks"));
    expect(adopt(valid(rel).map((a) => (a === pub ? inner : a))).status).toBe(0);
  });

  test("the umbrella mode follows the record: runtime-only reuses (--umbrella, by default embedding/umbrella), changed packs rebuild and stage the packs", () => {
    const rel = fakeRelease("rel-umbrella");
    const noUmbrella = valid(rel).filter((a) => a !== "--umbrella" && a !== umbrella);
    // No --umbrella: the committed copy of the served umbrella (D9), checked against the real embedding/base-tree.json
    // (an empty QED64_BASE_TREE is the default). It is one legacy .olean, so nothing is paired with it.
    const dflt = adopt(noUmbrella, { QED64_BASE_TREE: "" });
    expect(dflt.status, dflt.stderr).toBe(0);
    expect(dflt.stdout).toContain(`reuse cp ${root}/embedding/umbrella/QED64/Essential.olean → ${path.join(root, "work/adopt", ID)}/lib-tree-slim/QED64/`);
    // Against the fake split base tree the default is checked like any other --umbrella.
    refused(adopt(noUmbrella), /--umbrella .*\/embedding\/umbrella holds QED64\/Essential\.olean, .* names QED64\/Essential\.olean \+ QED64\/Essential\.olean\.server/);
    refused(adopt([...noUmbrella, "--rebuild-umbrella"]), /pass --umbrella <dir>, not --rebuild-umbrella/);
    refused(adopt([...noUmbrella, "--umbrella", path.join(tmp, "tools")]), /--umbrella .* has no QED64\/Essential\.olean/);
    // A legacy umbrella is the one .olean (HARDENING #79): reused as it is, nothing to pair it with.
    const legacy = path.join(tmp, "umbrella-legacy");
    fs.mkdirSync(path.join(legacy, "QED64"), { recursive: true });
    fs.writeFileSync(path.join(legacy, "QED64/Essential.olean"), "olean");
    const one = adopt([...noUmbrella, "--umbrella", legacy, "--fat-tree"], { QED64_BASE_TREE: baseTreeLegacy });
    expect(one.status, one.stderr).toBe(0);
    const WL = path.join(root, "work/adopt", ID);
    expect(one.stdout).toContain(`reuse cp ${legacy}/QED64/Essential.olean → ${WL}/lib-tree-slim/QED64/ ${WL}/lib-tree/QED64/  (+ Essential.olean.private into lib-tree: ABSENT in the source)`);
    refused(adopt([...valid(rel), "--rebuild-umbrella"]), /--umbrella and --rebuild-umbrella are exclusive/);
    const changed = fakeRelease("rel-changed", (r) => { (r.packs as { id: string; rawSha256: string }[])[1]!.rawSha256 = sha("new essential"); });
    refused(adopt(valid(changed)), /the release's packs are not the served ones: pass --rebuild-umbrella/);
    const r = adopt([...valid(changed).filter((a) => a !== "--umbrella" && a !== umbrella), "--rebuild-umbrella"]);
    expect(r.status, r.stderr).toBe(0);
    expect(stepNames(r.stdout)).toEqual(STEPS);
    const W = path.join(root, "work/adopt", ID);
    expect(r.stdout).toMatch(/packs-change/);
    expect(r.stdout).toContain(`--name mathlib --lib ${W}/lib-tree-slim --reserve 3221225472 --probe 'import QED64.Essential' --roots ${ROOTS}  (a 'bake-snapshot: verdict' line in either bake log fails the adoption: the D6 notice)\n`);
    expect(r.stdout).toContain(`node ${tools}/cli.mjs verify --release ${changed.dir}\n`);
    expect(r.stdout).toContain(`node pipeline/snapshot/supervised-run.mjs --target ${W}/umbrella/Essential.olean -- --artifact ${W}/artifact --work ${W}/umbrella --lib ${W}/lib-tree -- -o /work/Essential.olean /work/Essential.lean`);
    expect(r.stdout).toContain(`node pipeline/artifacts/olean-imports.mjs --audit ${W}/lib-tree`);
    expect(r.stdout).toContain(`then cp ${W}/umbrella/Essential.olean (+ .olean.server if the compile writes one) → ${W}/lib-tree-slim/QED64/ ${W}/lib-tree/QED64/  (+ Essential.olean.private into lib-tree: if the compile writes one)`);
    expect(r.stdout).toContain(`node pipeline/release/stage-profiles.mjs --packs ${W}/release/profiles --build-id ${NEW_ID} --lean-version 9.9.9 --expect-modules ${W}/release/lists/essential-modules.txt --out ${path.join(root, "work/staging", NEW_ID)}/profiles`);
    expect(r.stdout).toMatch(/disk {5}\d+ GB free under .*, floor 16 GB/); // the fat tree is implied
  });

  test("a reused --umbrella must be the umbrella the served base tree names, file by file (R6a)", () => {
    const rel = fakeRelease("rel-r6a");
    const withUmbrella = (dir: string) => valid(rel).map((a) => (a === umbrella ? dir : a));
    const fixture = (name: string, files: Record<string, string>) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(path.join(dir, "QED64"), { recursive: true });
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, "QED64", f), text);
      return dir;
    };
    // The same size, other bytes (a stale umbrella): refused by sha256, before the plan is printed.
    const other = fixture("umbrella-r6a-other", { "Essential.olean": "OLEAN", "Essential.olean.server": "server" });
    refused(adopt(withUmbrella(other)), /--umbrella QED64\/Essential\.olean is [0-9a-f]{16}… \(5 B\), .*base-tree\.json names [0-9a-f]{16}… \(5 B\) — not the umbrella the served base trees carry/);
    // The file set is the base tree's: a missing .olean.server, and one the base tree does not name.
    const one = fixture("umbrella-r6a-one", { "Essential.olean": "olean" });
    refused(adopt(withUmbrella(one)), /holds QED64\/Essential\.olean, .*base-tree\.json names QED64\/Essential\.olean \+ QED64\/Essential\.olean\.server/);
    refused(adopt(valid(rel), { QED64_BASE_TREE: baseTreeLegacy }), /holds QED64\/Essential\.olean \+ QED64\/Essential\.olean\.server, .*names QED64\/Essential\.olean —/);
    // A base-tree path that is not an umbrella name is refused by the set, before anything is read; so is another schema.
    const escaping = path.join(tmp, "base-tree-escaping.json");
    fs.writeFileSync(escaping, JSON.stringify({ schema: "qed64.base-tree/v1", umbrella: [{ path: "QED64/Essential.olean", sha256: sha("olean"), bytes: 5 }, { path: "../x", sha256: sha("x"), bytes: 1 }] }));
    refused(adopt(valid(rel), { QED64_BASE_TREE: escaping }), /names \.\.\/x \+ QED64\/Essential\.olean — not the umbrella/);
    const schema = path.join(tmp, "base-tree-schema.json");
    fs.writeFileSync(schema, JSON.stringify({ schema: "qed64.base-tree/v0", umbrella: [] }));
    refused(adopt(valid(rel), { QED64_BASE_TREE: schema }), /umbrella: .*base-tree-schema\.json is not a qed64\.base-tree\/v1 whose umbrella lists QED64\/Essential\.olean/);
    // No readable base tree is a refusal, never a pass.
    const nope = path.join(tmp, "nope.json");
    refused(adopt(valid(rel), { QED64_BASE_TREE: nope }), /base tree .*nope\.json is not readable JSON/);
    // A rebuilt umbrella reads no base tree.
    const changed = fakeRelease("rel-r6a-changed", (r) => { (r.packs as { id: string; rawSha256: string }[])[1]!.rawSha256 = sha("new essential"); });
    const rebuilt = adopt([...valid(changed).filter((a) => a !== "--umbrella" && a !== umbrella), "--rebuild-umbrella"], { QED64_BASE_TREE: nope });
    expect(rebuilt.status, rebuilt.stderr).toBe(0);
    // With --from <URL> the check runs before the record is fetched: the refusal is the umbrella's, not the fetch's.
    const repo = fakeRepo("repo-r6a-url");
    const url = `https://github.com/FawadHa1der/lean4/releases/download/${ID}/`;
    const live = withUmbrella(other).filter((a) => a !== "--dry-run").map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? url : a));
    const viaUrl = repo.run(live, { FAKE_FETCH_FAIL: `fetch: release is lean-v9.9.9-0000000, expected ${ID}` });
    refusedLine(viaUrl, /--umbrella QED64\/Essential\.olean is [0-9a-f]{16}… \(5 B\)/);
    expect(viaUrl.stdout).toBe("");
    expect(fs.existsSync(repo.W)).toBe(false);
    // A valid run's plan says what was checked.
    const ok = adopt(valid(rel));
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/umbrella mode \(--umbrella = .*base-tree\.json's umbrella, by sha256 and size\)/);
  });

  test("no lean4-wasm64: one line naming the install; a URL source is planned without being fetched", () => {
    const rel = fakeRelease("rel-tools");
    refused(adopt(valid(rel).map((a) => (a === tools ? umbrella : a))), /lean4-wasm64 not found at .* — pass --tools <package dir>, set LEAN4_WASM64_DIR, or install it: npm i -D <release tgz URL>/);
    const viaEnv = adopt(valid(rel).filter((a) => a !== "--tools" && a !== tools), { LEAN4_WASM64_DIR: tools });
    expect(viaEnv.status, viaEnv.stderr).toBe(0);
    const url = `https://github.com/FawadHa1der/lean4/releases/download/${ID}/`;
    const r = adopt(valid(rel).map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? url : a)));
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual([["--version"]]);
    expect(stepNames(r.stdout)).toEqual(STEPS);
    expect(r.stdout).toMatch(/^plan for lean-v9\.9\.9-abc1234: runtime \?, /);
    expect(r.stdout).toMatch(/verify +skipped: --from is a URL/);
    refused(adopt(valid(rel).map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? "http://example.invalid/" : a))), /is not an https:\/\/ URL/);
    refused(adopt([...valid(rel), "--bogus"]), /unknown argument --bogus/);
  });
});

/** A throwaway checkout holding only what the script reads (itself, its helper, closure.json, the
 * umbrella roots' lib/snapshots.ts; not a git repo, no work/ unless a test makes one), so writes and
 * symlinks under work/ stay in os.tmpdir(). */
function fakeRepo(name: string) {
  const q = path.join(tmp, name);
  for (const f of ["pipeline/release/adopt-release.sh", "pipeline/release/adopt-helper.mjs", "embedding/closure.json", "lib/snapshots.ts"]) {
    fs.mkdirSync(path.dirname(path.join(q, f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(q, f));
  }
  return { q, W: path.join(q, "work/adopt", ID), run: (args: string[], env: Record<string, string> = {}) => {
    const base: Record<string, string | undefined> = { ...process.env, QED64_PUBLIC_DIR: served, QED64_BASE_TREE: baseTree };
    delete base.LEAN4_WASM64_DIR;
    const r = spawnSync("bash", [path.join(q, "pipeline/release/adopt-release.sh"), ...args], { cwd: q, encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", env: { ...base, ...env } });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", errLines: (r.stderr ?? "").split("\n").filter(Boolean) };
  } };
}
/** One stderr line `adopt-release: …` matching `re`, exit 2. */
function refusedLine(r: { status: number | null; stderr: string; errLines: string[] }, re: RegExp) {
  expect(r.errLines, r.stderr).toHaveLength(1);
  expect(r.errLines[0]).toMatch(/^adopt-release: /);
  expect(r.errLines[0]).toMatch(re);
  expect(r.status).toBe(2);
}

describe("adopt-release.sh: its own work dirs, the URL record and the patch order", () => {
  test("a fresh checkout without work/: the dry run measures the disk where it is, and still writes nothing", () => {
    const repo = fakeRepo("repo-fresh");
    const rel = fakeRelease("rel-fresh");
    const r = repo.run(valid(rel));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const kb = Number(spawnSync("df", ["-Pk", repo.q], { encoding: "utf8" }).stdout.split("\n")[1]!.trim().split(/\s+/)[3]);
    expect(r.stdout).toContain(`  disk     ${Math.floor(kb / 1048576)} GB free under ${repo.q}/work, floor 12 GB`);
    expect(fs.existsSync(path.join(repo.q, "work"))).toBe(false);
  });

  test("$W, or a link inside it, that leads elsewhere refuses before anything is written (dry run too)", () => {
    const repo = fakeRepo("repo-links");
    const rel = fakeRelease("rel-links");
    const elsewhere = path.join(tmp, "elsewhere-work");
    fs.mkdirSync(elsewhere);
    fs.mkdirSync(path.dirname(repo.W), { recursive: true });
    fs.symlinkSync(elsewhere, repo.W);
    refusedLine(repo.run(valid(rel)), new RegExp(`${repo.W} is a symlink: the adoption writes only into this checkout's own work/`));
    fs.rmSync(repo.W);
    for (const sub of ["artifact", "lib-tree-slim", "release/runtime/chunks"]) {
      fs.mkdirSync(path.dirname(path.join(repo.W, sub)), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(repo.W, sub));
      refusedLine(repo.run(valid(rel)), new RegExp(`${path.join(repo.W, sub)} is a symlink: a rerun would delete, unpack or copy through it`));
      refusedLine(repo.run(valid(rel).filter((a) => a !== "--dry-run")), /is a symlink: a rerun would delete/);
      fs.rmSync(path.join(repo.W, sub));
    }
    // the staging dir of the planned runtime, too
    const staging = path.join(repo.q, "work/staging", NEW_ID);
    fs.mkdirSync(path.dirname(staging), { recursive: true });
    fs.symlinkSync(elsewhere, staging);
    refusedLine(repo.run(valid(rel)), new RegExp(`${staging} is a symlink`));
    fs.rmSync(staging);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(repo.run(valid(rel)).status).toBe(0);
  });

  test("an --umbrella or --public inside work/adopt or work/staging refuses: a rerun deletes its own inputs", () => {
    const repo = fakeRepo("repo-overlap");
    const rel = fakeRelease("rel-overlap");
    const prev = path.join(repo.q, "work/adopt", ID, "lib-tree");
    fs.cpSync(umbrella, prev, { recursive: true });
    refusedLine(repo.run(valid(rel).map((a) => (a === umbrella ? prev : a))), /--umbrella .*\/lib-tree lies inside .*\/work\/adopt or work\/staging, which an adoption deletes and rewrites/);
    const other = path.join(repo.q, "work/adopt/lean-v0.0.1-other/lib-tree-slim");
    fs.cpSync(umbrella, other, { recursive: true });
    refusedLine(repo.run(valid(rel).map((a) => (a === umbrella ? other : a))), /lies inside .*\/work\/adopt/);
    for (const where of [`work/staging/${NEW_ID}/public`, `work/adopt/${ID}/public`]) {
      const p = path.join(repo.q, where);
      fs.cpSync(pub, p, { recursive: true });
      refusedLine(repo.run(valid(rel).map((a) => (a === pub ? p : a))), /inside .*\/work\/(staging|adopt) — adopt into an ISOLATED served tree/);
      fs.rmSync(p, { recursive: true });
    }
  });

  test("--from <URL>: a pin mismatch from the package is a one-line refusal, exit 2, and $W is never created", () => {
    const repo = fakeRepo("repo-url");
    const rel = fakeRelease("rel-url");
    const url = `https://github.com/FawadHa1der/lean4/releases/download/${ID}/`;
    const args = valid(rel).filter((a) => a !== "--dry-run").map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? url : a));
    for (const msg of [`fetch: release.json digest is sha256:${"2".repeat(64)}, pinned ${rel.digest}`, `fetch: release is lean-v9.9.9-0000000, expected ${ID}`]) {
      const r = repo.run(args, { FAKE_FETCH_FAIL: msg });
      refusedLine(r, new RegExp(`^adopt-release: ${msg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
      expect(r.stdout).not.toMatch(/ADOPT-FAIL/);
      expect(fs.existsSync(repo.W)).toBe(false);
    }
    // any other fetch failure stays a failed step (exit 1), still before $W/logs
    const other = repo.run(args, { FAKE_FETCH_FAIL: `fetch: cannot read release.json from ${url}release.json: 404` });
    expect(other.status).toBe(1);
    expect(other.stdout).toMatch(/^ADOPT-FAIL fetch-record/m);
    expect(fs.existsSync(repo.W)).toBe(false);
  });

  test("without --umbrella a checkout that lacks embedding/umbrella refuses, naming the default (D9)", () => {
    const repo = fakeRepo("repo-no-default");
    const rel = fakeRelease("rel-no-default");
    const args = valid(rel).filter((a) => a !== "--umbrella" && a !== umbrella);
    const r = repo.run(args);
    refusedLine(r, /\/embedding\/umbrella \(the default --umbrella: the committed copy of the served umbrella\) has no QED64\/Essential\.olean — restore it \(git checkout -- embedding\/umbrella\) or pass --umbrella <dir>/);
    expect(r.stdout).toBe("");
  });

  test("a checkout whose lib/snapshots.ts cannot be read refuses before the plan: the mathlib bake's --roots come from it (D10)", () => {
    const repo = fakeRepo("repo-no-roots");
    const rel = fakeRelease("rel-no-roots");
    expect(repo.run(valid(rel)).status).toBe(0);
    fs.rmSync(path.join(repo.q, "lib/snapshots.ts"));
    for (const args of [valid(rel), valid(rel).filter((a) => a !== "--dry-run")]) {
      const r = repo.run(args);
      refusedLine(r, /cannot read LEGACY_UMBRELLA_ROOTS from .*\/lib\/snapshots\.ts \(the file must stay import-free and export the list, and Node must strip its types: by default from 22\.18 and 23\.6 on; this is v\d+\./);
      expect(r.stdout).toBe("");
    }
    expect(fs.existsSync(repo.W)).toBe(false);
  });

  test("copy_umbrella puts Essential.olean and the facets its source has into the lib trees (HARDENING #79)", () => {
    const fn = spawnSync("sed", ["-n", "/^copy_umbrella()/,/^}$/p", script], { encoding: "utf8" }).stdout;
    expect(fn).toMatch(/^copy_umbrella\(\)/);
    const run = (name: string, files: Record<string, string>, fat: 0 | 1) => {
      const src = path.join(tmp, `cu-${name}`, "src");
      const W = path.join(tmp, `cu-${name}`, "W");
      const notes = path.join(tmp, `cu-${name}`, "notes.log");
      fs.mkdirSync(src, { recursive: true });
      for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(src, f), text);
      const r = spawnSync("bash", ["-c", `${fn}\ncopy_umbrella "$@"`, "_", src, W, String(fat), notes], { encoding: "utf8" });
      const ls = (t: string) => (fs.existsSync(path.join(W, t, "QED64")) ? fs.readdirSync(path.join(W, t, "QED64")).sort() : null);
      return { status: r.status, stdout: r.stdout, slim: ls("lib-tree-slim"), fat: ls("lib-tree"), notes: fs.existsSync(notes) ? fs.readFileSync(notes, "utf8") : "" };
    };
    // A legacy umbrella (4.35 on): the one .olean in both trees, and the notes say why.
    const legacy = run("legacy", { "Essential.olean": "o", "Essential.lean": "-- source, never copied" }, 1);
    expect(legacy).toMatchObject({ status: 0, slim: ["Essential.olean"], fat: ["Essential.olean"] });
    expect(legacy.notes).toMatch(/has no Essential\.olean\.server: the umbrella is one legacy \.olean/);
    expect(legacy.notes).toMatch(/has no Essential\.olean\.private: .*lib-tree carries the slim tree's umbrella files only/);
    // A split umbrella (the 4.34 bytes): .server in both trees, .private in the fat one only.
    const split = run("split", { "Essential.olean": "o", "Essential.olean.server": "s", "Essential.olean.private": "p" }, 1);
    expect(split).toMatchObject({ status: 0, slim: ["Essential.olean", "Essential.olean.server"], fat: ["Essential.olean", "Essential.olean.private", "Essential.olean.server"], notes: "" });
    // No fat tree: nothing written beside the slim one.
    expect(run("slim-only", { "Essential.olean": "o", "Essential.olean.server": "s" }, 0)).toMatchObject({ status: 0, slim: ["Essential.olean", "Essential.olean.server"], fat: null, notes: "" });
    // An empty olean (a compile that wrote nothing) fails before anything is copied.
    const empty = run("empty", { "Essential.olean": "", "Essential.olean.server": "s" }, 1);
    expect(empty).toMatchObject({ status: 1, slim: null, fat: null });
    expect(empty.stdout).toMatch(/umbrella: .*Essential\.olean is absent or empty/);
  });

  test("full_warning (HARDENING #100): silent unless the served index serves an opt-in entry; then one WARNING with adopt-full.sh's stage and promote for this pairing; adopt-release never runs adopt-full", () => {
    const fn = spawnSync("sed", ["-n", "/^full_warning()/,/^}$/p", script], { encoding: "utf8" }).stdout;
    expect(fn).toMatch(/^full_warning\(\)/);
    const DIG = `sha256:${"ab".repeat(32)}`;
    let n = 0;
    const warn = (index: unknown, fromDir = "1") => {
      const SERVED = path.join(tmp, `fw-served-${n++}`);
      fs.mkdirSync(path.join(SERVED, "snapshots"), { recursive: true });
      if (index !== null) fs.writeFileSync(path.join(SERVED, "snapshots/index.json"), JSON.stringify(index));
      return spawnSync("bash", ["-c", `${fn}\nfull_warning`], {
        encoding: "utf8", env: { ...process.env, SERVED, ID, DIG, FROMDIR: fromDir, SRC: "/rel", PUB: "/pub", T: "/tools" },
      });
    };
    for (const index of [null, { snapshots: [{ name: "init" }, { name: "mathlib" }] }]) {
      const r = warn(index);
      expect([r.status, r.stdout, r.stderr], JSON.stringify(index)).toEqual([0, "", ""]);
    }
    const served = (optIn: unknown) => ({ snapshots: [{ name: "init" }, { name: "mathlib" }, { name: "full", optIn }] });
    const r = warn(served(true));
    expect(r.status).toBe(0);
    expect(r.stdout.startsWith(" WARNING: the served index serves All of Mathlib (full), and /pub/snapshots/index.json does not: step 3 would remove it\n")).toBe(true);
    const stage = `pipeline/release/adopt-full.sh --stage --id ${ID} --digest ${DIG} --from-dir /rel --public /pub --tools /tools`;
    const promote = `pipeline/release/adopt-full.sh --promote --id ${ID} --digest ${DIG} --public /pub`;
    expect(r.stdout).toContain(`MIN_FREE_GB=16 <the host lock script> qed64-adopt-full-stage ${stage}\n`);
    expect(r.stdout).toContain(`MIN_FREE_GB=16 <the host lock script> qed64-adopt-full-promote ${promote}\n`);
    expect(r.stdout.endsWith("Landing without it needs the user's OK.\n")).toBe(true);
    // the key's presence, as isOptIn reads it; a URL source is --from
    expect(warn(served("yes")).stdout).toBe(r.stdout);
    expect(warn(served(true), "0").stdout).toContain(stage.replace("--from-dir /rel", "--from /rel"));
    // Source text: one definition and one call, on a line of its own after step 0's text and its EOF, before step 1.
    const text = fs.readFileSync(script, "utf8");
    expect(text.match(/full_warning/g)).toHaveLength(2);
    const lines = text.split("\n");
    const call = lines.indexOf("full_warning");
    const step0 = lines.indexOf("       both outputs there and take it to the user (the fat-bake fallback went with the fat snapshot).");
    expect(step0).toBeGreaterThan(0);
    expect([lines[step0 + 1], call]).toEqual(["EOF", step0 + 2]);
    expect(lines.indexOf(" 1. cp $W/release/release.json toolchain/lean4-wasm64-release.json")).toBeGreaterThan(call);
    // adopt-release never runs adopt-full: its commands appear only inside the function's text
    expect(text.split("adopt-full.sh --stage").length - 1).toBe(1);
    expect(text.split("adopt-full.sh --promote").length - 1).toBe(1);
    expect(fn).toContain("adopt-full.sh --stage");
    expect(fn).toContain("adopt-full.sh --promote");
  });

  test("patch_ge orders kernel patches like comparePatchIds: NNNN by number, then the suffix (\"\" first)", () => {
    const fn = spawnSync("sed", ["-n", "/^patch_ge()/,/; }$/p", script], { encoding: "utf8" }).stdout;
    expect(fn).toMatch(/^patch_ge\(\)/);
    const ge = (a: string, b: string) => spawnSync("bash", ["-c", `${fn}\npatch_ge "$1" "$2"`, "_", a, b]).status;
    const table: [string, string, number][] = [
      ["0035", "0035b", 1], ["0035b", "0035", 0], ["0035a", "0035b", 1], ["0035c", "0035b", 0], ["0035b", "0035b", 0],
      ["0036", "0035b", 0], ["0036", "0035z", 0], ["0034z", "0035", 1], ["0032", "0035b", 1], ["0035b", "0032", 0], ["0100", "0099z", 0],
    ];
    for (const [a, b, want] of table) expect(ge(a, b), `${a} >= ${b}`).toBe(want);
    const malformed: [string, string][] = [["35", "0032"], ["0035B", "0032"], ["0035ab", "0032"], ["0035", ""]];
    for (const [a, b] of malformed) expect(ge(a, b), `${a} vs ${b}`).toBe(2);
  });
});

describe("adopt-release.sh: a release's own tools (M3)", () => {
  // An older package refuses a v2 record whole (`runtime: unknown keys schema`). The fixture tools are
  // 0.0.0-fake; fakeRelease's record names 9.9.9-abc1234.
  const URL_ROOT = `https://github.com/FawadHa1der/lean4/releases/download/${ID}`;
  const install = (tgz: string) => `install the release's own tgz in a scratch dir (npm install --prefix <scratch dir> ${tgz}) and pass --tools <scratch dir>/node_modules/lean4-wasm64`;
  const noteFor = (tgz: string) => `note: the tools here are lean4-wasm64 0.0.0-fake, the record names 9.9.9-abc1234 (an older package refuses a v2 record whole, and its gate fails a newer runtime): to run those, ${install(tgz)}`;
  const notes = (stdout: string) => stdout.split("\n").filter((l) => l.startsWith("note: "));
  const live = (rel: { dir: string; digest: string }, from: string) => valid(rel).filter((a) => a !== "--dry-run").map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? from : a));
  /** A PATH whose npm only leaves a mark: the script prints npm commands and never runs one. */
  const npmShim = (name: string) => {
    const bin = path.join(tmp, name);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\ntouch "${bin}/ran"\n`, { mode: 0o755 });
    return { ran: path.join(bin, "ran"), env: { PATH: `${bin}:${process.env.PATH}` } };
  };

  test("a record naming other tools: one note line with both versions, the tgz and --tools, and the dry run is otherwise the same", () => {
    const rel = fakeRelease("rel-note");
    const r = adopt(valid(rel));
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(notes(r.stdout)).toEqual([noteFor(`${rel.dir}/lean4-wasm64-9.9.9-abc1234.tgz`)]);
    expect(r.stdout.trimEnd().split("\n").at(-1)).toBe("DRY RUN — inputs valid, nothing was fetched or written");
    expect(stepNames(r.stdout)).toEqual(STEPS);
    expect(r.calls).toEqual([["--version"]]);
    // A release dir in the served layout keeps its tgz under tools/ (a dir without runtime/ is flat, like GitHub's assets).
    const served2 = fakeRelease("rel-note-served");
    fs.mkdirSync(path.join(served2.dir, "runtime"));
    expect(notes(adopt(valid(served2)).stdout)).toEqual([noteFor(`${served2.dir}/tools/lean4-wasm64-9.9.9-abc1234.tgz`)]);
    // A refusal stays one stderr line with nothing on stdout, the note included.
    refused(adopt(valid(rel).map((a) => (a === umbrella ? tools : a))), /--umbrella .* has no QED64\/Essential\.olean/);
  });

  test("no note when the record's tools are the running ones, or when the record names none; the mode field stays in place", () => {
    const same = adopt(valid(fakeRelease("rel-note-same", (r) => { (r.tools as { version: string }).version = "0.0.0-fake"; })));
    expect(same.status, same.stderr).toBe(0);
    expect(notes(same.stdout)).toEqual([]);
    const none = adopt(valid(fakeRelease("rel-note-none", (r) => { delete r.tools; })));
    expect(none.status, none.stderr).toBe(0);
    expect(notes(none.stdout)).toEqual([]);
    expect(none.stdout).toMatch(/^plan for .*, runtime-only; lean4-wasm64 0\.0\.0-fake at /m);
  });

  test("--from <URL>: a dry run has no record to compare; a real run notes the difference once, after the fetched record's line", () => {
    const rel = fakeRelease("rel-note-url");
    const dry = adopt(valid(rel).map((a) => (a === "--from-dir" ? "--from" : a === rel.dir ? `${URL_ROOT}/` : a)));
    expect(dry.status, dry.stderr).toBe(0);
    expect(notes(dry.stdout)).toEqual([]);
    const repo = fakeRepo("repo-note-url");
    const npm = npmShim("bin-note-url");
    // The run stops at verify-public: a fake repo has no verify-release.mjs. The record's checks and the note come before it.
    const r = repo.run(live(rel, `${URL_ROOT}/`), { FAKE_FETCH_RECORD: path.join(rel.dir, "release.json"), QED64_ADOPT_IGNORE_DISK: "1", ...npm.env });
    expect(notes(r.stdout)).toEqual([noteFor(`${URL_ROOT}/lean4-wasm64-9.9.9-abc1234.tgz`)]);
    expect(r.stdout.indexOf("\nnote: ")).toBeGreaterThan(r.stdout.indexOf(`\nrecord: runtime ${NEW_ID}, kernel.patch 0036, runtime-only\n`));
    expect(r.stdout).not.toMatch(/^hint: /m);
    refusedLine(r, /--public .* fails verify-release\.mjs/);
    expect(fs.existsSync(npm.ran)).toBe(false);
  });

  test("a failed record fetch that is no pin refusal keeps ADOPT-FAIL fetch-record and hints at the release's tgz; the script runs no npm", () => {
    const rel = fakeRelease("rel-hint");
    const refusal = "fetch: release.json refused — 1 problem(s):\n  runtime: unknown keys schema";
    const hint = (tgz: string) => `hint: an older package refuses a newer release record whole: if that is what failed here (these tools are lean4-wasm64 0.0.0-fake), ${install(tgz)}`;
    const sources = [
      [`${URL_ROOT}/`, `${URL_ROOT}/lean4-wasm64-9.9.9-abc1234.tgz`], // GitHub's assets are flat
      [URL_ROOT, `${URL_ROOT}/lean4-wasm64-9.9.9-abc1234.tgz`], // no double slash, with or without the trailing one
      [`https://example.invalid/lean4-wasm64/${ID}/`, `https://example.invalid/lean4-wasm64/${ID}/tools/lean4-wasm64-9.9.9-abc1234.tgz`], // a served mirror
    ] as const;
    for (const [i, [from, tgz]] of sources.entries()) {
      const repo = fakeRepo(`repo-hint-${i}`);
      const npm = npmShim(`bin-hint-${i}`);
      const r = repo.run(live(rel, from), { FAKE_FETCH_FAIL: refusal, ...npm.env });
      expect(r.status).toBe(1);
      expect(r.stderr).toBe("");
      const tail = r.stdout.trimEnd().split("\n").slice(-4);
      expect(tail.slice(0, 2)).toEqual(refusal.split("\n"));
      expect(tail[2]).toBe(hint(tgz));
      expect(tail[3]).toBe(`ADOPT-FAIL fetch-record (the release record at ${from})`);
      expect(fs.existsSync(repo.W)).toBe(false);
      expect(fs.existsSync(npm.ran)).toBe(false);
    }
    // A pin mismatch stays the one-line refusal, with no hint.
    const repo = fakeRepo("repo-hint-pin");
    const pin = repo.run(live(rel, `${URL_ROOT}/`), { FAKE_FETCH_FAIL: `fetch: release is lean-v9.9.9-0000000, expected ${ID}` });
    refusedLine(pin, /^adopt-release: fetch: release is lean-v9\.9\.9-0000000/);
    expect(pin.stdout).not.toMatch(/^hint: /m);
    // Tools already of the id's version (the kernel's rule S5) have nothing to install: the failure stays, with no hint.
    const own = fakeRepo("repo-hint-own").run(live(rel, `${URL_ROOT}/`).map((a) => (a === ID ? "lean-v0.0.0-fake" : a)), { FAKE_FETCH_FAIL: refusal });
    expect(own.status).toBe(1);
    expect(own.stdout.trimEnd().split("\n").slice(-3)).toEqual([...refusal.split("\n"), `ADOPT-FAIL fetch-record (the release record at ${URL_ROOT}/)`]);
  });

  test("landing step 4 prints the npm command with the record's tools version, else the running tools'", () => {
    const text = fs.readFileSync(script, "utf8");
    const line = spawnSync("sed", ["-n", "/^ 4\\. once published/p", script], { encoding: "utf8" }).stdout;
    expect(text.indexOf(line)).toBeGreaterThan(text.indexOf("Landing, by the operator")); // inside the printed list
    const step4 = (rtv: string) => spawnSync("bash", ["-c", `set -u; ID=$1; TV=$2; RTV=$3; cat <<EOF\n${line}EOF\n`, "_", ID, "0.0.0-fake", rtv], { encoding: "utf8" }).stdout;
    const printed = (v: string) => ` 4. once published: npm install --package-lock-only -D ${URL_ROOT}/lean4-wasm64-${v}.tgz\n`;
    expect(step4("9.9.9-abc1234")).toBe(printed("9.9.9-abc1234"));
    expect(step4("")).toBe(printed("0.0.0-fake"));
  });

  test("adopt-helper record: tools.version is the last tab field, empty when absent (tab is IFS whitespace to the script's read); a malformed one refuses", () => {
    const record = (rel: { dir: string; digest: string }) => spawnSync("node", [helper, "record", "--release", path.join(rel.dir, "release.json"), "--id", ID, "--digest", rel.digest, "--served", served], { encoding: "utf8" });
    const fields = (digest: string, version: string) => `${[ID, digest, NEW_ID, "0036", "ab".repeat(20), "9.9.9", "runtime-only", version].join("\t")}\n`;
    const has = fakeRelease("rel-line");
    expect(record(has).stdout).toBe(fields(has.digest, "9.9.9-abc1234"));
    const none = fakeRelease("rel-line-none", (r) => { delete r.tools; });
    expect(record(none).stdout).toBe(fields(none.digest, ""));
    for (const [i, bad] of ["1\t2", "1 2", "$(x)", "1\n", 7].entries()) {
      const r = record(fakeRelease(`rel-line-bad-${i}`, (rec) => { (rec.tools as { version: unknown }).version = bad; }));
      expect(r.stderr).toBe(`adopt-release: release.json tools.version ${JSON.stringify(bad)} is malformed\n`);
      expect(r.status).toBe(2);
      expect(r.stdout).toBe("");
    }
  });
});

describe("adopt-helper.mjs: every failure is one refusal line", () => {
  test("confine on a --public holding an unreadable directory: one line, exit 2, no stack trace", () => {
    const p = path.join(tmp, "public-unreadable");
    fs.cpSync(pub, p, { recursive: true });
    fs.mkdirSync(path.join(p, "locked"));
    fs.chmodSync(path.join(p, "locked"), 0o000);
    try {
      const r = spawnSync("node", [helper, "confine", "--public", p, "--forbid", path.join(root, "public")], { encoding: "utf8" });
      const lines = r.stderr.split("\n").filter(Boolean);
      expect(lines, r.stderr).toHaveLength(1);
      expect(lines[0]).toMatch(/^adopt-release: confine: EACCES: permission denied, scandir .*locked/);
      expect(r.status).toBe(2);
    } finally { fs.chmodSync(path.join(p, "locked"), 0o755); }
  });
});

describe("the committed umbrella (D9)", () => {
  // The served umbrella's bytes, tracked beside embedding/base-tree.json: its off-host copy once pushed, and the
  // default --umbrella. A packs-change landing that changes base-tree.json without refreshing this copy fails here.
  test("embedding/umbrella/QED64/ holds exactly the umbrella files embedding/base-tree.json names, with those bytes", () => {
    type U = { path: string; sha256: string; bytes: number };
    const bt = JSON.parse(fs.readFileSync(path.join(root, "embedding/base-tree.json"), "utf8")) as { umbrella: U[]; trees: Record<string, { umbrella: U[] }> };
    // The union by path over the top-level umbrella and every tree's: release-manifest.mjs's umbrellaFiles.
    const union = new Map<string, U>();
    for (const u of [...bt.umbrella, ...Object.values(bt.trees).flatMap((t) => t.umbrella)]) union.set(u.path, u);
    expect([...union.keys()].every((p) => p.startsWith("QED64/"))).toBe(true);
    const dir = path.join(root, "embedding/umbrella/QED64");
    expect(fs.readdirSync(dir).sort()).toEqual([...union.keys()].map((p) => path.basename(p)).sort());
    for (const u of union.values()) {
      const bytes = fs.readFileSync(path.join(root, "embedding/umbrella", u.path));
      expect({ path: u.path, sha256: sha(bytes), bytes: bytes.length }).toEqual({ path: u.path, sha256: u.sha256, bytes: u.bytes });
    }
    const r = spawnSync("node", [helper, "umbrella", "--umbrella", path.join(root, "embedding/umbrella"), "--base-tree", path.join(root, "embedding/base-tree.json")], { encoding: "utf8" });
    expect([r.status, r.stdout + r.stderr]).toEqual([0, ""]);
  });
});

describe("adopt-helper.mjs: the tree digest and base-tree.json", () => {
  test("treeDigest is sha256 over the sorted \"<relpath>\\0<sha256>\\n\" lines; a symlink is refused", () => {
    const t = path.join(tmp, "tree");
    fs.mkdirSync(path.join(t, "Init/Data"), { recursive: true });
    fs.writeFileSync(path.join(t, "Init.olean"), "a");
    fs.writeFileSync(path.join(t, "Init/Data/B.olean"), "b");
    fs.writeFileSync(path.join(t, "Init/A.olean"), "c");
    const lines = ["Init.olean", "Init/A.olean", "Init/Data/B.olean"].map((p) => `${p}\0${sha(fs.readFileSync(path.join(t, p)))}\n`);
    expect(treeDigest(t)).toEqual({ digest: `sha256:${sha(lines.join(""))}`, files: 3, bytes: 3 });
    expect(TREE_DIGEST_RULE).toMatch(/sorted by byte order/);
    fs.symlinkSync("Init.olean", path.join(t, "link.olean"));
    expect(() => treeDigest(t)).toThrow(/is a symlink/);
  });

  test("base-tree writes per tree the packs, the umbrella files and the digest; kernel-pin is retired (plan B2c)", () => {
    const rel = fakeRelease("rel-base");
    const W = path.join(tmp, "W");
    const files: Record<string, string> = {
      "core-lib-slim/Init.olean": "i", "lib-tree-slim/Init.olean": "i", "lib-tree-slim/QED64/Essential.olean": "olean", "lib-tree-slim/QED64/Essential.olean.server": "server",
      "lib-tree/Init.olean": "i", "lib-tree/Init.olean.private": "p", "lib-tree/QED64/Essential.olean": "olean", "lib-tree/QED64/Essential.olean.server": "server", "lib-tree/QED64/Essential.olean.private": "priv",
      "snapshot/init.snap": "1234", "snapshot/mathlib.snap": "123456",
    };
    for (const [p, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(W, p)), { recursive: true }); fs.writeFileSync(path.join(W, p), text); }
    const b = spawnSync("node", [helper, "base-tree", "--work", W, "--release", path.join(rel.dir, "release.json"), "--init-lib", "lean-lib", "--umbrella-source", "reused", "--fat"], { encoding: "utf8" });
    expect(b.status, b.stderr).toBe(0);
    const doc = JSON.parse(fs.readFileSync(path.join(W, "base-tree.json"), "utf8"));
    expect(doc).toMatchObject({ schema: "qed64.base-tree/v1", releaseId: ID, releaseDigest: rel.digest, runtime: NEW_ID, slim: true, initLib: "lean-lib", umbrellaSource: "reused" });
    expect(doc.packs).toEqual([{ id: "lean-core", release: "lean-core-9.9.9", rawSha256: `sha256:${RAW["lean-core"]}` }, { id: "mathlib-essential", release: "mathlib-essential-9.9.9", rawSha256: `sha256:${RAW["mathlib-essential"]}` }]);
    expect(doc.umbrella).toEqual([{ path: "QED64/Essential.olean", sha256: sha("olean"), bytes: 5 }, { path: "QED64/Essential.olean.server", sha256: sha("server"), bytes: 6 }]);
    expect(Object.keys(doc.trees)).toEqual(["core-lib-slim", "lib-tree-slim", "lib-tree"]);
    expect(doc.trees["core-lib-slim"]).toEqual({ slim: true, packs: [{ id: "lean-lib", release: "lean-lib-9.9.9", rawSha256: `sha256:${RAW["lean-lib"]}` }], umbrella: [], files: 1, bytes: 1, digest: treeDigest(path.join(W, "core-lib-slim")).digest });
    expect(doc.trees["lib-tree-slim"].umbrella).toEqual(doc.umbrella);
    expect(doc.trees["lib-tree"]).toMatchObject({ slim: false, files: 5, digest: treeDigest(path.join(W, "lib-tree")).digest });
    expect(doc.trees["lib-tree"].umbrella.map((u: { path: string }) => u.path)).toEqual(["QED64/Essential.olean", "QED64/Essential.olean.private", "QED64/Essential.olean.server"]);
    // A legacy umbrella (one .olean, HARDENING #79): the top-level umbrella and every tree's are that one file.
    const WL = path.join(tmp, "W-legacy");
    for (const [p, text] of Object.entries({ "core-lib-slim/Init.olean": "i", "lib-tree-slim/Init.olean": "i", "lib-tree-slim/QED64/Essential.olean": "olean", "lib-tree/Init.olean": "i", "lib-tree/QED64/Essential.olean": "olean" })) {
      fs.mkdirSync(path.dirname(path.join(WL, p)), { recursive: true }); fs.writeFileSync(path.join(WL, p), text);
    }
    const bl = spawnSync("node", [helper, "base-tree", "--work", WL, "--release", path.join(rel.dir, "release.json"), "--init-lib", "lean-lib", "--umbrella-source", "rebuilt", "--fat"], { encoding: "utf8" });
    expect(bl.status, bl.stderr).toBe(0);
    const legacy = JSON.parse(fs.readFileSync(path.join(WL, "base-tree.json"), "utf8"));
    expect(legacy.umbrella).toEqual([{ path: "QED64/Essential.olean", sha256: sha("olean"), bytes: 5 }]);
    expect(legacy.trees["lib-tree-slim"].umbrella).toEqual(legacy.umbrella);
    expect(legacy.trees["lib-tree"].umbrella).toEqual(legacy.umbrella);
    // The kernel pin is the record's kernel.commit now (toolchain.kernel in qed64.release/v1): no generated file.
    const k = spawnSync("node", [helper, "kernel-pin", "--work", W, "--release", path.join(rel.dir, "release.json"), "--init-lib", "lean-lib", "--staging", "work/staging/x"], { encoding: "utf8" });
    expect(k.status).toBe(2);
    expect(k.stderr).toMatch(/^adopt-release: adopt-helper: unknown subcommand "kernel-pin" \(record, confine, base-tree, umbrella\)/);
    expect(fs.existsSync(path.join(W, "KERNEL-PIN"))).toBe(false);
  });

  test("the printed landing copies the record and $W/base-tree.json, and names no KERNEL-PIN (retired 2026-10, plan B2c) and no release bundle (retired 2026-11-01, D11)", () => {
    const text = fs.readFileSync(script, "utf8");
    const landing = text.slice(text.indexOf("Landing, by the operator"));
    expect(landing).toContain(" 1. cp $W/release/release.json toolchain/lean4-wasm64-release.json\n");
    expect(landing).toContain(" 2. cp $W/base-tree.json embedding/base-tree.json");
    expect(landing).toContain("cp $USRC/Essential.olean* embedding/umbrella/QED64/"); // a rebuilt umbrella refreshes its committed copy (D9)
    expect(landing).toContain("node pipeline/release/release-manifest.mjs --worktree");
    // the slim audit compares the slim snapshot with a fresh import of the fat tree: a fat snapshot no longer bakes
    // on this runtime (docs/SERVER-SLIM-REBAKE.md), so the landing bakes nothing and has no fat-bake fallback
    expect(landing).toContain("snapshot-probe.mjs --fresh-import --budget-ms <large: the import's> --artifact $W/artifact --lib $W/lib-tree --probe-file <stress.lean>\n");
    expect(landing).not.toMatch(/bake-snapshot\.mjs|snapshot-fat|fat-snapshots/);
    expect(text).toContain(`--probe 'import QED64.Essential' --roots "$UROOTS"\n`); // the real bake
    expect(landing).not.toMatch(/write-bundle|release bundle/);
    expect(fs.existsSync(path.join(root, "pipeline/release/write-bundle.mjs"))).toBe(false);
    expect(text).not.toMatch(/KERNEL-PIN|kernel-pin/);
    expect(fs.existsSync(path.join(root, "pipeline/toolchain/KERNEL-PIN"))).toBe(false);
  });

  test("a bake's verdict line fails the adoption right after the two bakes (D6, the notice); the slim audit asks for no manual zero-errors check", () => {
    const text = fs.readFileSync(script, "utf8");
    const bakes = text.indexOf("say bake-mathlib; step bake-mathlib");
    const guard = text.indexOf(`if grep -h '^bake-snapshot: verdict ' "$L/bake-init.log" "$L/bake-mathlib.log"; then fail `);
    expect(bakes).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(bakes);
    expect(guard).toBeLessThan(text.indexOf("say stage-runtime"));
    const landing = text.slice(text.indexOf("Landing, by the operator"));
    expect(landing).toContain("a. $L/bake-mathlib.log: every module of the umbrella imported (a Lean failure line already failed the bake step).");
    expect(landing).not.toContain("zero errors");
  });

  test("--rebuild-umbrella's audit step RUNS QED64's own olean-imports (4c96af0), not the package's copy", () => {
    // The dry run's plan line (checked above) is a separate string from the step the script runs.
    const text = fs.readFileSync(script, "utf8");
    expect(text).toContain(`{ step audit node pipeline/artifacts/olean-imports.mjs --audit "$W/lib-tree"; grep -E '^import-all audit|outside Init' "$L/audit.log"; }`);
    expect(text).not.toMatch(/pkg olean-imports/);
  });
});
