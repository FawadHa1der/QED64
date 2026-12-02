// Overlay environments (docs/EMBEDDING.md §8; lib/snapshots.ts): an
// index entry may declare the module roots it serves, a label, an initial
// commit and (HARDENING #99) a memory ceiling the sessions that load it may
// rise to, and the page boots and widens to it by itself. Pinned here: on an
// index WITHOUT roots every decision is exactly the legacy one (the stock
// index, and an overlay that renamed its region to "mathlib"), and with roots
// the choice is the base plus one covering entry, on component boundaries.
// The page's self-widen (frontend/src/self-widen.ts) is driven at the end over
// the REAL relay and editor policy; only the kernel is modelled. So is the
// visitor's opt-in choice (HARDENING #100): it reaches every session the relay
// builds through the policy, never through restart options.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LEGACY_UMBRELLA_ROOTS, RUNTIME_MAXIMUM_BYTES, chooseSnapshots, coversModule, entryLabel, entryRoots, fetchSnapshotIndex, initialBytesForEntries,
  loadSnapshotIndex, maximumBytesForEntries, widenTarget, type SnapshotEntry, type SnapshotIndex,
} from "../../lib/snapshots";
import {
  DEFAULT_MAXIMUM_BYTES, EDITOR_POLICY, importedModulesOf, initialBytesForSnapshots, isUmbrellaModule, makeEditorPolicy, snapshotsForHeader,
  type ResidentPolicy,
} from "../../lib/resident-session";
import { LspRelay, type RelaySession, type RestartOptions } from "../../lib/lsp-relay";
import { selfWiden } from "../../frontend/src/self-widen";
import type { JsonRpcMessage, WorkerStatus } from "../../lib/client";

const GiB = 1073741824;
const MiB = 1048576;
const entry = (name: string, bytes: number, extra: Partial<SnapshotEntry> = {}): SnapshotEntry => ({ name, url: `/snapshots/${name}.x.snapz`, bytes, imports: [], ...extra });
const STOCK: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [entry("init", 122 * MiB), entry("mathlib", 1127 * MiB, { imports: ["QED64.Essential"] })] };
// The next adoption's served index (D10): the mathlib entry declares the umbrella's roots.
const STOCK_ROOTS: SnapshotIndex = { ...STOCK, snapshots: [STOCK.snapshots[0]!, { ...STOCK.snapshots[1]!, roots: [...LEGACY_UMBRELLA_ROOTS] }] };
// An overlay built on QED64.Essential claims every umbrella root (§8: beside the stock entry, a superset) plus its own.
const WIDGET_ROOTS = [...LEGACY_UMBRELLA_ROOTS, "ProofWidgets", "HasseView", "SimpLens"];
const OVERLAY: SnapshotIndex = {
  schema: "qed64.snapshot-index/v1",
  snapshots: [entry("init", 122 * MiB), entry("mathlib", 1127 * MiB, { imports: ["QED64.Essential"] }), entry("widgets8", 1400 * MiB, { roots: WIDGET_ROOTS, label: "Mathlib + widgets", initialBytes: 3 * GiB })],
};
// HARDENING #99: whole Mathlib as an opt-in entry (Phase 0's shape): it claims the umbrella's roots, commits 3.5 GiB and
// asks for an 8 GiB ceiling. Beside the curated entry ties go to the smaller, so `import Mathlib` still boots curated
// there; `full` is reached by an explicit list (a restart, a widen).
const FULL_ENTRY = entry("full", 2056 * MiB, { imports: ["QED64.Essential", "Mathlib"], roots: [...LEGACY_UMBRELLA_ROOTS], label: "All of Mathlib", initialBytes: 3584 * MiB, maximumBytes: 8 * GiB });
const FULL: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [entry("init", 107 * MiB), FULL_ENTRY] };
const BOTH: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [...STOCK_ROOTS.snapshots, FULL_ENTRY] };
const HEADERS = [
  "", "theorem t : True := trivial\n", "import Mathlib\n", "import Mathlib.Data.Real.Basic\nimport Foo\n", "import Init.Data.List\n",
  "import Batteries.Data.List\n", "import MIL.Common\n", "import Mathlib2\n", "import Lean\n", "import Aesop\n", "import HasseView\n",
  "public import Mathlib.Tactic\n", "import QED64.Essential\n", "import Std.Data.HashMap\n", "import ProofWidgets\n", "import Lake\n",
];

describe("an index without roots behaves exactly as before", () => {
  it.each(HEADERS)("header %j: same snapshots and the same commit as the legacy editor policy", (header) => {
    const modules = importedModulesOf(header);
    expect(chooseSnapshots(STOCK, modules)).toEqual(snapshotsForHeader(header));
    expect(initialBytesForEntries(STOCK, snapshotsForHeader(header))).toBe(initialBytesForSnapshots(snapshotsForHeader(header)));
    const policy = makeEditorPolicy(STOCK);
    expect(policy.snapshotsFor!(header)).toEqual(EDITOR_POLICY.snapshotsFor!(header));
    expect(policy.initialBytesFor!(header, ["init", "mathlib"])).toBe(EDITOR_POLICY.initialBytesFor!(header, ["init", "mathlib"]));
  });
  it.each(HEADERS)("header %j: the stock index with its roots declared (D10) gives the same verdicts", (header) => {
    const modules = importedModulesOf(header);
    expect(chooseSnapshots(STOCK_ROOTS, modules)).toEqual(chooseSnapshots(STOCK, modules));
    const declared = makeEditorPolicy(STOCK_ROOTS);
    const stock = makeEditorPolicy(STOCK);
    expect(declared.snapshotsFor!(header)).toEqual(stock.snapshotsFor!(header));
    expect(declared.initialBytesFor!(header, ["init", "mathlib"])).toBe(stock.initialBytesFor!(header, ["init", "mathlib"]));
  });
  it("widens exactly when the legacy rule did: a light session, every missing module under an umbrella root", () => {
    const legacy = (missing: string[], loaded: string[]) => !loaded.includes("mathlib") && missing.length > 0 && missing.every(isUmbrellaModule);
    for (const [missing, loaded] of [
      [["Mathlib.Data.Real.Basic"], ["init"]], [["Mathlib.Data.Real.Basic", "Foo"], ["init"]], [["Mathlib2"], ["init"]],
      [["Mathlib.Bogus"], ["init", "mathlib"]], [[], ["init"]], [["MIL.Common", "Batteries.X"], ["init"]],
      [["Init.Data.Lisst"], ["init"]], [["Init.Data.Lisst", "Mathlib.Tactic"], ["init"]], // an Init typo: no entry changes that verdict
      [["Lean"], ["init"]], [["Lean.Elab.Command", "Aesop"], ["init"]], [["ProofWidgets.Component.HtmlDisplay"], ["init"]], [["Lean.Bogus"], ["init", "mathlib"]],
    ] as Array<[string[], string[]]>) {
      expect(widenTarget(STOCK, missing, loaded)?.name === "mathlib", JSON.stringify([missing, loaded])).toBe(legacy(missing, loaded));
      // D10: declaring the umbrella's roots changes no widen verdict
      expect(widenTarget(STOCK_ROOTS, missing, loaded)?.name, JSON.stringify([missing, loaded])).toBe(widenTarget(STOCK, missing, loaded)?.name);
    }
  });
  it("without an index, the policy IS the legacy one", () => {
    expect(makeEditorPolicy(null)).toBe(EDITOR_POLICY);
  });
  it("the stock entry claims the umbrella's package roots, not ProofWidgets, Lake or ImportGraph (HARDENING #82)", () => {
    for (const m of ["Lean", "Lean.Elab.Command", "Std.Data.HashMap", "Aesop", "Qq", "Plausible", "LeanSearchClient"]) {
      expect(chooseSnapshots(STOCK, [m]), m).toEqual(["init", "mathlib"]);
      expect(widenTarget(STOCK, [m], ["init"], [m])?.name, m).toBe("mathlib");
      expect(widenTarget(STOCK, [m], ["init", "mathlib"], [m]), m).toBeNull(); // claimed by what is loaded: the kernel's refusal stands
    }
    for (const m of ["ProofWidgets", "ProofWidgets.Component.HtmlDisplay", "Lake", "ImportGraph.Imports", "LeanSearchClient2"]) {
      expect(chooseSnapshots(STOCK, [m]), m).toEqual(["init"]);
      expect(widenTarget(STOCK, [m], ["init"], [m]), m).toBeNull();
    }
  });
});

describe("an overlay that declares roots", () => {
  it("boots the smallest entry covering the header — the stock umbrella for Mathlib, the overlay for its own roots", () => {
    expect(chooseSnapshots(OVERLAY, ["Mathlib.Data.Real.Basic"])).toEqual(["init", "mathlib"]);
    expect(chooseSnapshots(OVERLAY, ["HasseView"])).toEqual(["init", "widgets8"]);
    expect(chooseSnapshots(OVERLAY, ["Mathlib.Tactic", "SimpLens.Core"])).toEqual(["init", "widgets8"]);
    expect(chooseSnapshots(OVERLAY, ["HasseView2"])).toEqual(["init"]); // component boundary
    expect(chooseSnapshots(OVERLAY, ["HasseView", "Unknown.Thing"])).toEqual(["init", "widgets8"]); // covers the most
  });
  it("sizes the commit by the entry's initialBytes", () => {
    expect(initialBytesForEntries(OVERLAY, ["init", "widgets8"])).toBe(3 * GiB);
    expect(initialBytesForEntries(OVERLAY, ["init", "mathlib"])).toBe(2048 * MiB);
    expect(initialBytesForEntries(OVERLAY, ["init"])).toBe(256 * MiB);
    expect(makeEditorPolicy(OVERLAY).initialBytesFor!("import HasseView\n", ["init", "widgets8"])).toBe(3 * GiB);
  });
  it("widens a running session to the entry covering EVERY missing module, never to one already loaded", () => {
    expect(widenTarget(OVERLAY, ["HasseView"], ["init"])?.name).toBe("widgets8");
    expect(widenTarget(OVERLAY, ["HasseView"], ["init", "mathlib"])?.name).toBe("widgets8"); // a Mathlib session gaining a widget import
    expect(widenTarget(OVERLAY, ["Mathlib.Data.Real.Basic"], ["init"])?.name).toBe("mathlib"); // the smaller one
    expect(widenTarget(OVERLAY, ["HasseView"], ["init", "widgets8"])).toBeNull();
    expect(widenTarget(OVERLAY, ["HasseView", "Unknown"], ["init"])).toBeNull();
  });
  it("never widens to an entry that would be refused for what the old session covered (the review's ping-pong)", () => {
    // `hasse` serves HasseView only; `mathlib` the umbrella. A header naming both is covered by neither.
    const PAIR: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [entry("init", 1), entry("mathlib", 1000, { imports: ["QED64.Essential"] }), entry("hasse", 900, { roots: ["HasseView"] })] };
    const header = ["Mathlib", "HasseView"];
    expect(chooseSnapshots(PAIR, header)).toEqual(["init", "hasse"]); // covers the most, ties → smaller
    expect(widenTarget(PAIR, ["Mathlib"], ["init", "hasse"], header)).toBeNull(); // mathlib would be refused for HasseView
    expect(widenTarget(PAIR, ["HasseView"], ["init", "mathlib"], header)).toBeNull();
    // Without the header (the old call shape) the bounce is possible — the page always passes it.
    expect(widenTarget(PAIR, ["Mathlib"], ["init", "hasse"])?.name).toBe("mathlib");
    // An overlay covering both is still found.
    const BOTH: SnapshotIndex = { ...PAIR, snapshots: [...PAIR.snapshots, entry("widgets", 1400, { roots: ["Mathlib", "HasseView"] })] };
    expect(widenTarget(BOTH, ["Mathlib"], ["init", "hasse"], header)?.name).toBe("widgets");
  });
  it("never widens for a module a loaded entry already claims: the kernel has just refuted that claim (a prefix, a typo)", () => {
    const header = ["Mathlib.Tactic", "Mathlib.D"];
    expect(widenTarget(OVERLAY, ["Mathlib.D"], ["init", "mathlib"], header)).toBeNull(); // not to the overlay, whose roots claim Mathlib too
    expect(widenTarget(OVERLAY, ["Mathlib.D"], ["init", "widgets8"], header)).toBeNull(); // nor back
    expect(widenTarget(OVERLAY, ["Mathlib.Tactic.Bogus"], ["init", "mathlib"], ["Mathlib.Tactic.Bogus"])).toBeNull();
    expect(widenTarget(OVERLAY, ["Mathlib.D"], ["init"], ["Mathlib.D"])?.name).toBe("mathlib"); // a light session: nothing loaded claims it
    // A module no loaded entry claims still widens — to an entry claiming the refuted one too.
    expect(widenTarget(OVERLAY, ["Mathlib.D", "HasseView"], ["init", "mathlib"], [...header, "HasseView"])?.name).toBe("widgets8");
  });
  it.each(["Aesop", "Qq", "Lean.Elab.Command"])("a header module the umbrella's roots claim (%s) does not block the widen to an overlay that claims them too (§8: a superset)", (other) => {
    const header = ["Mathlib.Tactic", other, "HasseView"];
    expect(chooseSnapshots(OVERLAY, header)).toEqual(["init", "widgets8"]);
    expect(widenTarget(OVERLAY, ["HasseView"], ["init", "mathlib"], header)?.name).toBe("widgets8");
    expect(widenTarget(OVERLAY, [other], ["init", "widgets8"], header)).toBeNull(); // the loaded overlay claims it: the kernel has refuted that claim
  });
  it("an overlay claiming less than the umbrella beside it is never widened to for a header naming the difference (why §8 asks for a superset)", () => {
    const NARROW: SnapshotIndex = { ...OVERLAY, snapshots: [OVERLAY.snapshots[0]!, OVERLAY.snapshots[1]!, entry("widgets8", 1400 * MiB, { roots: ["Mathlib", "Batteries", "MIL", "QED64", "HasseView"] })] };
    const header = ["Mathlib.Tactic", "Aesop", "HasseView"];
    expect(chooseSnapshots(NARROW, header)).toEqual(["init", "mathlib"]); // two covered modules each: the smaller
    expect(widenTarget(NARROW, ["HasseView"], ["init", "mathlib"], header)).toBeNull(); // the umbrella claims Aesop, the overlay does not
  });

  it("labels and roots", () => {
    expect(entryLabel(OVERLAY.snapshots[2]!)).toBe("Mathlib + widgets");
    expect(entryLabel(STOCK.snapshots[1]!)).toBe("Mathlib");
    expect(entryLabel(entry("game", 1))).toBe("game");
    expect(entryRoots(STOCK.snapshots[0]!)).toEqual([]);
    expect(entryRoots(STOCK.snapshots[1]!)).toEqual(LEGACY_UMBRELLA_ROOTS);
    expect(coversModule(["Mathlib"], "Mathlib")).toBe(true);
    expect(coversModule(["Mathlib"], "MathlibX.Y")).toBe(false);
  });
});

describe("an entry's memory ceiling (HARDENING #99)", () => {
  const D = DEFAULT_MAXIMUM_BYTES;
  /** FULL with its entry's maximumBytes replaced (an index object that never went through the reader). */
  const fullAt = (maximumBytes: unknown): SnapshotIndex => ({ ...FULL, snapshots: [FULL.snapshots[0]!, { ...FULL_ENTRY, maximumBytes: maximumBytes as number }] });

  it("maximumBytesForEntries: the largest maximumBytes a loaded entry declares, clamped to 16 GiB; undefined when none does", () => {
    expect(maximumBytesForEntries(FULL, ["init", "full"])).toBe(8 * GiB);
    expect(maximumBytesForEntries(BOTH, ["init", "full"])).toBe(8 * GiB);
    for (const [index, names] of [
      [FULL, ["init"]], [BOTH, ["init", "mathlib"]], [STOCK, ["init", "mathlib"]], [OVERLAY, ["init", "widgets8"]], [null, ["init", "full"]], [FULL, []],
    ] as Array<[SnapshotIndex | null, string[]]>) {
      expect(maximumBytesForEntries(index, names), JSON.stringify(names)).toBeUndefined();
    }
    // The largest among the loaded entries, whichever declares it: on the base it reaches every session (why §8 says never there).
    const onBase: SnapshotIndex = { ...FULL, snapshots: [{ ...FULL.snapshots[0]!, maximumBytes: 12 * GiB }, FULL_ENTRY] };
    expect([maximumBytesForEntries(onBase, ["init", "full"]), maximumBytesForEntries(onBase, ["init"])]).toEqual([12 * GiB, 12 * GiB]);
    // A smaller value comes back as declared: raise-only is the session's rule (resident-session.test.ts).
    expect(maximumBytesForEntries(fullAt(4 * GiB), ["init", "full"])).toBe(4 * GiB);
    // Clamped to what the runtime declares; anything not a positive finite number declares nothing.
    expect(RUNTIME_MAXIMUM_BYTES).toBe(16 * GiB);
    expect(maximumBytesForEntries(fullAt(64 * GiB), ["init", "full"])).toBe(16 * GiB);
    for (const bad of [Number.NaN, 0, -GiB, Number.POSITIVE_INFINITY, "8GiB", null]) {
      expect(maximumBytesForEntries(fullAt(bad), ["init", "full"]), String(bad)).toBeUndefined();
    }
  });

  it("makeEditorPolicy: the hook follows the list a session loads, and the policy's own ceiling stays the default", () => {
    const p = makeEditorPolicy(BOTH);
    expect(p.maximumBytes).toBe(D);
    expect(p.snapshotsFor!("import Mathlib\n")).toEqual(["init", "mathlib"]); // ties: the smaller, curated
    expect(p.maximumBytesFor!("import Mathlib\n", ["init", "mathlib"])).toBeUndefined();
    expect(p.maximumBytesFor!("import Mathlib\n", ["init", "full"])).toBe(8 * GiB); // a restart or widen onto full
    expect(p.maximumBytesFor!("", ["init"])).toBeUndefined();
    const only = makeEditorPolicy(FULL);
    const header = "import Mathlib\n";
    expect([only.snapshotsFor!(header), only.initialBytesFor!(header, ["init", "full"]), only.maximumBytesFor!(header, only.snapshotsFor!(header))])
      .toEqual([["init", "full"], 3584 * MiB, 8 * GiB]);
  });

  it.each(HEADERS)("header %j: an index that declares no maximumBytes asks for no ceiling, so the editor's 6 GiB stands", (header) => {
    for (const index of [STOCK, STOCK_ROOTS, OVERLAY]) {
      const p = makeEditorPolicy(index);
      expect(p.maximumBytes).toBe(D);
      expect(p.maximumBytesFor!(header, p.snapshotsFor!(header))).toBeUndefined();
    }
    expect(EDITOR_POLICY.maximumBytesFor).toBeUndefined();
    expect(makeEditorPolicy(null).maximumBytesFor).toBeUndefined();
  });
});

// The kernel (patch 0032 K1, lookupPrebuiltEnv) resolves a header against what the loaded environments CONTAIN, not
// against roots: covered when every import is in some loaded closure, else refused naming the imports none contains.
// The umbrella contains Aesop, Qq and Lean but no `Mathlib.D`; the overlay contains the umbrella and its widgets.
const INIT_CLOSURE = ["Init", "Init.Prelude", "Init.Data.List"];
const UMBRELLA_CLOSURE = ["Mathlib", "Mathlib.Tactic", "Mathlib.Data.Real.Basic", "Mathlib.Basic.Real.Basic", "Batteries", "MIL.Common", "Aesop", "Qq", "Lean", "Lean.Elab.Command"];
const CLOSURES: Record<string, readonly string[]> = {
  init: INIT_CLOSURE, mathlib: UMBRELLA_CLOSURE, widgets8: [...UMBRELLA_CLOSURE, "HasseView", "ProofWidgets", "SimpLens.Core"], hasse: ["HasseView"],
  full: [...UMBRELLA_CLOSURE, "Mathlib.CategoryTheory.Category.Basic"],
};

/** A session as the relay drives it: ResidentSession's boot inputs (restart options, else the policy over the header
 * it is built for), the worker's verdict per document text once armed, delivered as a message (never inside the call). */
class KernelSession implements RelaySession {
  static seq = 0;
  readonly id = `S${(KernelSession.seq += 1)}`;
  readonly snapshots: string[];
  private text: string | null = null;
  private version = 0;
  private armed = false;
  private gone = false;
  onLsp: (msg: JsonRpcMessage) => void = () => {};
  onStatus: (s: WorkerStatus) => void = () => {};
  onDied: (code: number | null, reason: string, message: string, cause?: unknown) => void = () => {};
  constructor(policy: ResidentPolicy, headerText: string, opts: RestartOptions) {
    this.snapshots = opts.snapshots ?? policy.snapshotsFor!(headerText);
  }
  start() { return Promise.resolve(); }
  arm() { this.armed = true; this.verdict(); return Promise.resolve(); }
  lsp(msg: JsonRpcMessage) {
    const p = msg.params as { textDocument: { version: number; text?: string }; contentChanges?: { text: string }[] };
    if (msg.method === "textDocument/didOpen") this.text = p.textDocument.text!;
    else if (msg.method === "textDocument/didChange") this.text = p.contentChanges![0]!.text;
    else return;
    this.version = p.textDocument.version;
    if (this.armed) this.verdict();
  }
  private verdict() {
    if (this.text === null) return;
    const key = importedModulesOf(this.text);
    const missing = key.filter((m) => !this.snapshots.some((e) => CLOSURES[e]!.includes(m)));
    const refused = missing.length > 0;
    const status: WorkerStatus = {
      phase: refused ? "headerRefused" : "ready", version: this.version,
      header: { version: this.version, mode: refused ? "refused" : "covered", key, moduleCount: key.length, missing, ms: 1 },
      ring: { bytesQueued: 0, refused: 0 }, pool: { unused: 4, running: 0 }, dropped: 0, collision: null,
    };
    setImmediate(() => { if (!this.gone) this.onStatus(status); });
  }
  dispose() { this.gone = true; }
  terminate() { this.gone = true; }
}

const BODY = "\nexample : True := trivial\n";
const INIT_DOC = `theorem t : 1 + 1 = 2 := rfl\n`;
const MATHLIB_DOC = `import Mathlib.Basic.Real.Basic\n${BODY}`;

/** main.ts's wiring: the policy over the index, the factory's header (`relay?.lastText || initialText`), the
 * self-widen as a status sink with its "loading <label>…" callback. */
function page(index: SnapshotIndex | null, initialText: string, options: { choice?: string | null; widen?: boolean } = {}) {
  const policy = makeEditorPolicy(index, options.choice ?? null);
  const widens: string[] = [];
  let version = 1;
  let relay: LspRelay; // as in main.ts: the relay builds its first session before `relay` is assigned
  relay = new LspRelay(
    (opts) => new KernelSession(policy, relay?.lastText || initialText, opts ?? {}),
    { status: options.widen === false ? () => {} : selfWiden(() => relay, index, (target) => widens.push(entryLabel(target)), options.choice ?? null) },
    () => new Promise((r) => setImmediate(r)),
  );
  const quiet = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };
  const doc = (text: string) => ({ uri: "file:///project/Probe.lean", languageId: "lean4", version, text });
  return {
    relay, widens,
    session: () => relay.session as KernelSession,
    open: async () => { relay.fromClient({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: doc(initialText) } }); await quiet(); },
    edit: async (text: string) => {
      version += 1;
      relay.fromClient({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri: doc(text).uri, version }, contentChanges: [{ text }] } });
      await quiet();
    },
    crash: async () => { relay.session.onDied(null, "crash", "worker abort"); await quiet(); },
    close: () => { relay.clientPort.close(); relay.unload(); },
  };
}

describe("the page's self-widen over the real relay (frontend/src/self-widen.ts)", () => {
  let pages: Array<ReturnType<typeof page>> = [];
  const open = async (index: SnapshotIndex | null, text: string) => { const p = page(index, text); pages.push(p); await p.open(); return p; };
  afterEach(() => { for (const p of pages) p.close(); pages = []; });

  it.each([["the stock index", STOCK], ["no index", null]] as const)("widens again after a reboot dropped the umbrella (%s)", async (_, index) => {
    const p = await open(index, INIT_DOC);
    expect(p.session().snapshots).toEqual(["init"]);
    await p.edit(MATHLIB_DOC); // refused on the light session: widened
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "mathlib"], "ready"]);
    await p.edit(INIT_DOC);
    await p.crash(); // the import lines changed since the widen: the relay forgets its options, the policy boots light
    expect(p.session().snapshots).toEqual(["init"]);
    await p.edit(MATHLIB_DOC);
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "mathlib"], "ready"]);
    expect(p.widens).toEqual(["Mathlib", "Mathlib"]);
  });

  it.each([["the stock index", STOCK], ["no index", null]] as const)("import Lean reaches the umbrella on every path: a light session widens, a reload boots it, a crash after a switch reboots onto it (%s; HARDENING #82)", async (_, index) => {
    const LEAN_DOC = `import Lean\n${BODY}`;
    const light = await open(index, INIT_DOC);
    await light.edit(LEAN_DOC); // refused on init alone; the umbrella claims Lean, so the page widens once
    expect([light.session().snapshots, light.relay.status().phase, light.widens]).toEqual([["init", "mathlib"], "ready", ["Mathlib"]]);
    const reload = await open(index, LEAN_DOC); // the restored buffer: the policy boots the umbrella, no widen
    expect([reload.session().snapshots, reload.relay.status().phase, reload.widens]).toEqual([["init", "mathlib"], "ready", []]);
    const switched = await open(index, MATHLIB_DOC);
    await switched.edit(LEAN_DOC); // covered on the umbrella
    await switched.crash(); // no restart options to reuse: the policy re-runs on `import Lean`
    expect([switched.session().snapshots, switched.relay.status().phase, switched.relay.stats.userRestarts, switched.widens]).toEqual([["init", "mathlib"], "ready", 0, []]);
  });

  it("a Mathlib session typing a Mathlib import never swaps environments (an overlay that also claims Mathlib)", async () => {
    const tactic = "import Mathlib.Tactic\n";
    const p = await open(OVERLAY, tactic + BODY);
    const first = p.session();
    expect(first.snapshots).toEqual(["init", "mathlib"]);
    for (const partial of ["Mathlib.D", "Mathlib.Da", "Mathlib.Tactic.Bogus", "Mathlib.Data.Real.Basic"]) await p.edit(`${tactic}import ${partial}\n${BODY}`);
    expect([p.relay.stats.userRestarts, p.widens, p.session() === first, p.relay.status().phase]).toEqual([0, [], true, "ready"]);
  });

  it("a light session typing its first Mathlib import widens once, however many prefixes it is refused for", async () => {
    const p = await open(OVERLAY, INIT_DOC);
    for (const partial of ["Mathlib.D", "Mathlib.Da", "Mathlib.Dat", "Mathlib.Data.Real.Basic"]) await p.edit(`import ${partial}\n${BODY}`);
    expect([p.relay.stats.userRestarts, p.widens, p.session().snapshots, p.relay.status().phase]).toEqual([1, ["Mathlib"], ["init", "mathlib"], "ready"]);
  });

  it.each(["Aesop", "Qq", "Lean.Elab.Command"])("a Mathlib session that also imports %s widens to the overlay for import HasseView", async (other) => {
    const head = `import Mathlib.Tactic\nimport ${other}\n`;
    const p = await open(OVERLAY, head + BODY);
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "mathlib"], "ready"]);
    await p.edit(`${head}import HasseView\n${BODY}`);
    expect([p.widens, p.session().snapshots, p.relay.status().phase]).toEqual([["Mathlib + widgets"], ["init", "widgets8"], "ready"]);
  });

  it("two entries that each cover half the header never ping-pong (the first review's loop)", async () => {
    const PAIR: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [entry("init", 1), entry("mathlib", 1000, { imports: ["QED64.Essential"] }), entry("hasse", 900, { roots: ["HasseView"] })] };
    const p = await open(PAIR, `import Mathlib.Tactic\nimport HasseView\n${BODY}`);
    await p.edit(`import Mathlib.Tactic\nimport HasseView\n${BODY}-- an edit\n`);
    await p.crash();
    expect([p.relay.stats.userRestarts, p.session().snapshots, p.relay.status().phase]).toEqual([0, ["init", "hasse"], "headerRefused"]);
  });
});

// HARDENING #100: the visitor's opt-in choice lives in the policy (makeEditorPolicy(index, choice)), which the relay asks
// at every session it builds; restart options, which it forgets when the imports change, carry none. No self-widen here
// (`widen: false`): the page's selfWiden takes the choice in the page slice's own cases.
describe("the visitor's choice reaches every session through the policy (HARDENING #100)", () => {
  const INDEX_OPT: SnapshotIndex = { ...STOCK_ROOTS, snapshots: [...STOCK_ROOTS.snapshots, entry("full", 2056 * MiB, { roots: [...LEGACY_UMBRELLA_ROOTS], optIn: true })] };
  let pages: Array<ReturnType<typeof page>> = [];
  const open = async (index: SnapshotIndex | null, text: string, options: { choice?: string | null; widen?: boolean } = {}) => {
    const p = page(index, text, options);
    pages.push(p);
    await p.open();
    return p;
  };
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };
  afterEach(() => { for (const p of pages) p.close(); pages = []; });

  it("1. choice full, a restored Mathlib document: the session boots init + full, with no restart", async () => {
    const p = await open(INDEX_OPT, MATHLIB_DOC, { choice: "full", widen: false });
    expect([p.session().snapshots, p.relay.status().phase, p.relay.stats.userRestarts]).toEqual([["init", "full"], "ready", 0]);
  });

  it("2. no choice, the same document: curated", async () => {
    const p = await open(INDEX_OPT, MATHLIB_DOC, { choice: null, widen: false });
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "mathlib"], "ready"]);
  });

  it("3. choice full, an Init document: init alone; a Mathlib import is refused there, and a crash reboots onto full", async () => {
    const p = await open(INDEX_OPT, INIT_DOC, { choice: "full", widen: false });
    expect(p.session().snapshots).toEqual(["init"]);
    await p.edit(MATHLIB_DOC);
    expect(p.relay.status().phase).toBe("headerRefused");
    await p.crash();
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "full"], "ready"]);
  });

  it("4. restart options carry no choice: once the imports change, a crash reboots on the policy's list", async () => {
    const p = await open(INDEX_OPT, MATHLIB_DOC, { choice: null, widen: false });
    p.relay.restart({ snapshots: ["init", "full"] });
    await settle();
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "full"], "ready"]);
    await p.edit(`import Mathlib.Tactic\n${BODY}`);
    await p.crash();
    expect([p.session().snapshots, p.relay.status().phase]).toEqual([["init", "mathlib"], "ready"]);
  });
});

// HARDENING #100, the page's side: selfWiden (frontend/src/self-widen.ts) passes the visitor's choice to widenTarget, so
// a light session under the library widens to it (from this browser's storage), and a refusal under a loaded entry's
// roots never widens, whatever the choice (loaded roots come from the whole index: lib review #19).
describe("the self-widen under the visitor's choice (HARDENING #100)", () => {
  const INDEX = { ...STOCK_ROOTS, snapshots: [...STOCK_ROOTS.snapshots, entry("full", 2056 * MiB, { roots: [...LEGACY_UMBRELLA_ROOTS], label: "All of Mathlib (experimental)", optIn: true })] };
  let pages: Array<ReturnType<typeof page>> = [];
  const open = async (index: SnapshotIndex | null, text: string, options: { choice?: string | null; widen?: boolean } = {}) => {
    const p = page(index, text, options);
    pages.push(p);
    await p.open();
    return p;
  };
  const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r)); };
  afterEach(() => { for (const p of pages) p.close(); pages = []; });

  it("1. choice full: a light session's refused Mathlib import widens to All of Mathlib", async () => {
    const p = await open(INDEX, INIT_DOC, { choice: "full" });
    expect(p.session().snapshots).toEqual(["init"]);
    await p.edit(MATHLIB_DOC);
    expect([p.widens, p.session().snapshots, p.relay.status().phase]).toEqual([["All of Mathlib (experimental)"], ["init", "full"], "ready"]);
  });

  it("2. no choice: the same refusal widens to curated Mathlib", async () => {
    const p = await open(INDEX, INIT_DOC, { choice: null });
    await p.edit(MATHLIB_DOC);
    expect([p.widens, p.session().snapshots, p.relay.status().phase]).toEqual([["Mathlib"], ["init", "mathlib"], "ready"]);
  });

  it("3. choice full, but curated loaded by a restart: a module curated leaves out is refused, never widened (a loaded entry claims the root)", async () => {
    const p = await open(INDEX, MATHLIB_DOC, { choice: "full" });
    expect(p.session().snapshots).toEqual(["init", "full"]);
    p.relay.restart({ snapshots: ["init", "mathlib"] });
    await settle();
    expect(p.session().snapshots).toEqual(["init", "mathlib"]);
    await p.edit(`import Mathlib.CategoryTheory.Category.Basic\n${BODY}`);
    expect([p.relay.status().phase, p.widens]).toEqual(["headerRefused", []]);
  });
});

describe("index validation of the new fields", () => {
  afterEach(() => vi.unstubAllGlobals());
  const serve = (index: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(index), { status: 200 })));
  it.each([
    [{ roots: "Mathlib" }], [{ roots: [""] }], [{ roots: ["Mathlib.*"] }], [{ roots: ["a b"] }], [{ roots: [3] }],
    [{ label: 3 }], [{ initialBytes: -1 }], [{ initialBytes: "3GiB" }],
    [{ maximumBytes: 0 }], [{ maximumBytes: -GiB }], [{ maximumBytes: "8GiB" }], [{ maximumBytes: null }], [{ maximumBytes: true }],
  ])("refuses %j", async (bad) => {
    serve({ schema: "qed64.snapshot-index/v1", snapshots: [entry("o", 1, bad as Partial<SnapshotEntry>)] });
    await expect(loadSnapshotIndex()).rejects.toThrow(/malformed entry "o"/);
  });
  it("accepts the documented shape", async () => {
    serve(OVERLAY);
    await expect(loadSnapshotIndex()).resolves.toEqual(OVERLAY);
  });
  // HARDENING #99: one malformed entry nulls the whole served index, and every boot then fails, so the reader is as
  // lenient as for initialBytes. The use clamps (above); whole 64 KiB pages up to 16 GiB is the bake flag's rule.
  it.each([65536, 8 * GiB, 16 * GiB, 8e9, 8 * GiB + 0.5, 64 * GiB])("accepts maximumBytes %d: any positive finite number", async (maximumBytes) => {
    const index: SnapshotIndex = { ...FULL, snapshots: [FULL.snapshots[0]!, { ...FULL_ENTRY, maximumBytes }] };
    serve(index);
    await expect(loadSnapshotIndex()).resolves.toEqual(index);
  });
  it("refuses a maximumBytes that JSON reads as Infinity (an overflowing literal): finite is part of the rule, and the whole index is null", async () => {
    const text = JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [entry("o", 1, { maximumBytes: 987654321 })] })
      .replace('"maximumBytes":987654321', '"maximumBytes":1e400');
    expect(JSON.parse(text).snapshots[0].maximumBytes).toBe(Number.POSITIVE_INFINITY);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(text, { status: 200 })));
    await expect(loadSnapshotIndex()).rejects.toThrow(/malformed entry "o"/);
    await expect(fetchSnapshotIndex()).resolves.toBeNull();
  });
});
