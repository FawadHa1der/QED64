// Is a baked raw region whole? bake-snapshot asks before it compresses or indexes anything (HARDENING #96).
//
// `--incr-header-save` writes a v3 region: Lean's `CompactedRegion.save (allowClosures := true)`, in the toolchain
// fork's src/library/module.cpp (struct olean_header, write_lib_table). All integers little-endian:
//   [0,88)    the header: "olean" · version (3) · flags · Lean version (33 bytes) · githash (40 bytes) · base_addr (u64)
//   [88,96)   data_size (u64)
//   [96, 96 + data_size)  the compacted data
//   u32 num_closure_offsets, then that many u64 offsets
//   u32 num_libs, then for each library: base_addr (u64), u32 id length, the id bytes
// and nothing after it. The check reads the header and walks the trailer with positioned reads; it never reads the
// data, so a multi-GiB region costs a few small reads. It cannot tell wrong data bytes of the right length (the
// loader's own checks and the probes do that); it catches what a broken save leaves: a missing or foreign header, a
// short or long file, a trailer that does not add up.

import fs from "node:fs";

/** The fixed header plus data_size: where the data starts. */
export const REGION_V3_DATA_START = 96;

/**
 * Check that `file` is one whole v3 region. Never throws for a bad region; an unreadable file is a problem too.
 * @param {string} file
 * @returns {{ ok: true, bytes: number, dataSize: number, closures: number, libs: number } | { ok: false, bytes: number | null, problem: string }}
 */
export function checkRegionFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch (e) {
    return { ok: false, bytes: null, problem: `cannot open it (${e?.code ?? e?.message})` };
  }
  try {
    return checkOpenRegion(fd);
  } catch (e) {
    return { ok: false, bytes: null, problem: `cannot read it (${e?.code ?? e?.message})` };
  } finally {
    fs.closeSync(fd);
  }
}

function checkOpenRegion(fd) {
  const bytes = fs.fstatSync(fd).size;
  const bad = (problem) => ({ ok: false, bytes, problem });
  /** `n` bytes at `at`, or null when the file ends first. */
  const read = (at, n) => {
    if (at + n > bytes) return null;
    const b = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const k = fs.readSync(fd, b, got, n - got, at + got);
      if (k <= 0) return null;
      got += k;
    }
    return b;
  };
  const head = read(0, REGION_V3_DATA_START);
  if (!head) return bad(`${bytes} bytes, shorter than the ${REGION_V3_DATA_START}-byte v3 header`);
  if (head.toString("latin1", 0, 5) !== "olean") return bad(`${bytes} bytes with no "olean" magic (it starts ${head.subarray(0, 8).toString("hex")})`);
  if (head[5] !== 3 && head[5] !== 4) return bad(`version ${head[5]}, not the v3/v4 layout a bake writes`);
  const dataSize = head.readBigUInt64LE(88);
  if (dataSize > BigInt(bytes)) return bad(`data_size ${dataSize} is larger than the ${bytes}-byte file`);
  let at = REGION_V3_DATA_START + Number(dataSize);
  const closureCount = read(at, 4);
  if (!closureCount) return bad(`data_size ${dataSize} leaves no closure table in the ${bytes}-byte file`);
  const closures = closureCount.readUInt32LE(0);
  at += 4;
  if (closures * 8 > bytes - at) return bad(`the closure table (${closures} offsets at byte ${at}) runs past the ${bytes}-byte file`);
  at += closures * 8;
  const libCount = read(at, 4);
  if (!libCount) return bad(`no library table after the closure table (byte ${at} of ${bytes})`);
  const libs = libCount.readUInt32LE(0);
  at += 4;
  if (libs * 12 > bytes - at) return bad(`the library table (${libs} entries at byte ${at}) runs past the ${bytes}-byte file`);
  for (let i = 0; i < libs; i++) {
    const entry = read(at, 12);
    if (!entry) return bad(`library ${i} of ${libs} runs past the ${bytes}-byte file`);
    at += 12 + entry.readUInt32LE(8);
    if (at > bytes) return bad(`library ${i} of ${libs} runs past the ${bytes}-byte file`);
  }
  if (at !== bytes) return bad(`the region ends at byte ${at}, but the file has ${bytes} bytes`);
  return { ok: true, bytes, dataSize: Number(dataSize), closures, libs };
}
