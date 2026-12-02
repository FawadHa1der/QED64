// The resident LSP front door (public/workers/lsp-front-door.js) is the
// worker-side machine of docs/history/ARCHITECTURE-REEVALUATION-2-2026-09-02.md §2.4,
// exercised here as the pure reducer it is (§7 day 5 exit: queue-until-open,
// re-open rebasing, allowlist, coalesce newest) plus the bug-class rows that
// name it (§4 rows 6 and 8), and once through the REAL worker host in a vm
// sandbox (the ring-writer.test.ts pattern) for the `lsp` dispatch wiring.
import { describe, expect, it, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import "../../public/workers/lsp-front-door.js";
import { deathCause } from "../../lib/failure";
import { UMBRELLA_ALIASES } from "../../lib/snapshots";

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };
type Frame = { kind: "client"; msg: Msg; replay?: boolean } | { kind: "server"; msg: Msg } | { kind: "booted" } | { kind: "ring"; busy: boolean } | { kind: "died" };
interface Status { phase: string; version: number | null; header: { mode: string } | null; collision: { names: string[]; version: number | null } | null; dropped: number }
interface Result { state: unknown; ringWrites: Msg[]; replies: Msg[]; startLoop: boolean; statusDelta: Status }
type Posted = { protocol?: number; type: string; kind?: string; msg?: Msg; requestId?: string; phase?: string; result?: { operation: string; open?: boolean }; error?: { code: string; message: string; recoverable: boolean } };
interface FrontDoor {
  initialState(): unknown;
  step(state: unknown, frame: Frame): Result;
  SERVER_CAPABILITIES: { textDocumentSync: { change: number } };
  FORWARDED_NOTIFICATIONS: Set<string>;
  UMBRELLA_ALIASES: Set<string>;
}
const FD = (globalThis as unknown as { Qed64LspFrontDoor: FrontDoor }).Qed64LspFrontDoor;

const URI = "file:///project/Probe.lean";
const initialize = (id = 1): Msg => ({ jsonrpc: "2.0", id, method: "initialize", params: { processId: null, capabilities: {} } });
const didOpen = (version: number, text: string, uri = URI): Msg => ({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "lean4", version, text } } });
const didChange = (version: number, text: string, uri = URI): Msg => ({ jsonrpc: "2.0", method: "textDocument/didChange", params: { textDocument: { uri, version }, contentChanges: [{ text }] } });
const request = (id: number, method: string, params: unknown = { textDocument: { uri: URI } }): Msg => ({ jsonrpc: "2.0", id, method, params });
const notification = (method: string, params: unknown = {}): Msg => ({ jsonrpc: "2.0", method, params });
const fileProgress = (version: number, processing: number): Msg => ({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri: URI, version }, processing: Array.from({ length: processing }, () => ({ range: {}, kind: 1 })) } });
// `key` is the kernel's normalized header key (patch 0032 qed64HeaderKey: Init first, de-duplicated, stringified).
const headerStatus = (version: number, mode: string, key: string[] = ["Init"]): Msg => ({ jsonrpc: "2.0", method: "$/qed64/headerStatus", params: { version, mode, key, moduleCount: key.length, missing: [], ms: 1 } });
const textOf = (m: Msg) => ((m.params as { contentChanges?: { text: string }[]; textDocument?: { text?: string } }).contentChanges?.[0]?.text ?? (m.params as { textDocument: { text?: string } }).textDocument.text);
const versionOf = (m: Msg) => (m.params as { textDocument: { version: number } }).textDocument.version;

/** A scripted run: feed frames in order, collect every effect. */
function run(frames: Frame[], from: unknown = FD.initialState()) {
  let state = from;
  const ring: Msg[] = [];
  const replies: Msg[] = [];
  const starts: number[] = [];
  let status: Status | null = null;
  frames.forEach((f, i) => {
    const r = FD.step(state, f);
    state = r.state;
    ring.push(...r.ringWrites);
    replies.push(...r.replies);
    if (r.startLoop) starts.push(i);
    status = r.statusDelta;
  });
  return { state, ring, replies, starts, status: status! };
}

describe("front door: initialize / shutdown", () => {
  it("answers initialize from the table with full-text sync (change = 1) and caches it; a replay is cached only", () => {
    const { replies, ring } = run([{ kind: "client", msg: initialize(7) }]);
    expect(ring).toEqual([]);
    expect(replies).toHaveLength(1);
    const result = replies[0]!.result as { capabilities: { textDocumentSync: { change: number } }; serverInfo: { name: string } };
    expect(replies[0]!.id).toBe(7);
    expect(result.capabilities.textDocumentSync.change).toBe(1);
    expect(FD.SERVER_CAPABILITIES.textDocumentSync.change).toBe(1);
    const replay = run([{ kind: "client", msg: initialize(8), replay: true }]);
    expect(replay.replies).toEqual([]);
  });
  it("answers shutdown null and drops exit", () => {
    const { replies, status } = run([{ kind: "client", msg: request(3, "shutdown", undefined) }, { kind: "client", msg: notification("exit") }]);
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 3, result: null }]);
    expect(status.dropped).toBe(1);
  });
});

describe("front door: queue until open (§6 amendment 20; §4 row 6)", () => {
  it("queues everything from script load; the first didOpen after boot starts the loop with initialize + didOpen", () => {
    const { ring, starts, status } = run([
      { kind: "client", msg: initialize() },
      { kind: "client", msg: didOpen(1, "A") },
      { kind: "client", msg: request(2, "textDocument/semanticTokens/full") },
    ]);
    expect(ring).toEqual([]); // still booting
    expect(starts).toEqual([]);
    expect(status.phase).toBe("booting");
    const after = run([{ kind: "booted" }], run([
      { kind: "client", msg: initialize() },
      { kind: "client", msg: didOpen(1, "A") },
      { kind: "client", msg: request(2, "textDocument/semanticTokens/full") },
    ]).state);
    expect(after.starts).toEqual([0]);
    expect(after.ring.map((m) => m.method)).toEqual(["initialize", "textDocument/didOpen", "textDocument/semanticTokens/full"]);
    expect(after.ring[0]!.id).toBe(1); // the client's initialize id, its params
    expect(after.status.phase).toBe("starting");
  });
  it("queued v2, v3 + open at v1 → the ring sees didOpen(v1) then didChange(v3) only (newest wins)", () => {
    const { ring } = run([
      { kind: "client", msg: didOpen(1, "A") },
      { kind: "client", msg: didChange(2, "AB") },
      { kind: "client", msg: didChange(3, "ABC") },
      { kind: "booted" },
    ]);
    expect(ring.map((m) => m.method)).toEqual(["initialize", "textDocument/didOpen", "textDocument/didChange"]);
    expect(versionOf(ring[1]!)).toBe(1);
    expect(versionOf(ring[2]!)).toBe(3);
    expect(textOf(ring[2]!)).toBe("ABC");
  });
  it("a didChange queued before a booting worker's open at a later version is dropped (already in the open text)", () => {
    // The relay's replay after a crash: queued client edits, then initialize
    // (replay) + didOpen carrying the latest text at the latest version.
    const { ring, status } = run([
      { kind: "client", msg: didChange(5, "E") },
      { kind: "client", msg: didChange(6, "EF") },
      { kind: "client", msg: initialize(1), replay: true },
      { kind: "client", msg: didOpen(6, "EF") },
      { kind: "booted" },
    ]);
    expect(ring.map((m) => m.method)).toEqual(["initialize", "textDocument/didOpen"]);
    expect(versionOf(ring[1]!)).toBe(6);
    expect(status.version).toBe(6);
  });
  it("a request queued before the didOpen lands after the opening sequence (nothing between initialize and didOpen)", () => {
    const { ring } = run([
      { kind: "booted" },
      { kind: "client", msg: request(9, "$/lean/rpc/connect") },
      { kind: "client", msg: didOpen(1, "A") },
    ]);
    expect(ring.map((m) => m.method)).toEqual(["initialize", "textDocument/didOpen", "$/lean/rpc/connect"]);
  });
  it("a didOpen queued behind an older document's frames supersedes them (a level switch during boot)", () => {
    const { ring } = run([
      { kind: "client", msg: didOpen(1, "A", "file:///a.lean") },
      { kind: "client", msg: didChange(3, "AAA", "file:///a.lean") },
      { kind: "client", msg: didOpen(1, "B", "file:///b.lean") },
      { kind: "booted" },
    ]);
    expect(ring.map((m) => m.method)).toEqual(["initialize", "textDocument/didOpen"]);
    expect(textOf(ring[1]!)).toBe("B");
  });
});

describe("front door: re-open rebasing (§6 second pass 1)", () => {
  const opened = run([{ kind: "booted" }, { kind: "client", msg: initialize() }, { kind: "client", msg: didOpen(1, "A") }, { kind: "client", msg: didChange(2, "AB") }, { kind: "client", msg: didChange(3, "ABC") }]);
  it("a didOpen on a live loop becomes a full-text didChange continuing the worker's version sequence", () => {
    const r = run([{ kind: "client", msg: didOpen(1, "NEXT", "file:///level2.lean") }], opened.state);
    expect(r.starts).toEqual([]);
    expect(r.ring).toHaveLength(1);
    expect(r.ring[0]!.method).toBe("textDocument/didChange");
    expect(versionOf(r.ring[0]!)).toBe(4); // lastVersion 3 + 1
    expect(textOf(r.ring[0]!)).toBe("NEXT");
    expect((r.ring[0]!.params as { textDocument: { uri: string } }).textDocument.uri).toBe("file:///level2.lean");
    expect(r.status.version).toBe(1); // client space
  });
  it("later client versions are shifted outbound and worker versions shifted back inbound, on every versioned field", () => {
    const r = run([
      { kind: "client", msg: didOpen(1, "NEXT") },
      { kind: "client", msg: didChange(2, "NEXT!") },
      { kind: "client", msg: request(5, "textDocument/waitForDiagnostics", { uri: URI, version: 2 }) },
      { kind: "server", msg: fileProgress(5, 1) },
      { kind: "server", msg: { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: URI, version: 5, diagnostics: [] } } },
      { kind: "server", msg: { jsonrpc: "2.0", method: "$/lean/ileanInfoFinal", params: { version: 5, references: {} } } },
      { kind: "server", msg: headerStatus(4, "covered") },
      { kind: "server", msg: fileProgress(5, 0) },
    ], opened.state);
    expect(versionOf(r.ring[1]!)).toBe(5);
    expect((r.ring[2]!.params as { version: number }).version).toBe(5);
    expect(versionOf(r.replies[0]!)).toBe(2);
    expect((r.replies[1]!.params as { version: number }).version).toBe(2);
    expect((r.replies[2]!.params as { version: number }).version).toBe(2);
    expect((r.replies[3]!.params as { version: number }).version).toBe(1);
    expect(r.status.phase).toBe("ready");
    expect(r.status.version).toBe(2);
  });
  it("without a re-open nothing is shifted", () => {
    const r = run([{ kind: "server", msg: fileProgress(3, 0) }], opened.state);
    expect(versionOf(r.replies[0]!)).toBe(3);
    expect(r.status.phase).toBe("ready");
  });
  it("a re-open at the SAME client version after a drain is not ready until the NEW version drains (no false ready on a level switch)", () => {
    // Level 1 opened at v1 and fully elaborated; level 2 re-opens at v1.
    const drained = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, "L1") }, { kind: "server", msg: fileProgress(1, 0) }]);
    expect(drained.status.phase).toBe("ready");
    const reopened = run([{ kind: "client", msg: didOpen(1, "L2", "file:///level2.lean") }], drained.state);
    expect(reopened.ring.map((m) => m.method)).toEqual(["textDocument/didChange"]);
    expect(versionOf(reopened.ring[0]!)).toBe(2); // worker space: lastVersion 1 + 1
    expect(reopened.status.phase).toBe("elaborating");
    expect(reopened.status.version).toBe(1);
    // A late drain for the OLD document (worker v1) must not read as ready either.
    expect(run([{ kind: "server", msg: fileProgress(1, 0) }], reopened.state).status.phase).toBe("elaborating");
    // Only the new version's drain (worker v2 = client v1) is ready.
    const ready = run([{ kind: "server", msg: fileProgress(2, 0) }], reopened.state);
    expect(ready.status.phase).toBe("ready");
    expect(versionOf(ready.replies[0]!)).toBe(1);
    // The same with edits in between: level 1 drained at v3, level 2 opened at v1 and edited to v3.
    const l1 = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, "A") }, { kind: "client", msg: didChange(3, "ABC") }, { kind: "server", msg: fileProgress(3, 0) }]);
    expect(l1.status.phase).toBe("ready");
    const l2 = run([{ kind: "client", msg: didOpen(1, "B", "file:///level2.lean") }, { kind: "client", msg: didChange(3, "BCD", "file:///level2.lean") }], l1.state);
    expect(l2.status.phase).toBe("elaborating");
    expect(versionOf(l2.ring[1]!)).toBe(6); // base 3: client v3 → worker v6
    expect(run([{ kind: "server", msg: fileProgress(6, 0) }], l2.state).status.phase).toBe("ready");
  });
});

describe("front door: allowlist (§5 Watchdog Parity; K-iv)", () => {
  const opened = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, "A") }]);
  it("forwards exactly the five notifications FileWorker.handleNotification dispatches plus every request", () => {
    expect([...FD.FORWARDED_NOTIFICATIONS].sort()).toEqual(["$/cancelRequest", "$/lean/rpc/keepAlive", "$/lean/rpc/release", "$/lean/staleDependency", "textDocument/didChange"].sort());
    const r = run([
      { kind: "client", msg: notification("initialized") },
      { kind: "client", msg: notification("$/setTrace", { value: "off" }) },
      { kind: "client", msg: notification("workspace/didChangeConfiguration", { settings: {} }) },
      { kind: "client", msg: notification("textDocument/didClose", { textDocument: { uri: URI } }) },
      { kind: "client", msg: notification("textDocument/didSave", { textDocument: { uri: URI } }) },
      { kind: "client", msg: notification("$/lean/rpc/keepAlive", { uri: URI, sessionId: "1" }) },
      { kind: "client", msg: notification("$/cancelRequest", { id: 4 }) },
      { kind: "client", msg: request(4, "textDocument/hover") },
      { kind: "client", msg: { jsonrpc: "2.0", id: 77, result: { applied: true } } }, // a client response to a server request
    ], opened.state);
    expect(r.ring.map((m) => m.method ?? "response")).toEqual(["$/lean/rpc/keepAlive", "$/cancelRequest", "textDocument/hover", "response"]);
    expect(r.status.dropped).toBe(5);
  });
});

describe("front door: ring backpressure (§2.4 coalesce newest)", () => {
  const opened = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, "A") }]);
  it("while the ring is parked a didChange replaces the held didChange at its arrival position; the drain flushes in order", () => {
    const r = run([
      { kind: "ring", busy: true },
      { kind: "client", msg: didChange(2, "AB") },
      { kind: "client", msg: request(6, "textDocument/hover") },
      { kind: "client", msg: didChange(3, "ABC") },
      { kind: "ring", busy: false },
      { kind: "client", msg: didChange(4, "ABCD") },
    ], opened.state);
    expect(r.ring.map((m) => `${m.method}${m.method === "textDocument/didChange" ? versionOf(m) : ""}`)).toEqual(["textDocument/hover", "textDocument/didChange3", "textDocument/didChange4"]);
    expect(r.status.version).toBe(4);
  });
});

describe("front door: status (§2.2(e); §4 row 8)", () => {
  it("refused header, body edit, covered header + drain → ready; refusal persists across body-only versions", () => {
    const opened = run([{ kind: "booted" }, { kind: "client", msg: didOpen(5, "import Bogus\nx") }]);
    const refused = run([{ kind: "server", msg: headerStatus(5, "refused") }, { kind: "server", msg: fileProgress(5, 0) }], opened.state);
    expect(refused.status.phase).toBe("headerRefused");
    expect(refused.status.header!.mode).toBe("refused");
    // Body-only edit: a ring write goes out; no new headerStatus arrives (Lean's `unchanged` path).
    const edited = run([{ kind: "client", msg: didChange(6, "import Bogus\nxy") }], refused.state);
    expect(edited.ring).toHaveLength(1);
    expect(edited.status.phase).toBe("elaborating");
    const drained = run([{ kind: "server", msg: fileProgress(6, 0) }], edited.state);
    expect(drained.status.phase).toBe("headerRefused");
    // Header fixed: covered verdict at v7, then the drain → ready.
    const fixed = run([{ kind: "client", msg: didChange(7, "import Init\nxy") }, { kind: "server", msg: headerStatus(7, "covered") }, { kind: "server", msg: fileProgress(7, 2) }], drained.state);
    expect(fixed.status.phase).toBe("elaborating");
    const ready = run([{ kind: "server", msg: fileProgress(7, 0) }], fixed.state);
    expect(ready.status.phase).toBe("ready");
    expect(ready.status.header!.mode).toBe("covered");
  });
  it("a drain for an older version is not ready; death is terminal", () => {
    const opened = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, "A") }, { kind: "client", msg: didChange(2, "AB") }]);
    expect(run([{ kind: "server", msg: fileProgress(1, 0) }], opened.state).status.phase).toBe("elaborating");
    const dead = run([{ kind: "died" }, { kind: "client", msg: didChange(3, "ABC") }], opened.state);
    expect(dead.status.phase).toBe("dead");
    expect(dead.ring).toEqual([]);
    expect(dead.status.dropped).toBe(1);
  });
  it("the reducer does not mutate its input state", () => {
    const s0 = FD.initialState();
    const snapshot = JSON.stringify(s0);
    run([{ kind: "client", msg: didOpen(1, "A") }, { kind: "booted" }, { kind: "client", msg: didChange(2, "AB") }], s0);
    expect(JSON.stringify(s0)).toBe(snapshot);
  });
});

describe("front door: umbrella collisions (§3 row 8; HARDENING #42/#43)", () => {
  type Diag = { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity: number; source?: string; message: string };
  const publish = (version: number, diagnostics: Diag[]): Msg => ({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: URI, version, diagnostics } });
  const declared = (name: string, line: number): Diag => ({ range: { start: { line, character: 10 }, end: { line, character: 14 } }, severity: 1, message: `'${name}' has already been declared` });
  const TEXT = "-- a comment first\nimport Mathlib.Algebra.Algebra.Basic\n\ninductive Tree (α : Type) where\n  | leaf : Tree α\n";
  const covered = (): { state: unknown } => run([{ kind: "booted" }, { kind: "client", msg: initialize(1) }, { kind: "client", msg: didOpen(1, TEXT) }, { kind: "server", msg: headerStatus(1, "covered") }]);

  it("under a covered header an 'already declared' burst sets the collision fact and rides ONE information note inside the worker's own publish", () => {
    const burst = publish(1, [declared("Tree", 3), declared("Tree.size", 6), declared("Tree", 9)]);
    const before = JSON.stringify(burst);
    const r = run([{ kind: "server", msg: burst }], covered().state);
    expect(r.status.collision).toEqual({ names: ["Tree", "Tree.size"], version: 1 });
    expect(r.replies).toHaveLength(1);
    const diags = (r.replies[0]!.params as { diagnostics: Diag[] }).diagnostics;
    expect(diags).toHaveLength(4); // the worker's three errors, then the note — never a separate publish (HARDENING #42)
    const note = diags[3]!;
    expect(note.severity).toBe(3);
    expect(note.source).toBe("QED64");
    expect(note.range).toEqual({ start: { line: 1, character: 0 }, end: { line: 1, character: "import Mathlib.Algebra.Algebra.Basic".length } }); // the header line, not line 0
    expect(note.message).toMatch(/^Already declared in the preloaded environment: Tree, Tree\.size\. /);
    expect(note.message).toContain("MyTree");
    // Neutral (D1): lean4game and the proof sheets run this front door, and nothing is offered.
    expect(note.message).not.toMatch(/Mathlib|live\.lean-lang\.org|exact imports|GB|status pill/);
    expect(JSON.stringify(burst)).toBe(before); // the input frame is not mutated (step is pure)
  });
  it("a later clean burst clears the fact and carries no note; a repeated collision burst re-appends it", () => {
    const collided = run([{ kind: "server", msg: publish(1, [declared("Tree", 3)]) }], covered().state);
    expect(collided.status.collision).not.toBeNull();
    const clean = run([{ kind: "client", msg: didChange(2, TEXT.replace("Tree", "MyTree")) }, { kind: "server", msg: publish(2, []) }], collided.state);
    expect(clean.status.collision).toBeNull();
    expect((clean.replies[0]!.params as { diagnostics: Diag[] }).diagnostics).toEqual([]);
    const again = run([{ kind: "server", msg: publish(2, [declared("Tree", 3)]) }], clean.state);
    expect(again.status.collision).toEqual({ names: ["Tree"], version: 2 });
    expect((again.replies[0]!.params as { diagnostics: Diag[] }).diagnostics).toHaveLength(2);
  });
  it("an exact session cannot collide: the same burst under an 'exact' verdict sets nothing and adds nothing", () => {
    const exact = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, TEXT) }, { kind: "server", msg: headerStatus(1, "exact") }]);
    const r = run([{ kind: "server", msg: publish(1, [declared("Tree", 3)]) }], exact.state);
    expect(r.status.collision).toBeNull();
    expect((r.replies[0]!.params as { diagnostics: Diag[] }).diagnostics).toHaveLength(1);
    // Likewise with no verdict yet, and for a user's own duplicate under a refused header.
    const none = run([{ kind: "booted" }, { kind: "client", msg: didOpen(1, TEXT) }, { kind: "server", msg: publish(1, [declared("Tree", 3)]) }]);
    expect(none.status.collision).toBeNull();
    expect((none.replies.at(-1)!.params as { diagnostics: Diag[] }).diagnostics).toHaveLength(1);
  });
  it("the note follows the header line of the text the worker holds, in client version space after a re-open", () => {
    const reopened = run([{ kind: "client", msg: didOpen(1, "import Mathlib.Data.Nat.Basic\ndef Tree := 1\n", "file:///level2.lean") }, { kind: "server", msg: headerStatus(2, "covered") }], covered().state);
    const r = run([{ kind: "server", msg: publish(2, [declared("Tree", 1)]) }], reopened.state); // worker v2 (lastVersion 1 + 1) = client v1
    expect(r.status.collision).toEqual({ names: ["Tree"], version: 1 });
    const note = (r.replies[0]!.params as { diagnostics: Diag[] }).diagnostics[1]!;
    expect(note.range.start.line).toBe(0);
    expect(note.range.end.character).toBe("import Mathlib.Data.Nat.Basic".length);
  });

  // Pump-removal assessment gap 1: `import Mathlib` resolves as COVERED (an
  // umbrella alias), but an alias-only header's preloaded environment is what
  // it names. The gate is the kernel's normalized key, not the header text.
  const ALIAS_TEXT = "import Mathlib\n\ninductive Tree (α : Type) where\n  | leaf : Tree α\n";
  const withKey = (key: string[], text = ALIAS_TEXT) => run([{ kind: "booted" }, { kind: "client", msg: initialize(1) }, { kind: "client", msg: didOpen(1, text) }, { kind: "server", msg: headerStatus(1, "covered", key) }]);
  it("an alias-only header (Init + any of the four umbrella aliases) sets NO collision fact and rides NO note: the duplicate is the user's own", () => {
    expect([...FD.UMBRELLA_ALIASES].sort()).toEqual([...UMBRELLA_ALIASES].sort()); // the front door's copy of lib's one list (a classic script cannot import it)
    const keys = [["Init", "Mathlib"], ["Init", "Mathlib.Tactic"], ["Init", "Batteries"], ["Init", "MIL.Common"], ["Init", "Mathlib", "Mathlib.Tactic", "Batteries", "MIL.Common"], ["Mathlib"]];
    for (const key of keys) {
      const burst = publish(1, [declared("Tree", 2), declared("Tree.leaf", 3)]);
      const r = run([{ kind: "server", msg: burst }], withKey(key).state);
      expect(r.status.collision, key.join(",")).toBeNull();
      const diags = (r.replies[0]!.params as { diagnostics: Diag[] }).diagnostics;
      expect(diags, key.join(",")).toHaveLength(2); // the worker's own errors, unchanged
      expect(diags.some((d) => d.source === "QED64"), key.join(",")).toBe(false);
      expect(r.status.header!.mode).toBe("covered"); // the verdict itself is untouched
    }
  });
  it("a specific module in the key (alone or beside an alias), or the bare Init key, keeps the fact and the note: the exact environment differs", () => {
    const keys = [["Init", "Mathlib.Algebra.Algebra.Basic"], ["Init", "Mathlib", "Mathlib.Data.Nat.Basic"], ["Init", "Batteries", "Batteries.Data.List.Basic"], ["Init"]];
    for (const key of keys) {
      const r = run([{ kind: "server", msg: publish(1, [declared("Tree", 2)]) }], withKey(key).state);
      expect(r.status.collision, key.join(",")).toEqual({ names: ["Tree"], version: 1 });
      const diags = (r.replies[0]!.params as { diagnostics: Diag[] }).diagnostics;
      expect(diags, key.join(",")).toHaveLength(2);
      expect(diags[1]!.source).toBe("QED64");
      expect(diags[1]!.message).toMatch(/^Already declared in the preloaded environment: Tree\. /);
    }
  });
  it("the gate follows the LATEST header verdict: an alias header edited to a specific module surfaces the collision, and back again hides it", () => {
    const aliased = withKey(["Init", "Mathlib"]);
    const hidden = run([{ kind: "server", msg: publish(1, [declared("Tree", 2)]) }], aliased.state);
    expect(hidden.status.collision).toBeNull();
    const specific = run([
      { kind: "client", msg: didChange(2, ALIAS_TEXT.replace("import Mathlib", "import Mathlib.Data.Nat.Basic")) },
      { kind: "server", msg: headerStatus(2, "covered", ["Init", "Mathlib.Data.Nat.Basic"]) },
      { kind: "server", msg: publish(2, [declared("Tree", 2)]) },
    ], hidden.state);
    expect(specific.status.collision).toEqual({ names: ["Tree"], version: 2 });
    expect((specific.replies.at(-1)!.params as { diagnostics: Diag[] }).diagnostics).toHaveLength(2);
    const back = run([
      { kind: "client", msg: didChange(3, ALIAS_TEXT) },
      { kind: "server", msg: headerStatus(3, "covered", ["Init", "Mathlib"]) },
      { kind: "server", msg: publish(3, [declared("Tree", 2)]) },
    ], specific.state);
    expect(back.status.collision).toBeNull();
    expect((back.replies.at(-1)!.params as { diagnostics: Diag[] }).diagnostics).toHaveLength(1);
  });
});

describe("front door: worker host wiring (lean.worker.js)", () => {
  let posted: Posted[];
  let deliver: (data: unknown) => void;
  let imported: string[];
  interface Hooks {
    frontDoor: {
      state(): { phase: string; queue: unknown[] } | null;
      status(): { phase: string };
      armed(): boolean;
      open(): boolean;
      host(h: { state?: string; M?: unknown; memory?: unknown }): void;
    };
    resident: { RESIDENT_RING_CAP: number };
  }
  let hooks: Hooks;
  beforeAll(() => {
    posted = [];
    imported = [];
    const workers = path.resolve(__dirname, "../../public/workers");
    const listeners: Record<string, (e: { data: unknown }) => void> = {};
    const sandbox: Record<string, unknown> = {
      crypto, performance, Blob, URL, WebAssembly, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console,
      setTimeout, clearTimeout, clearInterval,
      // The heartbeat the open loop starts must not pin the test process.
      setInterval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref(); return t; },
      fetch: () => Promise.reject(new Error("no network in unit tests")),
    };
    sandbox.self = sandbox;
    sandbox.postMessage = (m: unknown) => posted.push(m as Posted);
    sandbox.addEventListener = (type: string, fn: (e: { data: unknown }) => void) => { listeners[type] = fn; };
    sandbox.crossOriginIsolated = true;
    // A real `importScripts` (synchronous, like the browser's): the worker's own
    // loads — the unconditional decoder and the LAZY front door — run here, and
    // the spy records exactly what it asked for and when.
    sandbox.importScripts = (name: string) => {
      imported.push(name);
      vm.runInContext(readFileSync(path.join(workers, name), "utf8"), sandbox, { filename: name });
    };
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
    hooks = (sandbox as { __qed64TestExports?: Hooks }).__qed64TestExports!;
    deliver = (data) => listeners.message!({ data });
  });
  it("imports only lsp-frames.js, memory64-probe.js and worker-constants.js at script load; the front door loads lazily on the first `lsp` (a compile-only consumer never loads it)", () => {
    // A consumer stages closure.json's `workers` set from its own pin (lean4game's stage-workers.sh); an
    // unconditional import of a script an older set lacks would throw before {type:"boot"} and hang every
    // session.
    const eager = ["lsp-frames.js", "memory64-probe.js", "worker-constants.js"];
    expect(imported).toEqual(eager);
    expect(posted.filter((m) => m.type === "boot")).toHaveLength(1);
    // A plain request is dispatched without the front door.
    deliver({ protocol: 1, requestId: "c1", type: "capabilities" });
    expect(posted.find((m) => m.requestId === "c1")).toMatchObject({ type: "result" });
    expect(imported).toEqual(eager);
    // The deleted pump-transport requests are unknown to the dispatcher, never silently accepted — and refused
    // RECOVERABLY (docs/EMBEDDING.md §7.7: a page newer or older than its worker must not die on every reboot).
    for (const type of ["lsp-init", "lsp-send", "lsp-threads", "lsp-resident-init", "lsp-resident-send"]) {
      deliver({ protocol: 1, requestId: `gone-${type}`, type, input: {} });
      expect(posted.find((m) => m.requestId === `gone-${type}`), type).toMatchObject({ type: "error", error: { code: "UNSUPPORTED_REQUEST", recoverable: true } });
    }
    // capabilities() names every request the dispatcher answers, and the scripts' shared revision.
    const caps = posted.find((m) => m.requestId === "c1") as unknown as { result: { requests: string[]; protocolRevision: string } };
    const cases = [...readFileSync(path.resolve(__dirname, "../../public/workers/lean.worker.js"), "utf8").matchAll(/^    case "([A-Za-z-]+)":/gm)].map((m) => m[1]);
    expect(new Set(caps.result.requests)).toEqual(new Set([...cases, "lsp"]));
    expect(caps.result.protocolRevision).toBe("1");
    expect((caps.result as { cachedOnlyLoads?: boolean }).cachedOnlyLoads).toBe(true); // loadSnapshot's stream: false (HARDENING #100)
    expect(imported).toEqual(eager);
  });
  it("dispatches `lsp` without a requestId while a snapshot loads: answers initialize as an `lsp` event, queues the rest, reports status once per change, and does NOT open the loop", () => {
    posted.length = 0;
    // lean4monaco's initialize/didOpen land while the page's loadSnapshot('init')
    // owns the runtime (`state === "compiling"`) — the ordering that broke the boot.
    hooks.frontDoor.host({ state: "compiling" });
    deliver({ protocol: 1, type: "lsp", msg: initialize(11) });
    expect(imported).toEqual(["lsp-frames.js", "memory64-probe.js", "worker-constants.js", "lsp-front-door.js"]);
    deliver({ protocol: 1, type: "lsp", msg: didOpen(1, "A") });
    deliver({ protocol: 1, type: "lsp", msg: didOpen(1, "A") }); // no status change → no second status event
    const lsp = posted.filter((m) => m.type === "event" && m.kind === "lsp");
    expect(lsp).toHaveLength(1);
    expect(lsp[0]!.msg!.id).toBe(11);
    expect(posted.filter((m) => m.type === "error")).toEqual([]);
    expect(posted.filter((m) => m.type === "event" && m.kind === "died")).toEqual([]);
    const status = posted.filter((m) => m.type === "event" && m.kind === "status");
    expect(status).toHaveLength(1);
    expect(status[0]!.phase).toBe("booting");
    expect(hooks.frontDoor.state()!.phase).toBe("booting");
    expect(hooks.frontDoor.state()!.queue).toHaveLength(1); // the didOpen waits for the ARM, not for the wasm boot
    expect(hooks.frontDoor.open()).toBe(false);
  });
  it("`lsp-arm` is refused BAD_STATE while the runtime is owned; once ready it opens the loop exactly once with initialize + didOpen, after which loadSnapshot is BAD_STATE (K-i)", () => {
    posted.length = 0;
    deliver({ protocol: 1, requestId: "a1", type: "lsp-arm" });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "error", requestId: "a1", error: { code: "BAD_STATE", recoverable: true } });
    expect(hooks.frontDoor.armed()).toBe(false);
    expect(hooks.frontDoor.state()!.phase).toBe("booting");
    expect(hooks.frontDoor.open()).toBe(false);
    // The page's snapshot loads finish: the host is ready and holds the runtime
    // (a fake with the four resident-transport exports and a fake shared heap).
    const CAP = hooks.resident.RESIDENT_RING_CAP;
    const memory = { buffer: new SharedArrayBuffer(16 + CAP) };
    const calls: string[] = [];
    hooks.frontDoor.host({
      state: "ready",
      memory,
      M: {
        _malloc: () => 0n,
        _lean_browser64_configure_input_ring: () => { calls.push("ring"); return 0; },
        _lean_wasm_shell_mark_preinitialized: () => { calls.push("preinit"); },
        callMain: (argv: string[]) => { calls.push(`main ${argv.join(" ")}`); },
      },
    });
    posted.length = 0;
    deliver({ protocol: 1, requestId: "a2", type: "lsp-arm" });
    expect(posted.find((m) => m.requestId === "a2")).toMatchObject({ type: "result", result: { operation: "lsp-arm", open: true } });
    expect(calls).toEqual(["preinit", "ring", "main --worker -Dserver.reportDelayMs=0 -DElab.async=false"]);
    expect(hooks.frontDoor.armed()).toBe(true);
    expect(hooks.frontDoor.open()).toBe(true);
    expect(hooks.frontDoor.state()!.phase).toBe("open");
    expect(hooks.frontDoor.state()!.queue).toHaveLength(0);
    expect(posted.filter((m) => m.type === "event" && m.kind === "died")).toEqual([]);
    // The opening sequence is in the ring, in order, with nothing between.
    const written = Atomics.load(new Int32Array(memory.buffer, 0, 4), 1);
    const frames = new TextDecoder().decode(new Uint8Array(memory.buffer, 16, written))
      .split("Content-Length: ").filter(Boolean)
      .map((f) => JSON.parse(f.slice(f.indexOf("\r\n\r\n") + 4)) as Msg);
    expect(frames.map((f) => f.method)).toEqual(["initialize", "textDocument/didOpen"]);
    expect(frames[0]!.id).toBe(11);
    expect(textOf(frames[1]!)).toBe("A");
    const status = posted.filter((m) => m.type === "event" && m.kind === "status");
    expect(status.at(-1)!.phase).toBe("starting");
    // K-i: a snapshot published under a live loop would change a verdict Lean already reused.
    posted.length = 0;
    deliver({ protocol: 1, requestId: "s1", type: "loadSnapshot", input: { url: "/snapshots/x.raw" } });
    expect(posted[0]).toMatchObject({ type: "error", requestId: "s1", error: { code: "BAD_STATE" } });
    // A repeated arm is idempotent: no second opening sequence.
    deliver({ protocol: 1, requestId: "a3", type: "lsp-arm" });
    expect(posted.find((m) => m.requestId === "a3")).toMatchObject({ type: "result", result: { operation: "lsp-arm", open: true } });
    expect(calls).toHaveLength(3);
    expect(Atomics.load(new Int32Array(memory.buffer, 0, 4), 1)).toBe(written);
  });
});

// Review g4 #24: the lazy import had no try/catch, so a front door that was not
// served (or a link that dropped before the first `lsp`) posted nothing: the
// page saw an error event after hello and classified "the checker's own crash".
describe("front door: a lazy load that fails is a structured death (docs/EMBEDDING.md §7.2, §7.7)", () => {
  function host(frontDoor: (src: string) => string | null) {
    const workers = path.resolve(__dirname, "../../public/workers");
    const posted: Posted[] = [];
    const imported: string[] = [];
    const listeners: Record<string, (e: { data: unknown }) => void> = {};
    const sandbox: Record<string, unknown> = { crypto, performance, Blob, URL, WebAssembly, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console, setTimeout, clearTimeout };
    sandbox.self = sandbox;
    sandbox.postMessage = (m: unknown) => posted.push(m as Posted);
    sandbox.addEventListener = (type: string, fn: (e: { data: unknown }) => void) => { listeners[type] = fn; };
    // importScripts as the browser's: synchronous, and it throws when the script cannot be fetched.
    sandbox.importScripts = (name: string) => {
      imported.push(name);
      const src = readFileSync(path.join(workers, name), "utf8");
      const served = name === "lsp-front-door.js" ? frontDoor(src) : src;
      if (served === null) throw new Error(`NetworkError: Failed to execute 'importScripts': The script at '${name}' failed to load.`);
      vm.runInContext(served, sandbox, { filename: name });
    };
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
    return { posted, imported, deliver: (data: unknown) => listeners.message!({ data }) };
  }

  it("a front door that does not load posts WORKER_DEP_MISSING (unrecoverable) instead of throwing, and later frames are dropped", () => {
    const w = host(() => null);
    expect(() => w.deliver({ protocol: 1, type: "lsp", msg: initialize(1) })).not.toThrow();
    const errors = w.posted.filter((m) => m.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toMatchObject({ code: "WORKER_DEP_MISSING", recoverable: false, message: expect.stringMatching(/needs lsp-front-door\.js served beside it/) });
    // What the page makes of it: a script that never ran (probe the link), not the checker's own crash.
    const e = errors[0]!.error!;
    expect(deathCause(e.code, e.message, { errorCode: e.code })).toMatchObject({ kind: "other", code: "WORKER_SCRIPT_LOAD_FAILED" });
    // Frames still in flight neither retry the import nor post again.
    expect(() => w.deliver({ protocol: 1, type: "lsp", msg: didOpen(1, "A") })).not.toThrow();
    expect(w.imported.filter((n) => n === "lsp-front-door.js")).toHaveLength(1);
    expect(w.posted.filter((m) => m.type === "error")).toHaveLength(1);
    expect(w.posted.filter((m) => m.type === "event" && m.kind === "lsp")).toEqual([]);
  });

  it("a front door of another revision posts WORKER_DEP_MISMATCH once and is never run", () => {
    const w = host((src) => { const older = src.replace(/REVISION: "1" \}/, 'REVISION: "0" }'); expect(older).not.toBe(src); return older; });
    expect(() => w.deliver({ protocol: 1, type: "lsp", msg: initialize(1) })).not.toThrow();
    expect(w.posted.filter((m) => m.type === "error").map((m) => m.error)).toEqual([expect.objectContaining({ code: "WORKER_DEP_MISMATCH", recoverable: false })]);
    // What the page makes of the real refusal: stale, by its posted code and by its words alone on the same
    // throw's uncaught error event (which can arrive first, before the hello) — ties STALE_MESSAGE to checkSibling.
    const e = w.posted.find((m) => m.type === "error")!.error!;
    expect(deathCause(e.code, e.message, { errorCode: e.code })).toMatchObject({ kind: "stale", code: "WORKER_DEP_MISMATCH" });
    expect(deathCause("crash", `Uncaught Error: ${e.message}`, { beforeHello: true })).toMatchObject({ kind: "stale", code: "WORKER_DEP_MISMATCH" });
    expect(() => w.deliver({ protocol: 1, type: "lsp", msg: initialize(2) })).not.toThrow();
    expect(w.posted.filter((m) => m.type === "error")).toHaveLength(1);
    expect(w.posted.filter((m) => m.type === "event" && m.kind === "lsp")).toEqual([]); // the mismatched machine never answered initialize
  });
});

describe("front door: refused headers are terminal (pyramid 2026-09-03 fixes)", () => {
  const open = (): Frame[] => [
    { kind: "booted" },
    { kind: "client", msg: initialize(1) },
    { kind: "client", msg: didOpen(1, "import Mathlib.Bogus\n") },
  ];
  const fatalProgress = (version: number): Msg => ({ jsonrpc: "2.0", method: "$/lean/fileProgress", params: { textDocument: { uri: URI, version }, processing: [{ range: {}, kind: 2 }] } });

  it("a kind-2 (fatalError) progress entry settles the document as headerRefused instead of elaborating forever", () => {
    const r = run([
      ...open(),
      { kind: "server", msg: headerStatus(1, "refused") },
      { kind: "server", msg: fileProgress(1, 1) },
      { kind: "server", msg: fatalProgress(1) },
    ]);
    expect(r.status.phase).toBe("headerRefused");
  });

  it("a completion request ON AN IMPORT LINE is failed fast (-32801) even while the header is covered — the client-side import provider owns it; body completions still reach the ring", () => {
    // Decided by position, not by header status: the request a keystroke on
    // the import line fires arrives before that keystroke's headerStatus, so
    // a status-based rule forwarded it and the worker held it (import-completion e2e).
    const covered = run([
      { kind: "booted" },
      { kind: "client", msg: initialize(1) },
      { kind: "client", msg: didOpen(1, "import Mathlib.Data.Re\n\nexample : True := trivial\n") },
      { kind: "server", msg: headerStatus(1, "covered") },
    ]);
    const onImport = run([{ kind: "client", msg: request(9, "textDocument/completion", { textDocument: { uri: URI }, position: { line: 0, character: 22 } }) }], covered.state);
    expect(onImport.ring).toHaveLength(0);
    expect(onImport.replies).toHaveLength(1);
    expect((onImport.replies[0] as { error?: { code: number; message: string } }).error?.code).toBe(-32801);
    expect((onImport.replies[0] as { error?: { message: string } }).error?.message).toMatch(/client-side/);
    const inBody = run([{ kind: "client", msg: request(10, "textDocument/completion", { textDocument: { uri: URI }, position: { line: 2, character: 3 } }) }], covered.state);
    expect(inBody.replies).toHaveLength(0);
    expect(inBody.ring.map((m) => m.method)).toEqual(["textDocument/completion"]);
    // A full-text didChange that moves the import to line 1 moves the rule with it.
    const moved = run([{ kind: "client", msg: didChange(2, "-- comment\nimport Mathlib.Data.Re\n\nexample : True := trivial\n") }], covered.state);
    const line0 = run([{ kind: "client", msg: request(11, "textDocument/completion", { textDocument: { uri: URI }, position: { line: 0, character: 3 } }) }], moved.state);
    expect(line0.replies).toHaveLength(0);
    const line1 = run([{ kind: "client", msg: request(12, "textDocument/completion", { textDocument: { uri: URI }, position: { line: 1, character: 22 } }) }], moved.state);
    expect((line1.replies[0] as { error?: { code: number } }).error?.code).toBe(-32801);
  });

  it("a completion request while the header is refused is failed fast with -32801 and never reaches the ring", () => {
    const prelude = run([...open(), { kind: "server", msg: headerStatus(1, "refused") }, { kind: "server", msg: fatalProgress(1) }]);
    const before = prelude.ring.length;
    const r = run([{ kind: "client", msg: request(9, "textDocument/completion") }], prelude.state);
    expect(r.ring).toHaveLength(0);
    expect(r.replies).toHaveLength(1);
    expect(r.replies[0]!.id).toBe(9);
    expect((r.replies[0] as { error?: { code: number } }).error?.code).toBe(-32801);
    expect(before).toBeGreaterThan(0); // the prelude did write the opening frames
  });
});
