// The editor's boot policy (lib/resident-session.ts; second review
// §6 amendment 15): the initial document decides the boot-only snapshot list
// and the initial memory commit — an Init-only document boots light (init
// snapshot, 256 MiB), anything naming a module under an umbrella root boots
// the umbrella at 2 GiB. The policy functions are pure functions of the text;
// the adapter itself is exercised over a fake Worker (no DOM): how it
// resolves boot inputs from policy + restart options (the reservation ceiling
// too, which an index entry may raise: HARDENING #99, also behind the real
// relay), and that its `terminate()` is the synchronous kill the relay's
// `unload()` reaches.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAXIMUM_BYTES,
  EDITOR_POLICY,
  HOLD_POLL_MS,
  ResidentSession,
  importLinesOf,
  importedModulesOf,
  initialBytesForHeader,
  initialBytesForSnapshots,
  isUmbrellaModule,
  makeEditorPolicy,
  needsMathlib,
  snapshotsForHeader,
  type ResidentHost,
  type ResidentPolicy,
} from "../../lib/resident-session";
import { LeanSession, type BootConfig, type JsonRpcMessage, type ReadyInfo, type WorkerStatus } from "../../lib/client";
import { LspRelay, type RestartOptions } from "../../lib/lsp-relay";
import type { SnapshotIndex } from "../../lib/snapshots";

const MiB = 1048576;
const GiB = 1073741824;

describe("import-line extraction", () => {
  it("keeps only import lines, with the modifiers Lean accepts on them", () => {
    const text = "-- a comment\nimport Mathlib.Data.Real.Basic\npublic import Foo.Bar\nmeta import Baz\n\nexample : True := trivial\n";
    expect(importLinesOf(text)).toEqual(["import Mathlib.Data.Real.Basic", "public import Foo.Bar", "meta import Baz"]);
    expect(importedModulesOf(text)).toEqual(["Mathlib.Data.Real.Basic", "Foo.Bar", "Baz"]);
  });
  it("a commented-out import is not an import; a half-typed one names nothing", () => {
    expect(importedModulesOf("-- import Mathlib\n")).toEqual([]);
    expect(importedModulesOf("import \n")).toEqual([]);
    expect(importedModulesOf("import")).toEqual([]);
  });
  it("reads the whole document (only import lines matter, wherever they sit)", () => {
    expect(importedModulesOf("inductive Tree (α : Type) where\n  | leaf : Tree α\n")).toEqual([]);
  });
});

describe("umbrella roots", () => {
  it("are the umbrella's roots: the aliases' (Mathlib, Batteries, MIL), QED64, and the packages whose root module the umbrella holds (HARDENING #82)", () => {
    for (const m of ["Mathlib", "Mathlib.Tactic", "Mathlib.Data.Real.Basic", "Batteries", "Batteries.Data.List.Basic", "MIL.Common", "QED64.Essential",
      "Lean", "Lean.Elab.Command", "Std", "Std.Data.HashMap", "Aesop", "Qq", "Plausible", "LeanSearchClient"]) {
      expect(isUmbrellaModule(m), m).toBe(true);
    }
  });
  it("never fuzzy-match a near-miss root, and never claim ProofWidgets, Lake or ImportGraph (their root modules are not in the umbrella)", () => {
    for (const m of ["Mathlib2.Foo", "Batteries2", "MILx.Common", "Init", "Init.Data.List", "Lean2", "ProofWidgets", "ProofWidgets.Component.HtmlDisplay", "Lake", "ImportGraph.Imports", ""]) {
      expect(isUmbrellaModule(m), m).toBe(false);
    }
  });
});

describe("snapshotsForHeader / initialBytesForHeader (the editor's policy)", () => {
  const init = "inductive Tree (α : Type) where\n  | leaf : Tree α\n\ntheorem t : True := trivial\n";
  const mathlib = "import Mathlib.Data.Real.Basic\n\nexample (a b : ℝ) : a + b = b + a := by ring\n";
  const mil = "import MIL.Common\nimport Mathlib.Data.Real.Basic\n";
  it("an Init-only document boots light: the init snapshot and a 256 MiB commit", () => {
    expect(needsMathlib(init)).toBe(false);
    expect(snapshotsForHeader(init)).toEqual(["init"]);
    expect(initialBytesForHeader(init)).toBe(256 * MiB);
    expect(snapshotsForHeader("")).toEqual(["init"]);
    expect(initialBytesForHeader("")).toBe(256 * MiB);
  });
  it("a document naming an umbrella root boots the umbrella at 2 GiB (Lean, Std, Aesop … too: HARDENING #82)", () => {
    for (const text of [mathlib, mil, "import Mathlib\n", "import Mathlib.Tactic\n", "import Batteries\n", "import QED64.Essential\n", "import Lean\n", "import Std.Data.HashMap\n", "import Aesop\n"]) {
      expect(needsMathlib(text), text).toBe(true);
      expect(snapshotsForHeader(text), text).toEqual(["init", "mathlib"]);
      expect(initialBytesForHeader(text), text).toBe(2048 * MiB);
    }
  });
  it("a header no environment the page can boot contains boots light (the kernel refuses it either way)", () => {
    for (const text of ["import Mathlib2.Foo\n", "import Mathl\n", "import ProofWidgets\n", "import Lake\n", "-- import Mathlib\n"]) {
      expect(snapshotsForHeader(text), text).toEqual(["init"]);
      expect(initialBytesForHeader(text), text).toBe(256 * MiB);
    }
  });
  it("a mixed header still boots the umbrella (the kernel reports the module it cannot cover)", () => {
    expect(snapshotsForHeader("import Mathlib.Data.Real.Basic\nimport Mathlib.Foo.Bogus\n")).toEqual(["init", "mathlib"]);
  });
  it("the editor's reservation cap is 6 GiB", () => {
    expect(DEFAULT_MAXIMUM_BYTES).toBe(6 * GiB);
  });
  it("the commit follows the snapshot list, not the header: the umbrella among the loads means 2 GiB", () => {
    expect(initialBytesForSnapshots(["init"])).toBe(256 * MiB);
    expect(initialBytesForSnapshots([])).toBe(256 * MiB);
    expect(initialBytesForSnapshots(["init", "mathlib"])).toBe(2048 * MiB);
    expect(initialBytesForSnapshots(["mathlib"])).toBe(2048 * MiB);
  });
});

/** The Worker the adapter's LeanSession spawns: enough surface for construct,
 * dispose and terminate (the same shape session-serialization.test.ts uses). */
class FakeWorker {
  static instances: FakeWorker[] = [];
  posted: unknown[] = [];
  terminated = false;
  constructor(_url: string) { FakeWorker.instances.push(this); }
  addEventListener(_type: string, _fn: (e: unknown) => void) {}
  postMessage(msg: unknown) { this.posted.push(msg); }
  terminate() { this.terminated = true; }
}

const silentUi = { busy() {}, progress() {}, idle() {} };
/** A host with exactly the policy given — none when omitted (no default: an explicit `undefined` must mean "no policy"). */
const host = (headerText: string, policy?: ResidentHost["policy"]): ResidentHost =>
  ({ artifacts: {} as ResidentHost["artifacts"], ui: silentUi, headerText, ...(policy ? { policy } : {}) });
/** The page's host: the editor's policy. */
const editorHost = (headerText: string): ResidentHost => host(headerText, EDITOR_POLICY);
const INIT_ONLY = "inductive Tree (α : Type) where\n  | leaf : Tree α\n";
const MATHLIB = "import Mathlib.Data.Real.Basic\n\nexample : True := trivial\n";
/** HARDENING #99: an index serving curated Mathlib and whole Mathlib (`full`, Phase 0's shape: a 3.5 GiB commit, an
 * 8 GiB ceiling). Both cover a Mathlib header and ties go to the smaller, so a header boots curated; `full` is reached
 * by an explicit list (a restart, a widen). */
const CAP_INDEX: SnapshotIndex = {
  schema: "qed64.snapshot-index/v1",
  snapshots: [
    { name: "init", url: "/snapshots/init.x.snapz", bytes: 100, imports: [] },
    { name: "mathlib", url: "/snapshots/mathlib.x.snapz", bytes: 1000, imports: ["QED64.Essential"] },
    { name: "full", url: "/snapshots/full.x.snapz", bytes: 2000, imports: ["QED64.Essential", "Mathlib"], roots: ["Mathlib"], initialBytes: 3584 * MiB, maximumBytes: 8 * GiB },
  ],
};

describe("ResidentSession: boot inputs (policy + restart options)", () => {
  beforeEach(() => { FakeWorker.instances.length = 0; vi.stubGlobal("Worker", FakeWorker); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("with no options the policy decides both the snapshots and the commit from the header", () => {
    const light = new ResidentSession(editorHost(INIT_ONLY));
    expect(light.snapshots).toEqual(["init"]);
    expect(light.initialBytes).toBe(256 * MiB);
    const heavy = new ResidentSession(editorHost(MATHLIB));
    expect(heavy.snapshots).toEqual(["init", "mathlib"]);
    expect(heavy.initialBytes).toBe(2048 * MiB);
    expect(heavy.maximumBytes).toBe(DEFAULT_MAXIMUM_BYTES);
  });
  it("explicit restart snapshots win over the header AND size the commit: an umbrella boot over an Init-only header commits 2 GiB", () => {
    // A remembered restart that names the umbrella (the relay's restartOpts) or the page's widen restart: what is
    // streamed is the ~1.5 GB umbrella region, and a 256 MiB commit would grow through the repeated-grow
    // path the large initial commit exists to avoid.
    const s = new ResidentSession(editorHost(INIT_ONLY), { snapshots: ["init", "mathlib"] });
    expect(s.snapshots).toEqual(["init", "mathlib"]);
    expect(s.initialBytes).toBe(2048 * MiB);
    const back = new ResidentSession(editorHost(MATHLIB), { snapshots: ["init"] });
    expect(back.snapshots).toEqual(["init"]);
    expect(back.initialBytes).toBe(256 * MiB);
  });
  it("the policy hook sees the resolved list; a one-argument policy (the seam contract's shape) still compiles and is called", () => {
    const seen: Array<[string, readonly string[]]> = [];
    const s = new ResidentSession(host(INIT_ONLY, { initialBytesFor: (h, snaps) => { seen.push([h, snaps]); return 7 * MiB; } }), { snapshots: ["init", "mathlib"] });
    expect(seen).toEqual([[INIT_ONLY, ["init", "mathlib"]]]);
    expect(s.initialBytes).toBe(7 * MiB);
    const oneArg = new ResidentSession(host(MATHLIB, { initialBytesFor: (h: string) => h.length }));
    expect(oneArg.initialBytes).toBe(MATHLIB.length);
  });
  it("without a policy the defaults are the umbrella at 2 GiB under the 6 GiB cap", () => {
    const s = new ResidentSession(host(INIT_ONLY)); // no policy at all
    expect(s.snapshots).toEqual(["init", "mathlib"]);
    expect(s.initialBytes).toBe(2048 * MiB);
    expect(s.maximumBytes).toBe(DEFAULT_MAXIMUM_BYTES);
    const capped = new ResidentSession(host(INIT_ONLY, { maximumBytes: 3 * GiB }));
    expect(capped.maximumBytes).toBe(3 * GiB);
  });
  it("the ceiling follows the list the session loads: an entry's maximumBytes raises it, every other session keeps 6 GiB (HARDENING #99)", () => {
    const policy = makeEditorPolicy(CAP_INDEX);
    const facts = (s: ResidentSession) => [s.snapshots, s.maximumBytes, s.initialBytes];
    expect(facts(new ResidentSession(host(MATHLIB, policy)))).toEqual([["init", "mathlib"], DEFAULT_MAXIMUM_BYTES, 2048 * MiB]);
    expect(facts(new ResidentSession(host(MATHLIB, policy), { snapshots: ["init", "full"] }))).toEqual([["init", "full"], 8 * GiB, 3584 * MiB]);
    expect(facts(new ResidentSession(host(INIT_ONLY, policy)))).toEqual([["init"], DEFAULT_MAXIMUM_BYTES, 256 * MiB]);
    // The stock page's spread (main.ts: its own initialBytesFor over the index policy) keeps the hook.
    const page: ResidentPolicy = { ...policy, initialBytesFor: () => 2048 * MiB };
    expect(facts(new ResidentSession(host(INIT_ONLY, page), { snapshots: ["init", "full"] }))).toEqual([["init", "full"], 8 * GiB, 2048 * MiB]);
    expect(facts(new ResidentSession(host(MATHLIB, page)))).toEqual([["init", "mathlib"], DEFAULT_MAXIMUM_BYTES, 2048 * MiB]);
  });
  it("maximumBytesFor sees the header and the resolved list, and is raise-only: a lower or non-number answer keeps the policy's own ceiling, 64 GiB clamps to 16 (HARDENING #99)", () => {
    const seen: Array<[string, readonly string[]]> = [];
    const hooked = new ResidentSession(host(INIT_ONLY, { maximumBytes: 3 * GiB, maximumBytesFor: (h, s) => { seen.push([h, s]); return 8 * GiB; } }), { snapshots: ["init", "mathlib"] });
    expect(seen).toEqual([[INIT_ONLY, ["init", "mathlib"]]]);
    expect(hooked.maximumBytes).toBe(8 * GiB);
    const ceiling = (policy: ResidentPolicy) => new ResidentSession(host(INIT_ONLY, policy), { snapshots: ["init"] }).maximumBytes;
    expect(ceiling({ maximumBytesFor: () => 4 * GiB })).toBe(DEFAULT_MAXIMUM_BYTES); // under the 6 GiB fallback: never lowered
    expect(ceiling({ maximumBytes: 3 * GiB, maximumBytesFor: () => 4 * GiB })).toBe(4 * GiB); // above a smaller own ceiling: raised
    expect(ceiling({ maximumBytes: 3 * GiB, maximumBytesFor: () => 2 * GiB })).toBe(3 * GiB);
    for (const bad of [Number.NaN, 0, -8 * GiB, Number.POSITIVE_INFINITY, undefined, "8589934592" as unknown as number]) {
      expect(ceiling({ maximumBytesFor: () => bad }), String(bad)).toBe(DEFAULT_MAXIMUM_BYTES);
      expect(ceiling({ maximumBytes: 3 * GiB, maximumBytesFor: () => bad }), String(bad)).toBe(3 * GiB);
    }
    expect(ceiling({ maximumBytesFor: () => 64 * GiB })).toBe(16 * GiB); // the runtime's declared maximum
    expect(ceiling({ maximumBytes: 20 * GiB, maximumBytesFor: () => 24 * GiB })).toBe(20 * GiB); // the clamp never lowers a policy's own ceiling
  });
  it("a raised ceiling on a small device: the commit is clamped to the device's top rung, the ceiling stands (HARDENING #99)", () => {
    vi.stubGlobal("navigator", { deviceMemory: 2 }); // memoryCandidates(): [4, 3, 2] GiB
    const s = new ResidentSession(host(INIT_ONLY, { maximumBytesFor: () => 8 * GiB, initialBytesFor: () => 5 * GiB }), { snapshots: ["init", "full"] });
    expect([s.maximumBytes, s.initialBytes]).toEqual([8 * GiB, 4 * GiB]);
  });
  it("the commit's clamp follows the raised ceiling: a commit between 6 GiB and the ceiling stands, a larger one gets the ceiling's rung (HARDENING #99)", () => {
    // Clamped to the rungs under the policy's own 6 GiB instead, every raised commit below would be 6 GiB. The editor's
    // own policy never asks for more than 6 GiB (initialBytesForEntries, ?memory=), so only a library policy shows it.
    const facts = (raised: number | undefined, wanted: number, opts: { initialBytes?: number } = {}) => {
      const s = new ResidentSession(host(INIT_ONLY, { maximumBytesFor: () => raised, initialBytesFor: () => wanted }), { snapshots: ["init", "full"], ...opts });
      return [s.maximumBytes / GiB, s.initialBytes / GiB];
    };
    for (const deviceMemory of [8, 4]) { // memoryCandidates(): [16, 12, 8, 6, 4, 3] and [8, 6, 4, 3, 2] GiB
      vi.stubGlobal("navigator", { deviceMemory });
      expect(facts(8 * GiB, 7 * GiB), `deviceMemory ${deviceMemory}`).toEqual([8, 7]);
      expect(facts(8 * GiB, 10 * GiB), `deviceMemory ${deviceMemory}`).toEqual([8, 8]);
      expect(facts(8 * GiB, 2 * GiB, { initialBytes: 10 * GiB }), `deviceMemory ${deviceMemory}`).toEqual([8, 8]); // a restart's commit too
      expect(facts(undefined, 7 * GiB), `deviceMemory ${deviceMemory}`).toEqual([6, 6]); // not raised: the 6 GiB rung, as before
    }
  });
  it("`id` is the LeanSession's and `lean` is that LeanSession (the telemetry hook `relay.session.lean`)", () => {
    const s = new ResidentSession(editorHost(INIT_ONLY));
    expect(s.lean).toBeInstanceOf(LeanSession);
    expect(s.id).toBe(s.lean.id);
    expect(FakeWorker.instances).toHaveLength(1); // one Worker per session, spawned at construction
  });
});

// HARDENING #99: the ceiling across the transitions the relay drives, which is why it is keyed on the list a session
// loads, not on restart options (the relay forgets those on a header change, and its breaker drops them).
// Real ResidentSessions behind the real LspRelay, over the editor's policy on CAP_INDEX; each session's worker calls
// are spied (no wasm, no OPFS: the prefetch finds no storage and leaves the region to the spied load), and the relay's
// clock is injected so each phase's deaths are its own.
describe("ResidentSession behind the relay: the ceiling follows the loaded entries (HARDENING #99)", () => {
  beforeEach(() => { FakeWorker.instances.length = 0; vi.stubGlobal("Worker", FakeWorker); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("a restart onto full gives 8 GiB, a crash on the same header keeps it, a header change then a crash gives curated at 6 GiB, and so does a re-arm after the breaker", async () => {
    const policy = makeEditorPolicy(CAP_INDEX);
    const artifacts: ResidentHost["artifacts"] = { runtime: { buildId: "wasm64-3ab1c6a9da03bc29" } as ResidentHost["artifacts"]["runtime"], snapshots: CAP_INDEX };
    const sessions: ResidentSession[] = [];
    const boots: Array<{ snapshots: string; memory: BootConfig["memory"] }> = [];
    let clock = 1_000_000;
    let relay: LspRelay; // as in main.ts: the relay builds its first session before `relay` is assigned
    relay = new LspRelay((opts?: RestartOptions) => {
      const s = new ResidentSession({ artifacts, ui: silentUi, policy, headerText: relay?.lastText || MATHLIB }, opts ?? {});
      // The worker reserves the top candidate it is offered (a browser that grants it): no shortfall to warn about.
      vi.spyOn(s.lean, "boot").mockImplementation(async (config) => {
        boots.push({ snapshots: s.snapshots.join("+"), memory: config.memory });
        const made = { initialBytes: config.memory.initialBytes, maximumBytes: config.memory.maximumCandidates[0]! };
        return { memory: { currentBytes: made.initialBytes, ...made, shared: true } } as ReadyInfo;
      });
      vi.spyOn(s.lean, "loadSnapshot").mockResolvedValue({ success: true, elapsedMs: 1 });
      vi.spyOn(s.lean, "arm").mockResolvedValue(undefined);
      sessions.push(s);
      return s;
    }, { status() {} }, () => Promise.resolve(), () => clock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const serving = () => vi.waitFor(() => expect(relay.state.kind).toBe("serving"));
    const current = () => relay.session as ResidentSession;
    const crash = async () => { current().lean.onDied(null, "crash", "worker abort"); await serving(); };
    const doc = (version: number, text: string) => ({ jsonrpc: "2.0" as const, method: version === 1 ? "textDocument/didOpen" : "textDocument/didChange",
      params: version === 1 ? { textDocument: { uri: "file:///p.lean", languageId: "lean4", version, text } } : { textDocument: { uri: "file:///p.lean", version }, contentChanges: [{ text }] } });
    const ceilingNow = () => [current().snapshots, current().maximumBytes];
    const CURATED = [["init", "mathlib"], DEFAULT_MAXIMUM_BYTES];
    const FULL = [["init", "full"], 8 * GiB];

    await serving();
    relay.fromClient(doc(1, MATHLIB));
    expect(ceilingNow()).toEqual(CURATED); // the header's own choice: curated, ties going to the smaller entry
    relay.restart({ snapshots: ["init", "full"] }); // the page's api.restart (or a widen) onto whole Mathlib
    await serving();
    expect(ceilingNow()).toEqual(FULL);
    await crash(); // the same import lines: the relay reuses the restart's list
    expect(ceilingNow()).toEqual(FULL);
    clock += 200_000;
    relay.fromClient(doc(2, `import Mathlib.Tactic\n${MATHLIB}`)); // the header changes: the relay forgets the restart
    await crash();
    expect(ceilingNow()).toEqual(CURATED);
    clock += 200_000;
    relay.restart({ snapshots: ["init", "full"] });
    await serving();
    expect(ceilingNow()).toEqual(FULL);
    await crash();
    await crash(); // two deaths on full: rebooted on full each time
    expect(ceilingNow()).toEqual(FULL);
    current().lean.onDied(null, "crash", "worker abort"); // the third in 120 s: the breaker trips and drops the restart
    expect([relay.state.kind, relay.stats.breakerTrips, relay.restartOpts]).toEqual(["halted", 1, null]);
    expect(relay.rearm()).toBe(true);
    await serving();
    expect(ceilingNow()).toEqual(CURATED);

    // Every boot asked the worker for the ladder under its session's ceiling, with the commit its entries declare.
    const ladder = (top: number) => [16, 12, 8, 6, 4, 3].map((g) => g * GiB).filter((b) => b <= top);
    const curated = { snapshots: "init+mathlib", memory: { initialBytes: 2048 * MiB, maximumCandidates: ladder(6 * GiB) } };
    const full = { snapshots: "init+full", memory: { initialBytes: 3584 * MiB, maximumCandidates: ladder(8 * GiB) } };
    expect(boots).toEqual([curated, full, full, curated, full, full, full, curated]);
    expect(sessions.map((s) => s.maximumBytes / GiB)).toEqual([6, 8, 8, 6, 8, 8, 8, 6]);
    expect(relay.stats).toMatchObject({ userRestarts: 2, workerDeaths: 5, breakerTrips: 1 });
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("asks for a memory ceiling"))).toEqual([]);
    relay.unload();
    relay.clientPort.close();
  });
});

describe("ResidentSession: terminate() is the synchronous kill (the relay's unload seam)", () => {
  beforeEach(() => { FakeWorker.instances.length = 0; vi.stubGlobal("Worker", FakeWorker); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("terminate() kills the Worker inside the caller's turn — no timer, no await", () => {
    const s = new ResidentSession(editorHost(MATHLIB));
    const w = FakeWorker.instances[0]!;
    s.terminate();
    expect(w.terminated).toBe(true); // before any timer could run
  });
  it("dispose() alone defers the kill 250 ms behind a timer a closing document never runs — why unload() must also terminate()", () => {
    const s = new ResidentSession(editorHost(MATHLIB));
    const w = FakeWorker.instances[0]!;
    s.dispose();
    expect(w.terminated).toBe(false);
    vi.advanceTimersByTime(249);
    expect(w.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(w.terminated).toBe(true);
  });
  it("dispose() then terminate() — the relay's unload order — kills at once, never emits a death, and the late timer is inert", () => {
    const s = new ResidentSession(editorHost(MATHLIB));
    const w = FakeWorker.instances[0]!;
    let deaths = 0;
    s.onDied = () => { deaths += 1; };
    s.dispose();
    s.terminate();
    expect(w.terminated).toBe(true);
    expect(() => s.terminate()).not.toThrow(); // idempotent
    vi.advanceTimersByTime(1000);
    expect(deaths).toBe(0);
  });
});

describe("ResidentSession: a stack-overflow death names the line Lean was checking (HARDENING #72)", () => {
  beforeEach(() => { FakeWorker.instances.length = 0; vi.stubGlobal("Worker", FakeWorker); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const progress = (...lines: number[]): JsonRpcMessage => ({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri: "file:///x.lean", version: 3 }, processing: lines.map((line) => ({ range: { start: { line, character: 0 }, end: { line: 9, character: 0 } }, kind: 1 })) } });
  const STACK = "a Lean thread ran out of the browser's stack (RangeError: Maximum call stack size exceeded)";

  it("the first processing range's start line of the LAST fileProgress forwarded; the frame still reaches the host", () => {
    const s = new ResidentSession(editorHost(INIT_ONLY));
    const seen: unknown[] = [];
    const causes: unknown[] = [];
    s.onLsp = (m) => seen.push(m.method);
    s.onDied = (_c, _r, _m, cause) => causes.push(cause);
    s.lean.onLsp(progress(2, 5));
    const withFatal = progress(1, 4, 7) as { params: { processing: { kind: number }[] } };
    withFatal.params.processing[0]!.kind = 2; // a fatal error's range is not where Lean is checking
    s.lean.onLsp(withFatal as JsonRpcMessage);
    s.lean.onDied(null, "crash", STACK);
    expect(seen).toEqual(["$/lean/fileProgress", "$/lean/fileProgress"]);
    expect(causes).toEqual([{ kind: "other", stage: "runtime", code: "ENGINE_STACK_OVERFLOW", message: STACK, line: 4 }]);
  });
  it("no line when the last fileProgress listed nothing, or none came; and only a stack death gets one", () => {
    const done = new ResidentSession(editorHost(INIT_ONLY));
    const causes: unknown[] = [];
    done.onDied = (_c, _r, _m, cause) => causes.push(cause);
    done.lean.onLsp(progress(4));
    done.lean.onLsp(progress());
    done.lean.onDied(null, "crash", STACK);
    const none = new ResidentSession(editorHost(INIT_ONLY));
    none.onDied = (_c, _r, _m, cause) => causes.push(cause);
    none.lean.onDied(null, "crash", STACK);
    const other = new ResidentSession(editorHost(INIT_ONLY));
    other.onDied = (_c, _r, _m, cause) => causes.push(cause);
    other.lean.onLsp(progress(4));
    other.lean.onDied(null, "abort", "boom");
    expect(causes.map((c) => (c as { line?: number }).line)).toEqual([undefined, undefined, undefined]);
    expect(causes.map((c) => (c as { code?: string }).code)).toEqual(["ENGINE_STACK_OVERFLOW", "ENGINE_STACK_OVERFLOW", "abort"]);
  });
});

describe("ResidentSession: edit back-pressure is fed by the worker's status (docs/EMBEDDING.md §7.8)", () => {
  beforeEach(() => { FakeWorker.instances.length = 0; vi.stubGlobal("Worker", FakeWorker); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const status = (unused: number, running: number): WorkerStatus => ({ phase: "ready", version: 1, header: null, ring: { bytesQueued: 0, refused: 0 }, pool: { unused, running, parked: 0 }, dropped: 0, collision: null });
  const change = (version: number, text: string) => ({ jsonrpc: "2.0" as const, method: "textDocument/didChange", params: { textDocument: { uri: "file:///a.lean", version }, contentChanges: [{ text }] } });
  const lspFrames = (w: FakeWorker) => w.posted.filter((m) => (m as { type?: string }).type === "lsp");

  it("a status with fewer than 6 free Workers holds the next change; the host's hook (attached after construction, as the relay does) still sees every status; a drained status releases it; the record and the log say so", () => {
    const s = new ResidentSession(editorHost(MATHLIB));
    const w = FakeWorker.instances[0]!;
    const seen: number[] = [];
    s.onStatus = (st) => seen.push(st.pool.unused);
    expect(s.onStatus).toBeTypeOf("function");
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    s.lean.onStatus(status(3, 21));
    expect(seen).toEqual([3]);
    s.lsp(change(2, "a"));
    expect(lspFrames(w)).toHaveLength(0);
    expect(s.backPressure).toEqual({ holds: 1, releases: 0, caps: 0, waits: 0, cancelled: 0, superseded: 0 });
    vi.advanceTimersByTime(700);
    s.lean.onStatus(status(14, 10)); // drained, but inside the 1 s memory of the pressured status
    expect(lspFrames(w)).toHaveLength(0);
    vi.advanceTimersByTime(300);
    s.lean.onStatus(status(14, 10));
    expect(seen).toEqual([3, 14, 14]);
    expect(lspFrames(w)).toHaveLength(1);
    expect(s.backPressure).toEqual({ holds: 1, releases: 1, caps: 0, waits: 0, cancelled: 0, superseded: 0 });
    expect(debug.mock.calls.map((c) => String(c[0]))).toEqual([
      "[qed64] edit back-pressure: holding the newest change (pool unused 3, running 21; 0 frames queued, 0 requests in flight)",
      "[qed64] edit back-pressure: released after 1000 ms (pool unused 14, running 10; 0 frames queued, 0 requests in flight)",
    ]);
    debug.mockRestore();
  });
  it("`editBackPressure: { minFreeWorkers: 0 }` disables the hold; `maxHoldMs` is the cap, after which the newest change goes", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const off = new ResidentSession({ ...editorHost(MATHLIB), editBackPressure: { minFreeWorkers: 0 } });
    off.lean.onStatus(status(0, 30));
    off.lsp(change(2, "a"));
    expect(lspFrames(FakeWorker.instances[0]!)).toHaveLength(1);
    expect(off.backPressure).toEqual({ holds: 0, releases: 0, caps: 0, waits: 0, cancelled: 0, superseded: 0 });
    const capped = new ResidentSession({ ...editorHost(MATHLIB), editBackPressure: { maxHoldMs: 1000 } });
    const w = FakeWorker.instances[1]!;
    capped.lean.onStatus(status(0, 30));
    capped.lsp(change(2, "a"));
    capped.lsp(change(3, "ab"));
    expect(lspFrames(w)).toHaveLength(0);
    vi.advanceTimersByTime(999);
    expect(lspFrames(w)).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(lspFrames(w).map((m) => ((m as { msg: { params: { textDocument: { version: number } } } }).msg.params.textDocument.version))).toEqual([3]);
    expect(capped.backPressure).toEqual({ holds: 1, releases: 0, caps: 1, waits: 0, cancelled: 0, superseded: 0 });
    debug.mockRestore();
  });
  it("while a change is held for the pool the session asks the worker for telemetry every 250 ms (the worker re-emits its status when the pool changed), and stops at the release, the cap, or dispose", () => {
    expect(HOLD_POLL_MS).toBe(250);
    const s = new ResidentSession({ ...editorHost(MATHLIB), editBackPressure: { maxHoldMs: 1000 } });
    const w = FakeWorker.instances[0]!;
    const telemetry = () => w.posted.filter((m) => (m as { type?: string }).type === "telemetry").length;
    s.lean.onStatus(status(2, 22));
    s.lsp(change(2, "a")); // held
    expect(telemetry()).toBe(0);
    vi.advanceTimersByTime(250);
    expect(telemetry()).toBe(1);
    vi.advanceTimersByTime(500);
    expect(telemetry()).toBe(3);
    vi.advanceTimersByTime(250); // 1000: the cap (armed before the poll, so it fires first and stops it)
    expect(s.backPressure.caps).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(telemetry()).toBe(3); // none after the cap
    s.lean.onStatus(status(1, 23));
    vi.advanceTimersByTime(300);
    s.lsp(change(3, "ab")); // the window the cap opened closed at 1300: quiet, pressured: held again
    vi.advanceTimersByTime(500);
    expect(telemetry()).toBe(5);
    s.dispose();
    vi.advanceTimersByTime(2000);
    expect(telemetry()).toBe(5);
  });
  it("replies settle the request slots through the host's lsp hook (attached after construction, as the relay does); a queued request's cancellation and a superseded one are answered here and counted", () => {
    const s = new ResidentSession({ ...editorHost(MATHLIB), editBackPressure: { maxInFlightRequests: 1 } });
    const w = FakeWorker.instances[0]!;
    const replies: Array<{ id?: unknown; code?: number }> = [];
    s.onLsp = (m) => replies.push({ id: m.id, code: (m as { error?: { code: number } }).error?.code });
    const req = (id: number, method = "$/lean/plainGoal") => ({ jsonrpc: "2.0" as const, id, method, params: { textDocument: { uri: "file:///a.lean" }, position: { line: 0, character: 0 } } });
    s.lsp(req(1));
    s.lsp(req(2)); // waits for the slot
    s.lsp(req(3, "textDocument/semanticTokens/full"));
    expect(lspFrames(w)).toHaveLength(1);
    s.lsp({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 2 } });
    s.lsp(change(2, "a")); // ahead of the waiting tokens request, which is answered ContentModified
    expect(replies).toEqual([{ id: 2, code: -32800 }, { id: 3, code: -32801 }]);
    expect(s.backPressure).toMatchObject({ waits: 2, cancelled: 1, superseded: 1 });
    s.lean.onLsp({ jsonrpc: "2.0", id: 1, result: null }); // the worker's reply: the slot frees
    expect(replies.at(-1)).toEqual({ id: 1, code: undefined });
    s.lsp(req(4));
    expect(lspFrames(w)).toHaveLength(3); // request 1, the change, request 4
  });
});
