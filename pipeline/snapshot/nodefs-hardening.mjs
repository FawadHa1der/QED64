// Large-file I/O through Emscripten's NODEFS, made safe for QED64's Node tools (HARDENING #96): node-runner (every
// bake's saves) and snapshot-probe (its by-path region load).
//
// Node handles at most 2^31-1 bytes in one fs.writeSync or fs.readSync call. writeSync refuses a longer one with a
// RangeError whose code is ERR_OUT_OF_RANGE and which carries no errno. readSync first truncates the length to 32
// bits: 2^31..2^32-1 bytes throw the same error, and a longer read moves only (length mod 2^32) bytes, 0 for a
// multiple of 2^32. NODEFS hands each stream read or write to Node as ONE such call, and its convertNodeCode maps
// the unknown code to `undefined`. The fd_write/fd_read syscalls return the
// `undefined` to wasm, which reads it as 0, "success", while musl's byte count stays a stale stack value. On
// 2026-11-30 a 2.16 GB snapshot save "succeeded" with a 2,960,045-byte, headerless file. hardenNodefs closes both
// links, in place, before the tool mounts anything:
//   1. An error code NODEFS does not map becomes EIO (29), with one stderr line per code, so a failure is reported
//      as one.
//   2. Stream reads and writes reach Node in slices of at most 1 GiB, each at its own position (a null or undefined
//      position, which has Node continue at the descriptor's offset, reaches every slice unchanged). A short or empty
//      slice ends the call with the bytes done so far, as one short call would. A slice that throws ends the call
//      with that error, and the bytes earlier slices moved are not reported.
//   3. NODEFS.leanHardened marks the object. A runtime whose glue already carries the same fix (the kernel's
//      proposed post-js, K8 row 17, sets the same marker) is left alone, and a second call changes nothing.
// The same fix as a patch for Emscripten, recorded for the owner and not filed: docs/upstream/emscripten-nodefs-large-io.md.

/** The largest single transfer handed to Node: 1 GiB, well under its 2^31-1 limit. */
export const NODEFS_SLICE = 2 ** 30;

/** Emscripten's (WASI) errno for an I/O error. */
export const EIO = 29;

/**
 * Harden `NODEFS` (the glue's object, `Module.NODEFS`) in place. Returns true when it wrapped anything, false when
 * NODEFS was absent, already hardened, or had nothing to wrap. Only a complete hardening sets the marker. `log`
 * receives each unmapped-code line, and one WARNING when this glue lacks a member the fix wraps (a later Emscripten
 * that renamed one: the tool then says so instead of silently not splitting); each line starts with `who:`, the
 * calling tool's name. `slice` exists for the tests.
 * @param {any} NODEFS
 * @param {{ who?: string, log?: (line: string) => void, slice?: number }} [options]
 * @returns {boolean}
 */
export function hardenNodefs(NODEFS, { who = "node-runner", log = (line) => console.error(line), slice = NODEFS_SLICE } = {}) {
  if (!NODEFS || typeof NODEFS !== "object" || NODEFS.leanHardened) return false;
  const missing = [];
  let changed = false;
  const convert = NODEFS.convertNodeCode;
  if (typeof convert !== "function") missing.push("convertNodeCode");
  else {
    const reported = new Set();
    NODEFS.convertNodeCode = function convertNodeCodeOrEio(e) {
      const errno = convert.call(this, e);
      if (Number.isInteger(errno)) return errno;
      const code = String(e?.code);
      if (!reported.has(code)) {
        reported.add(code);
        log(`${who}: Node error code ${code} has no errno in this runtime's NODEFS; it is reported as EIO (${EIO}) (HARDENING #96)`);
      }
      return EIO;
    };
    changed = true;
  }
  const ops = NODEFS.stream_ops;
  for (const op of ["read", "write"]) {
    const direct = ops?.[op];
    if (typeof direct !== "function") { missing.push(`stream_ops.${op}`); continue; }
    ops[op] = function sliced(stream, buffer, offset, length, position, ...rest) {
      if (!(length > slice)) return direct.call(this, stream, buffer, offset, length, position, ...rest);
      let done = 0;
      while (done < length) {
        const want = Math.min(slice, length - done);
        const at = position == null ? position : position + done;
        const got = direct.call(this, stream, buffer, offset + done, want, at, ...rest);
        if (!(got > 0)) break;
        done += got;
        if (got < want) break;
      }
      return done;
    };
    changed = true;
  }
  if (missing.length > 0) {
    log(`${who}: WARNING — this runtime's NODEFS has no ${missing.join(", ")}; a file transfer over 2^31-1 bytes through it is not made safe (HARDENING #96)`);
    return changed;
  }
  NODEFS.leanHardened = true;
  return true;
}
