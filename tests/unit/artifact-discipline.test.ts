// Artifact discipline (review C6, migration phase 1): producers never write
// into public/ and never delete what they produced before; promote is
// additive with an atomic manifest switch; the snapshot index carries the
// runtime pairing. These run the REAL scripts as child processes against
// temp trees — the incident they pin (HARDENING #32) was a real invocation.
import { describe, expect, test, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { isInsidePublic, runtimeBuildId } from "../../pipeline/toolchain/artifact-paths.mjs";
import { isImmutable } from "../../infra/worker.js";
import { fetchSnapshotIndex } from "../../lib/snapshots";

const root = path.resolve(__dirname, "../..");
const baker = path.join(root, "pipeline/snapshot/bake-snapshot.mjs");
const promote = path.join(root, "pipeline/release/promote-staging.mjs");
const packer = path.join(root, "pipeline/artifacts/pack.mjs");
const verifyRelease = path.join(root, "pipeline/release/verify-release.mjs");
const run = (script: string, args: string[]) =>
  spawnSync("node", [script, ...args], { cwd: root, encoding: "utf8", timeout: 60_000 });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

let tmp: string;
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-artifacts-")));
});
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A fake stage1/bin with distinct lean.js/lean.wasm bytes per tag. */
function fakeBin(tag: string): string {
  const bin = path.join(tmp, `bin-${tag}`);
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "lean.js"), `// glue ${tag}\n`);
  fs.writeFileSync(path.join(bin, "lean.wasm"), Buffer.from(`\0asm${tag}`));
  return bin;
}

/** The staged runtime layout the chunker writes (lean4-wasm64 chunk; its tests own the algorithm):
 * each file as sha256-named parts under <out>/chunks (one part: the fixtures are tiny) and the
 * manifest under both names. */
function stageChunks(bin: string, out: string, leanVersion = "4.33.0-pre") {
  const buildId = runtimeBuildId(fs.readFileSync(path.join(bin, "lean.wasm")));
  fs.mkdirSync(path.join(out, "chunks"), { recursive: true });
  const files: Record<string, unknown> = {};
  for (const name of ["lean.js", "lean.wasm"]) {
    const bytes = fs.readFileSync(path.join(bin, name));
    const digest = sha(bytes);
    const file = `${name}.${digest.slice(0, 20)}.part-000`;
    fs.writeFileSync(path.join(out, "chunks", file), bytes);
    files[name] = { bytes: bytes.length, sha256: digest, chunks: [{ url: `/runtime/chunks/${file}`, bytes: bytes.length, sha256: digest }] };
  }
  const manifest = {
    schema: "org.lean-browser64.runtime/v1", buildId, leanVersion, sourceRevision: "test", target: "wasm64-unknown-emscripten", pointerBits: 64,
    memory: { initialBytes: 134217728, maximumBytes: 17179869184, shared: true }, files,
  };
  fs.writeFileSync(path.join(out, "runtime-manifest.json"), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(out, `runtime-manifest.${buildId}.json`), JSON.stringify(manifest, null, 2));
  return manifest;
}

describe("isInsidePublic", () => {
  test("public/ and everything beneath it, by any spelling", () => {
    expect(isInsidePublic(root, "public")).toBe(true);
    expect(isInsidePublic(root, "public/runtime")).toBe(true);
    expect(isInsidePublic(root, path.join(root, "public/snapshots/../runtime"))).toBe(true);
    expect(isInsidePublic(root, "work/staging/x/runtime")).toBe(false);
    expect(isInsidePublic(root, "public-notreally")).toBe(false);
  });
});

describe("infra/worker.js cache rule", () => {
  test("manifests and indexes revalidate; digest-named chunks and snapshots are immutable", () => {
    // The per-build manifest carries 16 hex chars in its NAME but its
    // contents change on a lean.js-only relink (buildId = sha256(lean.wasm)).
    expect(isImmutable("/runtime/runtime-manifest.wasm64-dca2763359db27e7.json")).toBe(false);
    expect(isImmutable("/runtime/runtime-manifest.json")).toBe(false);
    expect(isImmutable("/snapshots/index.json")).toBe(false);
    expect(isImmutable("/profiles/index.json")).toBe(false);
    // the per-build index copies (HARDENING #64): a rebake for the same runtime rewrites them
    expect(isImmutable("/snapshots/index.wasm64-dca2763359db27e7.json")).toBe(false);
    expect(isImmutable("/snapshots/profiles-index.wasm64-dca2763359db27e7.json")).toBe(false);
    expect(isImmutable(`/runtime/chunks/lean.js.${"a1b2c3d4e5f6a7b8c9d0"}.part-000`)).toBe(true);
    expect(isImmutable(`/runtime/chunks/${"0".repeat(64)}.bin`)).toBe(true);
    expect(isImmutable("/snapshots/init.dca2763359db27e7.snapz")).toBe(true);
    expect(isImmutable("/index.html")).toBe(false);
  });
});

describe("bake-snapshot.mjs", () => {
  function fakeArtifact(tag: string): string {
    const art = path.join(tmp, `stage1-${tag}`);
    fs.mkdirSync(path.join(art, "bin"), { recursive: true });
    fs.writeFileSync(path.join(art, "bin/lean.wasm"), Buffer.from(`\0asm${tag}`));
    return art;
  }
  test("refuses --out inside public/ before the runner starts", () => {
    const t0 = Date.now();
    const r = run(baker, ["--artifact", fakeArtifact("fake"), "--out", "public/snapshots"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/refusing --out .*public/);
    expect(Date.now() - t0).toBeLessThan(10_000); // no runner was launched
  });

  test("refuses an index with foreign or unpaired siblings before the runner starts, naming what to rebake", () => {
    const art = fakeArtifact("pair");
    const mine = runtimeBuildId(Buffer.from("\0asmpair"));
    const write = (dir: string, snapshots: Record<string, unknown>[]) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots }));
    };
    const foreign = path.join(tmp, "idx-foreign");
    write(foreign, [{ name: "mathlib", url: "/snapshots/mathlib.x.snapz", runtime: "wasm64-0000000000000000" }]);
    const t0 = Date.now();
    const f = run(baker, ["--artifact", art, "--name", "init", "--out", foreign]);
    expect(f.status).toBe(2);
    expect(f.stderr).toMatch(/entries for runtime wasm64-0000000000000000 \(mathlib\)/);
    const unpaired = path.join(tmp, "idx-unpaired");
    write(unpaired, [{ name: "mathlib", url: "/snapshots/mathlib.x.snapz" }, { name: "init", url: "/snapshots/init.x.snapz" }]);
    const u = run(baker, ["--artifact", art, "--name", "init", "--out", unpaired]);
    expect(u.status).toBe(2);
    expect(u.stderr).toMatch(/no runtime pairing \(mathlib\).*rebake --name mathlib/);
    expect(Date.now() - t0).toBeLessThan(10_000);
    // The entry being rebaked is not a sibling, and a paired sibling is fine
    // (that bake would proceed to the runner, so it is not exercised here).
    expect(mine).toMatch(/^wasm64-[0-9a-f]{16}$/);
  });
});

describe("promote-staging.mjs", () => {
  function stageRuntime(dir: string, tag: string, opts: { runtime?: string | null; snapshotTag?: string; leanVersion?: string } = {}) {
    const manifest = stageChunks(fakeBin(`p-${tag}`), path.join(dir, "runtime"), opts.leanVersion);
    const snapDir = path.join(dir, "snapshots");
    fs.mkdirSync(snapDir, { recursive: true });
    const body = Buffer.from(`snap-${opts.snapshotTag ?? tag}`);
    const name = `init.${sha(body).slice(0, 16)}.snapz`;
    fs.writeFileSync(path.join(snapDir, name), body);
    const entry: Record<string, unknown> = { name: "init", url: `/snapshots/${name}`, digest: `sha256:${sha(body)}`, bytes: body.length, transfer: body.length, imports: [] };
    if (opts.runtime !== null) entry.runtime = opts.runtime ?? manifest.buildId;
    fs.writeFileSync(path.join(snapDir, "index.json"), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [entry] }, null, 2));
    return { manifest, snapshotFile: name };
  }

  test("copies additively and switches the default manifest atomically", () => {
    const pub = path.join(tmp, "public-1");
    const oldStage = path.join(tmp, "stage-old");
    const newStage = path.join(tmp, "stage-new");
    const old = stageRuntime(oldStage, "old");
    const neu = stageRuntime(newStage, "new");
    expect(run(promote, ["--staging", oldStage, "--public", pub]).status).toBe(0);
    const oldChunks = fs.readdirSync(path.join(pub, "runtime/chunks"));
    expect(oldChunks.length).toBeGreaterThan(0);
    const dry = run(promote, ["--staging", newStage, "--public", pub, "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toMatch(/DRY RUN/);
    // the dry run changed nothing
    expect(JSON.parse(fs.readFileSync(path.join(pub, "runtime/runtime-manifest.json"), "utf8")).buildId).toBe(old.manifest.buildId);
    expect(fs.readdirSync(path.join(pub, "runtime/chunks"))).toEqual(oldChunks);
    const leftover = path.join(pub, "snapshots", `index.${old.manifest.buildId}.json`);
    expect(fs.existsSync(leftover)).toBe(false); // the first promote wrote no copy either (D2)
    fs.writeFileSync(leftover, "an earlier promote's copy\n");
    const real = run(promote, ["--staging", newStage, "--public", pub]);
    expect(real.status).toBe(0);
    expect(fs.readFileSync(leftover, "utf8")).toBe("an earlier promote's copy\n");
    // a public tree that publishes no profiles: nothing to re-point, nothing invented
    expect(real.stdout).toMatch(/kernel-only: no profiles\/index\.json/);
    expect(fs.existsSync(path.join(pub, "profiles"))).toBe(false);
    const chunks = fs.readdirSync(path.join(pub, "runtime/chunks"));
    for (const f of oldChunks) expect(chunks).toContain(f); // never deletes
    for (const file of Object.values(neu.manifest.files) as { chunks: { url: string }[] }[]) {
      for (const c of file.chunks) expect(chunks).toContain(path.basename(c.url));
    }
    expect(JSON.parse(fs.readFileSync(path.join(pub, "runtime/runtime-manifest.json"), "utf8")).buildId).toBe(neu.manifest.buildId);
    expect(fs.existsSync(path.join(pub, `runtime/runtime-manifest.${old.manifest.buildId}.json`))).toBe(true);
    expect(fs.existsSync(path.join(pub, `runtime/runtime-manifest.${neu.manifest.buildId}.json`))).toBe(true);
    // snapshots: both content-addressed files present, index switched, paired
    expect(fs.existsSync(path.join(pub, "snapshots", old.snapshotFile))).toBe(true);
    expect(fs.existsSync(path.join(pub, "snapshots", neu.snapshotFile))).toBe(true);
    const idx = JSON.parse(fs.readFileSync(path.join(pub, "snapshots/index.json"), "utf8"));
    expect(idx.snapshots[0].runtime).toBe(neu.manifest.buildId);
    expect(fs.readdirSync(path.join(pub, "runtime")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // D2: no per-build index copy is written; the one an earlier promote left is left alone
    expect(fs.readdirSync(path.join(pub, "snapshots")).filter((f) => /^(profiles-)?index\..+\.json$/.test(f))).toEqual([`index.${old.manifest.buildId}.json`]);
  });

  test("a staged per-build copy written by the bake is neither copied nor checked (D2)", () => {
    // A real bake (FAKE runner, no wasm) into the staged snapshots dir of a staged runtime of the same lean.wasm.
    const stage = path.join(tmp, "stage-baked-copy");
    const bin = fakeBin("p-baked");
    const manifest = stageChunks(bin, path.join(stage, "runtime"));
    const art = path.join(tmp, "stage1-baked");
    fs.mkdirSync(path.join(art, "bin"), { recursive: true });
    fs.copyFileSync(path.join(bin, "lean.wasm"), path.join(art, "bin/lean.wasm"));
    const runner = path.join(tmp, "fake-runner-baked.mjs");
    // Its save is one whole v3 region (header with data_size, the data, 0 closures, 0 libraries): the bake checks it (HARDENING #96).
    fs.writeFileSync(runner, `import fs from "node:fs"; import path from "node:path";
const a = process.argv.slice(2); const work = a[a.indexOf("--work") + 1];
const head = Buffer.alloc(96); head.write("olean", 0, "latin1"); head[5] = 3; const body = Buffer.from("a raw region"); head.writeBigUInt64LE(BigInt(body.length), 88);
fs.writeFileSync(path.join(work, a.find((x) => x.startsWith("--incr-header-save=")).split("=")[1].replace(/^\\/work\\//, "")), Buffer.concat([head, body, Buffer.alloc(8)]));
`);
    const snapshots = path.join(stage, "snapshots");
    const baked = run(baker, ["--artifact", art, "--out", snapshots, "--work", path.join(tmp, "work-baked"), "--runner", runner]);
    expect(baked.status, baked.stderr).toBe(0);
    const id = manifest.buildId;
    const stagedCopy = fs.readFileSync(path.join(snapshots, `index.${id}.json`));
    expect(stagedCopy).toEqual(fs.readFileSync(path.join(snapshots, "index.json")));
    const pub = path.join(tmp, "public-baked-copy");
    const r = run(promote, ["--staging", stage, "--public", pub]);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(path.join(pub, "snapshots/index.json"))).toEqual(stagedCopy);
    // the staged copy is not copied in, and no copy is switched in its place
    expect(fs.existsSync(path.join(pub, `snapshots/index.${id}.json`))).toBe(false);
    expect(planLines(r.stdout).filter((l) => l.includes(`index.${id}.json`))).toEqual([]);
    // a stale staged copy (hand-edited, or a crash between the bake's renames) is neither used nor refused
    fs.writeFileSync(path.join(snapshots, `index.${id}.json`), "{\"stale\": true}");
    const pub2 = path.join(tmp, "public-baked-stale");
    const r2 = run(promote, ["--staging", stage, "--public", pub2]);
    expect(r2.status, r2.stderr).toBe(0);
    expect(fs.readFileSync(path.join(pub2, "snapshots/index.json"))).toEqual(stagedCopy);
    expect(fs.existsSync(path.join(pub2, `snapshots/index.${id}.json`))).toBe(false);
  });

  test("refuses a staged chunk or snapshot whose bytes do not match its recorded digest", () => {
    const pub = path.join(tmp, "public-3");
    const stage = path.join(tmp, "stage-truncated");
    const { manifest, snapshotFile } = stageRuntime(stage, "tr");
    const firstFile = Object.values(manifest.files as Record<string, { chunks: { url: string }[] }>)[0]!;
    const chunk = path.join(stage, "runtime/chunks", path.basename(firstFile.chunks[0]!.url));
    const whole = fs.readFileSync(chunk);
    fs.writeFileSync(chunk, whole.subarray(0, whole.length - 1)); // truncated by one byte
    const r = run(promote, ["--staging", stage, "--public", pub, "--dry-run"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/chunk .* is \d+ bytes, manifest says|has sha256/);
    expect(fs.existsSync(pub)).toBe(false);
    fs.writeFileSync(chunk, whole);
    fs.appendFileSync(path.join(stage, "snapshots", snapshotFile), "!"); // snapshot digest drift
    const s = run(promote, ["--staging", stage, "--public", pub, "--dry-run"]);
    expect(s.status).toBe(2);
    expect(s.stderr).toMatch(/snapshot init: .* has sha256/);
  });

  test("the same pairing promoted again with one more entry, then without it (adopt-full's --promote and its put-back of the curated set): additive both ways, the index switched each time", () => {
    // HARDENING #100: adopt-full.sh re-runs this promote on the staged set with `full` added, and a failed promote
    // re-runs it on the curated set; both lean on it being additive and idempotent at one pairing.
    const stage = path.join(tmp, "stage-full");
    const pub = path.join(tmp, "public-full");
    const { manifest } = stageRuntime(stage, "full");
    expect(run(promote, ["--staging", stage, "--public", pub]).status).toBe(0);
    const chunks = fs.readdirSync(path.join(pub, "runtime/chunks")).sort();
    const indexPath = path.join(stage, "snapshots/index.json");
    const curatedText = fs.readFileSync(indexPath, "utf8");
    const body = Buffer.from("the whole-Mathlib region");
    const fullFile = `full.${sha(body).slice(0, 16)}.snapz`;
    fs.writeFileSync(path.join(stage, "snapshots", fullFile), body);
    const idx = JSON.parse(curatedText);
    idx.snapshots.push({ name: "full", url: `/snapshots/${fullFile}`, digest: `sha256:${sha(body)}`, bytes: 4096, transfer: body.length, imports: ["QED64.Essential", "Mathlib"], runtime: manifest.buildId, roots: ["Mathlib"], optIn: true });
    fs.writeFileSync(indexPath, JSON.stringify(idx, null, 2));
    const names = () => JSON.parse(fs.readFileSync(path.join(pub, "snapshots/index.json"), "utf8")).snapshots.map((e: { name: string }) => e.name);
    const withFull = run(promote, ["--staging", stage, "--public", pub]);
    expect(withFull.status, withFull.stderr).toBe(0);
    expect(planLines(withFull.stdout).filter((l) => /^copy {2}.*full\..*snapz$/.test(l))).toHaveLength(1);
    expect(planLines(withFull.stdout).filter((l) => /^keep {2}.*init\..*snapz$/.test(l))).toHaveLength(1);
    expect(names()).toEqual(["init", "full"]);
    expect(fs.readdirSync(path.join(pub, "runtime/chunks")).sort()).toEqual(chunks);
    // the put-back: the curated index again, promoted; full's region stays (additive), the index no longer names it
    fs.writeFileSync(indexPath, curatedText);
    const back = run(promote, ["--staging", stage, "--public", pub]);
    expect(back.status, back.stderr).toBe(0);
    expect(names()).toEqual(["init"]);
    expect(fs.existsSync(path.join(pub, "snapshots", fullFile))).toBe(true);
    const again = run(promote, ["--staging", stage, "--public", pub]);
    expect(again.status, again.stderr).toBe(0);
    expect(planLines(again.stdout).filter((l) => l.startsWith("copy  "))).toEqual([]);
  });

  test("refuses an index whose entries are paired with another runtime, or with none", () => {
    const pub = path.join(tmp, "public-2");
    const mismatched = path.join(tmp, "stage-mismatch");
    stageRuntime(mismatched, "mm", { runtime: "wasm64-0000000000000000" });
    const r = run(promote, ["--staging", mismatched, "--public", pub]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/paired with runtime wasm64-0000000000000000/);
    expect(fs.existsSync(pub)).toBe(false);
    const unpaired = path.join(tmp, "stage-unpaired");
    stageRuntime(unpaired, "up", { runtime: null });
    const u = run(promote, ["--staging", unpaired, "--public", pub]);
    expect(u.status).toBe(2);
    expect(u.stderr).toMatch(/none recorded/);
  });

  // ---- packs: promoted in the SAME step as runtime + snapshots ------------
  const LEAN = "4.34.0-test";
  type PackManifest = { digest: string; content: { release: string; lean: { version: string }; modules: Record<string, unknown>; pack: { url: string; transport: { parts: { url: string; digest: string; byteLength: number }[] } } } };
  const contentDigest = (m: PackManifest) => `sha256:${sha(Buffer.from(JSON.stringify(m.content)))}`;
  const readManifest = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as PackManifest;
  const writeManifest = (file: string, m: PackManifest, rederive = true) => {
    if (rederive) m.digest = contentDigest(m);
    fs.writeFileSync(file, JSON.stringify(m));
  };
  /** The staging layout contract: <stage>/profiles/{index.json, the two
   * manifests, every part by basename}. Packs are REAL pack.mjs output over a
   * tiny fake olean tree, with the URLs re-rooted at /profiles/ and the
   * manifest digest re-derived, as the pack lane does. */
  function stageProfiles(dir: string, tag: string, buildId: string, opts: { leanVersion?: string; indexBuildId?: string } = {}) {
    const out = path.join(dir, "profiles");
    const packs = [
      { id: "core", base: "lean-core", files: { "Init.olean": `init ${tag}`, "Init/Prelude.olean": `prelude ${tag}`, "Init/Prelude.ir": `ir ${tag}` } },
      { id: "essential", base: "mathlib-essential", files: { "Mathlib/Logic/Basic.olean": `logic ${tag}`, "QED64/Essential.olean": `umbrella ${tag}` } },
    ];
    const entries = [];
    const parts: string[] = [];
    for (const p of packs) {
      const lib = path.join(tmp, `lib-${tag}-${p.base}`);
      for (const [relPath, text] of Object.entries(p.files)) {
        fs.mkdirSync(path.dirname(path.join(lib, relPath)), { recursive: true });
        fs.writeFileSync(path.join(lib, relPath), text);
      }
      // fixture oleans are plain text, not compacted regions: --no-imports
      const r = run(packer, ["--lib", lib, "--id", p.base, "--out", out, "--lean-version", opts.leanVersion ?? LEAN, "--no-imports"]);
      expect(r.status).toBe(0);
      const file = path.join(out, `${p.base}.manifest.json`);
      const m = readManifest(file);
      for (const part of m.content.pack.transport.parts) { part.url = `/profiles/${path.basename(part.url)}`; parts.push(path.basename(part.url)); }
      m.content.pack.url = `/profiles/${p.base}.pack.gzip`;
      writeManifest(file, m);
      entries.push({ id: p.id, manifest: `/profiles/${p.base}.manifest.json`, release: m.content.release, modules: Object.keys(m.content.modules).length });
    }
    const index = { schema: "qed64.profile-index/v1", runtime: { buildId: opts.indexBuildId ?? buildId, leanVersion: opts.leanVersion ?? LEAN }, profiles: entries };
    fs.writeFileSync(path.join(out, "index.json"), JSON.stringify(index, null, 2));
    return { parts, index, coreManifest: path.join(out, "lean-core.manifest.json"), essentialManifest: path.join(out, "mathlib-essential.manifest.json") };
  }
  function stagePairing(dir: string, tag: string, opts: { leanVersion?: string; packLeanVersion?: string; indexBuildId?: string } = {}) {
    const rt = stageRuntime(dir, tag, { leanVersion: opts.leanVersion ?? LEAN });
    const packs = stageProfiles(dir, tag, rt.manifest.buildId, { leanVersion: opts.packLeanVersion ?? opts.leanVersion ?? LEAN, indexBuildId: opts.indexBuildId });
    return { ...rt, ...packs };
  }
  /** Every file under a tree with its bytes' digest — "nothing was written". */
  function treeState(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full); else out[path.relative(dir, full)] = sha(fs.readFileSync(full));
      }
    };
    if (fs.existsSync(dir)) walk(dir);
    return out;
  }
  const planLines = (stdout: string) => stdout.split("\n").filter((l) => /^(copy|keep|fix|swap) /.test(l));

  test("packs promote in the same step: parts additive, manifests + index switched after every part, dry-run exact", () => {
    const pub = path.join(tmp, "public-packs");
    const old = stagePairing(path.join(tmp, "stage-packs-old"), "pk-old");
    const neu = stagePairing(path.join(tmp, "stage-packs-new"), "pk-new");
    expect(old.parts).not.toEqual(neu.parts); // different bytes → different content-addressed names
    expect(run(promote, ["--staging", path.join(tmp, "stage-packs-old"), "--public", pub]).status).toBe(0);
    const before = treeState(pub);
    for (const part of old.parts) expect(before[`profiles/${part}`]).toBeDefined();

    const dry = run(promote, ["--staging", path.join(tmp, "stage-packs-new"), "--public", pub, "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(dry.stdout).toMatch(/DRY RUN — would promote runtime/);
    expect(dry.stdout).toMatch(/would promote 2 profile\(s\): core \(2 modules, 1 part\(s\)/);
    expect(treeState(pub)).toEqual(before); // the dry run wrote nothing — no temp files either

    const real = run(promote, ["--staging", path.join(tmp, "stage-packs-new"), "--public", pub]);
    expect(real.status).toBe(0);
    // the dry run's plan IS the real run's plan
    expect(planLines(dry.stdout)).toEqual(planLines(real.stdout));
    const plan = planLines(real.stdout);
    for (const part of neu.parts) expect(plan.some((l) => l.startsWith("copy ") && l.endsWith(`profiles/${part}`))).toBe(true);
    // ORDER: every content-addressed file lands before the first mutable file
    // switches, and the profile index — the commit record — switches last.
    const firstSwap = plan.findIndex((l) => l.startsWith("swap "));
    expect(plan.slice(firstSwap).every((l) => l.startsWith("swap "))).toBe(true);
    expect(plan.at(-1)).toMatch(/^swap .*profiles\/index\.json$/);
    const swapOf = (suffix: string) => plan.findIndex((l) => l.startsWith("swap ") && l.endsWith(suffix));
    expect(swapOf("profiles/lean-core.manifest.json")).toBeLessThan(swapOf("runtime/runtime-manifest.json"));
    expect(swapOf("snapshots/index.json")).toBeLessThan(swapOf("runtime/runtime-manifest.json"));
    // D2: no per-build index copy among the switches; the default runtime manifest is the last before the record
    expect(plan.at(-2)).toMatch(/^swap .*runtime\/runtime-manifest\.json$/);

    const after = treeState(pub);
    for (const [file, digest] of Object.entries(before)) {
      // additive: nothing deleted; content-addressed files byte-identical
      expect(after[file]).toBeDefined();
      if (/\.part-\d+$|\.snapz$/.test(file)) expect(after[file]).toBe(digest);
    }
    for (const part of neu.parts) expect(after[`profiles/${part}`]).toBe(sha(fs.readFileSync(path.join(tmp, "stage-packs-new/profiles", part))));
    // the manifests and the index are the staged BYTES (they are committed to git as the trust anchor)
    expect(after["profiles/lean-core.manifest.json"]).toBe(sha(fs.readFileSync(neu.coreManifest)));
    expect(after["profiles/mathlib-essential.manifest.json"]).toBe(sha(fs.readFileSync(neu.essentialManifest)));
    const idx = JSON.parse(fs.readFileSync(path.join(pub, "profiles/index.json"), "utf8"));
    expect(idx.runtime).toEqual({ buildId: neu.manifest.buildId, leanVersion: LEAN });
    // D2: no profile index copy under snapshots/, for either runtime
    expect(Object.keys(after).filter((f) => f.startsWith("snapshots/profiles-index."))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(pub, "runtime/runtime-manifest.json"), "utf8")).buildId).toBe(neu.manifest.buildId);
    expect(Object.keys(after).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    // the raw .pack that pack.mjs leaves beside the parts is staging-only
    expect(Object.keys(after).filter((f) => f.endsWith(".pack"))).toEqual([]);
    expect(real.stdout).toMatch(/pack part file\(s\) under public\/profiles are referenced by no manifest \(left in place\)/);

    // what was promoted is a release verify-release accepts, index pairing included
    const verified = run(verifyRelease, ["--public", pub]);
    expect(verified.stdout).toMatch(/RELEASE VERIFIED/);
    expect(verified.status).toBe(0);
    // idempotent: a rerun keeps every content-addressed file and re-switches
    const again = run(promote, ["--staging", path.join(tmp, "stage-packs-new"), "--public", pub]);
    expect(again.status).toBe(0);
    expect(planLines(again.stdout).filter((l) => l.startsWith("copy "))).toEqual([]);
    expect(treeState(pub)).toEqual(after);
  }, 180_000);

  test("refuses staged packs that are mispaired, incomplete, or not the bytes their manifest names — before touching anything", () => {
    const pub = path.join(tmp, "public-packs-refused");
    const refuse = (stage: string, why: RegExp) => {
      const r = run(promote, ["--staging", stage, "--public", pub]); // a REAL run: nothing may be written
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(why);
      expect(fs.existsSync(pub)).toBe(false); // not even the (valid) runtime chunks were copied
    };
    // index paired with another runtime
    const mismatch = path.join(tmp, "stage-packs-mismatch");
    stagePairing(mismatch, "pk-mm", { indexBuildId: "wasm64-0000000000000000" });
    refuse(mismatch, /staged profile index is paired with runtime wasm64-0000000000000000, not wasm64-/);

    const stage = path.join(tmp, "stage-packs-bad");
    const good = stagePairing(stage, "pk-bad");
    const part = path.join(stage, "profiles", good.parts[0]!);
    const whole = fs.readFileSync(part);
    // missing part
    fs.rmSync(part);
    refuse(stage, /profile core: manifest lists \/profiles\/.* but .* is absent/);
    // truncated part
    fs.writeFileSync(part, whole.subarray(0, whole.length - 1));
    refuse(stage, /part .* is \d+ bytes, manifest says \d+/);
    // right size, wrong bytes
    const flipped = Buffer.from(whole); flipped[flipped.length - 1] = whole[whole.length - 1]! ^ 0xff;
    fs.writeFileSync(part, flipped);
    refuse(stage, /profile core: part .* has sha256 .* manifest says/);
    fs.writeFileSync(part, whole);
    // manifest edited after packing without re-deriving its digest
    const pristine = fs.readFileSync(good.coreManifest);
    const edited = readManifest(good.coreManifest);
    edited.content.pack.url = "/profiles/somewhere-else.pack.gzip";
    writeManifest(good.coreManifest, edited, false);
    refuse(stage, /profile core: manifest digest is .* its content hashes to/);
    // pack.mjs's bare part names (never re-rooted at /profiles/): would 404 in the page
    const bare = readManifest(good.coreManifest);
    for (const p of bare.content.pack.transport.parts) p.url = path.basename(p.url);
    writeManifest(good.coreManifest, bare);
    refuse(stage, /profile core part: url ".*" is not \/profiles\/<file>/);
    // index entry that does not describe its manifest
    fs.writeFileSync(good.coreManifest, pristine);
    const indexFile = path.join(stage, "profiles/index.json");
    const pristineIndex = fs.readFileSync(indexFile);
    const idx = JSON.parse(pristineIndex.toString());
    idx.profiles[0].modules += 1;
    fs.writeFileSync(indexFile, JSON.stringify(idx));
    refuse(stage, /profile core: index says 3 modules, manifest has 2/);
    // no core profile: the page cannot boot
    idx.profiles.shift();
    fs.writeFileSync(indexFile, JSON.stringify(idx));
    refuse(stage, /no `core` profile/);
    // a half-staged pack lane is not a kernel-only promote
    fs.rmSync(indexFile);
    refuse(stage, /profiles exists but has no index\.json/);
    // restored, the very same staging promotes
    fs.writeFileSync(indexFile, pristineIndex);
    expect(run(promote, ["--staging", stage, "--public", pub, "--dry-run"]).status).toBe(0);

    // two profiles naming ONE manifest: every per-entry check passes, and the
    // switch phase would rename the same temp file twice (half-switched tree)
    const dupIndex = JSON.parse(pristineIndex.toString());
    dupIndex.profiles.push({ ...dupIndex.profiles[0], id: "core-again" });
    fs.writeFileSync(indexFile, JSON.stringify(dupIndex));
    refuse(stage, /two profiles name the same manifest/);
    fs.writeFileSync(indexFile, pristineIndex);

    // packs of another Lean version than the runtime they are staged with
    const versions = path.join(tmp, "stage-packs-version");
    stagePairing(versions, "pk-ver", { packLeanVersion: "4.33.0-pre" });
    refuse(versions, /staged profile index says Lean 4\.33\.0-pre, the staged runtime manifest says Lean 4\.34\.0-test/);
    const vIndexFile = path.join(versions, "profiles/index.json");
    const vIndex = JSON.parse(fs.readFileSync(vIndexFile, "utf8"));
    vIndex.runtime.leanVersion = LEAN; // the index lies; the manifests do not
    fs.writeFileSync(vIndexFile, JSON.stringify(vIndex));
    refuse(versions, /profile core \(staged\) was packed for Lean 4\.33\.0-pre, the runtime being promoted is Lean 4\.34\.0-test/);
  }, 180_000);

  test("a kernel-only promote keeps the served packs and re-points profiles/index.json at the promoted runtime", () => {
    const pub = path.join(tmp, "public-kernel-only");
    const base = stagePairing(path.join(tmp, "stage-ko-base"), "ko-base");
    expect(run(promote, ["--staging", path.join(tmp, "stage-ko-base"), "--public", pub]).status).toBe(0);
    const before = treeState(pub);
    const servedIndex = JSON.parse(fs.readFileSync(path.join(pub, "profiles/index.json"), "utf8"));

    const bumpStage = path.join(tmp, "stage-ko-bump"); // runtime + snapshots only: no profiles/ dir
    const bump = stageRuntime(bumpStage, "ko-bump", { leanVersion: LEAN });
    const dry = run(promote, ["--staging", bumpStage, "--public", pub, "--dry-run"]);
    expect(dry.status).toBe(0);
    expect(planLines(dry.stdout).at(-1)).toMatch(/^swap .*profiles\/index\.json$/);
    expect(dry.stdout).toMatch(/kernel-only: served packs kept, profiles\/index\.json would be re-pointed/);
    expect(treeState(pub)).toEqual(before);

    const real = run(promote, ["--staging", bumpStage, "--public", pub]);
    expect(real.status).toBe(0);
    expect(planLines(real.stdout)).toEqual(planLines(dry.stdout));
    const after = treeState(pub);
    // packs untouched: same manifests, same parts, nothing new under profiles/
    expect(Object.keys(after).filter((f) => f.startsWith("profiles/")).sort()).toEqual(Object.keys(before).filter((f) => f.startsWith("profiles/")).sort());
    for (const f of Object.keys(before)) if (f.startsWith("profiles/") && f !== "profiles/index.json") expect(after[f]).toBe(before[f]);
    const idx = JSON.parse(fs.readFileSync(path.join(pub, "profiles/index.json"), "utf8"));
    expect(idx).toEqual({ ...servedIndex, runtime: { buildId: bump.manifest.buildId, leanVersion: LEAN } });
    // D2: the re-pointed index gets no per-build copy; the default runtime manifest switches just before it
    expect(Object.keys(after).filter((f) => /^snapshots\/(profiles-)?index\..+\.json$/.test(f))).toEqual([]);
    expect(planLines(real.stdout).at(-2)).toMatch(/^swap .*runtime\/runtime-manifest\.json$/);
    expect(servedIndex.runtime.buildId).toBe(base.manifest.buildId);
    expect(run(verifyRelease, ["--public", pub]).status).toBe(0);

    // A kernel-only bump to ANOTHER Lean version would serve oleans the runtime
    // cannot read: refused, and the served pairing stays whole.
    const foreign = path.join(tmp, "stage-ko-foreign");
    stageRuntime(foreign, "ko-foreign", { leanVersion: "4.35.0-test" });
    const f = run(promote, ["--staging", foreign, "--public", pub]);
    expect(f.status).toBe(2);
    expect(f.stderr).toMatch(/profile core \(served, not restaged\) was packed for Lean 4\.34\.0-test, the runtime being promoted is Lean 4\.35\.0-test/);
    expect(treeState(pub)).toEqual(after);

    // verify-release is what notices an index that names another runtime
    // (an interrupted promote, or a runtime installed some other way).
    fs.writeFileSync(path.join(pub, "profiles/index.json"), JSON.stringify({ ...idx, runtime: servedIndex.runtime }, null, 2));
    const stale = run(verifyRelease, ["--public", pub]);
    expect(stale.status).toBe(1);
    expect(stale.stdout).toMatch(/FAIL {2}profile index: runtime wasm64-[0-9a-f]{16} is the served runtime wasm64-[0-9a-f]{16} — rerun promote-staging/);
  }, 180_000);

  test("a torn copy under a content-addressed name is repaired, not kept", () => {
    const pub = path.join(tmp, "public-torn");
    const stage = path.join(tmp, "stage-torn");
    const s = stagePairing(stage, "torn");
    const served = path.join(pub, "profiles", s.parts[0]!);
    fs.mkdirSync(path.dirname(served), { recursive: true });
    fs.writeFileSync(served, "half a part"); // what an interrupted copy used to leave behind
    const r = run(promote, ["--staging", stage, "--public", pub]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`fix   .*profiles/${s.parts[0]!.replace(/\./g, "\\.")}`));
    expect(sha(fs.readFileSync(served))).toBe(sha(fs.readFileSync(path.join(stage, "profiles", s.parts[0]!))));
    expect(run(verifyRelease, ["--public", pub]).status).toBe(0);
  }, 120_000);

  test("refuses any target a symlink sends outside --public (a directory or a file), before writing anything", () => {
    const stage = path.join(tmp, "stage-escape");
    stageRuntime(stage, "esc");
    // runtime/chunks as a DIRECTORY symlink into another tree: this worktree's public/ has exactly that shape
    const pub = path.join(tmp, "public-escape-dir");
    const elsewhere = path.join(tmp, "elsewhere-chunks");
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.mkdirSync(path.join(pub, "runtime"), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(pub, "runtime/chunks"));
    for (const extra of [["--dry-run"], []]) {
      const r = run(promote, ["--staging", stage, "--public", pub, ...extra]);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(new RegExp(`^promote: refusing .*runtime/chunks/lean\\.js\\.[0-9a-f]{20}\\.part-000: it resolves to ${fs.realpathSync(elsewhere).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*, outside --public .* — nothing was written\n$`));
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(fs.readdirSync(path.join(pub, "runtime"))).toEqual(["chunks"]);
    }
    // a mutable file (the default manifest) as a symlink to a file outside: refused, the outside file untouched
    const pub2 = path.join(tmp, "public-escape-file");
    const outsideFile = path.join(tmp, "elsewhere-manifest.json");
    fs.writeFileSync(outsideFile, "the other checkout's manifest");
    fs.mkdirSync(path.join(pub2, "runtime"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(pub2, "runtime/runtime-manifest.json"));
    const f = run(promote, ["--staging", stage, "--public", pub2]);
    expect(f.status).toBe(2);
    expect(f.stderr).toMatch(/refusing .*runtime\/runtime-manifest\.json: it resolves to .*elsewhere-manifest\.json, outside --public/);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("the other checkout's manifest");
    expect(fs.readdirSync(path.join(pub2, "runtime"))).toEqual(["runtime-manifest.json"]);
    // a --public that is itself a symlink, and a symlink that stays inside the tree, are fine
    const realPub = path.join(tmp, "public-real-target");
    fs.mkdirSync(path.join(realPub, "snapshots-real"), { recursive: true });
    fs.symlinkSync("snapshots-real", path.join(realPub, "snapshots"));
    const linkPub = path.join(tmp, "public-link");
    fs.symlinkSync(realPub, linkPub);
    const ok = run(promote, ["--staging", stage, "--public", linkPub]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(fs.readdirSync(path.join(realPub, "snapshots-real")).sort()).toEqual(["index.json", expect.stringMatching(/^init\.[0-9a-f]{16}\.snapz$/)]);
  });

  test("a kernel-only re-point keeps the served profile index's trailing newline (and adds none it lacked)", () => {
    for (const eol of ["\n", ""]) {
      const tag = eol ? "nl" : "nonl";
      const pub = path.join(tmp, `public-eol-${tag}`);
      stagePairing(path.join(tmp, `stage-eol-base-${tag}`), `eol-base-${tag}`);
      expect(run(promote, ["--staging", path.join(tmp, `stage-eol-base-${tag}`), "--public", pub]).status).toBe(0);
      const indexFile = path.join(pub, "profiles/index.json");
      const served = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      fs.writeFileSync(indexFile, JSON.stringify(served, null, 2) + eol); // the tracked file ends in a newline
      const bump = stageRuntime(path.join(tmp, `stage-eol-bump-${tag}`), `eol-bump-${tag}`, { leanVersion: LEAN });
      expect(run(promote, ["--staging", path.join(tmp, `stage-eol-bump-${tag}`), "--public", pub]).status).toBe(0);
      expect(fs.readFileSync(indexFile, "utf8")).toBe(JSON.stringify({ ...served, runtime: { buildId: bump.manifest.buildId, leanVersion: LEAN } }, null, 2) + eol);
    }
  }, 120_000);
});

describe("verify-release reads a v2 (gzip) runtime (org.lean-browser64.runtime/v2, architecture review M3)", () => {
  /** A minimal public tree: a v2 runtime manifest of fakeBin's files, each gzipped as one part (lean.wasm in two parts
   * with `split`; served raw with `plain`), the parts, and an empty profile index paired with it. */
  function v2Tree(tag: string, edit: (m: { files: Record<string, { bytes: number; encoding?: string; chunks: { decodedBytes?: number }[] }> }) => void = () => {}, opts: { split?: boolean; plain?: boolean } = {}) {
    const bin = fakeBin(`v2-${tag}`);
    const pub = path.join(tmp, `public-v2-${tag}`);
    fs.mkdirSync(path.join(pub, "runtime/chunks"), { recursive: true });
    const files: Record<string, unknown> = {};
    for (const name of ["lean.js", "lean.wasm"]) {
      const whole = fs.readFileSync(path.join(bin, name));
      const slices = opts.split && name === "lean.wasm" ? [whole.subarray(0, 3), whole.subarray(3)] : [whole];
      const chunks = slices.map((slice, i) => {
        const wire = opts.plain && name === "lean.wasm" ? Buffer.from(slice) : gzipSync(slice, { level: 9 });
        const file = `${name}.${sha(wire).slice(0, 20)}.part-${String(i).padStart(3, "0")}`;
        fs.writeFileSync(path.join(pub, "runtime/chunks", file), wire);
        return { url: `/runtime/chunks/${file}`, bytes: wire.length, sha256: sha(wire), decodedBytes: slice.length };
      });
      files[name] = { bytes: whole.length, sha256: sha(whole), encoding: "gzip", chunks };
    }
    const manifest = {
      schema: "org.lean-browser64.runtime/v2", buildId: runtimeBuildId(fs.readFileSync(path.join(bin, "lean.wasm"))), leanVersion: "4.36.0-test",
      sourceRevision: "test", target: "wasm64-unknown-emscripten", pointerBits: 64, memory: { initialBytes: 134217728, maximumBytes: 17179869184, shared: true }, files,
    };
    edit(manifest as unknown as Parameters<typeof edit>[0]);
    fs.writeFileSync(path.join(pub, "runtime/runtime-manifest.json"), JSON.stringify(manifest, null, 2));
    fs.mkdirSync(path.join(pub, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(pub, "profiles/index.json"), JSON.stringify({ schema: "qed64.profile-index/v1", runtime: { buildId: manifest.buildId, leanVersion: manifest.leanVersion }, profiles: [] }, null, 2));
    return pub;
  }

  test("a v2 tree verifies: each part as served, then inflated; the whole-file digest over the inflated bytes", () => {
    const r = run(verifyRelease, ["--public", v2Tree("ok")]);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/^ ok {3}runtime manifest: schema org\.lean-browser64\.runtime\/v2$/m);
    expect(r.stdout).toMatch(/^ ok {3}lean\.wasm: encoding gzip, parts decode to \d+ bytes in 16777216-byte slices$/m);
    expect(r.stdout).toMatch(/^ ok {3}lean\.wasm: whole-file digest$/m);
    expect(r.stdout).toMatch(/RELEASE VERIFIED/);
  });

  test("a corrupted v2 tree fails: a decodedBytes off by one, a part that is not gzip, a part but the last that is not 16 MiB, an encoding or schema it does not read", () => {
    const off = run(verifyRelease, ["--public", v2Tree("off", (m) => { m.files["lean.wasm"]!.chunks[0]!.decodedBytes! += 1; })]);
    expect(off.status).toBe(1);
    expect(off.stdout).toMatch(/^FAIL {2}lean\.wasm: 1 chunks$/m);
    expect(off.stdout).toMatch(/^FAIL {2}lean\.wasm: its parts decode to \d+ bytes, the file is \d+$/m);
    // served exactly as the manifest pins it (sha256 and size), but not a gzip member
    const plain = run(verifyRelease, ["--public", v2Tree("plain", () => {}, { plain: true })]);
    expect(plain.status).toBe(1);
    expect(plain.stdout).toMatch(/^FAIL {2}lean\.wasm: 1 chunks$/m);
    expect(plain.stdout).toMatch(/^FAIL {2}lean\.wasm: whole-file digest$/m);
    // every part but the last decodes to exactly 16 MiB (the v1 chunk size): the bytes are right, the slicing is not
    const split = run(verifyRelease, ["--public", v2Tree("split", () => {}, { split: true })]);
    expect(split.status).toBe(1);
    expect(split.stdout).toMatch(/^FAIL {2}lean\.wasm: chunk 0 decodes to 3 bytes; every part but the last decodes to exactly 16777216, the last to at most that$/m);
    expect(split.stdout).toMatch(/^ ok {3}lean\.wasm: 2 chunks$/m);
    expect(split.stdout).toMatch(/^ ok {3}lean\.wasm: whole-file digest$/m);
    const br = run(verifyRelease, ["--public", v2Tree("br", (m) => { m.files["lean.js"]!.encoding = "br"; })]);
    expect(br.status).toBe(1);
    expect(br.stdout).toMatch(/^FAIL {2}lean\.js: encoding "br" is not one org\.lean-browser64\.runtime\/v2 allows \(identity, gzip\)$/m);
    const v9 = run(verifyRelease, ["--public", v2Tree("v9", (m) => { (m as { schema?: string }).schema = "org.lean-browser64.runtime/v9"; })]);
    expect(v9.status).toBe(1);
    expect(v9.stdout).toMatch(/^FAIL {2}runtime manifest: schema org\.lean-browser64\.runtime\/v9$/m);
  });
});

describe("snapshot index schema", () => {
  test("accepts entries with and without `runtime`, rejects a non-string one", async () => {
    const mk = (entry: Record<string, unknown>) =>
      new Response(JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [entry] }), { status: 200 }); // a real Response: the loader reads text (to tell HTML from JSON)
    const base = { name: "init", url: "/snapshots/init.snapz", bytes: 1, imports: [] };
    const fetchWith = async (entry: Record<string, unknown>) => {
      const saved = globalThis.fetch;
      globalThis.fetch = (async () => mk(entry)) as typeof fetch;
      try { return await fetchSnapshotIndex(); } finally { globalThis.fetch = saved; }
    };
    expect((await fetchWith(base))?.snapshots[0]?.runtime).toBeUndefined();
    expect((await fetchWith({ ...base, runtime: "wasm64-dca2763359db27e7" }))?.snapshots[0]?.runtime).toBe("wasm64-dca2763359db27e7");
    expect(await fetchWith({ ...base, runtime: 42 })).toBeNull();
  });

  test("the served index (public/snapshots/index.json) names the default manifest's runtime", () => {
    const served = path.join(root, "public/snapshots/index.json");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "public/runtime/runtime-manifest.json"), "utf8"));
    const index = JSON.parse(fs.readFileSync(served, "utf8"));
    expect(index.snapshots.length).toBeGreaterThan(0);
    for (const s of index.snapshots) expect(s.runtime).toBe(manifest.buildId);
  });
});
