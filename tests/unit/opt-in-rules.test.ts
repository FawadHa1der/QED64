// The census behind OPT_IN_RULES (lib/snapshots.ts; HARDENING #100). The adopt step and tests/unit/served-index.test.ts
// serve no opt-in index entry unless OPT_IN_RULES (and the page's OPT_IN_PAGE) is at least 1, so the constant must
// mean that every library and worker rule exists. Each case here is small and names the test that covers its rule in
// depth; this file fails when a rule is gone while the constant still claims it.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as embed from "../../lib/index";
import { LEGACY_UMBRELLA_ROOTS, OPT_IN_RULES, chooseSnapshots, loadSnapshotIndex, widenTarget, type SnapshotEntry, type SnapshotIndex } from "../../lib/snapshots";
import { makeEditorPolicy } from "../../lib/resident-session";
import { refuseUncachedOptIn } from "../../lib/qed64-boot";
import { prefetchRaw, rawRegionName, sweepStaleRegions } from "../../lib/raw-cache";
import { failureKindOf } from "../../lib/failure";

const root = path.resolve(__dirname, "../..");
const source = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
const INIT: SnapshotEntry = { name: "init", url: "/snapshots/init.x.snapz", bytes: 100, imports: [], digest: `sha256:${"11".repeat(32)}` };
const FULL: SnapshotEntry = { name: "full", url: "/snapshots/full.x.snapz", bytes: 1000, imports: [], digest: `sha256:${"ab".repeat(32)}`, roots: [...LEGACY_UMBRELLA_ROOTS], optIn: true };
const IDX: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [INIT, FULL] };

/** An OPFS directory with `files` (name → size) that records removals. */
function fakeOpfs(files: Map<string, number>) {
  const removed: string[] = [];
  const dir = {
    getFileHandle: async (name: string) => { if (!files.has(name)) throw new DOMException("absent", "NotFoundError"); return { getFile: async () => ({ size: files.get(name)! }) }; },
    removeEntry: async (name: string) => { if (!files.delete(name)) throw new Error("NotFoundError"); removed.push(name); },
    keys: () => (async function* () { for (const name of [...files.keys()]) yield name; })(),
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
  return { removed };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("OPT_IN_RULES: every lib and worker opt-in rule exists", () => {
  it("1. the constant is 1, as the literal line the adopt step reads", () => {
    expect(OPT_IN_RULES).toBe(1);
    expect(source("lib/snapshots.ts")).toMatch(/^export const OPT_IN_RULES = 1;$/m);
  });

  it("2. lib/snapshots.ts stays import-free (the adopt step loads it with Node's type stripping)", () => {
    expect(source("lib/snapshots.ts")).not.toMatch(/^import /m);
  });

  it("3. the reader is strict per entry, never per index (in depth: opt-in-entries.test.ts, the reader)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const served = { ...IDX, snapshots: [INIT, { ...FULL, optIn: "x" }] };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(served), { status: 200 })));
    await expect(loadSnapshotIndex()).resolves.toEqual(served);
  });

  it("4. no automatic boot or widen reaches an opt-in entry (in depth: opt-in-entries.test.ts)", () => {
    expect(chooseSnapshots(IDX, ["Mathlib"])).toEqual(["init"]);
    expect(widenTarget(IDX, ["Mathlib"], ["init"], ["Mathlib"])).toBeNull();
  });

  it("5. the visitor's choice reaches the policy (in depth: opt-in-entries.test.ts, overlay-environments.test.ts)", () => {
    expect(makeEditorPolicy(IDX, "full").snapshotsFor!("import Mathlib\n")).toEqual(["init", "full"]);
  });

  it("6. cached-only loads: the worker's capability and input, the page's region check, the session's probe (in depth: raw-cache-busy.test.ts, opt-in-boot.test.ts)", () => {
    const worker = source("public/workers/lean.worker.js");
    expect(worker).toContain("cachedOnlyLoads: true,");
    expect(worker).toContain("const cachedOnly = stream === false;");
    expect(typeof refuseUncachedOptIn).toBe("function");
    expect(source("lib/resident-session.ts")).toContain('request<Capabilities>("capabilities")');
  });

  it("7. downloads only on a click: prefetchRaw refuses an opt-in entry without optIn, before any worker (in depth: raw-cache.test.ts)", async () => {
    fakeOpfs(new Map());
    const spawned: string[] = [];
    vi.stubGlobal("Worker", class { constructor(url: string) { spawned.push(url); } postMessage() {} terminate() {} });
    await expect(prefetchRaw(FULL)).resolves.toMatchObject({ status: "error", error: { kind: "other", code: "SNAPSHOT_OPT_IN", subject: "full" } });
    expect(spawned).toEqual([]);
  });

  it("8. the sweep frees a retired name the index no longer lists (in depth: raw-cache.test.ts, the sweep's retired)", async () => {
    const stale = `full.${"f".repeat(16)}.snapz.raw`;
    const { removed } = fakeOpfs(new Map([[stale, 1], [`init.${"1".repeat(16)}.snapz.raw`, 1]]));
    const withoutFull: SnapshotIndex = { ...IDX, snapshots: [INIT] };
    expect(await sweepStaleRegions(withoutFull)).toEqual([]);
    expect(await sweepStaleRegions(withoutFull, { retired: ["full"] })).toEqual([stale]);
    expect(removed).toEqual([stale]);
  });

  it("9. the two codes are in the barrel and classify as storage (in depth: embed-library.test.ts, opt-in-boot.test.ts)", () => {
    expect(embed.SNAPSHOT_NOT_CACHED).toBe("SNAPSHOT_NOT_CACHED");
    expect(embed.SNAPSHOT_CACHE_BUSY).toBe("SNAPSHOT_CACHE_BUSY");
    expect(failureKindOf(embed.SNAPSHOT_NOT_CACHED, "x")).toBe("storage");
    expect(failureKindOf(embed.SNAPSHOT_CACHE_BUSY, "x")).toBe("storage");
  });

  it("10. the session's region check refuses an absent region, never a stored one it cannot read now: busy is not gone (in depth: opt-in-boot.test.ts, raw-cache.test.ts)", async () => {
    const ui = { busy() {}, progress() {}, idle() {} };
    fakeOpfs(new Map());
    await expect(refuseUncachedOptIn({ snapshots: IDX }, "full", ui)).resolves.toMatchObject({ kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" });
    fakeOpfs(new Map([[rawRegionName(FULL)!, 1000]]));
    await expect(refuseUncachedOptIn({ snapshots: IDX }, "full", ui)).resolves.toBeNull();
    const held = { getFileHandle: async () => ({ getFile: async () => { throw new DOMException("held", "NoModificationAllowedError"); } }) };
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => held }) } });
    await expect(refuseUncachedOptIn({ snapshots: IDX }, "full", ui)).resolves.toBeNull();
    // A lookup that fails, for any reason, is refused: the worker's own lookup fails it SNAPSHOT_NOT_CACHED at once, so a
    // pass here would only start a runtime that cannot load it.
    const odd = { getFileHandle: async () => { throw new DOMException("refused", "UnknownError"); } };
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => odd }) } });
    await expect(refuseUncachedOptIn({ snapshots: IDX }, "full", ui)).resolves.toMatchObject({ kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" });
  });
});
