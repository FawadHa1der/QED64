# Emscripten: NODEFS/NODERAWFS transfers over 2^31-1 bytes silently "succeed" with wrong bytes

**Status (2026-12-01):** recorded for upstreaming. Not filed. By the owner's rule, QED64 never files issues or
comments in Emscripten's tracker; the owner decides whether and when to submit this. §1-§7 are written to be pasted:
an issue (§1-§5) and a pull request (the patch, §6-§7). They name no local path.

For the owner (not for pasting):
- Patch: [`emscripten-nodefs-large-io.patch`](emscripten-nodefs-large-io.patch). It is generated against
  `emscripten-core/emscripten` `main` at `ae6cddb9b88a5d71586aa3c2f6062b300b512441` (2026-12-01). Its hunks were
  checked byte for byte against that commit's `src/lib/libnodefs.js` and `src/lib/libnoderawfs.js`. Their context also
  matches 7.0.0's files. Rebase it if `main` has moved.
- On 2026-12-01 the tracker had no issue or PR for it: searches for `ERR_OUT_OF_RANGE` and `NODEFS 2GB` found nothing
  related.
- The tested reproductions and the kernel's analysis are in the kernel repository's
  `wasm64-build/work/nodefs-2gib-2026-11-30/` (untracked, so local only). QED64's test of the same logic is
  `tests/unit/nodefs-hardening.test.ts`.
- QED64's own fix for the runtimes it uses today is `pipeline/snapshot/nodefs-hardening.mjs` (HARDENING #96). The
  kernel has the same logic proposed as a `--post-js` for its next runtime release (its K8 row 17). Neither detects an
  Emscripten that carries the fix, so both can be removed once one is adopted.

## 1. Summary

Under Node.js, a single read or write of more than 2^31-1 bytes through NODEFS (or NODERAWFS) reports success, but
the bytes on disk (for a write) or in memory (for a read) are wrong. Nothing errors, and the damage varies from run to
run.

## 2. Mechanism (all links present on `main` at ae6cddb)

1. `NODEFS.stream_ops.read`/`write` (`src/lib/libnodefs.js`) hand the whole transfer to ONE
   `fs.readSync`/`fs.writeSync` call. NODERAWFS's `read`/`write` (`src/lib/libnoderawfs.js`) do the same.
2. Node moves at most 2^31-1 bytes per call:
   - `writeSync` checks the length as an int32 and throws `RangeError` with `code: 'ERR_OUT_OF_RANGE'`.
   - `readSync` does `length |= 0` first. For 2^31..2^32-1 it throws the same error. For a multiple of 2^32 it
     returns 0, which looks like EOF. For k·2^32 + r it reads only r bytes.
   The error carries a `code` but no errno.
3. `NODEFS.tryFSOperation` throws `new FS.ErrnoError(NODEFS.convertNodeCode(e))`. `convertNodeCode` returns
   `ERRNO_CODES[code]`, which is `undefined` for `ERR_OUT_OF_RANGE`; only `ASSERTIONS` builds stop there, at an
   assert. NODERAWFS's `_wrapNodeError` throws `new FS.ErrnoError(ERRNO_CODES[e.code])`, with the same result.
4. The syscall wrappers (`fd_write`, `fd_read`, …) catch the `ErrnoError` and return `e.errno`, i.e. `undefined`,
   which wasm reads as i32 0, "success". The out-parameter byte count is never written, so musl's `__stdio_write`
   uses whatever its stack slot held.

The same fallthrough applies to every Node error code `ERRNO_CODES` does not know (`ERR_*`, `EFTYPE`, …), on every
NODEFS operation. Example: an `open` that fails with an unmapped code returns fd 0 (stdin).

## 3. Observed

Host Node v26.3.0. A Lean 4 runtime built with emsdk 7.0.0 (wasm64), main on a pthread, NODEFS mounts.

| step | the program saw | on disk / in memory |
|---|---|---|
| Lean `IO.FS.writeBinFile` of 2^31-1 bytes (one `fwrite`) | success | correct |
| Lean `IO.FS.writeBinFile` of 2^31 bytes (one `fwrite`) | **success** | **2,040,391,584 bytes, wrong from byte 0** |
| Lean `IO.FS.readBinFile` of a 2.2e9-byte file (one `fread` of the file's size, then 1 KiB `fread`s to EOF) | **success, 2,307,092,960 bytes in total** | **more than the file holds; wrong from byte 0** |
| a 2.16 GB `std::ofstream` region save | success | a 2,960,045-byte file with no header |

Direct `fwrite`/`fread` calls over the limit fail the same way on every emsdk version: musl, `doWritev` and
`convertNodeCode` did not change. Only the `ofstream` save started failing with 7.0.0, whose libc++ 23.1.3
`basic_filebuf::xsputn` sends the whole buffer to one `fwrite`; with 6.0.5 it went out in buffer-sized pieces.

## 4. Reproduction

Node's own limits (Node v26.3.0, one call each on a 2^31+1-byte file):

```
writeSync length 2147483647: returned 2147483647
writeSync length 2147483648: threw RangeError code=ERR_OUT_OF_RANGE errno=undefined
readSync length 2147483647: returned 2147483647
readSync length 2147483648: threw RangeError code=ERR_OUT_OF_RANGE errno=undefined (Received -2147483648)
```

A C program that reaches it through Emscripten (a sketch; the tested reproductions are the Lean-level runs in §3):

```c
// emcc big.c -o big.js -O2 -sNODERAWFS -sALLOW_MEMORY_GROWTH -sMAXIMUM_MEMORY=4GB
#include <stdio.h>
#include <stdlib.h>

int main(void) {
  size_t n = ((size_t)1 << 31) + 4096; // just over Node's 2^31-1 per call
  unsigned char *buf = malloc(n);
  if (!buf) return 2;
  for (size_t i = 0; i < n; i++) buf[i] = (unsigned char)(i % 251);
  FILE *f = fopen("big.bin", "wb");
  size_t w = fwrite(buf, 1, n, f);
  int c = fclose(f);
  printf("fwrite: %zu of %zu, fclose: %d\n", w, n, c); // reports success
  // Compare big.bin on the host: its size and its bytes are wrong.
  return 0;
}
```

## 5. Expected

A transfer over 2^31-1 bytes either completes with the right bytes, or fails with an errno the program sees. It must
never report success for bytes it did not move.

## 6. The fix (the patch)

- **`NODEFS.doChunkedIO`:** a transfer longer than `MAX_IO_CHUNK` (1 GiB) is issued as chunks, each at its own
  position (`position + done`).
  - A null or undefined position, which a non-seekable NODERAWFS stream passes, goes unchanged to every chunk, so
    Node continues at the descriptor's offset.
  - A short or empty chunk ends the transfer with the bytes done so far, as one short call would.
  - A chunk that throws ends the call with that error, and the bytes earlier chunks moved are not reported. POSIX
    would return them first. A retry rewrites the same range of a seekable file; on a non-seekable stream it would
    repeat them.
  - A transfer of at most one chunk is the single call it was, so small I/O is unchanged.
  - Callers: `NODEFS.stream_ops.read`/`write` and NODERAWFS's `read`/`write`. `mmap`/`msync` go through
    `stream_ops`/`FS.read` and get it too.
- **No undefined errno:** `convertNodeCode` and NODERAWFS's `_wrapNodeError` fall back to `ERRNO_CODES['EIO']` for a
  code `ERRNO_CODES` does not map.
  - It is spelled through `ERRNO_CODES`, which both files already use, not as a library constant. So it works inside
    NODERAWFS's postset and on releases before main's const library symbols.
  - `convertNodeCode`'s `ASSERTIONS` assert stays, so a build with `ASSERTIONS` (the `-O0` default) still aborts there
    on an unmapped code. `EIO` is what other builds return; NODERAWFS returns it in both.
- **Why 1 GiB:** any size up to 2^31-1 works. A power of two well under the limit means no chunk sits at the int32
  edge.
- **What it does not change:**
  - `FS.readFile` still ignores a short read;
  - `doWritev` still gathers a multi-iovec write into one region-sized `Uint8Array` before the write (a memory cost,
    not a correctness one);
  - the WasmFS node backend (`#if WASMFS`) was not examined.

## 7. Tests to propose with it

- A `test_core` case for NODEFS and NODERAWFS: write 2^31 + 4096 bytes of a known pattern in one `fwrite`, read
  them back in one `fread`, and compare. It needs about 4.5 GB of RAM and 2 GB of disk, so maintainers may prefer it
  behind a "slow" or "large" marker.
- A cheap unit-level case: make one Node `fs` call throw an error with an unmapped `code`, and check that the syscall
  returns `EIO` rather than 0. Build it with `-sASSERTIONS=0`, or expect the assert's abort under `ASSERTIONS`.
