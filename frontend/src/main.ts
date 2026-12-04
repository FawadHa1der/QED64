// QED64 × lean4monaco: the live.lean-lang.org editing experience (Monaco +
// the real vscode-lean4 InfoView) with zero servers — the Lean file worker
// runs in this browser tab on the wasm64 runtime.
import { LeanMonaco, LeanMonacoEditor, type LeanMonacoOptions } from "lean4monaco";
// The library surface, through the same barrel an embedder imports (`qed64/embed`):
// the stock page is its first consumer. The imports below it are page-internal
// modules (or names) the barrel does not export.
import {
  BASE_SNAPSHOTS, ENGINE_STACK_OVERFLOW, LspRelay, ResidentSession, STACK_LIMIT_NOTE, chooseSnapshots, entryLabel, failureCauseOf, installArtifacts,
  isRawRegionWriting, isStackLimitDiagnostic, libraryView, makeEditorPolicy, removeRawPartial, sweepStaleRegions,
  type FailureCause, type ProgressInfo, type RelayStatus, type ResidentPolicy, type SnapshotEntry, type StatusSink,
} from "../../lib";
// HARDENING #100: the region's three states (complete, absent: gone, unreadable: held now), which the barrel does not export.
import { rawRegionState } from "../../lib/raw-cache";
import { registerImportCompletion } from "./import-completion";
import * as monaco from "monaco-editor";
import { registerSingleDocRefs, type RefsLanguages } from "./editor/single-doc-refs";
import { selfWiden } from "./self-widen";
import { sweepAllowed } from "./stale-sweep";
import { installInfoviewEditorApi, type EditsEditor } from "./editor/infoview-edits";
import { codeFromHash, createPageApi, pageStatusSink, sameDocumentText, sharedLinkFlags, type EditorLike } from "./page-api";
import { normalizeMemoryBytes, parseEditHoldParam, parseMemoryParam } from "../../lib/params";
import { tapRelay } from "./relay-taps";
import { installWidgetSourceCache } from "./widget-source-cache";
import { createTestHatch } from "./test-hatch";
import { createCheckFallback } from "./check-fallback";
import { STAGES, createBootChecklist } from "./boot-checklist";
import { CAPABILITY_BOOT_NOTICE, NETWORK_HALT_LABEL, STALE_NOTICE, bootFailLabel, createStaleWatch, isNetworkCause, isStaleDeath } from "./stale-notice";
import { installFileActions, installShareButton } from "./file-io";
import { MATHLIB_GAPS, coverageHint } from "./mathlib-coverage";
import { installSplitter } from "./splitter";
import { createSearchHint, feedSearchHint } from "./search-hint";
import { installStackLimitNotes, stackLimitLabel } from "./stack-limit-notes";
import {
  CARRY_KEY, CHOICE_KEY, CURATED_NAME, EVICTED_KEY, HERE_KEY, MARK_PREFIX, NO_SWITCH, REFUSED_KEY, REGIONS_KEY, bootCopy, carryRecord, choiceRecord, decideLibrary, evictionReload,
  firstVisitBytes, firstVisitSize, haltedLabel, labelOf, libraryAllowed, othersHolding, parseCarry, parseChoice, parseRegions, provenanceTail,
  refusedLabel, shortReservation, type NoteKind, type Rich,
} from "./library-choice";
import {
  consumeMarkers, createHeavyTab, heldLockNames, keysWithPrefix, readKey, recordRegion, storeOf, tabIdOf, takeKey, underDecideLock, writeKey,
  type HeavyTab,
} from "./library-store";
import { installLibrarySettings, liveText, type LibrarySettings } from "./library-settings";

// The embedder-facing surface (docs/EMBEDDING.md §2), published synchronously
// at module start — before any of the page's own listeners matter — so an
// embedder can feature-detect and call it before boot: `capabilities.editorRpc`
// = the InfoView's editor RPC works natively here (HARDENING #56), so an
// embedder's own bridge for it must stand down. The rest of `globalThis.qed64`
// (relay, ui, artifacts, editor, status()) joins this same object once the
// relay exists; it is internal (docs/EMBEDDING.md §9).
const pageApi = createPageApi({
  editorRpc: true, documents: true, events: true, restart: true, embedMode: true, snapshotRoots: true, postMessage: false,
  // offers: false since D1 (2026-11): the page offers no action; status().offer stays null, acceptOffer() false.
  liveness: true, memory: true, widgetSourceCache: true, offers: false,
});
const qed64Global = ((globalThis as unknown as { qed64?: Record<string, unknown> }).qed64 ??= {});
qed64Global.api = pageApi.api;
// Embed mode (docs/EMBEDDING.md §3): the embedder owns persistence and the
// boot document; it gets up to 5 s from module start to call setDocument.
const EMBED = new URLSearchParams(location.search).get("embed") === "1";
// The library choice's storage (HARDENING #100): none under ?embed=1, where the page reads and writes none of it.
const localStore = EMBED ? null : storeOf(() => window.localStorage);
const sessionStore = EMBED ? null : storeOf(() => window.sessionStorage);
// A boot document in the URL (`#code=`) is CODE: Lean source can define a
// widget module whose JS runs in the same-origin InfoView iframe with no
// click. So it is honoured only from a same-origin parent frame (which could
// script this page anyway) — never from a top-level link, which anyone can
// send (HARDENING #57). A cross-origin frame cannot boot (no isolation).
const FRAMED_SAME_ORIGIN = (() => { try { return window.parent !== window && window.parent.location.origin === location.origin; } catch { return false; } })();
const embedDeadline = new Promise<void>((r) => window.setTimeout(r, EMBED ? 5000 : 0));
window.dispatchEvent(new CustomEvent("qed64:api", { detail: pageApi.api }));
try {
  const parent = window.parent as Window & typeof globalThis;
  if (parent !== window && parent.location.origin === location.origin) {
    parent.dispatchEvent(new parent.CustomEvent("qed64:frame-api", { detail: { api: pageApi.api, frame: window } }));
  }
} catch { /* a cross-origin parent: v1.1 (docs/EMBEDDING.md §5) */ }

const editorEl = document.getElementById("editor")! as HTMLElement;
const infoviewEl = document.getElementById("infoview")! as HTMLElement;
// The InfoView frame's accessible name (UX A1.4): lean4monaco appends a bare <iframe> to #infoview (a new one if the
// InfoView is made again), so each is named as it arrives. aria-label, not title: no native tooltip over the pane.
new MutationObserver(() => {
  for (const f of infoviewEl.querySelectorAll("iframe:not([aria-label])")) f.setAttribute("aria-label", "Lean InfoView");
}).observe(infoviewEl, { childList: true });
const pill = document.getElementById("pill")!;
const ptext = document.getElementById("ptext")!;
const pillEl = document.getElementById("pill")!;
// The stale-page prompt (stale-notice.ts; docs/EMBEDDING.md §7.2 `stale`):
// the site was deployed under this page. The relay heals by itself, so the
// prompt is a standing Reload button beside the pill, never a card over the
// editor; a halt before any session served already gets the failure card's.
const staleWatch = createStaleWatch((d) => {
  console.warn(`[qed64] ${STALE_NOTICE} (${d.message})`);
  const btn = document.createElement("button");
  btn.id = "stalereload";
  btn.type = "button";
  btn.textContent = "Updated — reload";
  btn.title = STALE_NOTICE;
  btn.style.cssText = "margin-left:.6em;padding:.15em .6em;font:inherit;font-size:.9em;cursor:pointer;border-radius:.4em;border:1px solid #4664ee;background:#4664ee;color:#fff";
  btn.onclick = () => window.location.reload();
  pillEl.insertAdjacentElement("afterend", btn);
});
const ptime = document.getElementById("ptime")!;
const examplesEl = document.getElementById("examples")! as HTMLSelectElement;
if (EMBED) examplesEl.style.display = "none";

// ---- Boot overlay: staged first-visit progress with speed and ETA ---------
// The heavy startup (a ~460 MB first-visit download, then the environment
// load) gets a full card over the workspace: a progress bar with real byte
// counts, download speed, a time-left estimate, and a stage checklist — the
// status pill alone reads as "stuck" at this scale. The card stays for the
// WHOLE boot: on a slow link the downloads alone take many minutes, and the
// card is the only place their progress is shown (HARDENING #54). It goes
// when the checker is actionable (`renderStatus`), when the boot fails (it
// turns into the failure card), or by the check fallback below. The visitor
// may hide it sooner ("Show the editor while Lean loads", main(); never a
// timer): the pill keeps the boot's labels, and a failure brings it back.
const bootEl = document.getElementById("boot")!;
const bootCard = document.getElementById("bootcard")!;
const bootBar = document.getElementById("bootbar")!;
const bootFill = document.getElementById("bootfill")!;
const bootLabel = document.getElementById("bootlabel")!;
const bootNums = document.getElementById("bootnums")!;
const bootReload = document.getElementById("bootreload")! as HTMLButtonElement;
const bootShow = document.getElementById("bootshow")! as HTMLButtonElement;
const bootCurated = document.getElementById("bootcurated")! as HTMLButtonElement;
const checklist = createBootChecklist(); // boot-checklist.ts: the active step and its rules
let bootDone = false;
// HARDENING #100: the opt-in entry this load boots (the visitor's choice, decided in main() before the relay), its
// settings UI, this tab's heavy marker and lock, and main()'s hooks: per status (the eviction reload, the halted note,
// the pill's halted and headerRefused labels) and per memory sample (the short-reservation note). All null on a load
// without a library.
let libraryActive: SnapshotEntry | null = null;
let librarySettings: LibrarySettings | null = null;
let heavyTab: HeavyTab | null = null;
/** The pill's headerRefused label under the library (library-choice.ts refusedLabel: it names the library only for a
 * refused session that loads it). */
let libraryRefusedLabel: (() => string | null) | null = null;
let libraryStatus: ((s: RelayStatus) => boolean) | null = null;
let libraryReserved: ((maximumBytes: number) => void) | null = null;
/** The pill's halted label under the library when a file is the cause, its stored copy or another (library-choice.ts
 * haltedLabel). */
let libraryHaltLabel: ((cause: FailureCause | null) => string | null) | null = null;
// Downloads report cumulative bytes; a short moving window gives a stable
// speed and time-left estimate that still tracks real throughput changes.
const speedWindow: Array<{ t: number; loaded: number }> = [];
let speedKey = "";

function renderStages() {
  document.querySelectorAll<HTMLElement>("#bootstages li").forEach((li) => {
    const i = STAGES.indexOf(li.dataset.stage as (typeof STAGES)[number]);
    li.classList.toggle("done", i < checklist.stage);
    li.classList.toggle("active", i === checklist.stage);
  });
}

function fmtMB(n: number) {
  return n >= 1073741824 ? `${(n / 1073741824).toFixed(2)} GB` : `${(n / 1048576) | 0} MB`;
}

function bootProgress(label: string, info?: ProgressInfo) {
  if (bootDone) return;
  const step = checklist.progress(label, info);
  if (step.fresh) speedWindow.length = 0;
  if (step.moved) renderStages();
  bootLabel.textContent = label;
  const { loaded, total, unit } = info ?? {};
  if (unit === "bytes" && typeof loaded === "number" && typeof total === "number" && total > 0) {
    bootBar.classList.remove("busy");
    bootFill.style.width = `${Math.min(100, (loaded / total) * 100).toFixed(1)}%`;
    // Reset the speed window when the byte counter belongs to a new download.
    const key = `${info?.phase}:${total}`;
    if (key !== speedKey) { speedKey = key; speedWindow.length = 0; }
    const now = performance.now();
    speedWindow.push({ t: now, loaded });
    while (speedWindow.length > 2 && now - speedWindow[0].t > 8000) speedWindow.shift();
    let rate = "";
    const first = speedWindow[0];
    if (now - first.t > 1500 && loaded > first.loaded) {
      const bps = ((loaded - first.loaded) / (now - first.t)) * 1000;
      const left = Math.max(0, total - loaded) / bps;
      const eta = left >= 90 ? `~${Math.round(left / 60)} min left` : `~${Math.round(left)} s left`;
      rate = ` · ${(bps / 1048576).toFixed(1)} MB/s · ${eta}`;
    }
    bootNums.textContent = `${fmtMB(loaded)} / ${fmtMB(total)}${rate}`;
  } else if (unit === "modules" && typeof loaded === "number" && typeof total === "number" && total > 0) {
    bootBar.classList.remove("busy");
    bootFill.style.width = `${Math.min(100, (loaded / total) * 100).toFixed(1)}%`;
    bootNums.textContent = `${loaded} / ${total} modules`;
  } else {
    bootBar.classList.add("busy");
    bootNums.textContent = "";
  }
}

// The check fallback (check-fallback.ts): once the relay SERVES, what is left
// is Lean checking the document, and the editor must not stay hidden behind
// the card while it does; the pill keeps the phase and its elapsed time.
// It sees every status renderStatus does (check-fallback.ts decides): armed by
// the first serving status, never earlier; disarmed by a final verdict or a
// deliberate replacement (self-widen, api.restart), whose own
// serve re-arms it; left armed by crash reboots and a halt.
const CHECK_FALLBACK_MS = 30000;
const checkFallback = createCheckFallback(() => bootFinish(), CHECK_FALLBACK_MS);

function bootFinish() {
  if (bootDone) return;
  bootDone = true;
  pageApi.bootFinished();
  checkFallback.cancel();
  checklist.finish();
  renderStages();
  bootEl.classList.add("done");
  window.setTimeout(() => bootEl.remove(), 600);
}

// The first failure with a cause is the one the card keeps: main()'s catch reports the cause, then
// `ui.idle("FAILED: …")` re-enters here without one (HARDENING #74).
let bootFailShown = false;
function bootFail(message: string, cause?: FailureCause) {
  if (bootDone || (bootFailShown && !cause)) return;
  bootFailShown ||= cause !== undefined;
  pageApi.bootFailed(message, cause);
  bootEl.classList.remove("away"); // a card the visitor hid comes back to say so (UX P1.1)
  bootShow.hidden = true;
  bootCard.classList.add("failed");
  bootCard.querySelector("h1")!.textContent = "QED64 could not start";
  // A stale cause (HARDENING #74), a browser that cannot run QED64 (#77) or a cut download (#88) gets words that say
  // what to do; the browser's own stay as the title.
  const label = bootFailLabel(message, cause);
  bootLabel.textContent = label;
  bootLabel.title = message;
  // UX B1.1 (#88): for a browser that cannot run QED64 the card keeps only that advice (index.html `.unsupported`).
  bootCard.classList.toggle("unsupported", label === CAPABILITY_BOOT_NOTICE);
  bootNums.textContent = "";
  bootBar.classList.remove("busy");
  bootReload.hidden = false;
  bootCurated.hidden = libraryActive === null; // HARDENING #100: a Reload would boot the same library again
  // A failed boot drops the share-link gate (HARDENING #77); the fragment stays, so Reload offers it again.
  document.getElementById("sharedlink")?.remove();
}
bootReload.addEventListener("click", () => window.location.reload());
// Never under ?embed=1, where no library boots and the button stays hidden (docs/EMBEDDING.md §3). A switch that cannot
// run (this tab's text or the choice could not be kept) says so on the card, and to a screen reader (no modal is open
// here, so the page's live region speaks), never silently: a second failed click too (announce skips the label
// #pstatus already holds, so liveText makes the repeat new).
if (!EMBED) bootCurated.addEventListener("click", () => {
  if (!reloadForLibrary(() => writeKey(localStore, CHOICE_KEY, null))) { document.getElementById("bootnote")?.replaceChildren(NO_SWITCH); announce(liveText(pstatus?.textContent ?? null, NO_SWITCH)); }
});

// ---- Status pill: spinner + label + elapsed ticker ------------------------
let busySince: number | null = null;
let ticker: number | undefined;
function renderTime() {
  if (busySince === null) {
    ptime.textContent = "";
    return;
  }
  const s = Math.round((performance.now() - busySince) / 1000);
  ptime.textContent = s >= 3 ? (s < 60 ? `· ${s}s` : `· ${(s / 60) | 0}m ${s % 60}s`) : "";
}
// The pill's screen-reader echo (UX A1.3): `#pstatus` (role="status", visually hidden; index.html) hears what the pill
// says at busy and idle, and the page's own notes (a `progress` without `info`). Never the boot's telemetry (a
// `progress` with `info`: every module name of the environment load, every download tick), never `elaborating` (every
// edit flips to it), never the same label twice (the relay repeats `ready` several times a second). Not `#ptext` itself:
// that would announce all three. Silent under ?embed=1: the embedder announces from the status events in its own words.
const pstatus = EMBED ? null : document.getElementById("pstatus");
function announce(label: string): void {
  if (!pstatus || label === PHASE_LABEL.elaborating || pstatus.textContent === label) return;
  pstatus.textContent = label;
}
const ui: StatusSink = {
  busy(label, info) {
    if (busySince === null) busySince = performance.now();
    pill.classList.add("busy");
    pill.classList.remove("stopped");
    ptext.textContent = label;
    ptext.title = label;
    announce(label);
    if (ticker === undefined) ticker = window.setInterval(renderTime, 1000);
    renderTime();
    bootProgress(label, info);
    if (info?.stage) pageApi.bootStep(label, info);
    console.log(`[qed64] ${label}`);
  },
  progress(label, info) {
    ptext.textContent = label;
    ptext.title = label;
    if (!info) announce(label); // the page's own note; the library's progress always carries info (EMBEDDING §7.1)
    bootProgress(label, info);
    if (info?.stage) pageApi.bootStep(label, info);
  },
  idle(label) {
    busySince = null;
    pill.classList.remove("busy");
    pill.classList.toggle("stopped", !/^ready/.test(label)); // the dot is green at ready only (index.html)
    ptext.textContent = label;
    ptext.title = label;
    announce(label);
    renderTime();
    if (/^FAILED|failed — reload|restart failed/.test(label)) bootFail(label);
    else if (/^ready$/.test(label)) bootFinish();
    // A restored buffer can boot straight into an actionable state (a refused
    // import that needs editing) — the workspace must be visible for the user
    // to act, so this dismisses the overlay too (renderStatus also does, by phase).
    else if (label === PHASE_LABEL.headerRefused || label === libraryRefusedLabel?.()) bootFinish();
    console.log(`[qed64] ${label}`);
  },
};

// ---- Status: the relay's datum rendered, nothing regexed -------------------
// The pill is `render(status)` — one enum from the worker (§2.2(e)), no label
// strings to regex over (C10) — plus page facts: widening, wedged, the search
// hint and, at `ready`, the stack-limit count (HARDENING #92), so a lane that
// waits for the pill's ready matches /^ready/. The overlay goes at the first
// phase in which the workspace is actionable: `ready`, or `headerRefused` (a
// restored buffer with a refused import needs editing, so it must be visible).
const PHASE_LABEL: Record<RelayStatus["phase"], string> = {
  booting: "starting Lean",
  starting: "starting the Lean checker",
  elaborating: "elaborating",
  ready: "ready",
  headerRefused: "this import is not available here — check the module name (this playground serves a curated Mathlib)",
  dead: "the checker crashed — restarting (~15 s)",
  halted: "the checker keeps crashing on this content — edit the file to retry",
};
const WEDGED_LABEL = "the checker stopped responding — restarting (~15 s)";
const STACK_PAUSED_LABEL = "paused — Lean ran out of the browser's stack; edit the file to check again";
/** The relay's status as this page consumes it. `lastDeath` is the relay's
 * memory of the death that halted it (`onDied(code, reason, message)`, or
 * the boot rejection), null once a session reaches `ready`; optional here so
 * the page compiles against a relay that does not carry it yet. */
type PageStatus = RelayStatus; // lastDeath is on RelayStatus since the relay contract (2026-09-07)

// GAP 2 (page side): a halt BEFORE any session ever served is a boot that
// never worked — a Memory64 reservation refused, a capability missing, a
// runtime fetch or snapshot pairing failure, a cut download — and gets the
// first-boot failure card with its Reload button. A halt after a session
// served is the crash-loop breaker on the content, explained by the pill and
// the relay's in-document note (UX FILL-A6, HARDENING #88: an out-of-memory
// `#eval` in a restored buffer got "could not start" and a Reload that crashed
// again, because the rule was "before the first ready").
let everServed = false;

// GAP 4: the first library search of each index family in a Lean session builds an index (seconds on the mimalloc
// runtime, HARDENING #93; about a minute before it), and an edit inside the proof meanwhile starts it over; past 3 s
// of elaborating the pill says both (frontend/src/search-hint.ts, HARDENING #88). The hint learns each document version and Lean's progress on it from the relay (feedSearchHint, below), so a
// search counts as run only once Lean has gone past it in a version that names it; it goes down once no cold search is
// on screen.
let docText: () => string = () => "";
const searchHint = createSearchHint();
/** Once a second: puts the hint up, or says it went down (the caller then re-renders the pill from the status). */
function tickSearchHint(): boolean {
  const was = searchHint.shown;
  const hint = searchHint.tick(docText());
  if (hint) ui.progress(hint);
  return was !== null && searchHint.shown === null;
}

// HARDENING #92: Lean's errors in its latest publish that are the engine-stack guard's (the commands under them were not
// checked). At `ready` the pill says how many instead of plain "ready", with QED64's note in its tooltip; the errors
// themselves stay errors and carry the note (stack-limit-notes.ts).
let stackLimited = 0;

// GAP 3: a session that booted light (init only) and whose header now names
// Mathlib is refused by the kernel; the page widens it once (a user restart
// with the umbrella, or the overlay entry whose roots cover the header) and
// says "loading <label>…" while the replacement boots.
let widening: string | null = null;

function renderStatus(s: PageStatus) {
  staleWatch(s);
  if (libraryStatus?.(s)) return; // HARDENING #100: the library's region is gone, and the page reloads into curated
  if (!bootDone) {
    checkFallback.observe(s);
    if (checklist.observe(s)) renderStages(); // a deliberate replacement's first status: back to the runtime step
  }
  if (s.relay === "serving") everServed = true;
  // The memory meter samples on the TRANSITION into ready (HARDENING #76), not
  // on every ready-phase status the relay forwards (several a second).
  if (s.phase === "ready" && !wasReady) sampleMemoryNow?.();
  wasReady = s.phase === "ready";
  searchHint.status(s);
  if (s.phase === "halted") {
    const d = s.lastDeath ?? null;
    // HARDENING #72: a stack pause is not a failed boot, even before the first
    // ready: the editor and the relay's note on the line stay visible.
    if (d?.cause?.code === ENGINE_STACK_OVERFLOW) {
      bootFinish();
      ui.idle(STACK_PAUSED_LABEL);
      return;
    }
    // A boot that never served: the failure card, and the pill says the same
    // words. Not gated on the overlay: once it is gone `bootFail` is a no-op
    // and the pill alone must carry the message.
    if (d && !everServed) {
      ui.idle(`could not start — ${bootFailLabel(d.message || d.reason, d.cause)}`);
      bootFail(d.message || d.reason, d.cause);
      return;
    }
    // The boot works here, so the content (or a reboot's download) stopped
    // the checker (FILL-A6): the editor, the phase's words (the death goes in
    // the tooltip), the relay's note. A stale page's deaths and a dropped
    // connection outrank them, as on the card (stale-notice.ts). Under the
    // library a file's failure, its stored copy or another, says so in a
    // "halted — <reason>" label that agrees with the halted note.
    bootFinish();
    const label = isStaleDeath(d) ? STALE_NOTICE : isNetworkCause(d?.cause) ? NETWORK_HALT_LABEL : libraryHaltLabel?.(d?.cause ?? null) ?? PHASE_LABEL.halted;
    ui.idle(label);
    if (d) ptext.title = `${label}\n(last death: ${d.reason}${d.message ? ` — ${d.message}` : ""})`;
    return;
  }
  if (s.phase !== "booting" && s.phase !== "starting") widening = null;
  // A liveness death (HARDENING #52: the Lean side stopped answering) is not
  // a crash; say what happened while the relay reboots for it (keyed on why
  // THIS reboot happens, not on the sticky lastDeath a later user restart
  // would inherit).
  const wedged = s.relay === "rebooting" && s.rebootReason === "wedged";
  const stackLabel = !widening && !wedged && s.phase === "ready" && stackLimited > 0;
  const label = widening ? `loading ${widening}…` : wedged ? WEDGED_LABEL : s.phase === "elaborating" && searchHint.shown ? searchHint.shown : stackLabel ? stackLimitLabel(stackLimited) : s.phase === "headerRefused" ? libraryRefusedLabel?.() ?? PHASE_LABEL.headerRefused : PHASE_LABEL[s.phase];
  if (s.phase === "booting" || s.phase === "starting" || s.phase === "elaborating" || s.phase === "dead") ui.busy(label);
  else ui.idle(label);
  if (stackLabel) ptext.title = `${label}\n\n${STACK_LIMIT_NOTE}`;
  if (s.phase === "ready" || s.phase === "headerRefused") bootFinish();
}

// ---- Examples -------------------------------------------------------------
const EXAMPLES: Record<string, string> = {
  mathlib: `import Mathlib.Basic.Real.Basic

example (a b c : ℝ) : c * b * a = b * (a * c) := by
  rw [mul_comm c b]
  rw [mul_assoc b c a]
  rw [mul_comm c a]

example (x y : ℝ) (h1 : x < y) (h2 : 0 < x) : x * 2 < y * 2 := by
  linarith

example : False := sorry
`,
  mil: `import MIL.Common
import Mathlib.Basic.Real.Basic

example (a b c : ℝ) : a * (b * c) = b * (a * c) := by
  rw [← mul_assoc]
  rw [mul_comm a]
  rw [mul_assoc]

example (a b c d : ℝ) (hyp : c = b * a - d) (hyp' : d = a * b) : c = 0 := by
  rw [hyp]
  rw [hyp']
  rw [mul_comm]
  rw [sub_self]
`,
  init: `inductive Tree (α : Type) where
  | leaf : Tree α
  | node : Tree α → α → Tree α → Tree α

def Tree.size : Tree α → Nat
  | .leaf => 0
  | .node l _ r => l.size + r.size + 1

def Tree.mirror : Tree α → Tree α
  | .leaf => .leaf
  | .node l x r => .node r.mirror x l.mirror

theorem Tree.mirror_size (t : Tree α) : t.mirror.size = t.size := by
  induction t with
  | leaf => rfl
  | node l x r ihl ihr => simp [mirror, size, ihl, ihr]; omega
`,
};

// ---- The plain page's own controls ------------------------------------------
// Page-only elements start `hidden` in the markup; this one block shows and installs them, and only outside
// ?embed=1 (docs/EMBEDDING.md §3), so an embedder's frame never renders them and none of their listeners exists there.
if (!EMBED) {
  const pageActions = document.getElementById("pageactions")!;
  // "Copy link" (file-io.ts): a link to the editor's text, never this page's own URL (HARDENING #77). Before the
  // editor is mounted there is no text, and the button says "nothing to share".
  installShareButton(document.getElementById("sharebtn") as HTMLButtonElement, () => pageApi.api.getDocument()?.text ?? "");
  // Open… and Download (file-io.ts; HARDENING #89), with Ctrl/Cmd+O and Ctrl/Cmd+S: installed at module start, so the
  // keys never reach the browser's Open File and Save Page As, during the boot either. A file opens as one undoable
  // edit (the #86 rule: setDocument, never setValue); before the editor exists it becomes the boot document or waits.
  // A refusal is said on the button and to the screen reader (#pstatus), not on the pill (render(status)).
  installFileActions({
    getText: () => pageApi.api.getDocument()?.text ?? null,
    setText: (text) => pageApi.api.setDocument(text, { cursor: { lineNumber: 1, column: 1 }, focus: true }),
    announce,
  }, { open: document.getElementById("fileopen") as HTMLButtonElement, save: document.getElementById("filesave") as HTMLButtonElement });
  pageActions.hidden = false;
  // The curated-Mathlib note beside the pill (mathlib-coverage.ts; UX M1.5, HARDENING #89): while Lean reports an
  // unknown name under `import Mathlib` or `import Mathlib.Tactic`, the name may be from an area the umbrella leaves
  // out. Each Lean publish is the whole current set, so the note follows the document; the relay's own notes (origin
  // "qed64") leave it as it is. The pill itself stays render(status), plus page facts (widening, wedged, the search
  // hint and, at ready, the stack-limit count of HARDENING #92): lanes read its /^ready/.
  const coverNote = document.getElementById("mathlibnote")!;
  coverNote.title = `import Mathlib here is ${CURATED_NAME}, a curated part of Mathlib: ${MATHLIB_GAPS}. An "Unknown identifier" for a name from those areas means ${CURATED_NAME} leaves it out.`;
  // Under All of Mathlib (HARDENING #100) no name is a curated gap: no note. With an opt-in library offered, the note
  // opens the library dialog instead of the README (ui review #18, UD5); a modified click still follows the link.
  pageApi.api.on("diagnostics", (d) => { if (d.origin === "lean") coverNote.hidden = libraryActive !== null || !coverageHint(docText(), d.diagnostics); });
  coverNote.addEventListener("click", (ev) => {
    if (!librarySettings?.offered || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    ev.preventDefault();
    librarySettings.open();
  });
  // The splitter between the editor and the InfoView (splitter.ts; UX L1.2, HARDENING #87): installed before Monaco
  // exists, its share is only ever the --split variable. Not in embed mode, where the embedder owns the layout.
  const splitter = document.getElementById("splitter")!;
  installSplitter(document.getElementById("split")!, splitter);
  splitter.hidden = false;
}

async function main() {
  // ?memory=<GiB> (docs/EMBEDDING.md §4): the initial commit of every session;
  // validated before anything is fetched, a refused value fails the boot.
  const memoryBytes = parseMemoryParam(location.search);
  // ?edithold=<n> (§4, §7.8): the edit back-pressure's free-Worker threshold for
  // every session (0 disables the hold); the ResidentHost option is the fact.
  const editHold = parseEditHoldParam(location.search);
  const artifacts = await installArtifacts(ui);
  // Regions of earlier releases (other digests of the served entries) are never read again: free them once per load,
  // off the boot's path (HARDENING #95), with the served, paired index only (stale-sweep.ts).
  const servedIndex = artifacts.snapshots;
  const swept = (gone: string[]) => { if (gone.length) console.info(`[qed64] removed ${gone.length} stale snapshot file(s) of earlier releases: ${gone.join(", ")}`); };
  const sweepOk = sweepAllowed(location.search, servedIndex, artifacts.runtime.buildId);
  // ---- The library choice (HARDENING #100, part 2; library-choice.ts decides, library-store.ts and -settings.ts act) ----
  // Decided once, before the relay exists, only on the plain page's served, paired index: a remembered opt-in library
  // boots only from its stored region (complete, or held now: not gone), with no crash pending and no other tab holding
  // it; otherwise curated and a note.
  const allowed = libraryAllowed(location.search, sweepOk, EMBED);
  const view = libraryView(servedIndex); // every mode: the page API's rule reads optInNames
  let loadNote: NoteKind | null = null;
  let tab = "";
  let entry: SnapshotEntry | null = allowed ? view.offers[0] ?? null : null; // v1 offers at most one
  if (allowed && servedIndex) {
    const regions = parseRegions(readKey(localStore, REGIONS_KEY));
    // The opt-in regions this browser stored go to the sweep too: an entry the index stops serving (the kill switch, a
    // dropped or renamed entry) frees them at this load (PLAN §5; lib/raw-cache.ts sweepStaleRegions' retired).
    void sweepStaleRegions(servedIndex, { retired: Object.keys(regions) }).then(swept);
    try {
      // One load decides at a time in this origin (a restored session starts several tabs together), and a load that
      // boots the library takes its heavy lock before the next one decides, so that one sees it (PLAN §4).
      const out = await underDecideLock(navigator.locks, async () => {
        const choice = parseChoice(readKey(localStore, CHOICE_KEY));
        const here = takeKey(sessionStore, HERE_KEY) === "1"; // "Use it here too" covers this one reload
        const listed = keysWithPrefix(localStore, MARK_PREFIX); // listed before the lock query (library-store.ts consumeMarkers)
        const held = choice || listed.length > 0 ? await heldLockNames(navigator.locks) : null;
        const id = held ? tabIdOf(sessionStore, held) : "";
        const discarded = (document as unknown as { wasDiscarded?: boolean }).wasDiscarded === true; // Chromium's Page Lifecycle; absent in Firefox
        const scan = held ? consumeMarkers(localStore, listed, held, id, discarded) : { crashed: [], live: [] };
        const chosen = choice ? libraryView(servedIndex, choice.name).chosen : null;
        const region = chosen ? await rawRegionState(chosen) : "absent"; // a region held now ("unreadable") is not gone
        const writing = chosen && region === "absent" ? await isRawRegionWriting(chosen) : null;
        const d = decideLibrary({
          allowed, choice, chosen, region, writing, regions, crashed: scan.crashed,
          // A held lock without a marker (a library tab that is hidden, or light) is credited to the chosen entry.
          elsewhere: held ? othersHolding(held, scan.live, id, chosen?.name ?? view.offers[0]?.name ?? null) : [], here,
        });
        if (d.choice !== undefined) writeKey(localStore, CHOICE_KEY, d.choice === null ? null : choiceRecord(d.choice));
        if (d.record && chosen) recordRegion(localStore, chosen.name, d.record);
        const active = chosen && d.active === chosen.name ? chosen : null;
        // Before the next load decides, so it sees this tab's lock; held for the whole load, light sessions included:
        // a session that boots light can widen to the library later without asking, so the gate must stand meanwhile.
        if (active && id && navigator.locks) {
          heavyTab = createHeavyTab({ local: localStore, locks: navigator.locks, tab: id, entry: active });
          await heavyTab.arm(); // at once: the name is this tab's, and tabIdOf gave a fresh id if it was held
          // The marker stands only while the tab is visible (hide, show): a browser discards background tabs, and a
          // normal quit runs these exit events, so neither leaves one. It goes for good at pagehide, in a listener run first
          // (capture): unload() is final, so a session the relay's teardown builds in pagehide writes none. When a tab
          // navigates away, "hidden" comes after pagehide, and in release Firefox 158 it is the removal that works: the
          // pagehide listener stopped at its first localStorage call, with no exception (HARDENING #100).
          window.addEventListener("pagehide", () => heavyTab?.unload(), { capture: true });
          const visibility = (): void => { if (document.visibilityState === "hidden") heavyTab?.hide(); else heavyTab?.show(); };
          document.addEventListener("visibilitychange", visibility, { capture: true });
          visibility();
        }
        if (choice || d.note) console.info(`[qed64] library: ${active ? `${labelOf(active)}, from this browser's storage` : CURATED_NAME}${d.note ? ` (${d.note})` : ""}`);
        return { active, chosen, note: d.note, id };
      });
      libraryActive = out.active; entry = out.chosen ?? entry; loadNote = out.note; tab = out.id;
      // This tab boots the library from its stored region: a refusal its storage gave earlier (one attempt per tab,
      // PLAN §5) no longer holds, so a later dialog never says "nothing was kept" for a region this tab ran.
      if (libraryActive) writeKey(sessionStore, REFUSED_KEY, null);
    } catch (err) { // never the boot's failure (ui review #6): curated, as before the feature
      heavyTab?.release(); heavyTab = null; libraryActive = null; loadNote = null;
      console.warn(`[qed64] the library choice failed, so this load uses ${CURATED_NAME}: ${(err as Error)?.message ?? err}`);
    }
    // Interrupted downloads' partials (lib review #5, ui #13): after the decision, whose writer-lock probe must not see
    // this cleanup's brief hold; a running download keeps its partial (lib/raw-cache.ts removeRawPartial).
    for (const e of view.offers) void removeRawPartial(e);
  } else if (sweepOk) {
    void sweepStaleRegions(servedIndex!).then(swept); // an embed frame, a ?runtime= load: no retired names (HARDENING #95)
  }
  const mathlib = mathlibOf(artifacts.runtime.buildId);
  // The boot card says what this load downloads or loads (lib review #11; REPORT finding 5: "about 460 MB" drifted).
  const curatedNames = allowed && servedIndex ? chooseSnapshots(servedIndex, ["Mathlib"]) : [];
  if (libraryActive) {
    renderBootCopy(bootCopy(libraryActive));
  } else if (allowed && servedIndex) {
    document.getElementById("bootsize")?.replaceChildren(...rich(firstVisitSize(firstVisitBytes(artifacts.runtime, servedIndex, curatedNames))));
  }
  if (allowed && (entry || loadNote)) {
    try {
      librarySettings = installLibrarySettings({
        entry, curated: servedIndex?.snapshots.find((e) => e.name === curatedNames.find((n) => !BASE_SNAPSHOTS.includes(n))) ?? null,
        // This tab's id only while this load holds its heavy lock (armed): a curated load holds none, and a duplicate of a
        // curated tab keeps its id, so its twin's library lock must read as another tab's (Remove refused).
        active: libraryActive !== null, local: localStore, session: sessionStore, locks: navigator.locks, tab: heavyTab?.armed ? tab : "",
        gaps: MATHLIB_GAPS, mathlib, lean: artifacts.runtime.leanVersion || null, announce, reload: reloadForLibrary,
      });
      librarySettings.note(loadNote);
    } catch (err) {
      librarySettings = null;
      console.warn(`[qed64] the library settings could not be installed: ${(err as Error)?.message ?? err}`);
    }
  }
  // Identify the exact compiler in the product bar: Lean version + fork commit visible; the full provenance (the
  // runtime id, the Mathlib) in the tooltip, beside the memory meter's lines (renderBuildTitle).
  {
    const bi = document.getElementById("buildinfo");
    const rt = artifacts.runtime;
    if (bi && rt.leanVersion) {
      const fork = /@([0-9a-f]+)/.exec(rt.sourceRevision ?? "")?.[1];
      bi.textContent = `Lean ${rt.leanVersion} · wasm64${fork ? ` · qed64@${fork.slice(0, 7)}` : ""}`;
      provenance = [
        `Lean ${rt.leanVersion}`,
        rt.sourceRevision ?? "source revision unknown",
        ...(mathlib ? [`Mathlib ${mathlib.tag ? `${mathlib.tag} ` : ""}(${mathlib.commit.slice(0, 7)}), ${libraryActive ? provenanceTail(libraryActive) : `${CURATED_NAME}, a curated part; see README "Which Mathlib"`}`] : []),
        `runtime ${rt.buildId}`,
        "no servers — everything runs in this tab",
      ];
      renderBuildTitle();
    }
  }
  // Crash insurance: the buffer persists locally on every edit, so a killed
  // tab (runaway elaboration can still take the renderer down) costs a
  // reload, not the user's proof. Read BEFORE the relay exists: the initial
  // text is a boot input (§6 amendment 15) — an Init-only document boots
  // light, a Mathlib one boots the umbrella. An embedder's `setDocument`
  // before this point wins; in embed mode (docs/EMBEDDING.md §3.1) the buffer
  // is neither read nor written: `#code=`, else `setDocument` (waited for up
  // to 5 s from module start), else the empty document.
  // `#code=` / `#codez=` (lean4web's spellings) are a boot document only in a
  // same-origin frame (FRAMED_SAME_ORIGIN above), and read ONCE: the fragment
  // is dropped from the URL so a reload does not resurrect stale text. On the
  // top-level plain page the same fragment is a share link: `sharedLinkGate`
  // (end of this module) shows it and opens it only on a click (HARDENING #77).
  let restored: string | null = null;
  let initialText: string;
  const hashCode = FRAMED_SAME_ORIGIN ? codeFromHash(location.hash) : null;
  if (!FRAMED_SAME_ORIGIN && EMBED && codeFromHash(location.hash) !== null) console.warn("[qed64] #code=/#codez= ignored: a boot document in the URL is honoured only from a same-origin embedding frame");
  if (hashCode !== null) {
    try { history.replaceState(history.state, "", `${location.pathname}${location.search}`); } catch { /* sandboxed */ }
  }
  if (hashCode !== null) initialText = hashCode;
  else if (EMBED) initialText = (await pageApi.waitBootDocument(embedDeadline)) ?? "";
  else {
    // A library switch's reload carried this tab's text, once, with its persistence as it was (HARDENING #100): the
    // stored buffer is every tab's, so it may hold another tab's later save, and an opened shared snippet is never in it
    // (lib review #1).
    const carried = parseCarry(takeKey(sessionStore, CARRY_KEY));
    if (carried) { initialText = carried.text; persistBuffer = carried.persist; }
    else {
      try { restored = window.localStorage.getItem("qed64.buffer"); } catch { /* storage unavailable */ }
      initialText = restored ?? EXAMPLES.mathlib;
    }
  }
  // An embedder's setDocument before this point outranks everything.
  const given = pageApi.takeBootDocument();
  if (given !== null) { initialText = given; restored = null; }
  // The editor's boot policy (resident-session.ts); an embedder passes its own.
  // Over the served snapshot index (docs/EMBEDDING.md §8): an overlay whose
  // entries declare `roots` is booted and widened to by itself.
  const indexPolicy = makeEditorPolicy(artifacts.snapshots, libraryActive?.name ?? null); // the visitor's library rides every session the relay builds (HARDENING #100)
  // The commit: an api.restart({initialBytes}) sticks until the next explicit
  // restart (across crash reboots and header changes alike), then ?memory=,
  // then the index policy. The ceiling is the index policy's, kept by the
  // spread: an entry's `maximumBytes` raises it for the sessions that load
  // that entry (HARDENING #99).
  let sessionMemory: number | null = null;
  const policy: ResidentPolicy = {
    ...indexPolicy,
    initialBytesFor: (header, snapshots) => sessionMemory ?? memoryBytes ?? indexPolicy.initialBytesFor!(header, snapshots),
  };
  let relay: LspRelay; // assigned below; the closures here run only from the relay's status sink or a click

  // A name collision under a covered header is explained by the worker's own note (lsp-front-door.js collisionNote);
  // the page offers nothing (D1, 2026-11: "Load exact imports" retired) and never reboots for it (HARDENING #43).

  // GAP 3, the other half of the light boot: a header the kernel refuses for
  // modules one index entry not yet loaded covers widens the session to that
  // entry, once (self-widen.ts; stateless, so a reboot that dropped the entry
  // widens again).
  const widenForRoots = selfWiden(() => relay, artifacts.snapshots, (target) => {
    widening = entryLabel(target);
    ui.busy(`loading ${widening}…`);
    // The replacement's rebooting status (reason "user") disarms the light
    // session's check fallback and rewinds the card's checklist to the runtime
    // step (renderStatus: check-fallback.ts, boot-checklist.ts).
  }, libraryActive?.name ?? null);
  // The session adapter reads the document it will serve: the initial text
  // at first boot (the relay constructs its first session before `relay` is
  // assigned, so the factory sees `undefined`) AND on a reboot that precedes
  // the editor's first didOpen (`lastText` is still "" — `||`, not `??`: a
  // Mathlib document must not boot light there and pay a widen reboot once
  // the didOpen lands), the relay's last full text on every later reboot —
  // a header change between sessions changes the boot inputs with it.
  relay = new LspRelay(
    (opts) => {
      const s = new ResidentSession({ artifacts, ui, policy, headerText: relay?.lastText || initialText, ...(editHold === null ? {} : { editBackPressure: { minFreeWorkers: editHold } }) }, opts ?? {});
      heavyTab?.session(s.snapshots); // HARDENING #100: this tab's marker follows the sessions that load its library; its lock stays
      return s;
    },
    { status: pageStatusSink(() => relay.session.id, widenForRoots, renderStatus, (s) => pageApi.relayStatus(s)) },
    () => new Promise((r) => window.setTimeout(r, 1500)),
  );
  const clientPort: MessagePort = relay.clientPort;
  window.addEventListener("pagehide", () => { relay.unload(); }); // the library's marker has its own listener (above)
  // HARDENING #100: per relay status, under the library. Its region is gone (SNAPSHOT_NOT_CACHED for it, never
  // SNAPSHOT_CACHE_BUSY): reload, at most once per tab; the next load decides again (curated and a note that says why,
  // when the region reads absent then). A breaker halt of a session that loads it: the halt stays, and the note says
  // why (the last death's cause) and offers curated, and Remove where a removal can help (library-choice.ts haltFacts).
  libraryStatus = (s) => {
    const lib = libraryActive;
    if (!lib) return false;
    const cause = s.lastDeath?.cause ?? null;
    const evict = cause !== null && evictionReload(cause, lib, readKey(sessionStore, EVICTED_KEY) !== null); // no storage read per ordinary status
    if (evict && writeKey(sessionStore, EVICTED_KEY, "1") && reloadForLibrary(() => true)) return true;
    const loads = (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true;
    librarySettings?.halted(s.phase === "halted" && loads && cause?.code !== ENGINE_STACK_OVERFLOW, cause);
    return false;
  };
  // A halt of a session that loads the library, caused by a file (its stored copy, gone, busy or damaged, or another):
  // the pill agrees with the halted note, instead of "edit the file to retry".
  libraryHaltLabel = (cause) => {
    const lib = libraryActive;
    return lib && (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true ? haltedLabel(lib, cause) : null;
  };
  // A refused header under the library: the pill says the library is loaded only when the refused session loads it. A
  // session of init alone (an Init-only text, or a header whose modules no root claims) gets words that claim nothing.
  libraryRefusedLabel = () => {
    const lib = libraryActive;
    return lib ? refusedLabel(lib, (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true) : null;
  };
  // HARDENING #100 (REPORT rule 5): the memory meter's reading (E14). A session of the library that the browser reserved
  // less than the entry's ceiling for gets one note per load; #99's console warning says the same in the console.
  libraryReserved = (max) => {
    const lib = libraryActive;
    if (!lib || !shortReservation(max, lib, (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true)) return;
    libraryReserved = null;
    librarySettings?.shortMemory(max);
  };
  // `qed64.status()` is the harness's one oracle (C7): the relay's own datum.
  // `relay.session.lean` is the LeanSession (telemetry: `relay.session.lean.request('telemetry')`).
  Object.assign(qed64Global, {
    artifacts,
    relay,
    ui,
    status: () => relay.status(),
  });
  Object.defineProperty(qed64Global, "editor", { get: () => editor.editor, configurable: true, enumerable: true });
  // The page's taps on the relay (relay-taps.ts): the page API's events, the
  // getWidgetSource cache and the test hatch observe and answer LSP traffic
  // around the relay, never inside it.
  const taps = tapRelay(relay);
  // The note goes on Lean's frames before any observer (the page API's events) sees them: interceptors run before every
  // observer whatever the install order, and the test hatch adds its own interceptor per request, after this one.
  installStackLimitNotes(taps);
  installWidgetSourceCache(taps, () => relay.session.id);
  feedSearchHint(taps, relay, searchHint);
  qed64Global.test = createTestHatch(relay, taps, () => ({
    active: libraryActive?.name ?? null,
    choice: allowed ? parseChoice(readKey(localStore, CHOICE_KEY))?.name ?? null : null,
    offers: allowed ? view.offers.map((e) => e.name) : [],
    note: librarySettings?.facts().note ?? null, loadNote, download: librarySettings?.facts().download ?? null,
  }));
  pageApi.bind({
    relay,
    taps,
    memoryBytes: normalizeMemoryBytes,
    setSessionMemory: (bytes) => { sessionMemory = bytes; },
    editor: () => (editor.editor ?? undefined) as unknown as EditorLike | undefined,
    build: { buildId: artifacts.runtime.buildId, leanVersion: artifacts.runtime.leanVersion, sourceRevision: artifacts.runtime.sourceRevision ?? null, shell: null },
    snapshotNames: artifacts.snapshots?.snapshots.map((e) => e.name) ?? [],
    optInNames: view.optInNames,
    library: libraryActive?.name ?? null, // null under ?embed=1: no library there
  });
  // HARDENING #92: each publish is the document's whole set (the relay's halted note holds no guard error, so a halt
  // counts 0). Lean can publish after its `ready` status, and the worker does not repeat an unchanged status: a changed
  // count re-renders the pill at once (both modes; #pstatus announces the label once, on the plain page only).
  pageApi.api.on("diagnostics", (d) => {
    const n = d.diagnostics.filter(isStackLimitDiagnostic).length;
    if (n === stackLimited) return;
    stackLimited = n;
    const s = relay.status();
    if (s.phase === "ready") renderStatus(s);
  });
  // `request` is LeanSession-private; the meter is a trusted internal peer.
  startMemoryMeter(() => (relay.session as ResidentSession).lean as unknown as Tel);
  window.setInterval(() => { if (tickSearchHint()) renderStatus(relay.status()); }, 1000);

  // The editor starts while the session boots; it reports nothing to the
  // pill or the card — both belong to the boot (downloads, environment
  // load), and a mounted editor is not a working checker: on a slow first
  // visit the editor is up minutes before the checker is (HARDENING #54).
  // The pill turns idle and "ready" only from the relay's status.
  const leanMonaco = new LeanMonaco();
  const editor = new LeanMonacoEditor();
  // The InfoView's applyEdit / insertText / showDocument act on this editor's
  // model (HARDENING #56); installed before the InfoView registers its API.
  // Its Restart File restarts the Lean session (UX parity F1.13; HARDENING #56's F1.13 note).
  installInfoviewEditorApi(() => (editor.editor ?? undefined) as unknown as EditsEditor | undefined, () => { pageApi.api.restart(); });
  // Firefox: Monaco focuses its textarea with element.focus(), which there does not take the keyboard out of a
  // focused child frame, so after any click in the InfoView a click on the editor typed nowhere (UX parity
  // FILL-A1, HARDENING #85; Chromium moves it by itself). Before Monaco's handler (capture phase), focus this window.
  document.addEventListener("mousedown", (e) => {
    if (document.activeElement instanceof HTMLIFrameElement && !(e.target instanceof HTMLIFrameElement)) window.focus();
  }, true);
  leanMonaco.setInfoviewElement(infoviewEl);

  const options: LeanMonacoOptions = {
    // The undocumented-but-load-bearing seam: `websocket` spreads LAST into
    // monaco-editor-wrapper's connection config, so a WorkerDirect override
    // routes the LSP client at our MessagePort instead of a WebSocket.
    websocket: {
      $type: "WorkerDirect",
      worker: { postMessage() {} },
      messagePort: clientPort,
    } as unknown as { url: string },
    // Over lean4monaco's defaults (dist/leanmonaco.js start()). The plain page passes no colour theme: lean4monaco
    // picks Visual Studio Light or Dark from the OS at start, and the listener below follows a change. A ?embed=1
    // frame stays light, as before: it cannot know its embedder's scheme (HARDENING #87).
    vscode: {
      ...(EMBED ? { "workbench.colorTheme": "Visual Studio Light" } : {}),
      "lean4.input.leader": "\\",
      // lean4monaco's own editor font, passed at start: its InfoView iframe copies the editor font only when it is
      // made (and on a theme change), and lean4monaco's later default landed after this page's editor (Menlo goals).
      "editor.fontFamily": "'Noto Color Emoji', 'JuliaMono'",
      // Folding by indentation, computed in the browser: Lean's foldingRange waits for the whole file, so each pause
      // in typing would hold one of the edit coalescer's request slots until the check ends (HARDENING #59, #87).
      "editor.folding": true,
      "editor.foldingStrategy": "indentation",
      // lean4web's InfoView defaults (UX S1.7): the expected type starts collapsed, goals after the first are smaller
      // and dimmed, and a subterm's type opens on a click rather than on hover. Passed at start, so every InfoView
      // panel mounts with them (a panel copies them into its own state; a live change would miss mounted panels).
      // expectedTypeVisibility supersedes lean4web's deprecated `showExpectedType: false` (vscode-lean4's config.js).
      "lean4.infoview.expectedTypeVisibility": "Collapsed by default",
      "lean4.infoview.emphasizeFirstGoal": true,
      "lean4.infoview.showTooltipOnHover": false,
    },
  };
  await leanMonaco.start(options);
  // lean4monaco reads the OS colour scheme once, at start; the plain page follows a change to the other of the same
  // two themes.
  const darkOs = window.matchMedia("(prefers-color-scheme: dark)");
  if (!EMBED) darkOs.addEventListener("change", () => leanMonaco.updateVSCodeOptions({ "workbench.colorTheme": darkOs.matches ? "Visual Studio Dark" : "Visual Studio Light" }));
  registerImportCompletion();
  // Find references and rename for the one document, from the FileWorker's documentHighlight (UX E5.3, E5.4;
  // editor/single-doc-refs.ts, HARDENING #90): the watchdog that answers them natively does not run here.
  registerSingleDocRefs(monaco.languages as unknown as RefsLanguages, {
    request: (method, params, token) => {
      const client = leanMonaco.clientProvider?.getActiveClient();
      return client ? client.sendRequest(method, params, token as monaco.CancellationToken) : Promise.reject(new Error("no Lean client"));
    },
    status: () => pageApi.api.status(),
  });
  // Chrome's form-state restore can reset the picker (and fire `change`)
  // long after load — pin it to the content we actually open.
  examplesEl.value = "mathlib";
  await editor.start(editorEl, "/project/Probe.lean", initialText);
  // "Lean 4: Copy Goal to Comment" in the right-click menu and the F1 palette (UX I3.4). vscode-lean4 registers
  // lean4.infoView.copyToComment, but lean4monaco drops VS Code's menus. trigger() hands an id Monaco does not know to
  // the command service; the InfoView answers with insertText("/-\n<goals>\n-/", "above") (HARDENING #56's wrapper).
  editor.editor?.addAction({
    id: "qed64.copyGoalToComment",
    label: "Lean 4: Copy Goal to Comment",
    contextMenuGroupId: "1_modification",
    contextMenuOrder: 9,
    run: (ed) => ed.trigger("qed64", "lean4.infoView.copyToComment", null),
  });
  docText = () => editor.editor?.getModel()?.getValue() ?? relay.lastText;
  // The autosave listens before editorReady, which applies a file opened during the boot (Open…, Ctrl/Cmd+O; it
  // waited for the editor), so that edit is saved too.
  let saveTimer: number | undefined;
  if (!EMBED) editor.editor?.getModel()?.onDidChangeContent(() => {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => { saveTimer = undefined; saveNow(); }, 400);
  });
  pageApi.editorReady();
  // UX P1.1, P1.15 (HARDENING #88): the visitor may read and type while Lean downloads and loads (a first visit is
  // about a minute on a fast link), or delete a runaway command from the restored buffer instead of waiting for the
  // check fallback. Shown once the editor exists; not after a failure; not in embed mode, where the embedder owns the
  // boot's UI. The card stays the boot's (#54): bootProgress keeps it current, bootFinish removes it.
  if (!EMBED && !bootDone && !bootCard.classList.contains("failed")) {
    bootShow.hidden = false;
    bootShow.addEventListener("click", () => { bootEl.classList.add("away"); editor.editor?.focus(); });
  }
  document.getElementById("sharedlink")?.focus(); // the editor's start took focus from a panel already up
  if (restored && persistBuffer) ui.progress("restored your last buffer"); // not when a shared snippet's Open replaced it (HARDENING #77)
  function saveNow() {
    try {
      const text = editor.editor?.getModel()?.getValue();
      if (typeof text === "string" && persistBuffer) window.localStorage.setItem("qed64.buffer", text);
    } catch { /* quota or private mode — persistence is best-effort */ }
  }
  // Only a save the debounce still owes: with none pending the store already holds the visitor's text, and a first
  // visit has none to keep (flushing then stored the default example as their buffer; HARDENING #77, 2026-10-18).
  if (!EMBED) {
    flushBufferSave = () => { if (saveTimer === undefined) return; window.clearTimeout(saveTimer); saveTimer = undefined; saveNow(); };
    // Leaving inside the debounce lost the last words (a reload 150-300 ms after a keystroke; HARDENING #86): a reload,
    // a closed tab and a tab sent to the background write what it still owes. visibilitychange also covers the mobile
    // and discard cases in which pagehide may not fire; whichever comes second finds nothing owed.
    window.addEventListener("pagehide", () => flushBufferSave?.());
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushBufferSave?.(); });
  }

  // Example switching = a document edit; a header change is resolved
  // in-kernel against the loaded environments (K1), a light session widens
  // itself above, and a halted relay takes the didChange as its re-arm.
  examplesEl.addEventListener("change", () => {
    const src = EXAMPLES[examplesEl.value];
    const model = editor.editor?.getModel();
    if (src && model) {
      // Re-picking the already-loaded example is a no-op: identical text
      // (setDocument's own test) is no edit, so no status would follow and
      // nothing would ever clear the busy label — the pill wedged forever.
      if (sameDocumentText(model, src)) return;
      // One undoable edit (HARDENING #86): model.setValue cleared the undo
      // stack, and the autosave then stored the example over the visitor's
      // work. Ctrl/Cmd+Z now brings it back. The cursor goes to the top, as
      // setValue put it; the focus stays on the menu.
      void pageApi.api.setDocument(src, { cursor: { lineNumber: 1, column: 1 }, focus: false });
      // During the boot the card and the pill keep the boot's own progress
      // (the edit waits for the checker); "checking" would jump the card's
      // checklist past a download that is still running.
      if (bootDone) ui.busy("checking the example");
    }
  });
}

/** Honest memory line: the wasm heap is the page's biggest single block and
 * the only one we can measure; Chromium's compiled-code space and the
 * browser's own overhead sit on top (documented in the tooltip). Warn as the
 * heap nears its cap — growth past it is a recoverable worker abort, but the
 * OS may kill the whole tab first when other heavy tabs crowd the machine. */
type Tel = { request(type: string, payload: Record<string, unknown>): Promise<unknown> };
// The memory meter's sampler, also run when the relay enters `ready` (HARDENING
// #76): the interval alone left `status().memory` null until its first tick,
// 12 s in, which a runtime that is ready in 3 s exposed.
let sampleMemoryNow: (() => void) | null = null;
let wasReady = false;
// The version tooltip (#buildinfo's title) has two writers, main()'s provenance and the memory meter's heap reading,
// and one composer, so each keeps the other's lines (UX F1.11, HARDENING #89: the meter's first sample, at ready,
// replaced the whole title, so the provenance showed only during the boot).
declare const __QED64_MATHLIB__: { commit: string; tag: string | null } | null;
declare const __QED64_BUILD_ID__: string;
/** The Mathlib the served environment is built from (frontend/vite.config.ts, from the toolchain record), or null. Only for
 * the runtime this page was built with: a page restored from a cache after an import boots the new release (docs/DEPLOY.md
 * "Old shells"), whose Mathlib it does not know. */
const mathlibOf = (buildId: string) => (buildId === __QED64_BUILD_ID__ ? __QED64_MATHLIB__ : null);
let provenance: string[] = [];
let heapLines: string[] = [];
function renderBuildTitle(): void {
  const el = document.getElementById("buildinfo");
  if (el) el.title = [...provenance, ...(provenance.length > 0 && heapLines.length > 0 ? [""] : []), ...heapLines].join("\n");
}
function startMemoryMeter(getSession: () => Tel | null) {
  const el = document.getElementById("buildinfo");
  if (!el) return;
  const base = el.textContent ?? "";
  let warned = false;
  const gib = (n: number) => (n / 1073741824).toFixed(1);
  const sample = () => {
    const session = getSession();
    if (!session) return;
    void Promise.race([
      session.request("telemetry", {}),
      new Promise((r) => window.setTimeout(() => r(null), 800)),
    ]).then((t) => {
      const mem = (t as { memory?: { currentBytes?: number; maximumBytes?: number; regionBytes?: number } } | null)?.memory;
      if (!mem?.currentBytes || !mem.maximumBytes) return;
      pageApi.memory(mem.currentBytes, mem.maximumBytes);
      libraryReserved?.(mem.maximumBytes); // HARDENING #100: the short-reservation note (main() sets it under the library)
      const frac = mem.currentBytes / mem.maximumBytes;
      el.textContent = `${base} · heap ${gib(mem.currentBytes)}/${gib(mem.maximumBytes)} GiB`;
      el.style.color = frac >= 0.95 ? "#e06c75" : frac >= 0.85 ? "#e2a63d" : "";
      heapLines = [
        `Lean wasm heap: ${gib(mem.currentBytes)} of ${gib(mem.maximumBytes)} GiB cap`,
        `· environment snapshot regions inside the heap: ${gib(mem.regionBytes ?? 0)} GiB`,
        `The browser adds compiled-code and UI overhead on top of this heap;`,
        `near the cap, heavy edits can abort the checker (it restarts itself).`,
      ];
      renderBuildTitle();
      if (frac >= 0.85 && !warned) {
        warned = true;
        console.warn(`[qed64] wasm heap at ${(frac * 100) | 0}% of its ${gib(mem.maximumBytes)} GiB cap — heavy elaboration may restart the checker`);
      }
      if (frac < 0.8) warned = false;
    }, () => { /* the session was disposed or died mid-request (a restart at ready): nothing to show */ });
  };
  sampleMemoryNow = sample;
  window.setInterval(sample, 12000);
}

// ---- The library choice's page helpers (HARDENING #100) --------------------
/** HARDENING #100: the boot card's rich copy (bold parts as <b>), as textContent: never markup. */
function rich(parts: Rich): Node[] {
  return parts.map((p) => { if (typeof p === "string") return document.createTextNode(p); const b = document.createElement("b"); b.textContent = p.b; return b; });
}
function renderBootCopy(c: { heading: string; note: Rich }): void {
  bootCard.querySelector("h1")!.textContent = c.heading;
  document.getElementById("bootnote")!.replaceChildren(...rich(c.note));
}
/** A library switch is a reload (HARDENING #100; PLAN §2: "Switch now" saves their text). This tab's text rides in its
 * CARRY_KEY with its persistence, read once by the next load: `qed64.buffer` is shared by every tab, so another tab's
 * later save would win, and an opened shared snippet (HARDENING #77) is not in it at all (lib review #1). Then the save
 * the debounce still owes (the fallback where sessionStorage is blocked), `store()`'s writes, the reload. False, and
 * nothing reloads, when a write fails (site data blocked) or a snippet has no editor to read it from yet.
 * `persistBuffer` and `flushBufferSave` are the share-link gate's, below; this runs only after the module ran. */
function reloadForLibrary(store: () => boolean): boolean {
  flushBufferSave?.();
  const text = pageApi.api.getDocument()?.text;
  const carried = typeof text === "string" && writeKey(sessionStore, CARRY_KEY, carryRecord(text, persistBuffer));
  if (!carried && !persistBuffer) return false; // a snippet the page does not save: nothing would keep it
  if (!store()) { writeKey(sessionStore, CARRY_KEY, null); return false; } // no stale carry for a later manual reload
  window.location.reload();
  return true;
}

// ---- Share links on the plain page: the consent gate (HARDENING #77) -------
// A top-level `#code=` / `#codez=` link (lean4web's spellings; the Zulip bot's
// links) is not the boot document: a Lean file can carry a widget module whose
// JS runs in the same-origin InfoView with no click. So the page boots as it
// would without the fragment, and a panel shows the decoded text instead. Open
// hands the text to the page API (it queues until the editor is ready) and
// turns this load's persistence off, so the visitor's own saved buffer is never
// overwritten by a snippet somebody sent them; Dismiss only drops the fragment.
// Built with createElement/textContent: the snippet is never markup. A page
// without such a fragment builds no panel until one arrives (`hashchange`).
let persistBuffer = true;
// main() installs this once the editor persists: Open flushes the visitor's own pending edit before turning persistence off.
let flushBufferSave: (() => void) | null = null;
function sharedLinkGate(text: string): void {
  document.getElementById("sharedlink")?.remove(); // one panel: a newer link replaces it
  const PREVIEW_LINES = 12;
  const lines = text.split("\n");
  const lineCount = text.endsWith("\n") ? lines.length - 1 : lines.length;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, id: string, content?: string): HTMLElementTagNameMap[K] => {
    const e = document.createElement(tag);
    e.id = id;
    if (content !== undefined) e.textContent = content;
    return e;
  };
  const button = (id: string, label: string, onClick: () => void): HTMLButtonElement => {
    const b = el("button", id, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };
  const panel = el("div", "sharedlink");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-labelledby", "sharedlink-title");
  const pre = el("pre", "sharedlink-text", lines.slice(0, PREVIEW_LINES).join("\n"));
  const close = () => {
    panel.remove();
    try { history.replaceState(history.state, "", `${location.pathname}${location.search}`); } catch { /* sandboxed */ }
  };
  panel.append(
    el("h2", "sharedlink-title", "This link carries Lean code"),
    el("p", "sharedlink-size", `${lineCount} lines, ${text.length} characters`),
    pre,
  );
  if (lineCount > PREVIEW_LINES) {
    const more = button("sharedlink-more", `show all ${lineCount} lines`, () => { pre.textContent = text; more.remove(); });
    panel.append(more);
  }
  panel.append(el("p", "sharedlink-note", "Opening it runs Lean on it in your browser, as any text you type would."));
  if (sharedLinkFlags(text).length > 0) {
    panel.append(el("p", "sharedlink-flag", "This snippet contains code that runs when checked (evaluation or widgets): open it only if you trust the sender."));
  }
  const actions = el("div", "sharedlink-actions");
  actions.append(
    button("sharedlink-open", "Open in editor", () => {
      close();
      flushBufferSave?.();
      persistBuffer = false;
      void pageApi.api.setDocument(text).catch((e: unknown) => console.warn("[qed64] shared snippet not opened:", e));
      ui.progress("shared snippet opened; your saved buffer is untouched");
    }),
    button("sharedlink-dismiss", "Dismiss", close),
  );
  panel.append(actions);
  document.body.append(panel);
  // Focus the panel (not Open: no accidental Enter), so Tab reaches its buttons; the editor keeps Tab for itself.
  panel.tabIndex = -1;
  panel.focus();
}
if (!FRAMED_SAME_ORIGIN && !EMBED) {
  const shared = codeFromHash(location.hash);
  if (shared) sharedLinkGate(shared); // an empty document is nothing to open
  // A link pasted into a tab already on QED64 changes only the fragment: the browser does not reload, so the
  // panel follows the fragment (HARDENING #77). Not after a failed boot: nothing could open it.
  window.addEventListener("hashchange", () => {
    const next = codeFromHash(location.hash);
    if (next && (bootDone || !bootCard.classList.contains("failed"))) sharedLinkGate(next); // a failed boot that recovered counts as up
  });
}

void main().catch((err) => {
  bootFail(`${(err as Error)?.message ?? err}`, failureCauseOf(err, { stage: "failed" }));
  ui.idle(`FAILED: ${(err as Error)?.message ?? err}`);
  console.error(err);
});
