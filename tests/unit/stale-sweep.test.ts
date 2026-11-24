// When the stock page sweeps earlier releases' snapshot regions (frontend/src/stale-sweep.ts; HARDENING #95): only
// with the index it serves and boots. Not under ?snapshots= (an overlay's keys differ by design), not with an index
// that names another runtime than the booted one (an old shell's frozen per-build copy), and never without an index.
import { describe, expect, it } from "vitest";
import { sweepAllowed } from "../../frontend/src/stale-sweep";
import type { SnapshotIndex } from "../../lib";

const RT = "wasm64-24f92aa50d027c97";
const entry = (name: string, runtime?: string) => ({
  name, url: `/snapshots/${name}.x.snapz`, bytes: 10, transfer: 4, digest: `sha256:${"ab".repeat(32)}`, imports: [], ...(runtime ? { runtime } : {}),
});
const index = (...entries: ReturnType<typeof entry>[]): SnapshotIndex => ({ schema: "qed64.snapshot-index/v1", snapshots: entries });
const served = index(entry("init", RT), entry("mathlib", RT));

describe("sweepAllowed", () => {
  it("the plain page, an embed frame and other parameters sweep with the served, paired index", () => {
    for (const search of ["", "?embed=1", "?memory=4&edithold=0", "?snapshots="]) expect(sweepAllowed(search, served, RT), search).toBe(true);
  });
  it("never under ?snapshots=<dir>: an overlay's keys differ from the served ones", () => {
    for (const search of ["?snapshots=snapshots", "?snapshots=snapshots/widgets", "?embed=1&snapshots=snapshots/w8"]) {
      expect(sweepAllowed(search, served, RT), search).toBe(false);
    }
  });
  it("never with an index that names another runtime than the booted one", () => {
    expect(sweepAllowed("", index(entry("init", RT), entry("mathlib", "wasm64-0000000000000000")), RT)).toBe(false);
    expect(sweepAllowed("", served, "wasm64-1111111111111111")).toBe(false);
    expect(sweepAllowed("", served, undefined)).toBe(false); // a runtime it cannot compare is not a pairing
  });
  it("an entry that names no runtime is accepted, as the page's pairing check accepts it", () => {
    expect(sweepAllowed("", index(entry("init"), entry("mathlib", RT)), RT)).toBe(true);
  });
  it("no index, no sweep", () => {
    expect(sweepAllowed("", null, RT)).toBe(false);
    expect(sweepAllowed("", undefined, RT)).toBe(false);
  });
});
