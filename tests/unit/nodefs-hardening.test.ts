// hardenNodefs (pipeline/snapshot/nodefs-hardening.mjs, HARDENING #96): QED64's Node tools split every NODEFS read
// and write at 1 GiB, and an error code NODEFS cannot map becomes EIO instead of errno `undefined`, which the
// syscall layer returned to wasm as 0 ("success"): a 2.16 GB snapshot save "succeeded" with a 2,960,045-byte,
// headerless file (2026-11-30). The fakes stand in for the glue's NODEFS object; the last describe block runs a
// model of the glue's error chain (e4ef493's links) over a fake Node fs that refuses long calls the way Node 26's
// writeSync does, at a tiny slice size. tests/unit/runner-parent.test.ts and probe-env.test.ts check the wiring.
import { describe, expect, it } from "vitest";
import { EIO, NODEFS_SLICE, hardenNodefs } from "../../pipeline/snapshot/nodefs-hardening.mjs";
import { reservedHit } from "../../pipeline/snapshot/cli.mjs";

const GiB = 2 ** 30;
type Call = { self: unknown; stream: unknown; buffer: unknown; offset: number; length: number; position: unknown; rest: unknown[] };
type Op = (this: unknown, stream: unknown, buffer: unknown, offset: number, length: number, position: unknown, ...rest: unknown[]) => number;
type Fake = { convertNodeCode?: (e: { code?: string }) => number | undefined; stream_ops?: Record<string, Op>; leanHardened?: boolean };

/** A NODEFS whose stream ops record each call and answer `answer(call, index)` (default: every byte asked for). */
function fakeNodefs(answer?: (c: Call, i: number) => number) {
  const calls: Record<"read" | "write", Call[]> = { read: [], write: [] };
  const make = (op: "read" | "write"): Op => function (this: unknown, stream, buffer, offset, length, position, ...rest) {
    const c = { self: this, stream, buffer, offset, length, position, rest };
    calls[op].push(c);
    return answer ? answer(c, calls[op].length - 1) : length;
  };
  const codes: Record<string, number> = { ENOENT: 44, ENOSPC: 51 };
  const NODEFS: Fake = { stream_ops: { read: make("read"), write: make("write") }, convertNodeCode: (e) => codes[e.code ?? ""] };
  return { NODEFS, ops: NODEFS.stream_ops!, calls, lines: [] as string[] };
}
const harden = (f: ReturnType<typeof fakeNodefs>, extra: Record<string, unknown> = {}) => hardenNodefs(f.NODEFS, { log: (l: string) => f.lines.push(l), ...extra });
const STREAM = { nfd: 7 };
const BUF = { buffer: "the wasm heap" };

describe("hardenNodefs: transfers reach Node in slices of at most 1 GiB", () => {
  it("the slice is 1 GiB, well under Node's 2^31-1 bytes per call", () => {
    expect(NODEFS_SLICE).toBe(GiB);
    expect(NODEFS_SLICE).toBeLessThan(2 ** 31 - 1);
  });

  it("a transfer of at most one slice reaches Node as it was asked: `this`, every argument and the answer", () => {
    const f = fakeNodefs();
    expect(harden(f)).toBe(true);
    for (const length of [0, 100, GiB]) expect(f.ops.write!.call(f.ops, STREAM, BUF, 7, length, 5, "extra")).toBe(length);
    expect(f.calls.write.map((c) => [c.self, c.stream, c.buffer, c.offset, c.length, c.position, c.rest])).toEqual([
      [f.ops, STREAM, BUF, 7, 0, 5, ["extra"]],
      [f.ops, STREAM, BUF, 7, 100, 5, ["extra"]],
      [f.ops, STREAM, BUF, 7, GiB, 5, ["extra"]],
    ]);
  });

  it("a 2.5 GiB write (the whole-Mathlib save's size class) is three calls, each at its own offset and position", () => {
    const f = fakeNodefs();
    harden(f);
    const length = 2.5 * GiB;
    expect(f.ops.write!.call(f.ops, STREAM, BUF, 64, length, 1000)).toBe(length);
    expect(f.calls.write.map((c) => [c.offset, c.length, c.position])).toEqual([
      [64, GiB, 1000],
      [64 + GiB, GiB, 1000 + GiB],
      [64 + 2 * GiB, 0.5 * GiB, 1000 + 2 * GiB],
    ]);
    expect(f.calls.write.every((c) => c.self === f.ops && c.stream === STREAM && c.buffer === BUF)).toBe(true);
  });

  it("reads are split the same way (a by-path region load is one read of the whole file)", () => {
    const f = fakeNodefs();
    harden(f);
    expect(f.ops.read!.call(f.ops, STREAM, BUF, 0, 2 * GiB + 1, 0)).toBe(2 * GiB + 1);
    expect(f.calls.read.map((c) => [c.offset, c.length, c.position])).toEqual([[0, GiB, 0], [GiB, GiB, GiB], [2 * GiB, 1, 2 * GiB]]);
  });

  it("a short slice ends the call with the bytes done so far, as one short call would (a read at the end of the file)", () => {
    const f = fakeNodefs((c, i) => (i === 1 ? 12345 : c.length));
    harden(f);
    expect(f.ops.read!.call(f.ops, STREAM, BUF, 0, 3 * GiB, 0)).toBe(GiB + 12345);
    expect(f.calls.read).toHaveLength(2);
  });

  it("an empty or non-numeric slice ends the call too, never a loop", () => {
    const zero = fakeNodefs((c, i) => (i === 1 ? 0 : c.length));
    harden(zero);
    expect(zero.ops.write!.call(zero.ops, STREAM, BUF, 0, 3 * GiB, 0)).toBe(GiB);
    expect(zero.calls.write).toHaveLength(2);
    const odd = fakeNodefs(() => undefined as unknown as number);
    harden(odd);
    expect(odd.ops.write!.call(odd.ops, STREAM, BUF, 0, 3 * GiB, 0)).toBe(0);
    expect(odd.calls.write).toHaveLength(1);
  });

  it("a slice that throws ends the call with that error: nothing is reported as written", () => {
    const enospc = Object.assign(new Error("ENOSPC"), { errno: 51 });
    const f = fakeNodefs((c, i) => { if (i === 1) throw enospc; return c.length; });
    harden(f);
    expect(() => f.ops.write!.call(f.ops, STREAM, BUF, 0, 3 * GiB, 0)).toThrow(enospc);
    expect(f.calls.write).toHaveLength(2);
  });

  it("a null or undefined position reaches every slice unchanged (Node then continues at the descriptor's offset)", () => {
    for (const position of [undefined, null]) {
      const f = fakeNodefs();
      harden(f);
      expect(f.ops.write!.call(f.ops, STREAM, BUF, 0, 2 * GiB + 2, position)).toBe(2 * GiB + 2);
      expect(f.calls.write.map((c) => c.position)).toEqual([position, position, position]);
    }
  });

  it("a BigInt position (never passed by the glue) makes a long call throw, never slices all at one offset", () => {
    const f = fakeNodefs();
    harden(f);
    expect(() => f.ops.write!.call(f.ops, STREAM, BUF, 0, 2 * GiB + 2, 0n)).toThrow(TypeError);
    expect(f.calls.write).toHaveLength(0); // 0n + 0 already throws: nothing went out
    expect(f.ops.write!.call(f.ops, STREAM, BUF, 0, 100, 5n)).toBe(100); // one slice: passed as it was
  });
});

describe("hardenNodefs: a Node error code NODEFS cannot map becomes EIO", () => {
  it("a mapped code keeps its errno; an unmapped one is EIO (29), with one line per code", () => {
    const f = fakeNodefs();
    harden(f);
    const convert = f.NODEFS.convertNodeCode!;
    expect(convert({ code: "ENOENT" })).toBe(44);
    expect(convert({ code: "ERR_OUT_OF_RANGE" })).toBe(EIO);
    expect(convert({ code: "ERR_OUT_OF_RANGE" })).toBe(EIO);
    expect(convert({ code: "EFTYPE" })).toBe(EIO);
    expect(convert({})).toBe(EIO);
    expect(EIO).toBe(29);
    expect(f.lines).toEqual([
      "node-runner: Node error code ERR_OUT_OF_RANGE has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)",
      "node-runner: Node error code EFTYPE has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)",
      "node-runner: Node error code undefined has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)",
    ]);
    for (const line of f.lines) expect(reservedHit(line), line).toBeNull(); // docs/CLI-CONTRACT.md: no reserved substring
  });

  it("the lines name the calling tool", () => {
    const f = fakeNodefs();
    harden(f, { who: "snapshot-probe" });
    f.NODEFS.convertNodeCode!({ code: "ERR_OUT_OF_RANGE" });
    expect(f.lines).toEqual(["snapshot-probe: Node error code ERR_OUT_OF_RANGE has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)"]);
  });
});

describe("hardenNodefs: once per NODEFS, and loud when it cannot", () => {
  it("a NODEFS the runtime already hardened (its leanHardened marker) is left alone", () => {
    const f = fakeNodefs();
    f.NODEFS.leanHardened = true;
    const { read, write } = f.ops;
    const convert = f.NODEFS.convertNodeCode;
    expect(harden(f)).toBe(false);
    expect([f.ops.read, f.ops.write, f.NODEFS.convertNodeCode]).toEqual([read, write, convert]);
    expect(f.lines).toEqual([]);
  });

  it("a second call changes nothing: still three slices for 2.5 GiB, not slices of slices", () => {
    const f = fakeNodefs();
    expect(harden(f)).toBe(true);
    expect(f.NODEFS.leanHardened).toBe(true);
    const wrapped = f.ops.write;
    expect(harden(f)).toBe(false);
    expect(f.ops.write).toBe(wrapped);
    f.ops.write!.call(f.ops, STREAM, BUF, 0, 2.5 * GiB, 0);
    expect(f.calls.write).toHaveLength(3);
  });

  it("a glue that lacks a member the fix wraps gets one WARNING naming it, and no marker", () => {
    const f = fakeNodefs();
    delete f.NODEFS.convertNodeCode;
    expect(harden(f)).toBe(true); // the stream ops are still split
    expect(f.lines).toEqual(["node-runner: WARNING — this runtime's NODEFS has no convertNodeCode; a file transfer over 2^31-1 bytes through it is not made safe (HARDENING #96)"]);
    expect(f.NODEFS.leanHardened).toBeUndefined();
    const bare = { NODEFS: {} as Fake, lines: [] as string[] };
    expect(hardenNodefs(bare.NODEFS, { log: (l: string) => bare.lines.push(l) })).toBe(false);
    expect(bare.lines).toEqual(["node-runner: WARNING — this runtime's NODEFS has no convertNodeCode, stream_ops.read, stream_ops.write; a file transfer over 2^31-1 bytes through it is not made safe (HARDENING #96)"]);
    for (const line of [...f.lines, ...bare.lines]) expect(reservedHit(line), line).toBeNull();
  });

  it("no NODEFS at all: nothing to do, no throw", () => {
    expect(hardenNodefs(undefined)).toBe(false);
    expect(hardenNodefs(null)).toBe(false);
  });
});

describe("a model of the glue's chain over a fake Node fs that refuses long calls (slice 4 bytes, Node's limit 5)", () => {
  // Emscripten's NODEFS, reduced to the links of the chain (src/lib/libnodefs.js; e4ef493's lean.js): one fs call per
  // stream op inside tryFSOperation, which throws ErrnoError(convertNodeCode(e)); the syscall returns that errno.
  const LIMIT = 5;
  function glue() {
    const disk = new Uint8Array(64);
    const fs = {
      writeSync(_fd: number, src: Uint8Array, _o: number, length: number, position: number) {
        if (length > LIMIT) throw Object.assign(new RangeError(`The value of "length" is out of range. It must be <= ${LIMIT}`), { code: "ERR_OUT_OF_RANGE" });
        disk.set(src.subarray(0, length), position);
        return length;
      },
      readSync(_fd: number, dst: Uint8Array, _o: number, length: number, position: number) {
        if (length > LIMIT) throw Object.assign(new RangeError(`The value of "length" is out of range. It must be <= ${LIMIT}`), { code: "ERR_OUT_OF_RANGE" });
        dst.set(disk.subarray(position, position + length));
        return length;
      },
    };
    class ErrnoError extends Error {
      errno: number | undefined;
      constructor(errno: number | undefined) { super(`errno ${errno}`); this.errno = errno; }
    }
    const NODEFS = {
      convertNodeCode(e: { code?: string }): number | undefined { return ({ ENOENT: 44 } as Record<string, number>)[e.code ?? ""]; },
      tryFSOperation<T>(f: () => T): T {
        try { return f(); } catch (e) { const err = e as { code?: string }; if (!err.code) throw e; throw new ErrnoError(NODEFS.convertNodeCode(err)); }
      },
      stream_ops: {
        write(this: unknown, _s: unknown, heap: Uint8Array, offset: number, length: number, position: number): number {
          return NODEFS.tryFSOperation(() => fs.writeSync(3, heap.subarray(offset, offset + length), 0, length, position));
        },
        read(this: unknown, _s: unknown, heap: Uint8Array, offset: number, length: number, position: number): number {
          return NODEFS.tryFSOperation(() => fs.readSync(3, heap.subarray(offset, offset + length), 0, length, position));
        },
      },
    };
    /** fd_write's shape: the errno of a failed op, else 0 and the count. */
    const syscall = (op: "read" | "write", heap: Uint8Array, length: number) => {
      try { return { errno: 0, count: NODEFS.stream_ops[op].call(NODEFS.stream_ops, {}, heap, 0, length, 0) }; } catch (e) { return { errno: (e as ErrnoError).errno, count: undefined }; }
    };
    return { NODEFS, disk, syscall };
  }
  const bytes = Uint8Array.from({ length: 11 }, (_, i) => 100 + i);

  it("unhardened, an 11-byte write reports errno undefined: the value fd_write returned to wasm as 0, \"success\"", () => {
    const g = glue();
    expect(g.syscall("write", bytes, 11)).toEqual({ errno: undefined, count: undefined });
    expect(g.disk.subarray(0, 11)).toEqual(new Uint8Array(11)); // nothing was written
  });

  it("hardened, the same write and a read back are byte-exact, in slices", () => {
    const g = glue();
    expect(hardenNodefs(g.NODEFS, { slice: 4, log: () => {} })).toBe(true);
    expect(g.syscall("write", bytes, 11)).toEqual({ errno: 0, count: 11 });
    expect(g.disk.subarray(0, 11)).toEqual(bytes);
    const back = new Uint8Array(11);
    expect(g.syscall("read", back, 11)).toEqual({ errno: 0, count: 11 });
    expect(back).toEqual(bytes);
  });

  it("hardened, a long call that still fails is EIO, never errno undefined", () => {
    const g = glue();
    const lines: string[] = [];
    hardenNodefs(g.NODEFS, { slice: 8, log: (l: string) => lines.push(l) }); // a slice above the fake's limit
    expect(g.syscall("write", bytes, 11)).toEqual({ errno: EIO, count: undefined });
    expect(lines).toEqual(["node-runner: Node error code ERR_OUT_OF_RANGE has no errno in this runtime's NODEFS; it is reported as EIO (29) (HARDENING #96)"]);
  });
});
