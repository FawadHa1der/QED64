// Baked environment snapshots.
//
// A snapshot is a compacted-region file produced by the EXACT shipped runtime
// under Node (`npm run bake:snapshot`): loading one seeds the worker's
// environment cache for the ordered header-import list recorded inside it,
// replacing a minutes-long module-closure import with a seconds-long region
// load. The index records each snapshot's ordered import list and the
// runtime that baked it; the resident kernel resolves headers against the
// loaded environments itself (patch 0032 K1), so nothing page-side matches
// import lists any more.

export interface SnapshotEntry {
  name: string;
  url: string;
  /** `sha256:<hex>` of the served (compressed) bytes; also embedded in the
   * content-addressed `url`, which is what makes immutable HTTP caching of
   * snapshots safe across runtime rebuilds. */
  digest?: string;
  /** Raw (uncompressed) region size — what MEMFS must hold. */
  bytes: number;
  /** Compressed transfer size when `url` is gzip-served; absent = raw. */
  transfer?: number;
  /** Ordered header imports the snapshot's environment was baked for;
   * empty = the default no-import (Init) header. */
  imports: string[];
  /** `buildId` of the runtime that baked this region (snapshots are
   * function-table-paired to one binary). Written by bake-snapshot.mjs;
   * absent only in indexes that predate the field, which the preflight
   * reports as "no pairing fact" rather than as a match. */
  runtime?: string;
  /** Module-name roots this entry's environment serves, matched on a
   * component boundary (`HasseView` covers `HasseView.Foo`, never
   * `HasseView2`): the page boots, or widens a running session, to the entry
   * for a header naming one (docs/EMBEDDING.md §8). Advisory — the kernel's
   * header verdict stays authoritative. Absent: the legacy rule (the entry
   * named `mathlib` serves the umbrella roots; any other serves none). */
  roots?: string[];
  /** Human name for the pill and boot card ("Mathlib + widgets"). */
  label?: string;
  /** Initial Memory64 commit (bytes) when this entry is among a session's loads. */
  initialBytes?: number;
  /** Reservation ceiling (bytes) of a session that loads this entry: the largest Memory64 maximum it tries
   * (docs/EMBEDDING.md §8 "Caps", HARDENING #99). The editor's policy raises its own ceiling to it, never lowers it,
   * and clamps it to the runtime's 16 GiB. Declare it on the heavy entry, never on the base every session loads. */
  maximumBytes?: number;
  /** Opt-in (docs/EMBEDDING.md §8 "Opt-in entries"; HARDENING #100): the key's presence keeps the entry out of every
   * automatic path. No boot choice, widen or download reaches it by itself, and a session loads it only from a
   * complete raw region in this browser's storage, never streamed. Only `true`, on an entry that declares `roots`,
   * makes it an entry a visitor may choose (`isChoosableOptIn`); `bake-snapshot --opt-in` writes exactly that.
   * Declare it on the heavy entry, never on the base every session loads. */
  optIn?: true;
}

export interface SnapshotIndex {
  schema: string;
  snapshots: SnapshotEntry[];
}

/** A module-name root: dotted identifier components, no wildcard. */
const ROOT = /^[A-Za-z_][\w']*(?:\.[A-Za-z_][\w']*)*$/;

/** @internal The Memory64 maximum the runtime's lean.wasm declares for its memory import: 262144 pages of 64 KiB,
 * 16 GiB (docs/ARCHITECTURE.md, "Memory"). No reservation can exceed it, so a declared or policy ceiling above it
 * is clamped to it (HARDENING #99). */
export const RUNTIME_MAXIMUM_BYTES = 262144 * 65536;

/** A number a size field may hold: finite and above 0 (the reader's rule for `initialBytes` and `maximumBytes`). */
const isPositiveFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/** Every opt-in rule of this library and its workers is in place (docs/EMBEDDING.md §8 "Opt-in entries";
 * HARDENING #100): the reader's per-entry rule; no automatic boot or widen; the visitor's choice in the policy;
 * cached-only loads (the region check and the worker capability before the runtime, `stream: false`, the worker that
 * never fetches one); prefetchRaw's click guard; the sweep's retired names. The adopt step and
 * tests/unit/served-index.test.ts read it, with frontend/src/library-choice.ts's OPT_IN_PAGE, before an index may
 * serve an opt-in entry; tests/unit/opt-in-rules.test.ts fails unless each rule exists. This file stays import-free:
 * the adopt step imports it with Node's type stripping. */
export const OPT_IN_RULES = 1;

export interface IndexOptions {
  /** Accept an index, or entry URLs, on another origin. Off by default: a
   * region is committed to this site's storage under the key the index names
   * and loaded on every later visit (docs/EMBEDDING.md §4, HARDENING #57). */
  allowCrossOrigin?: boolean;
  /** The page's origin (default `location.origin`; no check when neither is known). */
  origin?: string;
  /** The runtime this page boots (a `wasm64-<16 hex>` buildId; any other
   * value is ignored, as is its absence). When the index read from `url`
   * has an entry whose `runtime` names ANOTHER runtime (an upload of the
   * next pairing ran ahead of this page's deploy, HARDENING #64), the
   * runtime's per-build copy `<dir of url>/index.<pairedBuildId>.json` is
   * read with the same checks and returned when every one of its entries is
   * paired with `pairedBuildId`; a copy that answers anything else (a 404,
   * HTML, a network error, a malformed or mispaired body) keeps the index
   * read from `url`, whose unpaired entries the boot then refuses as before
   * (`SNAPSHOT_UNPAIRED`). A paired index, one without `runtime` fields and a
   * missing one cost no extra request. Absent: no copy is ever read. */
  pairedBuildId?: string;
}

/** @internal The shape of a buildId a pinned read accepts (runtime/v1 and v2). */
export const PAIRABLE_BUILD_ID = /^wasm64-[0-9a-f]{16}$/;

/** @internal The per-build copy of the index at `url`: `index.<buildId>.json`
 * in the same directory (its query and fragment dropped). */
export function pairedIndexCopyUrl(url: string, buildId: string): string {
  const path = url.replace(/[?#][\s\S]*$/, "");
  return `${path.slice(0, path.lastIndexOf("/") + 1)}index.${buildId}.json`;
}

/** @internal HARDENING #64's rule for the site-owned snapshot index, through
 * `pairedBuildId` (the profile index used it too until D1, 2026-11: the
 * browser reads no profile index any more). A mutable index names whatever pairing
 * was uploaded LAST: when `served` names (`runtimesOf`) a runtime other
 * than `pairedBuildId`, the copy at `copyUrl(pairedBuildId)` is read with
 * `load` (the mutable path's own reader and checks) and returned when it
 * names `pairedBuildId` and nothing else; otherwise `served`. No request
 * when `pairedBuildId` is not a buildId or `served` names no other runtime. */
export async function pairedCopyOr<T>(
  served: T,
  pairedBuildId: unknown,
  runtimesOf: (index: T) => readonly unknown[],
  copyUrl: (buildId: string) => string,
  load: (url: string) => Promise<T>,
): Promise<T> {
  if (typeof pairedBuildId !== "string" || !PAIRABLE_BUILD_ID.test(pairedBuildId)) return served;
  if (!runtimesOf(served).some((r) => typeof r === "string" && r !== pairedBuildId)) return served;
  let copy: T;
  try {
    copy = await load(copyUrl(pairedBuildId));
  } catch {
    return served; // a deployment older than the copies, or a copy that is not an index
  }
  const runtimes = runtimesOf(copy);
  return runtimes.length > 0 && runtimes.every((r) => r === pairedBuildId) ? copy : served;
}

const snapshotRuntimes = (index: SnapshotIndex): readonly unknown[] => index.snapshots.map((e) => e.runtime);

/** The index, or a thrown Error naming what is wrong with it (an HTTP status,
 * a body that is not JSON, a schema or entry that does not validate, an index
 * or entry URL on another origin). With `opts.pairedBuildId`, a mispaired
 * index is replaced by its runtime's per-build copy when that is a paired
 * index (IndexOptions.pairedBuildId). */
export async function loadSnapshotIndex(url = "/snapshots/index.json", opts: IndexOptions = {}): Promise<SnapshotIndex> {
  const served = await readSnapshotIndex(url, opts);
  return pairedCopyOr(served, opts.pairedBuildId, snapshotRuntimes, (id) => pairedIndexCopyUrl(url, id), (copy) => readSnapshotIndex(copy, opts));
}

/** One index file, checked (loadSnapshotIndex without the pairing rule). */
async function readSnapshotIndex(url: string, opts: IndexOptions): Promise<SnapshotIndex> {
  const origin = opts.origin ?? (globalThis as { location?: { origin?: string } }).location?.origin;
  const indexUrl = origin ? new URL(url, origin) : null;
  const foreign = (u: URL | null) => !opts.allowCrossOrigin && !!origin && (!u || u.origin !== new URL(origin).origin);
  if (foreign(indexUrl)) throw Object.assign(new Error(`${url}: not on this site`), { code: "SNAPSHOT_URL_REFUSED", indexFault: "refused" as const });
  const response = await fetch(url, { cache: "no-cache" });
  if (foreign(response.redirected && response.url ? new URL(response.url) : indexUrl)) {
    throw Object.assign(new Error(`${url}: redirected off this site`), { code: "SNAPSHOT_URL_REFUSED", indexFault: "refused" as const });
  }
  if (!response.ok) {
    const st = response.status;
    const gone = st >= 400 && st < 500 && st !== 408 && st !== 425 && st !== 429; // the server does not have it: a deploy problem
    throw Object.assign(new Error(`${url}: HTTP ${st}`), { indexFault: gone ? "missing" as const : "network" as const });
  }
  const body = await response.text();
  if (/^\s*</.test(body)) throw Object.assign(new Error(`${url}: the server answered HTML, not an index`), { indexFault: "missing" as const });
  let index: SnapshotIndex;
  try { index = JSON.parse(body) as SnapshotIndex; } catch { throw Object.assign(new Error(`${url}: not JSON`), { indexFault: "corrupt" as const }); }
  if (index?.schema !== "qed64.snapshot-index/v1" || !Array.isArray(index.snapshots)) {
    throw Object.assign(new Error(`${url}: not a qed64.snapshot-index/v1 index`), { indexFault: "corrupt" as const });
  }
  for (const entry of index.snapshots) {
    if (
      typeof entry.name !== "string" ||
      typeof entry.url !== "string" ||
      !Array.isArray(entry.imports) ||
      (entry.runtime !== undefined && typeof entry.runtime !== "string") ||
      (entry.roots !== undefined && (!Array.isArray(entry.roots) || !entry.roots.every((r) => typeof r === "string" && ROOT.test(r)))) ||
      (entry.label !== undefined && typeof entry.label !== "string") ||
      (entry.initialBytes !== undefined && !isPositiveFinite(entry.initialBytes)) ||
      // As lenient as initialBytes (HARDENING #99): one malformed entry turns the whole served index null, and every
      // boot then fails. The use clamps it (maximumBytesForEntries); the strict rule, whole 64 KiB pages and at most
      // 16 GiB, is bake-snapshot --maximum-bytes's.
      (entry.maximumBytes !== undefined && !isPositiveFinite(entry.maximumBytes))
    ) {
      throw Object.assign(new Error(`${url}: malformed entry ${JSON.stringify(entry?.name ?? null)}`), { indexFault: "corrupt" as const });
    }
    // §8 "Opt-in entries" (HARDENING #100): an opt-in entry this reader does not understand (an `optIn` other than true,
    // or true without roots) is never a malformed index, which would take every boot down (a later shape of the field
    // must not). It stays opt-in by its key, so nothing reaches it by itself, and it is neither offered nor chosen.
    if (isOptIn(entry) && !isChoosableOptIn(entry)) {
      const value = (entry as { optIn?: unknown }).optIn;
      console.warn(`[qed64] ${url}: entry ${JSON.stringify(entry.name)} declares optIn ${String(JSON.stringify(value)).slice(0, 80)}${value === true ? " without roots" : ""}: only true, with roots, is understood, so the entry is neither offered nor chosen`);
    }
    let entryUrl: URL | null = null;
    try { entryUrl = indexUrl ? new URL(entry.url, indexUrl) : null; } catch { /* not a URL */ }
    if (foreign(entryUrl)) {
      throw Object.assign(new Error(`${url}: entry ${JSON.stringify(entry.name)} points off this site (${entryUrl?.origin ?? entry.url})`), { code: "SNAPSHOT_URL_REFUSED", indexFault: "refused" as const });
    }
  }
  return index;
}

/** The index, or null when it is missing, malformed or off this site
 * (`opts.pairedBuildId` as in loadSnapshotIndex). */
export async function fetchSnapshotIndex(url = "/snapshots/index.json", opts: IndexOptions = {}): Promise<SnapshotIndex | null> {
  try {
    return await loadSnapshotIndex(url, opts);
  } catch {
    return null;
  }
}

/** Stable OPFS cache file name for a snapshot. Prefer the content digest:
 * sizes do NOT identify a bake — a rebuilt runtime produces a region of the
 * identical raw size (same environment content, different relocation
 * values), and loading a stale snapshot against a new binary traps "memory
 * access out of bounds". The size-based form remains only for indexes
 * without digests. */
export function snapshotCacheKey(entry: SnapshotEntry): string {
  const safe = entry.name.replace(/[^A-Za-z0-9._-]/g, "_");
  const d = /^sha256:([0-9a-f]{64})$/.exec(entry.digest ?? "");
  if (d) return `${safe}.${d[1]!.slice(0, 16)}.snapz`;
  return `${safe}.${entry.bytes}.${entry.transfer ?? 0}.snapz`;
}

// ---------------------------------------------------------------------------
// Overlay environments (docs/EMBEDDING.md §8): which entries a header needs.
// Pure functions of the index; the page's boot policy and its self-widen use
// them, so an overlay index that declares `roots` is booted and widened to by
// itself, and an index without them behaves exactly as before.
// Opt-in entries (HARDENING #100) join a decision only as the visitor's choice.

/** The module roots the stock umbrella snapshot (`QED64.Essential`, the
 * `mathlib` entry) serves, on a component boundary: the ONE list behind the
 * editor's policy without an index (resident-session.ts `isUmbrellaModule`)
 * and an entry named `mathlib` without `roots` (`entryRoots`; docs/EMBEDDING.md §8).
 * - `Mathlib`, `Batteries`, `MIL`: the roots of the kernel's aliases and of
 *   every Mathlib/Batteries module in the essential profile; `QED64`: the
 *   umbrella module itself;
 * - `Lean`, `Std`, `Aesop`, `Qq`, `Plausible`, `LeanSearchClient`: packages
 *   whose root module is in the umbrella's closure, so a header naming only
 *   them is served there (HARDENING #82: a light session refused it for good).
 * Not `ProofWidgets`, `Lake` or `ImportGraph`: essential holds some of their
 * modules but not their roots, and a claim would stream the umbrella at a
 * 2 GiB commit for a header the kernel still refuses. The name is the one
 * lib/index.ts re-exports (`@internal`, outside the qed64/embed contract) and
 * adopt-release.sh reads; a served index's `roots` replace it per entry. */
export const LEGACY_UMBRELLA_ROOTS: readonly string[] = Object.freeze(["Mathlib", "Batteries", "MIL", "QED64", "Lean", "Std", "Aesop", "Qq", "Plausible", "LeanSearchClient"]);
/** The four whole-library aliases the kernel's resolver serves as covered by
 * `QED64.Essential` (patch 0032 K1 `aliasOk`; frozen, kernel K3). The page's
 * import completion reads this list. The copies that cannot import it, the
 * front door's `UMBRELLA_ALIASES` (public/workers/lsp-front-door.js, a classic
 * script) and the compiler battery's `rewriteAliases`
 * (tests/adversarial/compiler-battery.mjs, Node), are held equal by
 * tests/unit/front-door.test.ts and tests/unit/umbrella-lists.test.ts.
 * Not part of `qed64/embed`. */
export const UMBRELLA_ALIASES: readonly string[] = Object.freeze(["Mathlib", "Mathlib.Tactic", "Batteries", "MIL.Common"]);
/** The entries every session loads first. */
export const BASE_SNAPSHOTS: readonly string[] = Object.freeze(["init"]);

const MiB = 1048576;

export function entryRoots(e: SnapshotEntry): readonly string[] {
  return e.roots ?? (e.name === "mathlib" ? LEGACY_UMBRELLA_ROOTS : []);
}
export const coversModule = (roots: readonly string[], module: string): boolean =>
  roots.some((r) => module === r || module.startsWith(`${r}.`));
const isInit = (m: string) => m === "Init" || m.startsWith("Init.");
/** An opt-in entry (docs/EMBEDDING.md §8 "Opt-in entries"): it carries the `optIn` key, whatever the value. The rules
 * that keep an entry out of reach (no automatic boot or widen, cached-only loads, a download only on prefetchRaw's
 * `optIn`) key on the key's presence, so a value this reader does not understand still keeps the entry out of reach. */
export const isOptIn = (e: SnapshotEntry): boolean => (e as { optIn?: unknown }).optIn !== undefined;
/** An opt-in entry a visitor may choose: `optIn` is exactly `true` and the entry declares `roots` (a chosen entry
 * replaces the entries whose roots its own cover). Any other opt-in entry is neither offered nor chosen. */
export const isChoosableOptIn = (e: SnapshotEntry): boolean =>
  (e as { optIn?: unknown }).optIn === true && Array.isArray(e.roots) && e.roots.length > 0;

/** The entries a boot or widen decision may pick (§8 "Opt-in entries"): every entry that is not opt-in, plus the
 * visitor's chosen one (`choice`, when it names a choosable opt-in entry of `index`). Under a choice, minus every
 * non-base entry the chosen one shadows: an entry with roots (its own or the legacy ones) that the chosen entry's
 * roots all cover on component boundaries (the curated `mathlib` under `full`). Index order is kept, so an index
 * without opt-in entries gives every entry, in order, and every verdict is unchanged. */
function candidatesOf(index: SnapshotIndex, base: readonly string[], choice: string | null): SnapshotEntry[] {
  const chosen = choice === null ? undefined : index.snapshots.find((e) => e.name === choice && isChoosableOptIn(e));
  const covered = chosen ? entryRoots(chosen) : [];
  return index.snapshots.filter((e) => {
    if (e === chosen) return true;
    if (isOptIn(e)) return false;
    if (!chosen || base.includes(e.name)) return true;
    const own = entryRoots(e);
    return !(own.length > 0 && own.every((r) => coversModule(covered, r)));
  });
}

/** The snapshot list for a header's modules: the base, plus at most ONE
 * other entry — the kernel serves a header from one environment that covers
 * the whole key, and every region is a full-size allocation in the heap, so a
 * second heavy region never helps. The smallest entry covering every module
 * the base does not; failing that, the one covering the most (ties: smaller)
 * — a mixed header still boots the umbrella and the kernel names the module
 * it cannot cover; none covering any: the base alone. Opt-in entries are never candidates, except the visitor's
 * `choice`, which then replaces the entries it shadows (§8 "Opt-in entries"). */
export function chooseSnapshots(index: SnapshotIndex, modules: readonly string[], base: readonly string[] = BASE_SNAPSHOTS, choice: string | null = null): string[] {
  const baseRoots = index.snapshots.filter((e) => base.includes(e.name)).flatMap((e) => [...entryRoots(e)]);
  const required = [...new Set(modules)].filter((m) => !isInit(m) && !coversModule(baseRoots, m));
  if (required.length === 0) return [...base];
  let best: { e: SnapshotEntry; covered: number } | null = null;
  for (const e of candidatesOf(index, base, choice)) {
    if (base.includes(e.name)) continue;
    const roots = entryRoots(e);
    const covered = required.filter((m) => coversModule(roots, m)).length;
    if (covered === 0) continue;
    if (!best || covered > best.covered || (covered === best.covered && e.bytes < best.e.bytes)) best = { e, covered };
  }
  return best ? [...base, best.e.name] : [...base];
}

/** The entry to widen a running session to when the kernel refused its header
 * for `missing` modules: the smallest entry not already loaded whose roots
 * cover EVERY one of them and, given the header's modules, every one of those
 * some entry claims and the base does not serve — the new session serves the
 * whole header from ONE environment (an entry covering only what is missing
 * NOW would be refused for what the old session covered, and widening back
 * would loop); a module no root names (`ProofWidgets.Component.Basic`: the
 * umbrella holds it, under a root it does not claim) tells no entry apart and
 * is left to the kernel, as in chooseSnapshots. Else null — always
 * when every missing module is Init or claimed by a loaded entry's roots: the
 * kernel has just refuted that claim (a prefix being typed, a typo) and, as
 * for a near-miss root no entry claims, no snapshot would change the verdict.
 * Stateless: the session a widen boots, with the base, claims every module of
 * its header that any entry claims, so a later refusal of that header never
 * widens it again — there is no memory of past widens to go stale.
 * Opt-in entries are never candidates, nor claim a module, except the visitor's `choice` (§8 "Opt-in entries"); a
 * loaded entry's roots count as loaded whatever its flag. */
export function widenTarget(index: SnapshotIndex, missing: readonly string[], loaded: readonly string[], headerModules: readonly string[] = [], base: readonly string[] = BASE_SNAPSHOTS, choice: string | null = null): SnapshotEntry | null {
  const rootsOf = (names: readonly string[]) => index.snapshots.filter((e) => names.includes(e.name)).flatMap((e) => [...entryRoots(e)]);
  const baseRoots = rootsOf(base), loadedRoots = rootsOf([...base, ...loaded]);
  if (missing.every((m) => isInit(m) || coversModule(loadedRoots, m))) return null;
  const candidates = candidatesOf(index, base, choice);
  const claimed = (m: string) => candidates.some((e) => coversModule(entryRoots(e), m));
  const required = [...new Set([...missing, ...headerModules.filter((m) => !isInit(m) && !coversModule(baseRoots, m) && claimed(m))])];
  let best: SnapshotEntry | null = null;
  for (const e of candidates) {
    if (loaded.includes(e.name)) continue;
    const roots = entryRoots(e);
    if (required.every((m) => coversModule(roots, m)) && (!best || e.bytes < best.bytes)) best = e;
  }
  return best;
}

/** What a page offers and what the visitor chose (docs/EMBEDDING.md §8 "Opt-in entries"), from the served `index`.
 * Pure: neither `index` nor an entry is copied or changed (a load's cached-only rule reads `optIn` from the served
 * index by name, so no view may drop it). */
export interface LibraryView {
  /** The choosable opt-in entry `choice` names, as served; null without a choice and for a stale one (the entry is
   * gone, renamed, or no longer choosable). */
  chosen: SnapshotEntry | null;
  /** Every choosable opt-in entry, in index order. */
  offers: SnapshotEntry[];
  /** The name of every opt-in entry (any `optIn` value): a page refuses a restart onto one unless it is the library
   * this load boots (null when the load fell back to curated, and in embed mode). */
  optInNames: string[];
}
export function libraryView(index: SnapshotIndex | null | undefined, choice: string | null = null): LibraryView {
  const all = index?.snapshots ?? [];
  const offers = all.filter(isChoosableOptIn);
  return { chosen: offers.find((e) => e.name === choice) ?? null, offers, optInNames: all.filter(isOptIn).map((e) => e.name) };
}

/** The initial commit for a session loading `names`: the largest
 * `initialBytes` an entry among them declares; else 2 GiB when any non-base
 * entry is loaded (growing a shared Memory64 by gigabytes in many steps while
 * a region streams is the path that crashed renderers); else 256 MiB. */
export function initialBytesForEntries(index: SnapshotIndex | null, names: readonly string[], base: readonly string[] = BASE_SNAPSHOTS): number {
  const declared = (index?.snapshots ?? []).filter((e) => names.includes(e.name) && typeof e.initialBytes === "number").map((e) => e.initialBytes!);
  // An index is data: its hint is capped like ?memory= (the session's reservation ladder reconciles the rest).
  if (declared.length > 0) return Math.min(6 * 1024 * MiB, Math.max(...declared));
  return names.some((n) => !base.includes(n)) ? 2048 * MiB : 256 * MiB;
}

/** §8's "Caps" rule (docs/EMBEDDING.md; HARDENING #99): the reservation ceiling an index asks for a session loading
 * `names`, the largest `maximumBytes` an entry among them declares (a positive finite number; anything else counts
 * as not declared), clamped to the runtime's 16 GiB; undefined when none declares one. Data can only RAISE a
 * ceiling: the session keeps its policy's own `maximumBytes` when this is lower (`ResidentPolicy.maximumBytesFor`).
 * The clamp also covers an index object that did not come through loadSnapshotIndex. `index` may be null. */
export function maximumBytesForEntries(index: SnapshotIndex | null, names: readonly string[]): number | undefined {
  const declared = (index?.snapshots ?? []).filter((e) => names.includes(e.name) && isPositiveFinite(e.maximumBytes)).map((e) => e.maximumBytes!);
  return declared.length > 0 ? Math.min(RUNTIME_MAXIMUM_BYTES, Math.max(...declared)) : undefined;
}

/** The pill/card name of an entry. */
export const entryLabel = (e: Pick<SnapshotEntry, "name" | "label">): string => e.label ?? (e.name === "mathlib" ? "Mathlib" : e.name);
