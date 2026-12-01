// The worker's reservation ladder (public/workers/lean.worker.js `createSharedMemory64`; HARDENING #99): a maximum
// the browser refuses falls to the next rung, and the worker reports the rung it made, in its progress line and
// in `ready.memory`. That report is the one fact a session's shortfall warning reads (lib/resident-session.ts: a session
// whose index entry raised its ceiling to 8 GiB says so when it got less), and no browser lane can make a large rung
// fail on demand. The REAL worker script runs in a vm sandbox (the runtime-locks.test.ts pattern) through a whole boot:
// its two runtime files are served and verified as chunks, its `WebAssembly.Memory` refuses a maximum above a limit as
// a browser that cannot reserve it does (a RangeError), and a stand-in glue runs only the runtime-initialized hook. A
// hook that reads more of the glue must tolerate its absence, as the other vm boot fixtures already require.
import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { resolveObjectURL } from "node:buffer";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { PROTOCOL } from "../../lib/client";

const GiB = 1073741824;
const MiB = 1048576;
const PAGE = 65536;
const workers = path.resolve(__dirname, "../../public/workers");

/** A stand-in for lean.js: no wasm. It gives the runtime-initialized hook what that hook calls (the stdout TTY, the
 * runtime's initialization exports, an ok IO result from lean_init_search_path) and runs it, as the glue does once its
 * runtime is up. In a function: the worker's own top-level names share the realm's scope. */
const GLUE = `"use strict";
(() => {
  const mod = self.Module;
  mod.TTY = { ttys: { [(5 << 8) | 0]: { ops: { put_char() {}, fsync() {} } } } };
  mod.getValue = () => 0;
  for (const name of ["_lean_initialize_runtime_module", "_lean_initialize", "_lean_io_mark_end_initialization", "_lean_init_task_manager_using", "_lean_init_search_path"]) mod[name] = () => 0;
  mod.onRuntimeInitialized();
})();
`;
const GLUE_BYTES = Buffer.from(GLUE, "utf8");
const WASM_BYTES = Buffer.from("\0asm: never instantiated by the stand-in glue");
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const file = (b: Buffer) => ({ bytes: b.length, sha256: sha256(b), chunks: [{ url: `/runtime/chunks/${sha256(b)}.0`, bytes: b.length, sha256: sha256(b) }] });
const RUNTIME = { buildId: `wasm64-${sha256(WASM_BYTES).slice(0, 16)}`, leanVersion: "4.36.0", files: { "lean.js": file(GLUE_BYTES), "lean.wasm": file(WASM_BYTES) } };

type Posted = { type: string; kind?: string; phase?: string; label?: string; ready?: { memory?: Record<string, unknown> }; error?: { code: string; message: string } };

/** The real worker in a sandbox whose shared Memory64 can be reserved up to `limitBytes` and no further. Returns what it
 * posted and every maximum asked of WebAssembly.Memory (the capability probe's 2 pages included), in order. */
function worker(limitBytes: number) {
  const posted: Posted[] = [];
  const asked: number[] = [];
  const handlers: Array<(e: { data: unknown }) => void> = [];
  class Memory {
    readonly buffer: { byteLength: number };
    constructor(d: { initial: bigint; maximum: bigint; shared: boolean; address: string }) {
      asked.push(Number(d.maximum) * PAGE);
      if (d.shared !== true || d.address !== "i64") throw new TypeError("the worker asked for something other than a shared Memory64");
      if (Number(d.maximum) * PAGE > limitBytes) throw new RangeError("WebAssembly.Memory(): could not allocate memory");
      this.buffer = { byteLength: Number(d.initial) * PAGE }; // only its size is read on this path
    }
  }
  const served = new Map([[RUNTIME.files["lean.js"].chunks[0]!.url, GLUE_BYTES], [RUNTIME.files["lean.wasm"].chunks[0]!.url, WASM_BYTES]]);
  const sandbox: Record<string, unknown> = {
    crypto, performance, Blob, URL, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console,
    WebAssembly: { validate: (bytes: BufferSource) => WebAssembly.validate(bytes), Memory },
    setTimeout, clearTimeout, setInterval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref(); return t; }, clearInterval,
    fetch: async (url: string) => {
      const bytes = served.get(url);
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    },
    navigator: { hardwareConcurrency: 8 },
    crossOriginIsolated: true,
  };
  sandbox.self = sandbox;
  sandbox.postMessage = (m: unknown) => posted.push(m as Posted);
  sandbox.addEventListener = (type: string, fn: (e: { data: unknown }) => void) => { if (type === "message") handlers.push(fn); };
  sandbox.importScripts = (url: string) => {
    if (!url.startsWith("blob:")) return vm.runInContext(readFileSync(path.join(workers, url), "utf8"), sandbox, { filename: url });
    // The verified lean.js the worker made a Blob URL of: its bytes are GLUE's (checked by size and type; the text is ours).
    const blob = resolveObjectURL(url);
    if (blob?.type !== "text/javascript" || blob.size !== GLUE_BYTES.length) throw new Error(`unexpected script ${url}`);
    return vm.runInContext(GLUE, sandbox, { filename: "lean.js (stand-in)" });
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
  posted.length = 0; // the worker's hello
  const boot = async (initialBytes: number, maximumCandidates: number[]) => {
    const msg = { protocol: PROTOCOL, type: "boot", requestId: "r1", config: { runtime: RUNTIME, memory: { initialBytes, maximumCandidates }, leanPath: "" } };
    for (const h of handlers) h({ data: msg });
    await vi.waitFor(() => expect(posted.some((m) => m.type === "ready" || m.type === "error")).toBe(true));
    return {
      reply: posted.find((m) => m.type === "ready" || m.type === "error")!,
      heapLine: posted.find((m) => m.kind === "progress" && m.phase === "memory")?.label,
      reservations: asked.slice(1), // after the capability probe's
      probe: asked[0],
    };
  };
  return { boot };
}

/** An 8 GiB ceiling on a device reporting 8 GB or more: memoryCandidates() under 8 GiB (lib/client.ts). */
const LADDER_8 = [8, 6, 4, 3].map((g) => g * GiB);

describe("the worker's reservation ladder reports the rung it made (HARDENING #99)", () => {
  it("a browser that refuses 8 GiB gives 6: the worker tries 8 then 6, and its heap line and ready.memory say 6 GiB", async () => {
    const b = await worker(6 * GiB).boot(3584 * MiB, LADDER_8);
    expect(b.probe).toBe(2 * PAGE);
    expect(b.reservations).toEqual([8 * GiB, 6 * GiB]);
    expect(b.heapLine).toBe("Shared Memory64 heap: 3584 MiB → 6 GiB max");
    expect(b.reply.error).toBeUndefined();
    expect(b.reply).toMatchObject({ type: "ready", ready: { memory: { initialBytes: 3584 * MiB, maximumBytes: 6 * GiB, currentBytes: 3584 * MiB } } });
  });

  it("a browser that grants 8 GiB reserves it at the first try", async () => {
    const b = await worker(16 * GiB).boot(3584 * MiB, LADDER_8);
    expect(b.reservations).toEqual([8 * GiB]);
    expect(b.reply).toMatchObject({ type: "ready", ready: { memory: { initialBytes: 3584 * MiB, maximumBytes: 8 * GiB } } });
  });

  it("a rung below the requested commit commits at most the rung, and ready.memory reports both as made", async () => {
    const b = await worker(3 * GiB).boot(3584 * MiB, LADDER_8);
    expect(b.reservations).toEqual([8 * GiB, 6 * GiB, 4 * GiB, 3 * GiB]);
    expect(b.heapLine).toBe("Shared Memory64 heap: 3072 MiB → 3 GiB max");
    expect(b.reply).toMatchObject({ type: "ready", ready: { memory: { initialBytes: 3 * GiB, maximumBytes: 3 * GiB } } });
  });

  it("when every rung is refused the boot fails MEMORY_FAILED, after trying each, largest first", async () => {
    const b = await worker(1 * GiB).boot(3584 * MiB, LADDER_8);
    expect(b.reservations).toEqual(LADDER_8);
    expect(b.reply).toMatchObject({ type: "error", error: { code: "MEMORY_FAILED" } });
    expect(b.heapLine).toBeUndefined();
  });
});
