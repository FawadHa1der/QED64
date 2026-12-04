// The census behind OPT_IN_PAGE (frontend/src/library-choice.ts; HARDENING #100, part 2): the adopt step and
// tests/unit/served-index.test.ts serve an opt-in entry only while this constant is 1 or more, and this file fails
// unless every page rule it certifies exists (R1-R13, named where OPT_IN_PAGE is declared). Each case is small: the
// pure rules are run, and main.ts (not unit-loadable: it starts the page) is read as source, as page-look.test.ts
// reads it. The rules are tested in depth by library-choice.test.ts, library-store.test.ts and page-api.test.ts, and
// on a real page by tests/adversarial/library-settings.mjs.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as embed from "../../lib/index";
import {
  OPT_IN_PAGE, bootCopy, decideLibrary, dialogModel, downloadLabel, evictionReload, libraryAllowed, markerVerdict, noteActions, noteText, refusedLabel,
  shortReservation, shortSize, type LoadFacts, type NoteKind,
} from "../../frontend/src/library-choice";
import { consumeMarkers, createHeavyTab, storeOf, type Locks } from "../../frontend/src/library-store";
import { createPageApi, type Capabilities, type RelayLike } from "../../frontend/src/page-api";
import type { RelayTaps } from "../../frontend/src/relay-taps";

const root = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const main = read("frontend/src/main.ts");
const choiceSrc = read("frontend/src/library-choice.ts");
const settingsSrc = read("frontend/src/library-settings.ts");
const GiB = 1073741824;
const D = "sha256:" + "f7".repeat(32);
const FULL = { name: "full", digest: D, bytes: 2156246605, transfer: 663539796, label: "All of Mathlib (experimental)", initialBytes: 3758096384, maximumBytes: 8589934592 };
const BASE: LoadFacts = { allowed: true, choice: { name: "full", crashed: false }, chosen: FULL, region: "complete", writing: null, regions: {}, crashed: [], elsewhere: [], here: false };
const acts = (kind: NoteKind) => noteActions(kind, FULL).map((a) => a.act);
/** A hook main() assigns: its lines, from the one that starts it to its closing `};` (empty when it is gone). */
function hook(start: string): string {
  const lines = main.split("\n");
  const from = lines.findIndex((l) => l.trim() === start);
  if (from < 0) return "";
  const to = lines.findIndex((l, i) => i > from && l.trim() === "};");
  return lines.slice(from, to + 1).join("\n");
}

/** Every .ts file under frontend/src. */
function pageSources(dir = path.join(root, "frontend/src")): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? pageSources(p) : e.name.endsWith(".ts") ? [p] : [];
  });
}

describe("OPT_IN_PAGE: every page rule of HARDENING #100 exists", () => {
  it("the gate: OPT_IN_PAGE is 1, in an import-free file of erasable TypeScript (the adopt step imports it with Node)", () => {
    expect(OPT_IN_PAGE).toBe(1);
    expect(choiceSrc).toMatch(/^export const OPT_IN_PAGE = 1;$/m);
    expect(choiceSrc).not.toMatch(/^\s*import\b/m);
    expect(choiceSrc).not.toMatch(/^\s*(export\s+)?(declare\s+)?(const\s+)?(enum|namespace)\s+[A-Za-z_]\w*\s*\{/m);
  });

  it("R1 where: only on the plain page's served, paired index; never under ?embed=1", () => {
    expect(decideLibrary({ ...BASE, allowed: false }).active).toBeNull();
    expect(libraryAllowed("?runtime=x", true, false)).toBe(false);
    expect(main).toContain("libraryAllowed(location.search, sweepOk, EMBED)");
    expect(main).toContain("bootCurated.hidden = libraryActive === null;");
    expect(main).toContain("if (!EMBED) bootCurated.addEventListener(");
  });

  it("R2 the served index: sessions get the served artifacts; the policy and the widen get the choice", () => {
    expect(main).toContain("makeEditorPolicy(artifacts.snapshots, libraryActive?.name ?? null)");
    expect(main).toContain("}, libraryActive?.name ?? null);");
    expect(main).toContain("new ResidentSession({ artifacts, ui, policy,");
    expect(read("frontend/src/self-widen.ts")).toContain("BASE_SNAPSHOTS, choice)");
  });

  it("R3 the load decision: a stored region only, gone apart from held; another tab's run keeps the choice; one load at a time", () => {
    expect(decideLibrary({ ...BASE, region: "absent" }).active).toBeNull();
    expect(decideLibrary({ ...BASE, region: null }).active).toBeNull();
    expect(decideLibrary(BASE).active).toBe("full");
    expect(decideLibrary({ ...BASE, region: "absent", elsewhere: ["full"] }).choice).toBeUndefined();
    // A region held now is not gone: never forgotten, and left to the session's worker.
    expect(decideLibrary({ ...BASE, region: "unreadable" }).active).toBe("full");
    expect(decideLibrary({ ...BASE, region: "unreadable", elsewhere: ["full"] }).note).toBe("otherTab");
    // main.ts and the dialog read the three states (lib/raw-cache.ts rawRegionState), never isRawCached's boolean, which
    // reads a held region as not stored: the note and the dialog agree.
    expect(main).toContain("await rawRegionState(chosen)");
    expect(main).not.toMatch(/await isRawCached\(chosen\)/);
    expect(settingsSrc).toContain("const region = await rawRegionState(e!);");
    expect(settingsSrc).not.toMatch(/\bisRawCached\b/);
    expect(main).toContain("await underDecideLock(navigator.locks,");
    // A held lock without a marker (a library tab that is hidden, or light) is credited to the chosen entry, not to the
    // first offered one (two choosable opt-in entries).
    expect(main).toContain("othersHolding(held, scan.live, id, chosen?.name ?? view.offers[0]?.name ?? null)");
  });

  it("R4 clicks: one prefetchRaw call in frontend/src, with optIn, behind a label that names the size; a running download asks before unload", () => {
    const calls: Array<{ file: string; line: number }> = [];
    for (const file of pageSources()) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((l, i) => {
        const t = l.trim();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (/\bprefetchRaw\(/.test(l)) calls.push({ file: path.relative(root, file), line: i });
      });
    }
    expect(calls.map((c) => c.file)).toEqual(["frontend/src/library-settings.ts"]);
    const lines = settingsSrc.split("\n");
    const at = calls[0]!.line;
    expect(lines.slice(at, at + 4).join("\n")).toContain("optIn: true");
    expect(main).not.toContain("prefetchRaw");
    expect(downloadLabel(FULL)).toContain(shortSize(FULL.transfer));
    expect(settingsSrc).toContain('window.addEventListener("beforeunload", keepOpen)');
    expect(settingsSrc).toContain('window.removeEventListener("beforeunload", keepOpen)');
  });

  it("R5 carry: every switch reload carries this tab's text, then stores, then reloads; a failed store leaves no carry", () => {
    expect(main).toContain("writeKey(sessionStore, CARRY_KEY, carryRecord(text, persistBuffer))");
    expect(main).toContain("takeKey(sessionStore, CARRY_KEY)");
    const lines = main.split("\n");
    const from = lines.findIndex((l) => l.startsWith("function reloadForLibrary("));
    expect(from).toBeGreaterThan(0);
    const to = lines.findIndex((l, i) => i > from && l === "}");
    const body = lines.slice(from, to + 1).join("\n");
    const carry = body.indexOf("writeKey(sessionStore, CARRY_KEY, carryRecord(");
    const store = body.indexOf("store()");
    const reload = body.indexOf("window.location.reload()");
    expect(carry).toBeGreaterThan(0);
    expect(store).toBeGreaterThan(carry);
    expect(reload).toBeGreaterThan(store);
    const failed = lines.slice(from, to + 1).find((l) => l.includes("if (!store())"));
    expect(failed).toContain("writeKey(sessionStore, CARRY_KEY, null)");
    // A switch that cannot run says so, never silently: the failed boot card's button writes NO_SWITCH into #bootnote,
    // and every reload of the settings goes through reloadOrSay, which shows it in the dialog's notice.
    const cardFrom = lines.findIndex((l) => l.startsWith("if (!EMBED) bootCurated.addEventListener("));
    expect(cardFrom).toBeGreaterThan(0);
    const card = lines.slice(cardFrom, lines.findIndex((l, i) => i > cardFrom && l === "});") + 1).join("\n");
    expect(card).toContain("if (!reloadForLibrary(");
    expect(card).toContain('document.getElementById("bootnote")?.replaceChildren(NO_SWITCH)');
    // And to a screen reader (no modal is open on the boot card), a second failed click too: announce skips the label
    // #pstatus already holds, so liveText (library-settings.test.ts) makes the repeat new.
    expect(card).toContain("announce(liveText(pstatus?.textContent ?? null, NO_SWITCH))");
    expect(main).toMatch(/^import \{[^}]*\bliveText\b[^}]*\} from "\.\/library-settings";$/m); // that one, not a copy
    expect(main).not.toMatch(/\b(const|let|var|function)\s+liveText\b/);
    const settingsLines = settingsSrc.split("\n");
    const sayFrom = settingsLines.findIndex((l) => l.startsWith("  function reloadOrSay("));
    expect(sayFrom).toBeGreaterThan(0);
    const say = settingsLines.slice(sayFrom, settingsLines.findIndex((l, i) => i > sayFrom && l === "  }") + 1).join("\n");
    expect(say).toContain("if (host.reload(store)) return;");
    expect(say).toContain("message = NO_SWITCH;");
    expect(say).toContain("void open();");
    expect(settingsSrc.match(/\bhost\.reload\(/g)).toHaveLength(1);
  });

  it("R6/R7 tabs and crashes: another tab's hold gates, a crash keeps the choice, this tab's own reload after a discard is no crash; only otherTab consents (and a finished download's note while another tab holds the library)", async () => {
    expect(decideLibrary({ ...BASE, elsewhere: ["full"] }).note).toBe("otherTab");
    const crash = decideLibrary({ ...BASE, crashed: ["full"] });
    expect([crash.note, crash.choice]).toEqual(["crashed", { name: "full", crashed: true }]);
    expect(markerVerdict({ tab: "tab-mine1", name: "full", digest: D }, [], "tab-mine1", true)).toBe("discarded");
    expect(main).toContain("takeKey(sessionStore, HERE_KEY)");
    expect(main).toContain("await heavyTab.arm()");
    const kinds: NoteKind[] = ["notStored", "updated", "withdrawn", "noStorage", "crashed", "otherTab", "downloadingElsewhere", "downloaded", "halted", "shortMemory"];
    expect(kinds.filter((k) => acts(k).includes("here"))).toEqual(["otherTab"]);
    // The heavy lock lasts the whole load: a light session (an import-free text) keeps it, so a tab that widens to the
    // library later never skips the gate; only the marker follows the sessions (library-store.test.ts 5 and 8). The
    // relay's sessions never take it; a decision that failed releases it.
    const held = new Set<string>(), marks = new Map<string, string>(), requests: string[] = [];
    const locks = {
      request: (name: string, cb: () => unknown) => { requests.push(name); held.add(name); return Promise.resolve(cb()).finally(() => held.delete(name)); },
      query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
    } as unknown as Locks;
    const local = storeOf(() => ({ getItem: (k: string) => marks.get(k) ?? null, setItem: (k: string, v: string) => { marks.set(k, v); }, removeItem: (k: string) => { marks.delete(k); }, key: () => null, length: 0 }));
    const tab = createHeavyTab({ local, locks, tab: "tab-mine1", entry: { name: "full", digest: D } });
    await tab.arm();
    tab.session(["init"]);
    await new Promise((r) => setTimeout(r, 0)); // a released lock would be gone by now
    expect([held.has("qed64-heavy:tab-mine1"), marks.has("qed64.heavy.tab-mine1")]).toEqual([true, false]);
    tab.session(["init", "full"]);
    expect(marks.get("qed64.heavy.tab-mine1")).toBe(JSON.stringify({ name: "full", digest: D }));
    expect(requests).toEqual(["qed64-heavy:tab-mine1"]);
    expect(main).toContain("heavyTab?.session(s.snapshots);");
    expect(main).toContain("heavyTab?.release();");
    // The marker's own pagehide listener, registered by the decision that armed it, runs first (capture); and the marker
    // stands only while the tab is visible (hide/show on visibilitychange, applied at once): the hidden-time removal is
    // the one release Firefox keeps when a tab navigates away, and a browser discards only hidden tabs.
    expect(main).toContain('window.addEventListener("pagehide", () => heavyTab?.unload(), { capture: true });');
    expect(main).not.toMatch(/relay\.unload\(\);\s*heavyTab\?\.unload\(\)/);
    expect(main).toContain('const visibility = (): void => { if (document.visibilityState === "hidden") heavyTab?.hide(); else heavyTab?.show(); };');
    expect(main).toContain('document.addEventListener("visibilitychange", visibility, { capture: true });');
    expect(main).toMatch(/document\.addEventListener\("visibilitychange", visibility, \{ capture: true \}\);\n\s*visibility\(\);/);
    // The settings get this tab's id only while this load holds its heavy lock (its heavy tab armed): a duplicate of a
    // curated tab keeps its id (a curated load takes no lock), so its twin's library lock must read as another tab's
    // (library-settings.test.ts walks it); a library load whose lock request was refused holds none either.
    expect(main).toContain('tab: heavyTab?.armed ? tab : ""');
  });

  it("R7 the discard signal: main.ts reads document.wasDiscarded === true; a tab's own marker without it is a crash, with it not", () => {
    // Chromium sets wasDiscarded on the reload after a discard; Firefox has no such property. Anything looser (`!== false`,
    // `"wasDiscarded" in document`) would excuse a tab that died running the library and was reloaded in place.
    const line = main.split("\n").find((l) => /\bconst discarded = /.test(l)) ?? "";
    expect(line).toMatch(/^\s*const discarded = \(document as unknown as \{ wasDiscarded\?: boolean \}\)\.wasDiscarded === true;/);
    expect(main).toContain("consumeMarkers(localStore, listed, held, id, discarded)");
    // This tab's own unheld marker, read as main.ts's decision reads it.
    const own = "tab-mine1", key = `qed64.heavy.${own}`;
    const decide = (discarded: boolean) => {
      const marks = new Map([[key, JSON.stringify({ name: "full", digest: D })]]);
      const local = storeOf(() => ({ getItem: (k: string) => marks.get(k) ?? null, setItem: (k: string, v: string) => { marks.set(k, v); }, removeItem: (k: string) => { marks.delete(k); }, key: (i: number) => [...marks.keys()][i] ?? null, get length() { return marks.size; } }));
      const scan = consumeMarkers(local, [key], [], own, discarded);
      return { d: decideLibrary({ ...BASE, crashed: scan.crashed }), left: marks.size };
    };
    const crashed = decide(false); // a tab that died running the library, reloaded in place (no discard)
    expect([crashed.d.active, crashed.d.note, crashed.d.choice, crashed.left]).toEqual([null, "crashed", { name: "full", crashed: true }, 0]);
    const discarded = decide(true); // this tab's own reload after a discard
    expect([discarded.d.active, discarded.d.note, discarded.left]).toEqual(["full", null, 0]);
  });

  it("R8 gone: SNAPSHOT_NOT_CACHED reloads once per tab, SNAPSHOT_CACHE_BUSY never; the literals are lib/failure.ts's", () => {
    expect(evictionReload({ code: "SNAPSHOT_CACHE_BUSY", subject: "full" }, FULL, false)).toBe(false);
    expect(evictionReload({ code: "SNAPSHOT_NOT_CACHED", subject: "full" }, FULL, true)).toBe(false);
    // main.ts's bound: `done` is whether this tab's sessionStorage holds the key its eviction writes before it reloads
    // (the page lane's `evicted` checks a second eviction in the same tab).
    expect(main).toContain("evictionReload(cause, lib, readKey(sessionStore, EVICTED_KEY) !== null)");
    expect(main).toContain('if (evict && writeKey(sessionStore, EVICTED_KEY, "1") && reloadForLibrary(() => true)) return true;');
    expect(choiceSrc).toContain(`"${embed.SNAPSHOT_NOT_CACHED}"`);
    expect(choiceSrc).toContain(`"${embed.SNAPSHOT_CACHE_BUSY}"`);
    expect(embed.SNAPSHOT_NOT_CACHED).toBe("SNAPSHOT_NOT_CACHED");
    expect(embed.SNAPSHOT_CACHE_BUSY).toBe("SNAPSHOT_CACHE_BUSY");
  });

  it("R9 halt: the halted note says why and offers curated, plus Remove only where a removal can help", () => {
    expect(acts("halted")).toEqual(["curated", "remove"]);
    expect(noteText("halted", FULL, { cause: { kind: "corrupt", subject: "full" } })).toContain("remove it");
    expect(main).toContain("librarySettings?.halted(");
    // The pill agrees with the note when a file is the cause (library-choice.ts haltedLabel), and only for a halted
    // session that loads the library: the hook exists, renderStatus asks it, and its test is not dropped or inverted.
    expect(main).toContain("libraryHaltLabel?.(d?.cause ?? null) ?? PHASE_LABEL.halted");
    expect(hook("libraryHaltLabel = (cause) => {")).toContain("return lib && (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true ? haltedLabel(lib, cause) : null;");
    // The causes as lib/failure.ts makes them. A stale page and a dropped connection are not the library's: their words
    // agree with the pill's, and Remove, which would throw a good copy away, is not offered; nor for a busy copy.
    const halt = (cause: embed.FailureCause | null) => ({ acts: noteActions("halted", FULL, { cause }).map((a) => a.act), text: noteText("halted", FULL, { cause }) });
    const stale = halt(embed.failureCauseOf(Object.assign(new Error("a deploy mixed versions"), { code: "WORKER_DEP_MISMATCH" })));
    expect(stale.acts).toEqual(["curated"]);
    expect(stale.text).toContain("QED64 was updated while this page was open");
    for (const cause of [embed.failureCauseOf(new Error("Failed to fetch")), embed.deathCause("crash", "", { beforeHello: true })]) {
      expect(cause?.kind === "network" || cause?.code === embed.WORKER_SCRIPT_LOAD_FAILED).toBe(true);
      expect(halt(cause).acts).toEqual(["curated"]);
      expect(halt(cause).text).toContain("check your connection");
    }
    const at = { stage: "snapshot" as const, subject: "full" };
    expect(halt(embed.failureCauseOf(Object.assign(new Error("busy"), { code: embed.SNAPSHOT_CACHE_BUSY }), at)).acts).toEqual(["curated"]);
    // Gone: nothing to remove, and "Start with Mathlib Essentials" does the rest.
    expect(halt(embed.failureCauseOf(Object.assign(new Error("gone"), { code: embed.SNAPSHOT_NOT_CACHED }), at)).acts).toEqual(["curated"]);
    expect(halt(embed.failureCauseOf(new Error("SHA-256 verification failed"), at)).acts).toEqual(["curated", "remove"]);
    // A damaged file that is not the library's stored copy: no Remove, and no blame on the copy.
    const init = halt(embed.failureCauseOf(new Error("SHA-256 verification failed"), { stage: "snapshot", subject: "init" }));
    expect(init.acts).toEqual(["curated"]);
    expect(init.text).not.toContain("stored copy");
    // The literals library-choice.ts compares with (it imports nothing) are lib/failure.ts's.
    expect(choiceSrc).toContain(`"${embed.WORKER_SCRIPT_LOAD_FAILED}"`);
    const kinds: embed.FailureKind[] = ["corrupt", "stale", "network"];
    for (const k of kinds) expect(choiceSrc).toContain(`cause?.kind === "${k}"`);
  });

  it("R10 storage: the record feeds the sweep, partials go at each load and after a cancel, refusals disable", () => {
    expect(main).toContain("sweepStaleRegions(servedIndex, { retired: Object.keys(regions) })");
    expect(main).toContain("void removeRawPartial(e)");
    expect(settingsSrc).toContain("void removeRawPartial(e)");
    // A load that boots the library clears this tab's refusal: a later dialog never says "nothing was kept" for it.
    const decided = main.indexOf("libraryActive = out.active;");
    expect(decided).toBeGreaterThan(0);
    expect(main.slice(decided, main.indexOf("} catch (err) {", decided))).toContain("if (libraryActive) writeKey(sessionStore, REFUSED_KEY, null);");
    const dialog = (state: Parameters<typeof dialogModel>[0]["state"]) => dialogModel({ entry: FULL, curated: null, state, choiceStored: false, gaps: "G", mathlib: null, message: null });
    expect(dialog({ kind: "refused" }).download?.disabled).toBe(true);
    expect(dialog({ kind: "stored", crashed: false, heldElsewhere: true }).remove?.disabled).toBe(true);
  });

  it("R11 words: under the library the refused label and the boot card name it", () => {
    expect(refusedLabel(FULL)).toContain("All of Mathlib");
    expect(bootCopy(FULL).heading).toContain("All of Mathlib");
  });

  it("R11 the refused label says the library is loaded only when the refused session loads it", () => {
    // Choice full, as main.ts's policy boots it: a header whose modules no root claims boots init alone.
    const index: embed.SnapshotIndex = {
      schema: "qed64.snapshot-index/v1",
      snapshots: [
        { name: "init", url: "/snapshots/init.0123456789abcdef.snapz", bytes: 100, imports: [] },
        { name: "mathlib", url: "/snapshots/mathlib.0123456789abcdef.snapz", bytes: 1000, imports: [], roots: [...embed.LEGACY_UMBRELLA_ROOTS] },
        { name: "full", url: "/snapshots/full.0123456789abcdef.snapz", bytes: 2000, imports: [], digest: D, roots: [...embed.LEGACY_UMBRELLA_ROOTS], optIn: true },
      ],
    };
    const policy = embed.makeEditorPolicy(index, "full");
    const pill = (header: string) => refusedLabel(FULL, policy.snapshotsFor!(header).includes(FULL.name));
    expect(policy.snapshotsFor!("import ProofWidgets.Component.Basic\n")).toEqual(["init"]);
    expect(pill("import ProofWidgets.Component.Basic\n")).not.toContain("is loaded here");
    expect(pill("import ProofWidgets.Component.Basic\n")).toBe("this import is not available here — check the module name");
    expect(pill("import Mathlib.Foo.NotAModule\n")).toBe(refusedLabel(FULL)); // the lane's case: full is loaded
    // main.ts asks per status: renderStatus takes the hook's label, and the hook passes whether the session loads it.
    expect(main).toContain('s.phase === "headerRefused" ? libraryRefusedLabel?.() ?? PHASE_LABEL.headerRefused : PHASE_LABEL[s.phase]');
    expect(hook("libraryRefusedLabel = () => {")).toContain("return lib ? refusedLabel(lib, (relay?.session as ResidentSession | undefined)?.snapshots.includes(lib.name) === true) : null;");
  });

  it("R12 page API: restart refuses an opt-in name this load did not choose", () => {
    const relay: RelayLike = {
      state: { kind: "serving" }, doc: null, lastText: "", session: { id: "s1", snapshots: ["init", "mathlib"] },
      status: () => ({ phase: "ready" }) as ReturnType<RelayLike["status"]>, restart: () => {}, reusableOpts: () => undefined,
    };
    const caps: Capabilities = {
      editorRpc: true, documents: true, events: true, restart: true, embedMode: true, snapshotRoots: true, postMessage: false,
      liveness: true, memory: true, widgetSourceCache: true, offers: false,
    };
    const off = () => () => {};
    const taps: RelayTaps = { onIn: off, onOut: off, interceptIn: off, interceptOut: off, toClient: () => {}, fromPage: () => false, toRelay: () => {} };
    const page = createPageApi(caps);
    page.takeBootDocument();
    page.bind({
      relay, taps, editor: () => undefined, build: { buildId: "b", leanVersion: "4", sourceRevision: null, shell: null },
      snapshotNames: ["init", "mathlib", "full"], optInNames: ["full"], library: null,
    });
    expect(() => page.api.restart({ snapshots: ["init", "full"] })).toThrow(TypeError);
  });

  it("R13 short reservation: one note per load, offering curated", () => {
    expect(shortReservation(4 * GiB, FULL, true)).toBe(true);
    expect(acts("shortMemory")).toEqual(["curated"]);
    expect(main).toContain("libraryReserved?.(mem.maximumBytes)");
    expect(main).toContain("librarySettings?.shortMemory(");
  });
});
