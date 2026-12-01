// Types for nodefs-hardening.mjs so the unit tests (root tsconfig, strict) can import it without allowJs.
/** The largest single transfer handed to Node: 1 GiB. */
export declare const NODEFS_SLICE: number;
/** Emscripten's (WASI) errno for an I/O error: 29. */
export declare const EIO: number;
/** Harden the glue's NODEFS in place (HARDENING #96); true when it wrapped anything. */
export declare function hardenNodefs(
  NODEFS: unknown,
  options?: { who?: string; log?: (line: string) => void; slice?: number },
): boolean;
