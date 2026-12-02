// The library choice's storage and Web Locks (frontend/src/library-store.ts; HARDENING #100, part 2), over fakes: a
// storage that can throw (site data blocked) and a lock manager whose grants the test controls. Nothing here throws
// but underDecideLock, which passes its callback's failure on; the heavy-tab lock is held for the whole load, light
// sessions included, and its marker is written only while the lock is held and removed before the lock goes; loads
// that decide together decide one after another.
import { describe, expect, it } from "vitest";
import {
  consumeMarkers, createHeavyTab, heldLockNames, keysWithPrefix, readKey, readMarkers, recordRegion, storeOf, tabIdOf, takeKey, underDecideLock, writeKey,
  type Locks, type Store,
} from "../../frontend/src/library-store";
import { LOCK_PREFIX, MARK_PREFIX, REGIONS_KEY, TAB_KEY, decideLibrary, othersHolding } from "../../frontend/src/library-choice";
import { BASE_SNAPSHOTS, LEGACY_UMBRELLA_ROOTS, chooseSnapshots, widenTarget, type SnapshotIndex } from "../../lib/snapshots";

const D = "sha256:" + "f7".repeat(32);
const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** What a promise has come to once pending work ran: "resolved", "rejected" or "pending". */
async function state(p: Promise<unknown>): Promise<string> {
  let s = "pending";
  p.then(() => { s = "resolved"; }, () => { s = "rejected"; });
  await flush();
  return s;
}

/** A Web Storage over a Map; `throws` makes every method throw (site data blocked); `log` records the writes. */
class FakeKV {
  readonly map = new Map<string, string>();
  throws = false;
  constructor(private readonly log: string[] = []) {}
  private check() { if (this.throws) throw new Error("SecurityError: the operation is insecure"); }
  get length() { this.check(); return this.map.size; }
  key(i: number) { this.check(); return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { this.check(); return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.check(); this.map.set(k, String(v)); this.log.push(`set ${k}`); }
  removeItem(k: string) { this.check(); this.map.delete(k); this.log.push(`remove ${k}`); }
}

interface Pending { name: string; cb: (lock: unknown) => unknown; resolve(v: unknown): void; reject(e: unknown): void; granted: boolean }
/** A LockManager whose exclusive grants the test gives by hand (`grant`), or at once with `autoGrant`, one holder per
 * name at a time. A request with a `signal` rejects with an AbortError when it aborts before the grant. `log` records
 * each grant and each release. */
class FakeLocks {
  readonly held = new Set<string>();
  readonly pending: Pending[] = [];
  readonly requests: string[] = [];
  rejectNext = false;
  constructor(public autoGrant = false, private readonly log: string[] = []) {}
  request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const cb = (typeof a === "function" ? a : b) as (lock: unknown) => unknown;
    const signal = typeof a === "function" ? undefined : (a as { signal?: AbortSignal }).signal;
    this.requests.push(name);
    if (this.rejectNext) { this.rejectNext = false; return Promise.reject(new DOMException("refused", "NotSupportedError")); }
    return new Promise((resolve, reject) => {
      const p: Pending = { name, cb, resolve, reject, granted: false };
      signal?.addEventListener("abort", () => {
        if (p.granted) return;
        this.pending.splice(this.pending.indexOf(p), 1);
        reject(new DOMException("The lock request was aborted.", "AbortError"));
      });
      this.pending.push(p);
      if (this.autoGrant) this.pump();
    });
  }
  /** Grant the oldest pending request for `name` (its lock must be free). */
  grant(name: string): void {
    const p = this.pending.find((x) => x.name === name);
    if (!p || this.held.has(name)) throw new Error(`nothing to grant for ${name}`);
    this.run(p);
  }
  private pump(): void {
    for (const p of [...this.pending]) if (!this.held.has(p.name)) this.run(p);
  }
  private run(p: Pending): void {
    this.pending.splice(this.pending.indexOf(p), 1);
    p.granted = true;
    this.held.add(p.name);
    this.log.push(`grant ${p.name}`);
    const end = (ok: boolean, v: unknown) => {
      this.held.delete(p.name);
      this.log.push(`release ${p.name}`);
      if (ok) p.resolve(v); else p.reject(v);
      if (this.autoGrant) this.pump();
    };
    let r: unknown;
    try { r = p.cb({ name: p.name, mode: "exclusive" }); } catch (e) { end(false, e); return; }
    Promise.resolve(r).then((v) => end(true, v), (e) => end(false, e));
  }
  query() { return Promise.resolve({ held: [...this.held].map((name) => ({ name, mode: "exclusive" as const })), pending: [] }); }
}
const locksOf = (f: FakeLocks) => f as unknown as Locks;

describe("1. storage that throws", () => {
  it("a getter that throws: no value, no write, no keys, never a throw", () => {
    const s = storeOf(() => { throw new Error("SecurityError"); });
    expect(readKey(s, "k")).toBeNull();
    expect(writeKey(s, "k", "v")).toBe(false);
    expect(takeKey(s, "k")).toBeNull();
    expect(keysWithPrefix(s, "qed64.")).toEqual([]);
    expect(readKey(null, "k")).toBeNull();
    expect(writeKey(null, "k", null)).toBe(false);
  });
  it("methods that throw: the same", () => {
    const kv = new FakeKV();
    kv.map.set("qed64.a", "1");
    kv.throws = true;
    const s = storeOf(() => kv);
    expect(readKey(s, "qed64.a")).toBeNull();
    expect(writeKey(s, "qed64.a", "2")).toBe(false);
    expect(writeKey(s, "qed64.a", null)).toBe(false);
    expect(takeKey(s, "qed64.a")).toBeNull();
    expect(keysWithPrefix(s, "qed64.")).toEqual([]);
  });
  it("takeKey removes what it returns; keysWithPrefix lists by prefix", () => {
    const kv = new FakeKV();
    const s = storeOf(() => kv);
    expect(writeKey(s, "qed64.here", "1")).toBe(true);
    kv.map.set("other", "x");
    expect(keysWithPrefix(s, "qed64.")).toEqual(["qed64.here"]);
    expect(takeKey(s, "qed64.here")).toBe("1");
    expect(kv.map.has("qed64.here")).toBe(false);
    expect(takeKey(s, "qed64.here")).toBeNull();
  });
});

describe("2. heldLockNames", () => {
  it("null without Web Locks or when the query fails; else every held name", async () => {
    expect(await heldLockNames(undefined)).toBeNull();
    expect(await heldLockNames({ request: () => Promise.resolve(), query: () => Promise.reject(new Error("no")) } as unknown as Locks)).toBeNull();
    const f = new FakeLocks();
    f.held.add("qed64-heavy:t1-aaaaa");
    f.held.add("qed64-raw:x");
    expect(await heldLockNames(locksOf(f))).toEqual(["qed64-heavy:t1-aaaaa", "qed64-raw:x"]);
  });
});

describe("3. tabIdOf", () => {
  it("keeps a valid id whose lock is free; a fresh one, stored, otherwise", () => {
    const kv = new FakeKV();
    const s = storeOf(() => kv);
    let n = 0;
    const make = () => `fresh-${(n += 1).toString().padStart(4, "0")}`;
    expect(tabIdOf(s, [], make)).toBe("fresh-0001");
    expect(kv.map.get(TAB_KEY)).toBe("fresh-0001");
    expect(tabIdOf(s, [], make)).toBe("fresh-0001"); // kept
    expect(tabIdOf(s, ["qed64-heavy:fresh-0001"], make)).toBe("fresh-0002"); // a duplicated tab: another live tab holds it
    expect(kv.map.get(TAB_KEY)).toBe("fresh-0002");
    kv.map.set(TAB_KEY, "x");
    expect(tabIdOf(s, [], make)).toBe("fresh-0003"); // malformed
    expect(tabIdOf(null, [], make)).toBe("fresh-0004");
    expect(tabIdOf(null, [], make)).toBe("fresh-0005"); // no session storage: fresh each call
  });
});

describe("4. consumeMarkers (me = tab-mine1)", () => {
  const ME = "tab-mine1";
  const marker = JSON.stringify({ name: "full", digest: D });
  const setup = (entries: Record<string, string>) => {
    const kv = new FakeKV();
    for (const [k, v] of Object.entries(entries)) kv.map.set(k, v);
    return { kv, s: storeOf(() => kv) };
  };
  it("a held marker is live and kept; an unheld one is a crash, removed", () => {
    const { kv, s } = setup({ [`${MARK_PREFIX}tab-other1`]: marker, [`${MARK_PREFIX}tab-dead01`]: marker });
    const r = consumeMarkers(s, [`${MARK_PREFIX}tab-other1`, `${MARK_PREFIX}tab-dead01`], ["qed64-heavy:tab-other1"], ME, false);
    expect(r).toEqual({ crashed: ["full"], live: [{ tab: "tab-other1", name: "full", digest: D }] });
    expect(kv.map.has(`${MARK_PREFIX}tab-other1`)).toBe(true);
    expect(kv.map.has(`${MARK_PREFIX}tab-dead01`)).toBe(false);
  });
  it("this tab's own marker: removed; a crash unless the document was discarded", () => {
    const own = `${MARK_PREFIX}${ME}`;
    let t = setup({ [own]: marker });
    expect(consumeMarkers(t.s, [own], [], ME, true)).toEqual({ crashed: [], live: [] });
    expect(t.kv.map.has(own)).toBe(false);
    t = setup({ [own]: marker });
    expect(consumeMarkers(t.s, [own], [], ME, false)).toEqual({ crashed: ["full"], live: [] });
    expect(t.kv.map.has(own)).toBe(false);
  });
  it("a listed key gone at the re-read raced a clean exit: ignored", () => {
    const { s } = setup({});
    expect(consumeMarkers(s, [`${MARK_PREFIX}tab-gone01`], [], ME, false)).toEqual({ crashed: [], live: [] });
  });
  it("a malformed marker is removed, not a crash", () => {
    const { kv, s } = setup({ [`${MARK_PREFIX}tab-bad001`]: "{" });
    expect(consumeMarkers(s, [`${MARK_PREFIX}tab-bad001`], [], ME, false)).toEqual({ crashed: [], live: [] });
    expect(kv.map.has(`${MARK_PREFIX}tab-bad001`)).toBe(false);
  });
  it("an empty list touches nothing", () => {
    const log: string[] = [];
    const kv = new FakeKV(log);
    kv.map.set(`${MARK_PREFIX}tab-dead01`, marker);
    expect(consumeMarkers(storeOf(() => kv), [], [], ME, false)).toEqual({ crashed: [], live: [] });
    expect(log).toEqual([]);
    expect(readMarkers(storeOf(() => kv))).toEqual([{ tab: "tab-dead01", name: "full", digest: D }]);
  });
});

describe("5. createHeavyTab (tab-mine1, full)", () => {
  const KEY = `${MARK_PREFIX}tab-mine1`, LOCK = "qed64-heavy:tab-mine1";
  const make = (log: string[] = []) => {
    const kv = new FakeKV(log), f = new FakeLocks(false, log);
    const tab = createHeavyTab({ local: storeOf(() => kv), locks: locksOf(f), tab: "tab-mine1", entry: { name: "full", digest: D } });
    return { kv, f, tab, log };
  };
  it("arm: one request; the marker only once granted; a second arm or a session with the library requests nothing more", async () => {
    const { kv, f, tab } = make();
    const first = tab.arm();
    expect(f.requests).toEqual([LOCK]);
    expect(kv.map.has(KEY)).toBe(false);
    expect(await state(first)).toBe("pending");
    const second = tab.arm();
    tab.session(["init", "full"]);
    expect(f.requests).toEqual([LOCK]);
    expect(await state(second)).toBe("pending");
    f.grant(LOCK);
    await flush();
    expect(kv.map.get(KEY)).toBe(JSON.stringify({ name: "full", digest: D }));
    expect(await state(first)).toBe("resolved");
    expect(await state(second)).toBe("resolved");
    expect(await state(tab.arm())).toBe("resolved");
    expect(f.requests).toEqual([LOCK]);
    expect(tab.armed).toBe(true);
  });
  it("a session without the library removes the marker and keeps the lock; a later one with it writes it again, with no new request", async () => {
    const { kv, f, tab, log } = make();
    void tab.arm();
    f.grant(LOCK);
    await flush();
    log.length = 0;
    tab.session(["init", "mathlib"]);
    await flush();
    expect(log).toEqual([`remove ${KEY}`]);
    expect(kv.map.has(KEY)).toBe(false);
    expect(f.held.has(LOCK)).toBe(true);
    expect(tab.armed).toBe(true);
    tab.session(["init"]);
    tab.session(["init", "full"]);
    await flush();
    expect(kv.map.get(KEY)).toBe(JSON.stringify({ name: "full", digest: D }));
    expect(f.held.has(LOCK)).toBe(true);
    expect(f.requests).toEqual([LOCK]);
  });
  it("a light session before the grant: once granted the lock is held, no marker is written, and arm() resolves", async () => {
    const { kv, f, tab } = make();
    const p = tab.arm();
    tab.session(["init"]);
    f.grant(LOCK);
    await flush();
    expect(kv.map.has(KEY)).toBe(false);
    expect(f.held.has(LOCK)).toBe(true);
    expect(await state(p)).toBe("resolved");
    tab.session(["init", "full"]);
    expect(kv.map.get(KEY)).toBe(JSON.stringify({ name: "full", digest: D }));
    expect(f.requests).toEqual([LOCK]);
  });
  it("release: the marker goes before the lock, and no session takes it again; released before the grant, nothing is written", async () => {
    const a = make();
    void a.tab.arm();
    a.f.grant(LOCK);
    await flush();
    a.log.length = 0;
    a.tab.release();
    await flush();
    expect(a.log).toEqual([`remove ${KEY}`, `release ${LOCK}`]);
    expect(a.f.held.has(LOCK)).toBe(false);
    expect(a.tab.armed).toBe(false);
    a.tab.session(["init", "full"]);
    await flush();
    expect(a.kv.map.has(KEY)).toBe(false);
    expect(a.f.requests).toEqual([LOCK]);
    const b = make();
    const p = b.tab.arm();
    b.tab.release();
    b.f.grant(LOCK);
    await flush();
    expect(b.kv.map.has(KEY)).toBe(false);
    expect(b.f.held.has(LOCK)).toBe(false);
    expect(await state(p)).toBe("resolved");
  });
  it("a request that rejects: arm() resolves, not armed, nothing written; a later session requests nothing", async () => {
    const { kv, f, tab } = make();
    f.rejectNext = true;
    const p = tab.arm();
    expect(await state(p)).toBe("resolved");
    expect(tab.armed).toBe(false);
    tab.session(["init", "full"]);
    await flush();
    expect(kv.map.size).toBe(0);
    expect(f.requests).toEqual([LOCK]);
  });
  it("hide removes the marker until show; nothing writes it while hidden; show writes it again only while the library loads; unload is final over both", async () => {
    const { kv, f, tab } = make();
    void tab.arm();
    f.grant(LOCK);
    await flush();
    expect(kv.map.get(KEY)).toBe(JSON.stringify({ name: "full", digest: D }));
    tab.hide(); // another tab in front, a discard or a quit to come
    expect(kv.map.has(KEY)).toBe(false);
    tab.session(["init", "full"]); // a reboot while hidden writes none
    expect(kv.map.has(KEY)).toBe(false);
    tab.show();
    expect(kv.map.get(KEY)).toBe(JSON.stringify({ name: "full", digest: D }));
    tab.hide();
    tab.session(["init"]); // a light session while hidden: visible again, still no marker
    tab.show();
    expect(kv.map.has(KEY)).toBe(false);
    tab.session(["init", "full"]);
    expect(kv.map.has(KEY)).toBe(true);
    tab.unload();
    tab.show(); // after pagehide nothing comes back
    tab.session(["init", "full"]);
    expect(kv.map.has(KEY)).toBe(false);
    expect(f.requests).toEqual([LOCK]); // hide and show never touch the lock
  });
  it("unload removes the marker for good; without Web Locks arm() resolves at once and nothing is ever written", async () => {
    const { kv, f, tab } = make();
    void tab.arm();
    f.grant(LOCK);
    await flush();
    tab.unload();
    expect(kv.map.has(KEY)).toBe(false);
    tab.session(["init", "full"]); // a session after pagehide (the relay's teardown, a reboot) writes none
    expect(kv.map.has(KEY)).toBe(false);
    const kv2 = new FakeKV();
    const bare = createHeavyTab({ local: storeOf(() => kv2), locks: undefined, tab: "tab-mine1", entry: { name: "full", digest: D } });
    expect(await state(bare.arm())).toBe("resolved");
    bare.session(["init", "full"]);
    bare.session(["init"]);
    bare.unload();
    expect(kv2.map.size).toBe(0);
  });
});

describe("6. recordRegion", () => {
  it("name → digest, null after Remove; at most 16 names, the newest last", () => {
    const kv = new FakeKV();
    const s = storeOf(() => kv);
    expect(recordRegion(s, "full", D)).toBe(true);
    expect(JSON.parse(kv.map.get(REGIONS_KEY)!)).toEqual({ full: D });
    recordRegion(s, "full", null);
    expect(JSON.parse(kv.map.get(REGIONS_KEY)!)).toEqual({ full: null });
    kv.map.set(REGIONS_KEY, JSON.stringify(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`n${i}`, D]))));
    recordRegion(s, "full", D);
    const names = Object.keys(JSON.parse(kv.map.get(REGIONS_KEY)!));
    expect(names).toHaveLength(16);
    expect(names.at(-1)).toBe("full");
  });
});

describe("7. underDecideLock", () => {
  it("without Web Locks: f's value", async () => {
    expect(await underDecideLock(undefined, async () => 7)).toBe(7);
  });
  it("f runs holding qed64-library-decide, and the lock is free once it settled", async () => {
    const f = new FakeLocks(true);
    let heldInside = false;
    expect(await underDecideLock(locksOf(f), async () => { heldInside = f.held.has("qed64-library-decide"); return "ok"; })).toBe("ok");
    expect(heldInside).toBe(true);
    expect(f.held.size).toBe(0);
  });
  it("two loads at once decide one after another, and the second sees the heavy lock the first took", async () => {
    const f = new FakeLocks(true);
    const order: string[] = [];
    const kv = new FakeKV();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const a = underDecideLock(locksOf(f), async () => {
      order.push("a start");
      const tab = createHeavyTab({ local: storeOf(() => kv), locks: locksOf(f), tab: "tab-aaaaa1", entry: { name: "full", digest: D } });
      await tab.arm();
      await gate;
      order.push("a end");
    });
    let seen: string[] | null = null;
    const b = underDecideLock(locksOf(f), async () => { order.push("b start"); seen = await heldLockNames(locksOf(f)); });
    await flush();
    expect(order).toEqual(["a start"]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["a start", "a end", "b start"]);
    expect(seen).toContain("qed64-heavy:tab-aaaaa1");
  });
  it("a lock never granted within waitMs: rejects with AbortError, f never ran", async () => {
    const f = new FakeLocks(true);
    f.held.add("qed64-library-decide"); // a stalled decision elsewhere
    let ran = false;
    await expect(underDecideLock(locksOf(f), async () => { ran = true; }, 20)).rejects.toMatchObject({ name: "AbortError" });
    await settle(30);
    expect(ran).toBe(false);
  });
  it("f's failure passes on, and the lock is free", async () => {
    const f = new FakeLocks(true);
    await expect(underDecideLock(locksOf(f), async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(f.held.size).toBe(0);
  });
});

describe("8. a library tab whose session is light still gates a second tab", () => {
  // main.ts's walk, with the real decision and lib/snapshots.ts's choosing: tab A decides for the library and arms its
  // heavy tab; its first session boots light (an import-free text boots init alone, even under the choice); tab B
  // decides while A is light; then A's visitor types `import Mathlib`, and A widens to the library without asking.
  const OPT = { name: "full", url: "/snapshots/full.0123456789abcdef.snapz", bytes: 2000, imports: [], digest: D, roots: [...LEGACY_UMBRELLA_ROOTS], optIn: true as const };
  const INDEX: SnapshotIndex = {
    schema: "qed64.snapshot-index/v1",
    snapshots: [
      { name: "init", url: "/snapshots/init.0123456789abcdef.snapz", bytes: 100, imports: [] },
      { name: "mathlib", url: "/snapshots/mathlib.0123456789abcdef.snapz", bytes: 1000, imports: [], roots: [...LEGACY_UMBRELLA_ROOTS] },
      OPT,
    ],
  };
  /** One plain load's decision, as main.ts makes it: a stored choice, a complete region, nothing downloading. */
  async function decide(local: Store, session: Store, locks: Locks) {
    const listed = keysWithPrefix(local, MARK_PREFIX);
    const held = (await heldLockNames(locks)) ?? [];
    const id = tabIdOf(session, held);
    const scan = consumeMarkers(local, listed, held, id, false);
    const d = decideLibrary({
      allowed: true, choice: { name: "full", crashed: false }, chosen: OPT, region: "complete", writing: null, regions: {}, crashed: scan.crashed,
      elsewhere: othersHolding(held, scan.live, id, "full"), here: false,
    });
    return { d, id };
  }
  it("A boots light and keeps its lock with no marker; B gets otherTab; A's widen writes the marker; one heavy lock, one request", async () => {
    const f = new FakeLocks(true), locks = locksOf(f);
    const kv = new FakeKV(), local = storeOf(() => kv);
    const sa = new FakeKV(), sb = new FakeKV();
    const a = await decide(local, storeOf(() => sa), locks);
    expect(a.d.active).toBe("full");
    const heavyA = createHeavyTab({ local, locks, tab: a.id, entry: OPT });
    await heavyA.arm();
    const first = chooseSnapshots(INDEX, [], BASE_SNAPSHOTS, "full");
    expect(first).toEqual(["init"]);
    heavyA.session(first);
    await flush();
    expect(f.held.has(LOCK_PREFIX + a.id)).toBe(true);
    expect(kv.map.has(MARK_PREFIX + a.id)).toBe(false); // a light session's crash is no library crash
    // B decides while A is light: A's lock, with no marker, still names the library.
    const b = await decide(local, storeOf(() => sb), locks);
    expect(b.d).toEqual({ active: null, note: "otherTab", choice: undefined, record: D });
    // A widens: under the choice the refusal targets the library, and the relay's new session writes the marker.
    expect(widenTarget(INDEX, ["Mathlib"], first, ["Mathlib"], BASE_SNAPSHOTS, "full")?.name).toBe("full");
    heavyA.session(["init", "full"]);
    await flush();
    expect(kv.map.get(MARK_PREFIX + a.id)).toBe(JSON.stringify({ name: "full", digest: D }));
    expect([...f.held].filter((n) => n.startsWith(LOCK_PREFIX))).toEqual([LOCK_PREFIX + a.id]);
    expect(f.requests.filter((n) => n.startsWith(LOCK_PREFIX))).toEqual([LOCK_PREFIX + a.id]);
  });
  it("a duplicate of a light library tab (sessionStorage copied) gets a fresh id and otherTab: the two never share a lock", async () => {
    const f = new FakeLocks(true), locks = locksOf(f);
    const kv = new FakeKV(), local = storeOf(() => kv);
    const sa = new FakeKV();
    const a = await decide(local, storeOf(() => sa), locks);
    const heavyA = createHeavyTab({ local, locks, tab: a.id, entry: OPT });
    await heavyA.arm();
    heavyA.session(["init"]);
    const copy = new FakeKV();
    copy.map.set(TAB_KEY, sa.map.get(TAB_KEY)!);
    const dup = await decide(local, storeOf(() => copy), locks);
    expect(dup.id).not.toBe(a.id);
    expect(copy.map.get(TAB_KEY)).toBe(dup.id);
    expect(dup.d.note).toBe("otherTab");
  });
});
