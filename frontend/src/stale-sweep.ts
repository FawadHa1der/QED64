// When the stock page may sweep earlier releases' snapshot regions (HARDENING #95): the decision as a pure function,
// so the guards are pinned by tests/unit/stale-sweep.test.ts; main.ts runs the sweep itself (lib/raw-cache.ts).
import type { SnapshotIndex } from "../../lib";

/** Sweep with `index` only when it is the index this page serves and boots:
 * - not under `?snapshots=<dir>` (an unpromoted overlay, whose keys differ from the served ones by design; an empty
 *   value is no overlay, as the boot reads it);
 * - not when any entry names another runtime than `buildId`, the runtime this page booted (an index this page will not
 *   use, e.g. an old shell's frozen per-build copy, docs/DEPLOY.md "Old shells"). An entry that names no runtime is
 *   accepted, as the page's pairing check accepts it (lib/qed64-boot.ts snapshotPairingFault). */
export function sweepAllowed(search: string, index: SnapshotIndex | null | undefined, buildId: string | null | undefined): index is SnapshotIndex {
  if (!index) return false;
  if (new URLSearchParams(search).get("snapshots")) return false;
  return index.snapshots.every((e) => !e.runtime || e.runtime === buildId);
}
