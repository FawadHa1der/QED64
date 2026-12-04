// The stock page's library choice, as pure functions (frontend/src/library-choice.ts; HARDENING #100, part 2): the
// records and their lenient readers, where a choice applies, the load-time decision, the marker verdicts, the eviction
// and short-reservation triggers, and every word of the chip, dialog, note and boot card. Import-free and DOM-free,
// so it runs under node as the adopt step's Node import does.
import { describe, expect, it } from "vitest";
import {
  OPT_IN_PAGE, aboutMemory, aboutSize, bootCopy, carryRecord, chipWords, choiceRecord, decideLibrary, dialogModel, downloadLabel, evictionReload,
  firstVisitBytes, firstVisitSize, haltedLabel, labelOf, libraryAllowed, markerRecord, markerVerdict, mathlibLink, noteActions, noteText, othersHolding, outcomeText,
  parseCarry, parseChoice, parseMarker, parseRegions, progressText, provenanceTail, refusedLabel, removeLabel, shortName, shortReservation, shortSize,
  warningLines, NO_SWITCH, REFUSED_PREFIX, type DialogInput, type LoadFacts, type NoteKind, type OptInState,
} from "../../frontend/src/library-choice";
import { failureCauseOf } from "../../lib/failure";

const GiB = 1073741824;
const D = "sha256:" + "f7".repeat(32);
const OLD = "sha256:" + "0a".repeat(32);
const NB = " ";
const FULL = { name: "full", digest: D, bytes: 2156246605, transfer: 663539796, label: "All of Mathlib (experimental)", initialBytes: 3758096384, maximumBytes: 8589934592 };
const CURATED = { name: "mathlib", bytes: 1085939965, transfer: 316330801 };
const BASE: LoadFacts = { allowed: true, choice: { name: "full", crashed: false }, chosen: FULL, region: "complete", writing: null, regions: {}, crashed: [], elsewhere: [], here: false };
const NONE = { active: null, note: null, choice: undefined, record: null };

describe("1. records", () => {
  it("parseChoice / choiceRecord: lenient, anything malformed is no choice", () => {
    expect(parseChoice('{"name":"full"}')).toEqual({ name: "full", crashed: false });
    expect(parseChoice('{"name":"full","crashed":true}')).toEqual({ name: "full", crashed: true });
    for (const raw of [null, "{", '"full"', "[]", "{}", '{"name":""}', '{"name":"../x"}', JSON.stringify({ name: "a".repeat(65) })]) {
      expect(parseChoice(raw), String(raw)).toBeNull();
    }
    expect(choiceRecord({ name: "full", crashed: false })).toBe('{"name":"full"}');
    expect(choiceRecord({ name: "full", crashed: true })).toBe('{"name":"full","crashed":true}');
    for (const c of [{ name: "full", crashed: false }, { name: "full", crashed: true }]) expect(parseChoice(choiceRecord(c))).toEqual(c);
  });
  it("parseRegions: names and digests only, at most 16", () => {
    expect(parseRegions(JSON.stringify({ full: D, old: null, bad: "x", "../e": D }))).toEqual({ full: D, old: null });
    expect(parseRegions("[1]")).toEqual({});
    expect(parseRegions(null)).toEqual({});
    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`n${i}`, D]));
    expect(Object.keys(parseRegions(JSON.stringify(twenty)))).toEqual(Array.from({ length: 16 }, (_, i) => `n${i}`));
  });
  it("parseMarker / markerRecord", () => {
    expect(parseMarker("abcdef12", JSON.stringify({ name: "full", digest: D }))).toEqual({ tab: "abcdef12", name: "full", digest: D });
    expect(parseMarker("abcdef12", JSON.stringify({ name: "full", digest: D, x: 1 }))).toEqual({ tab: "abcdef12", name: "full", digest: D });
    expect(parseMarker("short", JSON.stringify({ name: "full", digest: D }))).toBeNull();
    expect(parseMarker("abcdef12", JSON.stringify({ name: "../x", digest: D }))).toBeNull();
    expect(parseMarker("abcdef12", "x")).toBeNull();
    expect(parseMarker("abcdef12", JSON.stringify({ name: "full", digest: "sha256:zz" }))).toEqual({ tab: "abcdef12", name: "full", digest: null });
    expect(markerRecord({ name: "full", digest: D })).toBe(JSON.stringify({ name: "full", digest: D }));
  });
  it("parseCarry / carryRecord", () => {
    expect(parseCarry(carryRecord("t", false))).toEqual({ text: "t", persist: false });
    expect(parseCarry(carryRecord("t", true))).toEqual({ text: "t", persist: true });
    expect(parseCarry('{"text":1}')).toBeNull();
  });
});

describe("2. libraryAllowed", () => {
  it("only on the plain page's served, paired index, without ?runtime=", () => {
    expect(libraryAllowed("", true, false)).toBe(true);
    expect(libraryAllowed("?embed=1", true, true)).toBe(false);
    expect(libraryAllowed("?runtime=wasm64-0123456789abcdef", true, false)).toBe(false);
    expect(libraryAllowed("?runtime=", true, false)).toBe(true);
    expect(libraryAllowed("", false, false)).toBe(false);
  });
});

describe("3. decideLibrary", () => {
  const decide = (over: Partial<LoadFacts>) => decideLibrary({ ...BASE, ...over });
  it("1-2. nothing applies: not allowed, or no stored choice", () => {
    expect(decide({ allowed: false })).toEqual(NONE);
    expect(decide({ choice: null })).toEqual(NONE);
  });
  it("3-4. a stale choice, a window without storage: curated, the choice forgotten", () => {
    expect(decide({ chosen: null })).toEqual({ ...NONE, note: "withdrawn", choice: null });
    expect(decide({ region: null })).toEqual({ ...NONE, note: "noStorage", choice: null });
  });
  it("5-9. the region is gone here (absent)", () => {
    expect(decide({ region: "absent", writing: true })).toEqual({ ...NONE, note: "downloadingElsewhere" });
    expect(decide({ region: "absent", writing: false })).toEqual({ ...NONE, note: "notStored", choice: null });
    expect(decide({ region: "absent", regions: { full: D } })).toEqual({ ...NONE, note: "notStored", choice: null });
    expect(decide({ region: "absent", regions: { full: null } })).toEqual({ ...NONE, note: "notStored", choice: null });
    expect(decide({ region: "absent", regions: { full: OLD } })).toEqual({ ...NONE, note: "updated", choice: null });
    expect(decide({ region: "absent", crashed: ["full"] })).toEqual({ ...NONE, note: "notStored", choice: null }); // region rules first
  });
  it("10. a complete region boots it, and records a digest the record lacks", () => {
    expect(decide({})).toEqual({ ...NONE, active: "full", record: D });
    expect(decide({ regions: { full: D } })).toEqual({ ...NONE, active: "full", record: null });
  });
  it("11-13. crashes: a stored crash keeps the choice; a fresh one marks it; another entry's crash is not this one's", () => {
    expect(decide({ choice: { name: "full", crashed: true } })).toEqual({ ...NONE, note: "crashed", record: D });
    expect(decide({ crashed: ["full"] })).toEqual({ ...NONE, note: "crashed", choice: { name: "full", crashed: true }, record: D });
    expect(decide({ crashed: ["other"] }).active).toBe("full");
  });
  it("14-15. another tab holds it: curated with otherTab, unless this reload follows Use it here too; a crash still wins", () => {
    expect(decide({ elsewhere: ["full"] })).toEqual({ ...NONE, note: "otherTab", record: D });
    expect(decide({ elsewhere: ["full"], here: true }).active).toBe("full");
    expect(decide({ crashed: ["full"], elsewhere: ["full"], here: true }).note).toBe("crashed");
  });
  it("16. an entry without a digest against a recorded one reads as updated", () => {
    const { digest: _d, ...noDigest } = FULL;
    expect(decide({ chosen: noDigest, region: "absent", regions: { full: D } })).toEqual({ ...NONE, note: "updated", choice: null });
  });
  it("17. a gone region gives its own note while another tab runs the library (a re-bake: that tab runs the old digest's region); the choice stays while it does", () => {
    expect(decide({ region: "absent", elsewhere: ["full"] })).toEqual({ ...NONE, note: "notStored" });
    expect(decide({ region: "absent", elsewhere: ["full"], regions: { full: OLD } })).toEqual({ ...NONE, note: "updated" });
    expect(decide({ region: "absent", elsewhere: ["full"], here: true })).toEqual({ ...NONE, note: "notStored" });
    expect(decide({ region: "absent", here: true })).toEqual({ ...NONE, note: "notStored", choice: null });
  });
  it("17b. an unreadable region (there, its size unreadable now) is not gone: decided as a complete one, without the record, and the session's worker decides it", () => {
    expect(decide({ region: "unreadable" })).toEqual({ ...NONE, active: "full" });
    expect(decide({ region: "unreadable", regions: { full: OLD } })).toEqual({ ...NONE, active: "full" }); // records only a complete region
    expect(decide({ region: "unreadable", elsewhere: ["full"] })).toEqual({ ...NONE, note: "otherTab" });
    expect(decide({ region: "unreadable", elsewhere: ["full"], here: true })).toEqual({ ...NONE, active: "full" }); // the other tab may hold it open
    expect(decide({ region: "unreadable", crashed: ["full"] })).toEqual({ ...NONE, note: "crashed", choice: { name: "full", crashed: true } });
    expect(decide({ region: "unreadable", choice: { name: "full", crashed: true } })).toEqual({ ...NONE, note: "crashed" });
    expect(decide({ region: "unreadable", writing: true })).toEqual({ ...NONE, active: "full" }); // writing is read only for an absent region
    // It never forgets the choice, whatever else holds.
    for (const crashed of [[], ["full"]]) for (const stored of [false, true]) for (const elsewhere of [[], ["full"]]) for (const here of [false, true]) {
      const d = decide({ region: "unreadable", crashed, choice: { name: "full", crashed: stored }, elsewhere, here });
      expect(d.choice, JSON.stringify({ crashed, stored, elsewhere, here })).not.toBeNull();
      expect(d.record).toBeNull();
    }
  });
  it("18. another tab downloading it outranks another tab holding it", () => {
    expect(decide({ region: "absent", writing: true, elsewhere: ["full"] })).toEqual({ ...NONE, note: "downloadingElsewhere" });
  });
});

describe("4. markerVerdict", () => {
  const m = { tab: "tab-0001", name: "full", digest: D };
  it("live while its lock is held, a discard of this tab's own, else a crash", () => {
    for (const me of ["tab-0001", "tab-0002"]) for (const discarded of [true, false]) expect(markerVerdict(m, ["qed64-heavy:tab-0001"], me, discarded)).toBe("live");
    expect(markerVerdict(m, [], "tab-0002", false)).toBe("crash");
    expect(markerVerdict(m, [], "tab-0001", true)).toBe("discarded");
    expect(markerVerdict(m, [], "tab-0001", false)).toBe("crash");
    expect(markerVerdict(m, [], "tab-0002", true)).toBe("crash");
  });
});

describe("5. othersHolding", () => {
  const live = [{ tab: "t1-aaaaa", name: "full", digest: D }];
  it("names another live tab's library, never this tab's own", () => {
    expect(othersHolding(["qed64-heavy:t1-aaaaa"], live, "t2-bbbbb", null)).toEqual(["full"]);
    expect(othersHolding(["qed64-heavy:t1-aaaaa"], live, "t1-aaaaa", null)).toEqual([]);
    expect(othersHolding(["qed64-heavy:t3-ccccc"], live, "t2-bbbbb", "full")).toEqual(["full"]);
    expect(othersHolding(["qed64-heavy:t3-ccccc"], live, "t2-bbbbb", null)).toEqual([]);
    expect(othersHolding(["qed64-raw:x", "qed64-wanted:y"], live, "t2-bbbbb", "full")).toEqual([]);
  });
});

describe("6. the eviction and short-reservation triggers", () => {
  it("evictionReload: SNAPSHOT_NOT_CACHED for the library, once per tab", () => {
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "full" }, FULL, false)).toBe(true);
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "full" }, FULL, true)).toBe(false);
    expect(evictionReload({ code: "SNAPSHOT_CACHE_BUSY", subject: "full" }, FULL, false)).toBe(false);
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "init" }, FULL, false)).toBe(false);
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "full" }, null, false)).toBe(false);
    expect(evictionReload(undefined, FULL, false)).toBe(false);
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "full" }, { name: "full" }, false)).toBe(true);
  });
  it("shortReservation: a session that loads the library, reserved below the entry's ceiling", () => {
    expect(shortReservation(4 * GiB, FULL, true)).toBe(true);
    expect(shortReservation(8 * GiB, FULL, true)).toBe(false);
    expect(shortReservation(4 * GiB, FULL, false)).toBe(false);
    expect(shortReservation(4 * GiB, { maximumBytes: undefined }, true)).toBe(false);
    expect(shortReservation(Number.NaN, FULL, true)).toBe(false);
    expect(shortReservation(0, FULL, true)).toBe(false);
  });
});

describe("7. sizes", () => {
  it("decimal download and storage sizes, GiB memory to the half", () => {
    expect(shortSize(663539796)).toBe(`660${NB}MB`);
    expect(shortSize(2156246605)).toBe(`2.2${NB}GB`);
    expect(shortSize(316330801)).toBe(`320${NB}MB`);
    expect(shortSize(1085939965)).toBe(`1.1${NB}GB`);
    expect(shortSize(453767421)).toBe(`450${NB}MB`);
    expect(shortSize(4e6)).toBe(`10${NB}MB`);
    expect(shortSize(0)).toBe(`?${NB}MB`);
    expect(aboutSize(0)).toBe("an unknown size");
    expect(aboutSize(Number.NaN)).toBe("an unknown size");
    expect(aboutMemory(3758096384)).toBe(`about 3.5${NB}GB`);
    expect(aboutMemory(8 * GiB)).toBe(`about 8${NB}GB`);
    expect(aboutMemory(16 * GiB)).toBe(`about 16${NB}GB`);
    expect(aboutMemory(2.6 * GiB)).toBe(`about 2.5${NB}GB`);
  });
});

describe("8. names", () => {
  it("shortName drops one trailing parenthetical; labelOf falls back on the name", () => {
    expect(shortName("All of Mathlib (experimental)")).toBe("All of Mathlib");
    expect(shortName("All of Mathlib")).toBe("All of Mathlib");
    expect(shortName("Mathlib + widgets")).toBe("Mathlib + widgets");
    expect(shortName("(experimental)")).toBe("(experimental)");
    expect(shortName("A (b) (c)")).toBe("A (b)");
    expect(labelOf({ name: "full" })).toBe("full");
  });
});

describe("9. labels", () => {
  it("the one download label names the size", () => {
    expect(downloadLabel(FULL)).toBe(`Download 660${NB}MB`);
    for (const transfer of [1e7, 316330801, 663539796, 2.4e9]) expect(downloadLabel({ ...FULL, transfer })).toContain(shortSize(transfer));
    expect(removeLabel(FULL)).toBe(`Remove from this device (2.2${NB}GB)`);
  });
});

describe("10. warningLines", () => {
  it("the REPORT's warning, with the entry's figures", () => {
    expect(warningLines(FULL)).toEqual([
      `Download: about 660${NB}MB, once, and again after each Lean or runtime update (about monthly).`,
      `Storage: about 2.2${NB}GB in this browser.`,
      `Memory: about 3.5${NB}GB per tab once loaded, up to about 8${NB}GB during heavy work.`,
      `16${NB}GB of RAM recommended. With less, the tab may slow down or crash.`,
      "Use one QED64 tab at a time.",
      "Every import sees all of Mathlib: whatever your file imports, all of it is in scope, so your own names can clash with Mathlib's, and searches such as exact? take longer.",
      "Needs a normal browser window: private and Incognito windows can't store it.",
    ]);
    const { initialBytes: _i, ...noInitial } = FULL;
    expect(warningLines(noInitial)[2]).toBe("Memory: several GB per tab, more during heavy work.");
    const { maximumBytes: _m, ...noMaximum } = FULL;
    expect(warningLines(noMaximum)[2]).toBe(`Memory: about 3.5${NB}GB per tab once loaded, more during heavy work.`);
  });
});

describe("11. noteText", () => {
  it("every note, with the entry's figures", () => {
    const expected: Record<NoteKind, string> = {
      notStored: "All of Mathlib is no longer stored in this browser (the browser may have freed the space), so this tab uses Mathlib Essentials.",
      updated: `QED64 updated All of Mathlib, so it needs a new download of about 660${NB}MB. This tab uses Mathlib Essentials until then.`,
      withdrawn: "This version of QED64 no longer offers All of Mathlib, so this tab uses Mathlib Essentials.",
      noStorage: "This window can't store files (a private window, or site data is blocked), so All of Mathlib can't be used here. This tab uses Mathlib Essentials.",
      crashed: "All of Mathlib did not finish last time (the tab may have run out of memory), so this tab uses Mathlib Essentials.",
      otherTab: `All of Mathlib is open in another QED64 tab, so this tab uses Mathlib Essentials: each tab with All of Mathlib can need up to about 8${NB}GB of memory.`,
      downloadingElsewhere: "Another QED64 tab is downloading All of Mathlib. This tab uses Mathlib Essentials; reload it when that download has finished.",
      downloaded: "All of Mathlib is downloaded and stored in this browser.",
      halted: "All of Mathlib keeps stopping in this tab (it may need more memory than this computer can give it).",
      shortMemory: "All of Mathlib can need more memory than was reserved for it in this tab, so heavy work may restart or stop the checker. Mathlib Essentials needs less.",
    };
    for (const [kind, text] of Object.entries(expected)) expect(noteText(kind as NoteKind, FULL), kind).toBe(text);
  });
  it("without the entry (the index no longer lists it)", () => {
    expect(noteText("updated", null)).toBe("QED64 updated All of Mathlib, so it needs a new download. This tab uses Mathlib Essentials until then.");
    expect(noteText("otherTab", null)).toBe("All of Mathlib is open in another QED64 tab, so this tab uses Mathlib Essentials.");
    expect(noteText("withdrawn", null)).toBe("This version of QED64 no longer offers All of Mathlib, so this tab uses Mathlib Essentials.");
  });
  it("halted says why, from the last death's cause", () => {
    const memory = "All of Mathlib keeps stopping in this tab (it may need more memory than this computer can give it).";
    expect(noteText("halted", FULL, {})).toBe(memory);
    expect(noteText("halted", FULL, { cause: null })).toBe(memory);
    expect(noteText("halted", FULL, { cause: { kind: "oom" } })).toBe(memory);
    // Its stored copy: only a cause that names it (subject the library).
    const damaged = "All of Mathlib keeps stopping in this tab (its stored copy looks damaged: remove it, then download it again).";
    expect(noteText("halted", FULL, { cause: { kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "full" } })).toBe(damaged);
    expect(noteText("halted", FULL, { cause: { kind: "storage", code: "SNAPSHOT_FAILED", subject: "full" } })).toBe(damaged); // a read the browser refused
    expect(noteText("halted", FULL, { cause: { kind: "storage", code: "SNAPSHOT_CACHE_BUSY", subject: "full" } })).toBe("All of Mathlib keeps stopping in this tab (another QED64 tab keeps its stored copy busy).");
    expect(noteText("halted", FULL, { cause: { kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" } })).toBe("All of Mathlib keeps stopping in this tab (its stored copy is no longer in this browser).");
    // Another file (curated's base region, a runtime chunk, none named) is not the stored copy's fault.
    const other = "All of Mathlib keeps stopping in this tab (a file it needs could not be loaded).";
    for (const cause of [{ kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "init" }, { kind: "corrupt", code: "RUNTIME_FETCH_FAILED", subject: "lean.wasm" }, { kind: "corrupt" }, { kind: "storage", subject: "init" }]) {
      expect(noteText("halted", FULL, { cause }), JSON.stringify(cause)).toBe(other);
    }
    // Not the library's: a page older than the site, a dropped connection (the pill's words, stale-notice.ts).
    expect(noteText("halted", FULL, { cause: { kind: "stale", code: "WORKER_DEP_MISMATCH" } })).toBe("All of Mathlib keeps stopping in this tab (QED64 was updated while this page was open: reload it).");
    const offline = "All of Mathlib keeps stopping in this tab (the connection dropped: check your connection, then reload).";
    expect(noteText("halted", FULL, { cause: { kind: "network", code: "RUNTIME_FETCH_FAILED" } })).toBe(offline);
    expect(noteText("halted", FULL, { cause: { kind: "other", code: "WORKER_SCRIPT_LOAD_FAILED" } })).toBe(offline);
  });
  it("shortMemory names the reservation, and blames no browser: #99's device ladder may have chosen the cap", () => {
    expect(noteText("shortMemory", FULL, { reserved: 4 * GiB })).toBe(`All of Mathlib can need up to about 8${NB}GB of memory, but only about 4${NB}GB was reserved for it in this tab, so heavy work may restart or stop the checker. Mathlib Essentials needs less.`);
    expect(noteText("shortMemory", FULL)).toBe("All of Mathlib can need more memory than was reserved for it in this tab, so heavy work may restart or stop the checker. Mathlib Essentials needs less.");
    // A device reporting under 4 GB of memory gets QED64's own 4 GiB cap (lib/client.ts memoryCandidates); in a browser
    // without deviceMemory (Firefox) QED64 asks for 8 GiB, so words that blame the browser would send the visitor there.
    for (const reserved of [undefined, 2 * GiB, 4 * GiB, 6 * GiB]) expect(noteText("shortMemory", FULL, { reserved })).not.toMatch(/browser/i);
  });
  it("downloaded: while another tab holds the library, the note says so (the dialog's words)", () => {
    expect(noteText("downloaded", FULL, { heldElsewhere: true })).toBe(`All of Mathlib is downloaded and stored in this browser, and open in another QED64 tab: each tab with it can need up to about 8${NB}GB of memory.`);
    expect(noteText("downloaded", FULL, { heldElsewhere: false })).toBe("All of Mathlib is downloaded and stored in this browser.");
  });
});

describe("12. noteActions", () => {
  it("at most two buttons; only otherTab, and a finished download while another tab holds the library, consent to a second tab", () => {
    const dl = [{ act: "download", label: `Download 660${NB}MB` }];
    expect(noteActions("notStored", FULL)).toEqual(dl);
    expect(noteActions("updated", FULL)).toEqual(dl);
    expect(noteActions("crashed", FULL)).toEqual([{ act: "switch", label: "Try again" }]);
    expect(noteActions("otherTab", FULL)).toEqual([{ act: "here", label: "Use it here too" }]);
    expect(noteActions("downloaded", FULL)).toEqual([{ act: "switch", label: "Switch now" }]);
    expect(noteActions("halted", FULL)).toEqual([{ act: "curated", label: "Start with Mathlib Essentials" }, { act: "remove", label: `Remove from this device (2.2${NB}GB)` }]);
    expect(noteActions("shortMemory", FULL)).toEqual([{ act: "curated", label: "Use Mathlib Essentials" }]);
    for (const kind of ["withdrawn", "noStorage", "downloadingElsewhere"] as const) expect(noteActions(kind, FULL), kind).toEqual([]);
    const kinds: NoteKind[] = ["notStored", "updated", "withdrawn", "noStorage", "crashed", "otherTab", "downloadingElsewhere", "downloaded", "halted", "shortMemory"];
    for (const kind of kinds) expect(noteActions(kind, null), kind).toEqual([]);
    expect(kinds.filter((k) => noteActions(k, FULL).some((a) => a.act === "here"))).toEqual(["otherTab"]);
    // A finished download while another tab holds the library: the consent the dialog gives then, not a Switch now whose
    // reload only meets the otherTab note. Every consent to a second tab is labelled "Use it here too".
    expect(noteActions("downloaded", FULL, { heldElsewhere: true })).toEqual([{ act: "here", label: "Use it here too" }]);
    expect(kinds.filter((k) => noteActions(k, FULL, { heldElsewhere: true }).some((a) => a.act === "here"))).toEqual(["otherTab", "downloaded"]);
    for (const kind of kinds) for (const heldElsewhere of [false, true]) {
      for (const a of noteActions(kind, FULL, { heldElsewhere })) if (a.act === "here") expect(a.label, kind).toBe("Use it here too");
    }
  });
  it("halted: curated always; Remove only where removing the stored copy can help", () => {
    const halted = (cause: { kind?: string; code?: string; subject?: string } | null) => noteActions("halted", FULL, { cause }).map((a) => a.act);
    for (const cause of [null, { kind: "oom" }, { kind: "other", code: "exit" }, { kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "full" }, { kind: "storage", code: "SNAPSHOT_FAILED", subject: "full" }]) {
      expect(halted(cause), JSON.stringify(cause)).toEqual(["curated", "remove"]);
    }
    // A busy copy (a wait cures it), a gone one (nothing to remove: curated does the rest), another file, a stale page, a
    // dropped connection.
    for (const cause of [
      { kind: "storage", code: "SNAPSHOT_CACHE_BUSY", subject: "full" }, { kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" },
      { kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "init" }, { kind: "corrupt", code: "RUNTIME_FETCH_FAILED", subject: "lean.wasm" }, { kind: "corrupt" },
      { kind: "storage", subject: "init" }, { kind: "stale", code: "WORKER_DEP_MISMATCH" }, { kind: "network" }, { kind: "other", code: "WORKER_SCRIPT_LOAD_FAILED" },
    ]) {
      expect(halted(cause), JSON.stringify(cause)).toEqual(["curated"]);
    }
    expect(noteActions("halted", null, { cause: { kind: "oom" } })).toEqual([]);
  });
});

describe("12a. haltedLabel", () => {
  it("the pill agrees with the note when a file is the cause, its stored copy or another, and starts \"halted\"; null otherwise", () => {
    const label = "halted — All of Mathlib's stored copy is unavailable; see the note";
    for (const cause of [{ kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" }, { kind: "storage", code: "SNAPSHOT_CACHE_BUSY", subject: "full" }, { kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "full" }]) {
      expect(haltedLabel(FULL, cause), JSON.stringify(cause)).toBe(label);
    }
    // Another file (curated's base region, a runtime chunk, none named): the note says "a file it needs could not be
    // loaded", and so does the pill, never "edit the file to retry".
    const other = "halted — a file All of Mathlib needs could not be loaded; see the note";
    for (const cause of [{ kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "init" }, { kind: "corrupt", code: "RUNTIME_FETCH_FAILED", subject: "lean.wasm" }, { kind: "corrupt" }, { kind: "storage", subject: "init" }, { kind: "storage", code: "SNAPSHOT_NOT_CACHED" }]) {
      expect(haltedLabel(FULL, cause), JSON.stringify(cause)).toBe(other);
      expect(noteText("halted", FULL, { cause }), JSON.stringify(cause)).toBe("All of Mathlib keeps stopping in this tab (a file it needs could not be loaded).");
    }
    for (const cause of [null, undefined, { kind: "oom" }, { kind: "other", code: "exit", subject: "full" }, { kind: "stale", subject: "full" }, { kind: "network", subject: "full" }]) {
      expect(haltedLabel(FULL, cause), JSON.stringify(cause)).toBeNull();
    }
  });
});

describe("12b. NO_SWITCH", () => {
  it("a switch that cannot run says so in one sentence, with no size in it", () => {
    expect(NO_SWITCH).toMatch(/^[A-Z][^\n]+\.$/);
    expect(NO_SWITCH).not.toMatch(/\b(?:MB|GB|MiB|GiB|bytes)\b/);
    expect(NO_SWITCH.replaceAll("QED64", "")).not.toMatch(/\d/); // no figure but the product's name
    expect(NO_SWITCH).toContain("did not switch");
  });
});

describe("12c. chipWords", () => {
  it("the chip's name and tooltip: the library in use, and a running download without its percentage", () => {
    expect(chipWords("Mathlib Essentials", null)).toEqual({ label: "Library: Mathlib Essentials", title: "Which Mathlib this page loads: Mathlib Essentials." });
    expect(chipWords("Mathlib Essentials", "All of Mathlib")).toEqual({ label: "Library: Mathlib Essentials (downloading All of Mathlib)", title: "Which Mathlib this page loads: Mathlib Essentials. Downloading All of Mathlib." });
    expect(chipWords("All of Mathlib", null).label).toBe("Library: All of Mathlib");
    for (const w of Object.values(chipWords("Mathlib Essentials", "All of Mathlib"))) expect(w).not.toMatch(/\d/);
  });
});

describe("13. outcomeText", () => {
  it("a finished download's words", () => {
    expect(outcomeText({ status: "done" }, FULL)).toBeNull();
    expect(outcomeText({ status: "cached" }, FULL)).toBeNull();
    expect(outcomeText({ status: "aborted" }, FULL)).toBe("Download cancelled.");
    expect(outcomeText({ status: "silent" }, FULL)).toBe("The download stopped making progress. Check your connection, then try again.");
    expect(outcomeText({ status: "busy" }, FULL)).toBe("Another QED64 tab is still downloading All of Mathlib. Try again when it has finished.");
    // A busy the prefetch worker reports (it could not open the partial: a stopped download's handle outlived the
    // library's retries, this page's own cancelled one included) is not another tab's download.
    const held = failureCauseOf(new Error("Access Handles cannot be created if there is another open Access Handle"), { stage: "snapshot", subject: "full" });
    expect(outcomeText({ status: "busy", error: held }, FULL)).toBe("The previous download is still stopping. Try again in a few seconds.");
    expect(outcomeText({ status: "unavailable" }, FULL)).toBe("This window can't store files (a private window, or site data is blocked), so All of Mathlib can't be used here.");
    expect(outcomeText({ status: "error", error: { kind: "network", message: "x" } }, FULL)).toBe("The download was interrupted. Check your connection, then try again.");
    // #97's words for Chromium's in-memory OPFS (snapshot-prefetch.worker.js): they classify as storage.
    const refused = failureCauseOf(new Error("OPFS answered 4294967288 to a 65536-byte write at offset 2097146530 of the 2156246605-byte region, so the region stays uncached (Chromium answers so past 2000 MiB per file in a private window's in-memory storage)"), { stage: "snapshot", subject: "full" });
    expect(refused.kind).toBe("storage");
    expect(outcomeText({ status: "error", error: refused }, FULL)).toBe("This window refused to store All of Mathlib (a private or Incognito window, or too little free disk space), so nothing was kept. Open QED64 in a normal window with free disk space, in a new tab, to try again.");
    const M = "m".repeat(200);
    expect(outcomeText({ status: "error", error: { kind: "other", message: M } }, FULL)).toBe(`All of Mathlib could not be downloaded (${M.slice(0, 120)}).`);
  });
});

describe("14. progressText", () => {
  it("the stored share, scaled to the transfer size", () => {
    expect(progressText(1e9, 2e9, 6e8)).toBe(`50% · about 300 of 600${NB}MB`);
    expect(progressText(0, 2e9, 6e8)).toBe(`0% · about 0 of 600${NB}MB`);
    expect(progressText(1e8, 2e9, 6e8)).toBe(`5% · about 30 of 600${NB}MB`);
    expect(progressText(3e9, 2e9, 6e8)).toBe(`100% · about 600 of 600${NB}MB`);
    expect(progressText(1, 0, 6e8)).toBe(`0% · about 0 of 600${NB}MB`);
  });
});

describe("15. firstVisitBytes", () => {
  it("the runtime's served chunks, then each named entry's transfer size", () => {
    const runtime = { files: { "lean.js": { chunks: [{ bytes: 117883 }] }, "lean.wasm": { chunks: [{ bytes: 100000000 }, null, { bytes: 9427517 }] } } };
    const index = { snapshots: [{ name: "init", bytes: 102871269, transfer: 27891220 }, CURATED, FULL] };
    expect(firstVisitBytes(runtime, index, ["init", "mathlib"])).toBe(453767421);
    expect(shortSize(firstVisitBytes(runtime, index, ["init", "mathlib"]))).toBe(`450${NB}MB`);
    expect(firstVisitBytes({ files: {} }, { snapshots: [{ name: "x", bytes: 5 }] }, ["x"])).toBe(5);
    expect(firstVisitSize(453767421)).toEqual(["about ", { b: `450${NB}MB` }]);
  });
});

describe("16-17. the boot card and the curated-only strings", () => {
  it("bootCopy", () => {
    const c = bootCopy(FULL);
    expect(c).toEqual({
      heading: "Loading Lean 4 + All of Mathlib",
      note: ["All of Mathlib is stored in this browser, so this takes ", { b: "a few seconds" }, ". Everything runs locally: no servers, and your proofs never leave this tab.", " With it loaded, this tab uses ", { b: `about 3.5${NB}GB of memory` }, `, up to about 8${NB}GB during heavy work.`, " Use one QED64 tab at a time."],
    });
    for (const part of c.note) expect(typeof part === "string" ? part : part.b).not.toContain("20");
  });
  it("refusedLabel and provenanceTail name the library", () => {
    expect(refusedLabel(FULL)).toBe("this import is not available here — check the module name (All of Mathlib is loaded here)");
    expect(refusedLabel(FULL, true)).toBe(refusedLabel(FULL));
    expect(refusedLabel(FULL).startsWith(REFUSED_PREFIX)).toBe(true);
    // A refused session that does not load the library (init alone) claims nothing about what is loaded.
    expect(refusedLabel(FULL, false)).toBe("this import is not available here — check the module name");
    expect(refusedLabel(FULL, false).startsWith(REFUSED_PREFIX)).toBe(true);
    expect(provenanceTail(FULL)).toBe("all of it (All of Mathlib, chosen with the ⚙︎ button after Copy link)");
  });
});

describe("18. dialogModel", () => {
  const input = (state: OptInState, over: Partial<DialogInput> = {}): DialogInput => ({
    entry: FULL, curated: CURATED, state, choiceStored: false, gaps: "G", message: null, ...over,
  });
  const states: OptInState[] = [
    { kind: "active" }, { kind: "absent" }, { kind: "noStorage" }, { kind: "refused" }, { kind: "downloading", loaded: 1078123302, total: 2156246605 },
    { kind: "waiting" }, { kind: "stored", crashed: false, heldElsewhere: false },
  ];
  it("every state: the cards' fixed words", () => {
    for (const s of states) {
      const m = dialogModel(input(s));
      expect(m.optInTitle, s.kind).toBe("All of Mathlib (experimental)");
      expect(m.optInAbout, s.kind).toBe("Every module of Mathlib, for files that import what Mathlib Essentials leaves out.");
      expect(m.warning, s.kind).toEqual(warningLines(FULL));
      expect(m.curatedAbout, s.kind).toBe("A curated part of Mathlib, chosen for download size and memory: G.");
      expect(m.curatedFacts, s.kind).toBe(`Download: about 320${NB}MB. Storage: about 1.1${NB}GB. Memory: about 2.5${NB}GB per tab.`);
    }
    expect(dialogModel(input({ kind: "absent" }, { curated: null })).curatedFacts).toBe(`Memory: about 2.5${NB}GB per tab.`);
  });
  it("active", () => {
    const m = dialogModel(input({ kind: "active" }));
    expect([m.optInState, m.curatedState, m.curatedButton, m.download, m.switchLabel, m.remove, m.cancel]).toEqual(["In use in this tab.", "Switching back reloads the page and keeps your text.", true, null, null, null, false]);
  });
  it("absent, noStorage, refused", () => {
    const a = dialogModel(input({ kind: "absent" }));
    expect([a.download, a.curatedState, a.curatedButton]).toEqual([{ label: `Download 660${NB}MB`, disabled: false }, "In use in this tab.", false]);
    expect(dialogModel(input({ kind: "absent" }, { choiceStored: true })).curatedButton).toBe(true);
    const n = dialogModel(input({ kind: "noStorage" }));
    expect([n.download?.disabled, n.optInState]).toEqual([true, "This window can't store files (a private window, or site data is blocked), so All of Mathlib can't be used here. Open QED64 in a normal window."]);
    const r = dialogModel(input({ kind: "refused" }));
    expect([r.download?.disabled, r.optInState]).toEqual([true, outcomeText({ status: "error", error: { kind: "storage" } }, FULL)]);
  });
  it("downloading and waiting", () => {
    const d = dialogModel(input({ kind: "downloading", loaded: 1078123302, total: 2156246605 }));
    expect([d.progress, d.cancel, d.download]).toEqual([{ value: 500, text: progressText(1078123302, 2156246605, 663539796) }, true, null]);
    const w = dialogModel(input({ kind: "waiting" }));
    expect([w.progress, w.cancel]).toEqual([{ value: null, text: "" }, true]);
  });
  it("stored: plain, after a crash, open in another tab (which wins)", () => {
    const p = dialogModel(input({ kind: "stored", crashed: false, heldElsewhere: false }));
    expect([p.switchLabel, p.remove]).toEqual(["Switch now", { label: `Remove from this device (2.2${NB}GB)`, disabled: false }]);
    const c = dialogModel(input({ kind: "stored", crashed: true, heldElsewhere: false }));
    expect([c.switchLabel, c.remove?.disabled]).toEqual(["Try again", false]);
    const h = dialogModel(input({ kind: "stored", crashed: false, heldElsewhere: true }));
    expect([h.switchLabel, h.remove?.disabled]).toEqual(["Use it here too", true]);
    expect(h.optInState.endsWith("Close that tab to remove it from this device.")).toBe(true);
    expect(dialogModel(input({ kind: "stored", crashed: true, heldElsewhere: true })).switchLabel).toBe("Use it here too");
  });
  it("mathlibLink names the tag and the commit, and opens that commit's source", () => {
    const commit = "fc4f59e577feb1a4956671bc04ac18aaaf8cd842", href = `https://github.com/leanprover-community/mathlib4/tree/${commit}`;
    expect(mathlibLink({ tag: "v4.36.0", commit })).toEqual({ text: "Mathlib v4.36.0 (commit fc4f59e)", href });
    expect(mathlibLink({ tag: null, commit })).toEqual({ text: "Mathlib commit fc4f59e", href });
  });
  it("a message is the notice", () => {
    expect(dialogModel(input({ kind: "absent" }, { message: "m" })).notice).toBe("m");
  });
});

describe("19. the gate", () => {
  it("OPT_IN_PAGE is 1 (the census is opt-in-page.test.ts)", () => {
    expect(OPT_IN_PAGE).toBe(1);
  });
});
