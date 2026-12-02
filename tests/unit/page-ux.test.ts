// tests/adversarial/page-ux.mjs runs only against a real page; its scenario
// selection is pinned here, the lesson infoview-actions.mjs learned: an --only
// that selects nothing, or a run that judged nothing, is a refusal (exit 3),
// never "0/0 pass". Its verdicts are inline check maps in the lane; a run of its
// scenarios against the build before each change is their negative control.
import { describe, expect, test } from "vitest";
import { GUARD_CODE, NOTE_START, OLD_LATER_VISITS, SCENARIOS, STACK_LABEL, exitCodeFor, selectScenarios } from "../adversarial/page-ux.mjs";
import { GUARD_CODE as LIB_GUARD_CODE, STACK_LIMIT_NOTE } from "../../lib/stack-limit";
import { stackLimitLabel } from "../../frontend/src/stack-limit-notes";

describe("page-ux scenario selection", () => {
  test("every scenario runs alone, in SCENARIOS order", () => {
    expect(SCENARIOS).toEqual(["a11y-status", "share-link", "example-undo", "buffer-flush", "look", "layout", "show-editor", "content-halt", "file-actions", "splitter-drag", "references-rename", "signature-help", "stack-limit"]);
    for (const name of SCENARIOS) expect(selectScenarios(name)).toEqual([name]);
    expect(selectScenarios("")).toEqual(SCENARIOS);
    expect(selectScenarios("a11y-.*")).toEqual(["a11y-status"]);
  });
  test("a selection of none, or a run that judged nothing, is a refusal (exit 3), never a pass", () => {
    expect(selectScenarios("a11y")).toEqual([]); // a plain name matches whole, never a substring
    expect(exitCodeFor(0, 0)).toBe(3);
    expect(exitCodeFor(1, 0)).toBe(0);
    expect(exitCodeFor(1, 1)).toBe(1);
  });
});

describe("page-ux stack-limit's words", () => {
  test("are the page's: the pill's label and the note's first words, not copies that can drift", () => {
    expect(STACK_LABEL).toBe(stackLimitLabel(1));
    expect(STACK_LIMIT_NOTE.startsWith(NOTE_START)).toBe(true);
  });
  test("its code is the library's: the LSP code its (c) checks look for", () => {
    expect(GUARD_CODE).toBe(LIB_GUARD_CODE);
  });
});

describe("page-ux show-editor's old words", () => {
  test("match the old card's text, whose space is a no-break one, and never the new card's figure or words", () => {
    expect(OLD_LATER_VISITS.test("and caches it in your browser — later visits start in about 20\u00a0seconds.")).toBe(true);
    expect(OLD_LATER_VISITS.test("later visits start in about 20 seconds")).toBe(true);
    expect(OLD_LATER_VISITS.test("First visit downloads about 120\u00a0MB (…) — later visits start in a few seconds.")).toBe(false);
    expect(OLD_LATER_VISITS.test("about 120 seconds")).toBe(false);
  });
});
