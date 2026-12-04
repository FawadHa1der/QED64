#!/usr/bin/env node
// All of Mathlib (`full`, HARDENING #100): the checks of pipeline/release/adopt-full.sh, one subcommand each, and the
// opt-in rules tests/unit/served-index.test.ts holds the tracked index to. QED64-internal, not shipped (package.json
// `files`, closure.json `pipeline`); full-checks.d.mts types it for the unit tests. Node built-ins, adopt-helper.mjs,
// gen-umbrella.mjs, and two import-free TypeScript files loaded with Node's type stripping (lib/snapshots.ts,
// frontend/src/library-choice.ts). Exit 0: passed, its summary on stdout. Exit 1: a check failed; the reason is the
// LAST stdout line (adopt-full.sh quotes it). Exit 2: usage (`full-checks: …`) or `adoption`'s refusal (`adopt-full: …`),
// on stderr. Subcommands: gate, adoption, plan, receipt, coverage, entry, d1-probe, d1-verdict, overlay, fingerprint
// (docs/REBUILD.md §3c).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256File } from "./adopt-helper.mjs";
import { importName } from "../artifacts/gen-umbrella.mjs";

export const PACKS = Object.freeze(["lean-core", "mathlib-essential", "mathlib-game-extra", "mathlib-rest"]);
export const ENTRY_KEYS = Object.freeze(["name", "url", "digest", "bytes", "transfer", "imports", "runtime", "roots", "label", "initialBytes", "maximumBytes", "optIn"]);
export const MAX_RAW_BYTES = 2.9e9; // the configurable-libraries REPORT's go gates: raw <= 2.9 GB …
export const MAX_TRANSFER_BYTES = 0.9e9; // … and .snapz <= 0.9 GB
export const BYTES_PER_OBJECT = 37.45; // Phase 0: 2,156,246,605 B over 57,573,864 compactor objects
export const TABLE_LIMIT = Math.floor(0.7 * 2 ** 27); // 93,952,409: the compactor's object table doubles past it (kernel patch 0012)
export const WARN_HEADROOM = 0.15;
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const strip = (d) => String(d ?? "").replace(/^sha256:/, "");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isCore = (m) => /^(Init|Std|Lean|Lake)(\.|$)/.test(m);
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const readList = (f) => fs.readFileSync(f, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const sameSet = (a, b) => { const s = new Set(b); return a.length === s.size && new Set(a).size === a.length && a.every((x) => s.has(x)); };

/** kernel.patch order (adopt-release.sh patch_ge, lean4-wasm64 comparePatchIds): NNNN by number, then the suffix ("" first). null: not NNNN[a-z]. */
export function patchAtLeast(a, b) {
  const re = /^(\d{4})([a-z]?)$/, x = re.exec(String(a)), y = re.exec(String(b));
  if (!x || !y) return null;
  return Number(x[1]) !== Number(y[1]) ? Number(x[1]) > Number(y[1]) : x[2] >= y[2];
}

/** Does the pinned record carry whole Mathlib? [] when it does (configurable-libraries PLAN §7). */
export function planProblems(record, minPatch) {
  const packs = new Map((record?.packs ?? []).map((p) => [p?.id, p]));
  const out = [];
  if (!/^[0-9a-f]{64}$/.test(strip(packs.get("mathlib-rest")?.rawSha256))) out.push("the record lists no mathlib-rest pack with a raw sha256 (whole Mathlib ships from the kernel's stage2-core release on: K8 row 20)");
  if (!/^[0-9a-f]{64}$/.test(strip(packs.get("mathlib-game-extra")?.rawSha256))) out.push("the record lists no mathlib-game-extra pack with a raw sha256 (a tree without it misses part of closure(Mathlib))");
  const ge = patchAtLeast(record?.kernel?.patch, minPatch);
  if (ge !== true) out.push(`kernel.patch ${JSON.stringify(record?.kernel?.patch)} is ${ge === null ? "not NNNN[a-z]" : `below ${minPatch}`}: \`import Mathlib\` builds only on the stage2 core (K8 row 19)`);
  return out;
}

/** The two capability constants of this checkout (adopt #4); null when a file or its export is missing. */
export async function readOptInGate(repo) {
  const read = async (rel, name) => {
    try { const m = await import(pathToFileURL(path.join(repo, rel)).href); return typeof m[name] === "number" ? m[name] : null; } catch { return null; }
  };
  return { rules: await read("lib/snapshots.ts", "OPT_IN_RULES"), page: await read("frontend/src/library-choice.ts", "OPT_IN_PAGE") };
}
export const gateProblems = (g) => [
  ...(g.rules >= 1 ? [] : [`lib/snapshots.ts exports no OPT_IN_RULES of 1 or more (${g.rules ?? "absent"}): the library's opt-in rules are not all in this checkout`]),
  ...(g.page >= 1 ? [] : [`frontend/src/library-choice.ts exports no OPT_IN_PAGE of 1 or more (${g.page ?? "absent"}): the page's opt-in rules are not all in this checkout`]),
];

/** The rules an index that serves an opt-in entry must meet (HARDENING #100, Part 3): the `entry` step applies them to
 * the staged set, tests/unit/served-index.test.ts to the tracked index. `lib` is lib/snapshots.ts (isOptIn,
 * isChoosableOptIn, entryRoots, BASE_SNAPSHOTS); `gate` is readOptInGate's. [] = sound. */
export function optInProblems(index, lib, gate) {
  const out = [];
  const entries = Array.isArray(index?.snapshots) ? index.snapshots.filter((e) => e && typeof e === "object") : [];
  const base = new Set(lib.BASE_SNAPSHOTS);
  for (const e of entries) if (base.has(e.name)) {
    if (Object.hasOwn(e, "optIn")) out.push(`${e.name}: the base entry declares optIn (every session loads it)`);
    if (Object.hasOwn(e, "maximumBytes")) out.push(`${e.name}: the base entry declares maximumBytes (every session loads it: HARDENING #99)`);
  }
  const optIn = entries.filter((e) => lib.isOptIn(e));
  if (optIn.length === 0) return out;
  out.push(...gateProblems(gate));
  const curated = entries.find((e) => e.name === "mathlib");
  for (const e of optIn) {
    if (!lib.isChoosableOptIn(e)) out.push(`${e.name}: optIn ${JSON.stringify(e.optIn)} with roots ${JSON.stringify(e.roots)} is not choosable (only true, with roots)`);
    for (const k of ["initialBytes", "maximumBytes"]) if (!(Number.isSafeInteger(e[k]) && e[k] > 0)) out.push(`${e.name}: no ${k}`);
    if (!curated) { out.push(`${e.name}: the index has no mathlib entry beside it (an older reader would boot ${e.name} for a Mathlib header)`); continue; }
    const want = [...lib.entryRoots(curated)].sort(byteOrder), have = [...(Array.isArray(e.roots) ? e.roots : [])].sort(byteOrder);
    if (JSON.stringify(want) !== JSON.stringify(have)) out.push(`${e.name}: roots ${have.join(",")} are not mathlib's ${want.join(",")} (the choice shadows mathlib only when they cover its roots; an older reader stays off ${e.name} only when they claim no other)`);
    if (!(e.bytes > curated.bytes)) out.push(`${e.name}: ${e.bytes} raw bytes, not more than mathlib's ${curated.bytes} (an older reader's tie goes to the smaller entry)`);
  }
  return out;
}

/** A completed curated adoption of the pairing: { curated: <the curated set's dir> } or { refusal }. */
export function checkAdoption({ work, staging, pub, buildId }) {
  const read = (f) => { try { return fs.readFileSync(f); } catch { return null; } };
  const rt = read(path.join(work, "release/runtime/runtime-manifest.json"));
  if (!rt) return { refusal: `${work}/release/runtime/runtime-manifest.json is absent: the adoption of this release did not finish here` };
  let id; try { id = JSON.parse(rt).buildId; } catch { id = null; }
  if (id !== buildId) return { refusal: `${work}/release/runtime/runtime-manifest.json names runtime ${id}, the record ${buildId}` };
  for (const [what, f, fix] of [["the staged runtime manifest", path.join(staging, "runtime/runtime-manifest.json"), "rerun pipeline/release/adopt-release.sh"], ["--public's runtime manifest", path.join(pub, "runtime/runtime-manifest.json"), "pass the tree the adoption promoted into"]]) {
    const b = read(f);
    if (!b || !b.equals(rt)) return { refusal: `${what} ${f} is not this release's: ${fix}` };
  }
  const curated = fs.existsSync(path.join(staging, "snapshots.curated")) ? path.join(staging, "snapshots.curated") : path.join(staging, "snapshots");
  let idx; try { idx = readJson(path.join(curated, "index.json")); } catch (e) { return { refusal: `${curated}/index.json is not readable JSON (${e.code ?? e.message})` }; }
  const entries = Array.isArray(idx?.snapshots) ? idx.snapshots : [];
  for (const name of ["init", "mathlib"]) if (!entries.some((e) => e?.name === name)) return { refusal: `the curated set ${curated} has no ${name} entry` };
  for (const e of entries) {
    if (!e || typeof e !== "object") return { refusal: `the curated set ${curated} holds an entry that is not an object` };
    if (Object.hasOwn(e, "optIn")) return { refusal: `the curated set ${curated} lists an opt-in entry (${e.name}): restore the curated index there (rerun pipeline/release/adopt-release.sh for this pairing)` };
    if (e.runtime !== buildId) return { refusal: `the curated set's ${e.name} is paired with ${e.runtime}, not ${buildId}` };
    const f = path.join(curated, path.basename(String(e.url)));
    if (!fs.existsSync(f) || fs.statSync(f).size !== e.transfer) return { refusal: `${f} is absent or not the ${e.transfer} bytes its entry names` };
  }
  let pidx; try { pidx = readJson(path.join(pub, "snapshots/index.json")); } catch { return { refusal: `--public's snapshots/index.json is not readable JSON` }; }
  for (const e of entries) {
    const p = (pidx?.snapshots ?? []).find((x) => x?.name === e.name);
    if (JSON.stringify(p) !== JSON.stringify(e)) return { refusal: `--public's ${e.name} entry is not the curated set's: pass the tree the adoption promoted into` };
  }
  for (const rel of ["artifact/bin/lean.wasm", "lib-tree-slim/QED64/Essential.olean"]) if (!fs.existsSync(path.join(work, rel))) return { refusal: `${work}/${rel} is absent: rerun pipeline/release/adopt-release.sh` };
  const init = entries.find((e) => e.name === "init"), snap = path.join(work, "snapshot/init.snap");
  if (!fs.existsSync(snap) || fs.statSync(snap).size !== init.bytes) return { refusal: `${snap} is absent or not the curated init's ${init.bytes} bytes` };
  return { curated };
}

/** The receipt's checks (docs/REBUILD.md §3c, step 3): { problems, receipt? }. `manifests` by pack id (parsed profile
 * manifests), `lists` {rest, extra} (module names or null). Every count is computed (adopt review UD11 and #14). */
export function checkReceipt({ record, manifests, lists, leanVersion, buildId }) {
  const problems = [];
  const packs = new Map((record?.packs ?? []).map((p) => [p?.id, p]));
  const owner = new Map(), graph = new Map(), suffixes = new Map(), compilers = new Map(), commits = new Map();
  for (const id of PACKS) {
    const p = packs.get(id), m = manifests[id];
    if (!p) { problems.push(`the record lists no ${id} pack`); continue; }
    if (!m) { problems.push(`profiles/${id}.manifest.json was not fetched`); continue; }
    const c = m.content ?? {};
    if (m.digest !== `sha256:${sha256(Buffer.from(JSON.stringify(c)))}`) problems.push(`${id}: the manifest's digest does not re-derive from its content (pack.mjs's rule)`);
    if (c.release !== p.release) problems.push(`${id}: the manifest's release ${JSON.stringify(c.release)} is not the record's ${JSON.stringify(p.release)}`);
    if (c.lean?.version !== leanVersion || p.lean?.version !== leanVersion) problems.push(`${id}: packed for Lean ${c.lean?.version}/${p.lean?.version}, the runtime is Lean ${leanVersion}`);
    if (c.pack?.digest !== `sha256:${strip(p.rawSha256)}` || c.pack?.byteLength !== p.rawBytes) problems.push(`${id}: the manifest's raw pack is not the record's (digest or byteLength)`);
    if (JSON.stringify(c.roots ?? []) !== JSON.stringify(p.roots ?? [])) problems.push(`${id}: the manifest's roots are not the record's`);
    const mods = Object.entries(c.modules ?? {});
    if (mods.length !== p.modules) problems.push(`${id}: ${mods.length} modules in the manifest, the record says ${p.modules}`);
    for (const [name, mod] of mods) {
      if (owner.has(name)) problems.push(`${name} is in both ${owner.get(name)} and ${id}`); else owner.set(name, id);
      graph.set(name, Array.isArray(mod?.imports) ? mod.imports : []);
    }
    suffixes.set(id, /-(wasm64-[0-9a-f]{16})$/.exec(String(p.release))?.[1] ?? null);
    if (id !== "lean-core") { compilers.set(id, p.lean?.compiler ?? null); commits.set(id, p.mathlib?.commit ?? null); }
  }
  if (problems.length) return { problems };
  // One import build (adopt #7: one common suffix; whether it is the runtime's buildId is a note).
  if (new Set(suffixes.values()).size !== 1 || [...suffixes.values()].includes(null)) problems.push(`the four packs come from more than one build: ${[...suffixes].map(([i, s]) => `${i} ${s ?? "(no -wasm64-<16 hex> suffix)"}`).join(", ")}`);
  if (new Set(compilers.values()).size !== 1) problems.push(`the Mathlib packs were written by more than one compiler: ${[...compilers].map(([i, c]) => `${i} ${c}`).join(", ")}`);
  if (new Set(commits.values()).size !== 1 || [...commits.values()][0] !== record?.mathlib?.commit) problems.push(`the Mathlib packs are not all of the record's Mathlib ${record?.mathlib?.commit}`);
  if (JSON.stringify(packs.get("mathlib-rest").roots) !== JSON.stringify(["Mathlib"])) problems.push(`mathlib-rest's roots are ${JSON.stringify(packs.get("mathlib-rest").roots)}, not ["Mathlib"]`);
  // Disjoint (above) and closed.
  const dangling = [];
  for (const [name, imps] of graph) for (const i of imps) if (!graph.has(i)) dangling.push(`${name} → ${i}`);
  if (dangling.length) problems.push(`${dangling.length} import(s) leave the four packs (first: ${dangling[0]})`);
  if (owner.get("Init") !== "lean-core") problems.push("lean-core has no Init module");
  if (owner.get("Mathlib") !== "mathlib-rest") problems.push(`Mathlib is ${owner.has("Mathlib") ? `in ${owner.get("Mathlib")}` : "in no pack"}, not in mathlib-rest`);
  for (const [key, id] of [["rest", "mathlib-rest"], ["extra", "mathlib-game-extra"]]) {
    if (!lists[key]) problems.push(`lists/${key}-modules.txt is absent`);
    else if (!sameSet(lists[key], Object.keys(manifests[id].content.modules))) problems.push(`lists/${key}-modules.txt is not ${id}'s module set`);
  }
  if (problems.length) return { problems };
  // Covered: closure(Mathlib) lies in the union (closed + Mathlib present); the counts.
  const closure = (seeds) => { const seen = new Set(), stack = [...seeds]; while (stack.length) { const m = stack.pop(); if (seen.has(m) || !graph.has(m)) continue; seen.add(m); stack.push(...graph.get(m)); } return seen; };
  const essential = Object.keys(manifests["mathlib-essential"].content.modules);
  const loaded = closure(["Init", ...essential, "Mathlib"]); // the bake's header: QED64.Essential imports every essential module
  const mathlibClosure = closure(["Init", "Mathlib"]);
  const curated = new Set([...Object.keys(manifests["lean-core"].content.modules), ...essential]);
  const suffix = [...suffixes.values()][0];
  const counts = Object.fromEntries(PACKS.map((id) => [id, Object.keys(manifests[id].content.modules).length]));
  return { problems: [], receipt: {
    id: record.id, buildId, suffix, byValue: suffix === buildId,
    counts: { ...counts, union: graph.size, closureMathlib: mathlibClosure.size,
      mathlibModules: [...mathlibClosure].filter((m) => m === "Mathlib" || m.startsWith("Mathlib.")).length,
      expectedModules: loaded.size + 1 }, // + QED64.Essential
    beyondCurated: [...loaded].filter((m) => !curated.has(m)).sort(byteOrder),
  } };
}

/** adopt #3, UD6: the `import all` importers beyond curated (in the region) that the fixture's `-- importer: <M>` lines
 * do not list. An Init/Std/Lean/Lake importer counts too: curated bakes its own core modules from the same slim trees,
 * but one that only mathlib-game-extra or mathlib-rest carries is not curated (`core` names them; none at fc4f59e).
 * The check is per importer, not per edge or case: a new edge of a listed importer shows only in `edgesBeyond`, and a
 * line `-- importer: <M> (no case: <why>)` lists an importer that no case reaches (`withCase` counts the others).
 * `edges` counts every edge of the tree: an audit that read it lists some (Init's own). */
export function coverage({ edgesTsv, beyondCurated, fixtureText }) {
  const beyond = new Set(beyondCurated), importers = new Set();
  let edges = 0, edgesBeyond = 0;
  for (const line of edgesTsv.split("\n")) {
    const importer = line.split("\t")[0];
    if (!importer) continue;
    edges += 1;
    if (beyond.has(importer)) { importers.add(importer); edgesBeyond += 1; }
  }
  const lines = [...fixtureText.matchAll(/^-- importer: (\S+)([ \t]+\(no case: [^)\n]+\))?[ \t]*$/gm)];
  const listed = new Set(lines.map((m) => m[1])), noCase = new Set(lines.filter((m) => m[2]).map((m) => m[1]));
  const all = [...importers].sort(byteOrder);
  return {
    edges, edgesBeyond, importers: all, core: all.filter(isCore),
    withCase: all.filter((m) => listed.has(m) && !noCase.has(m)).length,
    missing: all.filter((m) => !listed.has(m)),
    stale: [...listed].filter((m) => !importers.has(m)).sort(byteOrder),
  };
}

/** The written entry, read back: a bake on a checkout without #99's --maximum-bytes or #100's --opt-in only warns on
 * the flag it does not know (HARDENING #100, Part 3). */
export function checkEntry({ merged, curated, dir, buildId, imports, roots, label, initialBytes, maximumBytes, lib, gate }) {
  const problems = [];
  const all = Array.isArray(merged?.snapshots) ? merged.snapshots : [];
  const full = all.find((e) => e?.name === "full");
  if (!full) return { problems: ["the staged set has no full entry after the bake"], lines: [] };
  if (JSON.stringify(all.filter((e) => e !== full)) !== JSON.stringify((curated?.snapshots ?? []).filter((e) => e?.name !== "full"))) problems.push("the bake changed another entry of the staged set: only full may be added");
  const keys = Object.keys(full);
  if (JSON.stringify(keys) !== JSON.stringify(ENTRY_KEYS)) problems.push(`full's keys are ${keys.join(",")}, not ${ENTRY_KEYS.join(",")} (a bake without --maximum-bytes or --opt-in only warns on the flag)`);
  const hex = strip(full.digest);
  if (!/^[0-9a-f]{64}$/.test(hex)) problems.push(`full's digest ${JSON.stringify(full.digest)} is not sha256:<64 hex>`);
  else {
    const url = `/snapshots/full.${hex.slice(0, 16)}.snapz`, f = path.join(dir, path.basename(url));
    if (full.url !== url) problems.push(`full's url is ${full.url}, not ${url}`);
    if (!fs.existsSync(f)) problems.push(`${f} is absent`);
    else if (fs.statSync(f).size !== full.transfer) problems.push(`${f} is ${fs.statSync(f).size} bytes, the entry's transfer is ${full.transfer}`);
    else if (sha256File(f) !== hex) problems.push(`${f}'s sha256 is not the entry's digest`);
  }
  const eq = (k, v) => { if (JSON.stringify(full[k]) !== JSON.stringify(v)) problems.push(`full's ${k} is ${JSON.stringify(full[k])}, not ${JSON.stringify(v)}`); };
  eq("imports", imports); eq("runtime", buildId); eq("roots", roots); eq("label", label);
  eq("initialBytes", initialBytes); eq("maximumBytes", maximumBytes); eq("optIn", true);
  if (!(Number.isSafeInteger(full.bytes) && full.bytes > 0 && full.bytes <= MAX_RAW_BYTES)) problems.push(`full is ${full.bytes} bytes raw, over the ${MAX_RAW_BYTES} bar (configurable-libraries REPORT) or not a size`);
  if (!(Number.isSafeInteger(full.transfer) && full.transfer > 0 && full.transfer <= MAX_TRANSFER_BYTES)) problems.push(`full's .snapz is ${full.transfer} bytes, over the ${MAX_TRANSFER_BYTES} bar or not a size`);
  problems.push(...optInProblems(merged, lib, gate));
  const mathlib = all.find((e) => e?.name === "mathlib");
  const objects = Math.round(full.bytes / BYTES_PER_OBJECT), headroom = 1 - objects / TABLE_LIMIT;
  const lines = [
    `full entry ok: ${full.url}, ${full.bytes} raw / ${full.transfer} wire (${mathlib ? (full.bytes / mathlib.bytes).toFixed(2) : "?"}x mathlib's raw); roots = mathlib's (${roots.length}); optIn true, initialBytes ${initialBytes}, maximumBytes ${maximumBytes}`,
    `full region: about ${objects} compactor objects at ${BYTES_PER_OBJECT} B each (Phase 0's density), ${(headroom * 100).toFixed(1)}% headroom under 0.7·2^27 = ${TABLE_LIMIT}`,
    ...(headroom < WARN_HEADROOM ? [`WARNING: under ${WARN_HEADROOM * 100}% estimated compactor headroom: plan the kernel's compactor change or the entry's retirement (configurable-libraries REPORT, "Recurring costs"); a real overflow fails the bake on "object compactor:"`] : []),
  ];
  return { problems, lines };
}

/** D1's probe: the region's own header (so --via-mem hits the environment the region holds), a module-count line
 * (the kernel's [WM] cell's pattern), then each fixture's lines without its imports. */
export function buildD1Probe({ imports, fixtures }) {
  const lines = [
    ...imports.map((m) => `import ${importName(m)}`),
    "-- adopt-full's D1 probe (HARDENING #100): the full region (snapshot-probe --via-mem) against a fresh import of",
    "-- the fat tree, both on this file. The header above is the full entry's imports, the environment the region holds.",
    "open Lean Elab Command in",
    "#eval show CommandElabM Unit from do",
    "  let env ← getEnv",
    '  logInfo m!"QED64-D1 modules={env.header.moduleNames.size}"',
  ];
  for (const { name, text } of fixtures) {
    lines.push(`-- from ${name}`);
    for (const l of text.replace(/\n+$/, "").split("\n")) if (!/^import\s/.test(l)) lines.push(l);
  }
  return `${lines.join("\n")}\n`;
}

/** A fixture's line that must fail ends with `-- expect: error` (a comment line never counts). buildD1Probe copies the
 * fixtures' lines as they are, so the probe carries the marks: these are its 1-based line numbers. */
const EXPECT_ERROR = /^(?!\s*--).*\S[ \t]+-- expect: error[ \t]*$/;
export const expectedErrorLines = (probeText) => probeText.split("\n").flatMap((l, i) => (EXPECT_ERROR.test(l) ? [i + 1] : []));
/** Lean's words for a name it does not know, new (`Unknown constant`) and old (`unknown identifier`). */
const UNKNOWN_NAME = /^unknown (constant|identifier|namespace)\b/i;

/** D1's verdict (adopt #2): the region and the fat tree print byte-identical messages, no message on a header line,
 * no unknown name, an error on each line the fixtures mark `-- expect: error` and on no other line (both arms
 * agreeing on a case that stopped elaborating prove nothing: HARDENING #100), and the region holds the receipt's
 * module count. → { ok: true, summary } | { ok: false, reason }. */
export function d1Verdict({ probeText, imports, expectedModules, region, fat }) {
  const no = (reason) => ({ ok: false, reason: `d1: ${reason}` });
  const lead = [];
  for (const l of probeText.split("\n")) { const m = /^import\s+(\S+)\s*$/.exec(l); if (!m) break; lead.push(m[1].replace(/[«»]/g, "")); }
  if (JSON.stringify(lead) !== JSON.stringify(imports)) return no(`the probe's header (${lead.join(", ")}) is not the region's key (${imports.join(", ")})`);
  for (const [arm, r] of [["region", region], ["fat-tree", fat]]) {
    if (r.exit !== 0 && r.exit !== 1) return no(`the ${arm} arm ended with exit ${r.exit} (${(r.log.trimEnd().split("\n").at(-1) ?? "").slice(0, 160)})`);
  }
  // why an arm stopped: the probe's FAIL line (node's error line when the probe itself crashed), then the runtime's own words
  const cause = (log) => [/^(?:SNAPSHOT PROBE FAIL|\w*Error): .*/m.exec(log)?.[0] ?? log.trimEnd().split("\n").at(-1),
    /^ {2}\[lean:stderr\] (.*(?:uncaught exception|INTERNAL PANIC|wasmLoadSnapshotMem failed): .*)/m.exec(log)?.[1]].filter(Boolean).join("; ").slice(0, 200);
  if (!/^load: tag=0 scalar=0 elapsed=\d+ms$/m.test(region.log)) return no(`the region arm did not load full.snap: no \`load: tag=0 scalar=0\` line (${cause(region.log)})`);
  const compile = (log) => [...log.matchAll(/^compile: tag=(\d+) elapsed=(\d+)ms errors=(\d+)$/gm)];
  const rc = compile(region.log), fc = compile(fat.log);
  for (const [arm, r, c] of [["region", region, rc], ["fat-tree", fat, fc]]) {
    if (c.length === 1 && c[0][1] === "0") continue;
    return no(`the ${arm} arm printed no single \`compile: tag=0\` line (${cause(r.log)})`);
  }
  if (rc[0][3] !== fc[0][3]) return no(`errors=${rc[0][3]} on the region, ${fc[0][3]} on the fat tree`);
  const messages = (log) => log.split("\n").filter((l) => l.startsWith("[lean:stdout] ")).map((l) => l.slice("[lean:stdout] ".length));
  const rm = messages(region.log), fm = messages(fat.log);
  if (rm.length !== fm.length) return no(`${rm.length} messages on the region, ${fm.length} on the fat tree`);
  const k = rm.findIndex((m, i) => m !== fm[i]);
  if (k >= 0) return no(`message ${k + 1} differs: region ${rm[k].slice(0, 120)} / fat tree ${fm[k].slice(0, 120)}`);
  let modules = null;
  const errorLines = [];
  for (const m of rm) {
    let j; try { j = JSON.parse(m); } catch { return no(`a message is not JSON: ${m.slice(0, 120)}`); }
    if (Number(j?.pos?.line) <= lead.length) return no(`a message on header line ${j.pos.line}: ${String(j.data).slice(0, 120)} (an import failed on both arms)`);
    const c = /^QED64-D1 modules=(\d+)$/.exec(String(j?.data ?? ""));
    if (c) modules = Number(c[1]);
    if (j?.severity !== "error") continue;
    if (!Number.isInteger(j?.pos?.line)) return no(`an error message names no line: ${String(j.data).slice(0, 120)}`);
    if (UNKNOWN_NAME.test(String(j.data))) return no(`probe line ${j.pos.line} names what this pin lacks, on both arms: ${String(j.data).slice(0, 120)} (fix that case of the fixture)`);
    errorLines.push(j.pos.line);
  }
  if (modules === null) return no("no `QED64-D1 modules=` message: the module-count line did not run");
  if (modules !== expectedModules) return no(`the region holds ${modules} modules, the receipt computes ${expectedModules}`);
  const expected = expectedErrorLines(probeText);
  for (const l of [...new Set([...expected, ...errorLines])].sort((a, b) => a - b)) {
    const n = errorLines.filter((x) => x === l).length, marked = expected.includes(l);
    if (n === (marked ? 1 : 0)) continue;
    return no(!marked ? `an error on probe line ${l}, on both arms, that no \`-- expect: error\` marks (a case stopped elaborating)`
      : n === 0 ? `no error on probe line ${l}, which \`-- expect: error\` marks (the case no longer fails on either arm: unmark it)`
        : `${n} errors on probe line ${l}, which \`-- expect: error\` marks for one`);
  }
  return { ok: true, summary: `D1 IDENTICAL: region = fat tree (${rm.length} messages, errors=${rc[0][3]} on both, as the fixtures expect; ${modules} modules)` };
}

/** A plain overlay index (PLAN §8): the same entries without optIn, in order; `only` keeps those names. */
export const plainOverlay = (index, only = null) => ({
  ...index,
  snapshots: index.snapshots.filter((e) => !only || only.includes(e.name)).map(({ optIn: _optIn, ...e }) => e),
});

/** `<sha256>  <label>` per [label, file] pair: the bytes and a fixed label, never the path, so a set moved aside with the
 * same bytes (the curated set as snapshots.curated, by a promote killed past its traps) keeps its fingerprint. */
export const fingerprint = (labelled) => labelled.map(([label, f]) => `${sha256File(f)}  ${label}\n`).join("");

// ------------------------------------------------------------------------------------------------- the CLI --
// Run only when this file is the main module. Compare realpaths: through a symlinked checkout Node loads the main
// module by its realpath while process.argv[1] keeps the symlink path (as olean-imports.mjs does).
const invokedDirectly = (() => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (invokedDirectly) {
  const [cmd, ...rest] = process.argv.slice(2);
  /** Usage: one `full-checks: …` line on stderr, exit 2. */
  const usage = (line) => { console.error(`full-checks: ${line}`); process.exit(2); };
  /** A failed check: the reason is the last stdout line, exit 1. */
  const fail = (line) => { console.log(line); process.exit(1); };
  const inside = (p, dir) => { const r = path.relative(dir, p); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
  const read = (f) => fs.readFileSync(f, "utf8");
  /** A JSON file; a parse error names the file (a missing one is fs's own error, which names it too). */
  const readJsonFile = (f) => { const text = read(f); try { return JSON.parse(text); } catch (e) { throw new Error(`${f} is not JSON (${e.message})`); } };
  const fullOf = (index) => (Array.isArray(index?.snapshots) ? index.snapshots.find((e) => e?.name === "full") : undefined);
  // `--name value` pairs (`--fixture` repeatable); anything else is positional, which no subcommand takes.
  const o = { _: [], fixture: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const m = /^--([a-z][a-z0-9-]*)$/.exec(rest[i]);
    if (!m) { o._.push(rest[i]); continue; }
    if (i + 1 >= rest.length) usage(`--${m[1]} needs a value`);
    const v = rest[(i += 1)];
    if (m[1] === "fixture") o.fixture.push(v);
    else if (Object.hasOwn(o, m[1])) usage(`--${m[1]} is given twice`);
    else o[m[1]] = v;
  }
  const need = (...names) => {
    const missing = names.filter((n) => typeof o[n] !== "string" || o[n] === "");
    if (missing.length) usage(`${cmd} needs ${missing.map((n) => `--${n} <…>`).join(" ")}`);
  };
  const JOBS = {
    gate: async () => {
      need("repo");
      const g = await readOptInGate(o.repo);
      const problems = gateProblems(g);
      if (problems.length) fail(problems.join("; "));
      console.log(`opt-in gate: lib/snapshots.ts OPT_IN_RULES ${g.rules}, frontend/src/library-choice.ts OPT_IN_PAGE ${g.page}`);
    },
    adoption: () => {
      need("work", "staging", "public", "build-id");
      let r;
      // Its every failure is a refusal (stderr, exit 2): adopt-full.sh captures this subcommand's stdout.
      try { r = checkAdoption({ work: o.work, staging: o.staging, pub: o.public, buildId: o["build-id"] }); }
      catch (e) { r = { refusal: `the completed-adoption check could not read its inputs (${String(e?.message ?? e).split("\n")[0]})` }; }
      if ("refusal" in r) { console.error(`adopt-full: ${r.refusal}`); process.exit(2); }
      console.log(r.curated);
    },
    plan: () => {
      need("release", "min-patch");
      const record = readJsonFile(o.release);
      const problems = planProblems(record, o["min-patch"]);
      if (problems.length) fail(problems.join("; "));
      console.log(`mathlib-game-extra and mathlib-rest at kernel.patch ${record.kernel.patch} (>= ${o["min-patch"]})`);
    },
    receipt: () => {
      need("release", "release-dir", "lean-version", "build-id", "out");
      const record = readJsonFile(o.release);
      const dir = path.resolve(o["release-dir"]);
      const manifests = {};
      for (const id of PACKS) {
        const f = path.join(dir, "profiles", `${id}.manifest.json`);
        if (fs.existsSync(f)) manifests[id] = readJsonFile(f);
      }
      const lists = {};
      for (const key of ["rest", "extra"]) {
        const rel = String(record?.modules?.[key] ?? `lists/${key}-modules.txt`);
        const f = path.resolve(dir, rel);
        if (!inside(f, dir)) usage(`receipt: the record's modules.${key} ${JSON.stringify(rel)} leaves --release-dir ${dir}`);
        lists[key] = fs.existsSync(f) ? readList(f) : null;
      }
      const { problems, receipt } = checkReceipt({ record, manifests, lists, leanVersion: o["lean-version"], buildId: o["build-id"] });
      if (problems.length) fail(problems.join("; "));
      fs.writeFileSync(o.out, `${JSON.stringify(receipt, null, 2)}\n`);
      const c = receipt.counts;
      console.log(`full-receipt ok: lean-core ${c["lean-core"]} + mathlib-essential ${c["mathlib-essential"]} + mathlib-game-extra ${c["mathlib-game-extra"]} + mathlib-rest ${c["mathlib-rest"]} = ${c.union} modules from one import build (${receipt.suffix}, ${receipt.byValue ? "the runtime's build" : "not the runtime's build id: packs from another build of the same import"}), disjoint and closed; closure(Mathlib) with Init ${c.closureMathlib} (Mathlib.* ${c.mathlibModules}); the region must hold ${c.expectedModules} modules`);
    },
    coverage: () => {
      need("receipt", "edges");
      if (o.fixture.length !== 1) usage("coverage needs one --fixture <lean>");
      const receipt = readJsonFile(o.receipt);
      if (!Array.isArray(receipt?.beyondCurated)) fail(`coverage: ${o.receipt} lists no beyondCurated modules`);
      const fixture = o.fixture[0];
      const r = coverage({ edgesTsv: read(o.edges), beyondCurated: receipt.beyondCurated, fixtureText: read(fixture) });
      const shown = path.relative(process.cwd(), path.resolve(fixture)) || fixture; // short: adopt-full runs from the checkout's root
      if (r.edges === 0) fail(`d1: ${o.edges} lists no \`import all\` edge: every Lean tree has some (Init's own), so the audit did not read the tree`);
      if (r.missing.length) fail(`d1: ${r.missing.length} importer(s) beyond curated not listed in ${shown}: ${r.missing.join(", ")} (add a case for its edges and list it as "-- importer: <module>", or as "-- importer: <module> (no case: <why>)")`);
      console.log(`d1 coverage ok: ${r.importers.length} importers beyond curated (${r.core.length} of them in Init/Std/Lean/Lake) with ${r.edgesBeyond} of the tree's ${r.edges} \`import all\` edges; ${r.importers.length} listed in ${shown}, ${r.withCase} with a case`);
      if (r.stale.length) console.log(`note: listed but no longer an importer: ${r.stale.join(", ")}`);
    },
    entry: async () => {
      need("index", "curated", "dir", "build-id", "imports", "roots", "label", "initial-bytes", "maximum-bytes", "repo");
      const lib = await import(pathToFileURL(path.join(o.repo, "lib/snapshots.ts")).href);
      const gate = await readOptInGate(o.repo);
      const { problems, lines } = checkEntry({
        merged: readJsonFile(o.index), curated: readJsonFile(o.curated), dir: o.dir, buildId: o["build-id"],
        imports: o.imports.split(","), roots: o.roots.split(","), label: o.label,
        initialBytes: Number(o["initial-bytes"]), maximumBytes: Number(o["maximum-bytes"]), lib, gate,
      });
      for (const l of lines) console.log(l);
      if (problems.length) fail(`entry: ${problems.join("; ")}`);
    },
    "d1-probe": () => {
      need("index", "out");
      if (o.fixture.length === 0) usage("d1-probe needs --fixture <lean> (repeatable)");
      const full = fullOf(readJsonFile(o.index));
      if (!full) fail(`d1-probe: ${o.index} has no full entry`);
      const text = buildD1Probe({ imports: full.imports, fixtures: o.fixture.map((f) => ({ name: path.basename(f), text: read(f) })) });
      fs.writeFileSync(o.out, text);
      console.log(`d1 probe: ${path.resolve(o.out)} (${text.split("\n").length - 1} lines; header ${full.imports.join(", ")})`);
    },
    "d1-verdict": () => {
      need("probe", "index", "receipt", "region", "region-exit", "fat", "fat-exit");
      const status = (name) => { const n = Number(o[name]); if (!Number.isInteger(n)) usage(`--${name} ${JSON.stringify(o[name])} is not an exit status`); return n; };
      const full = fullOf(readJsonFile(o.index));
      if (!full) fail(`d1: ${o.index} has no full entry`);
      const v = d1Verdict({
        probeText: read(o.probe), imports: full.imports, expectedModules: readJsonFile(o.receipt)?.counts?.expectedModules,
        region: { log: read(o.region), exit: status("region-exit") }, fat: { log: read(o.fat), exit: status("fat-exit") },
      });
      if (!v.ok) fail(v.reason);
      console.log(v.summary);
    },
    overlay: () => {
      need("public", "name");
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(o.name)) usage(`overlay: --name ${JSON.stringify(o.name)} is not a directory name ?snapshots= accepts (lib/params.ts)`);
      const snaps = path.join(o.public, "snapshots");
      const index = readJsonFile(path.join(snaps, "index.json"));
      const only = o.only === undefined ? null : o.only.split(",");
      for (const n of only ?? []) if (!index.snapshots.some((e) => e?.name === n)) fail(`overlay: ${path.join(snaps, "index.json")} has no ${n} entry`);
      const ov = plainOverlay(index, only);
      const dir = path.join(snaps, o.name);
      if (fs.existsSync(dir)) fail(`overlay: ${dir} exists already`);
      fs.mkdirSync(dir);
      for (const e of ov.snapshots) {
        const base = path.basename(String(e.url)), from = path.join(snaps, base), to = path.join(dir, base);
        try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); }
      }
      fs.writeFileSync(path.join(dir, "index.json"), JSON.stringify(ov, null, 2));
      console.log(`overlay snapshots/${o.name}: ${ov.snapshots.map((e) => e.name).join(", ")}, none opt-in (?snapshots=snapshots/${o.name})`);
    },
    fingerprint: () => {
      need("staged", "curated");
      if (o.fixture.length || Object.keys(o).some((k) => !["_", "fixture", "staged", "curated"].includes(k))) usage("fingerprint takes --staged <index> --curated <index> only");
      process.stdout.write(fingerprint([["staged", o.staged], ["curated", o.curated]]));
    },
  };
  if (!cmd || !Object.hasOwn(JOBS, cmd)) usage(`unknown subcommand ${JSON.stringify(cmd ?? "")} (${Object.keys(JOBS).join(", ")})`);
  if (o._.length) usage(`${cmd}: unexpected argument ${JSON.stringify(o._[0])}`);
  // Any other failure (an unreadable file, bad JSON) is one stdout line and exit 1, never a stack trace.
  try { await JOBS[cmd](); } catch (e) {
    const msg = String(e?.message ?? e).split("\n")[0];
    console.log(`${cmd}: ${e?.code && !msg.includes(e.code) ? `${e.code} ` : ""}${msg}`);
    process.exit(1);
  }
}
