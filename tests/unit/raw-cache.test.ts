// The raw snapshot region cache (lib/raw-cache.ts;
// docs/EMBEDDING.md §7.4): single-flight per cache key in the page (callers
// share one worker, abort detaches only the caller, the last abort terminates),
// the cross-tab Web Lock (busy "return" vs "wait" + re-probe, decided per
// caller), cleanup on silence/abort (partial removed, never .raw; a commit
// that beat the bail is "done"; the removal retried for about 3 s while the
// dying worker holds the partial, under the writer's lock, and a new flight of
// the page started only after it), a worker that fails to load, late messages,
// the durable-storage ask (a fresh write only, never awaited), same-origin
// URLs only, and the exported cache helpers. And HARDENING #100: an opt-in
// entry downloads only with prefetchRaw's `optIn`; the writer's Web Lock as
// isRawRegionWriting and removeRawPartial read it; the sweep's retired names;
// rawRegionState, which tells an absent region from one it cannot read now.
// Over a fake Worker, OPFS and a LockManager that grants a task later, as
// browsers do.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isCacheKeyOf, isRawCached, isRawRegionWriting, prefetchRaw, rawRegionLockName, rawRegionName, rawRegionState, removeRawPartial, removeRawRegion, SNAPSHOT_CACHE_DIR, sweepStaleRegions } from "../../lib/raw-cache";
import { snapshotCacheKey, type SnapshotIndex } from "../../lib/snapshots";

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor(readonly url: string) { FakeWorker.all.push(this); }
  postMessage(m: unknown) { this.posted.push(m); }
  terminate() { this.terminated = true; }
  emit(data: unknown) { this.onmessage?.({ data }); }
}
/** OPFS: a map of file name → size; `removed` records removals; `onLookup` runs as a lookup starts; the lookup of an
 * absent name throws NotFoundError, and a `lookupFails` name's throws a DOMException of that error name; a `locked`
 * name refuses removal with NoModificationAllowedError (a sync access handle: another tab's, or a terminated worker's
 * that is not gone yet), and an absent one with NotFoundError, DOMExceptions as browsers throw them; an `unreadable`
 * name's getFile() throws a DOMException of that error name (a browser that refuses the read while another handle
 * holds the file). `keys()` ends silently once an entry is removed during the walk: the worst case HARDENING lesson
 * 25 describes (the File System Standard leaves a walk's view of entries changed during it unspecified; #95 records
 * what browsers did); `keysThrow` makes it throw instead. */
class FakeOpfs {
  files = new Map<string, number>();
  removed: string[] = [];
  locked = new Set<string>();
  unreadable = new Map<string, string>();
  lookupFails = new Map<string, string>();
  keysThrow = false;
  onLookup?: () => void;
  private generation = 0;
  dir = {
    getFileHandle: async (name: string) => {
      this.onLookup?.();
      const fails = this.lookupFails.get(name);
      if (fails) throw new DOMException("refused", fails);
      if (!this.files.has(name)) throw new DOMException("absent", "NotFoundError");
      return { getFile: async () => { const why = this.unreadable.get(name); if (why) throw new DOMException("refused", why); return { size: this.files.get(name)! }; } };
    },
    removeEntry: async (name: string) => {
      if (this.locked.has(name)) throw new DOMException("held", "NoModificationAllowedError");
      if (!this.files.delete(name)) throw new DOMException("absent", "NotFoundError");
      this.generation += 1;
      this.removed.push(name);
    },
    keys: () => {
      const self = this, start = this.generation;
      return (async function* () {
        if (self.keysThrow) throw new Error("InvalidStateError");
        for (const name of [...self.files.keys()]) {
          if (self.generation !== start) return; // invalidated by a removal: the walk just ends
          yield name;
        }
      })();
    },
  };
}
/** Web Locks as Chromium implements the spec: one holder per name, FIFO
 * waiters, ifAvailable. The callback (with the lock, or null for ifAvailable)
 * is invoked from a LATER TASK, never in the requester's microtasks. An abort
 * before that task rejects and cancels the request (freeing a lock granted
 * meanwhile); after it, nothing. `held.add` / `release` play another tab. */
class FakeLocks {
  held = new Set<string>();
  waiters = new Map<string, Array<() => void>>();
  request(name: string, opts: { ifAvailable?: boolean; signal?: AbortSignal }, cb: (lock: object | null) => unknown): Promise<unknown> {
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      let state: "queued" | "granted" | "invoked" = "queued";
      const invoke = (lock: object | null) => setTimeout(() => {
        if (signal?.aborted) return; // cancelled while the grant was on its way
        state = "invoked";
        const waiting = (async () => cb(lock))();
        resolve(waiting);
        if (lock) void waiting.then(() => this.release(name), () => this.release(name));
      }, 0);
      const grant = () => { state = "granted"; this.held.add(name); invoke({ name }); };
      signal?.addEventListener("abort", () => {
        if (state === "invoked") return;
        if (state === "granted") this.release(name);
        else this.waiters.set(name, (this.waiters.get(name) ?? []).filter((g) => g !== grant));
        reject(signal.reason);
      }, { once: true });
      if (!this.held.has(name)) grant();
      else if (opts.ifAvailable) invoke(null);
      else this.waiters.set(name, [...(this.waiters.get(name) ?? []), grant]);
    });
  }
  /** Free `name` and grant it to the next waiter. */
  release(name: string) { this.held.delete(name); this.waiters.get(name)?.shift()?.(); }
  /** navigator.locks.query(): the held locks (this page's and another tab's alike), all exclusive. */
  query() { return Promise.resolve({ held: [...this.held].map((name) => ({ name, mode: "exclusive" as const })), pending: [] }); }
}

const entry = { name: "mathlib", url: "/snapshots/mathlib.x.snapz", bytes: 1000, transfer: 400, digest: `sha256:${"ab".repeat(32)}`, imports: [] };
const RAW = rawRegionName(entry)!;
const LOCK = `qed64-raw:${snapshotCacheKey(entry)}`;
/** An opt-in entry (HARDENING #100): it downloads only with prefetchRaw's `optIn`, the visitor's click. */
const OPT = { ...entry, name: "full", optIn: true as const, roots: ["Mathlib"] };
const OPT_RAW = rawRegionName(OPT)!;
let opfs: FakeOpfs;
let locks: FakeLocks | undefined;
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
/** Real timers only: run tasks (a lock grant is one) until `cond` holds. */
const until = async (cond: () => boolean) => { for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 0)); };

function stub({ withLocks = false, persist }: { withLocks?: boolean; persist?: () => Promise<boolean> } = {}) {
  opfs = new FakeOpfs();
  locks = withLocks ? new FakeLocks() : undefined;
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => opfs.dir }), ...(persist ? { persist } : {}) }, ...(locks ? { locks } : {}) });
}
beforeEach(() => { FakeWorker.all = []; vi.stubGlobal("Worker", FakeWorker); stub(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("single flight in this page", () => {
  it("two callers share one worker; each gets its own progress; both get the result", async () => {
    const a: unknown[] = [], b: unknown[] = [];
    const ra = prefetchRaw(entry, { onProgress: (p) => a.push(p.loaded) });
    const rb = prefetchRaw(entry, { onProgress: (p) => b.push(p.loaded) });
    await flush();
    expect(FakeWorker.all).toHaveLength(1);
    FakeWorker.all[0]!.emit({ status: "progress", bytes: 10, total: 1000, phase: "download" });
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(ra).resolves.toEqual({ status: "done", bytes: 1000 });
    await expect(rb).resolves.toEqual({ status: "done", bytes: 1000 });
    expect([a, b]).toEqual([[10], [10]]);
  });
  it("an abort detaches only that caller; the last abort terminates the worker and drops its partial", async () => {
    const ca = new AbortController(), cb = new AbortController();
    const ra = prefetchRaw(entry, { signal: ca.signal });
    const rb = prefetchRaw(entry, { signal: cb.signal });
    await flush();
    const w = FakeWorker.all[0]!;
    opfs.files.set(`${RAW}.partial`, 300);
    ca.abort();
    await expect(ra).resolves.toEqual({ status: "aborted" });
    expect(w.terminated).toBe(false);
    cb.abort();
    await expect(rb).resolves.toEqual({ status: "aborted" });
    expect(w.terminated).toBe(true);
    await flush();
    expect(opfs.removed).toEqual([`${RAW}.partial`]);
    ca.abort(); // idempotent
  });
  it("cached: a complete region spawns nothing; partial-sized is not complete", async () => {
    opfs.files.set(RAW, 1000);
    await expect(prefetchRaw(entry)).resolves.toEqual({ status: "cached", bytes: 1000 });
    expect(FakeWorker.all).toHaveLength(0);
    await expect(isRawCached(entry)).resolves.toBe(true);
    opfs.files.set(RAW, 999);
    await expect(isRawCached(entry)).resolves.toBe(false);
  });
});

describe("silence, load failures, late messages", () => {
  it("silence: terminate, drop the partial (never .raw), and report a commit that beat the bail as done", async () => {
    vi.useFakeTimers();
    const r = prefetchRaw(entry, { silenceMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    const w = FakeWorker.all[0]!;
    opfs.files.set(`${RAW}.partial`, 10);
    opfs.files.set(RAW, 1000); // the worker committed just before the bail
    await vi.advanceTimersByTimeAsync(1000);
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(w.terminated).toBe(true);
    expect(opfs.removed).toEqual([`${RAW}.partial`]);
    expect(opfs.files.has(RAW)).toBe(true);
  });
  it("silence without a commit is silent; messages after it change nothing", async () => {
    vi.useFakeTimers();
    const seen: unknown[] = [];
    const r = prefetchRaw(entry, { silenceMs: 1000, onProgress: (p) => seen.push(p) });
    await vi.advanceTimersByTimeAsync(0);
    const w = FakeWorker.all[0]!;
    const handler = w.onmessage;
    await vi.advanceTimersByTimeAsync(1000);
    await expect(r).resolves.toEqual({ status: "silent" });
    expect(w.onmessage).toBeNull();
    handler?.({ data: { status: "progress", bytes: 5, total: 1000 } }); // a late message delivered anyway
    handler?.({ data: { status: "done", bytes: 1000 } });
    expect(seen).toEqual([]);
  });
  it("a worker that fails to load resolves at once with WORKER_LOAD_FAILED", async () => {
    const r = prefetchRaw(entry);
    await flush();
    FakeWorker.all[0]!.onerror?.({ message: "", preventDefault() {} });
    await expect(r).resolves.toMatchObject({ status: "error", error: { code: "WORKER_LOAD_FAILED", stage: "snapshot", subject: "mathlib" } });
  });
  it("a worker refusal keeps its code", async () => {
    const r = prefetchRaw(entry);
    await flush();
    FakeWorker.all[0]!.emit({ status: "error", code: "SNAPSHOT_URL_REFUSED", error: "SNAPSHOT_URL_REFUSED: https://evil.example is not this site" });
    await expect(r).resolves.toMatchObject({ status: "error", error: { code: "SNAPSHOT_URL_REFUSED" } });
  });
});

describe("across tabs (Web Locks)", () => {
  beforeEach(() => stub({ withLocks: true }));
  it("onBusy return: another tab's writer means busy at once", async () => {
    locks!.held.add(LOCK);
    await expect(prefetchRaw(entry)).resolves.toEqual({ status: "busy" });
    expect(FakeWorker.all).toHaveLength(0);
  });
  it("onBusy wait: says so once, waits for the other tab, re-probes, and finds it done without a worker", async () => {
    locks!.held.add(LOCK); // another tab is writing
    const waits: string[] = [];
    const r = prefetchRaw(entry, { onBusy: "wait", onBusyWait: () => waits.push("waiting") });
    await until(() => waits.length > 0);
    opfs.files.set(RAW, 1000); // the other tab committed
    locks!.release(LOCK);
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(FakeWorker.all).toHaveLength(0);
    expect(waits).toEqual(["waiting"]);
  });
  it("onBusy wait gives up after busyWaitMs", async () => {
    vi.useFakeTimers();
    locks!.held.add(LOCK);
    const r = prefetchRaw(entry, { onBusy: "wait", busyWaitMs: 500 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(r).resolves.toEqual({ status: "busy" });
    expect(locks!.waiters.get(LOCK)).toEqual([]); // the queued request was withdrawn
  });
  it("the writer holds the lock while its worker runs", async () => {
    const r = prefetchRaw(entry);
    await until(() => FakeWorker.all.length > 0);
    expect(locks!.held.has(LOCK)).toBe(true);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await r;
    await until(() => locks!.held.size === 0);
    expect(locks!.held.size).toBe(0);
  });
});

describe("review fixes", () => {
  it("a 'wait' caller that joined a 'return' flight keeps waiting when the flight finds another tab writing", async () => {
    stub({ withLocks: true });
    locks!.held.add(LOCK);
    const ret = prefetchRaw(entry); // "return": busy at once
    const waits: string[] = [];
    const waiter = prefetchRaw(entry, { onBusy: "wait", onBusyWait: () => waits.push("waiting") });
    await expect(ret).resolves.toEqual({ status: "busy" });
    await until(() => waits.length > 0);
    opfs.files.set(RAW, 1000);
    locks!.release(LOCK);
    await expect(waiter).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(waits).toEqual(["waiting"]);
  });
  it("a Worker constructor that throws is an error, never busy or a hang", async () => {
    vi.stubGlobal("Worker", class { constructor() { throw new Error("SecurityError: bad worker URL"); } });
    await expect(prefetchRaw(entry, { workerUrl: "//elsewhere/x.js" })).resolves.toMatchObject({ status: "error", error: { code: "WORKER_LOAD_FAILED" } });
    stub({ withLocks: true });
    vi.stubGlobal("Worker", class { constructor() { throw new Error("SecurityError"); } });
    await expect(prefetchRaw(entry)).resolves.toMatchObject({ status: "error", error: { code: "WORKER_LOAD_FAILED" } });
  });
  it("a caller arriving while an aborted flight cleans up starts a fresh flight", async () => {
    const ac = new AbortController();
    const first = prefetchRaw(entry, { signal: ac.signal });
    await flush();
    ac.abort();
    const second = prefetchRaw(entry);
    await expect(first).resolves.toEqual({ status: "aborted" });
    for (let i = 0; i < 10 && FakeWorker.all.length < 2; i++) await flush();
    expect(FakeWorker.all).toHaveLength(2);
    FakeWorker.all[1]!.emit({ status: "done", bytes: 1000 });
    await expect(second).resolves.toEqual({ status: "done", bytes: 1000 });
  });
});

describe("busy is the lock's answer, per caller", () => {
  beforeEach(() => stub({ withLocks: true }));
  it("onBusy wait with the lock free never says it is waiting for another tab (the grant is a task away)", async () => {
    const waits: string[] = [];
    const r = prefetchRaw(entry, { onBusy: "wait", onBusyWait: () => waits.push("waiting") });
    await until(() => FakeWorker.all.length > 0);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(waits).toEqual([]);
  });
  it("the last caller aborting during the re-probe under the lock spawns no worker and frees the lock", async () => {
    const ac = new AbortController();
    let lookups = 0;
    opfs.onLookup = () => { if (++lookups === 2) ac.abort(); }; // the second .raw probe is the one under the lock
    await expect(prefetchRaw(entry, { signal: ac.signal })).resolves.toEqual({ status: "aborted" });
    await until(() => locks!.held.size === 0);
    expect(FakeWorker.all).toHaveLength(0);
    expect(locks!.held.size).toBe(0);
    expect(lookups).toBe(2);
  });
  it("a 'return' caller is answered busy at once while this page waits for another tab, joining early or late", async () => {
    locks!.held.add(LOCK); // another tab is writing
    const waits: string[] = [], answers: unknown[] = [];
    const waiter = prefetchRaw(entry, { onBusy: "wait", onBusyWait: () => waits.push("waiting") });
    void prefetchRaw(entry).then((r) => answers.push(r)); // joins while the flight still asks for the lock
    await until(() => waits.length > 0);
    await flush();
    void prefetchRaw(entry).then((r) => answers.push(r)); // the flight is waiting now
    await flush(); // microtasks only: no lock task runs before the answer
    expect(answers).toEqual([{ status: "busy" }, { status: "busy" }]);
    opfs.files.set(RAW, 1000);
    locks!.release(LOCK);
    await expect(waiter).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(waits).toEqual(["waiting"]);
  });
  it("each 'wait' caller says so as it starts waiting and keeps its own busyWaitMs", async () => {
    vi.useFakeTimers();
    locks!.held.add(LOCK);
    const said: string[] = [];
    const a = prefetchRaw(entry, { onBusy: "wait", busyWaitMs: 500, onBusyWait: () => said.push("a") });
    await vi.advanceTimersByTimeAsync(0);
    const b = prefetchRaw(entry, { onBusy: "wait", busyWaitMs: 2000, onBusyWait: () => said.push("b") });
    await vi.advanceTimersByTimeAsync(0);
    expect(said).toEqual(["a", "b"]); // b joined a flight that was already waiting
    await vi.advanceTimersByTimeAsync(500);
    await expect(a).resolves.toEqual({ status: "busy" });
    opfs.files.set(RAW, 1000);
    locks!.release(LOCK); // b is still queued for the lock
    await vi.advanceTimersByTimeAsync(0);
    await expect(b).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(FakeWorker.all).toHaveLength(0);
  });
});

describe("durable storage (HARDENING #75; moved from the installer by D1)", () => {
  /** Firefox: the promise waits on the persistent-storage doorhanger, which a headless run never answers. */
  const never = () => vi.fn(() => new Promise<boolean>(() => {}));
  it("a fresh write asks once and resolves although persist() never settles", async () => {
    const persist = never();
    stub({ persist });
    const r = prefetchRaw(entry);
    await flush();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(FakeWorker.all).toHaveLength(1);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(persist).toHaveBeenCalledTimes(1);
  });
  it("under the Web Lock it asks once too; a rejected ask is swallowed", async () => {
    let asked = 0;
    const persist = () => { asked += 1; return Promise.reject(new Error("denied")); }; // a plain function: vitest's spy would handle the rejection itself
    stub({ withLocks: true, persist });
    const r = prefetchRaw(entry);
    await until(() => FakeWorker.all.length > 0);
    await flush();
    expect(asked).toBe(1);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
  });
  it("a cached region asks nothing", async () => {
    const persist = never();
    stub({ persist });
    opfs.files.set(RAW, 1000);
    await expect(prefetchRaw(entry)).resolves.toEqual({ status: "cached", bytes: 1000 });
    await flush();
    expect(persist).not.toHaveBeenCalled();
  });
  it("a 'return' caller answered busy, and a waiter that finds the other tab's write done, ask nothing", async () => {
    const persist = never();
    stub({ withLocks: true, persist });
    locks!.held.add(LOCK); // another tab is writing
    await expect(prefetchRaw(entry, { onBusy: "return" })).resolves.toEqual({ status: "busy" });
    await flush();
    expect(persist).not.toHaveBeenCalled();
    const waits: string[] = [];
    const waiter = prefetchRaw(entry, { onBusy: "wait", onBusyWait: () => waits.push("waiting") });
    await until(() => waits.length > 0);
    opfs.files.set(RAW, 1000); // the other tab committed
    locks!.release(LOCK);
    await expect(waiter).resolves.toEqual({ status: "done", bytes: 1000 });
    await flush();
    expect(persist).not.toHaveBeenCalled();
    expect(FakeWorker.all).toHaveLength(0);
  });
});

describe("same origin only, and the helpers", () => {
  it("refuses an entry URL on another origin before any worker", async () => {
    vi.stubGlobal("location", { origin: "http://localhost:5199" });
    await expect(prefetchRaw({ ...entry, url: "//evil.example/x.snapz" })).resolves.toMatchObject({ status: "error", error: { code: "SNAPSHOT_URL_REFUSED" } });
    expect(FakeWorker.all).toHaveLength(0);
  });
  it("names, ownership and removal", async () => {
    const index: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [entry] };
    const key = snapshotCacheKey(entry);
    expect(SNAPSHOT_CACHE_DIR).toBe("qed64-snapshots");
    expect(RAW).toBe(`${key}.raw`);
    for (const f of [key, `${key}.partial`, `${key}.raw`, `${key}.raw.partial`]) expect(isCacheKeyOf(f, index), f).toBe(true);
    expect(isCacheKeyOf("mathlib.0000000000000000.snapz.raw", index)).toBe(false);
    opfs.files.set(RAW, 1000);
    opfs.files.set(`${RAW}.partial`, 1);
    await expect(removeRawRegion(entry)).resolves.toBe(true);
    expect(opfs.files.size).toBe(0);
  });
});

describe("opt-in entries download only on the visitor's click (prefetchRaw's optIn; HARDENING #100)", () => {
  it("without optIn: error SNAPSHOT_OPT_IN (kind other) before any worker", async () => {
    await expect(prefetchRaw(OPT)).resolves.toEqual({
      status: "error",
      error: { kind: "other", stage: "snapshot", subject: "full", code: "SNAPSHOT_OPT_IN", message: "snapshot 'full' is opt-in: it downloads only on the visitor's click (prefetchRaw's optIn)" },
    });
    expect(FakeWorker.all).toHaveLength(0);
  });
  it("a complete region answers cached, with or without optIn", async () => {
    opfs.files.set(OPT_RAW, 1000);
    await expect(prefetchRaw(OPT)).resolves.toEqual({ status: "cached", bytes: 1000 });
    await expect(prefetchRaw(OPT, { optIn: true })).resolves.toEqual({ status: "cached", bytes: 1000 });
    expect(FakeWorker.all).toHaveLength(0);
  });
  it("with optIn: one worker, its progress, done", async () => {
    const seen: unknown[] = [];
    const r = prefetchRaw(OPT, { optIn: true, onProgress: (p) => seen.push(p) });
    await flush();
    expect(FakeWorker.all).toHaveLength(1);
    FakeWorker.all[0]!.emit({ status: "progress", bytes: 10, total: 1000, phase: "download" });
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
    expect(seen).toEqual([{ loaded: 10, total: 1000, step: "download" }]);
  });
  it("with optIn, an abort: aborted, the worker terminated, the partial removed (never .raw)", async () => {
    const ac = new AbortController();
    const r = prefetchRaw(OPT, { optIn: true, signal: ac.signal });
    await flush();
    const w = FakeWorker.all[0]!;
    opfs.files.set(`${OPT_RAW}.partial`, 300);
    ac.abort();
    await expect(r).resolves.toEqual({ status: "aborted" });
    expect(w.terminated).toBe(true);
    await flush();
    expect(opfs.removed).toEqual([`${OPT_RAW}.partial`]);
  });
  it("optIn on an entry that is not opt-in changes nothing", async () => {
    const r = prefetchRaw(entry, { optIn: true });
    await flush();
    expect(FakeWorker.all).toHaveLength(1);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await expect(r).resolves.toEqual({ status: "done", bytes: 1000 });
  });
  it("no OPFS: unavailable, even without optIn", async () => {
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => { throw new Error("SecurityError"); } } });
    await expect(prefetchRaw(OPT)).resolves.toEqual({ status: "unavailable" });
    await expect(prefetchRaw(OPT, { optIn: true })).resolves.toEqual({ status: "unavailable" });
    expect(FakeWorker.all).toHaveLength(0);
  });
});

describe("the writer's lock: rawRegionLockName, isRawRegionWriting, removeRawPartial (HARDENING #100)", () => {
  it("rawRegionLockName is the lock prefetchRaw's writer holds", () => {
    expect(rawRegionLockName(entry)).toBe(LOCK);
  });
  it("isRawRegionWriting: held (any tab) or free; null without Web Locks, without query, or when the query throws", async () => {
    stub({ withLocks: true });
    locks!.held.add(LOCK);
    await expect(isRawRegionWriting(entry)).resolves.toBe(true);
    locks!.release(LOCK);
    await expect(isRawRegionWriting(entry)).resolves.toBe(false);
    locks!.query = () => Promise.reject(new Error("SecurityError"));
    await expect(isRawRegionWriting(entry)).resolves.toBeNull();
    stub();
    await expect(isRawRegionWriting(entry)).resolves.toBeNull();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => opfs.dir }) }, locks: { request: () => Promise.resolve() } });
    await expect(isRawRegionWriting(entry)).resolves.toBeNull();
  });
  it("isRawRegionWriting sees this page's own running download", async () => {
    stub({ withLocks: true });
    const r = prefetchRaw(entry);
    await until(() => FakeWorker.all.length > 0);
    await expect(isRawRegionWriting(entry)).resolves.toBe(true);
    FakeWorker.all[0]!.emit({ status: "done", bytes: 1000 });
    await r;
    await until(() => locks!.held.size === 0);
    await expect(isRawRegionWriting(entry)).resolves.toBe(false);
  });
  it("removeRawPartial under a free lock: the partial goes, .raw stays", async () => {
    stub({ withLocks: true });
    opfs.files.set(`${RAW}.partial`, 300);
    opfs.files.set(RAW, 1000);
    await expect(removeRawPartial(entry)).resolves.toBe(true);
    expect(opfs.removed).toEqual([`${RAW}.partial`]);
    expect(opfs.files.has(RAW)).toBe(true);
    await until(() => locks!.held.size === 0);
    expect(locks!.held.size).toBe(0);
  });
  it("removeRawPartial while a writer holds the lock: false, nothing removed", async () => {
    stub({ withLocks: true });
    locks!.held.add(LOCK);
    opfs.files.set(`${RAW}.partial`, 300);
    await expect(removeRawPartial(entry)).resolves.toBe(false);
    expect(opfs.removed).toEqual([]);
    expect(opfs.files.has(`${RAW}.partial`)).toBe(true);
  });
  it("removeRawPartial: no partial, or no OPFS, is false", async () => {
    stub({ withLocks: true });
    await expect(removeRawPartial(entry)).resolves.toBe(false);
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => { throw new Error("SecurityError"); } }, locks });
    await expect(removeRawPartial(entry)).resolves.toBe(false);
  });
  it("removeRawPartial without Web Locks only tries: it removes, unless the file is held", async () => {
    stub();
    opfs.files.set(`${RAW}.partial`, 300);
    await expect(removeRawPartial(entry)).resolves.toBe(true);
    expect(opfs.removed).toEqual([`${RAW}.partial`]);
    opfs.files.set(`${RAW}.partial`, 300);
    opfs.locked.add(`${RAW}.partial`);
    await expect(removeRawPartial(entry)).resolves.toBe(false);
    expect(opfs.files.has(`${RAW}.partial`)).toBe(true);
  });
});

// The terminated prefetch worker can hold its partial for a while after terminate() (Blink force-terminates a busy
// worker only 2 s later). One removal then failed silently, and a Download right after Cancel met the old handle and
// said another tab was downloading (HARDENING #100, the second review).
describe("a flight that gives up removes its partial under its lock, retried while the dying worker holds it (HARDENING #100)", () => {
  /** Each test's own opt-in entry, so a flight that a failing test leaves open is never joined by the next one. */
  let n = 0, E = OPT, PARTIAL = "", E_LOCK = "";
  beforeEach(() => {
    vi.useFakeTimers();
    E = { ...OPT, name: `full${++n}` };
    PARTIAL = `${rawRegionName(E)!}.partial`;
    E_LOCK = rawRegionLockName(E);
  });
  /** The page's download of E, cancelled while its terminated worker still holds the partial it wrote. */
  async function cancelWhileHeld() {
    const ac = new AbortController();
    const r = prefetchRaw(E, { optIn: true, signal: ac.signal });
    await vi.advanceTimersByTimeAsync(0); // with Web Locks, the grant is a task later
    expect(FakeWorker.all).toHaveLength(1);
    opfs.files.set(PARTIAL, 300);
    opfs.locked.add(PARTIAL); // its access handle outlives terminate()
    ac.abort();
    return r;
  }

  it("Cancel resolves aborted at once; the lock stays held until the partial goes, at the first retry after the worker lets it go", async () => {
    stub({ withLocks: true });
    await expect(cancelWhileHeld()).resolves.toEqual({ status: "aborted" });
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(opfs.files.has(PARTIAL)).toBe(true);
    expect(locks!.held.has(E_LOCK)).toBe(true);
    await expect(isRawRegionWriting(E)).resolves.toBe(true);
    const refused = removeRawPartial(E); // ifAvailable, under that lock
    await vi.advanceTimersByTimeAsync(0);
    await expect(refused).resolves.toBe(false);
    opfs.locked.delete(PARTIAL); // the worker is gone
    await vi.advanceTimersByTimeAsync(100);
    expect(opfs.removed).toEqual([PARTIAL]);
    expect(locks!.held.size).toBe(0);
  });

  it("a partial that stays held: the cleanup gives up after about 3 s without throwing, frees the lock and leaves the file for later", async () => {
    stub({ withLocks: true });
    const e = { ...entry, name: "mathlib-silent" }; // any entry, opt-in or not
    const partial = `${rawRegionName(e)!}.partial`;
    const r = prefetchRaw(e, { silenceMs: 1000 });
    let answer: unknown = null;
    void r.then((v) => { answer = v; });
    await vi.advanceTimersByTimeAsync(0);
    opfs.files.set(partial, 300);
    opfs.locked.add(partial); // held for good
    await vi.advanceTimersByTimeAsync(1000); // the silence: terminated, and the first removal refused
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    await vi.advanceTimersByTimeAsync(2900);
    expect(answer).toBeNull(); // a silence's callers are answered when the cleanup ends
    expect(locks!.held.has(rawRegionLockName(e))).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(answer).toEqual({ status: "silent" });
    expect(locks!.held.size).toBe(0);
    expect(opfs.files.has(partial)).toBe(true); // for a later prefetch, removeRawPartial or a sweep
    opfs.locked.delete(partial);
    const later = removeRawPartial(e);
    await vi.advanceTimersByTimeAsync(0);
    await expect(later).resolves.toBe(true);
  });

  it("a commit the dying worker finishes meanwhile ends the cleanup at the next retry (the partial is gone) and reports done", async () => {
    stub({ withLocks: true });
    const e = { ...entry, name: "mathlib-commit" };
    const raw = rawRegionName(e)!, partial = `${raw}.partial`;
    const r = prefetchRaw(e, { silenceMs: 1000 });
    let answer: unknown = null;
    void r.then((v) => { answer = v; });
    await vi.advanceTimersByTimeAsync(0);
    opfs.files.set(partial, 300);
    opfs.locked.add(partial);
    await vi.advanceTimersByTimeAsync(1300); // the silence, then refused removals
    opfs.locked.delete(partial); opfs.files.delete(partial); opfs.files.set(raw, 1000); // its rename, before it died
    await vi.advanceTimersByTimeAsync(100);
    expect(answer).toEqual({ status: "done", bytes: 1000 });
    expect(opfs.removed).toEqual([]); // .raw is never removed
    expect(locks!.held.size).toBe(0);
  });

  for (const withLocks of [true, false]) {
    it(`a Download right after Cancel waits for the cleanup, then downloads: never busy, never onBusyWait${withLocks ? "" : " (no Web Locks)"}`, async () => {
      stub({ withLocks });
      await expect(cancelWhileHeld()).resolves.toEqual({ status: "aborted" });
      const waits: string[] = [], answers: unknown[] = [];
      const again = prefetchRaw(E, { optIn: true, onBusy: "wait", busyWaitMs: 3_600_000, onBusyWait: () => waits.push("waiting") });
      const ret = prefetchRaw(E, { optIn: true }); // a "return" caller of this page
      void again.then((v) => answers.push(v));
      void ret.then((v) => answers.push(v));
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWorker.all).toHaveLength(1); // no new worker meets the old handle
      expect([waits, answers]).toEqual([[], []]);
      opfs.locked.delete(PARTIAL);
      await vi.advanceTimersByTimeAsync(200); // the next retry removes it; then the new flight starts
      expect(opfs.removed).toEqual([PARTIAL]);
      expect(FakeWorker.all).toHaveLength(2);
      FakeWorker.all[1]!.emit({ status: "done", bytes: 1000 });
      await expect(again).resolves.toEqual({ status: "done", bytes: 1000 });
      await expect(ret).resolves.toEqual({ status: "done", bytes: 1000 });
      expect(waits).toEqual([]);
    });

    it(`a new flight whose every caller leaves while it waits for the cleanup starts nothing${withLocks ? "" : " (no Web Locks)"}`, async () => {
      stub({ withLocks });
      await expect(cancelWhileHeld()).resolves.toEqual({ status: "aborted" });
      const ac = new AbortController();
      const again = prefetchRaw(E, { optIn: true, signal: ac.signal });
      await vi.advanceTimersByTimeAsync(200);
      ac.abort();
      await expect(again).resolves.toEqual({ status: "aborted" });
      opfs.locked.delete(PARTIAL);
      await vi.advanceTimersByTimeAsync(200);
      expect(opfs.removed).toEqual([PARTIAL]);
      expect(FakeWorker.all).toHaveLength(1);
      expect(locks?.held.size ?? 0).toBe(0);
    });
  }
});

describe("rawRegionState: absent apart from unreadable, for a cached-only boot's check before its runtime (HARDENING #100)", () => {
  it("complete; absent when not stored or another size; unreadable when the size cannot be read; absent again when the read finds it gone", async () => {
    await expect(rawRegionState(OPT)).resolves.toBe("absent");
    opfs.files.set(OPT_RAW, 999);
    await expect(rawRegionState(OPT)).resolves.toBe("absent");
    opfs.files.set(OPT_RAW, 1000);
    await expect(rawRegionState(OPT)).resolves.toBe("complete");
    opfs.unreadable.set(OPT_RAW, "NoModificationAllowedError"); // held: busy, not gone
    await expect(rawRegionState(OPT)).resolves.toBe("unreadable");
    opfs.unreadable.set(OPT_RAW, "NotReadableError");
    await expect(rawRegionState(OPT)).resolves.toBe("unreadable");
    opfs.unreadable.set(OPT_RAW, "NotFoundError"); // removed between the lookup and the read
    await expect(rawRegionState(OPT)).resolves.toBe("absent");
    expect(opfs.removed).toEqual([]);
  });
  it("a lookup that fails, for any reason, is absent: the Lean worker's own lookup reads every failure as not stored (SNAPSHOT_NOT_CACHED at once), so the page and the worker agree", async () => {
    opfs.files.set(OPT_RAW, 1000);
    for (const why of ["NotFoundError", "TypeMismatchError", "UnknownError", "InvalidStateError", "NoModificationAllowedError"]) {
      opfs.lookupFails.set(OPT_RAW, why);
      await expect(rawRegionState(OPT), why).resolves.toBe("absent");
      await expect(isRawCached(OPT), why).resolves.toBe(false);
    }
    // Only a file the lookup found but cannot size now is unreadable (held, not gone).
    opfs.lookupFails.clear();
    opfs.unreadable.set(OPT_RAW, "UnknownError");
    await expect(rawRegionState(OPT)).resolves.toBe("unreadable");
    expect(opfs.removed).toEqual([]);
  });
  it("null without OPFS; isRawCached keeps its answers (false for an unreadable region, null without OPFS)", async () => {
    opfs.files.set(OPT_RAW, 1000);
    opfs.unreadable.set(OPT_RAW, "NoModificationAllowedError");
    await expect(isRawCached(OPT)).resolves.toBe(false);
    opfs.unreadable.clear();
    await expect(isRawCached(OPT)).resolves.toBe(true);
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => { throw new Error("SecurityError"); } } });
    await expect(rawRegionState(OPT)).resolves.toBeNull();
    await expect(isRawCached(OPT)).resolves.toBeNull();
  });
});

describe("sweepStaleRegions (HARDENING #95): earlier bakes of the served entries", () => {
  const d16 = (c: string) => c.repeat(16);
  const init = { name: "init", url: "/snapshots/init.x.snapz", bytes: 100, transfer: 40, digest: `sha256:${"11".repeat(32)}`, imports: [] };
  const index: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [init, entry] };
  const liveInit = snapshotCacheKey(init), liveMathlib = snapshotCacheKey(entry);
  const LIVE = [`${liveInit}.raw`, `${liveMathlib}.raw`, `${liveMathlib}.raw.partial`, liveMathlib, `${liveMathlib}.partial`];
  const STALE = [
    `init.${d16("c")}.snapz.raw`,
    `mathlib.${d16("d")}.snapz.raw`, `mathlib.${d16("d")}.snapz.raw.partial`,
    `mathlib.${d16("e")}.snapz`, `mathlib.${d16("e")}.snapz.partial`,
    "mathlib.999.300.snapz.raw", // the size-form key of an entry without a digest
  ];
  const FOREIGN = [
    `widgets.${d16("f")}.snapz.raw`, // a name this index does not list
    `mathlib.dev.${d16("a")}.snapz.raw`, // an unpromoted bake under another name
    "mathlib.snapz.raw", "notes.txt", `mathlib.${d16("d")}.snapz.raw.bak`, // key shapes this does not know
  ];
  const plant = (names: string[]) => { for (const n of names) opfs.files.set(n, 1); };

  it("removes every other digest of a listed name, raw, compressed and partial; keeps live keys and foreign names", async () => {
    plant([...LIVE, ...STALE, ...FOREIGN]);
    const gone = await sweepStaleRegions(index);
    expect(new Set(gone)).toEqual(new Set(STALE));
    expect(new Set(opfs.files.keys())).toEqual(new Set([...LIVE, ...FOREIGN]));
  });

  it("collects the names before removing any: a walk that ends at the first removal still sweeps them all", async () => {
    plant([...STALE, ...LIVE]); // the stale names first: removing while walking would end after the first one
    expect((await sweepStaleRegions(index)).length).toBe(STALE.length);
  });

  it("skips a locked file (another tab holds it) and removes the rest", async () => {
    plant([...LIVE, ...STALE]);
    opfs.locked.add(STALE[1]!);
    const gone = await sweepStaleRegions(index);
    expect(new Set(gone)).toEqual(new Set(STALE.filter((n) => n !== STALE[1])));
    expect(opfs.files.has(STALE[1]!)).toBe(true);
  });

  it("never throws: no OPFS, no cache directory, or a walk that fails remove nothing", async () => {
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => { throw new Error("SecurityError"); } } });
    await expect(sweepStaleRegions(index)).resolves.toEqual([]);
    stub();
    vi.stubGlobal("navigator", { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => { throw new Error("NotFoundError"); } }) } });
    await expect(sweepStaleRegions(index)).resolves.toEqual([]);
    stub();
    plant(STALE);
    opfs.keysThrow = true;
    await expect(sweepStaleRegions(index)).resolves.toEqual([]);
    expect(opfs.files.size).toBe(STALE.length);
  });

  it("an index whose entry has no digest keeps its size-form key and sweeps the other bakes of its name", async () => {
    const plain = { name: "mathlib", url: "/snapshots/mathlib.snapz", bytes: 1000, transfer: 400, imports: [] };
    const idx: SnapshotIndex = { schema: "qed64.snapshot-index/v1", snapshots: [plain] };
    const live = `${snapshotCacheKey(plain)}.raw`;
    expect(live).toBe("mathlib.1000.400.snapz.raw");
    plant([live, "mathlib.999.300.snapz.raw", `mathlib.${d16("d")}.snapz.raw`, `init.${d16("c")}.snapz.raw`]);
    expect(new Set(await sweepStaleRegions(idx))).toEqual(new Set(["mathlib.999.300.snapz.raw", `mathlib.${d16("d")}.snapz.raw`]));
    expect(opfs.files.has(live) && opfs.files.has(`init.${d16("c")}.snapz.raw`)).toBe(true); // init is not listed here
  });

  // HARDENING #100: the page's retired names (the opt-in regions it stored). A name the index no longer lists (the kill
  // switch, a dropped or renamed entry) loses every key-shaped file; a listed one behaves as before.
  const RETIRED = [`full.${d16("f")}.snapz.raw`, `full.${d16("f")}.snapz`, `full.${d16("f")}.snapz.raw.partial`, "full.12.34.snapz.raw"];
  const UNKNOWN = ["full.snapz.raw", "full.notes"];

  it("retired: every key-shaped file of a name the index no longer lists goes; other shapes and live keys stay", async () => {
    plant([...LIVE, ...RETIRED, ...UNKNOWN]);
    const gone = await sweepStaleRegions(index, { retired: ["full"] });
    expect(new Set(gone)).toEqual(new Set(RETIRED));
    expect(new Set(opfs.files.keys())).toEqual(new Set([...LIVE, ...UNKNOWN]));
  });

  it("retired: a held file is skipped and the rest go", async () => {
    plant([...LIVE, ...RETIRED]);
    opfs.locked.add(`full.${d16("f")}.snapz`);
    const gone = await sweepStaleRegions(index, { retired: ["full"] });
    expect(new Set(gone)).toEqual(new Set(RETIRED.filter((n) => n !== `full.${d16("f")}.snapz`)));
    expect(opfs.files.has(`full.${d16("f")}.snapz`)).toBe(true);
  });

  it("retired: a name the index lists changes nothing; a name a bake could not write is ignored; without opts, full.* stays", async () => {
    plant([...LIVE, ...STALE, ...FOREIGN, ...RETIRED]);
    expect(new Set(await sweepStaleRegions(index, { retired: ["mathlib"] }))).toEqual(new Set(STALE));
    expect(new Set(opfs.files.keys())).toEqual(new Set([...LIVE, ...FOREIGN, ...RETIRED]));
    plant(STALE);
    expect(new Set(await sweepStaleRegions(index, { retired: ["", "../x", ".full", "full/x"] }))).toEqual(new Set(STALE));
    expect(new Set(opfs.files.keys())).toEqual(new Set([...LIVE, ...FOREIGN, ...RETIRED]));
    plant(STALE);
    expect(new Set(await sweepStaleRegions(index))).toEqual(new Set(STALE));
    expect(new Set(opfs.files.keys())).toEqual(new Set([...LIVE, ...FOREIGN, ...RETIRED]));
  });

  it("retired: a walk that ends at the first removal still sweeps them all", async () => {
    plant([...RETIRED, ...LIVE]); // the retired names first: removing while walking would end after the first one
    expect((await sweepStaleRegions(index, { retired: ["full"] })).length).toBe(RETIRED.length);
  });
});
