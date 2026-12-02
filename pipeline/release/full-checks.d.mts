// Types for full-checks.mjs (pipeline/release/adopt-full.sh's checks, HARDENING #100), so the unit tests can import it.
export const PACKS: readonly string[];
export const ENTRY_KEYS: readonly string[];
export const MAX_RAW_BYTES: number;
export const MAX_TRANSFER_BYTES: number;
export const BYTES_PER_OBJECT: number;
export const TABLE_LIMIT: number;
export const WARN_HEADROOM: number;
export type Entry = Record<string, unknown> & { name: string };
export interface Index { schema?: string; snapshots: Entry[] }
export interface OptInGate { rules: number | null; page: number | null }
export interface SnapshotRules {
  isOptIn(e: object): boolean;
  isChoosableOptIn(e: object): boolean;
  entryRoots(e: object): readonly string[];
  BASE_SNAPSHOTS: readonly string[];
}
export interface Receipt {
  id: string; buildId: string; suffix: string; byValue: boolean;
  counts: Record<string, number> & { union: number; closureMathlib: number; mathlibModules: number; expectedModules: number };
  beyondCurated: string[];
}
export function patchAtLeast(a: unknown, b: unknown): boolean | null;
export function planProblems(record: unknown, minPatch: string): string[];
export function readOptInGate(repo: string): Promise<OptInGate>;
export function gateProblems(gate: OptInGate): string[];
export function optInProblems(index: Index, lib: SnapshotRules, gate: OptInGate): string[];
export function checkAdoption(input: { work: string; staging: string; pub: string; buildId: string }): { refusal: string } | { curated: string };
export function checkReceipt(input: { record: unknown; manifests: Record<string, unknown>; lists: { rest: string[] | null; extra: string[] | null }; leanVersion: string; buildId: string }): { problems: string[]; receipt?: Receipt };
export function coverage(input: { edgesTsv: string; beyondCurated: readonly string[]; fixtureText: string }): { edges: number; edgesBeyond: number; importers: string[]; core: string[]; withCase: number; missing: string[]; stale: string[] };
export function checkEntry(input: { merged: Index; curated: Index; dir: string; buildId: string; imports: readonly string[]; roots: readonly string[]; label: string; initialBytes: number; maximumBytes: number; lib: SnapshotRules; gate: OptInGate }): { problems: string[]; lines: string[] };
export function buildD1Probe(input: { imports: readonly string[]; fixtures: ReadonlyArray<{ name: string; text: string }> }): string;
export function expectedErrorLines(probeText: string): number[];
export function d1Verdict(input: { probeText: string; imports: readonly string[]; expectedModules: number; region: { log: string; exit: number }; fat: { log: string; exit: number } }): { ok: true; summary: string } | { ok: false; reason: string };
export function plainOverlay(index: Index, only?: readonly string[] | null): Index;
export function fingerprint(labelled: ReadonlyArray<readonly [label: string, file: string]>): string;
