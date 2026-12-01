// HARDENING #98, the exits a host call or the loop's start swallowed. The worker holds the runtime keepalive, so when
// Lean calls exit() on the runtime thread the glue calls no onExit:
// - inside `_lean_wasm_compile` or `_lean_wasm_load_snapshot_mem` it throws an ExitStatus out of the call (Lean's
//   out-of-memory panic is status 1; on a runtime with the kernel's W1 fix, 0049, that is how a thread created at the
//   heap's cap ends there). The worker used to reply with a RECOVERABLE COMPILE_CRASHED or SNAPSHOT_FAILED, so a
//   caller could go on with a runtime that had exited;
// - at the loop's start, callMain (PROXY_TO_PTHREAD) returns the status when Lean's main thread was not created (6,
//   EAGAIN, on 0049). The worker ignored it, and the session waited for the 22 s wedge verdict.
// Now each is the session's death at once, and the request's reply is unrecoverable.
//
// The REAL lean.worker.js in a vm sandbox (the raw-cache-busy.test.ts / front-door.test.ts pattern), with a fake
// module through the `frontDoor.host` hatch. No wasm, no browser.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { deathCause } from "../../lib/failure";

const workers = path.resolve(__dirname, "../../public/workers");
const ORIGIN = "http://localhost:5295";
/** A region the worker's magic check accepts: "olean", then deterministic bytes. */
const REGION = new Uint8Array(4096).map((_, i) => [0x6f, 0x6c, 0x65, 0x61, 0x6e][i] ?? (i * 7) & 0xff);
const GZ = new Uint8Array(zlib.gzipSync(REGION));

/** Emscripten's ExitStatus as the glue throws it (7.0.1 no longer makes it an Error). */
const exitStatus = (status: number) => ({ name: "ExitStatus", message: `Program terminated with exit(${status})`, status });

type Posted = { type: string; requestId?: string | null; kind?: string; code?: number | null; reason?: string; message?: string; mode?: string; text?: string; result?: Record<string, unknown>; error?: { code: string; message: string; recoverable: boolean } };
interface Hooks {
  frontDoor: { host(h: { state?: string; M?: unknown; memory?: unknown }): void; open(): boolean };
  liveness: { state(): unknown };
}

function leanWorker() {
  const posted: Posted[] = [];
  const listeners: Record<string, (e: { data: unknown }) => void> = {};
  const sandbox: Record<string, unknown> = {
    crypto, performance, Blob, URL, Headers, WebAssembly, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console,
    ReadableStream, WritableStream, TransformStream, DecompressionStream,
    setTimeout, clearTimeout, clearInterval,
    setInterval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref(); return t; },
    location: new URL(`${ORIGIN}/workers/lean.worker.js`),
    navigator: {}, // no OPFS: a load streams its region
    fetch: async () => {
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(GZ); c.close(); } });
      return { ok: true, status: 200, redirected: false, url: `${ORIGIN}/snapshots/x.snapz`, headers: new Headers({ "content-type": "application/octet-stream", "content-length": String(GZ.length) }), body };
    },
  };
  sandbox.self = sandbox;
  sandbox.postMessage = (m: Posted) => posted.push(m);
  sandbox.addEventListener = (type: string, fn: (e: { data: unknown }) => void) => { listeners[type] = fn; };
  sandbox.crossOriginIsolated = true;
  sandbox.importScripts = (name: string) => vm.runInContext(readFileSync(path.join(workers, name), "utf8"), sandbox, { filename: name });
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
  const hooks = (sandbox as { __qed64TestExports?: Hooks }).__qed64TestExports!;
  const deliver = (data: unknown) => listeners.message!({ data });
  const settled = (requestId: string) => posted.find((m) => m.requestId === requestId && (m.type === "error" || m.type === "result"));
  const deaths = () => posted.filter((m) => m.type === "event" && m.kind === "died");
  return { posted, hooks, deliver, settled, deaths };
}

/** A fake module for a compile: the two strings copy, and `_lean_wasm_compile` does what `compile` says. */
function compileModule(compile: () => bigint) {
  let next = 0x1000;
  return {
    stringToNewUTF8: () => (next += 64),
    _lean_mk_string: () => 0x9000n,
    _free: () => {},
    _lean_wasm_compile: compile,
    getValue: () => 0,
  };
}

const compileRequest = (requestId: string) => ({ protocol: 1, requestId, type: "compile", input: { source: "#eval 1" } });

describe("lean.worker.js: Lean's exit inside a compile is the session's death (HARDENING #98)", () => {
  it("an ExitStatus out of _lean_wasm_compile: an unrecoverable COMPILE_CRASHED, then one `died` (exit, its status), and the worker refuses more", () => {
    const w = leanWorker();
    w.hooks.frontDoor.host({ state: "ready", M: compileModule(() => { throw exitStatus(1); }) });
    w.deliver(compileRequest("c1"));
    const reply = w.settled("c1")!;
    expect(reply).toMatchObject({ type: "error", error: { code: "COMPILE_CRASHED", recoverable: false, message: "Lean exited with code 1 during a compile" } });
    expect(w.deaths()).toEqual([{ protocol: 1, type: "event", requestId: null, kind: "died", code: 1, reason: "exit", message: "Lean exited with code 1 during a compile", mode: "batch" }]);
    // The reply comes first, as after onAbort: a LeanSession reports the death once, from the reply.
    expect(w.posted.indexOf(reply)).toBeLessThan(w.posted.indexOf(w.deaths()[0]!));
    // What the page makes of the reply (LeanSession.died with the reply's code): the checker's own failure.
    expect(deathCause("COMPILE_CRASHED", reply.error!.message, { errorCode: "COMPILE_CRASHED" })).toMatchObject({ kind: "other", code: "COMPILE_CRASHED" });
    // The runtime is spent: the next request is refused, unrecoverable.
    w.deliver(compileRequest("c2"));
    expect(w.settled("c2")).toMatchObject({ type: "error", error: { code: "BAD_STATE", recoverable: false } });
    expect(w.deaths()).toHaveLength(1);
  });

  it("any other throw stays what it was: a recoverable COMPILE_CRASHED, no death, and the worker takes the next compile", () => {
    const w = leanWorker();
    let calls = 0;
    w.hooks.frontDoor.host({ state: "ready", M: compileModule(() => { calls += 1; throw new Error("boom"); }) });
    w.deliver(compileRequest("c1"));
    expect(w.settled("c1")).toMatchObject({ type: "error", error: { code: "COMPILE_CRASHED", recoverable: true, message: "boom" } });
    w.deliver(compileRequest("c2"));
    expect(w.settled("c2")).toMatchObject({ type: "error", error: { code: "COMPILE_CRASHED", recoverable: true } });
    expect(calls).toBe(2);
    expect(w.deaths()).toEqual([]);
  });

  it("an ExitStatus is told by its name, not by being an Error", () => {
    const w = leanWorker();
    w.hooks.frontDoor.host({ state: "ready", M: compileModule(() => { throw Object.assign(new Error("Program terminated with exit(1)"), { name: "ExitStatus", status: 1 }); }) });
    w.deliver(compileRequest("c1"));
    expect(w.settled("c1")).toMatchObject({ error: { code: "COMPILE_CRASHED", recoverable: false } });
    expect(w.deaths()).toHaveLength(1);
  });
});

describe("lean.worker.js: Lean's exit inside a snapshot load is the session's death (HARDENING #98)", () => {
  function loadWith(load: () => bigint) {
    const w = leanWorker();
    const freed: bigint[] = [];
    w.hooks.frontDoor.host({
      state: "ready",
      memory: { buffer: new SharedArrayBuffer(REGION.length + 64) },
      M: { _malloc: () => 16n, _free: (p: bigint) => { freed.push(p); }, _lean_wasm_load_snapshot_mem: load },
    });
    w.deliver({ protocol: 1, requestId: "s1", type: "loadSnapshot", input: { url: "/snapshots/x.snapz", name: "x.snap", expectedBytes: REGION.length } });
    return { w, freed };
  }

  it("an ExitStatus out of _lean_wasm_load_snapshot_mem: an unrecoverable SNAPSHOT_FAILED, then one `died` (exit, its status); the region is not freed", async () => {
    const { w, freed } = loadWith(() => { throw exitStatus(1); });
    await expect.poll(() => w.settled("s1"), { timeout: 10_000, interval: 10 }).toBeTruthy();
    const message = "Lean exited with code 1 during the load of snapshot 'x.snap'";
    expect(w.settled("s1")).toMatchObject({ type: "error", error: { code: "SNAPSHOT_FAILED", recoverable: false, message } });
    expect(w.deaths()).toEqual([{ protocol: 1, type: "event", requestId: null, kind: "died", code: 1, reason: "exit", message, mode: "batch" }]);
    expect(freed).toEqual([]); // the loader owns the region once called
    w.deliver({ protocol: 1, requestId: "s2", type: "loadSnapshot", input: { url: "/snapshots/x.snapz", name: "x.snap", expectedBytes: REGION.length } });
    expect(w.settled("s2")).toMatchObject({ type: "error", error: { code: "BAD_STATE", recoverable: true } });
    expect(w.deaths()).toHaveLength(1);
  });

  it("any other throw stays a recoverable SNAPSHOT_FAILED with no death", async () => {
    const { w } = loadWith(() => { throw new Error("stop: the region arrived"); });
    await expect.poll(() => w.settled("s1"), { timeout: 10_000, interval: 10 }).toBeTruthy();
    expect(w.settled("s1")).toMatchObject({ type: "error", error: { code: "SNAPSHOT_FAILED", recoverable: true, message: "stop: the region arrived" } });
    expect(w.deaths()).toEqual([]);
  });
});

describe("lean.worker.js: a loop whose start exited is the session's death (HARDENING #98)", () => {
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { processId: null, capabilities: {} } };
  const didOpen = { jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///A.lean", languageId: "lean4", version: 1, text: "A" } } };
  function armWith(callMain: () => unknown) {
    const w = leanWorker();
    w.deliver({ protocol: 1, type: "lsp", msg: initialize });
    w.deliver({ protocol: 1, type: "lsp", msg: didOpen });
    w.hooks.frontDoor.host({
      state: "ready",
      memory: { buffer: new SharedArrayBuffer(16 + (64 << 20)) },
      M: { _malloc: () => 0n, _lean_browser64_configure_input_ring: () => 0, _lean_wasm_shell_mark_preinitialized: () => {}, callMain },
    });
    w.deliver({ protocol: 1, requestId: "a1", type: "lsp-arm" });
    return w;
  }

  it("callMain returning 6 (Lean's main thread was not created): one `died` (start, code 6) at once, and no heartbeat or liveness loop", async () => {
    const w = armWith(() => 6);
    expect(w.deaths()).toEqual([{ protocol: 1, type: "event", requestId: null, kind: "died", code: 6, reason: "start", message: "Lean's main thread was not created: lean --worker exited with code 6 as it started", mode: "resident" }]);
    expect(w.posted.some((m) => m.kind === "log" && /\[front-door\] loop start failed: Lean's main thread was not created/.test(m.text ?? ""))).toBe(true);
    expect(w.hooks.frontDoor.open()).toBe(false);
    expect(w.hooks.liveness.state()).toBeNull();
    await new Promise((r) => setTimeout(r, 2200)); // past one heartbeat period
    expect(w.posted.filter((m) => m.kind === "heartbeat")).toEqual([]);
    expect(w.deaths()).toHaveLength(1);
  });

  it.each([["0", 0], ["undefined (a fake without a status)", undefined]])("callMain returning %s opens the loop as before", (_label, rc) => {
    const w = armWith(() => rc);
    expect(w.deaths()).toEqual([]);
    expect(w.hooks.frontDoor.open()).toBe(true);
    expect(w.hooks.liveness.state()).not.toBeNull();
  });
});
