#!/usr/bin/env node
// The page API (docs/EMBEDDING.md §2–§3) in REAL headless Chromium, the way an
// embedder uses it — through `qed64.api` and its events only, never the
// internal `qed64.relay` / `qed64.status()` taps.
//
//   code-top-level ?embed=1#code=<doc> opened as a TOP-LEVEL page: the
//                  document is ignored (a boot document in the URL is code;
//                  only a same-origin parent frame may supply it) and the
//                  page boots the empty document instead.
//   embed-code     ?embed=1#code=<doc> in a same-origin frame (the dev/prod
//                  server's /embed-host.html): boots with exactly that document,
//                  `qed64:api` fired before boot, the plain page's own controls
//                  (the examples menu, the bar's #pageactions, the
//                  curated-Mathlib note #mathlibnote, the splitter
//                  #splitter: UX L1.2; the library chip, note and dialog
//                  #librarybtn, #librarynote, #librarydialog: HARDENING
//                  #100, under an index that offers an opt-in library: the
//                  served one's, or, where it offers none, a copy of curated
//                  Mathlib's entry marked optIn that the lane adds; a stored
//                  choice under ?embed=1 is library-settings.mjs `embed`) are
//                  not rendered, the
//                  file actions are not installed (no #fileinput, and a
//                  Ctrl+Cmd+S keydown, the save key on any platform, is not
//                  defaultPrevented: UX F1.5, F1.3),
//                  localStorage["qed64.buffer"] is neither read (a seeded
//                  sentinel does not appear) nor written (an edit leaves the
//                  sentinel), settled() resolves ready, an Init-only document
//                  booted light (snapshots ["init"]), the plain page's
//                  screen-reader echo #pstatus stays empty (UX A1.3), and the
//                  boot card's "Show the editor while Lean loads" (#bootshow,
//                  UX P1.1) is in the markup and never shown during the boot,
//                  and in a dark context the frame's editor stays light, also
//                  after a scheme change (HARDENING #87's 2026-11-07 note).
//   embed-setdoc   ?embed=1 without #code: setDocument from the `qed64:api`
//                  listener becomes the boot document.
//   memory         status().memory.currentBytes/maximumBytes are positive numbers once settled
//                  (read on a later turn; the page requests telemetry when the relay enters ready, HARDENING #76).
//   events         plain mode: boot events carry stages and end with done;
//                  setDocument of a broken proof → settled({version}) →
//                  a `document` event with that text, a `diagnostics` event
//                  with an error at that version, a `ready` event; identical
//                  text resolves unchanged with no new version.
//   restart        api.restart() → a `reboot` event to a new session and
//                  settled() again on the same document.
//   bad-param      ?snapshots=/attacker.example/x fails the boot with a message
//                  naming the parameter, and sends no request off-origin.
//
// Usage: node tests/adversarial/page-api.mjs [--url http://localhost:5199/] [--only <scenario>]
// Run it through the host browser lock. Exit 0 all pass, 1 a scenario failed, 3 infrastructure refusal.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { arg, fetchJson, onlyMatches, resolveTarget, root, runDir, teeLog } from "./harness.mjs";

const url = arg("url", "http://localhost:5199/");
const only = arg("only", "");
const runs = (name) => !only || onlyMatches(name, only);
const target = resolveTarget(url);
const manifest = await fetchJson(target.manifestUrl).catch((e) => { console.error(`page-api: refused — ${e.message}`); process.exit(3); });
const dir = runDir(manifest.buildId ?? "unknown", target.mode);
teeLog(dir, "page-api.log");
console.log(`page-api: ${url} → ${manifest.buildId}; reports in ${path.relative(root, dir)}`);

const INIT_DOC = "theorem two : 1 + 1 = 2 := rfl\n";
const BROKEN = "theorem two : 1 + 1 = 3 := rfl\n";
const SENTINEL = "-- sentinel: embed mode must not read or write this\n";
/** The plain page's own controls (docs/EMBEDDING.md §3): in the markup, never rendered under ?embed=1. */
const PAGE_ONLY_IDS = ["examples", "pageactions", "mathlibnote", "splitter", "librarybtn", "librarynote", "librarydialog"];
const withQuery = (q, hash = "") => { const u = new URL(url); for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v); u.hash = hash; return u.toString(); };
/** An index that offers no opt-in library gets one (HARDENING #100), so the library ids are checked where one is
 * offered: a copy of curated Mathlib's entry, marked optIn (offered: it keeps its roots, lib/snapshots.ts
 * isChoosableOptIn). Changes `index` in place; returns the opt-in entries it now offers, and whether the lane added one. */
function offerOptIn(index) {
  const all = Array.isArray(index?.snapshots) ? index.snapshots : [];
  const offers = (e) => e?.optIn === true && Array.isArray(e.roots) && e.roots.length > 0;
  const base = all.find((e) => e?.name === "mathlib");
  const added = !all.some(offers) && !!base;
  if (added) all.push({ ...base, name: "lane-optin", label: "A lane opt-in library", optIn: true });
  return { offered: all.filter(offers).map((e) => e.name), added };
}

const results = [];
let failed = 0;
function record(name, ok, detail) {
  results.push({ name, outcome: ok ? "pass" : "fail", detail });
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${detail}`);
  fs.writeFileSync(path.join(dir, "page-api-report.json"), JSON.stringify({ url, buildId: manifest.buildId, total: results.length, failed, results }, null, 2));
}

const browser = await chromium.launch();
/** A page with an embedder's recorder installed before any page script runs.
 * `framed`: load it as the only iframe of the same-origin /embed-host.html and
 * return that frame as `page` (evaluate/waitForFunction work the same).
 * `optIn`: serve the page an index that offers an opt-in library (offerOptIn);
 * the returned `optIn` says what the page was given (null: no index fetched). */
async function open(pageUrl, { seed = null, setDocOnApi = null, framed = false, colorScheme = null, optIn = false } = {}) {
  const context = await browser.newContext(colorScheme ? { colorScheme } : {});
  let served = null;
  if (optIn) {
    await context.route("**/snapshots/index.json", async (route) => {
      const r = await route.fetch();
      const j = await r.json();
      served = offerOptIn(j);
      await route.fulfill({ response: r, json: j });
    });
  }
  await context.addInitScript(([seedText, doc]) => {
    if (seedText !== null) { try { localStorage.setItem("qed64.buffer", seedText); } catch { /* storage off */ } }
    window.__rec = { apiEvent: false, events: [], bootshow: "missing" };
    // The boot card's #bootshow (UX P1.1), watched from the end of parsing (before the page's module runs): the card
    // and the button are removed at the end of the boot, so a check at ready alone would read nothing.
    document.addEventListener("readystatechange", () => {
      const b = document.readyState === "interactive" ? document.getElementById("bootshow") : null;
      if (!b) return;
      window.__rec.bootshow = b.hidden ? "hidden" : "shown";
      new MutationObserver(() => { if (!b.hidden) window.__rec.bootshow = "shown"; }).observe(b, { attributes: true, attributeFilter: ["hidden"] });
    });
    window.addEventListener("qed64:api", (e) => {
      const api = e.detail;
      window.__rec.apiEvent = true;
      for (const t of ["boot", "status", "ready", "document", "diagnostics", "death", "reboot"]) {
        api.on(t, (p) => window.__rec.events.push({ t, p: t === "status" ? { phase: p.phase, session: p.session, version: p.version } : p }));
      }
      if (doc !== null) void api.setDocument(doc);
    });
  }, [seed, setDocOnApi]);
  const top = await context.newPage();
  const offOrigin = [];
  top.on("request", (r) => { if (new URL(r.url()).origin !== new URL(url).origin) offOrigin.push(r.url()); });
  const given = () => served; // set when the page fetches its index
  if (!framed) {
    await top.goto(pageUrl, { waitUntil: "domcontentloaded" });
    return { page: top, context, offOrigin, optIn: given };
  }
  const u = new URL(pageUrl);
  await top.goto(`${u.origin}/embed-host.html?src=${encodeURIComponent(`${u.pathname}${u.search}${u.hash}`)}`, { waitUntil: "domcontentloaded" });
  const frame = await (await top.waitForSelector("#qed64-frame")).contentFrame();
  await frame.waitForFunction(() => !!globalThis.qed64?.api, null, { timeout: 60000 });
  return { page: frame, context, offOrigin, optIn: given };
}
const settle = (page, opts = {}, ms = 300000) => page.evaluate(([o, t]) => Promise.race([
  globalThis.qed64.api.whenReady().then(() => globalThis.qed64.api.settled(o)),
  new Promise((_, rej) => setTimeout(() => rej(new Error(`not settled in ${t} ms`)), t)),
]), [opts, ms]);
const events = (page, t) => page.evaluate((type) => window.__rec.events.filter((e) => e.t === type).map((e) => e.p), t);

try {
  if (runs("code-top-level")) {
    const { page, context } = await open(withQuery({ embed: "1" }, `#code=${encodeURIComponent(INIT_DOC)}`), { seed: SENTINEL });
    const s = await settle(page);
    const doc = await page.evaluate(() => globalThis.qed64.api.getDocument());
    const ok = doc?.text === "" && s.phase !== "halted";
    record("code-top-level", ok, `document ${JSON.stringify(doc?.text)} (the #code= document must be ignored at top level), phase ${s.phase}`);
    await context.close();
  }

  if (runs("embed-code")) {
    const { page, context, optIn } = await open(withQuery({ embed: "1" }, `#code=${encodeURIComponent(INIT_DOC)}`), { seed: SENTINEL, framed: true, colorScheme: "dark", optIn: true });
    const s = await settle(page);
    const doc = await page.evaluate(() => globalThis.qed64.api.getDocument());
    // The frame stays light in a dark OS, at start and after a change (HARDENING #87's 2026-11-07 note): it cannot
    // know its embedder's scheme. The frame must see the dark scheme, or the check would be vacuous.
    await context.pages()[0].emulateMedia({ colorScheme: "light" });
    await context.pages()[0].emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(500);
    const scheme = await page.evaluate(() => ({
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
      editorBg: getComputedStyle(document.querySelector("#editor .monaco-editor-background")).backgroundColor,
    }));
    const lightEditor = scheme.dark && (/rgb\((\d+), (\d+), (\d+)\)/.exec(scheme.editorBg) ?? []).slice(1).every((c) => Number(c) >= 230);
    // The plain page's own controls are in the markup and never rendered here (EMBEDDING §3): a missing id counts as
    // shown, so the check cannot pass on a page that lacks the control. Each change that adds one appends its id. The
    // library's ids are read with an opt-in library offered (open's `optIn`): on an index that offers none they would
    // prove only their default hidden state.
    const shown = await page.evaluate((ids) => ids.filter((id) => { const el = document.getElementById(id); return !el || el.getClientRects().length > 0; }), PAGE_ONLY_IDS);
    const offered = optIn();
    // The plain page's screen-reader echo stays silent: the embedder announces (UX A1.3).
    const announced = await page.evaluate(() => document.getElementById("pstatus")?.textContent ?? null);
    // "Show the editor while Lean loads" is the plain page's: in the markup, never unhidden here (UX P1.1).
    const bootshow = await page.evaluate(() => window.__rec.bootshow);
    // Open… and Download are the plain page's (UX F1.5, F1.3): no file input, and the save key is left to the embedder.
    // Both modifiers: the plain page takes Cmd+S on a Mac and Ctrl+S elsewhere.
    const files = await page.evaluate(() => {
      const e = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true });
      document.body.dispatchEvent(e);
      return { input: !!document.getElementById("fileinput"), saveTaken: e.defaultPrevented };
    });
    const apiEvent = await page.evaluate(() => window.__rec.apiEvent);
    // An edit: the buffer must still hold the sentinel afterwards (no write).
    const edit = await page.evaluate(() => globalThis.qed64.api.setDocument("theorem three : 1 + 2 = 3 := rfl\n"));
    await page.waitForTimeout(1200); // past the page's 400 ms save debounce
    const stored = await page.evaluate(() => localStorage.getItem("qed64.buffer"));
    const ok = s.phase === "ready" && doc?.text === INIT_DOC && shown.length === 0 && (offered?.offered.length ?? 0) > 0 && apiEvent && JSON.stringify(s.snapshots) === JSON.stringify(["init"]) && stored === SENTINEL && edit.unchanged === false && announced === "" && bootshow === "hidden" && !files.input && !files.saveTaken && lightEditor;
    record("embed-code", ok, `phase ${s.phase}, frame scheme ${JSON.stringify(scheme)} (light editor in a dark OS: ${lightEditor}), snapshots ${JSON.stringify(s.snapshots)}, document ${JSON.stringify(doc?.text)}, page-only controls rendered or missing ${JSON.stringify(shown)} with the opt-in libraries ${JSON.stringify(offered?.offered ?? null)} offered${offered?.added ? " (added by the lane)" : ""}, #pstatus ${JSON.stringify(announced)}, #bootshow during the boot ${bootshow}, #fileinput ${files.input ? "present" : "absent"}, Ctrl/Cmd+S ${files.saveTaken ? "taken" : "left alone"}, qed64:api ${apiEvent}, buffer after edit ${stored === SENTINEL ? "untouched" : JSON.stringify(stored)}`);
    await context.close();
  }

  if (runs("embed-setdoc")) {
    const { page, context } = await open(withQuery({ embed: "1" }), { setDocOnApi: INIT_DOC, framed: true });
    const s = await settle(page);
    const doc = await page.evaluate(() => globalThis.qed64.api.getDocument());
    const ok = s.phase === "ready" && doc?.text === INIT_DOC && JSON.stringify(s.snapshots) === JSON.stringify(["init"]);
    record("embed-setdoc", ok, `phase ${s.phase}, snapshots ${JSON.stringify(s.snapshots)}, document ${JSON.stringify(doc?.text)}`);
    await context.close();
  }

  if (runs("events") || runs("restart") || runs("memory")) {
    const { page, context } = await open(url, { seed: INIT_DOC });
    const s0 = await settle(page);
    if (runs("memory")) {
      // The memory projection is numbers once ready (EMBEDDING's `status().memory`): until HARDENING #76 the page fed it
      // only from a 12 s interval, so a read at ready on a fast runtime found null; only a consumer's test noticed.
      const mem = await page.evaluate(() => globalThis.qed64.api.status().memory);
      const ok = s0.phase === "ready" && Number.isFinite(mem?.currentBytes) && mem.currentBytes > 0 && Number.isFinite(mem?.maximumBytes) && mem.maximumBytes >= mem.currentBytes;
      record("memory", ok, `phase ${s0.phase}, status().memory ${JSON.stringify(mem)}`);
    }
    const boots = await events(page, "boot");
    const stages = [...new Set(boots.map((b) => b.stage))];
    // No "profile" stage since D1 (2026-11): the boot installs no library pack (an Init-only document: the init snapshot, no pack).
    const bootOk = ["manifests", "runtime", "snapshot"].every((st) => stages.includes(st)) && !stages.includes("profile") && boots.at(-1)?.done === true;
    if (runs("events")) {
      const r = await page.evaluate((t) => globalThis.qed64.api.setDocument(t), BROKEN);
      const s1 = await settle(page, { version: r.version });
      const docs = await events(page, "document");
      const diags = await events(page, "diagnostics");
      const readies = await events(page, "ready");
      const lastDoc = docs.at(-1);
      const errAt = diags.filter((d) => d.version === r.version && d.diagnostics.some((x) => x.severity === 1));
      const same = await page.evaluate((t) => globalThis.qed64.api.setDocument(t), BROKEN);
      const ok = bootOk && s0.phase === "ready" && s1.version >= r.version && lastDoc?.text === BROKEN && lastDoc?.version === r.version && errAt.length > 0
        && readies.some((x) => x.version === r.version) && same.unchanged === true && same.version === r.version;
      record("events", ok, `boot stages ${JSON.stringify(stages)} last ${JSON.stringify(boots.at(-1)?.stage)} done ${boots.at(-1)?.done}; setDocument → v${r.version}, settled v${s1.version} ${s1.phase}; document event ${JSON.stringify(lastDoc?.text)}@${lastDoc?.version}; error diagnostics at that version ${errAt.length}; ready events ${JSON.stringify(readies.map((x) => x.version))}; identical text ${JSON.stringify(same)}`);
    }
    if (runs("restart")) {
      const before = await page.evaluate(() => globalThis.qed64.api.status().session);
      const r = await page.evaluate(() => globalThis.qed64.api.restart());
      const accepted = r?.accepted === true && r.fromSession === before;
      await page.waitForFunction((b) => window.__rec.events.some((e) => e.t === "reboot" && e.p.fromSession === b), before, { timeout: 60000 }).catch(() => {});
      const s2 = await settle(page);
      const reboots = (await events(page, "reboot")).filter((x) => x.fromSession === before);
      const ok = accepted === true && reboots.length === 1 && reboots[0].reason === "user" && s2.session !== before && (s2.phase === "ready" || s2.phase === "headerRefused");
      record("restart", ok, `accepted ${accepted}; reboot ${JSON.stringify(reboots)}; after: ${s2.session} ${s2.phase}`);
    }
    await context.close();
  }

  if (runs("bad-param")) {
    const { page, context, offOrigin } = await open(withQuery({ snapshots: "/attacker.example/x" }));
    const failedBoot = await page.waitForFunction(() => globalThis.qed64.api.status().boot.failed, null, { timeout: 30000 }).then(() => true, () => false);
    const boot = await page.evaluate(() => globalThis.qed64.api.status().boot);
    const ok = failedBoot && /refused \?snapshots=/.test(boot.message ?? "") && offOrigin.length === 0;
    record("bad-param", ok, `boot ${JSON.stringify(boot)}; off-origin requests ${JSON.stringify(offOrigin.slice(0, 3))}`);
    await context.close();
  }
} catch (e) {
  record("harness", false, `threw: ${String(e?.stack ?? e).slice(0, 400)}`);
} finally {
  await browser.close().catch(() => {});
}
console.log(`page-api: ${results.length - failed}/${results.length} pass; report ${path.relative(root, path.join(dir, "page-api-report.json"))}`);
process.exitCode = failed ? 1 : 0;
