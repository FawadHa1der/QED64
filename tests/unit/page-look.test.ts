// The page's look (docs/HARDENING.md #87), read as source: the element ids that lanes, the widgets showcase and
// embedders read; no `color-scheme` on the page; the library choice's markup and CSS (HARDENING #100): the chip
// icon-only at 720 px or less with a dot while a library is in use, a double border under forced colours, the note strip
// that wraps, the dialog's own live region, #libnotice's focus, the progress bar's fixed name and description, the
// chip's aria-hidden percentage, the curated card's name and the default library's name in index.html; and two copies
// frontend/src/main.ts keeps of lean4monaco's own values, checked against the INSTALLED dist/leanmonaco.js
// (frontend/node_modules; skipped on a fresh clone without it, never under CI, as lean4monaco-fixes.test.ts), so a
// lean4monaco bump that changes them fails here. The layout and folding themselves are checked in a browser
// (tests/adversarial/page-ux.mjs `look` and `layout`); the note strip's wrap and the narrow chip's mark are not.
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CURATED_NAME, chipWords } from "../../frontend/src/library-choice";
import { stackLimitLabel } from "../../frontend/src/stack-limit-notes";
// @ts-expect-error — a plain .mjs build module without type declarations
import { LEAN4MONACO_DIR } from "../../frontend/build/lean4monaco-fixes.mjs";

const root = path.resolve(__dirname, "../..");
const main = readFileSync(path.join(root, "frontend/src/main.ts"), "utf8");
const html = readFileSync(path.join(root, "frontend/index.html"), "utf8");
const fontOf = (src: string) => /"editor\.fontFamily":\s*"([^"]+)"/.exec(src)?.[1];
const dist = path.join(LEAN4MONACO_DIR as string, "leanmonaco.js");
const skip = !existsSync(dist) && !process.env.CI;
if (skip) console.warn("page-look.test.ts: frontend/node_modules absent — skipping the lean4monaco checks (run: npm --prefix frontend ci)");
/** The body of the first block that starts with `head` ("@media … {"), its braces matched; "" when there is none. */
function block(head: string): string {
  const at = html.indexOf(head);
  if (at < 0) return "";
  let depth = 0;
  for (let i = html.indexOf("{", at); i < html.length; i += 1) {
    if (html[i] === "{") depth += 1;
    else if (html[i] === "}" && (depth -= 1) === 0) return html.slice(at, i);
  }
  return "";
}
/** The declarations of the first rule in `css` whose whole selector is `sel` (it starts a line or follows a brace). */
function rule(css: string, sel: string): string | null {
  const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[{}])\\s*${esc}\\s*\\{([^}]*)\\}`, "m").exec(css)?.[1] ?? null;
}

describe("frontend/index.html", () => {
  it("keeps every id the lanes, the showcase and embedders read", () => {
    for (const id of ["bar", "buildinfo", "examples", "pageactions", "fileopen", "filesave", "sharebtn", "pill", "ptext",
      "ptime", "mathlibnote", "repolinks", "split", "editor", "splitter", "infoview", "boot", "bootcard", "bootnote", "bootbar",
      "bootfill", "bootstat", "bootlabel", "bootnums", "bootstages", "bootshow", "bootreload", "pstatus",
      // The library choice (HARDENING #100; library-settings.ts, tests/adversarial/library-settings.mjs).
      "librarybtn", "libraryname", "libraryprogress", "librarynote", "librarynote-text", "librarynote-act1", "librarynote-act2", "librarynote-close",
      "librarydialog", "libtitle", "libintro", "libversion", "libmathlib", "liblean", "libnotice", "libstatus", "libcards", "libcard-curated", "libcard-curated-about", "libcard-curated-facts",
      "libcard-curated-state", "libcurated", "libcard-optin", "libcard-optin-title", "libcard-optin-about", "libwarning", "libwarning-list",
      "libcard-optin-state", "libprogressrow", "libprogress", "libprogresstext", "libdownload", "libcancel", "libswitch", "libremove", "libclose",
      "bootsize", "bootcurated"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
  });
  it("the library chip is icon-only at 720 px or less, its name clipped, never display:none (HARDENING #100)", () => {
    const narrow = block("@media (max-width: 720px) {");
    expect(narrow, "the 720 px block").not.toBe("");
    const name = rule(narrow, "#librarybtn #libraryname");
    expect(name, "#librarybtn #libraryname in the 720 px block").not.toBeNull();
    expect(name).toContain("clip-path: inset(50%)");
    expect(html).not.toMatch(/#libraryname[^{]*\{[^}]*display:\s*none/);
    const vh = /\.vh\s*\{([^}]*)\}/.exec(html);
    expect(vh, ".vh").not.toBeNull();
    expect(vh![1]).toContain("clip-path");
    expect(vh![1]).not.toMatch(/display\s*:/);
  });
  it("a library in use is never shown by colour alone: a dot at 720 px or less, a double border under forced colours (HARDENING #100)", () => {
    // Its name is clipped at 720 px or less, so a mark follows the gear there while a library is in use: text (a
    // generated character), which forced colours keep, unlike the amber. Wider, the name itself shows: no mark.
    const mark = rule(block("@media (max-width: 720px) {"), "#librarybtn.optin::after");
    expect(mark, "#librarybtn.optin::after in the 720 px block").not.toBeNull();
    expect(mark).toMatch(/content:\s*"[^"]+"/);
    expect(mark).not.toMatch(/display:\s*none|visibility:\s*hidden/);
    expect(html.split("#librarybtn.optin::after")).toHaveLength(2); // that one rule
    // Forced colours replace the amber colour and border with the system's: the in-use chip keeps a border of its own.
    const forced = rule(block("@media (forced-colors: active) {"), "#librarybtn.optin");
    expect(forced, "#librarybtn.optin under forced colours").not.toBeNull();
    expect(forced).toMatch(/border-style:\s*double/);
    expect(forced).toMatch(/border-width:\s*([3-9]|\d{2,})px/); // a double border needs 3 px to show its two lines
  });
  it("the library note wraps when narrow: its text keeps room, its buttons go to the next line, none wider than the note (HARDENING #100)", () => {
    // A row that never wrapped squeezed the halted note's text to a column of words beside its two buttons, then pushed
    // the page sideways below about 480 px.
    expect(rule(html, "#librarynote")).toMatch(/flex-wrap:\s*wrap/);
    expect(rule(html, "#librarynote-text")).toMatch(/flex:\s*1 1 [1-9]\d*(\.\d+)?em/); // a basis, not auto or 0
    const button = rule(html, "#librarynote button");
    expect(button).toMatch(/max-width:\s*100%/);
    expect(button).not.toMatch(/white-space:\s*(nowrap|pre)/); // a button narrower than its words wraps them
    expect(rule(html, "#librarynote #librarynote-close")).toMatch(/margin-left:\s*auto/); // the × at the right of its line
  });
  it("the status dot is green at ready only: red once nothing runs and the file is not checked (HARDENING #100)", () => {
    expect(rule(html, "#pill .dot")).toContain("background: #52c47b");
    expect(rule(html, "#pill.stopped .dot")).toBe(" background: #e5604f; ");
    const sink = main.slice(main.indexOf("const ui: StatusSink = {"), main.indexOf("const PHASE_LABEL:"));
    expect(sink).toMatch(/  busy\(label, info\) \{[^}]*pill\.classList\.remove\("stopped"\);/);
    expect(sink).toMatch(/  idle\(label\) \{[^}]*pill\.classList\.toggle\("stopped", !\/\^ready\/\.test\(label\)\);/);
    // Every label of a checked file starts with "ready" (PHASE_LABEL, stack-limit-notes.ts); no other idle label does.
    const labels = Object.fromEntries([...main.slice(main.indexOf("const PHASE_LABEL:")).matchAll(/^  (\w+): "([^"]+)",$/gm)].slice(0, 7).map((m) => [m[1], m[2]]));
    expect(Object.keys(labels).filter((k) => /^ready/.test(labels[k]!))).toEqual(["ready"]);
    expect(stackLimitLabel(2)).toMatch(/^ready/);
  });
  it("the library dialog speaks inside the modal, its progress has a fixed name, and its curated card's name has its words apart (HARDENING #100)", () => {
    const dialog = /<dialog id="librarydialog"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? "";
    const tag = (id: string) => new RegExp(`<[a-z]+ id="${id}"[^>]*>`).exec(dialog)?.[0] ?? "";
    // Its own live region, always present (never hidden): the modal makes #pstatus, outside it, inert.
    expect(tag("libstatus")).toContain('role="status"');
    expect(tag("libstatus")).not.toMatch(/\bhidden\b/);
    // A message in an open dialog takes the focus.
    expect(tag("libnotice")).toContain('tabindex="-1"');
    // The bar's name is the card's title, its description the changing text.
    expect(tag("libprogress")).toContain('aria-labelledby="libcard-optin-title"');
    expect(tag("libprogress")).toContain('aria-describedby="libprogresstext"');
    // The chip's percentage is not part of what a screen reader reads (its name stays the same for a whole download).
    expect(/<span id="libraryprogress"[^>]*>/.exec(html)?.[0]).toContain('aria-hidden="true"');
    // The curated card's heading, which also names its region (aria-labelledby): an accessible name joins inline text
    // with no separator of its own, so the badge needs the space before it, or both read "Mathlib EssentialsDefault".
    const heading = /<h3 id="libcard-curated-title">([\s\S]*?)<\/h3>/.exec(dialog)?.[1] ?? "";
    expect(heading.replace(/<[^>]*>/g, "")).toBe(`${CURATED_NAME} Default`);
    expect(tag("libcard-curated")).toContain('aria-labelledby="libcard-curated-title"');
  });
  it("the page names a Mathlib only for the runtime it was built with (docs/DEPLOY.md, Old shells; HARDENING #100)", () => {
    expect(main).toContain("(buildId === __QED64_BUILD_ID__ ? __QED64_MATHLIB__ : null)");
    expect(main.split("__QED64_MATHLIB__")).toHaveLength(3); // its declaration and that one use
    expect(main).toContain("const mathlib = mathlibOf(artifacts.runtime.buildId);");
  });
  it("index.html calls the default library what library-choice.ts calls it (CURATED_NAME), wherever a visitor reads it", () => {
    const words = (id: string) => (new RegExp(`<([a-z]+) id="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(html)?.[2] ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
    expect(/<button id="librarybtn"[^>]*aria-label="([^"]*)"/.exec(html)?.[1]).toBe(chipWords(CURATED_NAME, null).label);
    expect(words("libraryname")).toBe(CURATED_NAME);
    expect(words("bootcurated")).toBe(`Start with ${CURATED_NAME}`);
    expect(words("libcurated")).toBe(`Use ${CURATED_NAME}`);
    expect(words("bootnote")).toContain(`(the Lean runtime and ${CURATED_NAME}, a curated part of Mathlib)`);
    // No second name for it (only comments may say "curated Mathlib").
    expect(html.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/curated[ -]mathlib/i);
  });
  it("declares no color-scheme (a frame whose scheme differs from its document's gets an opaque canvas)", () => {
    expect(html).not.toMatch(/color-scheme\s*:|name="color-scheme"/); // neither the CSS property nor the meta
  });
});

describe.skipIf(skip)("main.ts against the installed lean4monaco (dist/leanmonaco.js)", () => {
  const src = skip ? "" : readFileSync(dist, "utf8");
  it("passes lean4monaco's own editor font at start (UX I3.6: the InfoView copies the font when it is made)", () => {
    expect(fontOf(src)).toBeTruthy();
    expect(fontOf(main)).toBe(fontOf(src));
  });
  it("follows an OS change with lean4monaco's own two themes, and keeps a frame on its light one (UX S1.2)", () => {
    const pair = /isBrowserDefaultDark\(\)\s*\?\s*"([^"]+)"\s*:\s*"([^"]+)"/.exec(src);
    expect(pair).not.toBeNull();
    expect(main).toContain(`darkOs.matches ? "${pair![1]}" : "${pair![2]}"`);
    expect(main).toContain(`EMBED ? { "workbench.colorTheme": "${pair![2]}" }`); // a ?embed=1 frame stays light
  });
});
