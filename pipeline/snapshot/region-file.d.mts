// Types for region-file.mjs so the unit tests (root tsconfig, strict) can import it without allowJs.
/** The fixed header plus data_size: where a v3 region's data starts (96). */
export declare const REGION_V3_DATA_START: number;
export type RegionCheck =
  | { ok: true; bytes: number; dataSize: number; closures: number; libs: number }
  | { ok: false; bytes: number | null; problem: string };
/** Is `file` one whole v3 region (HARDENING #96)? Never throws. */
export declare function checkRegionFile(file: string): RegionCheck;
