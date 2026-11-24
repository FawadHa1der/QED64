#!/usr/bin/env node
// Earlier releases' snapshot regions are swept (HARDENING #95).
//
// 1. Boots a served build on a fresh profile with the page's default Mathlib example, so the init and Mathlib raw
//    regions land in OPFS (`qed64-snapshots/`). The live set is what that boot left: each digest entry of the index
//    whose raw file is complete (Mathlib's is required).
// 2. Plants files beside them:
//    - files of earlier releases: other digests of `init` and `mathlib`, raw, compressed and partials;
//    - foreign files: an unlisted name, an unpromoted `mathlib.dev.*`, a key shape the sweep does not know.
// 3. Reloads under `?snapshots=snapshots` (the served dir taken as an overlay), where the page must NOT sweep, and
//    checks that nothing moved.
// 4. Reloads the plain page and checks:
//    - every planted stale file is gone, and the page logged exactly those names, once;
//    - the foreign files stayed;
//    - the live regions were never touched: same size and lastModified as after step 1, and no `.snapz` request
//      during steps 3 and 4 (a sweep that removed a live region would be hidden by the boot's re-download
//      otherwise).
// Every load must reach `ready` (not `headerRefused`) with 0 worker deaths and no renderer crash. Page errors are
// recorded, not failed: the InfoView's "unsupported" reply (frontend/src/editor/infoview-edits.ts) raises one on
// every boot, as in the other lanes.
// Recorded, not gated: `walkProbe`, what this browser's `dir.keys()` walk does when the walker removes entries during
// it (lesson 25 says it ends; the File System Standard leaves entries changed mid-walk unspecified).
//
// Exit codes: 0 PASS; 1 FAIL (the product); 2 usage; 3 REFUSED (the harness: no browser, the page is not
// cross-origin isolated, or a ready first boot left no complete Mathlib region to compare).
// Usage: node tests/adversarial/stale-regions.mjs --url <served url> [--browser chromium|firefox] [--wait-ms 300000]
// Browser work: run under the host lock (docs/TESTING.md).
import { arg, browserName, launchBrowser } from "./harness.mjs";

const usage = (why) => { console.log(`stale-regions: usage: ${why ? `${why}; ` : ""}--url <served url> [--browser chromium|firefox] [--wait-ms N]`); process.exit(2); };
const URL_ = arg("url", "");
if (!URL_) usage();
try { new URL(URL_); } catch { usage(`--url ${URL_} is not a URL`); }
let BROWSER;
try { BROWSER = browserName(); } catch (e) { usage(String(e?.message ?? e)); }
const WAIT_MS = Number(arg("wait-ms", "300000"));
if (!Number.isFinite(WAIT_MS) || WAIT_MS <= 0) usage(`--wait-ms ${arg("wait-ms", "")} is not a positive number`);
const withQuery = (key, value) => { const u = new URL(URL_); u.searchParams.set(key, value); return u.toString(); };
const d16 = (c) => c.repeat(16);
const STALE = [
  `init.${d16("c")}.snapz.raw`,
  `mathlib.${d16("d")}.snapz.raw`, `mathlib.${d16("d")}.snapz.raw.partial`,
  `mathlib.${d16("e")}.snapz`, `mathlib.${d16("e")}.snapz.partial`,
];
const FOREIGN = [`widgets.${d16("f")}.snapz.raw`, `mathlib.dev.${d16("a")}.snapz.raw`, "notes.txt"];

let phase = "first";
const out = { browser: BROWSER, ok: true, why: [], loads: [], removedLogs: [], snapzRequests: [], pageErrors: [], crashed: false };
const fail = (why) => { out.ok = false; out.why.push(why); };
let browser, refused = null;
try {
  browser = await launchBrowser();
} catch (e) {
  console.log(`stale-regions: REFUSED the browser did not launch: ${String(e).split("\n")[0].slice(0, 160)}`);
  process.exit(3);
}
out.version = browser.version();
try {
  const context = await browser.newContext();
  // Context-level, so the prefetch worker's fetches count too.
  context.on("request", (r) => { const p = new URL(r.url()).pathname; if (/\.snapz$/.test(p)) out.snapzRequests.push({ phase, path: p }); });
  const page = await context.newPage();
  page.on("console", (m) => { const t = m.text(); if (t.startsWith("[qed64] removed ")) out.removedLogs.push({ phase, text: t.slice(0, 800) }); });
  page.on("pageerror", (e) => { if (out.pageErrors.length < 10) out.pageErrors.push(String(e).split("\n")[0].slice(0, 160)); });
  page.on("crash", () => { out.crashed = true; });

  /** The cache directory's files: size and lastModified (size -1: unreadable, e.g. held by a sync access handle). */
  const list = () => page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("qed64-snapshots", { create: true });
    const files = {};
    for await (const [name, h] of dir.entries()) {
      if (h.kind !== "file") continue;
      try { const f = await h.getFile(); files[name] = { size: f.size, mtime: f.lastModified }; } catch { files[name] = { size: -1, mtime: null }; }
    }
    return files;
  });
  /** One load: navigate, wait for the page's own settle, read its phase and worker deaths. */
  const load = async (url) => {
    const t0 = Date.now();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    if (!(await page.evaluate(() => globalThis.crossOriginIsolated === true).catch(() => false))) {
      refused = `${url} is not cross-origin isolated`;
      throw new Error(refused);
    }
    await page.waitForFunction(() => globalThis.qed64?.api?.settled, null, { timeout: 60_000 }).catch(() => {});
    const settled = await page.evaluate((ms) => globalThis.qed64.api.settled({ timeoutMs: ms }).then((s) => s?.phase ?? String(s), (e) => String(e?.message ?? e)), WAIT_MS).catch((e) => String(e));
    const stats = await page.evaluate(() => globalThis.qed64.test?.stats?.() ?? null).catch(() => null);
    const r = { phase, url: url.replace(/^https?:\/\/[^/]+/, ""), settled, ms: Date.now() - t0, deaths: stats?.workerDeaths ?? null };
    out.loads.push(r);
    if (settled !== "ready") fail(`${phase} load ${r.url}: ${settled}`);
    if (r.deaths !== 0) fail(`${phase} load ${r.url}: worker deaths ${r.deaths}`);
    return r;
  };

  // 1. First visit: the regions land in OPFS. The live set is what this boot left.
  await load(URL_);
  const index = await page.evaluate(() => fetch("/snapshots/index.json", { cache: "no-store" }).then((r) => r.json()));
  const first = await list();
  const keyed = index.snapshots.flatMap((e) => {
    const m = /^sha256:([0-9a-f]{64})$/.exec(e.digest ?? "");
    return m ? [{ name: `${e.name}.${m[1].slice(0, 16)}.snapz.raw`, bytes: e.bytes, entry: e.name }] : [];
  });
  const live = keyed.filter((k) => first[k.name]?.size === k.bytes);
  out.liveAfterBoot = Object.fromEntries(keyed.map((k) => [k.name, first[k.name] ?? null]));
  if (!live.some((k) => k.entry === "mathlib")) {
    refused = `the first boot left no complete Mathlib raw region (${JSON.stringify(out.liveAfterBoot)})`;
    throw new Error(refused);
  }

  // 2. Plant earlier releases' files and foreign ones.
  await page.evaluate(async (names) => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("qed64-snapshots", { create: true });
    for (const n of names) {
      const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
      await w.write(new Uint8Array(4096));
      await w.close();
    }
  }, [...STALE, ...FOREIGN]);
  const planted = await list();
  for (const n of [...STALE, ...FOREIGN]) if (planted[n]?.size !== 4096) fail(`planting ${n}: size ${planted[n]?.size ?? "missing"}`);

  // 3. An overlay load must not sweep.
  phase = "overlay";
  await load(withQuery("snapshots", "snapshots"));
  await page.waitForTimeout(3000);
  const afterOverlay = await list();
  const goneUnderOverlay = [...STALE, ...FOREIGN].filter((n) => !(n in afterOverlay));
  if (goneUnderOverlay.length) fail(`?snapshots= load removed ${goneUnderOverlay.join(", ")}`);
  if (out.removedLogs.some((l) => l.phase === "overlay")) fail("?snapshots= load logged a removal");

  // 4. A plain load sweeps exactly the stale files and never touches a live one.
  phase = "plain";
  await load(URL_);
  let after = await list();
  for (let i = 0; i < 30 && STALE.some((n) => n in after); i++) { await page.waitForTimeout(500); after = await list(); }
  const left = STALE.filter((n) => n in after);
  const lostForeign = FOREIGN.filter((n) => !(n in after));
  const touched = live.filter((k) => {
    const a = after[k.name], b = first[k.name];
    if (a?.size === -1) return false; // held by the session that just booted from it: present, not replaced
    return !a || a.size !== b.size || a.mtime !== b.mtime;
  });
  if (left.length) fail(`stale files left: ${left.join(", ")}`);
  if (lostForeign.length) fail(`foreign files removed: ${lostForeign.join(", ")}`);
  if (touched.length) fail(`live regions touched: ${touched.map((k) => `${k.name} ${JSON.stringify(after[k.name] ?? null)} (was ${JSON.stringify(first[k.name])})`).join(", ")}`);
  const fetched = out.snapzRequests.filter((r) => r.phase !== "first");
  if (fetched.length) fail(`.snapz fetched after the first boot: ${fetched.map((r) => `${r.phase} ${r.path}`).join(", ")}`);
  const sweepLogs = out.removedLogs.filter((l) => l.phase === "plain");
  const logged = sweepLogs.length === 1 ? sweepLogs[0].text.slice(sweepLogs[0].text.indexOf(": ") + 2).split(", ") : [];
  if (sweepLogs.length !== 1 || logged.length !== STALE.length || !STALE.every((n) => logged.includes(n))) fail(`removal log: ${JSON.stringify(sweepLogs)}`);
  out.finalFiles = Object.fromEntries(Object.entries(after).map(([n, v]) => [n, v.size]));
  if (out.crashed) fail("renderer crashed");

  // Recorded, not gated: removing entries inside a dir.keys() walk, in this browser.
  out.walkProbe = await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle("qed64-walk-probe", { create: true });
    const N = 8;
    for (let i = 0; i < N; i++) await (await (await dir.getFileHandle(`p${i}`, { create: true })).createWritable()).close();
    let yielded = 0, removed = 0, error = null;
    try {
      for await (const name of dir.keys()) { yielded += 1; await dir.removeEntry(name); removed += 1; }
    } catch (e) { error = String(e?.name ?? e); }
    let leftover = 0;
    for await (const name of dir.keys()) if (name) leftover += 1;
    await root.removeEntry("qed64-walk-probe", { recursive: true }).catch(() => {});
    return { files: N, yielded, removedDuringWalk: removed, leftAfterWalk: leftover, error };
  }).catch((e) => ({ error: String(e).slice(0, 160) }));
} catch (e) {
  if (!refused) fail(`harness: ${String(e).slice(0, 200)}`);
} finally {
  await browser.close().catch(() => {});
}
// A refusal is the harness's only while the product has not already failed: a first boot that never got ready is a FAIL.
if (refused && out.ok) { console.log(`stale-regions: REFUSED ${refused} (${out.browser} ${out.version})`); process.exit(3); }
if (refused) out.why.push(`(then: ${refused})`);
console.log(`RESULT stale-regions :: ${JSON.stringify(out)}`);
const walk = out.walkProbe ? `; walk probe: ${out.walkProbe.removedDuringWalk ?? "?"} of ${out.walkProbe.files ?? "?"} removed inside one keys() walk${out.walkProbe.error ? ` (${out.walkProbe.error})` : ""}` : "";
console.log(out.ok
  ? `stale-regions: PASS ${STALE.length} stale files swept on the plain load, none under ?snapshots=, ${FOREIGN.length} foreign files kept, the live regions untouched (0 .snapz after the first boot); loads ${out.loads.map((l) => `${(l.ms / 1000).toFixed(1)} s`).join(", ")}, 0 deaths${walk} (${out.browser} ${out.version})`
  : `stale-regions: FAIL ${out.why.join("; ")} (${out.browser} ${out.version})`);
process.exit(out.ok ? 0 : 1);
