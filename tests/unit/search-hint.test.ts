// The "first library search" hint (frontend/src/search-hint.ts, HARDENING #88): which tactics count (per family, and
// only in code, not in comments or strings); the per-session warm-index tracking with a fake clock; the race found on
// the live site on 2026-11-13 (Lean finished the version typed before the final "?" a few milliseconds after the "?"
// landed, the page read "exact?" on screen and counted the index as built, and the real search ran a minute with no
// hint), replayed from the recorded trace and from a seeded model of a lagging worker; and the feed on the real relay.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  SEARCH_HINT_AFTER_MS, codeOnly, createSearchHint, feedSearchHint, searchFamilies, searchHintText, searchesIn,
} from "../../frontend/src/search-hint";
import { LspRelay, type RelaySession, type RestartOptions } from "../../lib/lsp-relay";
import { tapRelay, type LspMessage } from "../../frontend/src/relay-taps";
import type { JsonRpcMessage, WorkerStatus } from "../../lib/client";

// One text for every family since the mimalloc runtime (HARDENING #93): no duration.
const HINT = /^first library search in this Lean session — building its index; editing this proof restarts it$/;
const SEARCH = "example (a b : ℕ) : a + b = b + a := by exact?";

describe("searchFamilies", () => {
  it.each([
    ["example : 1 + 1 = 2 := by exact?", ["exact"]],
    ["  apply?", ["exact"]],
    ["exact?%", ["exact"]],
    ["  try?", ["exact"]],
    ["  try? +harder", ["exact"]],
    ["example : p := by\n  hint", ["exact"]],
    ["example : p := by hint", ["exact"]],
    ["  · observe h : 1 + 1 = 2", ["exact"]],
    ["  observe? h : 1 + 1 = 2", ["exact"]],
    ["  constructor <;> hint", ["exact"]],
    ["  (hint)", ["exact"]],
    ["  rw? at h", ["rw"]],
    ["  rw??", ["rwq"]],
    ["  rw?\n  rw??", ["rw", "rwq"]],
    ["  exact?\n  rw?", ["exact", "rw"]],
    // in code, next to comments and literals
    ["example : True := by exact? -- the search", ["exact"]],
    ["/- a comment -/ example : True := by exact?", ["exact"]],
    ["example (h' : p) : p := by exact?", ["exact"]],
    ["example : '\"'.isAlpha = false := by exact?", ["exact"]],
    ["example : \"a\\\"b\".length = 3 := by exact?", ["exact"]],
    ["example : ('-' : Char) = '-' := by exact?", ["exact"]],
    ["#eval r#\"a\"b\"#\nexample : True := by exact?", ["exact"]], // a raw string with an inner quote
    ["#eval r\"C:\\\"\nexample : True := by exact?", ["exact"]], // a raw string has no escapes: its \\ is plain
    ["theorem «a -- b» : 1 = 1 := by exact?", ["exact"]], // a «…» name may hold -- or "
    ["theorem «say \"hi\"» : 1 = 1 := by exact?", ["exact"]],
    // Lean reports an unterminated string at its quote and goes on with the commands after it
    ["#eval \"not closed\nexample : True := by exact?", ["exact"]],
  ])("%j names %j", (text, families) => {
    expect(searchFamilies(text)).toEqual(families);
  });
  it.each([
    "theorem hint_foo : True := trivial",
    "def observer := 1",
    "#check Foo.hint",
    "-- hint: try simp",
    "-- a hint for later",
    "  exact h",
    "  try simp",
    "  rw [h]",
    "",
    // only in comments or strings (2026-11-14)
    "-- try exact? here",
    "  simp -- or apply?",
    "/- exact? -/",
    "/-- Use `exact?` to find the lemma. -/\ntheorem t : True := trivial",
    "/-! ## Searching with rw? and rw?? -/",
    "/- outer /- inner -/ still a comment: exact? -/",
    "#eval \"exact?\"",
    "#eval \"say \\\"apply?\\\" twice\"",
    // an unterminated comment runs to the end, as in Lean, which never checks the code after it
    "/- not closed\nexample : True := by exact?",
    // the editor's auto-closed `/-` is `/--/`: an open doc comment for Lean (its body starts at the third character)
    "/--/\nexample : True := by exact?",
    "example : p := by\n  /--/\n  exact?",
    "/-/ still a comment: exact? -/",
  ])("%j names none", (text) => {
    expect(searchFamilies(text)).toEqual([]);
  });
});

describe("searchesIn", () => {
  it("gives each search's family and 0-based line, code only", () => {
    expect(searchesIn("import Mathlib\n-- exact?\nexample : True := by exact?\n\nexample : a = b := by\n  rw?\n  rw??")).toEqual([
      { family: "exact", line: 2 }, { family: "rw", line: 5 }, { family: "rwq", line: 6 },
    ]);
  });
});

describe("codeOnly", () => {
  it("keeps every line and column: only characters inside comments and literals turn into spaces", () => {
    const text = "a -- c ?\n/- x\n /- y -/ z -/ b \"s\\\"t\" 'c' h' d\n--";
    const code = codeOnly(text);
    expect(code.length).toBe(text.length);
    expect([...code].map((c, i) => (c === "\n") === (text[i] === "\n"))).not.toContain(false);
    expect(code.split("\n").map((l) => l.trimEnd())).toEqual(["a", "", `${" ".repeat(14)}b${" ".repeat(12)}h' d`, ""]);
  });
  it("leaves text without comments or literals as it is", () => {
    expect(codeOnly(SEARCH)).toBe(SEARCH);
  });
});

describe("searchHintText", () => {
  it("says the same words, with no duration, for every cold family", () => {
    expect(searchHintText(["exact"])).toMatch(HINT);
    expect(searchHintText(["rw", "rwq"])).toBe(searchHintText(["exact"]));
    expect(searchHintText(["rwq"])).toBe(searchHintText(["exact"]));
    expect(searchHintText(["exact"])).not.toMatch(/minute|second/);
  });
});

describe("createSearchHint", () => {
  // `doc` is a version the relay received, `st` a page status (the version the worker last received).
  const setup = () => {
    let t = 0;
    const h = createSearchHint(() => t);
    return {
      h,
      at: (ms: number) => { t = ms; },
      doc: (version: number, text: string) => h.document(version, text),
      st: (phase: string, version: number | null, session = "s1") => h.status({ session, phase, version }),
    };
  };

  it("hints once per stretch after the delay, and not again once Lean finished a version that names the family", () => {
    const { h, at, doc, st } = setup();
    doc(1, SEARCH);
    st("elaborating", 1);
    at(SEARCH_HINT_AFTER_MS - 1);
    expect(h.tick(SEARCH)).toBeNull();
    at(SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
    expect(h.tick(SEARCH)).toBeNull(); // once per stretch
    expect(h.shown).toMatch(HINT);
    st("ready", 1);
    expect(h.shown).toBeNull();
    const more = `${SEARCH}\nexample : 3 = 3 := by apply?`;
    doc(2, more);
    st("elaborating", 2);
    at(10 * SEARCH_HINT_AFTER_MS);
    expect(h.tick(more)).toBeNull(); // the exact? family shares one index
  });

  it("does not count a search Lean has not finished: a late ready for the version before the \"?\" (2026-11-13)", () => {
    const { h, at, doc, st } = setup();
    const typed = SEARCH.slice(0, -1); // "…by exact"
    doc(7, typed);
    st("elaborating", 7);
    doc(8, SEARCH); // the "?" lands
    at(30);
    st("ready", 7); // …and Lean then finishes the version before it
    st("elaborating", 8); // the search starts
    at(30 + SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
  });

  it("counts the search when Lean finishes its version even if the text changed first (an [apply] click)", () => {
    const { h, at, doc, st } = setup();
    doc(1, SEARCH);
    st("elaborating", 1);
    const applied = SEARCH.replace("exact?", "exact Nat.add_comm a b");
    doc(2, applied); // the suggestion replaced the search before Lean's ready for version 1 arrived
    st("ready", 1);
    at(1000);
    const again = `${applied}\n${SEARCH}`;
    doc(3, again);
    st("elaborating", 3);
    at(1000 + 10 * SEARCH_HINT_AFTER_MS);
    expect(h.tick(again)).toBeNull();
  });

  it("does not count a search deleted before its version was finished", () => {
    const { h, at, doc, st } = setup();
    doc(1, SEARCH);
    st("elaborating", 1);
    doc(2, "example : True := trivial");
    st("elaborating", 2);
    st("ready", 2);
    at(1000);
    doc(3, SEARCH);
    st("elaborating", 3);
    at(1000 + SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
  });

  it("counts only `ready`: a refused header, a death or a reboot ends the stretch without a search", () => {
    for (const phase of ["headerRefused", "dead", "halted", "booting", "starting"]) {
      const { h, at, doc, st } = setup();
      doc(1, SEARCH);
      st("elaborating", 1);
      st(phase, 1);
      at(1000);
      st("elaborating", 1);
      at(1000 + SEARCH_HINT_AFTER_MS);
      expect(h.tick(SEARCH), phase).toMatch(HINT);
    }
  });

  it("counts nothing for a version it was never given, or for a status without a version", () => {
    const { h, at, doc, st } = setup();
    st("elaborating", 5);
    st("ready", 5); // version 5 was never fed
    st("elaborating", null);
    st("ready", null);
    doc(6, SEARCH);
    at(100);
    st("elaborating", 6);
    at(100 + SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
  });

  it("forgets the versions older than the worker's: versions only grow", () => {
    const { h, at, doc, st } = setup();
    doc(1, SEARCH);
    doc(2, "example : True := trivial");
    st("elaborating", 2); // version 1 can no longer be reported
    st("ready", 1); // so a stray ready for it counts nothing
    at(100);
    doc(3, SEARCH);
    st("elaborating", 3);
    at(100 + SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
  });

  it("counts a search once Lean's progress on its version is past its line, even when an [apply] follows at once", () => {
    // The search on line 2, slow commands after it: Lean publishes "Try this" and goes on; the visitor clicks [apply]
    // and the worker gets version 2 before it ever reports version 1 ready.
    const { h, at, doc, st } = setup();
    const withTail = `import Mathlib\n\n${SEARCH}\n#eval IO.sleep 20000\n`;
    doc(1, withTail);
    st("elaborating", 1);
    h.progress(1, [{ line: 2 }]); // still on the search's command
    h.progress(1, [{ line: 3 }]); // past it: the search ran
    doc(2, withTail.replace("exact?", "exact Nat.add_comm a b"));
    st("elaborating", 2);
    st("ready", 2);
    at(1000);
    doc(3, `${withTail}example (a b : ℕ) (h : a ≤ b) : a ≤ b + 1 := by exact?\n`);
    st("elaborating", 3);
    at(1000 + 10 * SEARCH_HINT_AFTER_MS);
    expect(h.tick(`${withTail}example : 2 = 2 := by exact?`)).toBeNull();
  });

  it("does not count a search whose line Lean's progress never passed, nor one under a fatal-error range", () => {
    for (const ranges of [[{ line: 2 }], [{ line: 0, kind: 2 }], [{ line: 9, kind: 1 }, { line: 0, kind: 2 }]]) {
      const { h, at, doc, st } = setup();
      const text = `import Mathlib\n\n${SEARCH}\n`;
      doc(1, text);
      st("elaborating", 1);
      h.progress(1, ranges);
      at(SEARCH_HINT_AFTER_MS);
      expect(h.tick(text), JSON.stringify(ranges)).toMatch(HINT);
    }
  });

  it("counts every search of a version whose progress is done, and none of a version it was never given", () => {
    const { h, at, doc, st } = setup();
    h.progress(4, []); // never fed: nothing
    const text = `import Mathlib\n\n${SEARCH}\n`;
    doc(5, text);
    st("elaborating", 5);
    at(SEARCH_HINT_AFTER_MS);
    expect(h.tick(text)).toMatch(HINT);
    h.progress(5, []); // done
    expect(h.tick(text)).toBeNull();
    expect(h.shown).toBeNull(); // and the hint is down
  });

  it("takes the hint down once no cold search is on screen: the search ran, or the visitor removed it", () => {
    const { h, at, doc, st } = setup();
    const text = `import Mathlib\n\n${SEARCH}\n#eval IO.sleep 20000\n`;
    doc(1, text);
    st("elaborating", 1);
    at(SEARCH_HINT_AFTER_MS);
    expect(h.tick(text)).toMatch(HINT);
    expect(h.tick(text)).toBeNull();
    expect(h.shown).toMatch(HINT); // still up: the search is still on screen and cold
    const removed = text.replace("exact?", "simp");
    expect(h.tick(removed)).toBeNull();
    expect(h.shown).toBeNull(); // down while Lean still checks the rest
    expect(h.tick(removed)).toBeNull(); // and not up again in this stretch without a cold search
  });

  it("hints for a first rw? after an exact? warmed its own index", () => {
    const { h, at, doc, st } = setup();
    doc(1, "by exact?");
    st("elaborating", 1);
    st("ready", 1);
    at(1000);
    const both = "by exact?\nexample : a = b := by rw?";
    doc(2, both);
    st("elaborating", 2);
    at(1000 + SEARCH_HINT_AFTER_MS);
    expect(h.tick(both)).toMatch(HINT);
  });

  it("gives rw?? alone the same words", () => {
    const { h, at, doc, st } = setup();
    doc(1, "  rw??");
    st("elaborating", 1);
    at(SEARCH_HINT_AFTER_MS);
    expect(h.tick("  rw??")).toMatch(HINT);
  });

  it("forgets warm indexes on a new session", () => {
    const { h, at, doc, st } = setup();
    doc(1, "by exact?");
    st("elaborating", 1);
    st("ready", 1);
    st("elaborating", 1, "s2");
    at(SEARCH_HINT_AFTER_MS);
    expect(h.tick("by exact?")).toMatch(HINT);
  });

  it("stays quiet without a search, and for a search only in a comment", () => {
    const { h, at, doc, st } = setup();
    const commented = "-- try exact? later\nexample : 1 = 1 := rfl";
    doc(1, commented);
    st("elaborating", 1);
    at(10 * SEARCH_HINT_AFTER_MS);
    expect(h.tick("example : 1 = 1 := rfl")).toBeNull();
    expect(h.tick(commented)).toBeNull();
    st("ready", 1); // and the comment warmed nothing
    doc(2, SEARCH);
    st("elaborating", 2);
    at(20 * SEARCH_HINT_AFTER_MS);
    expect(h.tick(SEARCH)).toMatch(HINT);
  });
});

// ---- The live recording of 2026-11-13 (tests/fixtures/search-hint-trace-2026-11-13.json) ----

type TraceEvent = { t: number; ev: "edit" | "status"; version: number | null; line3: string; phase?: string; session?: string };
const root = path.resolve(__dirname, "../..");
const fx = JSON.parse(fs.readFileSync(path.join(root, "tests/fixtures/search-hint-trace-2026-11-13.json"), "utf8")) as {
  template: string; searchVersion: { typed: number; pasted: number }; typed: TraceEvent[]; pasted: TraceEvent[];
};
const docOf = (line3: string) => fx.template.replace("{line3}", line3);

/** Run `events` as the page does: an edit is a version the relay received (feedSearchHint), a status goes to `status`,
 * and the page's 1 s timer ticks with the text on screen, the first tick at `phase` ms. Returns the tick times that
 * showed the hint. */
function replay(events: TraceEvent[], phase: number) {
  let now = 0;
  const h = createSearchHint(() => now);
  let screen = docOf("");
  const shows: number[] = [];
  const end = Math.max(...events.map((e) => e.t)) + 5000;
  const ticks = Array.from({ length: Math.ceil((end - phase) / 1000) }, (_, k) => phase + 1000 * k);
  const all = [...events.map((e) => ({ ...e, tick: false })), ...ticks.map((t) => ({ t, tick: true }) as const)]
    .sort((a, b) => a.t - b.t || Number(a.tick) - Number(b.tick));
  for (const e of all) {
    now = e.t;
    if (e.tick) { if (h.tick(screen)) shows.push(now); continue; }
    const ev = e as TraceEvent;
    if (ev.ev === "edit") { screen = docOf(ev.line3); h.document(ev.version!, screen); }
    else h.status({ session: ev.session!, phase: ev.phase!, version: ev.version });
  }
  return shows;
}
const PHASES = Array.from({ length: 20 }, (_, i) => 50 * i);
const searchStart = (events: TraceEvent[], v: number) => events.find((e) => e.ev === "status" && e.phase === "elaborating" && e.version === v)!.t;

describe("the live recording of 2026-11-13", () => {
  it("is the visitor typing the search, then pasting it into a new session", () => {
    const typedEdits = fx.typed.filter((e) => e.ev === "edit");
    expect(typedEdits.at(-1)!.line3).toBe(SEARCH);
    expect(typedEdits.at(-1)!.version).toBe(fx.searchVersion.typed);
    expect(fx.typed.at(-1)).toMatchObject({ ev: "status", phase: "ready", version: fx.searchVersion.typed });
    expect(fx.pasted.map((e) => [e.ev, e.phase ?? null, e.version])).toEqual([["edit", null, 50], ["status", "elaborating", 50], ["status", "ready", 50]]);
  });

  it("shows the hint 3-4 s after the search starts, typed or pasted, whatever the page's tick phase", () => {
    for (const [name, events, v] of [["typed", fx.typed, fx.searchVersion.typed], ["pasted", fx.pasted, fx.searchVersion.pasted]] as const) {
      const start = searchStart(events, v);
      for (const p of PHASES) {
        const shows = replay(events, p);
        expect(shows, `${name}, tick phase ${p}`).toHaveLength(1);
        expect(shows[0]! - start, `${name}, tick phase ${p}`).toBeGreaterThanOrEqual(SEARCH_HINT_AFTER_MS);
        expect(shows[0]! - start, `${name}, tick phase ${p}`).toBeLessThan(SEARCH_HINT_AFTER_MS + 1000);
      }
    }
  });

  it("still shows it when Lean's ready for the version before the \"?\" arrives 1-206 ms after the \"?\" (as in the failing run)", () => {
    const v = fx.searchVersion.typed;
    const searchEdit = fx.typed.find((e) => e.ev === "edit" && e.version === v)!;
    const start = searchStart(fx.typed, v);
    const lastBefore = fx.typed.filter((e) => e.ev === "status" && e.t < searchEdit.t).at(-1)!;
    expect(lastBefore).toMatchObject({ phase: "ready" }); // the recorded run: Lean finished the older version in time
    const older = lastBefore.version!;
    expect(older).toBeLessThan(v);
    for (const d of [1, 30, 100, start - searchEdit.t - 1]) {
      // Lean's ready(s) for the older version move to `d` ms after the "?" landed: its stretch is still open then
      const late = fx.typed.filter((e) => !(e.ev === "status" && e.phase === "ready" && e.version === older));
      late.push({ ...lastBefore, t: searchEdit.t + d, line3: SEARCH });
      late.sort((a, b) => a.t - b.t);
      for (const p of PHASES) {
        const shows = replay(late, p);
        expect(shows, `ready ${d} ms after the "?", tick phase ${p}`).toHaveLength(1);
        expect(shows[0]! - start, `ready ${d} ms after the "?", tick phase ${p}`).toBeLessThan(SEARCH_HINT_AFTER_MS + 1000);
      }
    }
  });
});

// ---- A seeded model of a lagging worker (the race in every timing the model can produce) ----

/** mulberry32: a tiny seeded generator, so a failure names its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One visitor typing SEARCH a character at a time into an empty document; the relay records each version a little
 * later; a worker receives the newest recorded version after a hold (skipping versions overtaken meanwhile),
 * elaborates it (the cold search 60 s, a warm one 1 s, anything else 10-300 ms; abandoned when a newer version
 * arrives) and reports `elaborating`/`ready` through a FIFO channel with a random delay, so a ready can land after later
 * keystrokes. After the first search is done, a second (warm) one in a 5 s check of other content. The page:
 * `document` when the relay records a version, `status` on delivery, `tick` every 1000 ms at a random phase with the
 * text on screen. `race` says whether the seed produced the 2026-11-13 condition: a ready for an older version
 * delivered after the search was typed, closing a stretch that was open, before the search's own elaborating. */
function simulate(seed: number) {
  const r = rng(seed);
  const between = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const doc = (n: number) => `import Mathlib\n\n${SEARCH.slice(0, n)}\n`;
  type Ev = { t: number; kind: "doc" | "status" | "tick" | "probe"; v?: number; text?: string; phase?: string };
  const events: Ev[] = [];
  const typed: { v: number; t: number; text: string; rec: number; at: number }[] = [];
  let t = 1000, rec = 0, fwd = 0;
  for (let n = 1; n <= SEARCH.length; n++) {
    t += between(15, 160);
    rec = Math.max(rec, t + between(0, 30)); // the relay records it
    fwd = Math.max(fwd, rec + between(0, 400)); // the worker receives it (held, in order)
    typed.push({ v: n + 1, t, text: doc(n), rec, at: fwd });
  }
  for (const x of typed) events.push({ t: x.rec, kind: "doc", v: x.v, text: x.text });
  const searchV = typed.at(-1)!.v; // only the last version names the search: "?" is the last key
  let sent = 0;
  const report = (at: number, phase: string, v: number) => { sent = Math.max(sent, at + between(0, 400)); events.push({ t: sent, kind: "status", phase, v }); return sent; };
  let searchElaboratingAt = -1, searchReadyAt = -1;
  for (let i = 0; i < typed.length; i++) {
    const x = typed[i]!;
    const next = typed.slice(i + 1).find((y) => y.at > x.at);
    if (typed.slice(i + 1).some((y) => y.at === x.at)) continue; // overtaken before the worker looked
    const e = report(x.at, "elaborating", x.v);
    if (x.v === searchV) {
      searchElaboratingAt = e;
      searchReadyAt = report(x.at + 60000, "ready", x.v);
      break;
    }
    const done = x.at + between(10, 300);
    if (next && next.at < done) continue; // abandoned
    report(done, "ready", x.v);
    if (r() < 0.3) report(done + between(0, 50), "ready", x.v); // a repeated status
  }
  const v2 = searchV + 1, t2 = searchReadyAt + 500, text2 = `${doc(SEARCH.length)}example : 2 = 2 := by exact?\n`;
  events.push({ t: t2, kind: "doc", v: v2, text: text2 });
  report(t2 + 50, "elaborating", v2);
  report(t2 + 5000, "ready", v2);
  const phase = between(0, 999);
  for (let k = phase; k < t2 + 7000; k += 1000) events.push({ t: k, kind: "tick" });
  events.push({ t: searchElaboratingAt + SEARCH_HINT_AFTER_MS + 1000, kind: "probe" });
  const order = { doc: 0, status: 1, tick: 2, probe: 3 };
  events.sort((a, b) => a.t - b.t || order[a.kind] - order[b.kind]);
  // the witness, from the delivered statuses alone
  const searchTypedAt = typed.at(-1)!.t;
  let open = false, race = false;
  for (const e of events) {
    if (e.kind !== "status") continue;
    if (e.phase === "elaborating") { if (e.v === searchV) break; open = true; continue; }
    if (open && e.t >= searchTypedAt) race = true;
    open = false;
  }
  // the page
  let now = 0, screen = doc(0), shownAt4s: string | null = null;
  const edits = [...typed.map((x) => ({ t: x.t, text: x.text })), { t: t2, text: text2 }];
  let nextEdit = 0;
  const h = createSearchHint(() => now);
  const shownWarm: number[] = [];
  for (const e of events) {
    now = e.t;
    while (nextEdit < edits.length && edits[nextEdit]!.t <= now) screen = edits[nextEdit++]!.text;
    if (e.kind === "doc") h.document(e.v!, e.text!);
    else if (e.kind === "status") h.status({ session: "s1", phase: e.phase!, version: e.v! });
    else if (e.kind === "tick") { if (h.tick(screen) && now >= t2) shownWarm.push(now); }
    else shownAt4s = h.shown;
  }
  return { race, shownAt4s, shownWarm };
}

// How many of the 400 seeds produce the race: 361 when the model was written (2026-11-14); the floor leaves room to
// retune the model without letting it stop racing.
const RACE_SEEDS_AT_LEAST = 200;

describe("a lagging worker (seeded model)", () => {
  const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);
  it("shows the hint 4 s into the cold search and never for the warm one, in every seed", () => {
    for (const seed of SEEDS) {
      const s = simulate(seed);
      expect(s.shownAt4s, `seed ${seed}: the pill 4 s into the cold search`).toMatch(HINT);
      expect(s.shownWarm, `seed ${seed}: the warm search`).toEqual([]);
    }
  });
  it("produces the race it guards against in many seeds (a model that never raced would test nothing)", () => {
    expect(SEEDS.filter((seed) => simulate(seed).race).length).toBeGreaterThanOrEqual(RACE_SEEDS_AT_LEAST);
  });
});

// ---- The feed on the real relay ----

let seq = 0;
class Session implements RelaySession {
  readonly id = `s${(seq += 1)}`;
  onLsp: (m: JsonRpcMessage) => void = () => {};
  onStatus: (s: WorkerStatus) => void = () => {};
  onDied: (code: number | null, reason: string, message: string, cause?: unknown) => void = () => {};
  constructor(readonly opts?: RestartOptions) {}
  start() { return Promise.resolve(); }
  arm() { return Promise.resolve(); }
  lsp(_m: JsonRpcMessage) {}
  dispose() {}
  terminate() {}
  /** A frame from Lean (the worker) to the client. */
  answer(m: JsonRpcMessage) { this.onLsp(m); }
}

describe("feedSearchHint on the real relay", () => {
  let relay: LspRelay;
  let sessions: Session[];
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
  beforeEach(async () => {
    sessions = [];
    relay = new LspRelay(() => { const s = new Session(); sessions.push(s); return s; }, { status() {} }, () => Promise.resolve());
    await flush();
  });
  afterEach(() => { relay.clientPort.close(); relay.unload(); });

  it("gives the hint each version the client sends, with the relay's full text, and Lean's progress, and nothing else", async () => {
    const docs: [number, string][] = [];
    const progress: [number, unknown][] = [];
    const taps = tapRelay(relay);
    const off = feedSearchHint(taps, relay, { document: (v, text) => docs.push([v, text]), progress: (v, ranges) => progress.push([v, ranges]) });
    const send = (m: LspMessage) => relay.clientPort.postMessage(m);
    const uri = "file:///p.lean";
    send({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "lean4", version: 1, text: "import Mathlib\n" } } });
    send({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: `import Mathlib\n${SEARCH}\n` }] } });
    send({ jsonrpc: "2.0", id: 9, method: "textDocument/hover", params: { textDocument: { uri }, position: { line: 1, character: 3 } } });
    await flush();
    const range = (line: number) => ({ start: { line, character: 0 }, end: { line: line + 1, character: 0 } });
    sessions.at(-1)!.answer({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri, version: 2 }, processing: [{ range: range(1), kind: 1 }] } });
    sessions.at(-1)!.answer({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri, version: 2 }, processing: [{ range: range(0), kind: 2 }, { range: range(4) }] } });
    sessions.at(-1)!.answer({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri, version: 2 }, processing: [] } });
    sessions.at(-1)!.answer({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, version: 2, diagnostics: [] } });
    await flush();
    expect(docs).toEqual([[1, "import Mathlib\n"], [2, `import Mathlib\n${SEARCH}\n`]]);
    expect(progress).toEqual([[2, [{ line: 1, kind: 1 }]], [2, [{ line: 0, kind: 2 }, { line: 4 }]], [2, []]]);
    off();
    send({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version: 3 }, contentChanges: [{ text: "x" }] } });
    sessions.at(-1)!.answer({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri, version: 3 }, processing: [] } });
    await flush();
    expect(docs).toHaveLength(2);
    expect(progress).toHaveLength(3);
  });
});
