#!/usr/bin/env node
// The first library search's hint in a real browser (HARDENING #88). A Lean session builds exact?'s index once; past
// 3 s of elaborating with that search on screen the pill says so ("first library search in this Lean session
// builds its index; editing this proof restarts it"). On 2026-11-13 the live site showed it in one typed run and
// never in the other. The build took about a minute on the dlmalloc runtime but takes seconds since the runtime links
// mimalloc (HARDENING #93: 2.4 s at 8 Lean workers on an M4 Max), under the hint's 3 s, so the lane's search line
// sleeps first (`by sleep 5000; exact?`): its check keeps a cold search on screen for over 3 s on any runtime and
// machine, and the hint must still go once Lean is past the search. The mechanism of 2026-11-13, inferred from a
// traced passing run and replayed in tests/unit/search-hint.test.ts: Lean finished the version typed before the final
// "?" just after the "?" landed, and the page, reading "exact?" on screen, counted the index as built before its search
// had begun. frontend/src/search-hint.ts now counts a search only once Lean's progress on a version that names it has
// gone past it. This lane drives the real page; every case starts a fresh Lean session (the index is per session) and
// reads the pill from a MutationObserver on #ptext, so no label slips between polls:
//
//   typed  the visitor types `example (a b : ℕ) : a + b = b + a := by sleep 5000; exact?` at 40 ms a key under
//          `import Mathlib`:
//          the hint shows within --hint-ms of the last key (default 8 s: 3 s, the page's 1 s tick, the client's
//          250 ms send delay and the worker's lag), stays until Lean's "Try this", then goes. Whether the 2026-11-13
//          race happened is recorded, not checked: this case can no longer produce it, since the version before
//          the "?" sleeps 5 s too (`race` forces it).
//   race   the race, forced: the line is typed as `... by exact` (no search, no sleep) and checked; then a trailing
//          newline starts a short check of a version without the search, and the page's own status listener turns
//          that `exact` into `sleep 5000; exact?` the moment that check starts, so Lean's `ready` for the older version
//          arrives with the search on screen (the client sends the edit 250 ms later). The older check stays short
//          because the sleep arrives with the search. The case first checks that this race happened (otherwise the
//          run is REFUSED, exit 3: nothing was tested), then the same checks as `typed`. The page code before
//          2026-11-14 fails here.
//   warm   in `race`'s session, whose index is now built: a second search plus `#eval IO.sleep 7000`, a check of 7 s
//          or more with a search on screen: the hint never shows (a wrongly cold family would show it for 3 s or
//          more), and the check ends ready.
//
// Exit codes: 0 PASS; 1 FAIL (the product); 2 usage; 3 REFUSED (the harness: a bad --browser, no browser, the page not
// cross-origin isolated, never ready, or `race` could not produce its race). Asserts also 0 worker deaths and no
// renderer crash. Two cold searches: about 3 minutes in Chromium on the dlmalloc runtime (a first exact? takes about
// 80 s in Playwright's Firefox, 2026-11-06), well under a minute on the mimalloc one; inside the default budget.
//
// Usage: node tests/adversarial/search-hint.mjs --url <served url> [--browser chromium|firefox] [--only typed|race|warm]
//        [--hint-ms 8000] [--search-ms 300000] [--headed]
// Browser work: run under the host lock (docs/TESTING.md).
import { arg, browserName, has, launchBrowser } from "./harness.mjs";

const URL_ = arg("url", "");
if (!URL_) { console.log("search-hint: usage: --url <served url> [--browser chromium|firefox] [--only typed|race|warm] [--hint-ms N] [--search-ms N] [--headed]"); process.exit(2); }
let BROWSER;
try { BROWSER = browserName(); } catch (e) { console.log(`search-hint: REFUSED ${e.message}`); process.exit(3); }
const HINT_MS = Number(arg("hint-ms", "8000"));
const SEARCH_MS = Number(arg("search-ms", "300000"));
const ONLY = arg("only", "");
const CASES = ["typed", "race", "warm"].filter((c) => !ONLY || c === ONLY || (ONLY === "warm" && c === "race"));
if (CASES.length === 0) { console.log(`search-hint: REFUSED --only ${JSON.stringify(ONLY)} selects none of typed, race, warm`); process.exit(3); }

const BASE = "import Mathlib\n\n\n\n\n\n";
// The search sleeps 5 s first, so its check outlasts the hint's 3 s on any runtime (header). `race` types PRE + "exact"
// and its listener replaces that "exact" with TAIL, giving SEARCH.
const PRE = "example (a b : ℕ) : a + b = b + a := by ";
const TAIL = "sleep 5000; exact?";
const SEARCH = PRE + TAIL;
const SECOND = "example (a b : ℕ) (h : a ≤ b) : a ≤ b + 1 := by exact?";
const SLEEP = "#eval IO.sleep 7000";
const HINT = /^first library search in this Lean session builds its index; editing this proof restarts it$/;

const out = { ok: true, why: [], browser: BROWSER, cases: {}, pageErrors: [], crashed: false };
const fail = (why) => { out.ok = false; out.why.push(why); };
let refused = null;
let browser;
try {
  browser = await launchBrowser({ headless: !has("--headed") });
} catch (e) {
  console.log(`search-hint: REFUSED the browser did not launch: ${String(e).split("\n")[0].slice(0, 160)}`);
  process.exit(3);
}
out.version = browser.version();
try {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.addInitScript((t) => { try { localStorage.setItem("qed64.buffer", t); } catch {} }, BASE);
  // In the page: Lean's last diagnostics, every status (page clock), every pill label (MutationObserver), and the race
  // trigger (replace [col, endCol) on `line` with `text` at the next `elaborating` status once armed).
  await context.addInitScript(() => {
    const g = globalThis;
    g.__statuses = []; g.__pill = []; g.__race = null;
    const hook = () => {
      const a = g.qed64?.api;
      const ed = g.qed64?.editor;
      const p = document.getElementById("ptext");
      if (!a || !ed || !p) return setTimeout(hook, 20);
      a.on("diagnostics", (d) => { if (d.origin === "lean") g.__d = d; });
      a.on("status", (s) => {
        g.__statuses.push({ t: performance.now(), phase: s.phase, version: s.version, session: s.session });
        const r = g.__race;
        if (r && !r.done && s.phase === "elaborating") {
          r.done = true;
          ed.executeEdits("search-hint-race", [{ range: { startLineNumber: r.line, startColumn: r.col, endLineNumber: r.line, endColumn: r.endCol }, text: r.text }]);
          r.at = performance.now();
          r.version = ed.getModel().getVersionId();
          r.olderVersion = s.version;
        }
      });
      const rec = () => g.__pill.push({ t: performance.now(), text: p.textContent ?? "" });
      rec();
      new MutationObserver(rec).observe(p, { childList: true, characterData: true, subtree: true });
    };
    hook();
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => { if (out.pageErrors.length < 10) out.pageErrors.push(String(e).split("\n")[0].slice(0, 160)); });
  page.on("crash", () => { out.crashed = true; });
  await page.goto(URL_, { waitUntil: "domcontentloaded" });
  if (!(await page.evaluate(() => globalThis.crossOriginIsolated === true).catch(() => false))) { refused = `${URL_} is not cross-origin isolated`; throw new Error(refused); }
  await page.waitForFunction(() => globalThis.qed64?.api?.settled && globalThis.qed64?.editor?.getModel?.(), null, { timeout: 120_000 });
  const settle = (ms) => page.evaluate((ms) => globalThis.qed64.api.settled({ timeoutMs: ms }).then((s) => s.phase, (e) => String(e?.message ?? e)), ms).catch((e) => String(e));
  const boot = await settle(600_000);
  if (boot !== "ready") { refused = `the page never reached ready (boot: ${boot})`; throw new Error(refused); }
  const now = () => page.evaluate(() => performance.now());
  const status = () => page.evaluate(() => { const s = globalThis.qed64.api.status(); return { phase: s.phase, session: s.session, version: s.version }; });
  const pillSince = (t) => page.evaluate((t) => globalThis.__pill.filter((p) => p.t >= t), t);
  const statusesSince = (t) => page.evaluate((t) => globalThis.__statuses.filter((s) => s.t >= t), t);
  const tryThis = () => page.evaluate(() => (globalThis.__d?.diagnostics ?? []).some((d) => d.range.start.line === 2 && /Try this/.test(d.message)));
  const setDoc = async (text) => { await page.evaluate((t) => globalThis.qed64.api.setDocument(t), text); return settle(SEARCH_MS); };
  const freshSession = async () => {
    const before = (await status()).session;
    await page.evaluate(() => globalThis.qed64.api.restart());
    await page.waitForFunction((b) => { const s = globalThis.qed64.api.status(); return s.session !== b && s.phase === "ready"; }, before, { timeout: 300_000, polling: 250 });
  };
  const typeAt = async (line, text, delay) => {
    await page.evaluate((l) => { const e = globalThis.qed64.editor; e.setPosition({ lineNumber: l, column: 1 }); e.focus(); }, line);
    await page.keyboard.type(text, { delay });
  };
  const waitTryThis = async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < SEARCH_MS) { if (await tryThis()) return true; await new Promise((r) => setTimeout(r, 250)); }
    return false;
  };
  // The 2026-11-13 condition in a status stream: a non-elaborating status for a version below the search's, after
  // the search was on screen, closing a stretch that was open.
  const raced = (statuses, onScreenAt, searchVersion) => {
    let open = false;
    for (const s of statuses) {
      if (s.phase === "elaborating") { if (s.version !== null && s.version >= searchVersion) return false; open = true; continue; }
      if (open && s.t >= onScreenAt && s.version !== null && s.version < searchVersion) return true;
      open = false;
    }
    return false;
  };
  // The pill's labels from `from` until Lean's answer: the hint's arrival, and whether it left early or stayed.
  const judge = (name, labels, from, answeredAt) => {
    const rel = labels.map((l) => [Math.round(l.t - from), l.text]);
    const hintAt = rel.find(([, l]) => HINT.test(l))?.[0] ?? null;
    const leftEarly = hintAt === null ? null : rel.find(([t, l]) => t > hintAt && !HINT.test(l) && t < answeredAt - from - 1000);
    const end = rel.at(-1)?.[1] ?? "";
    out.cases[name] = { ...out.cases[name], hintAtMs: hintAt, tryThisAtMs: Math.round(answeredAt - from), end, labels: rel.slice(0, 12) };
    if (hintAt === null) fail(`${name}: the pill never showed the hint (${JSON.stringify(rel.slice(0, 6))})`);
    else if (hintAt > HINT_MS) fail(`${name}: the hint came ${hintAt} ms after the search reached the screen (over ${HINT_MS})`);
    if (leftEarly) fail(`${name}: the pill left the hint at ${leftEarly[0]} ms for ${JSON.stringify(leftEarly[1])}, before Lean's answer`);
    if (HINT.test(end)) fail(`${name}: the pill still shows the hint after the search ended`);
  };

  if (CASES.includes("typed")) {
    await setDoc(BASE);
    await freshSession();
    await page.evaluate(() => { globalThis.__d = null; });
    const t0 = await now();
    await typeAt(3, SEARCH, 40);
    const onScreen = await now();
    const searchVersion = await page.evaluate(() => globalThis.qed64.editor.getModel().getVersionId());
    if (!(await waitTryThis())) fail(`typed: no "Try this" within ${SEARCH_MS} ms`);
    const answered = await now();
    await settle(SEARCH_MS);
    out.cases.typed = { raced: raced(await statusesSince(t0), onScreen, searchVersion) };
    judge("typed", await pillSince(onScreen), onScreen, answered);
  }

  if (CASES.includes("race")) {
    await setDoc(BASE);
    await freshSession();
    await page.evaluate(() => { globalThis.__d = null; });
    await typeAt(3, PRE + "exact", 40); // "...by exact": no search yet, and no sleep: its checks stay short
    if ((await settle(SEARCH_MS)) !== "ready") fail("race: the line without its \"?\" did not settle");
    const t0 = await now();
    // columns are 1-based: "exact" spans [PRE.length + 1, PRE.length + 6)
    await page.evaluate(([col, endCol, text]) => { globalThis.__race = { line: 3, col, endCol, text, done: false }; }, [PRE.length + 1, PRE.length + 1 + "exact".length, TAIL]);
    // a trailing newline: a short check of a version without the search; the listener writes the search as it starts
    await page.evaluate(() => { const ed = globalThis.qed64.editor; const m = ed.getModel(); const n = m.getLineCount(); ed.executeEdits("search-hint-race", [{ range: { startLineNumber: n, startColumn: m.getLineMaxColumn(n), endLineNumber: n, endColumn: m.getLineMaxColumn(n) }, text: "\n" }]); });
    await page.waitForFunction(() => globalThis.__race?.done === true, null, { timeout: 60_000, polling: 50 }).catch(() => {});
    const r = await page.evaluate(() => globalThis.__race);
    if (!r?.done) { refused = "race: no elaborating status came for the trailing newline"; throw new Error(refused); }
    if (!(await waitTryThis())) fail(`race: no "Try this" within ${SEARCH_MS} ms`);
    const answered = await now();
    await settle(SEARCH_MS);
    const line3 = await page.evaluate(() => globalThis.qed64.editor.getModel().getLineContent(3));
    const happened = raced(await statusesSince(t0), r.at, r.version);
    out.cases.race = { raced: happened, olderVersion: r.olderVersion, searchVersion: r.version, line3 };
    if (line3 !== SEARCH) { refused = `race: line 3 reads ${JSON.stringify(line3)}, not the search`; throw new Error(refused); }
    if (!happened) { refused = "race: Lean's ready for the older version did not arrive after the \"?\" this run, so nothing was tested (rerun)"; throw new Error(refused); }
    judge("race", await pillSince(r.at), r.at, answered);
  }

  if (CASES.includes("warm")) {
    const text = `import Mathlib\n\n${SEARCH}\n\n${SECOND}\n${SLEEP}\n`;
    const t0 = await now();
    await page.evaluate((t) => globalThis.qed64.api.setDocument(t), text);
    const end = await settle(SEARCH_MS);
    const st = await statusesSince(t0);
    const elab = st.find((s) => s.phase === "elaborating");
    const rdy = [...st].reverse().find((s) => s.phase === "ready");
    const stretch = elab && rdy ? Math.round(rdy.t - elab.t) : null;
    const shown = (await pillSince(t0)).filter((l) => HINT.test(l.text));
    out.cases.warm = { stretchMs: stretch, hint: shown.length > 0, end };
    if (end !== "ready") fail(`warm: the check ended ${end}, not ready`);
    if (stretch === null || stretch < 6000) fail(`warm: the check's elaborating stretch was ${stretch} ms, under the 6 s it needs to mean anything (did #eval IO.sleep run?)`);
    if (shown.length) fail(`warm: the pill showed the hint for a search whose index this session built (at ${Math.round(shown[0].t - t0)} ms)`);
  }
  const stats = await page.evaluate(() => globalThis.qed64.test?.stats?.() ?? null).catch(() => null);
  out.deaths = stats?.workerDeaths ?? null;
  if (out.deaths !== 0) fail(`worker deaths: ${out.deaths}`);
  if (out.crashed) fail("renderer crashed");
} catch (e) {
  if (!refused) fail(`harness: ${String(e).slice(0, 200)}`);
} finally {
  await browser.close().catch(() => {});
}
// A product failure outranks a refusal that came after it (a failed `typed`, then a `race` that could not race).
if (refused && out.ok) { console.log(`RESULT search-hint :: ${JSON.stringify({ ...out, refused })}`); console.log(`search-hint: REFUSED ${refused} (${out.browser} ${out.version})`); process.exit(3); }
if (refused) out.why.push(`then refused: ${refused}`);
console.log(`RESULT search-hint :: ${JSON.stringify(out)}`);
const brief = Object.entries(out.cases).map(([k, v]) => (k === "warm" ? `warm ${v.stretchMs} ms, no hint ${!v.hint}` : `${k} hint at ${v.hintAtMs} ms, Try this at ${v.tryThisAtMs} ms${v.raced ? ", raced" : ""}`)).join("; ");
console.log(out.ok ? `search-hint: PASS ${brief} (${out.browser} ${out.version})` : `search-hint: FAIL ${out.why.join("; ")} (${out.browser} ${out.version})`);
process.exit(out.ok ? 0 : 1);
