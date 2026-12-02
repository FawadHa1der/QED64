// Storage and Web Locks for the stock page's library choice (HARDENING #100, part 2): this tab's id, the heavy-tab
// marker and lock, the decision's lock and the region record. DOM-free and never throwing (underDecideLock passes its
// callback's failure on); every browser object is injected, so tests/unit/library-store.test.ts drives it with fakes.
// The decisions and words are library-choice.ts's.
import { DECIDE_LOCK, LOCK_PREFIX, MARK_PREFIX, REGIONS_KEY, TAB_KEY, markerRecord, markerVerdict, parseMarker, parseRegions, regionsRecord, type Marker } from "./library-choice";

export type KV = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
/** A storage whose getter may throw (window.localStorage does where site data is blocked). */
export interface Store { get(): KV | null }
export type Locks = Pick<LockManager, "request" | "query">;

export const storeOf = (get: () => KV): Store => ({ get: () => { try { return get(); } catch { return null; } } });
export function readKey(s: Store | null, key: string): string | null {
  try { return s?.get()?.getItem(key) ?? null; } catch { return null; }
}
export function writeKey(s: Store | null, key: string, value: string | null): boolean {
  try {
    const kv = s?.get();
    if (!kv) return false;
    if (value === null) kv.removeItem(key); else kv.setItem(key, value);
    return true;
  } catch { return false; }
}
export function takeKey(s: Store | null, key: string): string | null {
  const v = readKey(s, key);
  if (v !== null) writeKey(s, key, null);
  return v;
}
export function keysWithPrefix(s: Store | null, prefix: string): string[] {
  try {
    const kv = s?.get();
    if (!kv) return [];
    const out: string[] = [];
    for (let i = 0; i < kv.length; i += 1) { const k = kv.key(i); if (k !== null && k.startsWith(prefix)) out.push(k); }
    return out;
  } catch { return []; }
}
/** Every Web Lock held in this origin (this tab's and other tabs'), or null without Web Locks or when the query throws. */
export async function heldLockNames(locks: Locks | undefined): Promise<string[] | null> {
  if (!locks || typeof locks.query !== "function") return null;
  try { return ((await locks.query()).held ?? []).flatMap((l) => (typeof l.name === "string" ? [l.name] : [])); } catch { return null; }
}
export const newTabId = (): string => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
/** This tab's id: kept in sessionStorage, so a reload and a discard keep it. A fresh one when there is none, it is
 * malformed, or another live tab holds its lock (a duplicated tab copies sessionStorage). */
export function tabIdOf(session: Store | null, held: readonly string[], make: () => string = newTabId): string {
  const id = readKey(session, TAB_KEY);
  if (id !== null && /^[A-Za-z0-9-]{8,64}$/.test(id) && !held.includes(LOCK_PREFIX + id)) return id;
  const fresh = make();
  writeKey(session, TAB_KEY, fresh);
  return fresh;
}
/** Every heavy marker, parsed (malformed ones skipped); nothing is removed. */
export function readMarkers(local: Store | null): Marker[] {
  return keysWithPrefix(local, MARK_PREFIX).flatMap((k) => { const m = parseMarker(k.slice(MARK_PREFIX.length), readKey(local, k)); return m ? [m] : []; });
}
/** The load's marker scan (HARDENING #100; lib #3). `listed` are the marker keys read BEFORE `held` was queried:
 * - a marker whose lock is held is live, and kept;
 * - an unheld one that is gone when re-read here raced a clean exit (the exit events remove the marker, then the
 *   document's locks go), and is ignored;
 * - any other unheld one is consumed (removed): a crash unless it is this tab's own after a discard;
 * - a malformed one is removed. */
export function consumeMarkers(local: Store | null, listed: readonly string[], held: readonly string[], me: string, discarded: boolean): { crashed: string[]; live: Marker[] } {
  const crashed: string[] = [], live: Marker[] = [];
  for (const key of listed) {
    const raw = readKey(local, key);
    if (raw === null) continue;
    const m = parseMarker(key.slice(MARK_PREFIX.length), raw);
    if (!m) { writeKey(local, key, null); continue; }
    const v = markerVerdict(m, held, me, discarded);
    if (v === "live") { live.push(m); continue; }
    writeKey(local, key, null);
    if (v === "crash") crashed.push(m.name);
  }
  return { crashed, live };
}
/** Record `name`'s stored region (`digest`), or its removal (null); keeps at most 16 names, the newest last. */
export function recordRegion(local: Store | null, name: string, digest: string | null): boolean {
  const r = parseRegions(readKey(local, REGIONS_KEY));
  delete r[name];
  const kept = Object.entries(r).slice(-15);
  return writeKey(local, REGIONS_KEY, regionsRecord({ ...Object.fromEntries(kept), [name]: digest }));
}
/** Run the load decision `f` holding DECIDE_LOCK (HARDENING #100; PLAN §4), so loads that start together (a restored
 * session) decide one after another, and each one's query sees the heavy lock the one before took. The wait is bounded:
 * past `waitMs` the request rejects and the caller boots curated. Without Web Locks `f` just runs. */
export async function underDecideLock<T>(locks: Locks | undefined, f: () => Promise<T>, waitMs = 10_000): Promise<T> {
  if (!locks || typeof locks.request !== "function") return f();
  return (await locks.request(DECIDE_LOCK, { signal: AbortSignal.timeout(waitMs) }, () => f())) as T;
}

export interface HeavyTab {
  /** The lock is requested or held. */
  readonly armed: boolean;
  /** Request this tab's lock, held for the rest of the load, and once granted write the marker, unless the tab is hidden
   * or a session that does not load the library came first. Resolves then; at once without Web Locks or when the request fails; with the
   * pending grant when already armed. main.ts awaits it inside its load decision, the only place that takes the lock. */
  arm(): Promise<void>;
  /** Every session the relay builds: the marker follows it (written while its list holds the library, the lock is held
   * and the tab is visible, removed otherwise). The lock stays, and a session never requests it. */
  session(snapshots: readonly string[]): void;
  /** This load does not boot the library after all (main.ts, a decision that failed): the marker goes, then the lock. */
  release(): void;
  /** pagehide: the marker goes, for good (a session() after it writes none); the lock goes with the document. */
  unload(): void;
  /** The page is hidden (another tab in front, a minimised or covered window, a locked screen, a tab restored in the
   * background): the marker goes until show(), and nothing writes it meanwhile; the lock stays. A browser discards only
   * such tabs, so a discard never reads as a crash. The cost: a tab that dies hidden goes unnoticed, until one dies while
   * the visitor has it in view. */
  hide(): void;
  /** The page is visible again: the marker comes back while the last session loads the library and the lock is held. */
  show(): void;
}
/** This tab's heavy marker and lock (HARDENING #100; PLAN §4). main.ts arms it in the load decision that boots the
 * library, under DECIDE_LOCK, so the next load sees it. The lock is then held for the whole load: a session that boots
 * light (an import-free text) may widen to the library later without asking, so dropping the lock while it is light
 * would let a second tab's decision boot the library too, with no "Use it here too". Only the marker follows the
 * sessions: a light session's crash is no library crash. The marker is written only while the lock is held, so a live
 * tab's marker is never unheld; release() removes the marker first, then releases the lock. Without Web Locks nothing
 * is written. */
export function createHeavyTab(d: { local: Store | null; locks: Locks | undefined; tab: string; entry: { name: string; digest?: string } }): HeavyTab {
  const key = MARK_PREFIX + d.tab, lock = LOCK_PREFIX + d.tab, digest = typeof d.entry.digest === "string" ? d.entry.digest : null;
  let armed = false, held = false, gen = 0, gone = false, hidden = false;
  /** The last session loads the library (before any session: the decision's, which boots it). */
  let loads = true;
  let granted: Promise<void> = Promise.resolve();
  let unlock: (() => void) | null = null;
  const mark = (): void => { if (held && !gone && !hidden) writeKey(d.local, key, loads ? markerRecord({ name: d.entry.name, digest }) : null); };
  const arm = (): Promise<void> => {
    const locks = d.locks;
    if (armed || !locks) return granted;
    armed = true;
    const mine = (gen += 1);
    granted = new Promise<void>((done) => {
      locks.request(lock, () => {
        if (!armed || mine !== gen) { done(); return undefined; } // released, or re-armed, before the grant
        held = true;
        mark();
        done();
        return new Promise<void>((r) => { unlock = r; });
      }).catch(() => { if (mine === gen) armed = false; done(); });
    });
    return granted;
  };
  const release = (): void => {
    if (!armed) return;
    armed = false;
    writeKey(d.local, key, null);
    held = false;
    const r = unlock; unlock = null; r?.();
  };
  return {
    get armed() { return armed; },
    arm,
    session: (snapshots) => { loads = snapshots.includes(d.entry.name); mark(); },
    release,
    unload: () => { gone = true; writeKey(d.local, key, null); },
    hide: () => { hidden = true; writeKey(d.local, key, null); },
    show: () => { hidden = false; mark(); },
  };
}
