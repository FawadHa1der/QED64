// The raw (inflated) snapshot region cache in OPFS, and the one way to fill it
// (docs/EMBEDDING.md §7.4).
//
// A Lean worker sync-reads `<cacheKey>.raw` straight into its heap; producing
// that file — download + gunzip — happens in a disposable prefetch worker whose
// heap dies when it is done (a Lean worker that streams and inflates itself
// measured ~4.6 GB heavier for its whole life). Since W5 the prefetch worker is
// the only writer of `.raw`, through `<cacheKey>.raw.partial` and a rename.
// A fresh write first asks for durable storage (askPersistence; never awaited,
// HARDENING #75).
//
// prefetchRaw is single-flight per cache key:
//   * in this page: callers of one key share one worker; each keeps its own
//     onProgress, signal, onBusy and busyWaitMs (silenceMs and workerUrl are
//     the first caller's); an abort detaches only that caller, and the
//     worker is terminated when every caller has aborted. A new flight of a
//     key starts once this page's previous one has ended (`runs`);
//   * across tabs: the writer holds the Web Lock `qed64-raw:<cacheKey>` for
//     its whole life. A flight asks for it with ifAvailable first, so "another
//     tab is writing" is the lock's answer, never a guess from how soon a free
//     lock is granted (a task away). Then each caller either returns "busy"
//     (onBusy "return") or waits for the lock, re-probes `.raw` and finds it
//     done (onBusy "wait", what loadSnapshotByName uses).
// On silence or abort the worker is terminated, `.raw.partial` removed (never
// `.raw`; retried for up to about 3 s while the dying worker still holds it,
// with the lock kept), and `.raw` re-probed: a commit that finished just before
// reports "done". An aborting caller resolves at once, not after that cleanup.
// After a flight settles no message or timer has any effect. It never throws.
// Opt-in entries (docs/EMBEDDING.md §8; HARDENING #100) download only with prefetchRaw's `optIn`, the visitor's click;
// a left-over partial goes only under its writer's lock (removeRawPartial), never while a download runs.
import { isOptIn, snapshotCacheKey, type SnapshotEntry, type SnapshotIndex } from "./snapshots";
import { failureCauseOf, type FailureCause } from "./failure";

/** The OPFS directory of the snapshot caches. */
export const SNAPSHOT_CACHE_DIR = "qed64-snapshots";
/** How long a prefetch may go without a message before the page stops
 * waiting for it (it reports every 500 ms while bytes arrive; HARDENING #54). */
export const PREFETCH_SILENCE_MS = 3 * 60 * 1000;

/** The raw region's file name in SNAPSHOT_CACHE_DIR, or null for an entry with no cache key. */
export function rawRegionName(entry: SnapshotEntry): string | null {
  const key = snapshotCacheKey(entry);
  return key ? `${key}.raw` : null;
}

/** The Web Lock a raw-region writer holds for its whole life (prefetchRaw's flight, in any tab of this origin). */
export function rawRegionLockName(entry: SnapshotEntry): string { return `qed64-raw:${snapshotCacheKey(entry)}`; }

/** Does a file in SNAPSHOT_CACHE_DIR belong to an entry of `index` (its
 * compressed copy, its raw region, or either one's partial)? Anything else
 * there is a stale bake or another index's entry; `sweepStaleRegions`
 * removes only other digests of the names `index` lists. */
export function isCacheKeyOf(fileName: string, index: SnapshotIndex): boolean {
  const base = fileName.replace(/(\.raw)?(\.partial)?$/, "");
  return index.snapshots.some((e) => snapshotCacheKey(e) === base);
}

async function cacheDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(SNAPSHOT_CACHE_DIR, { create });
  } catch { return null; }
}

/** How long a network-kind boot failure is remembered (HARDENING #63). */
export const NETWORK_FAILURE_MEMORY_MS = 60_000;
/** Module state every session of this page shares, never the relay's: per
 * cache key (else URL), when a session's boot last failed with a
 * network-kind cause while this entry was among its pre-open loads. A session
 * that finds its entry here downloads the region BEFORE it boots its runtime
 * (qed64-boot.ts downloadBeforeBoot), so a lasting network failure costs the
 * relay's retries no runtime. A completed download clears it; it expires
 * after NETWORK_FAILURE_MEMORY_MS; a reload forgets it. */
const networkFailures = new Map<string, number>();
/** @internal Remember that a boot loading `entry` failed with a network-kind cause at `at`. */
export function noteNetworkFailure(entry: SnapshotEntry, at: number = Date.now()): void { networkFailures.set(snapshotCacheKey(entry), at); }
/** @internal Did a boot loading `entry` fail with a network-kind cause in the last NETWORK_FAILURE_MEMORY_MS? */
export function networkFailedRecently(entry: SnapshotEntry, now: number = Date.now()): boolean {
  const key = snapshotCacheKey(entry), at = networkFailures.get(key);
  if (at === undefined) return false;
  if (now - at < NETWORK_FAILURE_MEMORY_MS) return true;
  networkFailures.delete(key);
  return false;
}
/** @internal Forget it: the region downloaded (or loaded) completely. */
export function clearNetworkFailure(entry: SnapshotEntry): void { networkFailures.delete(snapshotCacheKey(entry)); }

/** @internal What `entry`'s raw region is in OPFS (HARDENING #100): "complete" (stored at the index's size), "absent"
 * (not stored: a lookup that fails, for any reason, as the Lean worker's own lookup reads it, SNAPSHOT_NOT_CACHED at
 * once; another size; a read that says NotFoundError; or no cache key), "unreadable" (the file is there, but reading
 * its size failed: another tab's or worker's handle may hold it; the Lean worker's open decides it, with a bounded
 * wait while it is held), or null (no OPFS here). A cached-only boot's check before its runtime (qed64-boot.ts
 * refuseUncachedOptIn) refuses only "absent" and null: busy is not gone. Never throws. */
export async function rawRegionState(entry: SnapshotEntry): Promise<"complete" | "absent" | "unreadable" | null> {
  const name = rawRegionName(entry);
  const dir = await cacheDir(true);
  if (!dir) return null;
  if (!name) return "absent";
  let file: FileSystemFileHandle;
  try { file = await dir.getFileHandle(name); } catch { return "absent"; } // the worker's lookup: not stored
  try { return (await file.getFile()).size === entry.bytes ? "complete" : "absent"; } catch (error) {
    return (error as { name?: unknown } | null)?.name === "NotFoundError" ? "absent" : "unreadable"; // removed meanwhile, or held
  }
}

/** Is the entry's raw region complete in OPFS? (null: no OPFS here; false when it is absent or cannot be read now) */
export async function isRawCached(entry: SnapshotEntry): Promise<boolean | null> {
  const state = await rawRegionState(entry);
  return state === null ? null : state === "complete";
}

/** Remove the entry's raw region (and its partial). Resolves whether anything was removed. */
export async function removeRawRegion(entry: SnapshotEntry): Promise<boolean> {
  const name = rawRegionName(entry);
  const dir = await cacheDir(false);
  if (!dir || !name) return false;
  let removed = false;
  for (const f of [name, `${name}.partial`]) {
    try { await dir.removeEntry(f); removed = true; } catch { /* absent or locked */ }
  }
  return removed;
}

/** Is a writer filling `entry`'s raw region now, in this tab or another tab of this origin (its Web Lock,
 * rawRegionLockName, is held)? Also true while a writer that gave up still removes its partial (up to about 3 s).
 * null when this browser has no Web Locks or the query fails. Never throws. */
export async function isRawRegionWriting(entry: SnapshotEntry): Promise<boolean | null> {
  const locks = (navigator as { locks?: LockManager }).locks;
  if (!locks || typeof locks.query !== "function") return null;
  try {
    const name = rawRegionLockName(entry);
    return ((await locks.query()).held ?? []).some((l) => l.name === name);
  } catch { return null; }
}

/** Remove `entry`'s left-over `.raw.partial` (an interrupted download: a reload, a closed tab or a crash ended its
 * prefetch worker before its own cleanup), never `.raw`. The removal runs under the writer's Web Lock, taken with
 * ifAvailable: a download that runs keeps its partial, and one that starts meanwhile waits for the removal.
 * Resolves whether the partial was removed: false when there was none, a writer holds the lock or the file, or
 * there is no OPFS. Without Web Locks it only tries (a writer's open handle refuses the removal). Never throws. */
export async function removeRawPartial(entry: SnapshotEntry): Promise<boolean> {
  const name = rawRegionName(entry);
  const dir = await cacheDir(false);
  if (!dir || !name) return false;
  const remove = async () => { try { await dir.removeEntry(`${name}.partial`); return true; } catch { return false; } };
  const locks = (navigator as { locks?: LockManager }).locks;
  if (!locks) return remove();
  try {
    return (await locks.request(rawRegionLockName(entry), { ifAvailable: true }, async (lock) => (lock ? remove() : false))) === true;
  } catch { return false; }
}

/** A name a bake could have written (bake-snapshot's --name rule): the only retired names sweepStaleRegions uses. */
const RETIRED_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** What follows `<name>.` in a cache key snapshotCacheKey makes (digest form, or the size fallback), then the file's
 * own suffix: the compressed copy, the raw region, or either one's partial. */
const KEY_TAIL = /^(?:[0-9a-f]{16}|\d+\.\d+)\.snapz(?:\.raw)?(?:\.partial)?$/;
const KEY_SUFFIX = /\.(?:[0-9a-f]{16}|\d+\.\d+)\.snapz$/;

/** Remove the cache files of earlier bakes of the entries `index` lists, and resolve their names (HARDENING #95).
 * A cache key names its bake's digest, so every runtime release writes new regions under new keys and nothing reads
 * the old ones again; left alone, each release a returning visitor loaded Mathlib under leaves its ~1.2 GB behind.
 * - Removed: a file of a name `index` lists whose key is not one of `index`'s (another digest of that name). Every
 *   index lists `init`, so on a shared origin an overlay's `init` of another digest goes too, and so does an
 *   overlay entry that reuses a served name.
 * - Kept: every file of a live key, partials too (an in-flight prefetch holds them); a name `index` does not list
 *   (another index's entry under its own name, an unpromoted bake under another name); a key shape this does not
 *   know. So a consumer whose entry names change between releases still removes its unlisted names itself.
 * - A locked file (another tab reading or writing it) is skipped.
 * - `opts.retired` (HARDENING #100): names whose files go whenever their key is not one of `index`'s. The stock page
 *   passes the opt-in names it stored, so an entry the index stops serving (the kill switch, a dropped or renamed
 *   entry) frees its regions; a retired name `index` lists behaves as above.
 * - Names are collected before anything is removed: what a `dir.keys()` walk yields after an entry is removed
 *   during it is unspecified (HARDENING lesson 25, #95).
 * Call it with the index that this page serves: never with an unpromoted (`?snapshots=<dir>`) one, whose keys
 * differ from the served ones by design. A tab of an older release that still runs, and later reboots, downloads
 * its region again (docs/DEPLOY.md "Old shells"). Never throws. */
export async function sweepStaleRegions(index: SnapshotIndex, opts: { retired?: readonly string[] } = {}): Promise<string[]> {
  const dir = await cacheDir(false);
  if (!dir) return [];
  const listed = [
    ...index.snapshots.flatMap((e) => {
      const key = snapshotCacheKey(e);
      return KEY_SUFFIX.test(key) ? [key.replace(KEY_SUFFIX, "")] : [];
    }),
    // HARDENING #100: a page's retired names (the opt-in regions it stored). A name the index no longer lists loses every
    // key-shaped file; a name it lists changes nothing (its live key stays). Names a bake could not write are ignored.
    ...(Array.isArray(opts?.retired) ? (opts.retired as readonly unknown[]) : []).filter((n): n is string => typeof n === "string" && RETIRED_NAME.test(n)),
  ];
  const stale = (name: string) => !isCacheKeyOf(name, index)
    && listed.some((n) => name.startsWith(`${n}.`) && KEY_TAIL.test(name.slice(n.length + 1)));
  const names: string[] = [];
  try {
    // FileSystemDirectoryHandle's async iterator is not in this tsconfig's lib.
    for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
  } catch { return []; }
  const removed: string[] = [];
  for (const name of names.filter(stale)) {
    try { await dir.removeEntry(name); removed.push(name); } catch { /* locked by another tab, or already gone */ }
  }
  return removed;
}

export interface PrefetchRawOptions {
  /** `loaded`: bytes of the inflated region written so far; `total`: the
   * entry's raw size. `step` "inflate": the source is a local compressed copy
   * (no network); "download": the network. */
  onProgress?(p: { loaded: number; total: number; step: "download" | "inflate" }): void;
  signal?: AbortSignal;
  /** Give up after this long without a message (default PREFETCH_SILENCE_MS). */
  silenceMs?: number;
  workerUrl?: string;
  /** Another tab is writing this region: "wait" for it (at most `busyWaitMs`,
   * default PREFETCH_SILENCE_MS) and re-probe, or "return" busy at once. */
  onBusy?: "wait" | "return";
  busyWaitMs?: number;
  /** Called once when this caller starts waiting for another tab's writer (onBusy "wait"). */
  onBusyWait?(): void;
  /** The visitor's click that named an opt-in entry's size (docs/EMBEDDING.md §8 "Opt-in entries"): without it such an
   * entry resolves `error` (code SNAPSHOT_OPT_IN, kind other) before any worker starts, unless it is already complete
   * (`cached`). Ignored for any other entry. */
  optIn?: boolean;
}
export interface PrefetchRawResult {
  /** cached: complete before the call (no worker spawned); done: complete now;
   * unavailable: no OPFS or no cache key, or the worker could not use storage;
   * busy: another writer holds the region; silent: no message for silenceMs;
   * aborted: this caller's signal; error: the worker failed (`error` says how). */
  status: "cached" | "done" | "unavailable" | "busy" | "silent" | "aborted" | "error";
  bytes?: number;
  error?: FailureCause;
}

/** `wait` (onBusy "wait" only) starts this caller's wait for another tab's
 * writer: onBusyWait, and busy once its own busyWaitMs runs out. */
interface Caller { onProgress?: PrefetchRawOptions["onProgress"]; wait?(): void; waitTimer?: ReturnType<typeof setTimeout>; resolve(r: PrefetchRawResult): void; done: boolean }
/** `waiting`: another tab holds the lock and this flight is queued for it. */
interface Flight { callers: Set<Caller>; abortAll(): void; closed: boolean; waiting: boolean }
const flights = new Map<string, Flight>();
/** Per cache key: this page's latest flight until it has ended and released the writer's lock. One that gave up keeps
 * the lock while it removes its partial (dropPartial, up to about 3 s), and a new flight of the key waits for that here,
 * not in the lock's queue: this page's own writer never reads as another tab (busy, onBusyWait), and a new prefetch
 * worker meets the terminated one's handle only if that outlives the retries. */
const runs = new Map<string, Promise<void>>();

const refused = (entry: SnapshotEntry, why: string): PrefetchRawResult =>
  ({ status: "error", error: { kind: "other", stage: "snapshot", subject: entry.name, code: "SNAPSHOT_URL_REFUSED", message: why } });

export async function prefetchRaw(entry: SnapshotEntry, opts: PrefetchRawOptions = {}): Promise<PrefetchRawResult> {
  const key = snapshotCacheKey(entry);
  if (!key) return { status: "unavailable" };
  if (opts.signal?.aborted) return { status: "aborted" };
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  if (origin) {
    let target: URL | null = null;
    try { target = new URL(entry.url, origin); } catch { /* not a URL */ }
    if (!target || target.origin !== origin) return refused(entry, `${target?.origin ?? "an invalid URL"} is not this site`);
  }
  const cached = await isRawCached(entry);
  if (cached === null) return { status: "unavailable" };
  if (cached) return { status: "cached", bytes: entry.bytes };
  if (isOptIn(entry) && opts.optIn !== true) {
    return { status: "error", error: { kind: "other", stage: "snapshot", subject: entry.name, code: "SNAPSHOT_OPT_IN",
      message: `snapshot '${entry.name}' is opt-in: it downloads only on the visitor's click (prefetchRaw's optIn)` } };
  }
  if (opts.signal?.aborted) return { status: "aborted" };
  let flight = flights.get(key);
  if (flight?.closed) flight = undefined; // shutting down: never join it
  if (flight?.waiting && opts.onBusy !== "wait") return { status: "busy" }; // queued behind another tab

  return new Promise<PrefetchRawResult>((resolve) => {
    const caller: Caller = {
      onProgress: opts.onProgress,
      resolve: (r) => { if (!caller.done) { caller.done = true; clearTimeout(caller.waitTimer); resolve(r); } },
      done: false,
    };
    // Register the caller BEFORE the flight can start: a lock granted at once
    // must already see who is waiting.
    const fresh = !flight;
    const f: Flight = flight ?? { callers: new Set(), abortAll: () => {}, closed: false, waiting: false };
    if (fresh) flights.set(key, f);
    const detach = (r: PrefetchRawResult) => {
      if (!f.callers.delete(caller)) return;
      caller.resolve(r);
      if (f.callers.size === 0) f.abortAll();
    };
    if (opts.onBusy === "wait") caller.wait = () => {
      try { opts.onBusyWait?.(); } catch { /* an embedder's callback never breaks the flight */ }
      caller.waitTimer = setTimeout(() => detach({ status: "busy" }), opts.busyWaitMs ?? PREFETCH_SILENCE_MS);
    };
    f.callers.add(caller);
    if (f.waiting) caller.wait?.(); // joined a flight already queued behind another tab
    opts.signal?.addEventListener("abort", () => detach({ status: "aborted" }), { once: true });
    if (fresh) {
      const settle = (r: PrefetchRawResult) => {
        close(key, f);
        for (const c of f.callers) c.resolve(r);
      };
      const run = runFlight(entry, key, f, opts, runs.get(key)).then(settle, (e: unknown) => settle({ status: "error", error: failureCauseOf(e, { stage: "snapshot", subject: entry.name }) }));
      runs.set(key, run);
      void run.then(() => { if (runs.get(key) === run) runs.delete(key); });
    }
  });
}

/** A flight that is settling or shutting down takes no new callers. */
function close(key: string, f: Flight): void {
  f.closed = true;
  if (flights.get(key) === f) flights.delete(key);
}

async function runFlight(entry: SnapshotEntry, key: string, f: Flight, opts: PrefetchRawOptions, before?: Promise<void>): Promise<PrefetchRawResult> {
  if (before) {
    // This page's previous flight of the key has not ended (one that gave up still removes its partial, under the
    // lock): start after it. If every caller leaves meanwhile, nothing starts.
    f.abortAll = () => close(key, f);
    await before;
    if (f.closed) return { status: "aborted" };
  }
  const locks = (navigator as { locks?: LockManager }).locks;
  if (!locks) return runWorker(entry, key, f, opts);
  const name = rawRegionLockName(entry); // = qed64-raw:<key>
  const wait = new AbortController();
  f.abortAll = () => { close(key, f); wait.abort(); };
  const write = async (): Promise<PrefetchRawResult> => {
    f.waiting = false;
    for (const c of f.callers) clearTimeout(c.waitTimer);
    if (await isRawCached(entry)) return { status: "done", bytes: entry.bytes }; // another tab finished it
    // After the probe: a last abort during it had no worker to terminate yet.
    if (f.callers.size === 0) return { status: "aborted" };
    return runWorker(entry, key, f, opts);
  };
  try {
    // ifAvailable first: whether another tab is writing is the lock's answer,
    // never a guess from how soon a free lock is granted (a task away).
    const now = await locks.request(name, { ifAvailable: true }, (lock) => lock && write());
    if (now) return now;
    // Another tab is writing this region: "return" callers are answered busy, "wait" callers queue for it.
    for (const c of f.callers) if (!c.wait) { f.callers.delete(c); c.resolve({ status: "busy" }); }
    if (f.callers.size === 0) { close(key, f); return { status: "busy" }; }
    f.waiting = true;
    for (const c of f.callers) c.wait?.();
    return await locks.request(name, { signal: wait.signal }, write);
  } catch {
    return f.callers.size === 0 ? { status: "aborted" } : { status: "busy" }; // the lock wait was cut short
  }
}

/** Durable storage for the region about to be written (the 1.1 GB umbrella region is otherwise evictable). Asked,
 * never awaited: Firefox prompts, and in Playwright Firefox 153 the promise never settled (HARDENING #75); a denied
 * request is best-effort storage. The library packs' installer made this ask until D1 (2026-11). */
function askPersistence(): void {
  Promise.resolve().then(() => navigator.storage.persist?.()).catch(() => { /* best-effort */ });
}

/** How long a flight that gave up retries removing its partial: the terminated prefetch worker keeps its access handle
 * until it is gone, and Blink force-terminates a busy worker only 2 s after terminate() (HARDENING #55). Async sleeps,
 * timed like the Lean worker's RAW_BUSY. */
const PARTIAL_HELD = { waitMs: 3000, retryMs: 100 };

/** giveUp's cleanup: remove `<key>.raw.partial` (never `.raw`), retried every PARTIAL_HELD.retryMs until it is removed
 * or gone (NotFoundError), for up to about PARTIAL_HELD.waitMs. One still held then stays for a later prefetch (its
 * worker removes it first), removeRawPartial, removeRawRegion or a sweep. Never throws. */
async function dropPartial(key: string): Promise<void> {
  const dir = await cacheDir(false);
  if (!dir) return;
  const started = performance.now();
  for (;;) {
    try { await dir.removeEntry(`${key}.raw.partial`); return; } catch (error) {
      if ((error as { name?: unknown } | null)?.name === "NotFoundError") return; // gone, or never written
    }
    if (performance.now() - started >= PARTIAL_HELD.waitMs) return; // still held: left for later
    await new Promise((r) => setTimeout(r, PARTIAL_HELD.retryMs));
  }
}

function runWorker(entry: SnapshotEntry, key: string, f: Flight, opts: PrefetchRawOptions): Promise<PrefetchRawResult> {
  askPersistence();
  const silenceMs = opts.silenceMs ?? PREFETCH_SILENCE_MS;
  return new Promise<PrefetchRawResult>((resolve) => {
    let settled = false;
    let bail: ReturnType<typeof setTimeout> | undefined;
    let w: Worker;
    try {
      w = new Worker(opts.workerUrl ?? "/workers/snapshot-prefetch.worker.js");
    } catch (e) {
      resolve({ status: "error", error: { kind: "other", stage: "snapshot", subject: entry.name, code: "WORKER_LOAD_FAILED", message: String((e as Error)?.message ?? e) } });
      return;
    }
    const finish = (r: PrefetchRawResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(bail);
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
      resolve(r);
    };
    /** Silence or abort: the worker is gone; drop its partial, and report a commit that beat us to it. Resolving ends
     * the flight and frees the lock, so it waits for the cleanup; an aborting caller was answered before (detach). */
    const giveUp = (status: "silent" | "aborted") => {
      if (settled) return;
      settled = true;
      close(key, f); // a caller arriving during the cleanup starts a new flight, after this one (runs)
      clearTimeout(bail);
      w.onmessage = null;
      w.onerror = null;
      w.terminate();
      void (async () => {
        await dropPartial(key); // the terminated worker may still hold it for about 2 s
        resolve((await isRawCached(entry)) ? { status: "done", bytes: entry.bytes } : { status });
      })();
    };
    const arm = () => {
      clearTimeout(bail);
      bail = setTimeout(() => giveUp("silent"), silenceMs);
    };
    f.abortAll = () => giveUp("aborted");
    w.onerror = (e: ErrorEvent) => {
      if (settled) return;
      e.preventDefault?.();
      finish({ status: "error", error: { kind: "other", stage: "snapshot", subject: entry.name, code: "WORKER_LOAD_FAILED", message: e.message || "the prefetch worker failed to load" } });
    };
    w.onmessage = (e: MessageEvent) => {
      if (settled) return; // after the flight settled, nothing a worker says matters
      const m = e.data as { status?: string; code?: string; bytes?: number; total?: number; phase?: string; error?: string };
      if (m.status === "progress") {
        arm();
        for (const c of f.callers) c.onProgress?.({ loaded: m.bytes ?? 0, total: m.total ?? entry.bytes, step: m.phase === "inflate" ? "inflate" : "download" });
        return;
      }
      if (m.status === "error" || m.status === "unavailable" || m.status === "busy") {
        const cause = failureCauseOf(Object.assign(new Error(m.error ?? m.status), m.code ? { code: m.code } : {}), { stage: "snapshot", subject: entry.name });
        return finish({ status: m.status, error: cause });
      }
      finish({ status: "done", bytes: m.bytes ?? entry.bytes });
    };
    arm();
    // transferBytes: the compressed size the index declares, for a response
    // without a usable Content-Length (the worker's short-transfer check,
    // HARDENING #63); an older prefetch worker ignores it.
    w.postMessage({ url: entry.url, cacheKey: key, rawBytes: entry.bytes, ...(entry.transfer ? { transferBytes: entry.transfer } : {}) });
  });
}
