// The pill's "first library search" hint (UX FILL-A2, HARDENING #88). A library search builds an index of the
// environment the first time it runs in a Lean session, and an edit inside the proof meanwhile drops the partial index
// and starts over. Under Mathlib that took about a minute on the dlmalloc runtime; since the runtime links mimalloc
// (HARDENING #93) it takes seconds (the exact? index 2.4 s at 8 Lean workers on an M4 Max, 5.0 s on one; longer on a
// slower machine), so the hint names no duration, nor says a build is under way: it shows once a check with a search on
// screen that has not run yet lasts SEARCH_HINT_AFTER_MS, and on a fast machine that check is often still above the
// search, its build not begun (the timer does not ask where Lean's progress is; only warmth does, below). There are
// three indexes, each built once per session (kernel wasm64-build/work/libsearch-bake-2026-11-06/ASSESSMENT.md §4):
//   exact  exact?, apply?, exact?%, try? (core's try? runs exact?) and Mathlib's hint and observe: LibrarySearch.ext
//   rw     rw?: core's Rewrites.ext (73-76 s on dlmalloc, the slowest)
//   rwq    Mathlib's rw??: its RefinedDiscrTree (about 32 s on dlmalloc)
// The page shows the hint while the document on screen names a search of a family not yet warm in this session and
// has been elaborating for SEARCH_HINT_AFTER_MS, and takes it down once no cold search is on screen. UI-only: the
// timer lives in the page, never in the relay.
//
// When a family turns warm (2026-11-14, HARDENING #88): when Lean has gone past the search in a document VERSION that
// names it: its `$/lean/fileProgress` for that version no longer covers the search's line, or its status is `ready`
// for that version. Not the text on screen: while the visitor types, Lean can finish the version before the final "?"
// a few milliseconds after the "?" lands, and reading the screen then marked the index built before its search had
// begun, so the hint never showed for the real search (live, 2026-11-13). The page feeds every version the relay
// receives and every progress frame Lean sends (`feedSearchHint`), and every status (its `version` is the last
// version the worker received); a search named only in a comment or a string does not count (`codeOnly`).

import type { RelayTaps } from "./relay-taps";

export type SearchFamily = "exact" | "rw" | "rwq";

// `hint` and `observe` are plain words, so they count only in tactic position (a line's start, after `by`, `;`,
// `<;>`, `·` or `(`), not in an identifier or most prose. A word that still slips through only shows the hint
// after 3 s of elaborating.
const FAMILIES: readonly (readonly [SearchFamily, RegExp])[] = [
  ["exact", /\b(?:exact|apply|try)\?|(?:^|\bby|<;>|[;·(])[ \t]*(?:hint|observe\??)(?![\w'])/gm],
  ["rw", /\brw\?(?!\?)/g],
  ["rwq", /\brw\?\?/g],
];

export const SEARCH_HINT_AFTER_MS = 3000;
const HINT = "first library search in this Lean session builds its index; editing this proof restarts it";

/** `text` with Lean's comments, string literals, character literals and «…» names blanked (every character but a
 * newline turned into a space, so lines and columns stay), as Lean's scanner reads them (Lean/Parser/Basic.lean):
 * - `--` to the end of the line;
 * - `/-` … `-/`, nested; the body starts at the third character (`/--` and `/-!` are three-character tokens, and a
 *   plain `/-X` skips its X), so the editor's auto-closed `/--/` is an open doc comment, as for Lean;
 * - `"…"` with backslash escapes, and raw strings `r"…"`, `r#"…"#` (no escapes; closed by `"` and the same number of
 *   `#`), at a token start;
 * - `'c'` character literals (not the prime of a name: `h'`, `x₁'`);
 * - `«…»` names.
 * An unterminated block comment runs to the end, as in Lean, where the code after it is never checked. An unterminated
 * string, raw string or name blanks only its opening quote: Lean reports it there and goes on with the commands after
 * it. Not handled: a `"` inside an `s!"{…}"` interpolation (`'"'` or a nested string there), which can put the
 * pairing of quotes out of step with Lean's; a search after it then reads as part of a string (no hint, and no warm
 * mark) until the next quote. */
export function codeOnly(text: string): string {
  const openers = /--|\/-|r#*"|"|'|«/g;
  let out = "";
  let from = 0;
  for (let m = openers.exec(text); m; m = openers.exec(text)) {
    const i = m.index;
    const tok = m[0];
    let end: number;
    if (tok === "--") { const nl = text.indexOf("\n", i); end = nl < 0 ? text.length : nl; }
    else if (tok === "/-") end = blockCommentEnd(text, Math.min(text.length, i + 3));
    else if (tok === "\"") end = closedAt(stringClose(text, i + 1), i);
    else if (tok === "«") end = closedAt(text.indexOf("»", i + 1), i);
    else if (tok === "'") { const n = charLiteralLength(text, i); if (n === 0) continue; end = i + n; }
    else {
      // r#*" : a raw string only at a token start (not the `r` ending a name such as `fr"`)
      if (i > 0 && IDENT.test(text[i - 1]!)) { openers.lastIndex = i + 1; continue; }
      const close = text.indexOf(`"${"#".repeat(tok.length - 2)}`, i + tok.length);
      end = close < 0 ? i + tok.length : close + tok.length - 1;
    }
    out += text.slice(from, i) + text.slice(i, end).replace(/[^\n]/g, " ");
    from = end;
    openers.lastIndex = end;
  }
  return out + text.slice(from);
}

const IDENT = /[\p{L}\p{N}_'!?]/u;

/** The end of a literal that opened at `i` and closes at `close` (an index, or -1 when it never closes: then only its
 * opening character is blanked, where Lean reports it and recovers). */
function closedAt(close: number, i: number): number {
  return close < 0 ? i + 1 : close + 1;
}

/** The index of the first `"` at or after `j` that no backslash escapes, or -1 when there is none. */
function stringClose(t: string, j: number): number {
  while (j < t.length && t[j] !== "\"") j += t[j] === "\\" ? 2 : 1;
  return j < t.length ? j : -1;
}

function blockCommentEnd(t: string, j: number): number {
  let depth = 1;
  while (j < t.length) {
    if (t.startsWith("/-", j)) { depth += 1; j += 2; }
    else if (t.startsWith("-/", j)) { j += 2; depth -= 1; if (depth === 0) return j; }
    else j += 1;
  }
  return t.length;
}

/** A character literal's length at `i` (a `'`), or 0: not after an identifier character (`h'`, `x₁'` are names). */
function charLiteralLength(t: string, i: number): number {
  if (i > 0 && IDENT.test(t[i - 1]!)) return 0;
  const m = /'(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)|[^\\'\n])'/uy;
  m.lastIndex = i;
  return m.exec(t)?.[0].length ?? 0;
}

/** Each search a document names in its code (not in comments or strings), with its 0-based line. */
export function searchesIn(text: string): { family: SearchFamily; line: number }[] {
  const code = codeOnly(text);
  const lineStarts = [0];
  for (let i = code.indexOf("\n"); i >= 0; i = code.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineOf = (at: number) => { let lo = 0, hi = lineStarts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid]! <= at) lo = mid; else hi = mid - 1; } return lo; };
  const out: { family: SearchFamily; line: number }[] = [];
  for (const [family, re] of FAMILIES) for (const m of code.matchAll(re)) out.push({ family, line: lineOf(m.index! + m[0].length - 1) });
  return out;
}

/** The search families a document names in its code (not in comments or strings). */
export function searchFamilies(text: string): SearchFamily[] {
  const named = new Set(searchesIn(text).map((s) => s.family));
  return FAMILIES.map(([f]) => f).filter((f) => named.has(f));
}

/** The pill's words for searches whose index is not built yet: one text for every family. Each build takes seconds
 * since the mimalloc runtime (HARDENING #93), and how many depends on the machine, so the hint names no duration
 * (it said "about a minute", or "about half a minute" for rw?? alone, on the dlmalloc runtime). */
export function searchHintText(_cold: readonly SearchFamily[]): string {
  return HINT;
}

/** The status fields the hint reads: the relay's session, its phase, and the last document version the worker
 * received (null before the first). */
export interface SearchHintStatus { session: string; phase: string; version: number | null }

/** One `$/lean/fileProgress` range: its first line, and its kind (1 processing, 2 fatal error; absent means 1). */
export interface SearchHintRange { line: number; kind?: number }

/** Per-session warm-index tracking. `document` on every document version the relay receives and `progress` on every
 * progress frame Lean sends (both by `feedSearchHint`), `status` on every page status, `tick` once a second with the
 * text on screen. `tick` returns the hint when it should go up; `shown` is the hint of the current elaborating
 * stretch while it is up (the caller re-renders the pill when `tick` takes it down). `now` is injectable for tests. */
export function createSearchHint(now: () => number = () => performance.now()) {
  let session = "";
  let since: number | null = null;
  let shown: string | null = null;
  let warm = new Set<SearchFamily>();
  // The searches of each version the worker may still report on. Versions only grow, so a status's version drops
  // every older one: the map holds at most the versions typed since the worker's last.
  const searches = new Map<number, { family: SearchFamily; line: number }[]>();
  const cold = (text: string) => searchFamilies(text).filter((f) => !warm.has(f));
  return {
    document(version: number, text: string): void {
      searches.set(version, searchesIn(text));
    },
    /** Lean's progress on `version`: every search above the first line it still processes has run. A fatal-error
     * range (a refused header) means nothing ran. */
    progress(version: number, processing: readonly SearchHintRange[]): void {
      const named = searches.get(version);
      if (!named || processing.some((r) => r.kind === 2)) return;
      const first = processing.reduce((min, r) => Math.min(min, r.line), Infinity);
      for (const s of named) if (s.line < first) warm.add(s.family);
    },
    status(s: SearchHintStatus): void {
      if (s.session !== session) { session = s.session; warm = new Set(); since = null; shown = null; }
      if (s.version !== null) for (const v of searches.keys()) if (v < s.version) searches.delete(v);
      if (s.phase === "elaborating") { since ??= now(); return; }
      // `ready` is the only phase in which Lean went through the whole version; a refused header, a death or a
      // reboot ran no search.
      if (since !== null && s.phase === "ready" && s.version !== null) for (const x of searches.get(s.version) ?? []) warm.add(x.family);
      since = null;
      shown = null;
    },
    tick(text: string): string | null {
      if (since === null) return null;
      if (shown !== null) {
        // down once no cold search is on screen: it ran (Lean went past it), or the visitor removed it
        if (cold(text).length === 0) shown = null;
        return null;
      }
      const c = cold(text);
      if (c.length === 0 || now() - since < SEARCH_HINT_AFTER_MS) return null;
      return (shown = searchHintText(c));
    },
    get shown(): string | null { return shown; },
  };
}

export type SearchHint = ReturnType<typeof createSearchHint>;

/** Feed `hint` every document version the relay receives from the client, with its full text (the relay records a
 * didOpen or a full-text didChange, the only kind its front door asks for, before observers run, so `relay.doc` and
 * `relay.lastText` are that version's), and every `$/lean/fileProgress` Lean sends (its version is the client's: the
 * front door maps it). Returns the unsubscribe. */
export function feedSearchHint(
  taps: Pick<RelayTaps, "onIn" | "onOut">,
  relay: { readonly doc: { version: number } | null; readonly lastText: string },
  hint: Pick<SearchHint, "document" | "progress">,
): () => void {
  const offIn = taps.onIn((m) => {
    if ((m.method === "textDocument/didOpen" || m.method === "textDocument/didChange") && relay.doc) hint.document(relay.doc.version, relay.lastText);
  });
  const offOut = taps.onOut((m) => {
    if (m.method !== "$/lean/fileProgress") return;
    const p = m.params as { textDocument?: { version?: number }; processing?: { range?: { start?: { line?: number } }; kind?: number }[] } | undefined;
    const version = p?.textDocument?.version;
    if (typeof version !== "number" || !Array.isArray(p?.processing)) return;
    hint.progress(version, p.processing.map((r) => ({ line: r.range?.start?.line ?? 0, ...(typeof r.kind === "number" ? { kind: r.kind } : {}) })));
  });
  return () => { offIn(); offOut(); };
}
