// Opt-in index entries (HARDENING #100; docs/EMBEDDING.md §8 "Opt-in entries"; lib/snapshots.ts): an entry that
// carries the `optIn` key is never reached by itself. chooseSnapshots and widenTarget skip it unless it is the visitor's
// `choice`, which then shadows the entries whose roots it covers (the curated `mathlib` under `full`); makeEditorPolicy
// carries the choice; libraryView tells a page what to offer and copies nothing; and the reader refuses an `optIn` it
// does not understand per entry, never the whole index. Pure functions: no worker, no browser.
//
// The fixtures are this file's own, not HARDENING #99's FULL / BOTH / FULL_ENTRY (tests/unit/overlay-environments.test.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BASE_SNAPSHOTS, LEGACY_UMBRELLA_ROOTS, OPT_IN_RULES, chooseSnapshots, isChoosableOptIn, isOptIn, libraryView, loadSnapshotIndex, widenTarget,
  type SnapshotEntry, type SnapshotIndex,
} from "../../lib/snapshots";
import { EDITOR_POLICY, importedModulesOf, makeEditorPolicy } from "../../lib/resident-session";

const MiB = 1048576, GiB = 1073741824;
const entry = (name: string, bytes: number, extra: Partial<SnapshotEntry> = {}): SnapshotEntry => ({ name, url: `/snapshots/${name}.x.snapz`, bytes, imports: [], ...extra });
const INIT = entry("init", 107 * MiB);
const CURATED = entry("mathlib", 1036 * MiB, { imports: ["QED64.Essential"], roots: [...LEGACY_UMBRELLA_ROOTS] });
const OPT_FULL = entry("full", 2056 * MiB, { imports: ["QED64.Essential", "Mathlib"], roots: [...LEGACY_UMBRELLA_ROOTS], label: "All of Mathlib (experimental)", initialBytes: 3584 * MiB, maximumBytes: 8 * GiB, optIn: true });
const OPT_INDEX: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [INIT, CURATED, OPT_FULL] };
const PLAIN_INDEX: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [INIT, CURATED] };
/** The 16 headers of tests/unit/overlay-environments.test.ts, copied. */
const HEADERS = [
  "", "theorem t : True := trivial\n", "import Mathlib\n", "import Mathlib.Data.Real.Basic\nimport Foo\n", "import Init.Data.List\n",
  "import Batteries.Data.List\n", "import MIL.Common\n", "import Mathlib2\n", "import Lean\n", "import Aesop\n", "import HasseView\n",
  "public import Mathlib.Tactic\n", "import QED64.Essential\n", "import Std.Data.HashMap\n", "import ProofWidgets\n", "import Lake\n",
];
/** `optIn` values (and shapes) this reader does not understand: opt-in by the key, never choosable. */
const BAD: Array<Record<string, unknown>> = [{ optIn: false }, { optIn: "yes" }, { optIn: null }, { optIn: 1 }, { optIn: true, roots: undefined }, { optIn: true, roots: [] }];
const withFull = (over: Record<string, unknown>): SnapshotIndex => ({ ...OPT_INDEX, snapshots: [INIT, CURATED, { ...OPT_FULL, ...over } as SnapshotEntry] });
/** A deep copy with the index, its array, each entry and each entry's arrays frozen. */
function deepFrozen(index: SnapshotIndex): SnapshotIndex {
  const copy = structuredClone(index);
  for (const e of copy.snapshots) {
    Object.freeze(e.imports);
    if (e.roots) Object.freeze(e.roots);
    Object.freeze(e);
  }
  Object.freeze(copy.snapshots);
  return Object.freeze(copy);
}

describe("no choice: an index with an opt-in entry decides exactly as one without it", () => {
  it.each(HEADERS)("header %j: the same boot list and the same widen, from the policy whatever no-choice it is given", (h) => {
    const m = importedModulesOf(h);
    expect(chooseSnapshots(OPT_INDEX, m)).toEqual(chooseSnapshots(PLAIN_INDEX, m));
    expect(widenTarget(OPT_INDEX, m, ["init"], m)?.name).toBe(widenTarget(PLAIN_INDEX, m, ["init"], m)?.name);
    const plain = makeEditorPolicy(PLAIN_INDEX).snapshotsFor!(h);
    for (const choice of [undefined, null, "mathlib", "nope"]) {
      const policy = choice === undefined ? makeEditorPolicy(OPT_INDEX) : makeEditorPolicy(OPT_INDEX, choice);
      expect(policy.snapshotsFor!(h), String(choice)).toEqual(plain);
    }
  });
});

describe("never by itself", () => {
  it("an opt-in entry alone beside the base: no boot and no widen reaches it", () => {
    const idx: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [INIT, OPT_FULL] };
    expect(chooseSnapshots(idx, ["Mathlib.Data.Real.Basic"])).toEqual(["init"]);
    expect(widenTarget(idx, ["Mathlib.X"], ["init"], ["Mathlib.X"])).toBeNull();
  });
  it("beside curated, a light session widens to curated", () => {
    const m = ["Mathlib.CategoryTheory.Category.Basic"];
    expect(widenTarget(OPT_INDEX, m, ["init"], m)?.name).toBe("mathlib");
  });
  it("an unchosen opt-in entry claims no module: a root only it names never widens", () => {
    const OPT_FULL_X = { ...OPT_FULL, roots: [...LEGACY_UMBRELLA_ROOTS, "Cslib"] };
    const idx: SnapshotIndex = { ...OPT_INDEX, snapshots: [INIT, CURATED, OPT_FULL_X] };
    const header = ["Mathlib.Tactic", "Cslib.Foo"];
    expect(widenTarget(idx, ["Cslib.Foo"], ["init", "mathlib"], header)).toBeNull();
    expect(widenTarget(idx, ["Cslib.Foo"], ["init", "mathlib"], header, BASE_SNAPSHOTS, "full")).toBe(OPT_FULL_X);
  });
});

describe("the visitor's choice", () => {
  it("boots the chosen entry wherever it covers the header, in place of curated, and leaves every other header alone", () => {
    expect(chooseSnapshots(OPT_INDEX, ["Mathlib"], BASE_SNAPSHOTS, "full")).toEqual(["init", "full"]);
    expect(chooseSnapshots(OPT_INDEX, ["Init.Data.List"], BASE_SNAPSHOTS, "full")).toEqual(["init"]);
    expect(chooseSnapshots(OPT_INDEX, ["HasseView"], BASE_SNAPSHOTS, "full")).toEqual(["init"]);
  });
  it("widens a light session to it, and never past a loaded entry's roots (a refusal under them stands)", () => {
    expect(widenTarget(OPT_INDEX, ["Mathlib.X"], ["init"], ["Mathlib.X"], BASE_SNAPSHOTS, "full")?.name).toBe("full");
    expect(widenTarget(OPT_INDEX, ["Mathlib.X"], ["init", "mathlib"], ["Mathlib.X"], BASE_SNAPSHOTS, "full")).toBeNull();
    expect(widenTarget(OPT_INDEX, ["Mathlib.X"], ["init", "full"], ["Mathlib.X"], BASE_SNAPSHOTS, "full")).toBeNull();
  });
  it("shadows a rootless mathlib the same way (the legacy roots)", () => {
    const idx: SnapshotIndex = { ...OPT_INDEX, snapshots: [INIT, { ...CURATED, roots: undefined }, OPT_FULL] };
    expect(chooseSnapshots(idx, ["Mathlib"], BASE_SNAPSHOTS, "full")).toEqual(["init", "full"]);
    expect(widenTarget(idx, ["Mathlib.X"], ["init"], ["Mathlib.X"], BASE_SNAPSHOTS, "full")?.name).toBe("full");
    expect(chooseSnapshots(idx, ["Mathlib"])).toEqual(["init", "mathlib"]);
  });
  it("never shadows an entry that claims a root the chosen one does not, nor a rootless non-mathlib entry", () => {
    const WIDGETS = entry("widgets", 1400 * MiB, { roots: [...LEGACY_UMBRELLA_ROOTS, "HasseView"] });
    const OTHER = entry("other", 10 * MiB);
    const idx: SnapshotIndex = { ...OPT_INDEX, snapshots: [INIT, CURATED, OPT_FULL, WIDGETS, OTHER] };
    expect(chooseSnapshots(idx, ["HasseView"], BASE_SNAPSHOTS, "full")).toEqual(["init", "widgets"]);
    expect(widenTarget(idx, ["Zzz"], ["init"], [], BASE_SNAPSHOTS, "full")).toBeNull();
    expect(() => chooseSnapshots(idx, ["Zzz", "Mathlib"], BASE_SNAPSHOTS, "full")).not.toThrow();
    // docs/EMBEDDING.md §8: an unshadowed overlay smaller than the chosen entry still wins a tie by size for a header
    // both cover, which is why opt-in entries are served only beside entries they shadow or that claim other roots.
    expect(chooseSnapshots(idx, ["Mathlib"], BASE_SNAPSHOTS, "full")).toEqual(["init", "widgets"]);
  });
});

describe("an optIn this reader does not understand: opt-in by its key, never choosable", () => {
  it.each(BAD)("%j", (bad) => {
    const idx = withFull(bad);
    const full = idx.snapshots[2]!;
    expect([isOptIn(full), isChoosableOptIn(full)]).toEqual([true, false]);
    expect(chooseSnapshots(idx, ["Mathlib"], BASE_SNAPSHOTS, "full")).toEqual(["init", "mathlib"]);
    expect(chooseSnapshots(idx, ["Mathlib"])).toEqual(["init", "mathlib"]);
    expect(libraryView(idx, "full")).toEqual({ chosen: null, offers: [], optInNames: ["full"] });
  });
  it("an entry without the key is not opt-in; true with roots is choosable", () => {
    expect([isOptIn(CURATED), isChoosableOptIn(CURATED)]).toEqual([false, false]);
    expect([isOptIn(OPT_FULL), isChoosableOptIn(OPT_FULL)]).toEqual([true, true]);
  });
});

describe("libraryView: what a page offers, and the visitor's entry as served", () => {
  it("offers, chosen and the opt-in names", () => {
    expect(libraryView(OPT_INDEX)).toEqual({ chosen: null, offers: [OPT_FULL], optInNames: ["full"] });
    const view = libraryView(OPT_INDEX, "full");
    expect(view.chosen).toBe(OPT_FULL);
    expect(view.chosen!.optIn).toBe(true);
    expect(view.offers[0]).toBe(OPT_FULL);
    for (const stale of ["mathlib", "nope", null]) expect(libraryView(OPT_INDEX, stale).chosen, String(stale)).toBeNull();
    expect(libraryView(null)).toEqual({ chosen: null, offers: [], optInNames: [] });
    expect(libraryView(undefined, "full")).toEqual({ chosen: null, offers: [], optInNames: [] });
    expect(libraryView(PLAIN_INDEX, "full")).toEqual({ chosen: null, offers: [], optInNames: [] });
  });
  it("copies and changes nothing: a deep-frozen index works, and serializes the same afterwards", () => {
    const frozen = deepFrozen(OPT_INDEX);
    const before = JSON.stringify(frozen);
    const view = libraryView(frozen, "full");
    expect(view.chosen).toBe(frozen.snapshots[2]);
    expect(view.chosen!.optIn).toBe(true);
    expect(chooseSnapshots(frozen, ["Mathlib"], BASE_SNAPSHOTS, "full")).toEqual(["init", "full"]);
    expect(widenTarget(frozen, ["Mathlib.X"], ["init"], ["Mathlib.X"], BASE_SNAPSHOTS, "full")).toBe(frozen.snapshots[2]);
    expect(makeEditorPolicy(frozen, "full").snapshotsFor!("import Mathlib\n")).toEqual(["init", "full"]);
    expect(JSON.stringify(frozen)).toBe(before);
    expect(JSON.stringify(OPT_INDEX)).toBe(before);
  });
});

describe("makeEditorPolicy(index, choice)", () => {
  it("boots the choice for the headers it covers; the commit and the ceiling are read by name", () => {
    const p = makeEditorPolicy(OPT_INDEX, "full");
    expect(p.snapshotsFor!("import Mathlib\n")).toEqual(["init", "full"]);
    expect(p.snapshotsFor!("")).toEqual(["init"]);
    expect(p.initialBytesFor!("", ["init", "full"])).toBe(3584 * MiB);
    expect(p.initialBytesFor!("", ["init", "mathlib"])).toBe(2048 * MiB);
    expect(p.maximumBytesFor!("", ["init", "full"])).toBe(8 * GiB);
    expect(makeEditorPolicy(OPT_INDEX, null).maximumBytesFor!("", ["init", "full"])).toBe(8 * GiB);
    expect(makeEditorPolicy(OPT_INDEX).maximumBytesFor!("", ["init", "mathlib"])).toBeUndefined();
  });
  it("without an index the choice is ignored: the policy IS the legacy one", () => {
    expect(makeEditorPolicy(null, "full")).toBe(EDITOR_POLICY);
  });
});

describe("the reader: strict per entry, never per index", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const serve = (index: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(index), { status: 200 })));

  it.each(BAD)("%j: the index loads as served, with one warning naming the entry", async (bad) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const idx = withFull(bad);
    serve(idx);
    await expect(loadSnapshotIndex()).resolves.toEqual(JSON.parse(JSON.stringify(idx)));
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('entry "full" declares optIn');
    expect(line.endsWith("so the entry is neither offered nor chosen")).toBe(true);
    if (bad.optIn === true && bad.roots === undefined) expect(line).toContain("declares optIn true without roots");
  });
  it("the valid shape loads with no warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serve(OPT_INDEX);
    await expect(loadSnapshotIndex()).resolves.toEqual(OPT_INDEX);
    expect(warn).not.toHaveBeenCalled();
  });
  it("a malformed field on another entry still refuses the whole index (unchanged)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    serve({ ...withFull({ optIn: "x" }), snapshots: [INIT, { ...CURATED, initialBytes: -1 }, { ...OPT_FULL, optIn: "x" }] });
    await expect(loadSnapshotIndex()).rejects.toThrow(/malformed entry/);
  });
});

describe("the gate constant", () => {
  it("OPT_IN_RULES is 1 (its census: tests/unit/opt-in-rules.test.ts)", () => {
    expect(OPT_IN_RULES).toBe(1);
  });
});
