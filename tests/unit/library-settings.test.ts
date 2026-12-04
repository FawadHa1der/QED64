// The plain page's library chip, dialog and note (frontend/src/library-settings.ts; HARDENING #100, part 2) over a small
// fake DOM: where the settings speak (the dialog's own live region while it is open, the page's otherwise) and in which
// order (the focus first; a message takes the focus and is said there once, the live region emptied of older words, or
// by the live region when the notice has the focus already; a repeat is said again), where the keyboard
// focus goes after an action hides or disables its control, the chip's name and tooltip during a download (waiting or
// downloading), a refusal that a stored region overrules, a region held now that the dialog shows as stored (as the load
// decision reads it), a refused Remove, a duplicate of a curated tab whose twin runs the library, what a Remove that
// found nothing says, the finished download's note while another tab holds the library, which outcome retries the
// partial's removal, and the version line. lib/raw-cache.ts is mocked; storage and Web Locks are fakes. A real page is
// checked by tests/adversarial/library-settings.mjs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("../../lib/raw-cache", () => ({
  isRawCached: vi.fn(), // the boolean probe the settings no longer use: it reads a held region as not stored
  prefetchRaw: vi.fn(),
  rawRegionState: vi.fn(),
  removeRawPartial: vi.fn(async () => false),
  removeRawRegion: vi.fn(async () => false),
}));
import { isRawCached, prefetchRaw, rawRegionState, removeRawPartial, removeRawRegion, type PrefetchRawOptions, type PrefetchRawResult } from "../../lib/raw-cache";
import type { SnapshotEntry } from "../../lib/snapshots";
import { installLibrarySettings, liveText, type LibraryHost } from "../../frontend/src/library-settings";
import { CHOICE_KEY, HERE_KEY, LOCK_PREFIX, MARK_PREFIX, NO_SWITCH, REFUSED_KEY, TAB_KEY, chipWords, mathlibLink, noteText, othersHolding, outcomeText, shortSize } from "../../frontend/src/library-choice";
import { createHeavyTab, heldLockNames, readMarkers, storeOf, tabIdOf, type KV, type Locks } from "../../frontend/src/library-store";

const D = "sha256:" + "f7".repeat(32);
const FULL: SnapshotEntry = {
  name: "full", url: "/snapshots/full.f7f7f7f7f7f7f7f7.snapz", digest: D, bytes: 2156246605, transfer: 663539796, imports: [], roots: ["Mathlib"],
  label: "All of Mathlib (experimental)", initialBytes: 3758096384, maximumBytes: 8589934592, optIn: true,
};
const CURATED: SnapshotEntry = { name: "mathlib", url: "/snapshots/mathlib.0a0a0a0a0a0a0a0a.snapz", bytes: 1085939965, transfer: 316330801, imports: [] };

/** One element: `hidden`, `disabled`, text, attributes (each aria-label and title write counted), click listeners, and
 * focus as a browser gives it: an element not rendered or disabled takes none, and one that stops being rendered or
 * enabled loses it to the body. The dialog's descendants render only while it is open. Each focus it takes, and each
 * write of #libstatus (what a screen reader hears in the open dialog), goes to the page's log, in order. */
class El {
  hidden = false;
  disabled = false;
  value = 0;
  open = false; // the <dialog> only
  isConnected = true;
  labelWrites = 0;
  titleWrites = 0;
  private text = "";
  private tip = "";
  get textContent(): string { return this.text; }
  set textContent(v: string) { this.text = v; if (this.id === "libstatus") this.doc.log.push(`say:${v}`); }
  get title(): string { return this.tip; }
  set title(v: string) { this.titleWrites += 1; this.tip = v; }
  readonly attrs = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  readonly classes = new Set<string>();
  readonly classList = {
    toggle: (c: string, on?: boolean) => { const v = on ?? !this.classes.has(c); if (v) this.classes.add(c); else this.classes.delete(c); return v; },
    contains: (c: string) => this.classes.has(c),
  };
  private readonly listeners = new Map<string, Array<() => void>>();
  constructor(readonly id: string, private readonly doc: FakeDoc, private readonly inDialog: boolean) {}
  setAttribute(n: string, v: string) { if (n === "aria-label") this.labelWrites += 1; this.attrs.set(n, v); }
  getAttribute(n: string) { return this.attrs.get(n) ?? null; }
  removeAttribute(n: string) { this.attrs.delete(n); }
  addEventListener(t: string, f: () => void) { this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]); }
  replaceChildren() {}
  get rendered(): boolean { return !this.hidden && (!this.inDialog || this.doc.dialog.open); }
  getClientRects() { return this.rendered ? [{}] : []; }
  focus() { if (this.rendered && !this.disabled) { this.doc.focused = this; this.doc.log.push(`focus:${this.id}`); } }
  click() { if (this.disabled) return; for (const f of this.listeners.get("click") ?? []) f(); }
  showModal() { this.open = true; }
  close() { if (!this.open) return; this.open = false; for (const f of this.listeners.get("close") ?? []) f(); }
}
/** The page: elements by id, created as asked (the ids under the dialog are its descendants), hidden as the markup has them. */
class FakeDoc {
  private readonly els = new Map<string, El>();
  focused: El | null = null;
  /** "focus:<id>" and "say:<#libstatus text>", in the order they happened. */
  readonly log: string[] = [];
  readonly body: El;
  readonly dialog: El;
  constructor() {
    this.body = new El("body", this, false);
    this.dialog = this.getElementById("librarydialog");
  }
  getElementById(id: string): El {
    let e = this.els.get(id);
    if (!e) {
      e = new El(id, this, id.startsWith("lib") && !id.startsWith("library"));
      e.hidden = HIDDEN.has(id);
      this.els.set(id, e);
    }
    return e;
  }
  get activeElement(): El { const f = this.focused; return f && f.rendered && !f.disabled ? f : this.body; }
  createElement() { return new El("", this, false); }
}
const HIDDEN = new Set(["librarybtn", "libraryprogress", "librarynote", "librarynote-act1", "librarynote-act2", "libversion", "libnotice", "libprogressrow",
  "libcurated", "libdownload", "libcancel", "libswitch", "libremove"]);

const kvOf = (m: Map<string, string>): KV => ({
  getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
  key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; },
});
let doc: FakeDoc;
let timers: number[];
const flush = async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const el = (id: string) => doc.getElementById(id);
const focusId = () => doc.activeElement.id;

/** A host over fake storage and locks; `held` are the Web Locks held in this origin (a request is granted at once and
 * held until its callback's promise settles, as another tab's heavy-tab lock is). Its reload never runs, as when this
 * tab's text or the choice could not be kept (main.ts reloadForLibrary's false). */
function setup(over: Partial<LibraryHost> = {}) {
  const local = new Map<string, string>(), session = new Map<string, string>(), held: string[] = [], said: string[] = [];
  const locks = {
    request: (name: string, cb: () => unknown) => { held.push(name); return Promise.resolve(cb()).finally(() => { held.splice(held.indexOf(name), 1); }); },
    query: async () => ({ held: held.map((name) => ({ name })), pending: [] }),
  } as unknown as Locks;
  const reloads: number[] = [];
  const host: LibraryHost = {
    entry: FULL, curated: CURATED, active: false, local: storeOf(() => kvOf(local)), session: storeOf(() => kvOf(session)), locks, tab: "",
    gaps: "G", mathlib: null, lean: null, announce: (t) => { said.push(t); },
    reload: () => { reloads.push(1); return false; },
    ...over,
  };
  return { host, local, session, held, said, reloads };
}
/** prefetchRaw that waits for the test: `progress` is its onProgress, `busyWait` its onBusyWait, `end` resolves it. */
function pendingPrefetch() {
  const p: { progress?: PrefetchRawOptions["onProgress"]; busyWait?: () => void; end: (r: PrefetchRawResult) => void } = { end: () => {} };
  vi.mocked(prefetchRaw).mockImplementation((_e, o) => {
    p.progress = o?.onProgress; p.busyWait = o?.onBusyWait;
    return new Promise<PrefetchRawResult>((r) => { p.end = r; });
  });
  return p;
}
const START = `Downloading All of Mathlib (${shortSize(FULL.transfer!)}) in the background. You can keep working; keep this tab open.`;

beforeEach(() => {
  doc = new FakeDoc();
  timers = [];
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", El);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, setTimeout: (_f: () => void, ms: number) => { timers.push(ms); return 0; } });
  vi.mocked(isRawCached).mockReset().mockResolvedValue(false);
  vi.mocked(rawRegionState).mockReset().mockResolvedValue("absent");
  vi.mocked(removeRawRegion).mockReset().mockResolvedValue(false);
  vi.mocked(removeRawPartial).mockClear();
  vi.mocked(prefetchRaw).mockReset();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the dialog's version line (#libversion)", () => {
  const mathlib = { tag: "v4.36.0", commit: "fc4f59e577feb1a4956671bc04ac18aaaf8cd842" };
  it("names the Mathlib both choices are built from, linked to its source, and the Lean", () => {
    installLibrarySettings(setup({ mathlib, lean: "4.36.0" }).host);
    expect(el("libversion").hidden).toBe(false);
    const { text, href } = mathlibLink(mathlib);
    expect(el("libmathlib").textContent).toBe(text);
    expect((el("libmathlib") as unknown as HTMLAnchorElement).href).toBe(href);
    expect(el("liblean").textContent).toBe("4.36.0");
  });
  it("stays hidden when the toolchain record names no Mathlib, or the runtime no Lean", () => {
    for (const over of [{ mathlib: null, lean: "4.36.0" }, { mathlib, lean: null }]) {
      doc = new FakeDoc();
      vi.stubGlobal("document", doc);
      installLibrarySettings(setup(over).host);
      expect(el("libversion").hidden).toBe(true);
    }
  });
});

describe("where the settings speak, in which order, and where the focus goes (HARDENING #100, the second review's #6 and #12)", () => {
  it("in the dialog's own live region while it is open (the modal makes #pstatus inert), through the page's otherwise; a message the dialog shows takes the focus and is said there once, and the live region keeps no older words beside it", async () => {
    const t = setup();
    const s = installLibrarySettings(t.host);
    s.note("notStored"); // the dialog is closed: the page's live region
    expect(t.said).toHaveLength(1);
    el("librarybtn").click();
    await flush();
    expect(doc.dialog.open).toBe(true);
    expect(focusId()).toBe("libtitle");
    let p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    expect(el("libstatus").textContent).toBe(START);
    expect(focusId()).toBe("libcancel"); // the Download just pressed is hidden
    p.end({ status: "aborted" });
    await flush();
    // Cancel is hidden again. Its outcome is a message in #libnotice, which takes the focus and is read there: the live
    // region does not say it a second time, and no longer holds the start words, which a screen reader in browse mode
    // would meet beside the message (emptied before the focus moves; a removal is not spoken).
    expect(el("libnotice").textContent).toBe(outcomeText({ status: "aborted" }, FULL));
    expect(focusId()).toBe("libnotice");
    expect(el("libstatus").textContent).toBe("");
    expect(doc.log.slice(-2)).toEqual(["say:", "focus:libnotice"]);
    // Download again: the start words are said again.
    p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    expect(el("libstatus").textContent).toBe(START);
    expect(focusId()).toBe("libcancel");
    expect(t.said).toHaveLength(1); // nothing went to the inert #pstatus
    doc.dialog.close();
    expect(el("libstatus").textContent).toBe(""); // the next opening starts silent
    expect(focusId()).toBe("librarybtn");
  });

  it("the focus moves first, then the dialog speaks: at a download's start, and at its end (Switch now)", async () => {
    const t = setup();
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    expect(doc.log.slice(-2)).toEqual(["focus:libcancel", `say:${START}`]);
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    p.end({ status: "done", bytes: FULL.bytes });
    await flush();
    expect(doc.log.slice(-2)).toEqual(["focus:libswitch", "say:All of Mathlib is downloaded. Switch now to use it."]);
  });

  it("a download that ends while the focus is elsewhere in the dialog leaves it there, and says its message in the live region", async () => {
    const t = setup();
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    el("libclose").focus(); // the visitor moved on
    p.end({ status: "error", error: { kind: "network", message: "Failed to fetch" } });
    await flush();
    const words = outcomeText({ status: "error", error: { kind: "network" } }, FULL)!;
    expect(focusId()).toBe("libclose");
    expect(el("libnotice").textContent).toBe(words);
    expect(el("libstatus").textContent).toBe(words);
  });

  it("a switch that cannot run, in a dialog already open: its message takes the focus; on opening, the title does", async () => {
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    const t = setup();
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    el("libswitch").click(); // Switch now: this tab's text or the choice could not be kept
    await flush();
    expect(t.reloads).toHaveLength(1);
    expect(el("libnotice").textContent).toBe(NO_SWITCH);
    expect(el("libnotice").hidden).toBe(false);
    expect(focusId()).toBe("libnotice");
    // From the note (the dialog closed), the dialog opens on its title and its description carries the message.
    doc.dialog.close();
    const u = setup();
    doc = new FakeDoc();
    vi.stubGlobal("document", doc);
    u.local.set(CHOICE_KEY, JSON.stringify({ name: "full", crashed: true }));
    const s = installLibrarySettings(u.host);
    s.note("crashed");
    el("librarynote-act1").click(); // Try again
    await flush();
    expect(doc.dialog.open).toBe(true);
    expect(focusId()).toBe("libtitle");
    expect(doc.dialog.getAttribute("aria-describedby")).toBe("libnotice libintro");
  });

  it("Use Mathlib Essentials, while another library is stored but not in use, hides itself: the focus goes to the title", async () => {
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    const t = setup();
    t.local.set(CHOICE_KEY, JSON.stringify({ name: "full", crashed: true }));
    installLibrarySettings(t.host).note("crashed");
    el("librarybtn").click();
    await flush();
    expect(el("libcurated").hidden).toBe(false);
    el("libcurated").focus();
    el("libcurated").click();
    await flush();
    expect(t.local.has(CHOICE_KEY)).toBe(false);
    expect(el("libcurated").hidden).toBe(true);
    expect(focusId()).toBe("libtitle");
    expect(el("libstatus").textContent).toBe("Mathlib Essentials is your choice in this browser now.");
  });

  it("a download this window refused puts the focus on its message, not on the disabled Download, and says it there once", async () => {
    const t = setup();
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    p.end({ status: "error", error: { kind: "storage", message: "QuotaExceededError" } });
    await flush();
    expect(t.session.get(REFUSED_KEY)).toBe(D);
    expect(el("libdownload").disabled).toBe(true);
    expect(el("libnotice").textContent).toBe(outcomeText({ status: "error", error: { kind: "storage" } }, FULL));
    expect(focusId()).toBe("libnotice");
    expect(el("libstatus").textContent).toBe(""); // not said again (read at the focus), and the start words are gone
  });

  it("a message that comes again while the notice has the focus already (a pointer press need not move it) is said by the live region, and said again when it repeats; so is a switch that could not run there", async () => {
    // A region held at each click: Remove cannot remove it, and its message takes the focus.
    regionStates("complete", "unreadable");
    const t = setup();
    t.local.set(CHOICE_KEY, JSON.stringify({ name: "full" }));
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    const held = "All of Mathlib could not be removed now: a QED64 tab is still using its files. Close other QED64 tabs and try again.";
    el("libremove").focus();
    el("libremove").click();
    await flush();
    expect([el("libnotice").textContent, focusId(), el("libstatus").textContent]).toEqual([held, "libnotice", ""]);
    // Remove again, the focus still on the notice: focus() there reads nothing new, so the live region says it.
    el("libremove").click();
    await flush();
    expect([focusId(), el("libstatus").textContent]).toEqual(["libnotice", held]);
    el("libremove").click(); // a repeat: said again (liveText)
    await flush();
    expect(el("libstatus").textContent).toBe(`${held} `);
    // Switch now, which cannot run (the reload is refused): its message replaces the one the focused notice shows.
    el("libswitch").click();
    await flush();
    expect(t.reloads).toHaveLength(1);
    expect([el("libnotice").textContent, focusId(), el("libstatus").textContent]).toEqual([NO_SWITCH, "libnotice", NO_SWITCH]);
  });
});

describe("liveText", () => {
  it("a repeat is said again: an identical write gets a trailing no-break space, the next drops it; other words are as they are", () => {
    expect(liveText(null, "A")).toBe("A");
    expect(liveText("", "A")).toBe("A");
    expect(liveText("B", "A")).toBe("A");
    expect(liveText("A", "A")).toBe("A\u00a0");
    expect(liveText("A\u00a0", "A")).toBe("A");
  });
});

describe("the chip during a download (#13)", () => {
  it("its name and tooltip stay the same for the whole download; the percentage shows aside (aria-hidden in the markup)", async () => {
    const t = setup();
    installLibrarySettings(t.host);
    const chip = el("librarybtn");
    expect(chip.getAttribute("aria-label")).toBe("Library: Mathlib Essentials");
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    const during = chipWords("Mathlib Essentials", "All of Mathlib");
    const writes = [chip.labelWrites, chip.titleWrites];
    for (const loaded of [1e8, 5e8, 1.0e9, 1.5e9, 2.0e9]) {
      p.progress?.({ loaded, total: FULL.bytes, step: "download" });
      expect(chip.getAttribute("aria-label")).toBe(during.label);
      expect(chip.title).toBe(during.title);
    }
    // No rewrite per tick, of the name or of the tooltip (the chip's description): not even with the same words.
    expect([chip.labelWrites, chip.titleWrites]).toEqual(writes);
    expect(el("libraryprogress").textContent).toBe("92%");
    p.end({ status: "done", bytes: FULL.bytes });
    await flush();
    expect(chip.getAttribute("aria-label")).toBe("Library: Mathlib Essentials");
  });

  it("waiting for another tab's download, then downloading: the same name and tooltip, never rewritten", async () => {
    const t = setup();
    installLibrarySettings(t.host);
    const chip = el("librarybtn");
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    const during = chipWords("Mathlib Essentials", "All of Mathlib");
    expect([chip.getAttribute("aria-label"), chip.title]).toEqual([during.label, during.title]);
    const writes = [chip.labelWrites, chip.titleWrites];
    p.busyWait?.(); // another tab is downloading it: this download waits
    expect(el("libcard-optin-state").textContent).toBe("Another QED64 tab is downloading it; this tab waits for that download.");
    expect(el("libraryprogress").hidden).toBe(true);
    expect([chip.getAttribute("aria-label"), chip.title]).toEqual([during.label, during.title]);
    p.progress?.({ loaded: 5e8, total: FULL.bytes, step: "download" }); // then it downloads
    expect(el("libcard-optin-state").textContent).toBe("Downloading in the background. Keep this tab open until it finishes.");
    expect(el("libraryprogress").hidden).toBe(false);
    expect([chip.getAttribute("aria-label"), chip.title]).toEqual([during.label, during.title]);
    expect([chip.labelWrites, chip.titleWrites]).toEqual(writes);
  });
});

/** rawRegionState answers `states` in turn, then keeps answering the last one. */
function regionStates(...states: Array<"complete" | "absent" | "unreadable" | null>) {
  const q = [...states];
  vi.mocked(rawRegionState).mockImplementation(async () => (q.length > 1 ? q.shift()! : q[0]!));
}

describe("the dialog's states (#9, #16, #17)", () => {
  it("this tab's refusal holds only while the region is not stored: a stored one shows Switch now and Remove, and the refusal goes", async () => {
    const t = setup();
    t.session.set(REFUSED_KEY, D);
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    expect(el("libcard-optin-state").textContent).toBe(outcomeText({ status: "error", error: { kind: "storage" } }, FULL));
    expect(el("libdownload").disabled).toBe(true);
    doc.dialog.close();
    vi.mocked(rawRegionState).mockResolvedValue("complete"); // another tab stored it since
    el("librarybtn").click();
    await flush();
    expect(el("libswitch").hidden).toBe(false);
    expect(el("libswitch").textContent).toBe("Switch now");
    expect([el("libremove").hidden, el("libremove").disabled]).toEqual([false, false]);
    expect(t.session.has(REFUSED_KEY)).toBe(false);
  });

  it("a region held now (unreadable) is stored, as the load decision reads it: the dialog agrees with the note, never offers its download again, and records only a complete region", async () => {
    vi.mocked(rawRegionState).mockResolvedValue("unreadable");
    const t = setup();
    t.local.set(CHOICE_KEY, JSON.stringify({ name: "full" }));
    t.session.set(REFUSED_KEY, D);
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    expect(el("libcard-optin-state").textContent).toBe("Stored in this browser: switching takes a few seconds.");
    expect(el("libdownload").hidden).toBe(true); // a Download would fetch 660 MB again over a region that is only held
    expect([el("libswitch").hidden, el("libswitch").textContent]).toEqual([false, "Switch now"]);
    expect([el("libremove").hidden, el("libremove").disabled]).toEqual([false, false]);
    expect(t.session.has(REFUSED_KEY)).toBe(false); // it is there: this tab's refusal goes
    expect(t.local.has("qed64.optInRegions")).toBe(false); // no record: its size was not read
    // Held by another tab's library session. That tab is behind this one, so it is hidden: its lock and no marker. The
    // otherTab note's words and consent.
    doc.dialog.close();
    t.held.push("qed64-heavy:tab-other1");
    el("librarybtn").click();
    await flush();
    expect(el("libswitch").textContent).toBe("Use it here too");
    expect(el("libremove").disabled).toBe(true);
  });

  it("a Remove refused because another tab now runs the library shows that tab (Use it here too, Remove disabled), and removes nothing", async () => {
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    const t = setup(); // a curated load: main.ts passes no tab id, so a twin's lock under this tab's copied id is another tab's
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    expect(el("libswitch").textContent).toBe("Switch now");
    t.held.push("qed64-heavy:tab-twin01"); // the lock alone: the other tab is hidden behind this one, so it has no marker
    el("libremove").focus();
    el("libremove").click();
    await flush();
    expect(removeRawRegion).not.toHaveBeenCalled();
    expect(el("libnotice").textContent).toBe("All of Mathlib is open in another QED64 tab: close that tab first.");
    expect(el("libswitch").textContent).toBe("Use it here too");
    expect(el("libremove").disabled).toBe(true);
    // Remove is disabled now: the focus goes to the message, which is read there, and the live region does not repeat it.
    expect(focusId()).toBe("libnotice");
    expect(el("libstatus").textContent).toBe("");
  });

  it("Remove says freed only when it removed the region file itself; a copy still held is not gone, and the card says so", async () => {
    /** The dialog opens on a stored region; at the click the region is `before`, the removal answers `removed`, then
     * the region is `after`. */
    const removeOnce = async (before: "complete" | "absent" | "unreadable", removed: boolean, after: "absent" | "unreadable") => {
      const t = setup();
      t.local.set(CHOICE_KEY, JSON.stringify({ name: "full" }));
      doc = new FakeDoc();
      vi.stubGlobal("document", doc);
      regionStates("complete", before, after);
      installLibrarySettings(t.host);
      el("librarybtn").click();
      await flush();
      vi.mocked(removeRawRegion).mockResolvedValueOnce(removed);
      el("libremove").focus();
      el("libremove").click();
      await flush();
      return {
        status: el("libstatus").textContent, choice: t.local.get(CHOICE_KEY) ?? null, record: t.local.get("qed64.optInRegions") ?? null,
        notice: el("libnotice").hidden ? null : el("libnotice").textContent, order: doc.log.slice(-2),
      };
    };
    // Removed: the focus goes to the Download offered again (Remove is hidden), and then the dialog says so.
    const freedWords = `All of Mathlib was removed from this browser (${shortSize(FULL.bytes)} freed).`;
    const freed = await removeOnce("complete", true, "absent");
    expect(freed).toEqual({ status: freedWords, choice: null, record: JSON.stringify({ full: null }), notice: null, order: ["focus:libdownload", `say:${freedWords}`] });
    const nothing = await removeOnce("absent", false, "absent");
    expect(nothing).toMatchObject({ status: "All of Mathlib is no longer stored in this browser.", choice: null, record: JSON.stringify({ full: null }), notice: null });
    // The region file was already gone, and the removal took only a stray partial: nothing of its 2.2 GB was freed.
    const partial = await removeOnce("absent", true, "absent");
    expect(partial).toMatchObject({ status: "All of Mathlib is no longer stored in this browser.", choice: null, record: JSON.stringify({ full: null }), notice: null });
    // Still held: a message, which takes the focus (Remove stays offered beside it), so the live region says nothing.
    const still = await removeOnce("unreadable", false, "unreadable");
    expect(still.notice).toBe("All of Mathlib could not be removed now: a QED64 tab is still using its files. Close other QED64 tabs and try again.");
    expect([still.status, still.order.at(-1)]).toEqual(["", "focus:libnotice"]);
    expect(still.choice).toBe(JSON.stringify({ name: "full" }));
    // The card beside that notice still shows the region stored, with Remove, not "Not downloaded" and a Download.
    expect([el("libdownload").hidden, el("libremove").hidden]).toEqual([true, false]);
  });
});

describe("a duplicate of a curated tab (HARDENING #100, the second review's #5)", () => {
  const root = path.resolve(__dirname, "../..");
  const main = fs.readFileSync(path.join(root, "frontend/src/main.ts"), "utf8");
  it("keeps the tab id; when the twin boots the library under it, this tab's dialog counts that lock as another tab's and refuses Remove", async () => {
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    const t = setup();
    // Tab A's load decided (a stored choice), so its id is in sessionStorage; it booted curated, which takes no lock.
    const X = tabIdOf(t.host.session, []);
    expect(t.session.get(TAB_KEY)).toBe(X);
    // The duplicate copies sessionStorage. No lock is held under X, so its load keeps X; it boots the library and arms
    // its heavy tab under X (the lock, then the marker).
    const twinSession = new Map(t.session);
    expect(tabIdOf(storeOf(() => kvOf(twinSession)), (await heldLockNames(t.host.locks)) ?? [])).toBe(X);
    const twin = createHeavyTab({ local: t.host.local, locks: t.host.locks, tab: X, entry: FULL });
    await twin.arm();
    twin.session(["init", "full"]);
    expect(t.held).toEqual([LOCK_PREFIX + X]);
    expect(readMarkers(t.host.local).map((m) => m.tab)).toEqual([X]);
    // Counted with A's copied id the twin's lock is skipped as A's own; with "" it is another tab's.
    expect(othersHolding(t.held, readMarkers(t.host.local), X, "full")).toEqual([]);
    expect(othersHolding(t.held, readMarkers(t.host.local), "", "full")).toEqual(["full"]);
    // main.ts gives the settings the id only while this load's heavy tab is armed; A's curated load created none: "".
    expect(main).toContain('tab: heavyTab?.armed ? tab : ""');
    installLibrarySettings({ ...t.host, tab: "" });
    el("librarybtn").click();
    await flush();
    expect(el("libswitch").textContent).toBe("Use it here too");
    expect(el("libremove").disabled).toBe(true);
    expect(el("libcard-optin-state").textContent).toContain("open in another QED64 tab");
    // A Remove click that raced the repaint (the button still enabled) is refused at the click: nothing is removed.
    el("libremove").disabled = false;
    el("libremove").click();
    await flush();
    expect(removeRawRegion).not.toHaveBeenCalled();
    expect(el("libnotice").textContent).toBe("All of Mathlib is open in another QED64 tab: close that tab first.");
  });
});

describe("a download that ends with the dialog closed while another tab holds the library (#3)", () => {
  it("the note says so and its one button is Use it here too, whose reload carries the consent: no reload is wasted on the otherTab note", async () => {
    const stores: boolean[] = [];
    const t = setup({ reload: (store) => { stores.push(store()); return true; } });
    installLibrarySettings(t.host);
    el("librarybtn").click();
    await flush();
    const p = pendingPrefetch();
    el("libdownload").click();
    await flush();
    doc.dialog.close();
    // Meanwhile an older tab runs the library (after an update it runs the old digest's region).
    t.held.push("qed64-heavy:tab-old001");
    t.local.set(`${MARK_PREFIX}tab-old001`, JSON.stringify({ name: "full", digest: "sha256:" + "0a".repeat(32) }));
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    p.end({ status: "done", bytes: FULL.bytes });
    await flush();
    expect(el("librarynote").hidden).toBe(false);
    expect(el("librarynote-text").textContent).toBe(noteText("downloaded", FULL, { heldElsewhere: true }));
    expect([el("librarynote-act1").textContent, el("librarynote-act1").dataset.act, el("librarynote-act2").hidden]).toEqual(["Use it here too", "here", true]);
    expect(t.said.at(-1)).toBe(noteText("downloaded", FULL, { heldElsewhere: true }));
    el("librarynote-act1").click();
    expect(stores).toEqual([true]);
    expect([t.local.get(CHOICE_KEY), t.session.get(HERE_KEY)]).toEqual([JSON.stringify({ name: "full" }), "1"]);
    // With no other tab on it, the same download ends with Switch now, which writes no consent.
    doc = new FakeDoc();
    vi.stubGlobal("document", doc);
    const u = setup({ reload: (store) => { store(); return true; } });
    vi.mocked(rawRegionState).mockResolvedValue("absent");
    installLibrarySettings(u.host);
    el("librarybtn").click();
    await flush();
    const q = pendingPrefetch();
    el("libdownload").click();
    await flush();
    doc.dialog.close();
    vi.mocked(rawRegionState).mockResolvedValue("complete");
    q.end({ status: "done", bytes: FULL.bytes });
    await flush();
    expect([el("librarynote-text").textContent, el("librarynote-act1").textContent]).toEqual([noteText("downloaded", FULL), "Switch now"]);
    el("librarynote-act1").click();
    expect([u.local.get(CHOICE_KEY), u.session.has(HERE_KEY)]).toEqual([JSON.stringify({ name: "full" }), false]);
  });
});

describe("the partial after a download that ended (lib/raw-cache.ts dropPartial)", () => {
  it("a cancel leaves it to the library's own cleanup; a silence, which resolves only after that cleanup, tries once more 2.5 s later", async () => {
    for (const [status, expected] of [["aborted", []], ["silent", [2500]], ["busy", []]] as const) {
      const t = setup();
      doc = new FakeDoc();
      vi.stubGlobal("document", doc);
      timers = [];
      installLibrarySettings(t.host);
      el("librarybtn").click();
      await flush();
      const p = pendingPrefetch();
      el("libdownload").click();
      await flush();
      p.end({ status });
      await flush();
      expect(timers, status).toEqual(expected);
    }
  });
});
