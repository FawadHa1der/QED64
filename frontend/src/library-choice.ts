// The stock page's library choice (HARDENING #100, part 2; docs/EMBEDDING.md §3, §9): which Mathlib the plain page
// boots, and every word it says about it. The curated selection is the default, and the page calls it Mathlib Essentials
// (CURATED_NAME). The served index may offer an opt-in entry (lib/snapshots.ts libraryView: QED64's `full`, All of
// Mathlib), which a visitor downloads in the background and switches to by reload (library-settings.ts). Each load
// decides here, before the relay exists:
// - only on the plain page's served, paired index (never ?embed=1, ?snapshots= or ?runtime=);
// - a remembered choice boots only from its stored region (complete, or held by another handle now: not gone), with no
//   crash pending and no other tab holding it; otherwise curated, one note, and the choice is forgotten only when the
//   entry is withdrawn, there is no storage, or the region is gone and no other tab runs or downloads it.
// Import-free and DOM-free: the adopt step imports this file with Node's type stripping and reads OPT_IN_PAGE, and
// tests/unit/library-choice.test.ts runs it under node. Erasable TypeScript only: no enum, namespace, parameter
// property or decorator, and no import of any kind.

/** Every page rule of HARDENING #100 (part 2) is in place; tests/unit/opt-in-page.test.ts fails unless each exists:
 * R1 where a choice applies, R2 the served index, R3 the load decision, R4 downloads only on a click, R5 the carry,
 * R6 tabs, R7 crashes, R8 a gone region, R9 a halt, R10 storage, R11 words, R12 the page API, R13 a short
 * reservation. The adopt step and tests/unit/served-index.test.ts serve an opt-in entry only with this and
 * lib/snapshots.ts OPT_IN_RULES. */
export const OPT_IN_PAGE = 1;

/** localStorage: the visitor's library on this device, `{"name":…}` (plus `"crashed":true` after a crash). */
export const CHOICE_KEY = "qed64.library";
/** localStorage: each opt-in region this browser stored, name → digest (null after Remove); the sweep's retired names. */
export const REGIONS_KEY = "qed64.optInRegions";
/** localStorage, + a tab id: that tab's session loads the library (only while the tab is visible and holds LOCK_PREFIX +
 * id). */
export const MARK_PREFIX = "qed64.heavy.";
/** sessionStorage: this tab's id (a reload and a discard keep it). */
export const TAB_KEY = "qed64.tab";
/** sessionStorage: "1" after "Use it here too"; the next load takes it, and another tab's hold does not gate that load. */
export const HERE_KEY = "qed64.library.here";
/** sessionStorage: the text a switch reload carries, with whether the page saves it, read once. */
export const CARRY_KEY = "qed64.library.carry";
/** sessionStorage: "1" once this tab reloaded because the library's region was gone (SNAPSHOT_NOT_CACHED): once per tab. */
export const EVICTED_KEY = "qed64.library.evicted";
/** sessionStorage: the region this tab's storage refused (one attempt per tab). */
export const REFUSED_KEY = "qed64.library.refused";
/** Web Lock, + a tab id: taken by the load decision that boots the library, and held for that whole load (a light
 * session keeps it: it may widen to the library later without asking). */
export const LOCK_PREFIX = "qed64-heavy:";
/** Web Lock: held by a plain load while it decides, so loads that start together decide one after another. */
export const DECIDE_LOCK = "qed64-library-decide";
/** The default library's name, wherever a visitor reads one: the curated umbrella `QED64.Essential`, index entry
 * `mathlib`. index.html's markup repeats it (tests/unit/page-look.test.ts holds the two together). */
export const CURATED_NAME = "Mathlib Essentials";
/** The library's name when the index no longer lists it (v1 offers one opt-in entry, All of Mathlib). */
export const OPT_IN_FALLBACK = "All of Mathlib";
/** Every refused-import label starts so: tests/adversarial/harness.mjs settleClass reads /import is not available/. */
export const REFUSED_PREFIX = "this import is not available here";
/** What a switch reload that could not run says (main.ts reloadForLibrary's false: this tab's text or the choice could
 * not be kept), on the dialog or the failed boot card: a click never does nothing silently. */
export const NO_SWITCH = "QED64 could not keep your text or store your choice in this browser (site data may be blocked, or the editor is not open yet), so it did not switch.";

const NB = " ";
const GiB = 1073741824;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TAB = /^[A-Za-z0-9-]{8,64}$/;

/** The served entry's fields the page reads (lib/snapshots.ts SnapshotEntry, structurally). */
export interface EntryFacts { name: string; digest?: string; bytes: number; transfer?: number; label?: string; initialBytes?: number; maximumBytes?: number }
export interface StoredChoice { name: string; crashed: boolean }
export type Regions = Record<string, string | null>;
export interface Marker { tab: string; name: string; digest: string | null }
export type NoteKind = "notStored" | "updated" | "withdrawn" | "noStorage" | "crashed" | "otherTab" | "downloadingElsewhere" | "downloaded" | "halted" | "shortMemory";
/** "switch": store the choice and reload; "here": the same, plus HERE_KEY (only "Use it here too"). */
export type NoteAction = "download" | "switch" | "here" | "curated" | "remove";
/** What a note says beyond its kind: the last death's cause (halted; `subject` the snapshot or file it names), the
 * reservation (shortMemory), another tab holding the library (downloaded: its button is then "Use it here too"). */
export interface NoteDetail { reserved?: number; cause?: { kind?: string; code?: string; subject?: string } | null; heldElsewhere?: boolean }

const json = (raw: string | null): unknown => { if (raw === null) return undefined; try { return JSON.parse(raw); } catch { return undefined; } };
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseChoice(raw: string | null): StoredChoice | null {
  const v = json(raw);
  return isObject(v) && typeof v.name === "string" && NAME.test(v.name) ? { name: v.name, crashed: v.crashed === true } : null;
}
export const choiceRecord = (c: StoredChoice): string => JSON.stringify(c.crashed ? { name: c.name, crashed: true } : { name: c.name });

export function parseRegions(raw: string | null): Regions {
  const v = json(raw), out: Regions = {};
  if (!isObject(v)) return out;
  for (const [name, digest] of Object.entries(v)) {
    if (Object.keys(out).length >= 16) break;
    if (NAME.test(name) && (digest === null || (typeof digest === "string" && DIGEST.test(digest)))) out[name] = digest;
  }
  return out;
}
export const regionsRecord = (r: Regions): string => JSON.stringify(r);

export function parseMarker(tab: string, raw: string | null): Marker | null {
  const v = json(raw);
  if (!TAB.test(tab) || !isObject(v) || typeof v.name !== "string" || !NAME.test(v.name)) return null;
  return { tab, name: v.name, digest: typeof v.digest === "string" && DIGEST.test(v.digest) ? v.digest : null };
}
export const markerRecord = (m: Omit<Marker, "tab">): string => JSON.stringify({ name: m.name, digest: m.digest });

export function parseCarry(raw: string | null): { text: string; persist: boolean } | null {
  const v = json(raw);
  return isObject(v) && typeof v.text === "string" ? { text: v.text, persist: v.persist === true } : null;
}
export const carryRecord = (text: string, persist: boolean): string => JSON.stringify({ text, persist });

/** A choice is applied, and an entry offered, only on the plain page's served, paired index: `sweepOk` is
 * stale-sweep.ts sweepAllowed (no ?snapshots=, every entry paired with the booted runtime); no ?runtime= either. */
export function libraryAllowed(search: string, sweepOk: boolean, embed: boolean): boolean {
  return !embed && sweepOk && !new URLSearchParams(search).get("runtime");
}

/** A heavy marker against the held lock names: its tab lives ("live"), or it is this tab's own and this document was
 * reloaded after a discard ("discarded": `document.wasDiscarded`, PLAN §4), or its tab died with the library loaded
 * ("crash"). A tab that left cleanly has none (its exit events removed it), nor has a hidden one. */
export function markerVerdict(m: Marker, held: readonly string[], me: string, discarded: boolean): "live" | "discarded" | "crash" {
  if (held.includes(LOCK_PREFIX + m.tab)) return "live";
  return m.tab === me && discarded ? "discarded" : "crash";
}

/** The library names another live tab holds: each held LOCK_PREFIX lock but this tab's, named by its marker, or by
 * `fallback` (the offered entry) when it has none (not written yet, its tab is hidden, or its session is light). */
export function othersHolding(held: readonly string[], live: readonly Marker[], me: string, fallback: string | null): string[] {
  const names = new Set<string>();
  for (const l of held) {
    if (!l.startsWith(LOCK_PREFIX)) continue;
    const tab = l.slice(LOCK_PREFIX.length);
    if (tab === me) continue;
    const m = live.find((x) => x.tab === tab);
    if (m) names.add(m.name);
    else if (fallback) names.add(fallback);
  }
  return [...names];
}

export interface LoadFacts {
  /** libraryAllowed(…). */
  allowed: boolean;
  /** CHOICE_KEY, parsed. */
  choice: StoredChoice | null;
  /** libraryView(served, choice.name).chosen: the served entry, choosable; null for a stale choice. */
  chosen: EntryFacts | null;
  /** lib/raw-cache.ts rawRegionState(chosen): "complete"; "absent" (not stored, a failed lookup, or the wrong size:
   * gone); "unreadable" (the file is there, but its size cannot be read now: another tab's or worker's handle may hold
   * it, so not gone); null no OPFS here ("absent" when nothing is chosen). */
  region: "complete" | "absent" | "unreadable" | null;
  /** isRawRegionWriting(chosen), read only for an absent region (null: unknown). */
  writing: boolean | null;
  /** REGIONS_KEY, parsed. */
  regions: Regions;
  /** Names of the dead markers this load judged crashes (consumeMarkers). */
  crashed: readonly string[];
  /** Names another live tab holds (othersHolding). */
  elsewhere: readonly string[];
  /** HERE_KEY was "1" (taken by this load): this reload follows "Use it here too". */
  here: boolean;
}
export interface LoadDecision {
  /** The opt-in entry this load boots, by name; null: curated. */
  active: string | null;
  /** The note this load shows, or none. */
  note: NoteKind | null;
  /** CHOICE_KEY's new value: undefined = leave it; null = remove it; else write it. */
  choice: StoredChoice | null | undefined;
  /** A digest to record under the chosen name in REGIONS_KEY (its region is complete here), or null. */
  record: string | null;
}

/** The load-time decision (HARDENING #100; PLAN §3, §4). First visits and every load without a stored choice decide
 * nothing: today's boot. A gone region ("absent") comes first (a crash is moot then): its note says why this tab is
 * curated, even while another tab runs the library (after a re-bake that tab runs the old digest's region, and this
 * one's needs the new download). It forgets the choice unless another tab downloads the region (PLAN §3) or runs the
 * library. A stored region this load cannot size now ("unreadable": another tab's or worker's handle may hold it) is
 * not gone, so it never forgets the choice: it is decided as a complete one, without the record, and the session's
 * worker decides it, with a bounded wait while it is held (SNAPSHOT_CACHE_BUSY never reloads). After "Use it here
 * too" (`here`) another tab's hold no longer gates this load. */
export function decideLibrary(f: LoadFacts): LoadDecision {
  const none: LoadDecision = { active: null, note: null, choice: undefined, record: null };
  if (!f.allowed || !f.choice) return none;
  const e = f.chosen;
  if (!e) return { ...none, note: "withdrawn", choice: null };
  if (f.region === null) return { ...none, note: "noStorage", choice: null };
  const held = f.elsewhere.includes(e.name);
  if (f.region === "absent") {
    if (f.writing === true) return { ...none, note: "downloadingElsewhere" };
    const was = f.regions[e.name];
    return { ...none, note: typeof was === "string" && was !== e.digest ? "updated" : "notStored", choice: held ? undefined : null };
  }
  const record = f.region === "complete" && typeof e.digest === "string" && f.regions[e.name] !== e.digest ? e.digest : null;
  if (f.choice.crashed || f.crashed.includes(e.name)) return { ...none, note: "crashed", choice: f.choice.crashed ? undefined : { name: e.name, crashed: true }, record };
  if (held && !f.here) return { ...none, note: "otherTab", record };
  return { ...none, active: e.name, record };
}

/** The eviction rule (PLAN §3: "at most once per tab"; ui #2): the library's region is gone ("absent":
 * SNAPSHOT_NOT_CACHED for it; never SNAPSHOT_CACHE_BUSY, which the relay retries), so the page reloads into curated,
 * unless this tab did already (`done`: EVICTED_KEY is set). The literal is lib/failure.ts SNAPSHOT_NOT_CACHED
 * (tests/unit/opt-in-page.test.ts holds them equal; this file imports nothing). */
export function evictionReload(cause: { code?: string; subject?: string } | null | undefined, active: Pick<EntryFacts, "name"> | null, done: boolean): boolean {
  return !done && !!active && cause?.code === "SNAPSHOT_NOT_CACHED" && cause.subject === active.name;
}

/** The short-reservation note's trigger (HARDENING #100; REPORT rule 5): the session that loads the library got a
 * reservation ceiling (`reserved`: the worker's telemetry `memory.maximumBytes`) below the one its entry declares. #99's
 * device ladder stops at 4 GiB where deviceMemory is under 4, and a browser may refuse the higher rungs. */
export function shortReservation(reserved: number, e: Pick<EntryFacts, "maximumBytes">, loads: boolean): boolean {
  return loads && typeof e.maximumBytes === "number" && e.maximumBytes > 0 && Number.isFinite(reserved) && reserved > 0 && reserved < e.maximumBytes;
}

// ---- Words ----------------------------------------------------------------------------------------------------------

export const labelOf = (e: Pick<EntryFacts, "name" | "label">): string => e.label ?? e.name;
/** The library's name in running text and on the chip: the label without a trailing parenthetical ("All of Mathlib
 * (experimental)" → "All of Mathlib"). The dialog's card title shows the whole label: "experimental" is data. */
export function shortName(label: string): string {
  const s = label.replace(/\s*\([^()]*\)\s*$/, "");
  return s.length > 0 ? s : label;
}
const nameOf = (e: EntryFacts | null): string => (e ? shortName(labelOf(e)) : OPT_IN_FALLBACK);
/** Download and storage sizes, decimal: "660 MB", "2.2 GB" (a no-break space before the unit). */
export function shortSize(bytes: number): string {
  if (!(Number.isFinite(bytes) && bytes > 0)) return `?${NB}MB`;
  return bytes < 995e6 ? `${Math.max(10, Math.round(bytes / 1e7) * 10)}${NB}MB` : `${(bytes / 1e9).toFixed(1)}${NB}GB`;
}
export const aboutSize = (bytes: number): string => (Number.isFinite(bytes) && bytes > 0 ? `about ${shortSize(bytes)}` : "an unknown size");
/** Memory in GiB to the half, labelled GB as the page's other memory words: "about 3.5 GB", "about 8 GB". */
export function aboutMemory(bytes: number): string {
  const h = Math.round((bytes / GiB) * 2) / 2;
  return `about ${Number.isInteger(h) ? h : h.toFixed(1)}${NB}GB`;
}
/** The one label that starts a download: it names the size (R "What not to do"). */
export const downloadLabel = (e: EntryFacts): string => `Download ${shortSize(e.transfer ?? e.bytes)}`;
export const removeLabel = (e: EntryFacts): string => `Remove from this device (${shortSize(e.bytes)})`;
/** The chip's accessible name and tooltip: the library in use (`inUse`), and the library this page is downloading, if
 * any, without its percentage. They stay the same for a whole download: a screen reader speaks every name change of a
 * focused control, and the percentage shows in #libraryprogress, which is aria-hidden (index.html). */
export function chipWords(inUse: string, downloading: string | null): { label: string; title: string } {
  return {
    label: `Library: ${inUse}${downloading === null ? "" : ` (downloading ${downloading})`}`,
    title: `Which Mathlib this page loads: ${inUse}.${downloading === null ? "" : ` Downloading ${downloading}.`}`,
  };
}

/** The warning inline in the All of Mathlib card (R:104-105; PLAN §6; ui UD14). */
export function warningLines(e: EntryFacts): string[] {
  const max = typeof e.maximumBytes === "number" && e.maximumBytes > 0 ? e.maximumBytes : null;
  const mem = typeof e.initialBytes === "number" && e.initialBytes > 0
    ? `Memory: ${aboutMemory(e.initialBytes)} per tab once loaded, ${max ? `up to ${aboutMemory(max)}` : "more"} during heavy work.`
    : "Memory: several GB per tab, more during heavy work.";
  return [
    `Download: ${aboutSize(e.transfer ?? e.bytes)}, once, and again after each Lean or runtime update (about monthly).`,
    `Storage: ${aboutSize(e.bytes)} in this browser.`,
    mem,
    `16${NB}GB of RAM recommended. With less, the tab may slow down or crash.`,
    "Use one QED64 tab at a time.",
    "Every import sees all of Mathlib: whatever your file imports, all of it is in scope, so your own names can clash with Mathlib's, and searches such as exact? take longer.",
    "Needs a normal browser window: private and Incognito windows can't store it.",
  ];
}

/** The last death's cause is the library's stored copy (`name`): a storage or corrupt failure whose subject is it. */
const copyCause = (cause: NoteDetail["cause"], name: string | null): boolean =>
  name !== null && cause?.subject === name && (cause.kind === "storage" || cause.kind === "corrupt");
/** Why a halt under the library happened, from the last death's cause, and whether removing the stored copy can help.
 * The stored copy is blamed only when the cause names it (copyCause): Remove cures a damaged one (lib UD12), not a busy
 * one (a wait cures it) or a gone one (nothing is there; "Start with Mathlib Essentials" does the rest). Another file that
 * could not be loaded or stored is not the copy's fault. Remove stays offered for a crash nothing else explains
 * (PLAN §4). It is not offered where it cannot help and would throw a good copy away, as for a page older than the site
 * or a dropped connection, whose words agree with the pill's (stale-notice.ts). The literals are lib/failure.ts's codes
 * and kinds (tests/unit/opt-in-page.test.ts holds them equal). */
function haltFacts(cause: NoteDetail["cause"], name: string | null): { why: string; remove: boolean } {
  if (copyCause(cause, name)) {
    if (cause?.code === "SNAPSHOT_CACHE_BUSY") return { why: "another QED64 tab keeps its stored copy busy", remove: false };
    if (cause?.code === "SNAPSHOT_NOT_CACHED") return { why: "its stored copy is no longer in this browser", remove: false };
    return { why: "its stored copy looks damaged: remove it, then download it again", remove: true };
  }
  if (cause?.kind === "storage" || cause?.kind === "corrupt") return { why: "a file it needs could not be loaded", remove: false };
  if (cause?.kind === "stale") return { why: "QED64 was updated while this page was open: reload it", remove: false };
  if (cause?.kind === "network" || cause?.code === "WORKER_SCRIPT_LOAD_FAILED") return { why: "the connection dropped: check your connection, then reload", remove: false };
  return { why: "it may need more memory than this computer can give it", remove: true };
}
/** The pill's label for a halt under the library whose cause is a file, storage or corrupt: it agrees with the halted
 * note (haltFacts), where the stock "edit the file to retry" would not (the content is not the cause). Its stored copy
 * (copyCause) is "unavailable"; another file "could not be loaded". It starts "halted", as
 * tests/adversarial/harness.mjs settleClass reads /keeps crashing|^halted/. null for any other cause. */
export function haltedLabel(e: EntryFacts, cause: NoteDetail["cause"]): string | null {
  if (copyCause(cause, e.name)) return `halted — ${nameOf(e)}'s stored copy is unavailable; see the note`;
  return cause?.kind === "storage" || cause?.kind === "corrupt" ? `halted — a file ${nameOf(e)} needs could not be loaded; see the note` : null;
}
/** The note strip's words (one persistent, dismissible note; ui #5, UD7). `e` null: the index no longer lists it. */
export function noteText(kind: NoteKind, e: EntryFacts | null, d: NoteDetail = {}): string {
  const L = nameOf(e);
  switch (kind) {
    case "notStored": return `${L} is no longer stored in this browser (the browser may have freed the space), so this tab uses ${CURATED_NAME}.`;
    case "updated": return `QED64 updated ${L}, so it needs a new download${e ? ` of ${aboutSize(e.transfer ?? e.bytes)}` : ""}. This tab uses ${CURATED_NAME} until then.`;
    case "withdrawn": return `This version of QED64 no longer offers ${L}, so this tab uses ${CURATED_NAME}.`;
    case "noStorage": return `This window can't store files (a private window, or site data is blocked), so ${L} can't be used here. This tab uses ${CURATED_NAME}.`;
    case "crashed": return `${L} did not finish last time (the tab may have run out of memory), so this tab uses ${CURATED_NAME}.`;
    case "otherTab": return `${L} is open in another QED64 tab, so this tab uses ${CURATED_NAME}${e?.maximumBytes ? `: each tab with ${L} can need up to ${aboutMemory(e.maximumBytes)} of memory` : ""}.`;
    case "downloadingElsewhere": return `Another QED64 tab is downloading ${L}. This tab uses ${CURATED_NAME}; reload it when that download has finished.`;
    case "downloaded": return `${L} is downloaded and stored in this browser${d.heldElsewhere ? `, and open in another QED64 tab${e?.maximumBytes ? `: each tab with it can need up to ${aboutMemory(e.maximumBytes)} of memory` : ""}` : ""}.`;
    case "halted": return `${L} keeps stopping in this tab (${haltFacts(d.cause, e?.name ?? null).why}).`;
    case "shortMemory": {
      // Who capped it is not said: #99's device ladder asks for at most 4 GiB where the device reports under 4 GB, and a
      // browser may refuse the higher rungs. "This browser reserved" sent a visitor on a small device to another browser.
      const max = e?.maximumBytes, got = d.reserved;
      return typeof got === "number" && got > 0 && typeof max === "number" && max > 0
        ? `${L} can need up to ${aboutMemory(max)} of memory, but only ${aboutMemory(got)} was reserved for it in this tab, so heavy work may restart or stop the checker. ${CURATED_NAME} needs less.`
        : `${L} can need more memory than was reserved for it in this tab, so heavy work may restart or stop the checker. ${CURATED_NAME} needs less.`;
    }
  }
}
/** The note's buttons (at most two). "switch" stores the choice and reloads; "here" ("Use it here too", the only
 * consent to a second tab with the library) also writes HERE_KEY for that one reload: otherTab's, and a finished
 * download's while another tab holds the library, as the dialog offers then (a "Switch now" reload would only meet the
 * otherTab note). A halt always offers curated, and Remove only where the last death's cause says a removal can help
 * (haltFacts). */
export function noteActions(kind: NoteKind, e: EntryFacts | null, d: NoteDetail = {}): Array<{ act: NoteAction; label: string }> {
  if (!e) return [];
  switch (kind) {
    case "notStored": case "updated": return [{ act: "download", label: downloadLabel(e) }];
    case "crashed": return [{ act: "switch", label: "Try again" }];
    case "otherTab": return [{ act: "here", label: "Use it here too" }];
    case "downloaded": return [d.heldElsewhere ? { act: "here", label: "Use it here too" } : { act: "switch", label: "Switch now" }];
    case "halted": {
      const acts: Array<{ act: NoteAction; label: string }> = [{ act: "curated", label: `Start with ${CURATED_NAME}` }];
      if (haltFacts(d.cause, e.name).remove) acts.push({ act: "remove", label: removeLabel(e) });
      return acts;
    }
    case "shortMemory": return [{ act: "curated", label: `Use ${CURATED_NAME}` }];
    default: return [];
  }
}

/** A finished download's words for the dialog (lib/raw-cache.ts PrefetchRawResult, structurally); null when the region
 * is complete. A busy with an `error` is the prefetch worker's: the partial is still held by a download that stopped
 * (this page's cancelled one, or a closed tab's) whose handle outlived the library's retries. Only a busy without one,
 * the writer's lock, is another tab's download. */
export function outcomeText(r: { status: string; error?: { kind?: string; message?: string } }, e: EntryFacts): string | null {
  const L = nameOf(e);
  switch (r.status) {
    case "done": case "cached": return null;
    case "aborted": return "Download cancelled."; // its partial goes at once, after a retry, or at the next load (R10)
    case "unavailable": return `This window can't store files (a private window, or site data is blocked), so ${L} can't be used here.`;
    case "busy": return r.error ? "The previous download is still stopping. Try again in a few seconds." : `Another QED64 tab is still downloading ${L}. Try again when it has finished.`;
    case "silent": return "The download stopped making progress. Check your connection, then try again.";
    default:
      if (r.error?.kind === "storage") return `This window refused to store ${L} (a private or Incognito window, or too little free disk space), so nothing was kept. Open QED64 in a normal window with free disk space, in a new tab, to try again.`;
      if (r.error?.kind === "network") return "The download was interrupted. Check your connection, then try again.";
      return `${L} could not be downloaded${r.error?.message ? ` (${r.error.message.slice(0, 120)})` : ""}.`;
  }
}

/** The dialog's progress line (PLAN §2: progress, no rate or time left). `stored` and `total` are the prefetch's inflated
 * bytes (its exact share, lib/raw-cache.ts prefetchRaw's onProgress); the megabytes are that share scaled to the entry's
 * `transfer`, an estimate, hence "about". */
export function progressText(stored: number, total: number, transfer: number): string {
  const share = total > 0 ? Math.min(1, Math.max(0, stored / total)) : 0;
  return `${Math.floor(share * 100)}% · about ${Math.round((share * transfer) / 1e6)} of ${shortSize(transfer)}`;
}

// ---- The boot card and the curated-only strings ----------------------------------------------------------------------

/** lib/client.ts RuntimeManifest, structurally: the served chunks' bytes. */
export interface RuntimeFacts { files?: Record<string, { chunks?: ReadonlyArray<{ bytes?: number } | null> } | undefined> }
/** The first visit's download (ui UD6; R finding 5): the runtime's served chunk bytes, then each named entry's
 * compressed size (`transfer`, else `bytes`). */
export function firstVisitBytes(runtime: RuntimeFacts, index: { snapshots: readonly EntryFacts[] } | null, names: readonly string[]): number {
  let n = 0;
  for (const f of Object.values(runtime.files ?? {})) for (const c of f?.chunks ?? []) n += typeof c?.bytes === "number" && c.bytes > 0 ? c.bytes : 0;
  for (const e of index?.snapshots ?? []) if (names.includes(e.name)) n += e.transfer ?? e.bytes;
  return n;
}
export type Rich = Array<string | { b: string }>;
/** #bootsize: "about <b>450 MB</b>". */
export const firstVisitSize = (bytes: number): Rich => ["about ", { b: shortSize(bytes) }];
/** The boot card of a load that boots the library (from this browser's storage; lib #11). */
export function bootCopy(e: EntryFacts): { heading: string; note: Rich } {
  const L = nameOf(e);
  const mem: Rich = typeof e.initialBytes === "number" && e.initialBytes > 0
    ? [" With it loaded, this tab uses ", { b: `${aboutMemory(e.initialBytes)} of memory` }, typeof e.maximumBytes === "number" && e.maximumBytes > 0 ? `, up to ${aboutMemory(e.maximumBytes)} during heavy work.` : "."]
    : [];
  return { heading: `Loading Lean 4 + ${L}`, note: [`${L} is stored in this browser, so this takes `, { b: "a few seconds" }, ". Everything runs locally: no servers, and your proofs never leave this tab.", ...mem, " Use one QED64 tab at a time."] };
}
/** The pill's headerRefused label under the library (lib #11: main.ts PHASE_LABEL.headerRefused says curated). It says
 * the library is loaded only when the refused session loads it (`loads`): a session of init alone (an Init-only text,
 * or a header whose modules no root claims, such as ProofWidgets.*) gets words that claim nothing about what is loaded. */
export const refusedLabel = (e: EntryFacts, loads = true): string => `${REFUSED_PREFIX} — check the module name${loads ? ` (${nameOf(e)} is loaded here)` : ""}`;
/** The provenance tooltip's Mathlib line under the library, after "Mathlib <tag> (<commit>), " (lib #11). */
export const provenanceTail = (e: EntryFacts): string => `all of it (${nameOf(e)}, chosen with the ⚙︎ button after Copy link)`;

// ---- The dialog, as data -------------------------------------------------------------------------------------------

export type OptInState =
  | { kind: "active" }                                                           // this load boots it
  | { kind: "absent" }                                                           // not stored here
  | { kind: "noStorage" }                                                        // rawRegionState null: no OPFS here
  | { kind: "refused" }                                                          // REFUSED_KEY names it (one attempt per tab)
  | { kind: "downloading"; loaded: number; total: number }                       // this page's download
  | { kind: "waiting" }                                                          // this page's download waits for another tab's
  | { kind: "stored"; crashed: boolean; heldElsewhere: boolean };                // complete, or held now (unreadable); curated in use here
/** The dialog's version line (#libversion): the Mathlib both choices are built from, linked to its source at that commit. */
export const mathlibLink = (m: { tag: string | null; commit: string }): { text: string; href: string } => {
  const commit = `commit ${m.commit.slice(0, 7)}`;
  return { text: `Mathlib ${m.tag ? `${m.tag} (${commit})` : commit}`, href: `https://github.com/leanprover-community/mathlib4/tree/${m.commit}` };
};
export interface DialogInput {
  entry: EntryFacts; curated: EntryFacts | null; state: OptInState;
  /** CHOICE_KEY names `entry` (it may be stored without being in use: a crash, another tab). */
  choiceStored: boolean;
  gaps: string;
  /** A download's outcome or a refusal, shown in #libnotice until the next action. */
  message: string | null;
}
export interface DialogModel {
  notice: string | null;
  curatedAbout: string; curatedFacts: string; curatedState: string; curatedButton: boolean;
  optInTitle: string; optInAbout: string; warning: string[]; optInState: string;
  /** value in [0, 1000], null = indeterminate. */
  progress: { value: number | null; text: string } | null;
  download: { label: string; disabled: boolean } | null;
  cancel: boolean;
  switchLabel: string | null;
  remove: { label: string; disabled: boolean } | null;
}
export function dialogModel(i: DialogInput): DialogModel {
  const e = i.entry, L = nameOf(e), s = i.state;
  const c = i.curated;
  const m: DialogModel = {
    notice: i.message,
    curatedAbout: `A curated part of Mathlib, chosen for download size and memory: ${i.gaps}.`,
    curatedFacts: c ? `Download: ${aboutSize(c.transfer ?? c.bytes)}. Storage: ${aboutSize(c.bytes)}. Memory: about 2.5${NB}GB per tab.` : `Memory: about 2.5${NB}GB per tab.`,
    curatedState: s.kind === "active" ? "Switching back reloads the page and keeps your text." : "In use in this tab.",
    curatedButton: s.kind === "active" || i.choiceStored,
    optInTitle: labelOf(e), optInAbout: `Every module of Mathlib, for files that import what ${CURATED_NAME} leaves out.`,
    warning: warningLines(e), optInState: "",
    progress: null, download: null, cancel: false, switchLabel: null, remove: null,
  };
  const download = (disabled: boolean) => ({ label: downloadLabel(e), disabled });
  switch (s.kind) {
    case "active": m.optInState = "In use in this tab."; break;
    case "absent": m.optInState = "Not downloaded. It downloads in the background while you keep working; keep this tab open until it finishes."; m.download = download(false); break;
    case "noStorage": m.optInState = `This window can't store files (a private window, or site data is blocked), so ${L} can't be used here. Open QED64 in a normal window.`; m.download = download(true); break;
    case "refused": m.optInState = outcomeText({ status: "error", error: { kind: "storage" } }, e)!; m.download = download(true); break;
    case "downloading":
      m.optInState = "Downloading in the background. Keep this tab open until it finishes.";
      m.progress = { value: s.total > 0 ? Math.round((Math.min(s.loaded, s.total) / s.total) * 1000) : 0, text: progressText(s.loaded, s.total, e.transfer ?? e.bytes) };
      m.cancel = true; break;
    case "waiting": m.optInState = "Another QED64 tab is downloading it; this tab waits for that download."; m.progress = { value: null, text: "" }; m.cancel = true; break;
    case "stored":
      if (s.heldElsewhere) {
        m.optInState = `Stored in this browser, and open in another QED64 tab${e.maximumBytes ? `: each tab with it can need up to ${aboutMemory(e.maximumBytes)} of memory` : ""}. Close that tab to remove it from this device.`;
        m.switchLabel = "Use it here too"; m.remove = { label: removeLabel(e), disabled: true };
      } else if (s.crashed) {
        m.optInState = "Stored in this browser. It did not finish loading last time (the tab may have run out of memory).";
        m.switchLabel = "Try again"; m.remove = { label: removeLabel(e), disabled: false };
      } else {
        m.optInState = "Stored in this browser: switching takes a few seconds.";
        m.switchLabel = "Switch now"; m.remove = { label: removeLabel(e), disabled: false };
      }
      break;
  }
  return m;
}
