#!/usr/bin/env node
// The stock page's library choice on a real page (HARDENING #100, part 2; frontend/src/library-choice.ts,
// library-store.ts, library-settings.ts), in Chromium and release Firefox, over a served build whose main
// /snapshots/index.json offers an opt-in `full` (All of Mathlib). It also carries the library's rules (part 1:
// cached-only boots, the click guard, the sweep's retired names) into a browser.
//
// What it needs: a served build whose hardened edge answers /snapshots/index.json with an index that lists `full`
// with `optIn: true`, beside the stock `init` and `mathlib`, all paired with the runtime the shell boots. Two places
// give one:
// (b) the adopt step's candidate (pipeline/release/adopt-full.sh --stage prints its shell recipe): pass its origin.
// (a) a lane tree of your own, while the shell boots a runtime whose regions you have (Setup (a) below).
//
// Setup (a): build it under this checkout's gitignored work/optin-page/, each step under the host lock. ROOT is never
// written by the lane.
//   1. The served tree, ROOT = work/optin-page/served-tree/:
//      - runtime/, profiles/ and embed-host.html: hard links (`ln`, or `cp -c` clones) of a served tree whose runtime
//        the shell boots (Phase 0's served-tree in the qed64-wt-sweep worktree's work/phase0/ pairs with
//        lean-v4.36.0-e4ef493);
//      - snapshots/: hard links of that tree's init and mathlib .snapz, and of a `full` region baked for the same
//        runtime (Phase 0's sits in its p0-both-cap overlay);
//      - snapshots/index.json: a NEW file (never a link): that tree's main index (init, mathlib) plus the `full` entry
//        of the overlay's index, with "label": "All of Mathlib (experimental)" and "optIn": true inserted right after
//        "maximumBytes". Check: every entry names the same `runtime`.
//   2. The shell: from frontend/, `node node_modules/vite/bin/vite.js build --configLoader native --outDir
//      <abs>/work/optin-page/dist --emptyOutDir` (never `npm run build:site`, whose plain `vite build` writes a bundle
//      into the shared node_modules/.vite-temp).
//   3. Copy work/optin-page/served-tree/snapshots/index.json over work/optin-page/dist/snapshots/index.json. The hardened
//      edge (infra/worker.js) answers /snapshots/index.json and /profiles/index.json from DIST, never from ROOT, and the
//      build copied the tracked index there, which names this checkout's own pairing (without `full` while the kill
//      switch of docs/DEPLOY.md is on), not ROOT's: where the two differ, the preflight below refuses without this step.
//   4. The server: scripts/serve-dist.mjs createDistServer({ dist, publicDir: root, edge: "hardened" }) behind a small
//      Node script that logs every /runtime/ and /snapshots/ request as `<ISO time> <method> <url>` on stdout, started
//      with DIST and ROOT as above on a free 127.0.0.1 port, its stdout to <out>/serve.log (pass it as --server-log).
//      Never `npm run preview:prod`, which serves <repo>/public. Stop the server by its PID.
// The preflight (before any browser; exit 3 REFUSED): GET <origin>/snapshots/index.json must list exactly one entry
// named `full`, with optIn true, a sha256 digest, positive bytes, transfer, initialBytes and maximumBytes, and roots;
// the refusal names the entries the index lists. The runtime manifest's buildId must equal every entry's runtime.
// Everything about `full` is read from the served entry: the region file is snapshotCacheKey(full) + ".raw", the
// `updated` scenario's digest is derived from the served one, and the expected words come from library-choice.ts. The
// version line's Mathlib comes from this checkout's toolchain record, when that record is the served runtime's (else the
// line may be hidden, or must name the served Lean). So start the lane from the checkout the served shell was built from.
//
// Scenarios (each in a fresh persistent profile, <out>/<browser>/<scenario>/profile, removed afterwards unless
// --keep-profiles; each also needs no unexpected page error and no renderer crash, except Chromium's `crash`, which
// crashes a page on purpose):
//   first-visit, chip-dialog, download-cancel, download-switch, cached-boot, switch-back, remove, second-tab, crash,
//   discard, withdrawn, updated, evicted, halt-curated, incognito, embed, short-memory (Chromium: all 17);
//   first-visit, chip-dialog, download-switch, cached-boot, crash (seeded), discard, evicted, embed (release Firefox:
//   8, QED64_FIREFOX_CHANNEL=moz-firefox); firefox-private only with --firefox-private.
// A renderer crash is the page's `crash` event, and in Firefox also a minidump in the profile once its context has
// closed: release Firefox, driven over WebDriver BiDi, emits no `crash` event. Any dumps are copied to
// <out>/firefox/<scenario>.minidumps/ before the profile goes.
// Each browser then runs the `quit` probe, reported and never counted: a fresh profile loads All of Mathlib, the
// browser quits with no page closed first, and the profile starts again. Chromium quits as a visitor's does: SIGTERM to
// its own process, the full Chromium (Playwright's channel "chromium"), found by `--user-data-dir=<profile>` without
// `--type=`, since Playwright's context.close() loses even a trivial page's exit writes. Only that PID is signalled; if
// it has not exited 30 s after the SIGTERM it gets SIGKILL, and the probe is inconclusive. Firefox closes its context.
// The line reads `pagehide ran` (the exit events ran: the next start boots the library with no note), `read as a crash` (it says the library
// did not finish last time) or `inconclusive (<why>)` (any other state, no marker before the quit, a forced kill, or a
// probe that could not finish). Any line but `pagehide ran` goes to the owner before the first --promote
// (docs/TESTING.md).
//
// Usage: node tests/adversarial/library-settings.mjs --url <served origin> --out <dir> [--browser chromium|firefox]
//          [--only <scenario>] [--server-log <file>] [--wait-ms 600000] [--beyond <module>] [--keep-profiles]
//          [--firefox-private]
// Without --browser, Chromium runs, then release Firefox (harness coolDown between). Firefox's worker fetches are not
// context events, so every Firefox count check needs --server-log (else REFUSED). Run it under the host lock
// (docs/TESTING.md). --beyond (default Mathlib.CategoryTheory.Category.Basic) is a module in `full` and not in curated.
// Exit: 0 pass; 1 a scenario failed; 2 usage; 3 REFUSED (the preflight, no launch, a page that answers it is not
// cross-origin isolated, a URL with ?snapshots= or ?runtime=, test hatch not 0.2.0, `full` not offered after the first
// boot, a Firefox count check without --server-log, an --only that selects nothing). An isolation probe that throws
// fails its scenario, never the run. The quit probe never changes the exit code.
// Pass lines: `library-settings: 17/17 pass (chromium <version>)` and `library-settings: 8/8 pass (firefox <version>,
// moz-firefox)`: release Firefox names its channel as QED64_FIREFOX_CHANNEL gives it; without one the line reads
// `(Playwright firefox <version>)`, which is not release Firefox. Each is followed by `library-settings: quit probe:
// <outcome> (<the same browser words>)`, the outcome `pagehide ran`, `read as a crash` or `inconclusive (…)`. The JSON
// records the same words as `browser`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { arg, coolDown, fetchJson, has, onlyMatches, resolveTarget, teeLog } from "./harness.mjs";
import { snapshotCacheKey } from "../../lib/snapshots.ts";
import * as W from "../../frontend/src/library-choice.ts";
import { coverageHint } from "../../frontend/src/mathlib-coverage.ts";

/** The toolchain record the page built from this checkout names its Mathlib from (frontend/vite.config.ts). */
const RECORD = JSON.parse(fs.readFileSync(new URL("../../toolchain/lean4-wasm64-release.json", import.meta.url), "utf8"));
const usage = (why) => { console.log(`library-settings: usage: ${why ? `${why}; ` : ""}--url <served origin> --out <dir> [--browser chromium|firefox] [--only <scenario>] [--server-log <file>] [--wait-ms N] [--beyond <module>] [--keep-profiles] [--firefox-private]`); process.exit(2); };
const URL_ = arg("url", "");
const OUT = arg("out", "");
if (!URL_ || !OUT) usage(!URL_ ? "--url is missing" : "--out is missing");
try { new URL(URL_); } catch { usage(`--url ${URL_} is not a URL`); }
const BROWSER_ARG = arg("browser", "");
if (BROWSER_ARG && BROWSER_ARG !== "chromium" && BROWSER_ARG !== "firefox") usage(`--browser ${BROWSER_ARG}: chromium or firefox`);
const BROWSERS = BROWSER_ARG ? [BROWSER_ARG] : ["chromium", "firefox"];
const ONLY = arg("only", "");
const SERVER_LOG = arg("server-log", "");
const WAIT_MS = Number(arg("wait-ms", "600000"));
if (!Number.isFinite(WAIT_MS) || WAIT_MS <= 0) usage(`--wait-ms ${arg("wait-ms", "")} is not a positive number`);
const BEYOND = arg("beyond", "Mathlib.CategoryTheory.Category.Basic");
const KEEP = has("--keep-profiles");
const FIREFOX_PRIVATE = has("--firefox-private");
const FIREFOX_CHANNEL = process.env.QED64_FIREFOX_CHANNEL || ""; // release Firefox's (moz-firefox); "": Playwright's own build
fs.mkdirSync(OUT, { recursive: true });
teeLog(OUT, "library-settings.log");

class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };
const GiB = 1073741824;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

// ---- Preflight: the served index must offer `full` (Setup (a) step 3, or the adopt step's candidate) ----------------
const target = resolveTarget(URL_);
let index, manifest, full, REGION, RAW_LOCK, FAKE, FAKE_URL;
try {
  if (target.runtimeOverride || new URL(URL_).searchParams.get("snapshots")) refuse(`${URL_} carries ?snapshots= or ?runtime=: the page applies no choice there`);
  index = await fetchJson(target.indexUrl).catch((e) => refuse(`the index: ${e.message}`));
  manifest = await fetchJson(target.manifestUrl).catch((e) => refuse(`the runtime manifest: ${e.message}`));
  const names = (index?.snapshots ?? []).map((e) => e?.name);
  const fulls = (index?.snapshots ?? []).filter((e) => e?.name === "full");
  if (fulls.length !== 1) refuse(`${target.indexUrl} lists ${JSON.stringify(names)}: not exactly one entry named full (the tracked index under the kill switch, or a dist without ROOT's index: Setup (a) step 3)`);
  full = fulls[0];
  const pos = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
  const bad = [
    full.optIn !== true && "optIn is not true", !/^sha256:[0-9a-f]{64}$/.test(full.digest ?? "") && "no sha256 digest",
    !pos(full.bytes) && "bytes", !pos(full.transfer) && "transfer", !pos(full.initialBytes) && "initialBytes", !pos(full.maximumBytes) && "maximumBytes",
    !(Array.isArray(full.roots) && full.roots.length > 0) && "roots",
  ].filter(Boolean);
  if (bad.length) refuse(`${target.indexUrl}'s full entry: ${bad.join(", ")} (it lists ${JSON.stringify(names)})`);
  const unpaired = index.snapshots.filter((e) => e.runtime !== manifest.buildId).map((e) => e.name);
  if (unpaired.length) refuse(`${unpaired.join(", ")} not paired with the served runtime ${manifest.buildId}`);
  REGION = `${snapshotCacheKey(full)}.raw`;
  RAW_LOCK = `qed64-raw:${snapshotCacheKey(full)}`; // the region's writer lock (lib/raw-cache.ts rawRegionLockName)
  FAKE = `sha256:${(full.digest[7] === "0" ? "1" : "0").repeat(64)}`;
  FAKE_URL = `/snapshots/full.${FAKE.slice(7, 23)}.snapz`;
} catch (e) {
  console.log(`library-settings: REFUSED ${e instanceof Refusal ? e.message : String(e?.message ?? e)}`);
  process.exit(3);
}
const L = W.shortName(W.labelOf(full)); // "All of Mathlib"
const MATHLIB_DOC = "import Mathlib\n\nexample : (2 : ℕ) + 2 = 4 := by norm_num\n";
const BEYOND_DOC = `import ${BEYOND}\n\nexample : True := trivial\n`;
const UNKNOWN_DOC = "import Mathlib\n\n#check NoSuchName_qed64\n"; // an unknown name under the alias: #mathlibnote's case
const CURATED = ["init", "mathlib"], FULL_SET = ["init", "full"];
const READ_STAGES = ["snapshot", "modules", "warm", "files"]; // a boot's stages from its region reads on (lib/failure.ts BootStage)
const FULL_PATH = /^\/snapshots\/full\.[0-9a-f]{16}\.snapz$/;
const SNAPZ_PATH = /\.snapz$/;
const KNOWN_ERROR = /unsupported|Session disposed\.|Outdated RPC session/;
const MARKER = JSON.stringify({ name: "full", digest: full.digest });
console.log(`library-settings: ${URL_} serves full (${full.digest.slice(0, 23)}…, ${full.bytes} bytes, ${full.transfer} to download) for ${manifest.buildId}; region ${REGION}`);

const CHROMIUM = ["first-visit", "chip-dialog", "download-cancel", "download-switch", "cached-boot", "switch-back", "remove", "second-tab", "crash", "discard", "withdrawn", "updated", "evicted", "halt-curated", "incognito", "embed", "short-memory"];
const FIREFOX = ["first-visit", "chip-dialog", "download-switch", "cached-boot", "crash", "discard", "evicted", "embed"];
const runs = (name) => !ONLY || onlyMatches(name, ONLY);
const planned = Object.fromEntries(BROWSERS.map((b) => [b, [...(b === "chromium" ? CHROMIUM : FIREFOX), ...(b === "firefox" && FIREFOX_PRIVATE ? ["firefox-private"] : [])].filter(runs)]));
const quitRuns = runs("quit");
if (BROWSERS.every((b) => planned[b].length === 0) && !quitRuns) { console.log(`library-settings: REFUSED --only ${ONLY} selects nothing`); process.exit(3); }
if (BROWSERS.includes("firefox") && (planned.firefox.length > 0 || quitRuns) && !SERVER_LOG) {
  console.log("library-settings: REFUSED a Firefox count check without --server-log (Firefox's worker fetches are not context events)");
  process.exit(3);
}

// ---- Instrumentation -----------------------------------------------------------------------------------------------
/** On every top-level document, before the page's scripts: the boot card's headings (distinct, in order), #bootsize and
 * #bootnote while the card exists, #bootsize's words in the markup and whether the page wrote it (the markup's own
 * figure can equal the computed one), whether #bootcurated was ever shown (watched from the end of parsing: the card is
 * removed at ready), the page API's deaths, Lean's last diagnostics (each publish is the whole current set), and both
 * storages as they were when the document started. */
function laneInit() {
  if (window.top !== window) return;
  const lane = (globalThis.__lane = { headings: [], bootsize: null, bootsizeMarkup: null, bootsizeWritten: false, bootnote: null, bootcurated: "missing", deaths: [], leanDiagnostics: null, storageAtStart: null });
  try {
    const pick = (s) => { const o = {}; for (let i = 0; i < s.length; i += 1) { const k = s.key(i); if (k && k.startsWith("qed64.")) o[k] = s.getItem(k); } return o; };
    lane.storageAtStart = { local: pick(localStorage), session: pick(sessionStorage) };
  } catch { /* storage off */ }
  const record = () => {
    const h = document.querySelector("#bootcard h1")?.textContent ?? null;
    if (h && lane.headings[lane.headings.length - 1] !== h) lane.headings.push(h);
    const size = document.getElementById("bootsize");
    if (size) lane.bootsize = size.textContent;
    const note = document.getElementById("bootnote");
    if (note) lane.bootnote = note.textContent;
  };
  document.addEventListener("readystatechange", () => {
    if (document.readyState !== "interactive") return;
    record();
    lane.bootsizeMarkup = lane.bootsize;
    const card = document.getElementById("bootcard");
    if (card) {
      new MutationObserver((ms) => {
        const size = document.getElementById("bootsize");
        if (size && ms.some((m) => size.contains(m.target))) lane.bootsizeWritten = true; // the page's replaceChildren on it
        record();
      }).observe(card, { subtree: true, childList: true, characterData: true });
    }
    const b = document.getElementById("bootcurated");
    if (b) {
      lane.bootcurated = b.hidden ? "hidden" : "shown";
      new MutationObserver(() => { if (!b.hidden) lane.bootcurated = "shown"; }).observe(b, { attributes: true, attributeFilter: ["hidden"] });
    }
  });
  window.addEventListener("qed64:api", (e) => {
    e.detail.on("death", (d) => lane.deaths.push(d));
    e.detail.on("diagnostics", (d) => { if (d.origin === "lean") lane.leanDiagnostics = d.diagnostics.map((x) => ({ severity: x.severity, message: x.message })); });
  });
}

/** A page with its counters: main-frame navigations, unexpected page errors (each with the time it was recorded), a
 * renderer crash, the [qed64] console. */
function track(rec, page) {
  const p = { page, navs: 0, errors: [], crashed: false, console: [] };
  page.on("framenavigated", (f) => { if (f === page.mainFrame()) p.navs += 1; });
  page.on("pageerror", (e) => { const m = String(e?.message ?? e); if (!KNOWN_ERROR.test(m) || /abortSignal/.test(m)) p.errors.push({ t: Date.now(), m: m.slice(0, 200) }); });
  page.on("crash", () => { p.crashed = true; });
  page.on("console", (m) => { const t = m.text(); if (t.startsWith("[qed64]") && p.console.length < 500) p.console.push(t.slice(0, 1000)); });
  rec.pages.push(p);
  return p;
}

const noSignals = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
/** A persistent profile (Chromium's SharedArrayBuffer flag; `fullChromium`: the full Chromium in its new headless mode,
 * Playwright's channel "chromium", instead of the headless shell, for the quit probe; release Firefox by
 * QED64_FIREFOX_CHANNEL), or Chromium's in-memory context (`incognito`). */
async function launch(engine, profile, { incognito = false, firefoxPrivate = false, fullChromium = false } = {}) {
  const pw = await import("playwright");
  try {
    if (engine === "chromium" && incognito) {
      const browser = await pw.chromium.launch({ headless: true, args: ["--enable-features=SharedArrayBuffer"], ...noSignals });
      return { context: await browser.newContext(), browser };
    }
    if (engine === "chromium") {
      const full = fullChromium ? { channel: "chromium" } : {};
      return { context: await pw.chromium.launchPersistentContext(profile, { headless: true, ...full, args: ["--enable-features=SharedArrayBuffer"], ...noSignals }), browser: null };
    }
    const channel = FIREFOX_CHANNEL || undefined;
    const prefs = firefoxPrivate ? { firefoxUserPrefs: { "browser.privatebrowsing.autostart": true } } : {};
    return { context: await pw.firefox.launchPersistentContext(profile, { headless: true, ...(channel ? { channel } : {}), ...prefs, ...noSignals }), browser: null };
  } catch (e) {
    refuse(`${engine} did not launch: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
  }
}

/** One scenario's browser context: the requests it makes (context events, worker fetches included in Chromium). */
async function openContext(rec, engine, scenario, opts = {}) {
  const profile = path.join(OUT, engine, scenario, "profile");
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  const { context, browser } = await launch(engine, profile, opts);
  const c = { context, browser, profile, reqs: [] };
  context.on("request", (r) => {
    let p;
    try { p = new URL(r.url()).pathname; } catch { return; }
    if (SNAPZ_PATH.test(p)) c.reqs.push({ t: Date.now(), path: p });
  });
  await context.addInitScript(laneInit);
  rec.contexts.push(c);
  return c;
}
const firstPage = async (rec, c) => track(rec, c.context.pages()[0] ?? (await c.context.newPage()));
const newPage = async (rec, c) => track(rec, await c.context.newPage());

/** Requests whose path matches `re` since `since` (ms): the server log when given (authoritative), else the context's. */
function countSince(c, since, re) {
  if (SERVER_LOG) {
    let n = 0;
    for (const line of fs.readFileSync(SERVER_LOG, "utf8").split("\n")) {
      const m = /^(\S+) GET (\/[^?\s]*)/.exec(line.trim());
      if (m && Date.parse(m[1]) >= since && re.test(m[2])) n += 1;
    }
    return n;
  }
  return c.reqs.filter((r) => r.t >= since && re.test(r.path)).length;
}
const fullSince = (c, since) => countSince(c, since, FULL_PATH);
/** The page's own fetches of the library since `since` (context events: Chromium's, a worker's included), which the
 * server's lines are not after a cancelled download: Chromium's HTTP cache keeps its first part (up to about 160 MB
 * here), and the next fetch then asks the server for one byte (is the file still the same?) and for the rest. */
const fullFetches = (c, since) => c.reqs.filter((r) => r.t >= since && FULL_PATH.test(r.path)).length;
const snapzSince = (c, since) => countSince(c, since, SNAPZ_PATH);

// ---- Page helpers ----------------------------------------------------------------------------------------------------
const settle = (page, ms = WAIT_MS) => page.evaluate((t) => globalThis.qed64.api.whenReady().then(() => globalThis.qed64.api.settled({ timeoutMs: t }))
  .then((s) => s?.phase ?? String(s), (e) => `threw ${e?.message ?? e}`), ms);
const lib = (page) => page.evaluate(() => globalThis.qed64.test.library());
const statsOf = (page) => page.evaluate(() => globalThis.qed64.test.stats());
const statusOf = (page) => page.evaluate(() => { const s = globalThis.qed64.api.status(); return { phase: s.phase, snapshots: s.snapshots, memory: s.memory, lastDeath: s.lastDeath }; });
const laneOf = (page) => page.evaluate(() => globalThis.__lane ?? null);
/** The region files by size (-1: listed, but not readable now). A listing that fails throws: read as an empty one, it
 * passed every "gone" and "no file" check. */
const opfs = (page) => page.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle("qed64-snapshots", { create: true });
  const out = {};
  for await (const [name, h] of dir.entries()) {
    if (h.kind !== "file") continue;
    try { out[name] = (await h.getFile()).size; } catch { out[name] = -1; }
  }
  return out;
});
const fullFiles = (files) => Object.keys(files).filter((n) => n.startsWith("full."));
const storageOf = (page) => page.evaluate(() => {
  const pick = (s) => { const o = {}; for (let i = 0; i < s.length; i += 1) { const k = s.key(i); if (k && k.startsWith("qed64.")) o[k] = s.getItem(k); } return o; };
  try { return { local: pick(localStorage), session: pick(sessionStorage) }; } catch (e) { return { local: {}, session: {}, error: String(e) }; }
});
const heavyKeys = (local) => Object.keys(local).filter((k) => k.startsWith("qed64.heavy."));
const heldLocks = (page) => page.evaluate(async () => (await navigator.locks.query()).held.map((l) => l.name));
const visible = (page, id) => page.evaluate((i) => { const e = document.getElementById(i); return !!e && !e.hidden && e.getClientRects().length > 0; }, id);
const textOf = (page, id) => page.evaluate((i) => document.getElementById(i)?.textContent ?? null, id);
/** The status dot's colour as painted (index.html `#pill .dot`): green at ready only. */
const dotOf = (page) => page.evaluate(() => getComputedStyle(document.querySelector("#pill .dot")).backgroundColor);
const editorText = (page) => page.evaluate(() => globalThis.qed64.api.getDocument()?.text ?? null);
const setDocument = (page, text) => page.evaluate((t) => globalThis.qed64.api.setDocument(t).then(() => true), text);
const versionOf = async (page) => {
  const ua = await page.evaluate(() => navigator.userAgent).catch(() => "");
  return /Firefox\/([\d.]+)/.exec(ua)?.[1] ?? /(?:HeadlessChrome|Chrome)\/([\d.]+)/.exec(ua)?.[1] ?? "unknown";
};

/** The first boot of each browser also checks what the lane relies on (REFUSED otherwise), and reads its version (a
 * persistent context has no Browser object to ask). */
const checkedFirstBoot = new Set();
const versions = {};
/** The browser a summary line names: release Firefox with its channel, else Playwright's own Firefox build (a Nightly),
 * which its version alone tells apart only while the two differ. */
const browserTag = (engine) => {
  const v = versions[engine] ?? "unknown";
  if (engine !== "firefox") return `${engine} ${v}`;
  return FIREFOX_CHANNEL ? `firefox ${v}, ${FIREFOX_CHANNEL}` : `Playwright firefox ${v}`;
};
async function afterLoad(page) {
  await page.waitForLoadState("domcontentloaded");
  // Refused only when the page answers that it is not isolated. A probe that throws (a navigation or a crash during it)
  // fails the scenario under its own name: a refusal would end the whole run, for a false reason.
  const coi = await page.evaluate(() => globalThis.crossOriginIsolated === true).then((v) => ({ v }), (e) => ({ e }));
  if ("e" in coi) throw new Error(`${page.url()}: the cross-origin-isolation probe failed: ${String(coi.e?.message ?? coi.e).split("\n")[0].slice(0, 200)}`);
  if (coi.v !== true) refuse(`${page.url()} is not cross-origin isolated`);
  await page.waitForFunction(() => !!globalThis.qed64?.api?.settled, null, { timeout: 60_000 });
  return settle(page);
}
async function boot(engine, p, url = URL_) {
  await p.page.goto(url, { waitUntil: "domcontentloaded" });
  const phase = await afterLoad(p.page);
  versions[engine] ??= await versionOf(p.page);
  if (!checkedFirstBoot.has(engine) && new URL(url).searchParams.get("embed") !== "1") {
    checkedFirstBoot.add(engine);
    const revision = await p.page.evaluate(() => globalThis.qed64.test?.revision ?? null);
    if (revision !== "0.2.0") refuse(`qed64.test.revision is ${revision}, not 0.2.0 (a shell without the library choice)`);
    const offers = (await lib(p.page)).offers;
    if (!offers.includes("full")) refuse(`after the first boot lib().offers is ${JSON.stringify(offers)}: the page offers no full (an unpaired index, or a dist without Setup (a) step 3)`);
  }
  return phase;
}
/** A click that reloads the page: wait for the new document, then its settle. */
async function clickReload(p, selector) {
  const before = p.navs;
  await p.page.click(selector);
  if (!(await waitFor(async () => p.navs > before, 30_000))) throw new Error(`${selector}: no navigation followed`);
  return afterLoad(p.page);
}
async function openDialog(page) {
  await page.click("#librarybtn");
  await page.waitForFunction(() => document.getElementById("librarydialog")?.open === true, null, { timeout: 15_000 });
  await sleep(300); // its probe paints
}
async function closeDialog(page) {
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.getElementById("librarydialog")?.open === false, null, { timeout: 5_000 });
}
/** Download `full` from the dialog and wait for "Switch now"; the dialog is closed after. */
async function seedStored(page) {
  await openDialog(page);
  await page.click("#libdownload");
  const done = await page.waitForFunction(() => { const b = document.getElementById("libswitch"); return !!b && !b.hidden && b.getClientRects().length > 0; }, null, { timeout: WAIT_MS }).then(() => true, () => false);
  if (!done) throw new Error(`seedStored: no "Switch now" within ${WAIT_MS} ms (${JSON.stringify(await lib(page).catch(() => null))})`);
  await closeDialog(page);
}
/** Boot curated, download `full`, Switch now: the page runs All of Mathlib. */
async function seedFull(engine, p) {
  await boot(engine, p);
  await seedStored(p.page);
  await openDialog(p.page);
  await clickReload(p, "#libswitch");
  const l = await lib(p.page);
  if (l.active !== "full") throw new Error(`seedFull: lib().active is ${l.active}`);
}
/** Leave a page so its exit events run (the marker goes), then close it. */
async function leave(p) {
  await p.page.goto("about:blank").catch(() => {});
  await p.page.close().catch(() => {});
}
// The seeding init scripts below run once per tab: each guards itself with a sessionStorage flag ("lane.*", never a
// qed64.* key), on the served origin only (Playwright serializes an init script's source, so no helper can wrap it).
const deathsOk = async (page) => ((await statsOf(page).catch(() => null))?.workerDeaths ?? -1) === 0;

// ---- Scenarios -----------------------------------------------------------------------------------------------------
// Each gets (engine, rec) and returns { checks: {name: boolean}, detail }.
const SCENARIOS = {
  "first-visit": async (engine, rec) => {
    const c = await openContext(rec, engine, "first-visit");
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, p);
    const st = await statusOf(p.page);
    const lane = await laneOf(p.page);
    const files = await opfs(p.page);
    const store = await storageOf(p.page);
    const chip = await p.page.evaluate(() => ({ rendered: (document.getElementById("librarybtn")?.getClientRects().length ?? 0) > 0, nameW: document.getElementById("libraryname")?.getBoundingClientRect().width ?? null }));
    const named = await p.page.getByRole("button", { name: "Library: Mathlib Essentials", exact: true }).count();
    // From the runtime manifest and the index as the lane fetched them, never from the page; and the page must have
    // written #bootsize: the markup's own "about 460 MB" reads the same whenever the computed figure rounds there.
    const expectSize = `about ${W.shortSize(W.firstVisitBytes(manifest, index, CURATED))}`;
    const checks = {
      "ready on curated": phase === "ready" && eq(st.snapshots, CURATED),
      "no full request": fullSince(c, t0) === 0,
      "no full file in OPFS": fullFiles(files).length === 0,
      "the chip renders, icon-only, named Library: Mathlib Essentials": chip.rendered && chip.nameW !== null && chip.nameW <= 1 && named === 1,
      "the first-visit figure is computed": lane?.bootsizeWritten === true && lane.bootsize === expectSize,
      "the card says a few seconds": /a few seconds/.test(lane?.bootnote ?? ""),
      "no note": !(await visible(p.page, "librarynote")),
      "lib() offers full, nothing else": eq(await lib(p.page), { active: null, choice: null, offers: ["full"], note: null, loadNote: null, download: null }),
      "no library key, record or marker in localStorage": !("qed64.library" in store.local) && !("qed64.optInRegions" in store.local) && heavyKeys(store.local).length === 0,
      "no qed64 key in sessionStorage": Object.keys(store.session).length === 0,
      "0 worker deaths": await deathsOk(p.page),
    };
    return { checks, detail: { phase, snapshots: st.snapshots, bootsize: lane?.bootsize, expectSize, markup: lane?.bootsizeMarkup, written: lane?.bootsizeWritten ?? null, chip, named, store, files } };
  },

  "chip-dialog": async (engine, rec) => {
    const c = await openContext(rec, engine, "chip-dialog");
    await c.context.addInitScript((k) => {
      if (window.top !== window || location.protocol === "about:") return;
      try {
        if (sessionStorage.getItem("lane.seeded")) return;
        localStorage.setItem(k.choice, "{");
        localStorage.setItem(k.regions, "[1,2]");
        localStorage.setItem(`${k.mark}garbage1`, "x");
        sessionStorage.setItem("lane.seeded", "1"); // last: it says the whole seed ran (checked below)
      } catch { /* storage off */ }
    }, { choice: W.CHOICE_KEY, regions: W.REGIONS_KEY, mark: W.MARK_PREFIX });
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, p);
    const st = await statusOf(p.page);
    const l0 = await lib(p.page);
    const before = await storageOf(p.page);
    const seeded = await p.page.evaluate(() => sessionStorage.getItem("lane.seeded")).catch(() => null);
    await openDialog(p.page);
    const d = await p.page.evaluate(() => {
      const dlg = document.getElementById("librarydialog");
      const shown = (id) => { const e = document.getElementById(id); return !!e && !e.hidden && e.getClientRects().length > 0; };
      const dl = document.getElementById("libdownload"), link = document.getElementById("libmathlib");
      return {
        version: { shown: shown("libversion"), text: document.getElementById("libversion")?.textContent ?? null, link: link?.textContent ?? null, href: link?.href ?? null },
        modal: dlg.open && dlg.matches(":modal"), focus: document.activeElement?.id ?? null, title: document.getElementById("libcard-optin-title").textContent,
        warning: [...document.querySelectorAll("#libwarning-list li")].map((li) => li.textContent), download: dl.textContent, downloadEnabled: !dl.disabled && shown("libdownload"),
        describedBy: dl.getAttribute("aria-describedby") ?? "", hidden: ["libswitch", "libremove", "libcancel", "libcurated"].filter((id) => !shown(id)),
      };
    });
    // Exact when this checkout's record is the served runtime's; another checkout's page may name another Mathlib, or none (header).
    const pinned = RECORD.runtime?.buildId === manifest.buildId ? W.mathlibLink(RECORD.mathlib) : null, ofLean = ` for Lean ${manifest.leanVersion}.`;
    const version = pinned ? { shown: true, text: `Both choices are built from ${pinned.text}${ofLean}`, link: pinned.text, href: pinned.href } : null;
    await closeDialog(p.page);
    const focusBack = await p.page.evaluate(() => document.activeElement?.id ?? null);
    const after = await storageOf(p.page);
    // #mathlibnote opens the dialog (no navigation, no new page).
    await setDocument(p.page, "import Mathlib\n\n#check SimpleGraph\n");
    await settle(p.page);
    const noteShown = await waitFor(() => visible(p.page, "mathlibnote"), 15_000);
    const navs = p.navs, pages = c.context.pages().length;
    await p.page.click("#mathlibnote");
    const fromNote = await waitFor(() => p.page.evaluate(() => document.getElementById("librarydialog").open), 10_000);
    const noNav = p.navs === navs && c.context.pages().length === pages;
    if (fromNote) await closeDialog(p.page);
    // The bar fits with the chip (icon-only), then with #mathlibnote shown too.
    const layout = [];
    for (const width of [1400, 375]) {
      await p.page.setViewportSize({ width, height: 900 });
      await sleep(400);
      layout.push({ width, ...(await p.page.evaluate(() => {
        const bar = document.getElementById("bar"), se = document.scrollingElement, chip = document.getElementById("librarybtn").getBoundingClientRect();
        return { scrollW: se.scrollWidth, innerW: innerWidth, barScrollW: bar.scrollWidth, barClientW: bar.clientWidth, chipRight: chip.right, note: !document.getElementById("mathlibnote").hidden };
      })) });
    }
    const layoutOk = layout.every((m) => m.scrollW <= m.innerW && m.barScrollW <= m.barClientW && m.chipRight <= m.innerW);
    const checks = {
      "the seed ran (a malformed choice, record and marker)": seeded === "1",
      "ready on curated, no note": phase === "ready" && eq(st.snapshots, CURATED) && l0.loadNote === null && l0.note === null,
      "the malformed marker was removed": !(`${W.MARK_PREFIX}garbage1` in before.local),
      "the dialog is modal and focuses its title": d.modal && d.focus === "libtitle",
      "the version line names the pinned Mathlib, linked to its source, and the Lean": version ? eq(d.version, version) : !d.version.shown || d.version.text.endsWith(ofLean),
      "the card title is the entry's label": d.title === W.labelOf(full),
      "the warning is warningLines(full)": eq(d.warning, W.warningLines(full)),
      "the download button names the size, enabled, described by the warning": d.download === W.downloadLabel(full) && d.downloadEnabled && /\blibwarning\b/.test(d.describedBy),
      "switch, remove, cancel and curated hidden": eq(d.hidden, ["libswitch", "libremove", "libcancel", "libcurated"]),
      "Escape closes it and focus returns to the chip": focusBack === "librarybtn",
      "opening and closing wrote no storage key": eq(before, after),
      "#mathlibnote shows and opens the dialog, no navigation": !!noteShown && !!fromNote && noNav,
      "the bar fits at 1400 and 375 px": layoutOk,
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": await deathsOk(p.page),
    };
    return { checks, detail: { d, version, focusBack, before, after, layout } };
  },

  "download-cancel": async (engine, rec) => {
    const c = await openContext(rec, engine, "download-cancel");
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    await boot(engine, p);
    await openDialog(p.page);
    const focused = () => p.page.evaluate(() => document.activeElement?.id ?? null);
    await p.page.click("#libdownload");
    const focus = { download: await focused() }; // the Download just pressed is hidden: the focus is on Cancel
    // A running download's progress. lib() keeps a cancelled or finished download's facts, so only "downloading"
    // counts, and any state but "waiting" ends the wait at once.
    const tenth = () => waitFor(async () => {
      const dl = (await lib(p.page)).download;
      if (!dl || dl.state === "waiting") return null;
      return dl.state !== "downloading" || (dl.total > 0 && dl.loaded / dl.total >= 0.1) ? dl : null;
    }, WAIT_MS, 500);
    const first = await tenth();
    const chipNow = () => p.page.evaluate(() => ({
      chip: document.getElementById("libraryprogress").textContent, chipHidden: document.getElementById("libraryprogress").getAttribute("aria-hidden"),
      label: document.getElementById("librarybtn").getAttribute("aria-label") ?? "", title: document.getElementById("librarybtn").title,
    }));
    const during = { ...(await chipNow()), ...(await p.page.evaluate(() => ({
      row: !document.getElementById("libprogressrow").hidden, text: document.getElementById("libprogresstext").textContent,
    }))) };
    // The bar's accessible name is the card's title (a fixed name; the changing text is its description).
    const barNamed = await p.page.getByRole("progressbar", { name: W.labelOf(full), exact: true }).count();
    const progressRe = new RegExp(`^\\d+% · about \\d+ of ${W.shortSize(full.transfer).replace(/[.]/g, "\\.")}$`);
    await setDocument(p.page, `${MATHLIB_DOC}\nexample : (2:ℝ) + 2 = 4 := by norm_num\n`);
    const editPhase = await settle(p.page);
    const editSet = (await statusOf(p.page)).snapshots;
    const later = await chipNow(); // the download went on meanwhile
    // A lone Cancel: its message takes the focus, the download is offered again, and the partial and the writer's lock
    // go within about 3.5 s (the lib retries the partial's removal for up to 3 s, holding the lock: lib/raw-cache.ts).
    const tCancel = Date.now();
    await p.page.click("#libcancel");
    const cancelled = await waitFor(async () => (await textOf(p.page, "libnotice")) === W.outcomeText({ status: "aborted" }, full) && (await visible(p.page, "libdownload")), 10_000, 100);
    focus.cancel = await focused();
    const clean = await waitFor(async () => fullFiles(await opfs(p.page)).length === 0 && !(await heldLocks(p.page)).includes(RAW_LOCK), Math.max(0, tCancel + 3_500 - Date.now()), 100);
    const cleanMs = clean ? Date.now() - tCancel : null;
    const store1 = await storageOf(p.page);
    const fullAfterCancel = fullSince(c, tCancel);
    // Again; then Cancel, and Download clicked in the page as soon as it is offered again. The new download waits for
    // this tab's own stopping one, whose worker may still hold the partial, and must not read it as another tab's: from
    // the Cancel until the new one reaches 10 %, no "waiting" state and no "Another QED64 tab" in the dialog or note.
    await p.page.click("#libdownload");
    focus.again = await focused();
    const second = await tenth();
    const race = await p.page.evaluate(() => new Promise((resolve) => {
      const dialog = document.getElementById("librarydialog"), strip = document.getElementById("librarynote");
      const cancel = document.getElementById("libcancel"), download = document.getElementById("libdownload");
      const w = (globalThis.__laneWatch = { states: [], texts: [] });
      const look = () => {
        const s = globalThis.qed64.test.library().download?.state ?? null;
        if (w.states[w.states.length - 1] !== s) w.states.push(s);
        const hit = /Another QED64 tab[^\n]*/.exec(`${dialog.open ? dialog.innerText : ""}\n${strip.hidden ? "" : strip.innerText}`)?.[0];
        if (hit && !w.texts.includes(hit)) w.texts.push(hit);
      };
      const mo = new MutationObserver(look);
      for (const el of [dialog, strip]) mo.observe(el, { subtree: true, childList: true, characterData: true, attributes: true });
      const timer = setInterval(look, 20);
      w.stop = () => { look(); mo.disconnect(); clearInterval(timer); };
      const t = performance.now();
      cancel.click();
      look();
      const tick = () => {
        if (!download.hidden && !download.disabled && download.getClientRects().length > 0) { download.click(); look(); resolve({ ms: Math.round(performance.now() - t) }); }
        else if (performance.now() - t > 10_000) resolve({ ms: null });
        else setTimeout(tick, 5);
      };
      tick();
    }));
    const third = race.ms !== null ? await tenth() : null;
    const watched = await p.page.evaluate(() => { const w = globalThis.__laneWatch; if (!w) return null; w.stop(); return { states: w.states, texts: w.texts }; });
    const deaths = await deathsOk(p.page); // this document's, before the reload below replaces it
    // Then a reload mid-download: the page asks first (beforeunload), and no partial survives.
    let dialogType = null;
    p.page.once("dialog", (dl) => { dialogType = dl.type(); void dl.accept(); });
    await p.page.reload({ waitUntil: "domcontentloaded" });
    await afterLoad(p.page);
    await openDialog(p.page);
    const offeredAgain = await visible(p.page, "libdownload");
    let partialGone = await waitFor(async () => fullFiles(await opfs(p.page)).length === 0, 10_000);
    let reloads = 0;
    if (!partialGone) { reloads = 1; await p.page.reload({ waitUntil: "domcontentloaded" }); await afterLoad(p.page); partialGone = await waitFor(async () => fullFiles(await opfs(p.page)).length === 0, 10_000); }
    const checks = {
      "the download reached 10 %": first?.state === "downloading",
      "progress in the dialog and on the chip": during.row && progressRe.test(during.text) && /^\d+%$/.test(during.chip),
      "the chip's name and tooltip stay the same as it advances (no percentage; that is aria-hidden), and the bar is named": during.chipHidden === "true"
        && during.label === W.chipWords(W.CURATED_NAME, L).label && during.title === W.chipWords(W.CURATED_NAME, L).title
        && later.label === during.label && later.title === during.title && barNamed === 1,
      "the editor works meanwhile": editPhase === "ready" && eq(editSet, CURATED),
      "Cancel says so and offers the download again": !!cancelled,
      "the focus goes to Cancel after Download, and to the cancel's message after Cancel": focus.download === "libcancel" && focus.cancel === "libnotice" && focus.again === "libcancel",
      "a lone Cancel's partial and writer's lock are gone within 3.5 s": !!clean && cleanMs <= 3_500,
      "no choice, no record": !("qed64.library" in store1.local) && !("qed64.optInRegions" in store1.local),
      "no full request after the cancel": fullAfterCancel === 0,
      "the second download reached 10 %": second?.state === "downloading",
      "a Download clicked within 200 ms of a Cancel waits for this tab's own stopping download: never waiting, no Another QED64 tab, and it reaches 10 %":
        race.ms !== null && race.ms <= 200 && !!watched && !watched.states.includes("waiting") && watched.texts.length === 0 && third?.state === "downloading",
      "a reload mid-download is asked first (beforeunload)": dialogType === "beforeunload",
      "after the reload the download is offered and no partial is left": offeredAgain && !!partialGone,
      "exactly 3 fetches of full, one per Download click": fullFetches(c, t0) === 3,
      "0 worker deaths": deaths && await deathsOk(p.page),
    };
    const states = { first: first?.state ?? null, second: second?.state ?? null, third: third?.state ?? null };
    return { checks, detail: { during, later, barNamed, focus, cleanMs, states, race, watched, dialogType, partialGoneAfterReloads: reloads, fetches: fullFetches(c, t0), serverRequests: fullSince(c, t0) } };
  },

  "download-switch": async (engine, rec) => {
    const OWN = "-- my own buffer\ntheorem mine : 2 + 2 = 4 := rfl\n";
    const c = await openContext(rec, engine, "download-switch");
    await c.context.addInitScript((own) => {
      if (window.top !== window || location.protocol === "about:") return;
      try {
        if (sessionStorage.getItem("lane.seeded")) return;
        sessionStorage.setItem("lane.seeded", "1");
        localStorage.setItem("qed64.buffer", own);
      } catch { /* storage off */ }
    }, OWN);
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    await boot(engine, p, `${URL_}#code=${encodeURIComponent(BEYOND_DOC)}`);
    await p.page.click("#sharedlink-open");
    // The page's own setDocument: settle once the relay has the snippet (the client forwards it after its delay).
    await waitFor(() => p.page.evaluate((t) => globalThis.qed64.relay.lastText === t, BEYOND_DOC), 30_000);
    const refused = await settle(p.page);
    const pre = await statusOf(p.page);
    if (refused !== "headerRefused") throw new Error(`precondition: ${BEYOND} settled ${refused} on ${JSON.stringify(pre.snapshots)}, not headerRefused on curated: pass another --beyond`);
    await seedStored(p.page);
    const files = await opfs(p.page);
    const store1 = await storageOf(p.page);
    const fullDownload = fullSince(c, t0);
    const curatedDeaths = await deathsOk(p.page); // the curated document's, before the switch replaces it
    await openDialog(p.page);
    const switchLabel = await textOf(p.page, "libswitch");
    const tSwitch = Date.now();
    const navs = p.navs;
    const phase = await clickReload(p, "#libswitch");
    const oneNav = p.navs === navs + 1;
    const st = await statusOf(p.page);
    const text = await editorText(p.page);
    const store2 = await storageOf(p.page);
    await setDocument(p.page, `${BEYOND_DOC}-- x\n`);
    await sleep(1000);
    const store3 = await storageOf(p.page);
    const l = await lib(p.page);
    const tab = store2.session["qed64.tab"] ?? null;
    const held = await heldLocks(p.page);
    await p.page.setViewportSize({ width: 1400, height: 900 });
    await sleep(300);
    const chip = await p.page.evaluate(() => ({ optin: document.getElementById("librarybtn").classList.contains("optin"), name: document.getElementById("libraryname").textContent, w: document.getElementById("libraryname").getBoundingClientRect().width }));
    const memory = await waitFor(async () => (await statusOf(p.page)).memory?.maximumBytes ?? null, 20_000, 500);
    const lane = await laneOf(p.page);
    // The marker stands only while the tab is visible; the lock stays. Hidden and shown as page-ux.mjs's buffer-flush does
    // it, in the booted page: no lane can put another window in front.
    const turn = await p.page.evaluate(async ({ mark, lock }) => {
      const now = async () => ({ marker: localStorage.getItem(mark), lock: (await navigator.locks.query()).held.some((l) => l.name === lock) });
      const real = document.visibilityState;
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
      const hidden = await now();
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
      return { real, hidden, shown: await now() };
    }, { mark: `${W.MARK_PREFIX}${tab}`, lock: `${W.LOCK_PREFIX}${tab}` }).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
    const checks = {
      "Download stored the region, recorded it, stored no choice": files[REGION] === full.bytes && !(`${REGION}.partial` in files) && store1.local["qed64.optInRegions"] === JSON.stringify({ full: full.digest }) && !("qed64.library" in store1.local),
      "exactly 1 full request for the download": fullDownload === 1,
      "Switch now: one navigation, ready on full": switchLabel === "Switch now" && oneNav && phase === "ready" && eq(st.snapshots, FULL_SET),
      "the opened shared snippet was carried": text === BEYOND_DOC,
      "the saved buffer is untouched, and stays so": store2.local["qed64.buffer"] === OWN && store3.local["qed64.buffer"] === OWN,
      "the choice is stored; no here, no carry left; a tab id": l.active === "full" && store2.local["qed64.library"] === JSON.stringify({ name: "full" }) && !("qed64.library.here" in store2.session) && !("qed64.library.carry" in store2.session) && !!tab,
      "the chip is amber and named at 1400 px": chip.optin && chip.name === L && chip.w > 1,
      "the heavy marker and lock are this tab's": !!tab && store2.local[`qed64.heavy.${tab}`] === MARKER && held.includes(`qed64-heavy:${tab}`),
      "hidden, the tab keeps its lock and has no marker; visible again, the marker is back": turn.hidden?.marker === null && turn.hidden.lock && turn.shown?.marker === MARKER && turn.shown.lock,
      "no full request after the switch": fullSince(c, tSwitch) === 0,
      ...(engine === "chromium" ? { "the session's ceiling is the entry's (#99)": memory === full.maximumBytes } : {}),
      "the boot card named the library": (lane?.headings ?? []).includes(`Loading Lean 4 + ${L}`),
      "0 worker deaths": curatedDeaths && await deathsOk(p.page),
    };
    return { checks, detail: { pre: pre.snapshots, st: st.snapshots, memory, headings: lane?.headings, tab, held, turn } };
  },

  "cached-boot": async (engine, rec) => {
    const c = await openContext(rec, engine, "cached-boot");
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    const tab1 = (await storageOf(p.page)).session["qed64.tab"];
    const t0 = Date.now();
    await p.page.reload({ waitUntil: "domcontentloaded" });
    const phase = await afterLoad(p.page);
    const readyMs = Date.now() - t0;
    const st = await statusOf(p.page);
    const l = await lib(p.page);
    const tab2 = (await storageOf(p.page)).session["qed64.tab"];
    const lane = await laneOf(p.page);
    const expectNote = W.bootCopy(full).note.map((x) => (typeof x === "string" ? x : x.b)).join("");
    const restarts = (await statsOf(p.page)).userRestarts;
    await setDocument(p.page, "import Mathlib.Foo.NotAModule\n");
    const refused = await settle(p.page);
    const pill = await textOf(p.page, "ptext");
    const restarts2 = (await statsOf(p.page)).userRestarts;
    // #mathlibnote shows while Lean reports an unknown name under `import Mathlib` (its own rule, coverageHint;
    // chip-dialog shows it on curated). Under the library no name is a curated gap: once Lean reports that very error,
    // it is hidden.
    await p.page.evaluate(() => { if (globalThis.__lane) globalThis.__lane.leanDiagnostics = null; }); // this text's publishes only
    await setDocument(p.page, UNKNOWN_DOC);
    await settle(p.page);
    const unknown = await waitFor(async () => { const d = (await laneOf(p.page))?.leanDiagnostics; return d && coverageHint(UNKNOWN_DOC, d) ? d : null; }, 30_000);
    const noteHidden = !(await visible(p.page, "mathlibnote"));
    await setDocument(p.page, BEYOND_DOC);
    const beyond = await settle(p.page);
    const title = await p.page.evaluate(() => document.getElementById("buildinfo")?.title ?? "");
    // This document's deaths (the cached reload, the refused import, the module beyond curated), before the step below
    // leaves it.
    const deaths = await deathsOk(p.page);
    // A reload during a library boot (HARDENING #100: the marker's removal at pagehide is final). The next document has
    // decided for the library (its marker is written) and its relay is booting when this tab leaves it, once the boot
    // reads its regions (stage `snapshot` or later; before that the page's own checks run, and a leave there tests
    // nothing): the disposed session's boot fails inside pagehide and the relay builds a new session at once, which
    // wrote the marker again before the fix. The load after it must see no crash.
    const tMid = Date.now();
    await p.page.reload({ waitUntil: "domcontentloaded" });
    const midBoot = await waitFor(() => p.page.evaluate((stages) => {
      const s = globalThis.qed64?.api?.status?.();
      const marked = Object.keys(localStorage).some((k) => k.startsWith("qed64.heavy."));
      return marked && s && stages.includes(s.boot.stage) ? { stage: s.boot.stage, phase: s.phase } : null; // a boot that ended is "done" or "failed"
    }, READ_STAGES), 60_000, 25);
    await p.page.reload({ waitUntil: "domcontentloaded" });
    const afterLeave = await afterLoad(p.page);
    const lLeave = await lib(p.page), setLeave = (await statusOf(p.page)).snapshots;
    const choiceLeave = (await storageOf(p.page)).local["qed64.library"] ?? null;
    const deathsLeave = (await statsOf(p.page).catch(() => null))?.workerDeaths ?? -1;
    const checks = {
      "a plain reload boots full from storage within 60 s, no note, the same tab id": phase === "ready" && eq(st.snapshots, FULL_SET) && readyMs <= 60_000 && l.loadNote === null && !!tab1 && tab1 === tab2,
      "a reload during a library boot leaves no crash: the next load boots full, no note, the choice without a crashed flag": !!midBoot && afterLeave === "ready" && eq(setLeave, FULL_SET) && lLeave.loadNote === null && choiceLeave === JSON.stringify({ name: "full" }),
      "no .snapz request after the reload": snapzSince(c, t0) === 0,
      "the boot card names the library": (lane?.headings ?? []).includes(W.bootCopy(full).heading) && lane?.bootnote === expectNote,
      "a refused import says the library is loaded, and does not widen": refused === "headerRefused" && pill === W.refusedLabel(full) && restarts2 === restarts,
      "a module beyond curated is ready": beyond === "ready",
      "the provenance names the library": title.includes(W.provenanceTail(full)),
      "#mathlibnote stays hidden under an unknown name that shows it on curated": !!unknown && noteHidden,
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": deaths,
      "0 worker deaths in the load after the leave": deathsLeave === 0,
    };
    // The left boot's session fails inside pagehide (disposed): the relay may answer the InfoView's requests in flight
    // with its death error before the document goes (as in `evicted`). Only from that step on: before it, such an error
    // is a death of the cached reload.
    const expectedErrors = [{ re: /^QED64: the Lean checker died \(bootFailed\)/, since: tMid }];
    const unknownErrors = unknown?.filter((d) => d.severity === 1).map((d) => d.message.slice(0, 80)) ?? null;
    return { checks, detail: { readyMs, st: st.snapshots, tab1, tab2, pill, unknownErrors, headings: lane?.headings, bootnote: lane?.bootnote, midBoot, leave: { phase: afterLeave, set: setLeave, loadNote: lLeave.loadNote, choice: choiceLeave, deaths: deathsLeave } }, expectedErrors };
  },

  "switch-back": async (engine, rec) => {
    const c = await openContext(rec, engine, "switch-back");
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    await setDocument(p.page, `${MATHLIB_DOC}-- sentinel\n`);
    await settle(p.page);
    const fullDeaths = await deathsOk(p.page); // the library document's, before the switch back replaces it
    await openDialog(p.page);
    const curatedShown = await visible(p.page, "libcurated");
    const t0 = Date.now(), navs = p.navs;
    const phase = await clickReload(p, "#libcurated");
    const st = await statusOf(p.page);
    const text = await editorText(p.page);
    const store = await storageOf(p.page);
    const held = await heldLocks(p.page);
    const files = await opfs(p.page);
    await openDialog(p.page);
    const d = await p.page.evaluate(() => ({ state: document.getElementById("libcard-optin-state").textContent, sw: document.getElementById("libswitch").textContent, rm: document.getElementById("libremove").textContent }));
    await closeDialog(p.page);
    const chipIconOnly = !(await p.page.evaluate(() => document.getElementById("librarybtn").classList.contains("optin")));
    const checks = {
      "Use Mathlib Essentials: one navigation, ready on curated": curatedShown && p.navs === navs + 1 && phase === "ready" && eq(st.snapshots, CURATED),
      "no .snapz request after it": snapzSince(c, t0) === 0,
      "the text was carried": (text ?? "").endsWith("-- sentinel\n"),
      "no choice, no marker, no heavy lock; the region kept": !("qed64.library" in store.local) && heavyKeys(store.local).length === 0 && !held.some((n) => n.startsWith("qed64-heavy:")) && files[REGION] === full.bytes,
      "the dialog offers the stored region": d.state === "Stored in this browser: switching takes a few seconds." && d.sw === "Switch now" && d.rm === W.removeLabel(full),
      "the chip is icon-only": chipIconOnly,
      "0 worker deaths": fullDeaths && await deathsOk(p.page),
    };
    return { checks, detail: { st: st.snapshots, d, held } };
  },

  "remove": async (engine, rec) => {
    const c = await openContext(rec, engine, "remove");
    const p = await firstPage(rec, c);
    await boot(engine, p);
    await seedStored(p.page);
    await openDialog(p.page);
    await p.page.click("#libremove");
    const gone = await waitFor(async () => fullFiles(await opfs(p.page)).length === 0, 5_000);
    // Read once the dialog has said the outcome, its last step (the file goes first), not after a fixed wait.
    await waitFor(async () => (await textOf(p.page, "libstatus")) || null, 5_000, 100);
    const store = await storageOf(p.page);
    // The dialog is open, so the removal is said in its own live region (#libstatus): the modal makes #pstatus inert.
    const after = await p.page.evaluate(() => ({ removeHidden: document.getElementById("libremove").hidden, download: document.getElementById("libdownload").textContent, focus: document.activeElement?.id ?? null, status: document.getElementById("libstatus")?.textContent ?? null, role: document.getElementById("libstatus")?.getAttribute("role") ?? null }));
    const checks = {
      "the region is gone within 5 s": !!gone,
      "the record says removed": store.local["qed64.optInRegions"] === JSON.stringify({ full: null }),
      "Remove hidden, the download offered and focused": after.removeHidden && after.download === W.downloadLabel(full) && after.focus === "libdownload",
      "the screen reader hears it": after.role === "status" && after.status === `${L} was removed from this browser (${W.shortSize(full.bytes)} freed).`,
      "0 worker deaths": await deathsOk(p.page),
    };
    return { checks, detail: { after, store: store.local } };
  },

  "second-tab": async (engine, rec) => {
    // B's text imports Mathlib, so "Use it here too" loads `full` there. A's is import-free (A stays on full: a header
    // the loaded environment covers needs no restart), and A saves last, so P and Q below restore it: the one that
    // decides for the library boots light (init alone) and must still hold its heavy lock, or the other would boot the
    // library too, and both would widen to it with no "Use it here too".
    const A_TEXT = "-- tab A\ntheorem a : 2 + 2 = 4 := rfl\n", B_TEXT = "import Mathlib\n-- tab B\ntheorem b : 1 + 1 = 2 := rfl\n";
    const c = await openContext(rec, engine, "second-tab");
    const A = await firstPage(rec, c);
    const t0 = Date.now();
    await boot(engine, A);
    const B = await newPage(rec, c);
    await boot(engine, B);
    await openDialog(A.page);
    await A.page.click("#libdownload");
    await waitFor(async () => ((await lib(A.page)).download?.loaded ?? 0) > 0, WAIT_MS, 500);
    await openDialog(B.page);
    const bState = await B.page.evaluate(() => !document.getElementById("libdownload").hidden);
    await B.page.click("#libdownload");
    const waiting = await waitFor(async () => (await lib(B.page)).download?.state === "waiting", 30_000, 250);
    const aDone = await A.page.waitForFunction(() => !document.getElementById("libswitch").hidden, null, { timeout: WAIT_MS }).then(() => true, () => false);
    const bDone = await B.page.waitForFunction(() => !document.getElementById("libswitch").hidden, null, { timeout: 120_000 }).then(() => true, () => false);
    const oneDownload = fullSince(c, t0) === 1;
    const aPhase = await clickReload(A, "#libswitch");
    const aSet = (await statusOf(A.page)).snapshots;
    // B's dialog stayed open, painted before A took the library (Switch now, Remove enabled), and nothing re-probes an
    // open dialog: only Remove's own check stands between B's click and the region A's session reads.
    const bBefore = await storageOf(B.page), bNavs = B.navs;
    const bOpen = await B.page.evaluate(() => { const r = document.getElementById("libremove"); return { open: document.getElementById("librarydialog").open, removeEnabled: !r.hidden && !r.disabled }; });
    const refusalText = `${L} is open in another QED64 tab: close that tab first.`;
    if (bOpen.open && bOpen.removeEnabled) await B.page.click("#libremove");
    const bRefusal = await waitFor(() => B.page.evaluate((want) => {
      const n = document.getElementById("libnotice"), r = document.getElementById("libremove"), s = document.getElementById("libswitch");
      return !n.hidden && n.textContent === want ? { removeDisabled: r.disabled, switchLabel: s.hidden ? null : s.textContent, focus: document.activeElement?.id ?? null } : null;
    }, refusalText), 10_000, 100);
    await sleep(500); // no navigation follows
    const bAfter = await storageOf(B.page);
    const bRegion = (await opfs(B.page))[REGION] ?? null;
    const bStayed = B.navs === bNavs;
    await closeDialog(B.page);
    await B.page.reload({ waitUntil: "domcontentloaded" });
    const bPhase = await afterLoad(B.page);
    const bSet = (await statusOf(B.page)).snapshots;
    const bl = await lib(B.page);
    const bNote = await textOf(B.page, "librarynote-text"), bAct = await textOf(B.page, "librarynote-act1");
    const choice1 = (await storageOf(B.page)).local["qed64.library"];
    await openDialog(B.page);
    const bDialog = await B.page.evaluate(() => ({ removeDisabled: document.getElementById("libremove").disabled, state: document.getElementById("libcard-optin-state").textContent }));
    const regionKept = (await opfs(B.page))[REGION] === full.bytes;
    await closeDialog(B.page);
    // The carry: B's own text survives "Use it here too" although A saved later.
    await setDocument(B.page, B_TEXT);
    await sleep(1000);
    await setDocument(A.page, A_TEXT);
    await sleep(1000);
    const buffer = (await storageOf(A.page)).local["qed64.buffer"];
    const tHere = Date.now(), navs = B.navs;
    const hPhase = await clickReload(B, "#librarynote-act1");
    const hNavs = B.navs - navs; // now: leave(B) below navigates B away too
    const hSet = (await statusOf(B.page)).snapshots;
    const hText = await editorText(B.page);
    const hStore = await storageOf(B.page);
    const locks = (await heldLocks(B.page)).filter((n) => n.startsWith("qed64-heavy:"));
    const alive = !A.crashed && !B.crashed;
    // Two loads at once, from A's import-free text: exactly one decides for the library (the decision lock) and boots it
    // light; it holds its heavy lock with no marker (a light session's crash is no library crash), so the other gets
    // otherTab. Then `import Mathlib` widens each to its own library: one to full (its marker written), the other to
    // curated. Their decisions queue together whatever their timing: a tab on the origin that runs no QED64 code holds
    // the decision lock until both wait for it (each waits at most 10 s: library-store.ts underDecideLock), so each
    // must still decide under the locks of the one before.
    const abDeaths = (await deathsOk(A.page)) && (await deathsOk(B.page)); // two tabs with the library, before they leave
    await leave(A);
    await leave(B);
    const H = await newPage(rec, c);
    await H.page.goto(new URL("/lane-probe-404.txt", URL_).href, { waitUntil: "domcontentloaded" }).catch(() => {});
    const decideHeld = await H.page.evaluate((name) => new Promise((granted) => {
      void navigator.locks.request(name, () => new Promise((release) => { globalThis.__laneRelease = release; granted(true); }));
    }), W.DECIDE_LOCK).catch(() => false);
    const P = await newPage(rec, c), Q = await newPage(rec, c);
    const tPQ = Date.now();
    const loads = Promise.all([P.page.goto(URL_, { waitUntil: "domcontentloaded" }), Q.page.goto(URL_, { waitUntil: "domcontentloaded" })]);
    loads.catch(() => {}); // awaited below, after the release: no unhandled rejection meanwhile
    let queued = 0, firstQueued = null;
    while (decideHeld === true && Date.now() - tPQ < 60_000) {
      queued = Math.max(queued, await H.page.evaluate(async (name) => (await navigator.locks.query()).pending.filter((l) => l.name === name).length, W.DECIDE_LOCK).catch(() => 0));
      if (queued > 0) firstQueued ??= Date.now();
      if (queued >= 2 || (firstQueued !== null && Date.now() - firstQueued > 6_000)) break;
      await sleep(50);
    }
    const heldMs = Date.now() - tPQ;
    await H.page.evaluate(() => globalThis.__laneRelease?.()).catch(() => {});
    await loads;
    await Promise.all([afterLoad(P.page), afterLoad(Q.page)]);
    await H.page.close().catch(() => {});
    const pq = [];
    for (const x of [P, Q]) {
      const l = await lib(x.page), s = await storageOf(x.page), tab = s.session["qed64.tab"] ?? null;
      pq.push({ x, set: (await statusOf(x.page)).snapshots, active: l.active, loadNote: l.loadNote, tab, marker: tab ? s.local[`qed64.heavy.${tab}`] ?? null : null });
    }
    const lit = pq.find((y) => y.active === "full" && y.loadNote === null) ?? null, gated = pq.find((y) => y.active === null && y.loadNote === "otherTab") ?? null;
    const heavyHeld = async () => (await heldLocks(P.page)).filter((n) => n.startsWith("qed64-heavy:"));
    const lightLocks = await heavyHeld();
    const readyOn = (page, set) => waitFor(async () => { const s = await statusOf(page); return s.phase === "ready" && eq(s.snapshots, set) ? s : null; }, WAIT_MS, 500);
    let widened = null;
    if (lit && gated) {
      await setDocument(lit.x.page, MATHLIB_DOC);
      await setDocument(gated.x.page, MATHLIB_DOC);
      const toFull = await readyOn(lit.x.page, FULL_SET), toCurated = await readyOn(gated.x.page, CURATED);
      widened = { toFull: !!toFull, toCurated: !!toCurated, marker: (await storageOf(lit.x.page)).local[`qed64.heavy.${lit.tab}`] ?? null, locks: await heavyHeld(), gatedActive: (await lib(gated.x.page)).active };
    }
    const checks = {
      "B's dialog offered the download before a click (no pre-click state)": bState,
      "B's click waits for A's download": !!waiting,
      "A completes; B's waiting flight resolves without its own download": aDone && bDone && oneDownload,
      "A switches to full": aPhase === "ready" && eq(aSet, FULL_SET),
      "B's open dialog, painted before A took the library, refuses Remove: the message, Remove disabled, Use it here too; the region, record and choice kept; no navigation":
        bOpen.open && bOpen.removeEnabled && !!bRefusal && bRefusal.removeDisabled && bRefusal.switchLabel === "Use it here too" && bRegion === full.bytes
        && bAfter.local["qed64.optInRegions"] === bBefore.local["qed64.optInRegions"] && bAfter.local["qed64.library"] === bBefore.local["qed64.library"] && bStayed,
      "B reloads on curated with otherTab and Use it here too; the choice kept": bPhase === "ready" && eq(bSet, CURATED) && bl.loadNote === "otherTab" && bNote === W.noteText("otherTab", full) && bAct === "Use it here too" && choice1 === JSON.stringify({ name: "full" }),
      "B's Remove is refused while A holds it": bDialog.removeDisabled && bDialog.state.endsWith("Close that tab to remove it from this device.") && regionKept,
      "A saved last": buffer === A_TEXT,
      "Use it here too: one navigation, full, B's own text, HERE taken": hNavs === 1 && hPhase === "ready" && eq(hSet, FULL_SET) && hText === B_TEXT && !("qed64.library.here" in hStore.session),
      "no full request for Use it here too": fullSince(c, tHere) === 0,
      "both tabs alive, two heavy locks": alive && locks.length === 2,
      "the two loads' decisions queued together behind a held decision lock": decideHeld === true && queued >= 2,
      "two loads at once from an import-free text: one boots the library light, the other gets otherTab": !!lit && !!gated && pq.every((y) => eq(y.set, ["init"])),
      "the light library tab holds its heavy lock, with no marker": !!lit?.tab && lit.marker === null && eq(lightLocks, [`qed64-heavy:${lit.tab}`]),
      "import Mathlib widens one to full (its marker written) and the other to curated; still one heavy lock": !!widened && widened.toFull && widened.toCurated && widened.marker === MARKER && eq(widened.locks, [`qed64-heavy:${lit.tab}`]) && widened.gatedActive === null,
      "no full request for the two loads and their widens": fullSince(c, tPQ) === 0,
      "0 worker deaths in any of the four tabs": abDeaths && (await deathsOk(P.page)) && (await deathsOk(Q.page)),
    };
    const here = { navs: hNavs, phase: hPhase, set: hSet, text: hText === B_TEXT ? "B" : hText === A_TEXT ? "A" : String(hText).slice(0, 60), hereKeyLeft: "qed64.library.here" in hStore.session, session: Object.keys(hStore.session) };
    return { checks, detail: { bOpen, bRefusal, here, bl, bNote, bDialog, locks, decide: { held: decideHeld, queued, heldMs }, pq: pq.map(({ x: _x, ...y }) => y), lightLocks, widened } };
  },

  "crash": async (engine, rec) => {
    const c = await openContext(rec, engine, "crash");
    const A = await firstPage(rec, c);
    await seedFull(engine, A);
    let aTab = null;
    if (engine === "chromium") {
      aTab = (await storageOf(A.page)).session["qed64.tab"] ?? null;
      const crashed = A.page.waitForEvent("crash", { timeout: 30_000 }).then(() => true, () => false);
      const cdp = await c.context.newCDPSession(A.page);
      void cdp.send("Page.crash").catch(() => {});
      if (!(await crashed)) throw new Error("Page.crash: no crash event");
    } else {
      // Firefox has no CDP crash: an unheld marker another tab left (a dead tab's), seeded before the next load.
      await leave(A);
      await c.context.addInitScript((k) => {
        if (window.top !== window || location.protocol === "about:") return;
        try {
          if (sessionStorage.getItem("lane.dead")) return;
          sessionStorage.setItem("lane.dead", "1");
          localStorage.setItem(`${k.mark}lane-dead1`, k.marker);
        } catch { /* storage off */ }
      }, { mark: W.MARK_PREFIX, marker: MARKER });
      aTab = "lane-dead1";
    }
    const B = await newPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, B);
    const st = await statusOf(B.page);
    const l = await lib(B.page);
    const act = await textOf(B.page, "librarynote-act1");
    const store = await storageOf(B.page);
    const navs = B.navs, curatedDeaths = await deathsOk(B.page); // the curated document's, before Try again replaces it
    const retry = await clickReload(B, "#librarynote-act1");
    const st2 = await statusOf(B.page);
    const store2 = await storageOf(B.page);
    let aReload = null;
    if (engine === "chromium") {
      aReload = await A.page.reload({ waitUntil: "domcontentloaded" }).then(() => afterLoad(A.page)).then(async (ph) => ({ phase: ph, lib: await lib(A.page) }), (e) => ({ error: String(e?.message ?? e).slice(0, 160) }));
    }
    const checks = {
      "the next load boots curated with crashed and Try again": phase === "ready" && eq(st.snapshots, CURATED) && l.loadNote === "crashed" && act === "Try again",
      "the choice is kept, marked crashed; the dead marker consumed": store.local["qed64.library"] === JSON.stringify({ name: "full", crashed: true }) && !!aTab && !(`${W.MARK_PREFIX}${aTab}` in store.local),
      "Try again: one navigation, full": B.navs === navs + 1 && retry === "ready" && eq(st2.snapshots, FULL_SET),
      "the choice is clean, no HERE": store2.local["qed64.library"] === JSON.stringify({ name: "full" }) && !("qed64.library.here" in store2.session),
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": curatedDeaths && await deathsOk(B.page),
    };
    return { checks, detail: { l, store: store.local, aReloadAfterTryAgain: aReload } };
  },

  "discard": async (engine, rec) => {
    const c = await openContext(rec, engine, "discard");
    const A = await firstPage(rec, c);
    await seedFull(engine, A);
    const aStore = await storageOf(A.page);
    const choice = aStore.local["qed64.library"], aTab = aStore.session["qed64.tab"] ?? null;
    await leave(A);
    // What A left behind (its exit events remove its marker; its lock goes with the document), read from a bare page on
    // the origin that runs no QED64 code, before anything is seeded.
    const X = await newPage(rec, c);
    await X.page.goto(new URL("/lane-probe-404.txt", URL_).href, { waitUntil: "domcontentloaded" }).catch(() => {});
    await sleep(500);
    const afterLeave = await X.page.evaluate(async () => ({ markers: Object.keys(localStorage).filter((k) => k.startsWith("qed64.heavy.")), locks: ((await navigator.locks?.query?.())?.held ?? []).map((l) => l.name) })).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
    await X.page.close().catch(() => {});
    await c.context.addInitScript((k) => {
      if (window.top !== window || location.protocol === "about:") return;
      try {
        if (sessionStorage.getItem("lane.discard")) return;
        sessionStorage.setItem(k.tab, "lane-tab01");
        localStorage.setItem(`${k.mark}lane-tab01`, k.marker);
        Object.defineProperty(document, "wasDiscarded", { get: () => true, configurable: true }); // this document only
        sessionStorage.setItem("lane.discard", "1"); // last: it says the whole seed ran (checked below)
      } catch { /* storage off */ }
    }, { tab: W.TAB_KEY, mark: W.MARK_PREFIX, marker: MARKER });
    const B = await newPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, B);
    const st = await statusOf(B.page);
    const l = await lib(B.page);
    const store = await storageOf(B.page);
    // What the booted document itself saw (the emulated signal is per document; the storage seeding is once per tab).
    const seen = await B.page.evaluate(() => ({ wasDiscarded: document.wasDiscarded ?? null, flag: sessionStorage.getItem("lane.discard"), coi: globalThis.crossOriginIsolated })).catch((e) => ({ error: String(e?.message ?? e).slice(0, 120) }));
    const checks = {
      "a tab that navigated away left no marker, and had one before": !!aTab && aStore.local[`${W.MARK_PREFIX}${aTab}`] === MARKER && Array.isArray(afterLeave?.markers) && afterLeave.markers.length === 0,
      "the seed ran: the booted document reads wasDiscarded, and the page kept the seeded tab id": seen?.wasDiscarded === true && seen.flag === "1" && store.session[W.TAB_KEY] === "lane-tab01",
      "a discarded tab's own marker is no crash: full, no note": phase === "ready" && eq(st.snapshots, FULL_SET) && l.loadNote === null && l.note === null,
      "the choice unchanged": store.local["qed64.library"] === choice,
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": await deathsOk(B.page),
    };
    return { checks, detail: { aTab, afterLeave, seen, navs: B.navs, library: B.console.filter((t) => t.startsWith("[qed64] library")).slice(0, 3), l, store } };
  },

  "withdrawn": async (engine, rec) => {
    const c = await openContext(rec, engine, "withdrawn");
    const A = await firstPage(rec, c);
    await seedFull(engine, A);
    await leave(A);
    await c.context.route("**/snapshots/index.json", async (route) => {
      const r = await route.fetch();
      const j = await r.json();
      j.snapshots = j.snapshots.filter((e) => e.name !== "full");
      await route.fulfill({ response: r, json: j });
    });
    const B = await newPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, B);
    const st = await statusOf(B.page);
    const l = await lib(B.page);
    const note = await textOf(B.page, "librarynote-text");
    const chipHidden = !(await visible(B.page, "librarybtn"));
    const store = await storageOf(B.page);
    const gone = await waitFor(async () => fullFiles(await opfs(B.page)).length === 0, 10_000);
    // The sweep logs after its removals, and the console event reaches the lane later still: wait for the line too.
    const logged = !!(await waitFor(async () => B.console.some((t) => /stale snapshot file\(s\)/.test(t) && t.includes(REGION)), 5_000, 100));
    const checks = {
      "curated with withdrawn, the chip hidden, the choice forgotten": phase === "ready" && eq(st.snapshots, CURATED) && l.loadNote === "withdrawn" && note === W.noteText("withdrawn", null) && chipHidden && !("qed64.library" in store.local),
      "the region is freed within 10 s, and logged": !!gone && logged,
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": await deathsOk(B.page),
    };
    return { checks, detail: { l, note, console: B.console.filter((t) => /removed|library/.test(t)) } };
  },

  "updated": async (engine, rec) => {
    // An update re-bakes `full` (a new digest) while a tab opened before it still runs the old digest's region. B,
    // loaded beside that tab, needs the new download: "updated" with Download in the note and the dialog, never "Use
    // it here too", and the choice kept while the old tab runs it. Once that tab has gone, B's next load forgets the
    // choice, and the old region goes.
    const c = await openContext(rec, engine, "updated");
    const A = await firstPage(rec, c);
    await seedFull(engine, A);
    let served = null;
    await c.context.route("**/snapshots/index.json", async (route) => {
      const r = await route.fetch();
      const j = await r.json();
      j.snapshots = j.snapshots.map((e) => (e.name === "full" ? (served = { ...e, digest: FAKE, url: FAKE_URL }) : e));
      await route.fulfill({ response: r, json: j });
    });
    const B = await newPage(rec, c);
    const t0 = Date.now();
    const phase = await boot(engine, B);
    const st = await statusOf(B.page);
    const l = await lib(B.page);
    const note = await textOf(B.page, "librarynote-text"), act = await textOf(B.page, "librarynote-act1");
    const store = await storageOf(B.page);
    await openDialog(B.page);
    const d = await B.page.evaluate(() => {
      const shown = (id) => { const e = document.getElementById(id); return !!e && !e.hidden && e.getClientRects().length > 0; };
      const dl = document.getElementById("libdownload");
      return { state: document.getElementById("libcard-optin-state").textContent, download: shown("libdownload") ? dl.textContent : null, enabled: !dl.disabled, switch: shown("libswitch"), remove: shown("libremove") };
    });
    await closeDialog(B.page);
    const want = served ? W.dialogModel({ entry: served, curated: null, state: { kind: "absent" }, choiceStored: true, gaps: "", message: null }) : null;
    const aActive = (await lib(A.page)).active, firstDeaths = (await deathsOk(A.page)) && (await deathsOk(B.page)); // A's and B's first documents
    const regionBesideA = (await opfs(B.page))[REGION] ?? null; // recorded, not checked: B's sweep may remove it under A
    await leave(A);
    const lockGone = await waitFor(async () => !(await heldLocks(B.page)).some((n) => n.startsWith(W.LOCK_PREFIX)), 10_000, 100); // A's went with its document
    await B.page.reload({ waitUntil: "domcontentloaded" });
    const phase2 = await afterLoad(B.page);
    const st2 = await statusOf(B.page);
    const l2 = await lib(B.page);
    const note2 = await textOf(B.page, "librarynote-text"), act2 = await textOf(B.page, "librarynote-act1");
    const store2 = await storageOf(B.page);
    const gone = await waitFor(async () => (await opfs(B.page))[REGION] === undefined, 10_000);
    const updatedNote = (n, a) => !!served && n === W.noteText("updated", served) && a === W.downloadLabel(served);
    const checks = {
      "beside a tab still running the old digest: curated with updated and a size-naming Download, the choice kept": phase === "ready" && eq(st.snapshots, CURATED) && aActive === "full" && l.loadNote === "updated" && updatedNote(note, act) && store.local[W.CHOICE_KEY] === JSON.stringify({ name: "full" }),
      "its dialog agrees: not downloaded, Download offered, no Use it here too, no Remove": !!want && d.state === want.optInState && d.download === want.download?.label && d.enabled && !d.switch && !d.remove,
      "curated with updated, a size-naming Download, the choice forgotten (once that tab has gone)": !!lockGone && phase2 === "ready" && eq(st2.snapshots, CURATED) && l2.loadNote === "updated" && updatedNote(note2, act2) && !(W.CHOICE_KEY in store2.local),
      "the old region goes within 10 s": !!gone,
      "no full request (the new URL is never fetched)": fullSince(c, t0) === 0,
      "0 worker deaths": firstDeaths && await deathsOk(B.page),
    };
    return { checks, detail: { l, note, act, d, regionBesideA, l2 } };
  },

  "evicted": async (engine, rec) => {
    const c = await openContext(rec, engine, "evicted");
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    const removeRegion = () => p.page.evaluate(async (name) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle("qed64-snapshots");
      try { await dir.removeEntry(name); return true; } catch (e) { return String(e?.name ?? e); }
    }, REGION);
    const t0 = Date.now();
    const removed = await removeRegion();
    const navs = p.navs;
    await p.page.evaluate(() => { globalThis.qed64.api.restart(); });
    const reloaded = await waitFor(async () => p.navs > navs, 60_000);
    const phase = reloaded ? await afterLoad(p.page) : "no reload";
    await sleep(2000); // no second navigation
    const st = await statusOf(p.page);
    const l = await lib(p.page);
    const store = await storageOf(p.page);
    const navs1 = p.navs - navs, fullRequests = fullSince(c, t0), deaths = await deathsOk(p.page);
    // At most once per tab (PLAN §3). The visitor downloads it again and switches, and the region goes again in this
    // tab: the page reloads no more. The relay's breaker halts the library's session after three failed boots, and the
    // note and the pill say its stored copy is gone. Only after a first eviction that reached curated (else the checks
    // above say why), and a step that throws fails its own check, not the ones above.
    let tAgain = Infinity;
    const evictAgain = async () => {
      await seedStored(p.page);
      const curatedDeaths = await deathsOk(p.page); // the curated document's, after its second download
      await openDialog(p.page);
      await clickReload(p, "#libswitch");
      const again = (await lib(p.page)).active;
      tAgain = Date.now();
      const removed2 = await removeRegion();
      const navs2 = p.navs;
      await p.page.evaluate(() => { globalThis.qed64.api.restart(); });
      const end = await waitFor(async () => (p.navs > navs2 ? "navigated" : (await statusOf(p.page)).phase === "halted" ? "halted" : null), 120_000, 250);
      await sleep(2000); // no navigation follows the halt either
      const cause = (await statusOf(p.page).catch(() => null))?.lastDeath?.cause ?? null;
      const want = W.noteText("halted", full, { cause });
      const note = (await waitFor(async () => ((await textOf(p.page, "librarynote-text")) === want ? want : null), 10_000, 100)) ?? (await textOf(p.page, "librarynote-text").catch(() => null));
      const acts = await p.page.evaluate(() => ["librarynote-act1", "librarynote-act2"].filter((id) => !document.getElementById(id).hidden).map((id) => document.getElementById(id).textContent)).catch(() => null);
      const pill = await textOf(p.page, "ptext").catch(() => null);
      const deaths = (await statsOf(p.page).catch(() => null))?.workerDeaths ?? null;
      const ok = curatedDeaths && again === "full" && removed2 === true && end === "halted" && p.navs === navs2 && deaths === 3 && cause?.code === "SNAPSHOT_NOT_CACHED" && cause.subject === full.name
        && note === want && eq(acts, W.noteActions("halted", full, { cause }).map((a) => a.label)) && pill === W.haltedLabel(full, cause);
      return { ok, again, removed2, end, navs: p.navs - navs2, deaths, cause, note, acts, pill, fullRequests: fullSince(c, tAgain) };
    };
    const second = navs1 === 1 && l.active === null
      ? await evictAgain().catch((e) => ({ ok: false, fullRequests: null, error: String(e?.message ?? e).slice(0, 300) }))
      : { ok: false, fullRequests: null, skipped: "the first eviction did not reach curated" };
    const checks = {
      "the region was removed in-page": removed === true,
      "exactly one navigation, into curated with notStored": navs1 === 1 && phase === "ready" && eq(st.snapshots, CURATED) && l.loadNote === "notStored",
      "the choice forgotten; evicted once in this tab": !(W.CHOICE_KEY in store.local) && store.session[W.EVICTED_KEY] === "1",
      "no full request since the seed": fullRequests === 0,
      "0 worker deaths": deaths,
      "gone again in this tab after a new download: no reload; the breaker halts after 3 deaths, and the note and the pill say its stored copy is gone": second.ok,
      "no full request after the new download": second.fullRequests === 0,
    };
    // Each restart's boot fails (the region is gone): the relay answers the InfoView's requests in flight with its
    // death error, when any are (timing: seen in release Firefox, not in Chromium), and, after the second one's halt,
    // with the halt's.
    const expectedErrors = [/^QED64: the Lean checker died \(bootFailed\)/, { re: /^QED64: checker halted after repeated crashes/, since: tAgain }];
    return { checks, detail: { removed, navs: navs1, l, store, second }, expectedErrors };
  },

  "halt-curated": async (engine, rec) => {
    const c = await openContext(rec, engine, "halt-curated");
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    const readyDot = await dotOf(p.page);
    await setDocument(p.page, "import Mathlib\n\n#eval (IO.Process.exit 3 : IO Unit)\n");
    const halted = await waitFor(async () => (await statusOf(p.page)).phase === "halted", WAIT_MS, 500);
    const st = await statusOf(p.page);
    const deaths = (await statsOf(p.page)).workerDeaths;
    const note = await waitFor(() => textOf(p.page, "librarynote-text").then((t) => (t ? t : null)), 10_000);
    const acts = [await textOf(p.page, "librarynote-act1"), await textOf(p.page, "librarynote-act2")];
    const pill = await textOf(p.page, "ptext");
    const dot = await dotOf(p.page);
    const navs = p.navs;
    await clickReload(p, "#librarynote-act1").catch(() => null);
    await sleep(1000);
    const l = await lib(p.page);
    const store = await storageOf(p.page);
    const set = (await p.page.evaluate(() => globalThis.qed64.test.session().snapshots).catch(() => null));
    // The click carries the visitor's text, and its `exit 3` halts the checker on the curated page too (clickReload waited
    // for that): three deaths that are the text's own. The edit re-arms it, and any other death would be the page's.
    const deathsThere = async () => ((await laneOf(p.page))?.deaths ?? [{ kind: "not read" }]).map((d) => `${d.kind} ${d.exitCode ?? ""}`.trim());
    const curatedPhase = (await statusOf(p.page)).phase;
    const curatedDeaths = await deathsThere();
    await setDocument(p.page, MATHLIB_DOC);
    const edited = await settle(p.page);
    const deathsAfter = await deathsThere();
    const dots = { ready: readyDot, halted: dot, readyAgain: await dotOf(p.page) };
    const checks = {
      "the relay halts after 3 deaths": !!halted && deaths === 3,
      "the note says why, with curated and Remove": note === W.noteText("halted", full, { cause: st.lastDeath?.cause ?? null }) && eq(acts, ["Start with Mathlib Essentials", W.removeLabel(full)]),
      "the pill says halted": pill === "the checker keeps crashing on this content — edit the file to retry",
      "the pill's dot is green at ready and not while halted": dots.ready === "rgb(82, 196, 123)" && dots.halted !== dots.ready && dots.readyAgain === dots.ready,
      "Start with Mathlib Essentials: one navigation, no library, the choice gone": p.navs === navs + 1 && l.active === null && !("qed64.library" in store.local) && eq(set, CURATED),
      "the carried text halts the checker on curated too, by its own exit": curatedPhase === "halted" && eq(curatedDeaths, ["exit 3", "exit 3", "exit 3"]),
      "an edit there re-arms it: Mathlib to ready, with no other death": edited === "ready" && eq(deathsAfter, curatedDeaths),
    };
    // Its three deaths answer the InfoView's requests in flight with the relay's death, then halt, errors.
    const expectedErrors = [/^QED64: the Lean checker died \(exit\)/, /^QED64: checker halted after repeated crashes; edit the file to restart it/];
    return { checks, detail: { deaths, cause: st.lastDeath?.cause, note, acts, pill, set, curatedPhase, curatedDeaths, edited, deathsAfter: deathsAfter.length, dots }, expectedErrors };
  },

  "incognito": async (engine, rec) => {
    const c = await openContext(rec, engine, "incognito", { incognito: true });
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    await boot(engine, p);
    await openDialog(p.page);
    const refusedLine = W.outcomeText({ status: "error", error: { kind: "storage" } }, full);
    await p.page.click("#libdownload");
    const failed = await waitFor(async () => (await lib(p.page)).download?.state === "failed", WAIT_MS, 1000);
    // The state is "failed" before the dialog paints the refusal (its probe reads the storage first): wait for the
    // paint.
    const read = (want) => p.page.evaluate((w) => {
      const n = document.getElementById("libnotice"), b = document.getElementById("libdownload");
      const d = { notice: n.hidden ? null : n.textContent, disabled: b.disabled, focus: document.activeElement?.id ?? null };
      return w === null || (d.notice === w && d.disabled) ? d : null;
    }, want);
    const d = (await waitFor(() => read(refusedLine), 10_000, 100)) ?? (await read(null));
    const refusedKey = (await storageOf(p.page)).session["qed64.library.refused"], refusedDeaths = await deathsOk(p.page);
    await p.page.reload({ waitUntil: "domcontentloaded" });
    await afterLoad(p.page);
    await openDialog(p.page);
    const d2 = await p.page.evaluate(() => ({ state: document.getElementById("libcard-optin-state").textContent, disabled: document.getElementById("libdownload").disabled }));
    const files = await opfs(p.page);
    const store = await storageOf(p.page);
    const checks = {
      "the download fails as refused storage": !!failed && d.notice === refusedLine && d.disabled && refusedKey === full.digest,
      "after a reload it stays refused in this tab": d2.state === refusedLine && d2.disabled,
      "nothing kept: no file, no choice, no record": fullFiles(files).length === 0 && !("qed64.library" in store.local) && !("qed64.optInRegions" in store.local),
      "exactly 1 full request": fullSince(c, t0) === 1,
      "0 worker deaths": refusedDeaths && await deathsOk(p.page),
    };
    return { checks, detail: { d, d2, files } };
  },

  "embed": async (engine, rec) => {
    const c = await openContext(rec, engine, "embed");
    const A = await firstPage(rec, c);
    await seedFull(engine, A);
    await leave(A);
    await c.context.addInitScript((doc) => { window.addEventListener("qed64:api", (e) => { void e.detail.setDocument(doc); }); }, MATHLIB_DOC);
    const B = await newPage(rec, c);
    const t0 = Date.now();
    const u = new URL(URL_);
    u.searchParams.set("embed", "1");
    const phase = await boot(engine, B, u.toString());
    const st = await statusOf(B.page);
    const r = await B.page.evaluate(() => {
      const rendered = (id) => { const e = document.getElementById(id); return !!e && e.getClientRects().length > 0; };
      let thrown = null;
      try { globalThis.qed64.api.restart({ snapshots: ["init", "full"] }); } catch (e) { thrown = { name: e?.name, message: String(e?.message ?? e) }; }
      return { rendered: ["librarybtn", "librarydialog", "librarynote", "bootcurated"].filter(rendered), thrown };
    });
    const lane = await laneOf(B.page);
    const store = await storageOf(B.page);
    const l = await lib(B.page);
    const checks = {
      "ready on curated although full is chosen and stored": phase === "ready" && eq(st.snapshots, CURATED),
      "no library UI rendered; #bootcurated never shown": r.rendered.length === 0 && lane?.bootcurated === "hidden",
      "both storages as they were (nothing read and rewritten, no tab id, no marker)": !!lane?.storageAtStart && eq(store.local, lane.storageAtStart.local) && eq(store.session, lane.storageAtStart.session),
      "restart onto full throws TypeError": r.thrown?.name === "TypeError" && /has not chosen/.test(r.thrown.message),
      "lib() is empty": eq(l, { active: null, choice: null, offers: [], note: null, loadNote: null, download: null }),
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": await deathsOk(B.page),
    };
    return { checks, detail: { r, bootcurated: lane?.bootcurated, store, at: lane?.storageAtStart } };
  },

  "short-memory": async (engine, rec) => {
    const c = await openContext(rec, engine, "short-memory");
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    await p.page.goto("about:blank");
    await c.context.addInitScript(() => { Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 2, configurable: true }); });
    const t0 = Date.now(), warned = p.console.length;
    const phase = await boot(engine, p);
    const st = await statusOf(p.page);
    const memory = await waitFor(async () => (await statusOf(p.page)).memory?.maximumBytes ?? null, 20_000, 500);
    const noted = await waitFor(async () => (await lib(p.page)).note === "shortMemory", 20_000, 500);
    const note = await textOf(p.page, "librarynote-text");
    const acts = await p.page.evaluate(() => ["librarynote-act1", "librarynote-act2"].filter((id) => !document.getElementById(id).hidden).map((id) => document.getElementById(id).textContent));
    const warnings = p.console.slice(warned).filter((t) => /asks for a memory ceiling/.test(t)).length;
    const fullDeaths = await deathsOk(p.page); // the short-reservation document's, before Use Mathlib Essentials replaces it
    const navs = p.navs;
    const back = await clickReload(p, "#librarynote-act1");
    const st2 = await statusOf(p.page);
    const store = await storageOf(p.page);
    const files = await opfs(p.page);
    const checks = {
      "full boots with a 4 GiB ceiling": phase === "ready" && eq(st.snapshots, FULL_SET) && memory === 4 * GiB,
      "the note names the reservation, with Use Mathlib Essentials": !!noted && note === W.noteText("shortMemory", full, { reserved: 4 * GiB }) && eq(acts, ["Use Mathlib Essentials"]),
      "#99's console warning appeared once": warnings === 1,
      "Use Mathlib Essentials: one navigation, curated, the region kept": p.navs === navs + 1 && back === "ready" && eq(st2.snapshots, CURATED) && !("qed64.library" in store.local) && files[REGION] === full.bytes,
      "no full request": fullSince(c, t0) === 0,
      "0 worker deaths": fullDeaths && await deathsOk(p.page),
    };
    return { checks, detail: { memory, note, acts, warnings } };
  },

  "firefox-private": async (engine, rec) => {
    const c = await openContext(rec, engine, "firefox-private", { firefoxPrivate: true });
    const p = await firstPage(rec, c);
    const t0 = Date.now();
    await boot(engine, p);
    const opfsWorks = await p.page.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));
    if (opfsWorks) refuse("--firefox-private: navigator.storage.getDirectory() resolved, so this window is not private");
    await openDialog(p.page);
    const d = await p.page.evaluate(() => ({ state: document.getElementById("libcard-optin-state").textContent, disabled: document.getElementById("libdownload").disabled }));
    await p.page.click("#libdownload", { force: true }).catch(() => {});
    await sleep(2000);
    const l = await lib(p.page);
    const checks = {
      "the dialog says this window cannot store it, the button disabled": d.state.startsWith("This window can't store files") && d.disabled,
      "a click does nothing": l.download === null,
      "no full request": fullSince(c, t0) === 0,
    };
    return { checks, detail: { d, l } };
  },
};

/** Release Firefox's crash record: driven over WebDriver BiDi, its pages emit no `crash` event, so a renderer crash
 * shows only as a minidump in the profile. Listed once the context has closed (its browser has exited), and copied to
 * <out>/firefox/<scenario>.minidumps/ before the profile goes. */
function firefoxDumps(engine, profile) {
  if (engine !== "firefox") return [];
  const dir = path.join(profile, "minidumps");
  let names;
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".dmp")); } catch { return []; }
  if (names.length) {
    try { fs.cpSync(dir, `${path.dirname(profile)}.minidumps`, { recursive: true }); } catch { /* the names still fail the scenario */ }
  }
  return names;
}

/** Run one scenario: its own context(s), closed after; a renderer crash or an unexpected page error fails it. */
async function runScenario(engine, name) {
  const rec = { pages: [], contexts: [] };
  const started = Date.now();
  let checks = {}, detail = {}, expectedErrors = [];
  const dumps = [];
  try {
    ({ checks, detail, expectedErrors = [] } = await SCENARIOS[name](engine, rec));
  } catch (e) {
    if (e instanceof Refusal) throw e;
    checks = { "the scenario ran to its end": false };
    detail = { error: String(e?.stack ?? e).slice(0, 800) };
  } finally {
    for (const c of rec.contexts) {
      await c.context.close().catch(() => {});
      await c.browser?.close().catch(() => {});
      dumps.push(...firefoxDumps(engine, c.profile));
      if (!KEEP) fs.rmSync(path.dirname(c.profile), { recursive: true, force: true });
    }
  }
  // A scenario that kills the checker on purpose names the page errors that follow (the relay's error replies to the
  // InfoView's requests in flight, lib/lsp-relay.ts): a pattern, or { re, since } for those recorded from `since` (ms)
  // on. Every other page error still fails it.
  const all = rec.pages.flatMap((p) => p.errors);
  const errors = all.filter(({ t, m }) => !expectedErrors.some((x) => (x.re ?? x).test(m) && t >= (x.since ?? 0))).map((e) => e.m);
  if (all.length > errors.length) detail = { ...detail, expectedErrors: all.length - errors.length };
  if (dumps.length) detail = { ...detail, minidumps: dumps };
  checks["no unexpected page error"] = errors.length === 0;
  // Chromium's `crash` crashes a page on purpose; Firefox's is seeded, so any crash there is a real one.
  if (name !== "crash" || engine !== "chromium") checks["no renderer crash"] = !rec.pages.some((p) => p.crashed) && dumps.length === 0;
  const failures = Object.keys(checks).filter((k) => !checks[k]);
  const ok = failures.length === 0;
  console.log(`${ok ? "PASS" : "FAIL"} ${engine} ${name} (${((Date.now() - started) / 1000).toFixed(0)} s)${ok ? "" : ` :: failed ${JSON.stringify(failures)}`} :: ${JSON.stringify({ ...detail, errors }).slice(0, 3000)}`);
  return { engine, name, ok, failures, detail, errors };
}

/** A graceful quit of the full Chromium on `profile`, as a visitor's: SIGTERM to the browser's own process, found by
 * its `--user-data-dir` without `--type=` (never by name: the host is shared), then a bounded wait for it to exit. It
 * throws, and the probe is inconclusive, unless exactly one such process exited after the SIGTERM; one still running
 * 30 s later gets SIGKILL, that PID only. */
async function quitChromium(profile) {
  const flag = `--user-data-dir=${path.resolve(profile)} `; // as Playwright passes it, followed by the next argument
  const pids = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).split("\n")
    .filter((l) => `${l} `.includes(flag) && !l.includes("--type=")).map((l) => Number(l.trim().split(/\s+/)[0])).filter((n) => n > 1);
  if (pids.length !== 1) throw new Error(`expected one Chromium process for the profile, found ${JSON.stringify(pids)}`);
  const [pid] = pids;
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  process.kill(pid, "SIGTERM");
  const t0 = Date.now();
  while (alive() && Date.now() - t0 < 30_000) await sleep(200);
  if (alive()) {
    try { process.kill(pid, "SIGKILL"); } catch { /* it exited meanwhile */ }
    throw new Error(`Chromium ${pid} had not exited 30 s after SIGTERM, so it got SIGKILL: no graceful quit`);
  }
  await sleep(1000); // as in the probe that measured it: the profile's files settle before the next start
}

/** The quit probe: the browser quits with the library loaded and no page closed first, then its profile starts again.
 * Reported, never counted. Chromium quits gracefully (quitChromium): Playwright's context.close() loses even a trivial
 * page's exit writes. Firefox closes its context. */
async function quitProbe(engine) {
  const rec = { pages: [], contexts: [] };
  const opts = engine === "chromium" ? { fullChromium: true } : {};
  let outcome;
  try {
    const c = await openContext(rec, engine, "quit", opts);
    const p = await firstPage(rec, c);
    await seedFull(engine, p);
    await setDocument(p.page, MATHLIB_DOC);
    await settle(p.page);
    // The library's marker is there before the quit, so a next start without it says something.
    const before = await storageOf(p.page), tab = before.session["qed64.tab"] ?? null;
    if (!tab || before.local[`qed64.heavy.${tab}`] !== MARKER) throw new Error(`no heavy marker before the quit (${JSON.stringify(heavyKeys(before.local))})`);
    if (engine === "chromium") await quitChromium(c.profile);
    else await c.context.close();
    rec.contexts = [];
    const { context } = await launch(engine, c.profile, opts);
    rec.contexts.push({ context, browser: null, profile: c.profile, reqs: [] });
    const q = await firstPage(rec, { context });
    await boot(engine, q);
    const st = await statusOf(q.page);
    const l = await lib(q.page);
    const choice = (await storageOf(q.page)).local["qed64.library"] ?? "";
    outcome = eq(st.snapshots, FULL_SET) && l.loadNote === null && !/crashed/.test(choice) ? "pagehide ran"
      : l.loadNote === "crashed" ? "read as a crash" : `inconclusive (${JSON.stringify({ snapshots: st.snapshots, loadNote: l.loadNote, choice })})`;
  } catch (e) { // never the exit code's: a probe that could not finish says so
    outcome = `inconclusive (${String(e?.message ?? e).slice(0, 200)})`;
  } finally {
    for (const c of rec.contexts) {
      await c.context.close().catch(() => {});
      if (!KEEP) fs.rmSync(path.dirname(c.profile), { recursive: true, force: true });
    }
  }
  console.log(`library-settings: quit probe: ${outcome} (${browserTag(engine)})`);
}

// ---- Main ------------------------------------------------------------------------------------------------------------
const summary = [];
let exit = 0;
try {
  for (const [i, engine] of BROWSERS.entries()) {
    if (i > 0 && !(await coolDown())) refuse("the cool-down between the browsers refused (its lines above say why)");
    if (engine === "firefox" && !FIREFOX_CHANNEL) console.log("library-settings: note: QED64_FIREFOX_CHANNEL is unset, so this is Playwright's Firefox build, not release Firefox (moz-firefox)");
    const results = [];
    for (const name of planned[engine]) results.push(await runScenario(engine, name));
    const version = versions[engine] ?? "unknown";
    const passed = results.filter((r) => r.ok).length;
    if (results.length) {
      console.log(`library-settings: ${passed}/${results.length} pass (${browserTag(engine)})${passed === results.length ? "" : ` — failed: ${results.filter((r) => !r.ok).map((r) => r.name).join(", ")}`}`);
      if (passed !== results.length) exit = 1;
    }
    fs.writeFileSync(path.join(OUT, `library-settings-${engine}.json`), JSON.stringify({ url: URL_, buildId: manifest.buildId, full: { digest: full.digest, bytes: full.bytes, transfer: full.transfer, region: REGION }, version, browser: browserTag(engine), results }, null, 2));
    summary.push({ engine, version, passed, total: results.length });
    if (quitRuns) await quitProbe(engine);
  }
} catch (e) {
  if (e instanceof Refusal) { console.log(`library-settings: REFUSED ${e.message}`); process.exit(3); }
  console.log(`library-settings: harness error: ${String(e?.stack ?? e).slice(0, 800)}`);
  process.exit(1);
}
process.exit(exit);
