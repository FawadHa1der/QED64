// pipeline/release/adopt-full.sh, the adopt step of All of Mathlib (HARDENING #100; docs/REBUILD.md §3c), run for real
// against FAKES, and the decisions of its helper pipeline/release/full-checks.mjs, called directly. The script,
// full-checks.mjs, adopt-helper.mjs, promote-staging.mjs, gen-umbrella.mjs, lib/snapshots.ts and
// frontend/src/library-choice.ts are the real ones, copied into a throwaway checkout under the OS temp dir with a
// completed curated adoption of a made-up release (a record with a valid self-digest, its pack manifests and lists, a
// staged runtime and curated snapshot set, an isolated --public promoted from it by the real promote-staging.mjs). The
// lean4-wasm64 tools (fetch, unpack), bake-snapshot, snapshot-probe, resident-probe and the `import all` audit are fakes
// that record their argv; `df`, `du` and `vm_stat` are fakes first on PATH, so the disk floors and the memory watchdog
// run on GNU hosts too. The signal tests slow promote-staging's put-back or one `rm` down, start the script in its own
// process group and signal it; a stub `rm` also fails the removals under a given dir. scripts/r2-full-cleanup.sh, the R2
// clean-up the landing names, runs in a throwaway git checkout against a stubbed rclone and curl. Nothing here boots wasm
// or touches the network.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as lib from "../../lib/snapshots";
import { releaseDigest } from "../../pipeline/release/adopt-helper.mjs";
import {
  ENTRY_KEYS, PACKS, TABLE_LIMIT, buildD1Probe, checkEntry, checkReceipt, coverage, d1Verdict, expectedErrorLines, fingerprint,
  patchAtLeast, plainOverlay, planProblems, type Entry, type Index, type OptInGate,
} from "../../pipeline/release/full-checks.mjs";

const root = path.resolve(__dirname, "../..");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const ID = "lean-v9.9.9-abc1234", BID = "wasm64-0123456789abcdef", LEAN = "9.9.9";
const MATHLIB_COMMIT = "ef".repeat(20);
const ROOTS = lib.LEGACY_UMBRELLA_ROOTS.join(",");
const LABEL = "All of Mathlib (experimental)";
const IMPORTS = ["QED64.Essential", "Mathlib"];
const OK: OptInGate = { rules: 1, page: 1 };

// ---------------------------------------------------------------------------------------- the fixture release --
type Graph = Record<string, Record<string, string[]>>;
const GRAPH: Graph = {
  "lean-core": { Init: ["Init.Prelude"], "Init.Prelude": [] },
  "mathlib-essential": { "Lean.A": [], "Mathlib.Tactic.Ess": ["Lean.A"] },
  "mathlib-game-extra": { "Mathlib.G": ["Mathlib.Tactic.Ess"] },
  "mathlib-rest": { Mathlib: ["Mathlib.R", "Mathlib.G", "Mathlib.Tactic.Ess"], "Mathlib.R": ["Mathlib.G", "Batteries.B"], "Batteries.B": [] },
};
// expected receipt: union 8; closureMathlib 8; mathlibModules 4; expectedModules 9;
// beyondCurated ["Batteries.B", "Mathlib", "Mathlib.G", "Mathlib.R"]
const ROOTS_OF: Record<string, string[]> = { "lean-core": ["Init"], "mathlib-essential": ["Mathlib.Tactic.Ess"], "mathlib-game-extra": [], "mathlib-rest": ["Mathlib"], "lean-lib": ["Init"] };
const releaseOf = (id: string, suffix = BID) => `${id}-${id === "lean-core" || id === "lean-lib" ? LEAN : "abc1234"}-${suffix}`;
type Manifest = { format: string; version: number; digest: string; content: Record<string, any> };
function makeManifest(id: string, modules: Record<string, string[]>, release = releaseOf(id)): Manifest {
  const part = { url: `/profiles/${id}.pack.gzip.${sha(`part-${id}`).slice(0, 20)}.part-000`, digest: `sha256:${sha(`part-${id}`)}`, byteLength: 10 };
  const content = {
    release,
    lean: { version: LEAN, target: "wasm64-unknown-emscripten", gitRevision: "abc1234" },
    pack: { url: `/profiles/${id}.pack.gzip`, digest: `sha256:${sha(`raw-${id}`)}`, byteLength: 1000, transport: { encoding: "gzip", digest: part.digest, byteLength: 10, parts: [part] } },
    modules: Object.fromEntries(Object.entries(modules).map(([m, imports]) => [m, { imports, artifacts: {} }])),
    roots: ROOTS_OF[id],
  };
  return { format: "browser64.artifact-manifest", version: 1, digest: `sha256:${sha(JSON.stringify(content))}`, content };
}
const redigest = (m: Manifest) => { m.digest = `sha256:${sha(JSON.stringify(m.content))}`; return m; };
/** The release record (lean4-wasm64.release/v1), unsealed: the four packs and lean-lib, kernel.patch 0050. */
function makeRecord(graph: Graph = GRAPH): Record<string, any> {
  return {
    schema: "lean4-wasm64.release/v1",
    id: ID,
    lean: { version: LEAN },
    kernel: { commit: "ab".repeat(20), patch: "0050" },
    runtime: { buildId: BID },
    packs: [...PACKS, "lean-lib"].map((id) => ({
      id, manifest: `profiles/${id}.manifest.json`, release: releaseOf(id), modules: Object.keys(graph[id] ?? { Init: [] }).length,
      rawBytes: 1000, rawSha256: sha(`raw-${id}`), roots: ROOTS_OF[id],
      lean: { version: LEAN, compiler: id === "lean-core" || id === "lean-lib" ? "aa".repeat(20) : "cd".repeat(20), gitRevision: "abc1234" },
      ...(id.startsWith("mathlib") ? { mathlib: { commit: MATHLIB_COMMIT } } : {}),
    })),
    mathlib: { commit: MATHLIB_COMMIT },
    modules: { essential: "lists/essential-modules.txt", extra: "lists/extra-modules.txt", rest: "lists/rest-modules.txt" },
  };
}
/** The record with its self-digest (adopt-helper's releaseDigest). */
const seal = (r: Record<string, any>) => { const { digest: _old, ...rest } = r; return { ...rest, digest: releaseDigest(rest) }; };
/** checkReceipt's inputs for a graph, every part consistent with it. */
function fixture(graph: Graph = GRAPH) {
  const manifests: Record<string, Manifest> = Object.fromEntries(PACKS.map((id) => [id, makeManifest(id, graph[id]!)]));
  return { manifests, record: makeRecord(graph), lists: { rest: Object.keys(graph["mathlib-rest"]!), extra: Object.keys(graph["mathlib-game-extra"]!) } };
}
const receiptOf = (f: ReturnType<typeof fixture>, leanVersion = LEAN) => checkReceipt({ record: f.record, manifests: f.manifests, lists: f.lists, leanVersion, buildId: BID });

// The curated set: init and mathlib, paired with BID, as the curated adoption staged them.
const snapEntry = (name: string, body: Buffer, bytes: number, extra: Record<string, unknown> = {}): Entry =>
  ({ name, url: `/snapshots/${name}.${sha(body).slice(0, 16)}.snapz`, digest: `sha256:${sha(body)}`, bytes, transfer: body.length, imports: [], runtime: BID, ...extra });
const INIT_BODY = Buffer.from("init-region"), MATHLIB_BODY = Buffer.from("mathlib-region"), FULL_BODY = Buffer.from("full-region");
const INIT_RAW = 100;
const INIT_E = snapEntry("init", INIT_BODY, INIT_RAW);
const MATHLIB_E = snapEntry("mathlib", MATHLIB_BODY, 2048, { imports: ["QED64.Essential"], roots: [...lib.LEGACY_UMBRELLA_ROOTS] });
const CURATED_TEXT = JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [INIT_E, MATHLIB_E] }, null, 2);
const D16 = sha(FULL_BODY).slice(0, 16);
const FULL_E: Entry = {
  name: "full", url: `/snapshots/full.${D16}.snapz`, digest: `sha256:${sha(FULL_BODY)}`, bytes: 4096, transfer: FULL_BODY.length, imports: IMPORTS, runtime: BID,
  roots: [...lib.LEGACY_UMBRELLA_ROOTS], label: LABEL, initialBytes: 3758096384, maximumBytes: 8589934592, optIn: true,
};
const CHUNK = Buffer.from("\0asm-fake-lean-wasm");
const RUNTIME_TEXT = JSON.stringify({
  schema: "org.lean-browser64.runtime/v1", buildId: BID, leanVersion: LEAN,
  files: { "lean.wasm": { bytes: CHUNK.length, sha256: sha(CHUNK), chunks: [{ url: `/runtime/chunks/lean.wasm.${sha(CHUNK).slice(0, 20)}.part-000`, bytes: CHUNK.length, sha256: sha(CHUNK) }] } },
}, null, 2);

// ---------------------------------------------------------------------------------------------- the fakes --
// Lines of plain strings (no template literals here, so the fakes' own `${…}` stay theirs).
const RECORD_ARGV = (name: string) => `fs.appendFileSync(path.join(process.env.FAKE_LOG, "${name}.log"), JSON.stringify(process.argv.slice(2)) + "\\n");`;
const FAKE_BAKE = [
  'import fs from "node:fs"; import path from "node:path"; import { createHash } from "node:crypto";',
  "const a = process.argv.slice(2), log = process.env.FAKE_LOG;",
  'fs.appendFileSync(path.join(log, "bake.log"), JSON.stringify({ argv: a, execArgv: process.execArgv, pid: process.pid, runner: process.env.QED64_RUNNER ?? null }) + "\\n");',
  'const val = (n) => { const i = a.indexOf("--" + n); return i >= 0 ? a[i + 1] : undefined; };',
  'if (process.env.FAKE_FAIL === "bake") { console.error("bake-snapshot: the runner exited 1"); process.exit(1); }',
  'if (process.env.FAKE_SLOW === "bake") {',
  '  fs.writeFileSync(path.join(log, "slow.running"), String(process.pid));',
  '  process.on("SIGTERM", () => { fs.writeFileSync(path.join(log, "bake.signal"), "TERM"); fs.rmSync(path.join(log, "slow.running"), { force: true }); process.exit(143); });',
  "  setTimeout(() => process.exit(0), 60000);",
  "} else {",
  '  console.log("[DEBUG:PROGRESS] Loading 9 modules...");',
  '  const old = process.env.FAKE_BAKE_OLD === "1";',
  '  if (old) console.error("bake-snapshot: WARNING — unknown flag --opt-in ignored");',
  '  const name = val("name"), work = val("work"), out = val("out");',
  '  fs.writeFileSync(path.join(work, name + ".snap"), Buffer.alloc(4096, 7));',
  '  const body = Buffer.from("full-region"), hex = createHash("sha256").update(body).digest("hex");',
  '  const file = name + "." + hex.slice(0, 16) + ".snapz";',
  "  fs.writeFileSync(path.join(out, file), body);",
  '  const indexPath = path.join(out, "index.json"), index = JSON.parse(fs.readFileSync(indexPath, "utf8"));',
  '  const imports = (val("probe") ?? "").split("\\n").map((l) => /^import\\s+(\\S+)/.exec(l)?.[1]).filter(Boolean);',
  "  const runtime = index.snapshots[0].runtime;",
  '  const entry = { name, url: "/snapshots/" + file, digest: "sha256:" + hex, bytes: 4096, transfer: body.length, imports, runtime,',
  '    ...(val("roots") ? { roots: val("roots").split(",") } : {}), ...(val("label") ? { label: val("label") } : {}),',
  '    ...(val("initial-bytes") ? { initialBytes: Number(val("initial-bytes")) } : {}),',
  '    ...(!old && val("maximum-bytes") ? { maximumBytes: Number(val("maximum-bytes")) } : {}),',
  '    ...(!old && a.includes("--opt-in") ? { optIn: true } : {}) };',
  "  index.snapshots = index.snapshots.filter((s) => s.name !== name).concat([entry]);",
  "  fs.writeFileSync(indexPath, JSON.stringify(index, null, 2));",
  '  if (process.env.FAKE_VERDICT === "1") console.error(\'bake-snapshot: verdict {"verdict":"failed"}\');',
  '  console.log("baked " + path.join(out, file) + " (" + body.length + " bytes transfer, 4096 raw); index updated (imports: [" + imports.join(", ") + "], runtime " + runtime + ")");',
  "}",
  "",
].join("\n");
/** snapshot-probe: one error on each line of the probe that a fixture marks `-- expect: error` (the real fixtures mark
 * slim-stress.lean's `Nat.toDigits` case), as Lean prints for those cases; its own copy of the mark's rule. */
const FAKE_PROBE = [
  'import fs from "node:fs"; import path from "node:path";',
  RECORD_ARGV("probe"),
  'const a = process.argv.slice(2), arm = a.includes("--via-mem") ? "region" : "fat";',
  'if (process.env.FAKE_FAIL === "d1-" + arm) { console.log("ABORT: x"); process.exit(3); }',
  'const msg = (data, line, severity) => "[lean:stdout] " + JSON.stringify({ caption: "", data, pos: { line, column: 0 }, severity });',
  'const probe = fs.readFileSync(a[a.indexOf("--probe-file") + 1], "utf8").split("\\n");',
  'const marked = probe.flatMap((l, i) => (/^(?!\\s*--).*\\S[ \\t]+-- expect: error[ \\t]*$/.test(l) ? [i + 1] : []));',
  'if (arm === "region") console.log("load: tag=0 scalar=0 elapsed=1ms");',
  'console.log("compile: tag=0 elapsed=5ms errors=" + marked.length);',
  'console.log(msg("QED64-D1 modules=" + (process.env.FAKE_D1_MODULES ?? 9), 5, "information"));',
  'for (const line of marked) console.log(msg(arm === "fat" && process.env.FAKE_D1_DIFF === "1" ? "another error" : "expected error", line, "error"));',
  "process.exit(1);",
  "",
].join("\n");
const FAKE_RESIDENT = [
  'import fs from "node:fs"; import path from "node:path";',
  RECORD_ARGV("resident"),
  'if (process.env.FAKE_FAIL === "resident") { console.log("RESIDENT PROBE FAIL {}"); process.exit(1); }',
  'console.log("RESIDENT PROBE PASS {}");',
  "",
].join("\n");
const FAKE_AUDIT = [
  'import fs from "node:fs"; import path from "node:path";',
  RECORD_ARGV("audit"),
  "const a = process.argv.slice(2);",
  'if (process.env.FAKE_FAIL === "audit") { console.log("audit failed"); process.exit(1); }',
  'fs.writeFileSync(a[a.indexOf("--edges-out") + 1], process.env.FAKE_EDGES ?? "Mathlib.R\\tMathlib.G\\n");',
  'console.log("import-all audit of " + a[a.indexOf("--audit") + 1] + ": 9 modules, 1 `import all` edge(s)");',
  'console.log("  outside Init/Std/Lean/Lake: 1");',
  "",
].join("\n");
const FAKE_TOOLS = [
  'import fs from "node:fs"; import path from "node:path";',
  RECORD_ARGV("tools"),
  "const a = process.argv.slice(2);",
  'if (a[0] === "--version") { console.log("0.0.0-fake"); process.exit(0); }',
  'const val = (n) => a[a.indexOf("--" + n) + 1];',
  'if (a[0] === "fetch") {',
  '  if (process.env.FAKE_FAIL === "fetch") { console.error("fetch: the release is not reachable"); process.exit(1); }',
  '  const from = val("from"), out = val("out");',
  "  const put = (rel) => {", // a present file with the same bytes is kept, as the package's fetch keeps one of the right digest
  "    const src = path.join(from, rel), dst = path.join(out, rel);",
  "    if (!fs.existsSync(src)) return;",
  "    if (fs.existsSync(dst) && fs.readFileSync(dst).equals(fs.readFileSync(src))) return;",
  "    fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst);",
  "  };",
  '  put("release.json");',
  '  for (const g of val("only").split(",")) {',
  '    if (g === "lists") { for (const f of fs.readdirSync(path.join(from, "lists"))) put("lists/" + f); continue; }',
  '    for (const f of fs.readdirSync(path.join(from, "profiles"))) if (f.startsWith(g + ".")) put("profiles/" + f);',
  "  }",
  '  console.log("fetched " + val("only")); process.exit(0);',
  "}",
  'if (a[0] === "unpack") {',
  '  const slim = a.includes("--slim"), id = path.basename(val("manifest")).replace(/\\.manifest\\.json$/, "");',
  '  if (process.env.FAKE_FAIL === (slim ? "unpack-" : "fat-") + id) { console.error("unpack: " + id + " failed"); process.exit(1); }',
  '  fs.mkdirSync(val("out"), { recursive: true }); fs.writeFileSync(path.join(val("out"), id + ".unpacked"), slim ? "slim" : "fat");',
  '  console.log("unpacked " + id); process.exit(0);',
  "}",
  'console.error("fake tools: " + a[0] + "?"); process.exit(2);',
  "",
].join("\n");
/** df: the Available column is the next value of FAKE_DF_SEQ (KiB, comma list; the last repeats), counted in $FAKE_LOG.
 * A dir at or under FAKE_DF_OTHER is on another filesystem, /dev/other, with FAKE_DF_OTHER_KIB available (not counted). */
const FAKE_DF = [
  "#!/bin/sh",
  "for p; do :; done", // the last argument: the dir
  'if [ -n "${FAKE_DF_OTHER:-}" ]; then case "$p" in "$FAKE_DF_OTHER"|"$FAKE_DF_OTHER"/*)',
  '  echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "/dev/other 1 1 ${FAKE_DF_OTHER_KIB:-104857600} 1% /other"; exit 0;; esac; fi',
  "seq=${FAKE_DF_SEQ:-104857600}",
  'n=$(cat "$FAKE_LOG/df.count" 2>/dev/null || echo 0)',
  'echo $((n + 1)) > "$FAKE_LOG/df.count"',
  "v=; i=0; IFS=,",
  'for x in $seq; do v=$x; i=$((i + 1)); [ "$i" -gt "$n" ] && break; done',
  'echo "Filesystem 1024-blocks Used Available Capacity Mounted on"',
  'echo "/dev/fake 1 1 $v 1% /"',
  "",
].join("\n");
/** du -sk: FAKE_DU_KIB KiB (else 0) for any dir, so a floor can count a tree of gigabytes the test never writes. */
const FAKE_DU = ["#!/bin/sh", "for p; do :; done", 'printf "%s\\t%s\\n" "${FAKE_DU_KIB:-0}" "$p"', ""].join("\n");
/** promote-staging.mjs's stand-in for the signal test (the real one beside it as promote-staging.real.mjs): with
 * FAKE_SLOW_PUTBACK=<ms>, a run without --dry-run first writes $FAKE_LOG/putback.running and waits that long; then the
 * real one runs. */
const SLOW_PROMOTE = [
  'import { spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";',
  "const a = process.argv.slice(2), slow = Number(process.env.FAKE_SLOW_PUTBACK ?? 0);",
  'if (slow > 0 && !a.includes("--dry-run")) {',
  '  fs.writeFileSync(path.join(process.env.FAKE_LOG, "putback.running"), String(process.pid));',
  "  await new Promise((r) => setTimeout(r, slow));",
  "}",
  'const r = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "promote-staging.real.mjs"), ...a], { stdio: "inherit" });',
  "process.exit(r.status ?? 1);",
  "",
].join("\n");
/** rm, for the removal tests: a call whose last argument is FAKE_SLOW_RM first writes $FAKE_LOG/rm.slow and waits 30 s;
 * one whose last argument is FAKE_FAIL_RM or lies under it fails (exit 1) and removes nothing; any other call runs
 * /bin/rm. */
const SLOW_RM = [
  "#!/bin/sh",
  "for p; do :; done",
  'if [ "$p" = "${FAKE_SLOW_RM:-}" ]; then echo $$ > "$FAKE_LOG/rm.slow"; sleep 30; fi',
  'if [ -n "${FAKE_FAIL_RM:-}" ]; then case "$p" in "$FAKE_FAIL_RM"|"$FAKE_FAIL_RM"/*) echo "rm: $p: Operation not permitted" >&2; exit 1;; esac; fi',
  'exec /bin/rm "$@"',
  "",
].join("\n");
/** vm_stat: FAKE_FREE_PAGES free pages of 16 KiB (else plenty); with FAKE_LOW_SLOW, only while a FAKE_SLOW step runs. */
const FAKE_VM_STAT = [
  "#!/bin/sh",
  "pages=${FAKE_FREE_PAGES:-1000000}",
  'if [ -n "${FAKE_LOW_SLOW:-}" ] && [ ! -f "$FAKE_LOG/slow.running" ]; then pages=1000000; fi',
  'echo "Mach Virtual Memory Statistics: (page size of 16384 bytes)"',
  'echo "Pages free:                               $pages."',
  'echo "Pages inactive:                           0."',
  'echo "Pages speculative:                        0."',
  "",
].join("\n");
const TEST_FIXTURE = "-- The test's D1 fixture: one importer, one case.\n-- importer: Mathlib.R\n#check Nat.succ\n";
const REAL = [
  "pipeline/release/adopt-full.sh", "pipeline/release/full-checks.mjs", "pipeline/release/adopt-helper.mjs", "pipeline/release/promote-staging.mjs",
  "pipeline/artifacts/gen-umbrella.mjs", "lib/snapshots.ts", "frontend/src/library-choice.ts", "tests/fixtures/slim-stress.lean",
];

let tmp: string;
beforeAll(() => { tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-adopt-full-"))); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
// The script runs block this worker in spawnSync, and vitest's worker reads the replies to its own RPC calls only when
// the event loop turns: synchronous tests that add up to more than its 60 s RPC timeout end the file with "Timeout
// calling onTaskUpdate". So the loop turns once before each test.
beforeEach(() => new Promise<void>((r) => setImmediate(r)));

const write = (file: string, data: string | Buffer, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, mode === undefined ? undefined : { mode });
};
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
const names = (file: string) => (JSON.parse(fs.readFileSync(file, "utf8")) as Index).snapshots.map((e) => e.name);
const lastLine = (s: string) => s.trimEnd().split("\n").at(-1) ?? "";

/** A throwaway checkout holding a completed curated adoption of ID (work/adopt/<ID>, work/staging/<BID>, an isolated
 * --public promoted from it), the fakes, a fake served tree and the release dir --from-dir reads. */
function fakeRepo(name: string) {
  const base = path.join(tmp, name);
  const q = path.join(base, "repo"), REL = path.join(base, "release"), TOOLS = path.join(base, "tools"), BIN = path.join(base, "bin");
  const LOG = path.join(base, "log"), SERVED = path.join(base, "served"), PUB = path.join(base, "public");
  const W = path.join(q, "work/adopt", ID), STAGING = path.join(q, "work/staging", BID), FV = path.join(W, "full"), L = path.join(W, "logs");
  for (const f of REAL) write(path.join(q, f), fs.readFileSync(path.join(root, f)));
  fs.chmodSync(path.join(q, "pipeline/release/adopt-full.sh"), 0o755);
  write(path.join(q, "tests/fixtures/full-edges.lean"), TEST_FIXTURE);
  write(path.join(q, "pipeline/snapshot/bake-snapshot.mjs"), FAKE_BAKE);
  write(path.join(q, "pipeline/snapshot/snapshot-probe.mjs"), FAKE_PROBE);
  write(path.join(q, "pipeline/snapshot/resident-probe.mjs"), FAKE_RESIDENT);
  write(path.join(q, "pipeline/artifacts/olean-imports.mjs"), FAKE_AUDIT);
  write(path.join(TOOLS, "package.json"), JSON.stringify({ name: "lean4-wasm64", version: "0.0.0-fake", type: "module" }));
  write(path.join(TOOLS, "cli.mjs"), FAKE_TOOLS);
  write(path.join(BIN, "df"), FAKE_DF, 0o755);
  write(path.join(BIN, "du"), FAKE_DU, 0o755);
  write(path.join(BIN, "vm_stat"), FAKE_VM_STAT, 0o755);
  fs.mkdirSync(LOG, { recursive: true });
  // the release (--from-dir) and the adoption's own copy of its record
  const record = seal(makeRecord());
  const recordText = `${JSON.stringify(record, null, 2)}\n`;
  write(path.join(REL, "release.json"), recordText);
  for (const id of PACKS) write(path.join(REL, "profiles", `${id}.manifest.json`), JSON.stringify(makeManifest(id, GRAPH[id]!)));
  write(path.join(REL, "profiles/lean-lib.manifest.json"), JSON.stringify(makeManifest("lean-lib", { Init: [] })));
  write(path.join(REL, "lists/essential-modules.txt"), `${Object.keys(GRAPH["mathlib-essential"]!).join("\n")}\n`);
  write(path.join(REL, "lists/extra-modules.txt"), `${Object.keys(GRAPH["mathlib-game-extra"]!).join("\n")}\n`);
  write(path.join(REL, "lists/rest-modules.txt"), `${Object.keys(GRAPH["mathlib-rest"]!).join("\n")}\n`);
  // the completed curated adoption
  write(path.join(W, "release/release.json"), recordText);
  write(path.join(W, "release/runtime/runtime-manifest.json"), RUNTIME_TEXT);
  write(path.join(W, "release/profiles/lean-core.manifest.json"), fs.readFileSync(path.join(REL, "profiles/lean-core.manifest.json")));
  write(path.join(W, "artifact/bin/lean.wasm"), CHUNK);
  write(path.join(W, "snapshot/init.snap"), Buffer.alloc(INIT_RAW, 1));
  write(path.join(W, "lib-tree-slim/QED64/Essential.olean"), "umbrella");
  write(path.join(W, "base-tree.json"), JSON.stringify({ schema: "qed64.base-tree/v1", umbrella: [{ path: "QED64/Essential.olean", sha256: sha("umbrella"), bytes: 8 }] }));
  fs.mkdirSync(L, { recursive: true });
  write(path.join(STAGING, "runtime/runtime-manifest.json"), RUNTIME_TEXT);
  write(path.join(STAGING, "runtime/chunks", `lean.wasm.${sha(CHUNK).slice(0, 20)}.part-000`), CHUNK);
  write(path.join(STAGING, "snapshots", path.basename(String(INIT_E.url))), INIT_BODY);
  write(path.join(STAGING, "snapshots", path.basename(String(MATHLIB_E.url))), MATHLIB_BODY);
  write(path.join(STAGING, "snapshots/index.json"), CURATED_TEXT);
  // the served tree (another runtime) and the isolated --public, filled and then promoted from the staging dir
  const profileIndex = JSON.stringify({ schema: "qed64.profile-index/v1", runtime: { buildId: "wasm64-00000000000000aa", leanVersion: LEAN },
    profiles: [{ id: "core", manifest: "/profiles/lean-core.manifest.json", release: releaseOf("lean-core"), modules: 2 }] }, null, 2);
  for (const tree of [SERVED, PUB]) {
    write(path.join(tree, "runtime/runtime-manifest.json"), JSON.stringify({ buildId: "wasm64-00000000000000aa" }));
    write(path.join(tree, "profiles/index.json"), profileIndex);
    write(path.join(tree, "profiles/lean-core.manifest.json"), fs.readFileSync(path.join(REL, "profiles/lean-core.manifest.json")));
  }
  write(path.join(SERVED, "snapshots/index.json"), JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [] }));
  write(path.join(PUB, "snapshots/index.json"), "{}");
  const promoted = spawnSync("node", [path.join(q, "pipeline/release/promote-staging.mjs"), "--staging", STAGING, "--public", PUB], { encoding: "utf8", timeout: 60_000 });
  if (promoted.status !== 0) throw new Error(`the fixture's promote failed: ${promoted.stderr}`);
  const envFor = (env: Record<string, string>, unset: string[]) => {
    const e: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FAKE_") && !k.startsWith("QED64_")) e[k] = v;
    delete e.HOST_BROWSER_LOCK_FILE;
    delete e.LEAN4_WASM64_DIR;
    Object.assign(e, { QED64_PUBLIC_DIR: SERVED, QED64_ADOPT_NO_LOCK: "1", QED64_RUNNER: "/bogus/runner.mjs", FAKE_LOG: LOG, PATH: `${BIN}:${process.env.PATH}` }, env);
    for (const k of unset) delete e[k];
    return e;
  };
  const outcome = (status: number | null, stdout: string, stderr: string) =>
    ({ status, stdout, stderr, errLines: stderr.split("\n").filter(Boolean), dropped: stdout.split("\n").filter((l) => l.startsWith("DROPPED full")) });
  const run = (args: string[], env: Record<string, string> = {}, unset: string[] = []) => {
    const r = spawnSync("bash", [path.join(q, "pipeline/release/adopt-full.sh"), ...args], { cwd: q, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL", env: envFor(env, unset) });
    return outcome(r.status, r.stdout ?? "", r.stderr ?? "");
  };
  /** run, without waiting, in a process group of its own (pgid = pid) that a test can signal; `done` resolves at its
   * exit. A group SIGKILL after 60 s ends a run that hangs. */
  const start = (args: string[], env: Record<string, string> = {}) => {
    const child = spawn("bash", [path.join(q, "pipeline/release/adopt-full.sh"), ...args], { cwd: q, env: envFor(env, []), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.stderr!.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
    const guard = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 60_000);
    const done = new Promise<ReturnType<typeof outcome>>((resolve) => child.on("close", (status) => { clearTimeout(guard); resolve(outcome(status, stdout, stderr)); }));
    return { pid: child.pid!, done };
  };
  /** The argv lines a fake recorded (bake: its JSON records). */
  const calls = (tool: string): any[] => {
    const f = path.join(LOG, `${tool}.log`);
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  /** A fresh fake log: argv records, the df counter, the slow step's files. */
  const resetLog = () => { fs.rmSync(LOG, { recursive: true, force: true }); fs.mkdirSync(LOG); };
  const stageArgs = (extra: string[] = []) => ["--stage", "--id", ID, "--digest", record.digest, "--public", PUB, "--from-dir", REL, "--tools", TOOLS, ...extra];
  const promoteArgs = (extra: string[] = []) => ["--promote", "--id", ID, "--digest", record.digest, "--public", PUB, ...extra];
  return { q, W, FV, L, STAGING, PUB, SERVED, REL, TOOLS, BIN, LOG, digest: record.digest, run, start, calls, resetLog, stageArgs, promoteArgs };
}
/** Polls for `file` every 25 ms; throws after `ms`. */
async function waitFor(file: string, ms = 30_000) {
  const t0 = Date.now();
  while (!fs.existsSync(file)) {
    if (Date.now() - t0 > ms) throw new Error(`no ${file} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** n GiB as df's and du's KiB. */
const GiB = (n: number) => String(n * 1048576);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
type Run = ReturnType<ReturnType<typeof fakeRepo>["run"]>;
/** A refusal: exit 2, exactly one stderr line `adopt-full: …` matching `re`, nothing on stdout. */
function refused(r: Run, re: RegExp) {
  expect(r.errLines, r.stderr).toHaveLength(1);
  expect(r.errLines[0]).toMatch(/^adopt-full: /);
  expect(r.errLines[0]).toMatch(re);
  expect(r.status).toBe(2);
  expect(r.stdout).toBe("");
}
/** A drop: exit 1 and exactly one DROPPED line, matching `re`. */
function droppedOnce(r: Run, re: RegExp) {
  expect(r.dropped, r.stdout + r.stderr).toHaveLength(1);
  expect(r.dropped[0]).toMatch(re);
  expect(r.status).toBe(1);
}
const STAGED = `STAGED full: /snapshots/full.${D16}.snapz, 4096 raw / 11 wire (2.00x mathlib's raw); roots = mathlib's (10); optIn true, initialBytes 3758096384, maximumBytes 8589934592; D1 IDENTICAL: region = fat tree (2 messages, errors=1 on both, as the fixtures expect; 9 modules)`;
const BAKE_ARGS = (W: string) => [
  "--artifact", `${W}/artifact`, "--work", `${W}/full/snapshot`, "--out", `${W}/full/staging/snapshots`, "--name", "full", "--lib", `${W}/full/lib-tree-slim`,
  "--reserve", "3221225472", "--probe", "import QED64.Essential\nimport Mathlib", "--roots", ROOTS, "--label", LABEL,
  "--initial-bytes", "3758096384", "--maximum-bytes", "8589934592", "--opt-in",
];

// ------------------------------------------------------------------------------------------------- the tests --
describe("full-checks.mjs: the decisions", () => {
  test("1: patchAtLeast orders kernel patches like adopt-release.sh's patch_ge", () => {
    expect([patchAtLeast("0050", "0050"), patchAtLeast("0050a", "0050"), patchAtLeast("0051", "0050")]).toEqual([true, true, true]);
    expect([patchAtLeast("0049z", "0050"), patchAtLeast("0048", "0050")]).toEqual([false, false]);
    expect(patchAtLeast("50", "0050")).toBeNull();
  });

  test("2: planProblems wants mathlib-rest and mathlib-game-extra at kernel.patch 0050 or later", () => {
    expect(planProblems(makeRecord(), "0050")).toEqual([]);
    const edit = (fn: (r: Record<string, any>) => void) => { const r = makeRecord(); fn(r); return planProblems(r, "0050"); };
    const noRest = edit((r) => { r.packs = r.packs.filter((p: { id: string }) => p.id !== "mathlib-rest"); });
    expect(noRest).toHaveLength(1);
    expect(noRest[0]).toMatch(/no mathlib-rest pack/);
    expect(edit((r) => { r.packs = r.packs.filter((p: { id: string }) => p.id !== "mathlib-game-extra"); })[0]).toMatch(/no mathlib-game-extra pack/);
    expect(edit((r) => { r.kernel.patch = "0048"; })[0]).toMatch(/below 0050/);
    expect(edit((r) => { r.kernel.patch = "0048"; r.packs = r.packs.filter((p: { id: string }) => !["mathlib-rest", "mathlib-game-extra"].includes(p.id)); })).toHaveLength(3);
  });

  test("3: checkReceipt computes every count; one build, one compiler, one Mathlib; disjoint, closed, the lists the packs", () => {
    expect(receiptOf(fixture())).toEqual({ problems: [], receipt: {
      id: ID, buildId: BID, suffix: BID, byValue: true,
      counts: { "lean-core": 2, "mathlib-essential": 2, "mathlib-game-extra": 1, "mathlib-rest": 3, union: 8, closureMathlib: 8, mathlibModules: 4, expectedModules: 9 },
      beyondCurated: ["Batteries.B", "Mathlib", "Mathlib.G", "Mathlib.R"],
    } });
    const problemsOf = (f: ReturnType<typeof fixture>, leanVersion = LEAN) => receiptOf(f, leanVersion).problems.join("\n");
    const graph = (fn: (g: Graph) => void) => { const g = structuredClone(GRAPH); fn(g); return fixture(g); };
    expect(problemsOf(graph((g) => { g["mathlib-game-extra"]!["Lean.A"] = []; }))).toMatch(/Lean\.A is in both mathlib-essential and mathlib-game-extra/);
    expect(problemsOf(graph((g) => { g["mathlib-rest"]!["Mathlib.R"]!.push("Mathlib.Gone"); }))).toMatch(/1 import\(s\) leave the four packs \(first: Mathlib\.R → Mathlib\.Gone\)/);
    expect(problemsOf(graph((g) => { g["mathlib-game-extra"]!.Mathlib = g["mathlib-rest"]!.Mathlib!; delete g["mathlib-rest"]!.Mathlib; }))).toMatch(/Mathlib is in mathlib-game-extra, not in mathlib-rest/);
    const f = () => fixture();
    const noExtra = f(); delete noExtra.manifests["mathlib-game-extra"];
    expect(problemsOf(noExtra)).toMatch(/profiles\/mathlib-game-extra\.manifest\.json was not fetched/);
    const release = f(); release.manifests["mathlib-rest"]!.content.release = "mathlib-rest-other"; redigest(release.manifests["mathlib-rest"]!);
    expect(problemsOf(release)).toMatch(/mathlib-rest: the manifest's release/);
    expect(problemsOf(f(), "9.9.8")).toMatch(/packed for Lean 9\.9\.9\/9\.9\.9, the runtime is Lean 9\.9\.8/);
    const edited = f(); edited.manifests["mathlib-rest"]!.content.lean.target = "elsewhere";
    expect(problemsOf(edited)).toMatch(/does not re-derive/);
    const build = f(); const other = releaseOf("mathlib-rest", "wasm64-ffffffffffffffff");
    build.record.packs.find((p: { id: string }) => p.id === "mathlib-rest").release = other;
    build.manifests["mathlib-rest"]!.content.release = other; redigest(build.manifests["mathlib-rest"]!);
    expect(problemsOf(build)).toMatch(/more than one build/);
    const compiler = f(); compiler.record.packs.find((p: { id: string }) => p.id === "mathlib-rest").lean.compiler = "ee".repeat(20);
    expect(problemsOf(compiler)).toMatch(/more than one compiler/);
    const commit = f(); commit.record.packs.find((p: { id: string }) => p.id === "mathlib-rest").mathlib.commit = "00".repeat(20);
    expect(problemsOf(commit)).toMatch(/not all of the record's Mathlib/);
    const list = f(); list.lists.rest = list.lists.rest.slice(1);
    expect(problemsOf(list)).toMatch(/lists\/rest-modules\.txt is not mathlib-rest's module set/);
    // one common suffix that is not the runtime's build id: a note (byValue false), not a problem
    const elsewhere = f();
    for (const id of PACKS) {
      const rel = releaseOf(id, "wasm64-1111111111111111");
      elsewhere.record.packs.find((p: { id: string }) => p.id === id).release = rel;
      elsewhere.manifests[id]!.content.release = rel; redigest(elsewhere.manifests[id]!);
    }
    const r = receiptOf(elsewhere);
    expect(r.problems).toEqual([]);
    expect([r.receipt!.byValue, r.receipt!.suffix]).toEqual([false, "wasm64-1111111111111111"]);
  });

  test("4: coverage lists the importers beyond curated, Init/Std/Lean/Lake ones too, that the fixture does not; it counts every edge, the core importers and those with a case", () => {
    const beyondCurated = receiptOf(fixture()).receipt!.beyondCurated; // Batteries.B, Mathlib, Mathlib.G, Mathlib.R
    const edgesTsv = "Mathlib.R\tMathlib.G\nInit.Core\tInit.Prelude\nMathlib.Tactic.Ess\tLean.A\n";
    expect(coverage({ edgesTsv, beyondCurated, fixtureText: "-- importer: Mathlib.R\n" })).toEqual({ edges: 3, edgesBeyond: 1, importers: ["Mathlib.R"], core: [], withCase: 1, missing: [], stale: [] });
    expect(coverage({ edgesTsv, beyondCurated, fixtureText: "#check 1\n" }).missing).toEqual(["Mathlib.R"]);
    expect(coverage({ edgesTsv, beyondCurated, fixtureText: "-- importer: Mathlib.R\n-- importer: Mathlib.X\n" }).stale).toEqual(["Mathlib.X"]);
    // an importer that no case reaches is listed all the same, and does not count as having a case
    const two = `${edgesTsv}Batteries.B\tInit.Prelude\nBatteries.B\tInit.Core\n`;
    expect(coverage({ edgesTsv: two, beyondCurated, fixtureText: "-- importer: Mathlib.R\n-- importer: Batteries.B (no case: opens Init/Std/Lean only)\n" }))
      .toEqual({ edges: 5, edgesBeyond: 3, importers: ["Batteries.B", "Mathlib.R"], core: [], withCase: 1, missing: [], stale: [] });
    expect(coverage({ edgesTsv: two, beyondCurated, fixtureText: "-- importer: Mathlib.R\n-- importer: Batteries.B\n(no case: on its own line)\n" }).withCase).toBe(2);
    expect(coverage({ edgesTsv: two, beyondCurated, fixtureText: "-- importer: Mathlib.R\n-- importer: Batteries.B (no case)\n" }).missing).toEqual(["Batteries.B"]);
    // a core-named importer that only the rest or extra packs carry is beyond curated, and counts; curated core ones do not
    expect(coverage({ edgesTsv: `${edgesTsv}Lake.Util.Name\tInit.Prelude\n`, beyondCurated: [...beyondCurated, "Lake.Util.Name"], fixtureText: "-- importer: Mathlib.R\n" }))
      .toEqual({ edges: 4, edgesBeyond: 2, importers: ["Lake.Util.Name", "Mathlib.R"], core: ["Lake.Util.Name"], withCase: 1, missing: ["Lake.Util.Name"], stale: [] });
    // an empty edge list counts nothing (the CLI drops full on it: test G)
    expect(coverage({ edgesTsv: "", beyondCurated, fixtureText: "-- importer: Mathlib.R\n" })).toEqual({ edges: 0, edgesBeyond: 0, importers: [], core: [], withCase: 0, missing: [], stale: ["Mathlib.R"] });
  });

  test("4b: the committed fixture lists 17 importers, 8 with a case: the other 9, marked (no case: …), are Phase 0's that no case reaches", () => {
    const text = fs.readFileSync(path.join(root, "tests/fixtures/full-edges.lean"), "utf8");
    const listed = [...text.matchAll(/^-- importer: (\S+)/gm)].map((m) => m[1]!);
    const edgesTsv = listed.map((m) => `${m}\tInit.Prelude\n`).join("");
    expect(listed).toHaveLength(17);
    expect(coverage({ edgesTsv, beyondCurated: listed, fixtureText: text })).toMatchObject({ edges: 17, missing: [], stale: [], core: [], withCase: 8 });
    expect([...text.matchAll(/^-- importer: (\S+) \(no case: [^)]+\)$/gm)].map((m) => m[1])).toEqual([
      "Batteries.Control.LawfulMonadState", "Batteries.Control.OptionT", "Batteries.Data.BinaryHeap.WF", "Batteries.Data.ByteSlice",
      "Batteries.Data.Float.Lemmas", "Batteries.Lean.EStateM", "Batteries.Lean.LawfulMonad", "Batteries.Lean.LawfulMonadLift", "Batteries.Lean.Meta.Simp",
    ]);
  });

  test("5: checkEntry reads the written entry back: its keys, its file, the flags, the bars and the served-index rules", () => {
    const dir = path.join(tmp, "entry-set");
    fs.mkdirSync(dir, { recursive: true });
    const snapz = path.join(dir, `full.${D16}.snapz`);
    fs.writeFileSync(snapz, FULL_BODY);
    const curated: Index = { schema: "qed64.snapshot-index/v1", snapshots: [INIT_E, MATHLIB_E] };
    const merged = (full: Entry = FULL_E, init: Entry = INIT_E): Index => ({ ...curated, snapshots: [init, MATHLIB_E, full] });
    const input = (m: Index, gate: OptInGate = OK) => ({ merged: m, curated, dir, buildId: BID, imports: IMPORTS, roots: [...lib.LEGACY_UMBRELLA_ROOTS], label: LABEL, initialBytes: 3758096384, maximumBytes: 8589934592, lib, gate });
    const ok = checkEntry(input(merged()));
    expect(ok.problems).toEqual([]);
    expect(ok.lines[0]).toMatch(/^full entry ok: \/snapshots\/full\./);
    expect(ok.lines[1]).toMatch(/% headroom under 0\.7·2\^27 = 93952409$/);
    expect(TABLE_LIMIT).toBe(93952409);
    const problems = (m: Index, gate?: OptInGate) => checkEntry(input(m, gate)).problems.join("\n");
    const { optIn: _o, maximumBytes: _m, ...bare } = FULL_E;
    expect(problems(merged(bare as Entry))).toMatch(/full's keys are/);
    const yes = problems(merged({ ...FULL_E, optIn: "yes" }));
    expect(yes).toMatch(/full's optIn is "yes", not true/);
    expect(yes).toMatch(/is not choosable/);
    const noMil = problems(merged({ ...FULL_E, roots: lib.LEGACY_UMBRELLA_ROOTS.filter((x) => x !== "MIL") }));
    expect(noMil).toMatch(/full's roots/);
    expect(noMil).toMatch(/are not mathlib's/);
    expect(problems(merged({ ...FULL_E, bytes: 1024 }))).toMatch(/not more than mathlib's/);
    expect(problems(merged({ ...FULL_E, transfer: FULL_BODY.length + 1 }))).toMatch(/bytes, the entry's transfer is/);
    expect(problems(merged(FULL_E, { ...INIT_E, bytes: 101 }))).toMatch(/changed another entry/);
    const big = checkEntry(input(merged({ ...FULL_E, bytes: 3e9 })));
    expect(big.problems.join("\n")).toMatch(/over the 2900000000 bar/);
    expect(big.lines.some((l) => l.startsWith("WARNING: under 15% estimated compactor headroom"))).toBe(true);
    expect(problems(merged(), { rules: null, page: 1 })).toMatch(/exports no OPT_IN_RULES/);
    fs.writeFileSync(snapz, Buffer.from("other-bytes")); // the same size, other bytes
    expect(problems(merged())).toMatch(/sha256 is not the entry's digest/);
  });

  test("6: buildD1Probe: the region's own header, the module-count line, each fixture without its imports", () => {
    const probe = buildD1Probe({ imports: IMPORTS, fixtures: [{ name: "a.lean", text: "-- c\nimport X\n#check 1\n" }] });
    expect(probe.startsWith("import QED64.Essential\nimport Mathlib\n")).toBe(true);
    expect(probe).toContain('logInfo m!"QED64-D1 modules={env.header.moduleNames.size}"');
    expect(probe).toContain("-- from a.lean\n-- c\n#check 1\n");
    expect(probe).not.toMatch(/^import X$/m);
    expect(probe.endsWith("#check 1\n")).toBe(true);
    expect(probe.endsWith("\n\n")).toBe(false);
    // a fixture's marks come through as they are: the probe's line numbers of its lines that must fail
    const marked = buildD1Probe({ imports: IMPORTS, fixtures: [{ name: "a.lean", text: "-- c, ending -- expect: error\n  -- expect: error\nexample : False := by decide -- expect: error\n" }] });
    expect(marked.split("\n")[11]).toBe("example : False := by decide -- expect: error");
    expect(expectedErrorLines(marked)).toEqual([12]);
  });

  test("7: d1Verdict: identical messages on both arms, none on a header line, an error on each `-- expect: error` line and on no other, no unknown name, the receipt's module count", () => {
    // line 20 of the probe is the fixture's one line that must fail
    const probeText = buildD1Probe({ imports: IMPORTS, fixtures: [{ name: "t.lean", text: `${"-- c\n".repeat(10)}example : Nat.bitwise bne 12 10 = 6 := by decide -- expect: error\n#check Nat.succ\n` }] });
    expect(expectedErrorLines(probeText)).toEqual([20]);
    const msg = (data: string, line: number, severity: string) => `[lean:stdout] ${JSON.stringify({ caption: "", data, pos: { line, column: 0 }, severity })}`;
    const log = (o: { load?: boolean; compile?: string | null; messages?: string[] } = {}) => [
      ...(o.load === false ? [] : ["load: tag=0 scalar=0 elapsed=1ms"]),
      ...(o.compile === null ? [] : [o.compile ?? "compile: tag=0 elapsed=5ms errors=1"]),
      ...(o.messages ?? [msg("QED64-D1 modules=9", 5, "information"), msg("expected error", 20, "error")]),
    ].join("\n") + "\n";
    const verdict = (region: { log: string; exit: number }, fat: { log: string; exit: number }, p = probeText) => d1Verdict({ probeText: p, imports: IMPORTS, expectedModules: 9, region, fat });
    const R = { log: log(), exit: 1 }, F = { log: log({ load: false }), exit: 1 };
    expect(verdict(R, F)).toEqual({ ok: true, summary: "D1 IDENTICAL: region = fat tree (2 messages, errors=1 on both, as the fixtures expect; 9 modules)" });
    const reason = (v: ReturnType<typeof verdict>) => { expect(v.ok).toBe(false); const r = "reason" in v ? v.reason : ""; expect(r.startsWith("d1: ")).toBe(true); return r; };
    expect(reason(verdict(R, F, "import Mathlib\n#check 1\n"))).toMatch(/is not the region's key/);
    expect(reason(verdict({ ...R, exit: 3 }, F))).toMatch(/the region arm ended with exit 3/);
    expect(reason(verdict(R, { ...F, exit: 137 }))).toMatch(/exit 137/);
    expect(reason(verdict({ ...R, log: log({ load: false }) }, F))).toMatch(/did not load full\.snap/);
    expect(reason(verdict({ ...R, log: log({ compile: null }) }, F))).toMatch(/the region arm printed no single `compile: tag=0` line/);
    // an arm that stopped: the reason names the arm, the probe's FAIL line (node's own when the probe crashed) and the runtime's words
    const tail = (...lines: string[]) => lines.map((l) => `  [lean:stderr] ${l}\n`).join("");
    const ioError = "compile: tag=1 elapsed=9591ms errors=0\nSNAPSHOT PROBE FAIL: probe compile failed\n"; // the first real stage, 2026-12-03: the fat arm out of heap
    const trap = "SNAPSHOT PROBE FAIL: memory access out of bounds\n";
    for (const [arm, stopped, why] of [
      ["fat", ioError, "SNAPSHOT PROBE FAIL: probe compile failed"],
      ["fat", ioError + tail("uncaught exception: failed to allocate for file '/lib/lean/M.ir'"), "SNAPSHOT PROBE FAIL: probe compile failed; uncaught exception: failed to allocate for file '/lib/lean/M.ir'"],
      ["fat", ioError + tail("uncaught exception: unknown module prefix 'M'", "", "No directory 'M' or file 'M.olean' in the search path entries:", "/lib/lean"), "SNAPSHOT PROBE FAIL: probe compile failed; uncaught exception: unknown module prefix 'M'"],
      ["fat", trap + tail("[DEBUG:PROGRESS] 9/9: M"), "SNAPSHOT PROBE FAIL: memory access out of bounds"],
      ["fat", "node:internal/x:1\n\nRangeError: WebAssembly.Memory(): could not allocate memory\n    at file:///p.mjs:1:1\n\nNode.js v26.3.0\n", "RangeError: WebAssembly.Memory(): could not allocate memory"],
      ["region", `${log({ compile: null })}${trap}  ${msg("expected error", 20, "error")}\n`, "SNAPSHOT PROBE FAIL: memory access out of bounds"],
    ] as const) {
      const v = arm === "fat" ? verdict(R, { log: stopped, exit: 1 }) : verdict({ log: stopped, exit: 1 }, F);
      expect(reason(v)).toBe(`d1: the ${arm === "fat" ? "fat-tree" : "region"} arm printed no single \`compile: tag=0\` line (${why})`);
    }
    const noLoad = (stopped: string) => reason(verdict({ log: stopped, exit: 1 }, F));
    expect(noLoad("SNAPSHOT PROBE FAIL: malloc failed\n")).toBe("d1: the region arm did not load full.snap: no `load: tag=0 scalar=0` line (SNAPSHOT PROBE FAIL: malloc failed)");
    expect(noLoad(`load: tag=0 scalar=1 elapsed=1ms\n${tail("[WASM DEBUG] wasmLoadSnapshotMem failed: bad magic")}SNAPSHOT PROBE FAIL: snapshot load reported failure\n`)).toBe("d1: the region arm did not load full.snap: no `load: tag=0 scalar=0` line (SNAPSHOT PROBE FAIL: snapshot load reported failure; [WASM DEBUG] wasmLoadSnapshotMem failed: bad magic)");
    expect(reason(verdict(R, { ...F, log: log({ load: false, compile: "compile: tag=0 elapsed=5ms errors=2" }) }))).toMatch(/errors=1 on the region, 2 on the fat tree/);
    const three = [msg("QED64-D1 modules=9", 5, "information"), msg("expected error", 20, "error"), msg("one more", 21, "warning")];
    expect(reason(verdict(R, { ...F, log: log({ load: false, messages: three }) }))).toMatch(/2 messages on the region, 3 on the fat tree/);
    expect(reason(verdict(R, { ...F, log: log({ load: false, messages: [msg("QED64-D1 modules=9", 5, "information"), msg("another error", 20, "error")] }) }))).toMatch(/message 2 differs/);
    const header = [msg("QED64-D1 modules=9", 5, "information"), msg("unknown module prefix", 1, "error")];
    expect(reason(verdict({ ...R, log: log({ messages: header }) }, { ...F, log: log({ load: false, messages: header }) }))).toMatch(/a message on header line 1/);
    const noCount = [msg("expected error", 20, "error")];
    expect(reason(verdict({ ...R, log: log({ messages: noCount }) }, { ...F, log: log({ load: false, messages: noCount }) }))).toMatch(/no `QED64-D1 modules=` message/);
    const eight = [msg("QED64-D1 modules=8", 5, "information")];
    expect(reason(verdict({ ...R, log: log({ messages: eight }) }, { ...F, log: log({ load: false, messages: eight }) }))).toMatch(/the region holds 8 modules, the receipt computes 9/);
    // the errors the fixtures expect, exactly: both arms agreeing on another error proves nothing
    const both = (messages: string[]) => {
      const compile = `compile: tag=0 elapsed=5ms errors=${messages.filter((m) => m.includes('"severity":"error"')).length}`;
      return verdict({ ...R, log: log({ compile, messages }) }, { ...F, log: log({ load: false, compile, messages }) });
    };
    const MOD = msg("QED64-D1 modules=9", 5, "information"), EXPECTED = msg("Tactic `decide` failed to reduce", 20, "error");
    expect(reason(both([MOD, EXPECTED, msg("Type mismatch", 21, "error")]))).toMatch(/an error on probe line 21, on both arms, that no `-- expect: error` marks/);
    expect(reason(both([MOD, EXPECTED, msg("Unknown constant `Batteries.BinaryHeap.size_singleton`", 21, "error")]))).toMatch(/^d1: probe line 21 names what this pin lacks, on both arms: Unknown constant /);
    expect(reason(both([MOD, msg("Unknown identifier `Nat.bitwise`", 20, "error")]))).toMatch(/probe line 20 names what this pin lacks/); // on the marked line itself
    expect(reason(both([MOD, EXPECTED, msg("unknown namespace 'Batteries.Gone'", 21, "error")]))).toMatch(/probe line 21 names what this pin lacks/); // Lean's older words
    expect(reason(both([MOD]))).toMatch(/no error on probe line 20, which `-- expect: error` marks/);
    const noLine = `[lean:stdout] ${JSON.stringify({ caption: "", data: "an error from nowhere", severity: "error" })}`;
    expect(reason(both([MOD, EXPECTED, noLine]))).toMatch(/an error message names no line: an error from nowhere/);
    expect(reason(both([MOD, EXPECTED, EXPECTED]))).toMatch(/2 errors on probe line 20, which `-- expect: error` marks for one/);
    // a warning or an information message elsewhere is no error
    expect(both([MOD, EXPECTED, msg("unused variable `h`", 21, "warning"), msg("14", 22, "information")]))
      .toEqual({ ok: true, summary: "D1 IDENTICAL: region = fat tree (4 messages, errors=1 on both, as the fixtures expect; 9 modules)" });
  });

  test("7b: the committed fixtures mark exactly the cases their audits saw fail: decide stuck at Nat.bitwise (Phase 0) and at Nat.toDigits (v4.36)", () => {
    const fixtures = ["tests/fixtures/full-edges.lean", "tests/fixtures/slim-stress.lean"].map((f) => ({ name: path.basename(f), text: fs.readFileSync(path.join(root, f), "utf8") }));
    const probe = buildD1Probe({ imports: IMPORTS, fixtures });
    const lines = probe.split("\n");
    expect(expectedErrorLines(probe).map((n) => lines[n - 1])).toEqual([
      "example : Nat.bitwise bne 12 10 = 6 := by decide -- expect: error",
      "example : Nat.toDigits 10 123 = ['1', '2', '3'] := by decide -- expect: error",
    ]);
  });

  test("8: plainOverlay drops optIn from every entry and keeps key and entry order; only keeps those names", () => {
    const index: Index = { schema: "qed64.snapshot-index/v1", snapshots: [INIT_E, MATHLIB_E, FULL_E] };
    const ov = plainOverlay(index);
    expect(ov.snapshots.map((e) => e.name)).toEqual(["init", "mathlib", "full"]);
    expect(Object.keys(ov.snapshots[2]!)).toEqual(ENTRY_KEYS.filter((k) => k !== "optIn"));
    expect(JSON.stringify(ov)).not.toContain("optIn");
    expect(plainOverlay(index, ["init", "full"]).snapshots.map((e) => e.name)).toEqual(["init", "full"]);
    expect(index.snapshots[2]!.optIn).toBe(true); // a copy: the index itself is unchanged
  });

  test("9: fingerprint prints `<sha256>  <label>` per file, no path: a file moved aside with the same bytes keeps it", () => {
    const a = path.join(tmp, "fp-a"), b = path.join(tmp, "fp-b"), moved = path.join(tmp, "fp-moved");
    fs.writeFileSync(a, "a");
    fs.writeFileSync(b, "b");
    const fp = fingerprint([["staged", a], ["curated", b]]);
    expect(fp).toBe(`${sha("a")}  staged\n${sha("b")}  curated\n`);
    fs.renameSync(b, moved);
    expect(fingerprint([["staged", a], ["curated", moved]])).toBe(fp);
  });
});

describe("adopt-full.sh: refusals and plans", { timeout: 120_000 }, () => {
  test("A: --stage --dry-run prints the plan's steps and the exact bake, runs the tools for --version only, writes nothing", () => {
    const repo = fakeRepo("dry");
    const work = path.join(repo.q, "work");
    const before = state(work);
    const r = repo.run(repo.stageArgs(["--dry-run"]));
    expect(r.stderr).toBe("");
    expect(r.status, r.stdout).toBe(0);
    const steps = r.stdout.split("\n").map((l) => /^ {2}([a-z][a-z0-9-]+) {2,}/.exec(l)?.[1]).filter(Boolean);
    expect(steps).toEqual(["work", "staging", "public", "disk", "gate", "record", "fetch", "receipt", "slim-tree", "audit", "coverage", "bake", "entry", "fat-tree", "d1", "resident", "candidate", "next"]);
    const bake = r.stdout.split("\n").find((l) => l.startsWith("  bake  "));
    expect(bake).toContain(`env -u QED64_RUNNER node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact ${repo.W}/artifact --work ${repo.W}/full/snapshot --out ${repo.W}/full/staging/snapshots --name full --lib ${repo.W}/full/lib-tree-slim --reserve 3221225472 --probe $'import QED64.Essential\\nimport Mathlib' --roots Mathlib,Batteries,MIL,QED64,Lean,Std,Aesop,Qq,Plausible,LeanSearchClient --label 'All of Mathlib (experimental)' --initial-bytes 3758096384 --maximum-bytes 8589934592 --opt-in`);
    expect(r.stdout).toContain("  gate       opt-in gate: lib/snapshots.ts OPT_IN_RULES 1, frontend/src/library-choice.ts OPT_IN_PAGE 1\n");
    expect(r.stdout).toContain("  record     mathlib-game-extra and mathlib-rest at kernel.patch 0050 (>= 0050)\n");
    expect(r.stdout).toContain(`  staging    ${repo.STAGING}, read only: the curated set is ${repo.STAGING}/snapshots\n`);
    expect(lastLine(r.stdout)).toBe("DRY RUN — inputs valid, nothing was fetched or written");
    expect(repo.calls("tools")).toEqual([["--version"]]);
    expect(state(work)).toEqual(before);
  });

  test("B: the opt-in gate: a checkout without OPT_IN_PAGE or OPT_IN_RULES of 1 or more drops full at plan time, writing nothing", () => {
    const repo = fakeRepo("gate");
    const work = path.join(repo.q, "work");
    const before = state(work);
    const page = path.join(repo.q, "frontend/src/library-choice.ts");
    fs.writeFileSync(page, "export const OPT_IN_PAGE = 0;\n");
    const r = repo.run(repo.stageArgs(["--dry-run"]));
    droppedOnce(r, /^DROPPED full/);
    expect(lastLine(r.stdout)).toBe("DROPPED full (frontend/src/library-choice.ts exports no OPT_IN_PAGE of 1 or more (0): the page's opt-in rules are not all in this checkout)");
    fs.copyFileSync(path.join(root, "frontend/src/library-choice.ts"), page);
    const rules = path.join(repo.q, "lib/snapshots.ts");
    const text = fs.readFileSync(rules, "utf8");
    expect(text).toContain("\nexport const OPT_IN_RULES = 1;\n");
    fs.writeFileSync(rules, text.replace("\nexport const OPT_IN_RULES = 1;\n", "\n"));
    const s = repo.run(repo.stageArgs(["--dry-run"]));
    droppedOnce(s, /^DROPPED full/);
    expect(lastLine(s.stdout)).toBe("DROPPED full (lib/snapshots.ts exports no OPT_IN_RULES of 1 or more (absent): the library's opt-in rules are not all in this checkout)");
    expect(state(work)).toEqual(before);
    expect(fs.existsSync(repo.FV)).toBe(false);
  });

  test("C: a record without mathlib-rest drops full at plan time", () => {
    const repo = fakeRepo("record");
    const rec = JSON.parse(fs.readFileSync(path.join(repo.W, "release/release.json"), "utf8"));
    rec.packs = rec.packs.filter((p: { id: string }) => p.id !== "mathlib-rest");
    const sealed = seal(rec);
    fs.writeFileSync(path.join(repo.W, "release/release.json"), `${JSON.stringify(sealed, null, 2)}\n`);
    const r = repo.run(repo.stageArgs(["--dry-run"]).map((a) => (a === repo.digest ? sealed.digest : a)));
    droppedOnce(r, /^DROPPED full \(the record lists no mathlib-rest pack /);
  });

  test("D: refusals, each one stderr line and exit 2 with nothing on stdout; the host lock's file alone passes the lock check", () => {
    const repo = fakeRepo("refusals");
    refused(repo.run(repo.stageArgs().filter((a) => a !== "--stage")), /one of --stage or --promote is required/);
    refused(repo.run(["--promote", ...repo.stageArgs()]), /--stage and --promote are exclusive/);
    refused(repo.run([...repo.stageArgs(), "--remove"]), /unknown argument --remove/);
    refused(repo.run(repo.stageArgs().filter((a, i, all) => a !== "--from-dir" && all[i - 1] !== "--from-dir")), /--stage needs --from <release URL> or --from-dir <release dir>/);
    const bare = fakeRepo("refusals-bare");
    fs.rmSync(bare.W, { recursive: true });
    refused(bare.run(bare.stageArgs()), /no adoption of lean-v9\.9\.9-abc1234 in this checkout/);
    const other = path.join(tmp, "refusals", "other-public");
    fs.cpSync(repo.PUB, other, { recursive: true });
    fs.writeFileSync(path.join(other, "runtime/runtime-manifest.json"), RUNTIME_TEXT.replace(BID, "wasm64-ffffffffffffffff"));
    refused(repo.run(repo.stageArgs().map((a) => (a === repo.PUB ? other : a))), /--public's runtime manifest .* is not this release's/);
    const indexPath = path.join(repo.STAGING, "snapshots/index.json");
    const curated = fs.readFileSync(indexPath, "utf8");
    fs.writeFileSync(indexPath, JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [INIT_E, MATHLIB_E, FULL_E] }, null, 2));
    refused(repo.run(repo.stageArgs()), /lists an opt-in entry \(full\): restore the curated index there/);
    fs.writeFileSync(indexPath, curated);
    refused(repo.run(repo.stageArgs(), {}, ["QED64_ADOPT_NO_LOCK"]), /run it under the host lock/);
    // HOST_BROWSER_LOCK_FILE alone passes the lock check: the next refusal is --promote's own
    refused(repo.run(repo.promoteArgs(), { HOST_BROWSER_LOCK_FILE: "/x" }, ["QED64_ADOPT_NO_LOCK"]), /nothing is staged/);
    expect(fs.existsSync(repo.FV)).toBe(false);
  });
});

describe("adopt-full.sh --stage against fakes", { timeout: 120_000 }, () => {
  test("E: staged: the merged set, the candidate and its plain overlays; nothing staged or served changed; the bake's flags and runner", () => {
    const repo = fakeRepo("staged");
    const S = state(repo.STAGING), P = state(repo.PUB);
    const r = repo.run(repo.stageArgs());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.dropped).toEqual([]);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("STAGED full: "))).toEqual([STAGED]);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toBe(`${STAGED}\n`);
    const merged = JSON.parse(fs.readFileSync(path.join(repo.FV, "staging/snapshots/index.json"), "utf8")) as Index;
    expect(merged.snapshots.map((e) => e.name)).toEqual(["init", "mathlib", "full"]);
    expect(Object.keys(merged.snapshots[2]!)).toEqual([...ENTRY_KEYS]);
    const CAND = path.join(repo.FV, "candidate");
    expect(names(path.join(CAND, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
    expect(names(path.join(CAND, "snapshots/full-alone/index.json"))).toEqual(["init", "full"]);
    expect(names(path.join(CAND, "snapshots/full-plain/index.json"))).toEqual(["init", "mathlib", "full"]);
    for (const overlay of ["full-alone", "full-plain"]) {
      const dir = path.join(CAND, "snapshots", overlay);
      expect(fs.readFileSync(path.join(dir, "index.json"), "utf8")).not.toContain('"optIn"');
      for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".snapz"))) expect(fs.statSync(path.join(dir, f)).ino, f).toBe(fs.statSync(path.join(CAND, "snapshots", f)).ino);
    }
    expect(state(repo.STAGING)).toEqual(S);
    expect(state(repo.PUB)).toEqual(P);
    expect(fs.existsSync(path.join(repo.FV, "lib-tree"))).toBe(false);
    const bakes = repo.calls("bake");
    expect(bakes).toHaveLength(1);
    expect(bakes[0].runner).toBeNull(); // QED64_RUNNER=/bogus/runner.mjs in the environment: the bake unsets it (HARDENING #96)
    expect(bakes[0].argv).toEqual(BAKE_ARGS(repo.W));
    expect(bakes[0].execArgv).toEqual(["--stack-size=8192"]);
    const fetches = repo.calls("tools").filter((a: string[]) => a[0] === "fetch");
    expect(fetches).toHaveLength(1);
    expect(fetches[0].join(" ")).toContain("--only lean-core,mathlib-essential,mathlib-game-extra,mathlib-rest,lists");
    const probes = repo.calls("probe").map((a: string[]) => a.join(" "));
    expect(probes.filter((p: string) => p.includes("--via-mem") && p.includes(`--snap ${repo.FV}/snapshot/full.snap`) && p.includes(`--lib ${repo.FV}/lib-tree-slim`))).toHaveLength(1);
    expect(probes.filter((p: string) => p.includes(`--fresh-import --maximum-bytes 17179869184 --lib ${repo.FV}/lib-tree `))).toHaveLength(1); // a fresh import of the whole fat tree needs a 10 GiB heap, past the probe's 8 GiB
    expect(probes.filter((p: string) => p.includes("--maximum-bytes"))).toHaveLength(1);
    expect(probes).toHaveLength(2);
    const residents = repo.calls("resident").map((a: string[]) => a.join(" "));
    expect(residents).toHaveLength(1);
    expect(residents[0]).toContain(`--snap-dir ${repo.FV}/snapshot --snapshots init,full`);
    expect(residents[0]).toContain("--mathlib");
    expect(fs.readFileSync(path.join(repo.L, "full-d1.lean"), "utf8").startsWith("import QED64.Essential\nimport Mathlib\n")).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(repo.FV, "receipt.json"), "utf8")).counts.expectedModules).toBe(9);
    expect(r.stdout).toContain("d1 coverage ok: 1 importers beyond curated (0 of them in Init/Std/Lean/Lake) with 1 of the tree's 1 `import all` edges; 1 listed in tests/fixtures/full-edges.lean, 1 with a case\n");
    // The lanes' shell, which docs/REBUILD.md §3c ("The lanes' shell") says --stage prints: the rebase condition first.
    const flat = r.stdout.replace(/\s+/g, " ");
    expect(flat).toContain(`(this branch rebased onto the pairing's curated landing: only public/snapshots/index.json = ${CAND}'s; otherwise also the record and base tree of ${repo.W} `);
    expect(flat).toContain(`(docs/REBUILD.md §3c, "The lanes' shell")`);
  });

  test("F: drops: exactly one DROPPED line naming the step; nothing staged or served changed; the fat tree gone", () => {
    const repo = fakeRepo("drops");
    const S = state(repo.STAGING), P = state(repo.PUB);
    const cases: [string, RegExp][] = [
      ["fetch", /^DROPPED full \(fetch: exit 1: /], ["unpack-mathlib-rest", /^DROPPED full \(slim-mathlib-rest: exit 1: /],
      ["bake", /^DROPPED full \(bake: exit 1: /], ["fat-mathlib-rest", /^DROPPED full \(fat-mathlib-rest: exit 1: /],
      ["d1-region", /^DROPPED full \(d1: exit 1: d1: the region arm ended with exit 3/], ["resident", /^DROPPED full \(resident: exit 1: /],
    ];
    for (const [fail, re] of cases) {
      const r = repo.run(repo.stageArgs(), { FAKE_FAIL: fail });
      droppedOnce(r, re);
      expect(state(repo.STAGING), fail).toEqual(S);
      expect(state(repo.PUB), fail).toEqual(P);
      expect(fs.existsSync(path.join(repo.FV, "lib-tree")), fail).toBe(false); // fat-mathlib-rest: the EXIT trap's
      expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8"), fail).toMatch(/^DROPPED full/);
    }
  });

  test("G: coverage: an `import all` importer beyond curated that the fixture does not list drops full before the bake, and so does an audit that wrote no edge", () => {
    const repo = fakeRepo("coverage");
    const r = repo.run(repo.stageArgs(), { FAKE_EDGES: "Mathlib.R\tMathlib.G\nBatteries.B\tInit.Prelude\n" });
    droppedOnce(r, /^DROPPED full \(coverage: exit 1: d1: 1 importer\(s\) beyond curated not listed in tests\/fixtures\/full-edges\.lean: Batteries\.B \(add a case/);
    expect(repo.calls("bake")).toEqual([]);
    const empty = repo.run(repo.stageArgs(), { FAKE_EDGES: "" });
    droppedOnce(empty, new RegExp(`^DROPPED full \\(coverage: exit 1: d1: ${esc(repo.L)}/full-edges\\.tsv lists no \`import all\` edge: every Lean tree has some`));
    expect(repo.calls("bake")).toEqual([]);
  });

  test("H: read-back and D1: a bake that dropped the flags, a differing message, a Lean failure line", () => {
    const repo = fakeRepo("readback");
    droppedOnce(repo.run(repo.stageArgs(), { FAKE_BAKE_OLD: "1" }), /^DROPPED full \(entry: exit 1: entry: full's keys are /);
    droppedOnce(repo.run(repo.stageArgs(), { FAKE_D1_DIFF: "1" }), /^DROPPED full \(d1: exit 1: d1: message 2 differs: /);
    droppedOnce(repo.run(repo.stageArgs(), { FAKE_VERDICT: "1" }), /^DROPPED full \(the bake printed a Lean failure line \(D6\): /);
  });

  test("I: the disk floors are measured again before the bake; QED64_ADOPT_IGNORE_DISK=1 skips them", () => {
    const repo = fakeRepo("disk");
    const SEQ = "104857600,104857600,1048576"; // 100 GB at the plan and at the start, 1 GB at the bake
    const r = repo.run(repo.stageArgs(), { FAKE_DF_SEQ: SEQ });
    droppedOnce(r, /^DROPPED full \(disk: 1 GB free under .*\/work, the bake, the fat tree and the candidate needs 14 GB /);
    for (const log of ["fetch", "receipt", "slim-lean-core", "slim-mathlib-rest", "audit"]) expect(fs.existsSync(path.join(repo.L, `full-${log}.log`)), log).toBe(true);
    expect(repo.calls("bake")).toEqual([]);
    repo.resetLog();
    const s = repo.run(repo.stageArgs(), { FAKE_DF_SEQ: SEQ, QED64_ADOPT_IGNORE_DISK: "1" });
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(s.stdout).toContain(`${STAGED}\n`);
  });

  test("J: the watchdog stops only its own heavy process when reclaimable memory stays low", () => {
    const repo = fakeRepo("watchdog");
    const S = state(repo.STAGING);
    const t0 = Date.now();
    const r = repo.run(repo.stageArgs(), { FAKE_FREE_PAGES: "1", FAKE_LOW_SLOW: "1", QED64_ADOPT_WATCH_S: "2", FAKE_SLOW: "bake" });
    expect(Date.now() - t0).toBeLessThan(20_000);
    droppedOnce(r, /^DROPPED full \(bake: stopped by the memory watchdog \(reclaimable memory under 2048 MiB for 2 s; /);
    expect(fs.readFileSync(path.join(repo.LOG, "bake.signal"), "utf8")).toBe("TERM");
    expect(state(repo.STAGING)).toEqual(S);
    const pid = repo.calls("bake")[0].pid as number;
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("K: re-entrant: a second --stage starts from an empty work/adopt/<id>/full and stages the same entry", () => {
    const repo = fakeRepo("again");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const first = fs.readFileSync(path.join(repo.FV, "staging/snapshots/index.json"), "utf8");
    fs.writeFileSync(path.join(repo.FV, "first-run-only"), "x");
    fs.writeFileSync(path.join(repo.FV, "staging/snapshots/first-run-only"), "x");
    const r = repo.run(repo.stageArgs());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("STAGED full: "))).toEqual([STAGED]);
    expect(fs.readFileSync(path.join(repo.FV, "staging/snapshots/index.json"), "utf8")).toBe(first);
    expect(fs.existsSync(path.join(repo.FV, "first-run-only"))).toBe(false);
    expect(fs.existsSync(path.join(repo.FV, "staging/snapshots/first-run-only"))).toBe(false);
  });
});

describe("adopt-full.sh --promote", { timeout: 120_000 }, () => {
  test("L: promotes the staged set into --public, keeps the curated set as snapshots.curated, keeps only the receipt, and prints the landing", () => {
    const repo = fakeRepo("promote");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const r = repo.run(repo.promoteArgs());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("PROMOTED full into "))).toEqual([`PROMOTED full into ${repo.PUB}: ${STAGED.replace(/^STAGED full: /, "")}`]);
    expect(names(path.join(repo.STAGING, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots.curated/index.json"), "utf8")).toBe(CURATED_TEXT);
    const served = JSON.parse(fs.readFileSync(path.join(repo.PUB, "snapshots/index.json"), "utf8")) as Index;
    expect(served.snapshots.map((e) => e.name)).toEqual(["init", "mathlib", "full"]);
    expect(served.snapshots[2]!.optIn).toBe(true);
    expect(fs.existsSync(path.join(repo.PUB, `snapshots/full.${D16}.snapz`))).toBe(true);
    expect(fs.readdirSync(repo.FV).sort()).toEqual(["VERDICT", "receipt.json", "staged.sha256"]);
    expect(r.stdout).toContain(` 1. Land ${ID} with it`);
    expect(r.stdout).toContain("full's (about 0 MB)");
    expect(r.stdout).toContain("at this FIRST landing of full, the checklist of docs/REBUILD.md §3c ('First landing')");
    expect(r.stdout).toContain("    Before the push, note the commit the live /qed64-build.json names: it is step 5's <rollback-target main>.\n");
  });

  test("M: nothing staged, or a staged set changed since --stage, refuses", () => {
    const repo = fakeRepo("promote-refusals");
    refused(repo.run(repo.promoteArgs()), /nothing is staged/);
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    fs.appendFileSync(path.join(repo.FV, "staging/snapshots/index.json"), " ");
    refused(repo.run(repo.promoteArgs()), /changed since --stage/);
  });

  test("N: a failed promote puts work/staging and --public back on the curated set, and the retry promotes", () => {
    const repo = fakeRepo("put-back");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const S = state(repo.STAGING), P = state(repo.PUB);
    const snapz = path.join(repo.FV, `staging/snapshots/full.${D16}.snapz`);
    const kept = fs.readFileSync(snapz);
    fs.writeFileSync(snapz, Buffer.alloc(kept.length, 0x2a)); // other bytes, the same size
    const r = repo.run(repo.promoteArgs());
    droppedOnce(r, /^DROPPED full \(promote-dry: exit 2: promote: snapshot full: .* — restage it .*; work\/staging and --public are back on the curated set\)$/);
    expect(fs.existsSync(path.join(repo.STAGING, "snapshots.curated"))).toBe(false);
    expect(state(repo.STAGING)).toEqual(S);
    expect(state(repo.PUB)).toEqual(P);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^STAGED/);
    fs.writeFileSync(snapz, kept);
    const retry = repo.run(repo.promoteArgs());
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(retry.stdout).toMatch(/^PROMOTED full into /m);
  });

  test("N2: at a pairing already promoted, a failed promote ends work/staging and --public on the curated set (the earlier merged set is not kept); the retry promotes", () => {
    const repo = fakeRepo("put-back-promoted");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    expect(repo.run(repo.promoteArgs()).status).toBe(0);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const snapz = path.join(repo.FV, `staging/snapshots/full.${D16}.snapz`);
    const kept = fs.readFileSync(snapz);
    fs.writeFileSync(snapz, Buffer.alloc(kept.length, 0x2a)); // other bytes, the same size
    const r = repo.run(repo.promoteArgs());
    expect(r.stdout).toContain(`  swap       ${repo.STAGING}/snapshots (an earlier merged set) removed, ${repo.STAGING}/snapshots.curated kept; a copy of ${repo.FV}/staging/snapshots becomes ${repo.STAGING}/snapshots (a failure puts the curated set back there and re-promotes it: ${repo.PUB} then serves no full)\n`);
    droppedOnce(r, /^DROPPED full \(promote-dry: exit 2: promote: snapshot full: .* — restage it .*; work\/staging and --public are back on the curated set\)$/);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots/index.json"), "utf8")).toBe(CURATED_TEXT);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots.curated/index.json"), "utf8")).toBe(CURATED_TEXT);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib"]);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^STAGED/);
    fs.writeFileSync(snapz, kept);
    const retry = repo.run(repo.promoteArgs());
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(retry.stdout).toMatch(/^PROMOTED full into /m);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });

  test("O: at a pairing already promoted, --stage reads the curated set from snapshots.curated and --promote replaces the merged set", () => {
    const repo = fakeRepo("restage");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    expect(repo.run(repo.promoteArgs()).status).toBe(0);
    const again = repo.run(repo.stageArgs());
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain(`  staging    ${repo.STAGING}, read only: the curated set is ${repo.STAGING}/snapshots.curated\n`);
    const r = repo.run(repo.promoteArgs());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^PROMOTED full into /m);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots.curated/index.json"), "utf8")).toBe(CURATED_TEXT);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });
});

describe("adopt-full.sh: disk floors, signals and retries", { timeout: 120_000 }, () => {
  test("T: a re-stage never removes a STAGED or PROMOTED work/adopt/<id>/full to make room: without 20 GB free besides it, it drops before the removal, so the set and its verdict stay and a staged set still promotes", () => {
    const repo = fakeRepo("restage-tight");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const verdict = fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8"), fp = fs.readFileSync(path.join(repo.FV, "staged.sha256"), "utf8");
    const staged = state(path.join(repo.FV, "staging"));
    const DU9 = { FAKE_DU_KIB: GiB(9) }; // the previous full/ holds 9 GB
    const fetches = () => repo.calls("tools").filter((a: string[]) => a[0] === "fetch");
    // 15 GB free beside the 9 GB staged set: counted as free, that made 24 GB, and the set went before the floor
    // measured 15 again (du counts clones a removal does not free); the set is not counted now
    repo.resetLog();
    const tight = repo.run(repo.stageArgs(), { ...DU9, FAKE_DF_SEQ: GiB(15) });
    droppedOnce(tight, new RegExp(`^DROPPED full \\(disk: 15 GB free under ${esc(repo.q)}/work, the stage \\(not counting the STAGED set in ${esc(repo.FV)}, which a drop keeps\\) needs 20 GB `));
    expect(tight.stdout).toContain(`  disk       15 GB free under ${repo.q}/work, not counting the STAGED set in ${repo.FV}, which a drop keeps; floor 20 GB, `);
    expect(fetches()).toEqual([]);
    // a gate drop before the removal too
    const page = path.join(repo.q, "frontend/src/library-choice.ts"), pageText = fs.readFileSync(page, "utf8");
    fs.writeFileSync(page, "export const OPT_IN_PAGE = 0;\n");
    droppedOnce(repo.run(repo.stageArgs()), /^DROPPED full \(frontend\/src\/library-choice\.ts exports no OPT_IN_PAGE /);
    fs.writeFileSync(page, pageText);
    // both left the earlier verdict and set alone, so the lane-tested set still promotes (2 GB is enough there)
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toBe(verdict);
    expect(fs.readFileSync(path.join(repo.FV, "staged.sha256"), "utf8")).toBe(fp);
    expect(state(path.join(repo.FV, "staging"))).toEqual(staged);
    const promoted = repo.run(repo.promoteArgs(), { FAKE_DF_SEQ: GiB(5) });
    expect(promoted.status, promoted.stdout + promoted.stderr).toBe(0);
    expect(promoted.stdout).toMatch(/^PROMOTED full into /m);
    // a PROMOTED set is not counted either: its verdict stays
    repo.resetLog();
    const after = repo.run(repo.stageArgs(), { ...DU9, FAKE_DF_SEQ: GiB(15) });
    droppedOnce(after, new RegExp(`^DROPPED full \\(disk: 15 GB free under ${esc(repo.q)}/work, the stage \\(not counting the PROMOTED set in ${esc(repo.FV)}, which a drop keeps\\) needs 20 GB `));
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^PROMOTED full into /);
    expect(fetches()).toEqual([]);
  });

  test("T2: a re-stage over a set that failed (DROPPED, or no verdict) counts it as free, and measures again once it is gone", () => {
    const repo = fakeRepo("restage-failed");
    const failed = () => droppedOnce(repo.run(repo.stageArgs(), { FAKE_FAIL: "bake" }), /^DROPPED full \(bake: exit 1: /);
    const DU9 = { FAKE_DU_KIB: GiB(9) }; // the previous full/ holds 9 GB
    const fetches = () => repo.calls("tools").filter((a: string[]) => a[0] === "fetch");
    const SEQ = [GiB(15), GiB(15), GiB(24)].join(","); // 15 GB free, then 24 once the old set is gone
    // 15 GB free and the 9 GB it removes first: the plan passes, and once it is gone 24 GB is measured again: staged
    failed();
    repo.resetLog();
    const fits = repo.run(repo.stageArgs(), { ...DU9, FAKE_DF_SEQ: SEQ });
    expect(fits.status, fits.stdout + fits.stderr).toBe(0);
    expect(fits.stdout).toContain(`  disk       15 GB free under ${repo.q}/work and 9 GB in ${repo.FV}, which the stage removes first; floor 20 GB, `);
    expect(fits.stdout).toContain(`${STAGED}\n`);
    // a set with no verdict (a stage killed past its traps) has failed too
    failed();
    fs.rmSync(path.join(repo.FV, "VERDICT"));
    repo.resetLog();
    const bare = repo.run(repo.stageArgs(), { ...DU9, FAKE_DF_SEQ: SEQ });
    expect(bare.status, bare.stdout + bare.stderr).toBe(0);
    expect(bare.stdout).toContain(` and 9 GB in ${repo.FV}, which the stage removes first; floor 20 GB, `);
    // the removal freed less than counted (APFS clones): measured again, it drops before the fetch
    failed();
    repo.resetLog();
    const short = repo.run(repo.stageArgs(), { ...DU9, FAKE_DF_SEQ: GiB(15) });
    droppedOnce(short, new RegExp(`^DROPPED full \\(disk: 15 GB free under ${esc(repo.q)}/work, the stage \\(measured again without the previous ${esc(repo.FV)}\\) needs 20 GB `));
    expect(fetches()).toEqual([]);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^DROPPED full \(disk: 15 GB free /);
  });

  test("T3: the earlier set is this run's from its removal on: a removal that fails marks it DROPPED, so no STAGED verdict stays on a set the removal may have cut short", () => {
    const repo = fakeRepo("restage-rm-fails");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const failBin = path.join(path.dirname(repo.q), "fail-bin");
    write(path.join(failBin, "rm"), SLOW_RM, 0o755);
    const r = repo.run(repo.stageArgs(), { PATH: `${failBin}:${repo.BIN}:${process.env.PATH}`, FAKE_FAIL_RM: repo.FV });
    droppedOnce(r, new RegExp(`^DROPPED full \\(cannot create ${esc(repo.FV)}\\)$`));
    expect(r.stderr).toContain(`rm: ${repo.FV}: Operation not permitted`);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toBe(`DROPPED full (cannot create ${repo.FV})\n`);
    refused(repo.run(repo.promoteArgs()), /nothing is staged/);
  });

  test("U: --public on another volume: the candidate's floor counts --public's size, and --promote measures --public's volume", () => {
    const repo = fakeRepo("other-volume");
    const SEQ = [GiB(100), GiB(100), GiB(100), GiB(100), GiB(3)].join(","); // 3 GB free under work/ from the candidate on
    const r = repo.run(repo.stageArgs(), { FAKE_DF_OTHER: repo.PUB, FAKE_DU_KIB: GiB(2), FAKE_DF_SEQ: SEQ }); // --public: 2 GB elsewhere
    droppedOnce(r, /^DROPPED full \(disk: 3 GB free under .*\/work, the candidate's copy of full's \.snapz and of --public, on another volume \(2 GB\) needs 4 GB /);
    expect(fs.existsSync(path.join(repo.FV, "candidate"))).toBe(false);
    repo.resetLog();
    // the same disk and sizes with --public on work/'s volume: a clone, so --public's size is not counted. (The dropped
    // set goes first: the fake du reports 2 GB for any dir, which a failed set would add as free.)
    fs.rmSync(repo.FV, { recursive: true, force: true });
    const same = repo.run(repo.stageArgs(), { FAKE_DU_KIB: GiB(2), FAKE_DF_SEQ: SEQ });
    expect(same.status, same.stdout + same.stderr).toBe(0);
    // full's .snapz lands on --public's volume: 1 GB free there refuses the promote before anything moves
    const S = state(repo.STAGING), P = state(repo.PUB);
    const p = repo.run(repo.promoteArgs(), { FAKE_DF_OTHER: repo.PUB, FAKE_DF_OTHER_KIB: GiB(1) });
    droppedOnce(p, new RegExp(`^DROPPED full \\(disk: 1 GB free under ${esc(repo.PUB)}, the promote's copy of full's \\.snapz needs 2 GB `));
    expect(state(repo.STAGING)).toEqual(S);
    expect(state(repo.PUB)).toEqual(P);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^STAGED/);
    const ok = repo.run(repo.promoteArgs(), { FAKE_DF_OTHER: repo.PUB, FAKE_DF_OTHER_KIB: GiB(3) });
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });

  test.skipIf(process.getuid?.() === 0)("U2: a candidate copy that fails part-way leaves no partial candidate behind", () => {
    const repo = fakeRepo("candidate-copy");
    const unreadable = path.join(repo.PUB, "zz-unreadable"); // the copy of --public stops at it (not as root)
    fs.writeFileSync(unreadable, "x", { mode: 0o000 });
    try {
      const r = repo.run(repo.stageArgs());
      droppedOnce(r, new RegExp(`^DROPPED full \\(the candidate served tree could not be made \\(${esc(repo.FV)}/candidate\\)\\)$`));
      expect(fs.existsSync(path.join(repo.FV, "candidate"))).toBe(false);
      expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^DROPPED full \(the candidate served tree could not be made /);
    } finally {
      fs.chmodSync(unreadable, 0o644);
    }
  });

  test("V: a --promote killed past its traps after the swap (the curated set moved to snapshots.curated, a partial merged set in snapshots) is retried as it is", () => {
    const repo = fakeRepo("killed-promote");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    fs.renameSync(path.join(repo.STAGING, "snapshots"), path.join(repo.STAGING, "snapshots.curated"));
    fs.mkdirSync(path.join(repo.STAGING, "snapshots"));
    fs.copyFileSync(path.join(repo.FV, "staging/snapshots/index.json"), path.join(repo.STAGING, "snapshots/index.json"));
    const r = repo.run(repo.promoteArgs());
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^PROMOTED full into /m);
    expect(names(path.join(repo.STAGING, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots.curated/index.json"), "utf8")).toBe(CURATED_TEXT);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });

  test("W: a signal during a failed promote's put-back still prints the one DROPPED line, with what the put-back finished or how to finish it; a retry finishes it", async () => {
    const repo = fakeRepo("putback-signal");
    const ps = path.join(repo.q, "pipeline/release/promote-staging.mjs");
    fs.renameSync(ps, path.join(repo.q, "pipeline/release/promote-staging.real.mjs"));
    fs.writeFileSync(ps, SLOW_PROMOTE);
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const snapz = path.join(repo.FV, `staging/snapshots/full.${D16}.snapz`), kept = fs.readFileSync(snapz);
    fs.writeFileSync(snapz, Buffer.alloc(kept.length, 0x2a)); // promote-dry fails, then the put-back runs
    const running = path.join(repo.LOG, "putback.running");
    // a terminal's Ctrl-C: SIGINT to the whole process group stops the put-back part-way
    const a = repo.start(repo.promoteArgs(), { FAKE_SLOW_PUTBACK: "30000" });
    await waitFor(running);
    process.kill(-a.pid, "SIGINT");
    const ra = await a.done;
    droppedOnce(ra, new RegExp(`^DROPPED full \\(promote-dry: exit 2: promote: snapshot full: .*; stopped by SIGINT during the put-back: it may be unfinished: the curated set is in ${esc(repo.STAGING)}/snapshots\\.curated, or in ${esc(repo.STAGING)}/snapshots once that is gone; rerun --promote \\(a failure puts it back again\\), or restore `));
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^STAGED/);
    // the rerun the line names: the set still fails, and this put-back ends
    fs.rmSync(running);
    droppedOnce(repo.run(repo.promoteArgs()), /; work\/staging and --public are back on the curated set\)$/);
    expect(fs.readFileSync(path.join(repo.STAGING, "snapshots/index.json"), "utf8")).toBe(CURATED_TEXT);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib"]);
    // a SIGTERM to the script alone: the put-back ends, then the one line says what it finished
    const b = repo.start(repo.promoteArgs(), { FAKE_SLOW_PUTBACK: "2500" });
    await waitFor(running);
    process.kill(b.pid, "SIGTERM");
    const rb = await b.done;
    droppedOnce(rb, /^DROPPED full \(promote-dry: exit 2: promote: snapshot full: .*; stopped by SIGTERM during the put-back: work\/staging and --public are back on the curated set\)$/);
    fs.writeFileSync(snapz, kept);
    const retry = repo.run(repo.promoteArgs());
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });

  test("W2: a Ctrl-C, then a second one during the put-back the first started: bash runs no INT trap meanwhile, so the put-back dies, and the one DROPPED line says it may be unfinished", async () => {
    const repo = fakeRepo("putback-double-signal");
    const ps = path.join(repo.q, "pipeline/release/promote-staging.mjs");
    fs.renameSync(ps, path.join(repo.q, "pipeline/release/promote-staging.real.mjs"));
    fs.writeFileSync(ps, SLOW_PROMOTE);
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const running = path.join(repo.LOG, "putback.running");
    const p = repo.start(repo.promoteArgs(), { FAKE_SLOW_PUTBACK: "30000" });
    await waitFor(running); // the real promote, slowed
    fs.rmSync(running);
    process.kill(-p.pid, "SIGINT"); // the first Ctrl-C: the drop starts the put-back
    await waitFor(running); // the put-back's promote, slowed
    process.kill(-p.pid, "SIGINT"); // the second
    const r = await p.done;
    // bash 3.2 runs no INT trap while one runs; a bash that did would enter the drop again, which says the same
    droppedOnce(r, new RegExp(`^DROPPED full \\(stopped by SIGINT; (stopped by SIGINT during the put-back: )?it may be unfinished: the curated set is in ${esc(repo.STAGING)}/snapshots\\.curated, or in ${esc(repo.STAGING)}/snapshots once that is gone; rerun --promote `));
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^STAGED/);
    // the rerun the line names promotes
    fs.rmSync(running, { force: true });
    const retry = repo.run(repo.promoteArgs());
    expect(retry.status, retry.stdout + retry.stderr).toBe(0);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });

  test("X: a signal after the promote succeeded keeps it: the landing was printed before the cleanup, one line says the cleanup was cut short, exit 0", async () => {
    const repo = fakeRepo("after-promote");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const slowBin = path.join(path.dirname(repo.q), "slow-bin");
    write(path.join(slowBin, "rm"), SLOW_RM, 0o755);
    const slim = path.join(repo.FV, "lib-tree-slim");
    const p = repo.start(repo.promoteArgs(), { PATH: `${slowBin}:${repo.BIN}:${process.env.PATH}`, FAKE_SLOW_RM: slim });
    await waitFor(path.join(repo.LOG, "rm.slow"));
    process.kill(-p.pid, "SIGINT"); // a terminal's Ctrl-C during the cleanup
    const r = await p.done;
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.dropped).toEqual([]);
    expect(r.stdout).toMatch(/^PROMOTED full into /m);
    expect(r.stdout).toContain(` 1. Land ${ID} with it`);
    expect(r.stdout).toContain("scripts/r2-full-cleanup.sh --live <live main> --rollback <rollback-target main>, then again with --delete");
    expect(lastLine(r.stdout)).toBe(`stopped by SIGINT after the promote: full stays promoted into ${repo.PUB}; all in ${repo.FV} but VERDICT, receipt.json and staged.sha256 may be removed by hand`);
    expect(fs.existsSync(slim)).toBe(true); // the cleanup was cut short there
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^PROMOTED full into /);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
    refused(repo.run(repo.promoteArgs()), /nothing is staged/);
  });

  test("X2: once promoted, --promote exits 0 even when a removal in its cleanup fails (the last one's status was the script's)", () => {
    const repo = fakeRepo("promote-rm-fails");
    expect(repo.run(repo.stageArgs()).status).toBe(0);
    const failBin = path.join(path.dirname(repo.q), "fail-bin");
    write(path.join(failBin, "rm"), SLOW_RM, 0o755);
    // LC_ALL=C: the glob's last entry is staging, a removal the cleanup tries (under another locale VERDICT, which it keeps)
    const r = repo.run(repo.promoteArgs(), { PATH: `${failBin}:${repo.BIN}:${process.env.PATH}`, FAKE_FAIL_RM: repo.FV, LC_ALL: "C" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.dropped).toEqual([]);
    expect(r.stdout).toMatch(/^PROMOTED full into /m);
    expect(r.stdout).toContain(" 5. USER, from the second adoption that serves full on: ");
    expect(r.stderr).toContain(`rm: ${repo.FV}/staging: Operation not permitted`);
    expect(fs.existsSync(path.join(repo.FV, "staging"))).toBe(true);
    expect(fs.readFileSync(path.join(repo.FV, "VERDICT"), "utf8")).toMatch(/^PROMOTED full into /);
    expect(names(path.join(repo.PUB, "snapshots/index.json"))).toEqual(["init", "mathlib", "full"]);
  });
});

describe("scripts/r2-full-cleanup.sh against a stubbed rclone and curl", { timeout: 60_000 }, () => {
  // A throwaway git checkout whose history holds four served indexes: one with no entry, then the pairings of an old,
  // the rollback target's and the live deploy, each with its own full region; then a commit that changes no index.
  // rclone and curl are stubs on PATH:
  // `rclone lsf` lists FAKE_R2_FULL (or fails with FAKE_LSF_EXIT), `rclone delete` records its argv and the keys of its
  // --files-from-raw list; curl prints FAKE_SITE_INDEX (or fails with FAKE_CURL_EXIT).
  const OLD = "full.0000000000000000.snapz", ROLL = "full.1111111111111111.snapz", LIVE = "full.2222222222222222.snapz";
  const SITE = "https://qed64-site.invalid";
  const indexWith = (full: string | null) => JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: full === null ? [] : [
    { name: "init", url: "/snapshots/init.aaaaaaaaaaaaaaaa.snapz" }, { name: "mathlib", url: "/snapshots/mathlib.bbbbbbbbbbbbbbbb.snapz" },
    { name: "full", url: `/snapshots/${full}`, optIn: true },
  ] }, null, 2);
  const RCLONE = [
    "#!/bin/sh",
    'printf "%s\\n" "$*" >> "$FAKE_LOG/rclone.log"',
    'if [ "$1" = lsf ]; then',
    '  if [ -n "${FAKE_LSF_EXIT:-}" ]; then echo "Failed to lsf: directory not found" >&2; exit "$FAKE_LSF_EXIT"; fi',
    '  printf "%s\\n" "${FAKE_R2_FULL:-}" | tr "," "\\n" | sed "/^$/d"; exit 0',
    "fi",
    'if [ "$1" = delete ]; then prev=; for a; do [ "$prev" = --files-from-raw ] && cat "$a" >> "$FAKE_LOG/deleted-keys"; prev=$a; done; exit 0; fi',
    "exit 2",
    "",
  ].join("\n");
  const CURL = [
    "#!/bin/sh",
    'for u; do :; done; printf "%s\\n" "$u" >> "$FAKE_LOG/curl.log"',
    'if [ -n "${FAKE_CURL_EXIT:-}" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit "$FAKE_CURL_EXIT"; fi',
    'cat "$FAKE_SITE_INDEX"',
    "",
  ].join("\n");
  let dir: string, repo: string, bin: string, log: string, home: string;
  const commits: Record<string, string> = {};
  const env = (extra: Record<string, string>) => {
    const e: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FAKE_") && !k.startsWith("GIT_")) e[k] = v;
    return { ...e, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1", PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, ...extra };
  };
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=qed64-test", "-c", "user.email=test@qed64.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", env: env({}) });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const site = (full: string | null) => { const f = path.join(dir, `site-${full}.json`); fs.writeFileSync(f, indexWith(full)); return f; };
  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qed64-r2-cleanup-")));
    repo = path.join(dir, "repo"); bin = path.join(dir, "bin"); log = path.join(dir, "log"); home = path.join(dir, "home");
    for (const d of [path.join(repo, "scripts"), path.join(repo, "public/snapshots"), bin, log, home]) fs.mkdirSync(d, { recursive: true });
    fs.copyFileSync(path.join(root, "scripts/r2-full-cleanup.sh"), path.join(repo, "scripts/r2-full-cleanup.sh"));
    write(path.join(bin, "rclone"), RCLONE, 0o755);
    write(path.join(bin, "curl"), CURL, 0o755);
    git("init", "-q");
    for (const [name, full] of [["empty", null], ["old", OLD], ["roll", ROLL], ["live", LIVE]] as const) {
      fs.writeFileSync(path.join(repo, "public/snapshots/index.json"), indexWith(full));
      git("add", "-A");
      git("commit", "-q", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    fs.writeFileSync(path.join(repo, "later.txt"), "a change that leaves the index as it is\n");
    git("add", "-A");
    git("commit", "-q", "-m", "later");
    commits.later = git("rev-parse", "HEAD");
  });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const run = (args: string[], extra: Record<string, string> = {}) => {
    fs.rmSync(log, { recursive: true, force: true });
    fs.mkdirSync(log);
    const r = spawnSync("bash", [path.join(repo, "scripts/r2-full-cleanup.sh"), ...args], { cwd: dir, encoding: "utf8", timeout: 30_000, env: env({ FAKE_SITE_INDEX: site(LIVE), FAKE_R2_FULL: [OLD, ROLL, LIVE].join(","), ...extra }) });
    const read = (f: string) => (fs.existsSync(path.join(log, f)) ? fs.readFileSync(path.join(log, f), "utf8") : "");
    const rclone = read("rclone.log").split("\n");
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, deletes: rclone.filter((l) => l.startsWith("delete ")), deleted: read("deleted-keys"), lists: rclone.filter((l) => l.startsWith("lsf ")), fetched: read("curl.log") };
  };
  const live = () => ["--live", commits.live!, "--rollback", commits.roll!, "--site", SITE];

  test("Y: keeps what the live site, the live commit and the rollback target name; a dry run by default, and --delete deletes exactly the superseded keys", () => {
    const dry = run(live());
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.fetched).toBe(`${SITE}/snapshots/index.json\n`); // the live site's own index
    expect(dry.lists).toEqual(["lsf --files-only qed64-r2:qed64-artifacts/snapshots/ --include full.*.snapz"]);
    expect(dry.stdout).toContain(`kept, named by the live site's index or by ${commits.live} ${commits.roll}:\n  snapshots/${ROLL}\n  snapshots/${LIVE}\n`);
    expect(dry.stdout).toContain(`superseded, 1 key(s):\n  snapshots/${OLD}\n`);
    expect(dry.deletes).toHaveLength(1);
    expect(dry.deletes[0]).toMatch(/^delete qed64-r2:qed64-artifacts --files-from-raw \S+ --dry-run$/);
    expect(dry.deleted).toBe(`snapshots/${OLD}\n`);
    expect(dry.stdout.trimEnd().split("\n").at(-1)).toBe("dry run: nothing was deleted; rerun with --delete to delete these keys");
    const real = run([...live(), "--delete"]);
    expect(real.status, real.stderr).toBe(0);
    expect(real.deletes).toHaveLength(1);
    expect(real.deletes[0]).toMatch(/^delete qed64-r2:qed64-artifacts --files-from-raw \S+$/);
    expect(real.deleted).toBe(`snapshots/${OLD}\n`);
    const none = run(live(), { FAKE_R2_FULL: [ROLL, LIVE].join(",") });
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toContain("nothing to delete");
    expect(none.deletes).toEqual([]);
  });

  test("Y2: a stale --live: the live site's own index still keeps the live region", () => {
    const r = run(["--live", commits.roll!, "--rollback", commits.old!, "--site", SITE, "--delete"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`note: ${SITE}/snapshots/index.json is not ${commits.roll}'s; the keys of both are kept`);
    expect(r.stdout).toContain("nothing to delete");
    expect(r.deletes).toEqual([]);
  });

  test("Y3: fails closed: a mistyped commit, an index with no entry, an unreachable site, a failed listing or an odd key refuses with one stderr line, exit 2, and deletes nothing", () => {
    const refusedHere = (r: ReturnType<typeof run>, re: RegExp) => {
      expect(r.stderr.split("\n").filter(Boolean), r.stderr).toHaveLength(1);
      expect(r.stderr).toMatch(/^r2-full-cleanup: /);
      expect(r.stderr).toMatch(re);
      expect(r.status).toBe(2);
      expect(r.deletes).toEqual([]);
    };
    refusedHere(run(["--live", commits.live!, "--rollback", "0123abcd", "--site", SITE, "--delete"]), /git show 0123abcd:public\/snapshots\/index\.json failed/);
    refusedHere(run(["--live", commits.live!, "--rollback", commits.empty!, "--site", SITE, "--delete"]), /public\/snapshots\/index\.json names no snapshot entry/);
    refusedHere(run([...live(), "--delete"], { FAKE_CURL_EXIT: "22" }), new RegExp(`curl ${esc(SITE)}/snapshots/index\\.json failed: curl: \\(22\\)`));
    const page = path.join(dir, "error-page.html");
    fs.writeFileSync(page, "<html>Service Unavailable</html>\n");
    refusedHere(run([...live(), "--delete"], { FAKE_SITE_INDEX: page }), new RegExp(`${esc(SITE)}/snapshots/index\\.json is not JSON`));
    refusedHere(run([...live(), "--delete"], { FAKE_LSF_EXIT: "3" }), /rclone lsf qed64-r2:qed64-artifacts\/snapshots\/ failed: Failed to lsf/);
    refusedHere(run([...live(), "--delete"], { FAKE_R2_FULL: [OLD, "full.0000.snapz"].join(",") }), /rclone listed full\.0000\.snapz under snapshots\/, not a full\.<16 hex>\.snapz/);
    refusedHere(run(["--live", commits.live!, "--site", SITE, "--delete"]), /--rollback <a rollback target's commit> is required/);
    // a ref that git would read as an option, or as a path inside a commit
    refusedHere(run(["--live", commits.live!, "--rollback", "-n1", "--site", SITE, "--delete"]), /^r2-full-cleanup: -n1 is not a commit$/m);
    refusedHere(run(["--live", commits.live!, "--rollback", `${commits.roll}:public`, "--site", SITE, "--delete"]), new RegExp(`^r2-full-cleanup: ${commits.roll}:public is not a commit$`, "m"));
    refusedHere(run(["--live", "--delete", "--rollback", commits.roll!, "--site", SITE]), /^r2-full-cleanup: --delete is not a commit$/m);
  });

  test("Y4: a --rollback with --live's index keeps nothing more and refuses; so does a kept region R2 does not hold; two --rollback flags keep both", () => {
    const refusedHere = (r: ReturnType<typeof run>, re: RegExp) => {
      expect(r.stderr.split("\n").filter(Boolean), r.stderr).toHaveLength(1);
      expect(r.stderr).toMatch(re);
      expect(r.status).toBe(2);
      expect(r.deletes).toEqual([]);
    };
    // --live's own commit, and a later one that changed no index (HEAD~1 inside a landing of several commits)
    refusedHere(run(["--live", commits.live!, "--rollback", commits.live!, "--site", SITE, "--delete"]), new RegExp(`^r2-full-cleanup: --rollback ${commits.live} has --live's public/snapshots/index\\.json, so it keeps nothing more: `));
    refusedHere(run(["--live", commits.later!, "--rollback", commits.live!, "--site", SITE, "--delete"]), new RegExp(`^r2-full-cleanup: --rollback ${commits.live} has --live's public/snapshots/index\\.json`));
    // the rollback target's region is not in R2: the wrong remote, a commit never deployed, or a region already deleted
    refusedHere(run([...live(), "--delete"], { FAKE_R2_FULL: [OLD, LIVE].join(",") }), new RegExp(`^r2-full-cleanup: snapshots/${esc(ROLL)} is named by an index this run read, but R2 holds no such key: `));
    // the live index's commit later on, and two rollback targets: all three regions are kept, only the fourth goes
    const EXTRA = "full.3333333333333333.snapz";
    const two = run(["--live", commits.later!, "--rollback", commits.roll!, "--rollback", commits.old!, "--site", SITE, "--delete"], { FAKE_R2_FULL: [OLD, ROLL, LIVE, EXTRA].join(",") });
    expect(two.status, two.stderr).toBe(0);
    expect(two.stdout).toContain(`kept, named by the live site's index or by ${commits.later} ${commits.roll} ${commits.old}:\n  snapshots/${OLD}\n  snapshots/${ROLL}\n  snapshots/${LIVE}\n`);
    expect(two.stdout).toContain(`superseded, 1 key(s):\n  snapshots/${EXTRA}\n`);
    expect(two.deleted).toBe(`snapshots/${EXTRA}\n`);
  });
});

describe("adopt-full.sh: source text", () => {
  const text = fs.readFileSync(path.join(root, "pipeline/release/adopt-full.sh"), "utf8");
  const lines = text.split("\n");
  // Each line: inside a heredoc body (from a line holding <<EOF to the next line EOF), a comment, or executed.
  const kinds: { line: string; heredoc: boolean; comment: boolean; n: number }[] = [];
  {
    let inDoc = false;
    lines.forEach((line, n) => {
      if (inDoc) { kinds.push({ line, heredoc: true, comment: false, n }); if (line === "EOF") inDoc = false; return; }
      kinds.push({ line, heredoc: false, comment: /^\s*#/.test(line), n });
      if (line.includes("<<EOF")) inDoc = true;
    });
  }
  const executed = kinds.filter((k) => !k.heredoc && !k.comment);
  const nonComment = kinds.filter((k) => !k.comment);

  test("P: the bake runs QED64's own runner (QED64_RUNNER unset), with exactly its flags: adopt-full.sh's FULL_* constants, the umbrella roots, --opt-in; no --runner", () => {
    expect(text).toContain([
      '  step bake env -u QED64_RUNNER node --stack-size=8192 pipeline/snapshot/bake-snapshot.mjs --artifact "$W/artifact" --work "$FSNAP" --out "$FSTG/snapshots" \\',
      '    --name full --lib "$FSLIM" --reserve "$FULL_RESERVE" --probe "$FULL_PROBE" --roots "$UROOTS" --label "$FULL_LABEL" \\',
      '    --initial-bytes "$FULL_INITIAL" --maximum-bytes "$FULL_MAXIMUM" --opt-in',
    ].join("\n"));
    expect(text).not.toContain("--runner");
  });

  test("Q: every --lib, --artifact, --snap and --snap-dir names a tree under work/adopt/<id>/", () => {
    let seen = 0;
    for (const { line, n } of nonComment) {
      const tokens = line.trim().split(/\s+/);
      tokens.forEach((t, i) => {
        if (!["--lib", "--artifact", "--snap", "--snap-dir"].includes(t)) return;
        seen += 1;
        expect(tokens[i + 1], `line ${n + 1}: ${line}`).toMatch(/^"?\$(W\/|FSLIM\b|FFAT\b|FSNAP\b)/);
      });
    }
    expect(seen).toBeGreaterThanOrEqual(10);
  });

  test("R: --public is written only through promote-staging: no redirect into it, no cp/mv/ln/rm of it; one clone reads it", () => {
    for (const { line, n } of executed) {
      expect(line, `line ${n + 1}`).not.toMatch(/>\s*"?\$PUB/);
      expect(line, `line ${n + 1}`).not.toMatch(/\b(cp|mv|ln|rm)\b[^|;&]*"\$PUB/);
    }
    const clones = executed.filter(({ line }) => /clone_tree\b[^|;&]*"\$PUB/.test(line));
    expect(clones).toHaveLength(1);
    expect(clones[0]!.line).toContain('clone_tree "$PUB" "$CAND"');
  });

  test("S: step and watched run external commands only; no drop inside $( ); the overlays go under the candidate; no remove mode", () => {
    const functions = [...text.matchAll(/^(\w+)\(\) \{/gm)].map((m) => m[1]!);
    expect(functions).toEqual(expect.arrayContaining(["step", "watched", "drop", "put_back", "stage", "promote"]));
    const body = (name: string) => { const from = lines.findIndex((l) => l.startsWith(`${name}() {`)); return [from, lines.indexOf("}", from)] as const; };
    const [s0, s1] = body("step"), [w0, w1] = body("watched");
    expect([s0, w0].every((i) => i >= 0)).toBe(true);
    const outside = executed.filter(({ n }) => !(n >= s0 && n <= s1) && !(n >= w0 && n <= w1));
    const allowed = new Set(["node", "env", '"${F[@]}"', '"${sp[@]}"', '"${rp[@]}"']);
    // A call is `step`/`watched` in command position (a line's start, or after ; & | { ( ! then do else), outside
    // quoted text: each quoted string's contents are blanked first, so a word inside a message is no call.
    const blank = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, (q) => q[0] + " ".repeat(q.length - 2) + q[q.length - 1]);
    const TOKEN = /\s*("[^"]*"|\S+)/y;
    const token = (line: string, at: number) => { TOKEN.lastIndex = at; const m = TOKEN.exec(line); return m ? { word: m[1]!, end: TOKEN.lastIndex } : null; };
    let calls = 0;
    for (const { line, n } of outside) {
      for (const m of blank(line).matchAll(/(?:^|[;&|{(!]|\bthen\b|\bdo\b|\belse\b)\s*(step|watched)\s/g)) {
        const name = token(line, m.index! + m[0].length - 1);
        const command = name && token(line, name.end);
        calls += 1;
        expect(command, `line ${n + 1}: ${line}`).not.toBeNull();
        expect(allowed.has(command!.word), `line ${n + 1}: ${m[1]} runs ${command!.word}`).toBe(true);
        expect(functions, `line ${n + 1}`).not.toContain(command!.word);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(15);
    expect(text).toMatch(/^H=\(node .*; F=\(node /m);
    expect(text).toMatch(/^ {2}local sp=\(node /m);
    expect(text).toMatch(/^ {2}local rp=\(node /m);
    expect(lines.filter((l) => /\$\([^)]*\bdrop\b/.test(l))).toEqual([]);
    const overlays = executed.filter(({ line }) => / overlay --public /.test(line));
    expect(overlays).toHaveLength(2);
    for (const { line } of overlays) expect(line).toContain('overlay --public "$CAND"');
    expect(text).not.toContain("--remove");
    expect(text).not.toContain("REMOVE FAILED");
  });

  test("S2: once drop() has decided its line it ignores INT, TERM and HUP before it prints it, so a signal there can print neither a second line nor none", () => {
    const from = lines.findIndex((l) => l.startsWith("drop() {")), to = lines.indexOf("}", from);
    const drop = lines.slice(from, to + 1).map((l) => l.trim());
    const ignore = drop.indexOf("trap '' INT TERM HUP"), echo = drop.indexOf('echo "DROPPED full ($why)"');
    expect(ignore, drop.join("\n")).toBeGreaterThan(0);
    expect(echo).toBe(ignore + 1);
    expect(drop.slice(0, ignore).some((l) => /^echo /.test(l))).toBe(false);
  });
});
