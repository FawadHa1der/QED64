// Cached-only boots of an opt-in entry (HARDENING #100; docs/EMBEDDING.md §7.4 "Cached-only loads"). A session whose
// list holds an opt-in entry (whole Mathlib: 2.16 GB raw, a 3.5 GiB commit) never downloads or streams it. Before any
// download, Worker request or runtime it checks that the raw region is complete in this browser's storage
// (SNAPSHOT_NOT_CACHED when it is absent; a stored region it cannot read now may be held, not gone, so the worker's
// open decides it, with a bounded wait while it is held); before the runtime it asks its fresh worker whether it honours `stream: false`
// (`stale` otherwise); and it loads the entry with `{ stream: false }`, never through the prefetch, #63's pre-boot
// download included. The worker's own misses keep their codes (SNAPSHOT_NOT_CACHED, SNAPSHOT_CACHE_BUSY: kind storage).
//
// Over a fake Worker, a spied LeanSession and a mocked raw-cache prefetch and region check (the harness of
// unpaired-early.test.ts): no wasm, no browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/raw-cache", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/raw-cache")>();
  return { ...real, prefetchRaw: vi.fn(async () => ({ status: "done", bytes: 100 })), isRawCached: vi.fn(async () => true), rawRegionState: vi.fn(async () => "complete") };
});

import { clearNetworkFailure, isRawCached, noteNetworkFailure, prefetchRaw, rawRegionState } from "../../lib/raw-cache";
import { downloadBeforeBoot, loadSnapshotByName, type ProgressInfo, type Qed64Artifacts, type Qed64Session, type StatusSink } from "../../lib/qed64-boot";
import { ResidentSession } from "../../lib/resident-session";
import { LspRelay, type RestartOptions } from "../../lib/lsp-relay";
import { LEGACY_UMBRELLA_ROOTS, snapshotCacheKey, type SnapshotEntry } from "../../lib/snapshots";
import { deathInfo } from "../../frontend/src/page-api";
import type { RuntimeManifest } from "../../lib/client";

const BOOTED = "wasm64-3ab1c6a9da03bc29";
const runtime = { buildId: BOOTED, leanVersion: "4.36.0", files: { "lean.js": { bytes: 0, sha256: "", chunks: [] }, "lean.wasm": { bytes: 0, sha256: "", chunks: [] } } } as RuntimeManifest;
const snap = (name: string, extra: Partial<SnapshotEntry> = {}): SnapshotEntry => ({ name, url: `/snapshots/${name}.x.snapz`, bytes: 100, transfer: 50, digest: `sha256:${"cd".repeat(32)}`, imports: [], runtime: BOOTED, ...extra });
const INIT = snap("init");
const FULL = snap("full", { roots: [...LEGACY_UMBRELLA_ROOTS], optIn: true });
const artifacts = (full: SnapshotEntry = FULL): Qed64Artifacts => ({ runtime, snapshots: { schema: "qed64.snapshot-index/v1", snapshots: [INIT, full] } });
const NOT_CACHED = {
  kind: "storage", stage: "snapshot", subject: "full", code: "SNAPSHOT_NOT_CACHED",
  message: "snapshot 'full' loads only from this browser's storage (it is opt-in), and full.cdcdcdcdcdcdcdcd.snapz.raw is not complete there: nothing was downloaded",
};
const NO_OPFS = { ...NOT_CACHED, message: "snapshot 'full' loads only from this browser's storage (it is opt-in), and this browser offers no storage (OPFS) here: nothing was downloaded" };
const CAPABLE = { ok: true, cachedOnlyLoads: true };

/** The Lean worker: records what the session posts (a `boot` request would start the runtime). */
class FakeLeanWorker {
  static posted: Array<{ type?: string }> = [];
  constructor(_url: string) {}
  addEventListener() {}
  postMessage(m: { type?: string }) { FakeLeanWorker.posted.push(m); }
  terminate() {}
}

let calls: Array<{ kind: "busy" | "progress"; label: string; info?: ProgressInfo }>;
let ui: StatusSink;
beforeEach(() => {
  FakeLeanWorker.posted = [];
  vi.stubGlobal("Worker", FakeLeanWorker);
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("Not Found", { status: 404 })));
  vi.mocked(prefetchRaw).mockClear();
  vi.mocked(isRawCached).mockReset();
  vi.mocked(isRawCached).mockResolvedValue(true);
  vi.mocked(rawRegionState).mockReset();
  vi.mocked(rawRegionState).mockResolvedValue("complete");
  calls = [];
  ui = { busy: (label, info) => calls.push({ kind: "busy", label, info }), progress: (label, info) => calls.push({ kind: "progress", label, info }), idle() {} };
});
afterEach(() => { vi.unstubAllGlobals(); clearNetworkFailure(FULL); clearNetworkFailure(INIT); });

/** A session whose worker calls are spied: boot, loads and arm succeed when reached; `capabilities` answers `caps`. */
function session(a: Qed64Artifacts, caps: unknown = CAPABLE, opts: RestartOptions = { snapshots: ["init", "full"] }) {
  const s = new ResidentSession({ artifacts: a, ui, headerText: "import Mathlib\n" }, opts);
  const boot = vi.spyOn(s.lean, "boot").mockResolvedValue({} as never);
  const loadSnapshot = vi.spyOn(s.lean, "loadSnapshot").mockResolvedValue({ success: true, elapsedMs: 1 });
  vi.spyOn(s.lean, "arm").mockResolvedValue(undefined);
  const request = vi.spyOn(s.lean, "request").mockImplementation(async (type: string) => (type === "capabilities" ? caps : undefined) as never);
  return { s, boot, loadSnapshot, request };
}
const prefetchedNames = () => vi.mocked(prefetchRaw).mock.calls.map((c) => (c[0] as SnapshotEntry).name);

describe("ResidentSession.start(): an opt-in entry boots only from a complete region, checked before the runtime", () => {
  it("1. not cached: rejects SNAPSHOT_NOT_CACHED before any boot, worker request, load or download", async () => {
    vi.mocked(rawRegionState).mockImplementation(async (e) => (e.name === "full" ? "absent" : "complete"));
    const { s, boot, loadSnapshot, request } = session(artifacts());
    await expect(s.start()).rejects.toMatchObject({ message: "snapshot 'full' failed to load", cause: NOT_CACHED });
    expect(boot).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(loadSnapshot).not.toHaveBeenCalled();
    expect(prefetchRaw).not.toHaveBeenCalled();
    expect(FakeLeanWorker.posted.filter((m) => m.type === "boot" || m.type === "capabilities")).toEqual([]);
    expect(calls).toEqual([{ kind: "progress", label: `full snapshot failed: ${NOT_CACHED.message}`, info: { stage: "snapshot", subject: "full", error: NOT_CACHED } }]);
  });

  it("2. no OPFS here: the same, naming the missing storage", async () => {
    vi.mocked(rawRegionState).mockImplementation(async (e) => (e.name === "full" ? null : "complete"));
    const { s, boot, loadSnapshot, request } = session(artifacts());
    await expect(s.start()).rejects.toMatchObject({ message: "snapshot 'full' failed to load", cause: NO_OPFS });
    expect([boot.mock.calls.length, loadSnapshot.mock.calls.length, request.mock.calls.length, vi.mocked(prefetchRaw).mock.calls.length]).toEqual([0, 0, 0, 0]);
    expect(calls).toEqual([{ kind: "progress", label: `full snapshot failed: ${NO_OPFS.message}`, info: { stage: "snapshot", subject: "full", error: NO_OPFS } }]);
  });

  it("3. cached, a capable worker: the capability is asked before the boot, and the entry loads with stream false, never prefetched", async () => {
    const { s, boot, loadSnapshot, request } = session(artifacts());
    await s.start();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("capabilities");
    expect(request.mock.invocationCallOrder[0]!).toBeLessThan(boot.mock.invocationCallOrder[0]!);
    expect(loadSnapshot).toHaveBeenCalledTimes(2);
    expect(loadSnapshot).toHaveBeenNthCalledWith(1, "/snapshots/init.x.snapz", "init.snap", 100, snapshotCacheKey(INIT), BOOTED, 50);
    expect(loadSnapshot.mock.calls[0]).toHaveLength(6); // an ordinary entry's call is the six-argument one it always was
    expect(loadSnapshot).toHaveBeenNthCalledWith(2, "/snapshots/full.x.snapz", "full.snap", 100, snapshotCacheKey(FULL), BOOTED, 50, { stream: false });
    expect(prefetchedNames()).toEqual(["init"]);
    // The load label names where the region comes from.
    expect(calls.find((c) => c.kind === "busy" && c.info?.subject === "full")?.label).toBe("loading the full environment (0.0 GiB unpacked — from this browser's storage)");
    expect(calls.find((c) => c.kind === "busy" && c.info?.subject === "init")?.label).toBe("loading the init environment (0.0 GiB unpacked — cached in your browser after the first visit)");
  });

  it("4. cached, a worker that predates cached-only loads: stale, before its runtime boots", async () => {
    const { s, boot, loadSnapshot } = session(artifacts(), { ok: true });
    await expect(s.start()).rejects.toMatchObject({ message: expect.stringMatching(/predate cached-only loads/), cause: { kind: "stale", code: "WORKER_DEP_MISMATCH", stage: "runtime" } });
    expect(boot).not.toHaveBeenCalled();
    expect(loadSnapshot).not.toHaveBeenCalled();
  });

  it("5. a network failure noted for the entry never makes a session download it (#63's pre-boot step skips it)", async () => {
    noteNetworkFailure(FULL);
    const { s } = session(artifacts());
    await s.start();
    expect(prefetchedNames()).not.toContain("full");
    // The step itself, with the region absent: nothing probed, nothing downloaded.
    noteNetworkFailure(FULL);
    vi.mocked(isRawCached).mockClear();
    vi.mocked(rawRegionState).mockClear();
    vi.mocked(prefetchRaw).mockClear();
    await expect(downloadBeforeBoot(artifacts(), "full", ui)).resolves.toBeNull();
    expect(isRawCached).not.toHaveBeenCalled();
    expect(rawRegionState).not.toHaveBeenCalled();
    expect(prefetchRaw).not.toHaveBeenCalled();
  });

  it("7. the worker's misses keep their codes: SNAPSHOT_CACHE_BUSY and SNAPSHOT_NOT_CACHED are storage", async () => {
    for (const code of ["SNAPSHOT_CACHE_BUSY", "SNAPSHOT_NOT_CACHED"]) {
      const { s, loadSnapshot } = session(artifacts());
      loadSnapshot.mockImplementation(async (url: string) => {
        if (url.includes("full")) throw Object.assign(new Error(`cached-only load: full.x.raw was held by another tab or worker for 3012 ms (31 tries, NoModificationAllowedError); nothing was fetched`), { code });
        return { success: true, elapsedMs: 1 };
      });
      await expect(s.start(), code).rejects.toMatchObject({ cause: { kind: "storage", code, stage: "snapshot", subject: "full" } });
    }
  });

  it("8. through the relay, not cached: three bootFailed deaths, then halted, with no boot, download or capability request", async () => {
    vi.mocked(rawRegionState).mockImplementation(async (e) => (e.name === "full" ? "absent" : "complete"));
    const boots: Array<ReturnType<typeof vi.fn>> = [];
    const requests: Array<ReturnType<typeof vi.fn>> = [];
    const relay = new LspRelay(() => { const x = session(artifacts()); boots.push(x.boot as never); requests.push(x.request as never); return x.s; }, { status: () => {} }, () => Promise.resolve());
    await vi.waitFor(() => expect(relay.state.kind).toBe("halted"));
    expect(relay.stats).toMatchObject({ workerDeaths: 3, breakerTrips: 1 });
    expect(relay.lastDeath).toMatchObject({ reason: "bootFailed", cause: { code: "SNAPSHOT_NOT_CACHED", kind: "storage" } });
    expect(deathInfo(relay.status().lastDeath)).toMatchObject({ reason: "bootFailed", cause: { kind: "storage", code: "SNAPSHOT_NOT_CACHED" } });
    expect(boots).toHaveLength(3);
    for (const b of boots) expect(b).not.toHaveBeenCalled();
    for (const r of requests) expect(r).not.toHaveBeenCalled();
    expect(prefetchRaw).not.toHaveBeenCalled();
    relay.clientPort.close();
  });

  it("9. an index without opt-in entries: no capability request (consumers pay nothing)", async () => {
    const { s, request, loadSnapshot } = session(artifacts(snap("full", { roots: [...LEGACY_UMBRELLA_ROOTS] })));
    await s.start();
    expect(request).not.toHaveBeenCalled();
    expect(rawRegionState).not.toHaveBeenCalled(); // no region probe either
    expect(loadSnapshot.mock.calls.map((c) => c.length)).toEqual([6, 6]);
    expect(prefetchedNames()).toEqual(["init", "full"]);
  });

  it("10. a stored region this page cannot read now is not gone: no SNAPSHOT_NOT_CACHED before the runtime; the worker's open decides it", async () => {
    // What raw-cache.ts answers for such a region: "unreadable", and isRawCached false (a check on that alone read it as gone).
    vi.mocked(rawRegionState).mockImplementation(async (e) => (e.name === "full" ? "unreadable" : "complete"));
    vi.mocked(isRawCached).mockImplementation(async (e) => e.name !== "full");
    // The other handle let go within the worker's wait: the region loads, cached-only.
    const freed = session(artifacts());
    await freed.s.start();
    expect(freed.request).toHaveBeenCalledWith("capabilities");
    expect(freed.boot).toHaveBeenCalledTimes(1);
    expect(freed.loadSnapshot).toHaveBeenNthCalledWith(2, "/snapshots/full.x.snapz", "full.snap", 100, snapshotCacheKey(FULL), BOOTED, 50, { stream: false });
    // It stayed held: the worker's SNAPSHOT_CACHE_BUSY (the relay retries it; a page never reloads off the choice for it).
    const held = session(artifacts());
    held.loadSnapshot.mockImplementation(async (url: string) => {
      if (url.includes("full")) throw Object.assign(new Error("cached-only load: full.x.raw was held by another tab or worker for 3012 ms (31 tries, NoModificationAllowedError); nothing was fetched"), { code: "SNAPSHOT_CACHE_BUSY" });
      return { success: true, elapsedMs: 1 };
    });
    await expect(held.s.start()).rejects.toMatchObject({ cause: { kind: "storage", code: "SNAPSHOT_CACHE_BUSY", stage: "snapshot", subject: "full" } });
    expect(calls.filter((c) => c.info?.error?.code === "SNAPSHOT_NOT_CACHED")).toEqual([]);
    expect(prefetchedNames()).not.toContain("full");
  });
});

describe("loadSnapshotByName: an opt-in entry", () => {
  it("6. is loaded with stream false and never prefetched; it checks no capability (a direct caller's job, docs/EMBEDDING.md §7.4)", async () => {
    const loadSnapshot = vi.fn(async (..._args: unknown[]) => ({ success: true, elapsedMs: 1 }));
    const request = vi.fn();
    const qs = { session: { loadSnapshot, request }, loadedSnapshots: new Set<string>() } as unknown as Qed64Session;
    await expect(loadSnapshotByName(artifacts(), qs, "full", ui)).resolves.toBe(true);
    expect(prefetchRaw).not.toHaveBeenCalled();
    expect(loadSnapshot).toHaveBeenCalledWith("/snapshots/full.x.snapz", "full.snap", 100, snapshotCacheKey(FULL), BOOTED, 50, { stream: false });
    expect(request).not.toHaveBeenCalled();
  });
});
