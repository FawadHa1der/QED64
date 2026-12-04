// The plain page's library chip, dialog and note (frontend/index.html #librarybtn, #librarydialog, #librarynote;
// HARDENING #100, part 2), and the background download of an opt-in region. Every decision and word is
// library-choice.ts's, storage and locks are library-store.ts's. main.ts installs it only on the plain page's served,
// paired index, never under ?embed=1. Checked in Chromium and release Firefox by tests/adversarial/library-settings.mjs.
import { prefetchRaw, rawRegionState, removeRawPartial, removeRawRegion } from "../../lib/raw-cache";
import type { SnapshotEntry } from "../../lib/snapshots";
import {
  CHOICE_KEY, CURATED_NAME, HERE_KEY, NO_SWITCH, REFUSED_KEY, REGIONS_KEY, chipWords, choiceRecord, dialogModel, labelOf, mathlibLink, noteActions, noteText,
  othersHolding, outcomeText, parseChoice, parseRegions, shortName, shortSize, type NoteAction, type NoteDetail, type NoteKind, type OptInState,
} from "./library-choice";
import { heldLockNames, readKey, readMarkers, recordRegion, writeKey, type Locks, type Store } from "./library-store";

export interface DownloadFacts { state: "downloading" | "waiting" | "done" | "failed" | "cancelled"; loaded: number; total: number }
export interface LibraryHost {
  /** The offered entry; null: a note-only install (e.g. "withdrawn"). */
  entry: SnapshotEntry | null;
  /** The entry curated `import Mathlib` boots (the curated card's facts). */
  curated: SnapshotEntry | null;
  /** This load boots `entry`. */
  active: boolean;
  local: Store | null; session: Store | null; locks: Locks | undefined;
  /** This tab's id while this load holds its heavy lock (it boots the library), else "": every LOCK_PREFIX lock but
   * its own is another tab's (main.ts). */
  tab: string;
  /** mathlib-coverage.ts MATHLIB_GAPS. */
  gaps: string;
  /** The Mathlib and the Lean both choices are built from (the dialog's version line, shown when both are known). */
  mathlib: { tag: string | null; commit: string } | null;
  lean: string | null;
  /** main.ts announce (#pstatus), for what the settings say while their dialog is closed (#libstatus while it is open). */
  announce(text: string): void;
  /** main.ts reloadForLibrary: carries this tab's text, runs `store`, reloads; false when nothing reloaded. */
  reload(store: () => boolean): boolean;
}
/** What to write into a live region that holds `current` so that `text` is spoken even when it repeats: an identical
 * write is no change (Blink skips it), so a repeat gets a trailing no-break space, which no screen reader speaks. */
export const liveText = (current: string | null, text: string): string => (current === text ? `${text}\u00a0` : text);

export interface LibrarySettings {
  /** An entry is offered (the chip and the dialog exist). */
  readonly offered: boolean;
  /** The load decision's note. */
  note(kind: NoteKind | null): void;
  /** The halted note under the library; its words follow the cause. */
  halted(on: boolean, cause?: NoteDetail["cause"]): void;
  /** The short-reservation note under the library (main.ts calls it once per load). */
  shortMemory(reserved: number): void;
  /** The dialog (no-op when !offered). */
  open(): void;
  facts(): { note: NoteKind | null; loadNote: NoteKind | null; download: DownloadFacts | null };
}

export function installLibrarySettings(host: LibraryHost): LibrarySettings {
  const e = host.entry;
  const L = e ? shortName(labelOf(e)) : "";
  const $ = (id: string): HTMLElement => {
    const el = document.getElementById(id);
    if (!el) throw new Error(`#${id} is missing from the page`);
    return el;
  };
  const chip = $("librarybtn") as HTMLButtonElement, chipName = $("libraryname"), chipProgress = $("libraryprogress");
  const strip = $("librarynote"), stripText = $("librarynote-text"), stripClose = $("librarynote-close");
  const stripActs = [$("librarynote-act1") as HTMLButtonElement, $("librarynote-act2") as HTMLButtonElement];
  const dialog = $("librarydialog") as HTMLDialogElement, title = $("libtitle"), notice = $("libnotice"), status = $("libstatus");
  const curatedCard = $("libcard-curated"), curatedAbout = $("libcard-curated-about"), curatedFacts = $("libcard-curated-facts");
  const curatedState = $("libcard-curated-state"), curatedButton = $("libcurated") as HTMLButtonElement;
  const optInCard = $("libcard-optin"), optInTitle = $("libcard-optin-title"), optInAbout = $("libcard-optin-about");
  const warningList = $("libwarning-list"), optInState = $("libcard-optin-state");
  const progressRow = $("libprogressrow"), progress = $("libprogress") as HTMLProgressElement, progressText = $("libprogresstext");
  const downloadButton = $("libdownload") as HTMLButtonElement, cancelButton = $("libcancel") as HTMLButtonElement;
  const switchButton = $("libswitch") as HTMLButtonElement, removeButton = $("libremove") as HTMLButtonElement;
  const closeButton = $("libclose") as HTMLButtonElement;

  let shown: NoteKind | null = null;
  let loadNote: NoteKind | null = null;
  let state: OptInState | null = null;
  let message: string | null = null;
  let opener: HTMLElement | null = null;
  let last: DownloadFacts | null = null;
  let flight: { abort: AbortController; loaded: number; total: number; waiting: boolean } | null = null;
  /** Each probe's ticket: a probe answered after a newer one (or after a download's own state) is dropped. */
  let probeSeq = 0;
  const refusedHere = (): boolean => e !== null && readKey(host.session, REFUSED_KEY) === (e.digest ?? e.name);
  const choiceStored = (): boolean => e !== null && parseChoice(readKey(host.local, CHOICE_KEY))?.name === e.name;
  /** What the settings say to a screen reader: into the dialog's own live region (#libstatus) while it is open, since
   * the modal makes the rest of the page inert, #pstatus included (a repeat is said again: liveText); else through the
   * page's (host.announce). */
  const say = (text: string): void => { if (dialog.open) status.textContent = liveText(status.textContent, text); else host.announce(text); };

  // ---- The note strip: one persistent, dismissible note under the bar (ui review #5, UD7) ----
  function showNote(kind: NoteKind | null, d: NoteDetail = {}): void {
    if (kind === null) { strip.hidden = true; shown = null; return; }
    const text = noteText(kind, e, d);
    stripText.textContent = text;
    const acts = noteActions(kind, e, d);
    stripActs.forEach((b, i) => {
      const a = acts[i];
      b.hidden = !a;
      b.textContent = a?.label ?? "";
      if (a) b.dataset.act = a.act; else delete b.dataset.act;
    });
    strip.hidden = false;
    if (kind !== shown) say(text);
    shown = kind;
  }
  stripClose.addEventListener("click", () => showNote(null)); // dismissing never changes the stored choice
  for (const b of stripActs) b.addEventListener("click", () => { if (b.dataset.act) act(b.dataset.act as NoteAction); });
  function act(a: NoteAction): void {
    switch (a) {
      case "download": void (async () => { await open(); await startDownload(); })(); break;
      case "switch": switchTo(false); break;
      case "here": switchTo(true); break;
      case "curated": reloadOrSay(() => writeKey(host.local, CHOICE_KEY, null)); break;
      case "remove": void removeRegion(true); break;
    }
  }

  // ---- The chip: a gear after Copy link; its name shows only while the library is in use ----
  function renderChip(): void {
    if (!e) return;
    const name = host.active ? L : CURATED_NAME;
    chipName.textContent = name;
    chipName.classList.toggle("vh", !host.active);
    chip.classList.toggle("optin", host.active);
    const pct = flight && !flight.waiting && flight.total > 0 ? Math.floor((flight.loaded / flight.total) * 100) : null;
    chipProgress.hidden = pct === null;
    chipProgress.textContent = pct === null ? "" : `${pct}%`; // aria-hidden: the name below stays for the whole download
    const w = chipWords(name, flight ? L : null);
    if (chip.getAttribute("aria-label") !== w.label) chip.setAttribute("aria-label", w.label);
    if (chip.title !== w.title) chip.title = w.title;
  }
  if (e) {
    chip.hidden = false;
    renderChip();
    chip.addEventListener("click", () => { opener = chip; void open(); });
  }

  // ---- The dialog ----
  if (host.mathlib && host.lean) {
    const link = $("libmathlib") as HTMLAnchorElement, m = mathlibLink(host.mathlib);
    link.textContent = m.text;
    link.href = m.href;
    $("liblean").textContent = host.lean;
    $("libversion").hidden = false;
  }
  function probeFlight(): OptInState {
    return flight?.waiting ? { kind: "waiting" } : { kind: "downloading", loaded: flight?.loaded ?? 0, total: flight?.total ?? e?.bytes ?? 0 };
  }
  async function probe(): Promise<OptInState> {
    if (host.active) return { kind: "active" };
    if (flight) return probeFlight();
    // The region's three states, as the load decision reads them (main.ts): one whose size cannot be read now
    // ("unreadable": another tab's or worker's handle may hold it) is stored, not gone, so the dialog and the note agree.
    const region = await rawRegionState(e!);
    if (region === null) return { kind: "noStorage" };
    // This tab's refusal (one attempt per tab, PLAN §5) holds only while the region is not stored: once another tab
    // stored it, it is stored here too, and the refusal goes.
    if (region === "absent") return refusedHere() ? { kind: "refused" } : { kind: "absent" }; // another tab's download shows only after a click here ("waiting")
    if (refusedHere()) writeKey(host.session, REFUSED_KEY, null);
    const c = parseChoice(readKey(host.local, CHOICE_KEY));
    const heldElsewhere = othersHolding((await heldLockNames(host.locks)) ?? [], readMarkers(host.local), host.tab, e!.name).includes(e!.name);
    // A complete region this browser holds is always recorded, so the kill switch can free it even after the record
    // was cleared.
    if (region === "complete" && parseRegions(readKey(host.local, REGIONS_KEY))[e!.name] !== (e!.digest ?? null)) recordRegion(host.local, e!.name, e!.digest ?? null);
    return { kind: "stored", crashed: c?.name === e!.name && c.crashed, heldElsewhere };
  }
  /** Show a state at once (a download's own), dropping any probe still running. */
  function show(s: OptInState): void { probeSeq += 1; state = s; paint(); }
  /** Probe and show, unless a newer probe or a download's state came first. */
  async function reprobe(): Promise<void> {
    const n = (probeSeq += 1);
    const s = await probe();
    if (n !== probeSeq) return;
    state = s;
    paint();
  }
  let warningShown = "";
  function paint(): void {
    if (!e || !state) return;
    const m = dialogModel({ entry: e, curated: host.curated, state, choiceStored: choiceStored(), gaps: host.gaps, message });
    notice.hidden = m.notice === null;
    notice.textContent = m.notice ?? "";
    dialog.setAttribute("aria-describedby", m.notice === null ? "libintro" : "libnotice libintro");
    curatedAbout.textContent = m.curatedAbout;
    curatedFacts.textContent = m.curatedFacts;
    curatedState.textContent = m.curatedState;
    curatedButton.hidden = !m.curatedButton;
    optInTitle.textContent = m.optInTitle;
    optInAbout.textContent = m.optInAbout;
    if (m.warning.join("\n") !== warningShown) {
      warningShown = m.warning.join("\n");
      warningList.replaceChildren(...m.warning.map((w) => { const li = document.createElement("li"); li.textContent = w; return li; }));
    }
    optInState.textContent = m.optInState;
    progressRow.hidden = m.progress === null;
    if (m.progress) {
      if (m.progress.value === null) progress.removeAttribute("value"); // indeterminate
      else progress.value = m.progress.value;
      progressText.textContent = m.progress.text;
    }
    downloadButton.hidden = m.download === null;
    if (m.download) { downloadButton.textContent = m.download.label; downloadButton.disabled = m.download.disabled; }
    cancelButton.hidden = !m.cancel;
    switchButton.hidden = m.switchLabel === null;
    switchButton.textContent = m.switchLabel ?? "";
    removeButton.hidden = m.remove === null;
    if (m.remove) { removeButton.textContent = m.remove.label; removeButton.disabled = m.remove.disabled; }
    curatedCard.classList.toggle("inuse", state.kind !== "active");
    optInCard.classList.toggle("inuse", state.kind === "active");
  }
  async function open(): Promise<void> {
    if (!e) return;
    const already = dialog.open;
    opener ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await reprobe();
    if (!dialog.open) dialog.showModal();
    // No button focused, so an accidental Enter downloads nothing (the share gate's rule). A message that appears in a
    // dialog already open (a switch that could not run) takes the focus instead, so a screen reader reads it, as every
    // message does (focusMessage); on opening, the dialog's description carries it.
    if (already && message !== null) focusMessage(message); else title.focus();
  }
  /** Focus `target` when it is shown and enabled, else the dialog's title: a control the last action hid or disabled
   * must not leave the keyboard nowhere. Only while the dialog is open. */
  function focusIn(target: HTMLElement): void {
    if (!dialog.open) return;
    const usable = !target.hidden && !(target as HTMLButtonElement).disabled && target.getClientRects().length > 0;
    (usable ? target : title).focus();
  }
  /** An action's words, in one order for the whole dialog: the focus moves first, then the dialog speaks, so a screen
   * reader that stops speaking at a focus change drops nothing. A message the dialog shows (#libnotice) takes the focus
   * itself and is read there (focusMessage); other words follow the focus to `next` (the title when that is hidden or
   * disabled). `next` null leaves the focus where the visitor put it, and #libstatus says the words, a message too.
   * While the dialog is closed, the page's live region says them. */
  function report(text: string | null, next: HTMLElement | null): void {
    if (dialog.open && next) {
      if (text !== null && text === message && !notice.hidden) { focusMessage(text); return; }
      focusIn(next);
    }
    if (text) say(text);
  }
  /** The dialog's message takes the focus and is read there, once: #libstatus is emptied first, so it never keeps older
   * words beside the message (a live region does not speak a removal). A notice that has the focus already reads nothing
   * new on focus() (a pointer press need not move the focus off it), so #libstatus says the message instead. */
  function focusMessage(text: string): void {
    if (document.activeElement === notice) { say(text); return; }
    status.textContent = "";
    notice.focus();
  }
  dialog.addEventListener("close", () => {
    status.textContent = ""; // the next opening starts silent, so a message said again is announced again
    const back = opener && opener.isConnected && opener.getClientRects().length > 0 ? opener : chip;
    opener = null;
    back.focus();
  });

  // ---- The download: the only prefetchRaw call in frontend/src ----
  /** A reload or a close would throw a running download away (it does not resume): the browser's own prompt. */
  const keepOpen = (ev: BeforeUnloadEvent): void => { ev.preventDefault(); ev.returnValue = true; };
  async function startDownload(): Promise<void> {
    if (!e || flight || host.active || refusedHere()) return;
    const abort = new AbortController();
    flight = { abort, loaded: 0, total: e.bytes, waiting: false };
    window.addEventListener("beforeunload", keepOpen); // a reload or a close would throw the download away (no resume)
    message = null; show(probeFlight()); renderChip(); showNote(null);
    // The Download just pressed is hidden now: the focus goes to Cancel.
    report(`Downloading ${L} (${shortSize(e.transfer ?? e.bytes)}) in the background. You can keep working; keep this tab open.`, cancelButton);
    const r = await prefetchRaw(e, {
      optIn: true, signal: abort.signal, onBusy: "wait", busyWaitMs: 3_600_000, // the visitor's click; another tab's download is waited for, never duplicated
      onBusyWait: () => { if (flight) { flight.waiting = true; show(probeFlight()); renderChip(); } },
      onProgress: (p) => { if (!flight) return; flight.waiting = false; flight.loaded = p.loaded; flight.total = p.total; show(probeFlight()); renderChip(); },
    });
    window.removeEventListener("beforeunload", keepOpen);
    const was = flight; flight = null;
    // The lib's give-up removes the partial, retrying for about 3 s under the writer's lock while the terminated prefetch
    // worker still holds it (lib/raw-cache.ts dropPartial). A cancel resolves at once, while that runs, so it needs
    // nothing here. A silence resolves only after it, so one more try 2.5 s later covers a handle that outlived it;
    // removeRawPartial takes the writer's lock only when it is free, so it never touches a download started meanwhile.
    if (r.status === "silent") window.setTimeout(() => { void removeRawPartial(e); }, 2500);
    const done = r.status === "done" || r.status === "cached";
    message = outcomeText(r, e); // null when done: a finished download leaves no message
    if (done) {
      recordRegion(host.local, e.name, e.digest ?? null);
      last = { state: "done", loaded: e.bytes, total: e.bytes };
    } else {
      last = { state: r.status === "aborted" ? "cancelled" : "failed", loaded: was?.loaded ?? 0, total: was?.total ?? e.bytes };
      if (r.status === "error" && r.error?.kind === "storage") writeKey(host.session, REFUSED_KEY, e.digest ?? e.name); // one attempt per tab (PLAN §5)
    }
    await reprobe(); renderChip();
    // Another tab may run the library (after an update, the old digest's region): the note then offers "Use it here
    // too", as the dialog does, so its reload does not just meet the otherTab note.
    const heldElsewhere = done && state?.kind === "stored" && state.heldElsewhere;
    const words = done ? (heldElsewhere ? noteText("downloaded", e, { heldElsewhere }) : `${L} is downloaded. Switch now to use it.`) : message;
    // The focus moves only off the Cancel this download hid, or from nowhere, never from where the visitor went
    // meanwhile: onto the message, else to what the outcome offers (Switch now when stored, else Download).
    const moves = document.activeElement === cancelButton || document.activeElement === document.body;
    report(words, moves ? (state?.kind === "stored" ? switchButton : downloadButton) : null);
    if (done && !dialog.open) showNote("downloaded", { heldElsewhere });
  }

  // ---- The actions ----
  /** A reload that could not run (host.reload's false: this tab's text or the choice could not be kept) says why in the
   * dialog's notice: a click never does nothing silently. */
  function reloadOrSay(store: () => boolean): void {
    if (host.reload(store)) return;
    message = NO_SWITCH;
    void open(); // shows the message (#libnotice), also for a click on the note or the halted note
  }
  function switchTo(here: boolean): void {
    // "Switch now" and "Try again" store the choice; "Use it here too", the one consent to a second tab with the
    // library, also writes HERE_KEY, which the next load takes. "Try again" writes none: if another tab runs the
    // library, the next load says so (two such tabs are the likeliest cause of the crash it follows).
    reloadOrSay(() => writeKey(host.local, CHOICE_KEY, choiceRecord({ name: e!.name, crashed: false })) && (!here || writeKey(host.session, HERE_KEY, "1")));
  }
  async function useCurated(): Promise<void> {
    if (host.active) { reloadOrSay(() => writeKey(host.local, CHOICE_KEY, null)); return; }
    writeKey(host.local, CHOICE_KEY, null); // the region stays, for a fast switch back (lib UD10)
    if (shown === "crashed" || shown === "otherTab" || shown === "downloadingElsewhere") showNote(null);
    message = null;
    await reprobe();
    report(`${CURATED_NAME} is your choice in this browser now.`, curatedButton); // hidden now that no choice is stored: the title
  }
  async function removeRegion(thenCurated: boolean): Promise<void> {
    if (!e) return;
    const held = (await heldLockNames(host.locks)) ?? [];
    if (othersHolding(held, readMarkers(host.local), host.tab, e.name).includes(e.name)) { // ui #11, UD13
      message = `${L} is open in another QED64 tab: close that tab first.`;
      if (!dialog.open) { say(message); void open(); return; }
      // The refusal found another tab on it: show that (Use it here too, Remove disabled), not the last probe's Switch now.
      if (state?.kind === "stored") show({ ...state, heldElsewhere: true }); else paint();
      report(message, removeButton); // the message takes the focus (Remove is disabled now)
      return;
    }
    // The region file itself is there before the removal ("freed" counts only it: removeRawRegion's true may be a stray
    // partial's alone).
    const there = (await rawRegionState(e)) !== "absent";
    const removed = await removeRawRegion(e);
    // Gone only when absent: a region another handle still holds reads "unreadable", and is still there.
    const gone = (await rawRegionState(e)) === "absent";
    if (gone) {
      recordRegion(host.local, e.name, null);
      if (parseChoice(readKey(host.local, CHOICE_KEY))?.name === e.name) writeKey(host.local, CHOICE_KEY, null);
    }
    message = gone ? null : `${L} could not be removed now: a QED64 tab is still using its files. Close other QED64 tabs and try again.`;
    // "freed" only when this click removed the region file; a copy already gone frees nothing.
    const words = gone ? (removed && there ? `${L} was removed from this browser (${shortSize(e.bytes)} freed).` : `${L} is no longer stored in this browser.`) : message!;
    if (thenCurated && gone) { say(words); reloadOrSay(() => true); return; }
    if (!dialog.open) { say(words); void open(); return; } // the halted note's Remove: the dialog shows why nothing was removed
    await reprobe();
    report(words, gone ? downloadButton : removeButton); // gone: the Download offered again; else the message
  }
  downloadButton.addEventListener("click", () => { void startDownload(); });
  cancelButton.addEventListener("click", () => { flight?.abort.abort(); }); // the lib resolves aborted at once and removes the partial
  switchButton.addEventListener("click", () => { switchTo(state?.kind === "stored" && state.heldElsewhere); });
  curatedButton.addEventListener("click", () => { void useCurated(); });
  removeButton.addEventListener("click", () => { void removeRegion(false); });
  closeButton.addEventListener("click", () => dialog.close());

  return {
    offered: e !== null,
    note(kind) { loadNote = kind; showNote(kind); },
    halted(on, cause) {
      if (on && e && host.active) showNote("halted", { cause: cause ?? null }); // announced once per halt (showNote)
      else if (!on && shown === "halted") showNote(null);
    },
    shortMemory(reserved) { if (e && host.active && shown !== "halted") showNote("shortMemory", { reserved }); },
    open() { void open(); },
    facts: () => ({
      note: shown, loadNote,
      download: flight ? { state: flight.waiting ? "waiting" : "downloading", loaded: flight.loaded, total: flight.total } : last ? { ...last } : null,
    }),
  };
}
