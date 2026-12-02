// Types for page-ux.mjs so tests/unit/page-ux.test.ts (root tsconfig, strict) can
// pin its scenario selection, stack-limit's words and code, and show-editor's old
// words, without allowJs.
export const SCENARIOS: string[];
export function selectScenarios(only: string): string[];
export function exitCodeFor(total: number, failed: number): 0 | 1 | 3;
/** stack-limit: the pill's label for one guard error, and the first words of QED64's note. */
export const STACK_LABEL: string;
export const NOTE_START: string;
/** stack-limit: the LSP code kernel 0044 gives both guard errors (lib/stack-limit.ts GUARD_CODE). */
export const GUARD_CODE: string;
/** show-editor: the boot card's old words for later visits, "about 20 seconds" (its space a no-break one). */
export const OLD_LATER_VISITS: RegExp;
