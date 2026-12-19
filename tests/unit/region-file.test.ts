// checkRegionFile (pipeline/snapshot/region-file.mjs, HARDENING #96): bake-snapshot's check that a raw region is one
// whole v3 region before it is compressed or indexed. The v3 layout is the toolchain fork's
// `CompactedRegion.save (allowClosures := true)` (src/library/module.cpp): the 88-byte olean header, data_size, the
// data, the closure table, the library table, and nothing after. A 2.16 GB save once left a 2,960,045-byte file with
// no header that the bake compressed and indexed as a success (2026-11-30).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REGION_V3_DATA_START, checkRegionFile } from "../../pipeline/snapshot/region-file.mjs";

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-region-file-")); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

type Lib = { base: bigint; id: string };
/** The header as module.cpp writes it, with `dataSize` at [88,96). */
function header(dataSize: bigint, { magic = "olean", version = 3 } = {}): Buffer {
  const h = Buffer.alloc(REGION_V3_DATA_START);
  h.write(magic, 0, "latin1");
  h[5] = version;
  h.write("4.36.0", 7, "latin1");
  h.write("e4ef4938a3b0d4c2c0b5", 40, "latin1");
  h.writeBigUInt64LE(0x7a1b_0000_0000n, 80);
  h.writeBigUInt64LE(dataSize, 88);
  return h;
}
/** The closure table and the library table. */
function trailer(closures: bigint[] = [], libs: Lib[] = []): Buffer {
  const parts: Buffer[] = [];
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };
  parts.push(u32(closures.length));
  for (const c of closures) { const b = Buffer.alloc(8); b.writeBigUInt64LE(c, 0); parts.push(b); }
  parts.push(u32(libs.length));
  for (const l of libs) {
    const b = Buffer.alloc(12);
    b.writeBigUInt64LE(l.base, 0);
    b.writeUInt32LE(Buffer.byteLength(l.id), 8);
    parts.push(b, Buffer.from(l.id));
  }
  return Buffer.concat(parts);
}
function region(data = Buffer.from("compacted objects, 8-aligned"), closures: bigint[] = [], libs: Lib[] = []): Buffer {
  return Buffer.concat([header(BigInt(data.length)), data, trailer(closures, libs)]);
}
let n = 0;
function file(bytes: Buffer | string): string {
  const p = path.join(tmp, `case-${n++}.snap`);
  fs.writeFileSync(p, bytes);
  return p;
}

describe("checkRegionFile: a whole v3 region", () => {
  it("no closures, no libraries", () => {
    const r = region();
    expect(checkRegionFile(file(r))).toEqual({ ok: true, bytes: r.length, dataSize: 28, closures: 0, libs: 0 });
  });

  it("closure offsets and libraries (the relocation table a closure-bearing environment writes)", () => {
    const r = region(Buffer.alloc(4096, 7), [8n, 4000n], [{ base: 0x10000n, id: "lean.wasm" }, { base: 0x20000n, id: "" }]);
    expect(checkRegionFile(file(r))).toEqual({ ok: true, bytes: r.length, dataSize: 4096, closures: 2, libs: 2 });
  });

  it("empty data is still a region", () => {
    expect(checkRegionFile(file(region(Buffer.alloc(0))))).toMatchObject({ ok: true, dataSize: 0 });
  });

  it("Lean v4.37.0 version 4 regions use the same layout and pass", () => {
    const data = Buffer.from("compacted v4 objects, 8-aligned!");
    const r = Buffer.concat([header(BigInt(data.length), { version: 4 }), data, trailer([8n], [{ base: 0x10000n, id: "lean.wasm" }])]);
    expect(checkRegionFile(file(r))).toEqual({ ok: true, bytes: r.length, dataSize: data.length, closures: 1, libs: 1 });
  });
});

describe("checkRegionFile: what a broken save leaves is refused, saying what failed", () => {
  const problem = (bytes: Buffer | string) => {
    const r = checkRegionFile(file(bytes));
    expect(r.ok).toBe(false);
    return (r as { problem: string }).problem;
  };

  it("an empty file, and one shorter than the header", () => {
    expect(problem("")).toBe("0 bytes, shorter than the 96-byte v3 header");
    expect(problem(region().subarray(0, 95))).toBe("95 bytes, shorter than the 96-byte v3 header");
  });

  it("no olean magic: a stand-in of the size of the 2026-11-30 incident's headerless file", () => {
    expect(problem(Buffer.alloc(2_960_045, 0x4c))).toBe('2960045 bytes with no "olean" magic (it starts 4c4c4c4c4c4c4c4c)');
  });

  it("another layout version (a v2 .olean, or a later format this check does not know)", () => {
    expect(problem(Buffer.concat([header(4n, { version: 2 }), Buffer.alloc(4)]))).toBe("version 2, not the v3/v4 layout a bake writes");
    expect(problem(Buffer.concat([header(4n, { version: 5 }), Buffer.alloc(4)]))).toBe("version 5, not the v3/v4 layout a bake writes");
  });

  it("data_size larger than the file: a save cut short", () => {
    const r = region(Buffer.alloc(1000));
    expect(problem(r.subarray(0, 500))).toBe("data_size 1000 is larger than the 500-byte file");
    expect(problem(Buffer.concat([header(1n << 63n), Buffer.alloc(8)]))).toBe("data_size 9223372036854775808 is larger than the 104-byte file");
  });

  it("the file ends inside the data's last bytes or before the closure table", () => {
    const r = region(Buffer.alloc(100));
    expect(problem(r.subarray(0, 96 + 100 + 2))).toBe("data_size 100 leaves no closure table in the 198-byte file");
  });

  it("a closure table or library table that runs past the end", () => {
    const withClosures = region(Buffer.alloc(16), [1n, 2n, 3n]);
    expect(problem(withClosures.subarray(0, withClosures.length - 12))).toBe(`the closure table (3 offsets at byte 116) runs past the ${withClosures.length - 12}-byte file`);
    const noLibTable = Buffer.concat([header(16n), Buffer.alloc(16), trailer().subarray(0, 4)]);
    expect(problem(noLibTable)).toBe("no library table after the closure table (byte 116 of 116)");
    const garbageCount = Buffer.concat([header(16n), Buffer.alloc(16), Buffer.from([0, 0, 0, 0]), Buffer.from([0xff, 0xff, 0xff, 0xff])]);
    expect(problem(garbageCount)).toBe("the library table (4294967295 entries at byte 120) runs past the 120-byte file");
    const libs = region(Buffer.alloc(16), [], [{ base: 1n, id: "a-library-id" }]);
    expect(problem(libs.subarray(0, libs.length - 3))).toBe(`library 0 of 1 runs past the ${libs.length - 3}-byte file`);
  });

  it("bytes after the library table", () => {
    const r = region();
    expect(problem(Buffer.concat([r, Buffer.from("junk")]))).toBe(`the region ends at byte ${r.length}, but the file has ${r.length + 4} bytes`);
  });

  it("a file that cannot be opened or read is a problem, never a throw", () => {
    expect(checkRegionFile(path.join(tmp, "missing.snap"))).toEqual({ ok: false, bytes: null, problem: "cannot open it (ENOENT)" });
    const whole = file(region());
    const failing = vi.spyOn(fs, "readSync").mockImplementation(() => { throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); });
    try {
      expect(checkRegionFile(whole)).toEqual({ ok: false, bytes: null, problem: "cannot read it (EIO)" });
    } finally {
      failing.mockRestore();
    }
    expect(checkRegionFile(whole).ok).toBe(true);
    const dir = path.join(tmp, "a-directory.snap");
    fs.mkdirSync(dir);
    const r = checkRegionFile(dir);
    expect(r.ok).toBe(false);
  });
});

describe("checkRegionFile: a region over 2 GiB is checked with a few small reads", () => {
  it("a sparse 2.15 GB region (data_size 2^31 + 4096): whole, read in under 1 KiB", () => {
    const dataSize = 2 ** 31 + 4096;
    const p = path.join(tmp, "big.snap");
    const fd = fs.openSync(p, "w");
    try {
      fs.writeSync(fd, header(BigInt(dataSize)), 0, REGION_V3_DATA_START, 0);
      const t = trailer([16n], [{ base: 0x10000n, id: "lean.wasm" }]);
      fs.writeSync(fd, t, 0, t.length, REGION_V3_DATA_START + dataSize); // the data between stays a hole
    } finally {
      fs.closeSync(fd);
    }
    const reads = vi.spyOn(fs, "readSync");
    try {
      const r = checkRegionFile(p);
      expect(r).toEqual({ ok: true, bytes: REGION_V3_DATA_START + dataSize + 4 + 8 + 4 + 12 + 9, dataSize, closures: 1, libs: 1 });
      const read = reads.mock.calls.reduce((sum, c) => sum + Number((c as unknown[])[3]), 0); // readSync(fd, buffer, offset, length, position)
      expect(read).toBeLessThan(1024);
    } finally {
      reads.mockRestore();
      fs.rmSync(p, { force: true });
    }
  });
});
