// HARDENING #98 (kernel W1): at the wasm heap's cap Emscripten's __pthread_create gets NULL for a thread block, zeroes
// the start of memory anyway and hands the glue's spawnThread pthread_ptr 0. lean.worker.js wraps the glue's global
// spawnThread (from instrumentRuntimeMailbox, at preRun): pthread_ptr 0 dies once, in words lib/failure.ts reads as
// `oom`, and spawns nothing (6, EAGAIN), even when the death's own report throws. A spawn whose pthread_ptr is not a
// number or a BigInt (a glue that changed shape) passes through, counted, with one WARNING line. The tripwire, the
// guard's backup, reads the runtime's native-symbol table count (lean_wasm_symtab_stats(8)) on every liveness tick and
// dies when it leaves its boot value. The REAL worker script runs in vm sandboxes (the liveness.test.ts pattern), with
// a classic-script stand-in for the glue's two call sites and a fake module.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { deathCause } from "../../lib/failure";

interface Guard { wrapped: boolean; spawns: number; nullSpawns: number; oddSpawns: number; armedCount: number | null }
interface Hooks {
  NULL_THREAD_DEATH: string;
  state(): Guard;
  guardThreadSpawns(): Guard;
  armThreadTripwire(mod?: unknown): Guard;
  threadTripwire(mod?: unknown): boolean;
  threadGuardBootLine(g: Guard): string;
}
interface Liveness { instrumentRuntimeMailbox(): unknown; start(): void; stop(): void; step(): void }
interface Resident { attachRing(memory: unknown, ptr: number): void }
interface FrontDoorHost { host(h: { M?: unknown }): void }
type Posted = { type: string; kind?: string; reason?: string; code?: number | null; message?: string; mode?: string; stream?: string; text?: string };
type Params = { pthread_ptr?: number | bigint; [key: string]: unknown };

const workers = path.resolve(__dirname, "../../public/workers");
function loadWorker() {
  const posted: Posted[] = [];
  const sandbox: Record<string, unknown> = {
    crypto, performance, Blob, URL, WebAssembly, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console,
    setTimeout, clearTimeout, clearInterval,
    setInterval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref(); return t; },
    fetch: () => Promise.reject(new Error("no network in unit tests")),
  };
  sandbox.self = sandbox;
  sandbox.postMessage = (m: unknown) => posted.push(m as Posted);
  sandbox.addEventListener = () => {};
  sandbox.crossOriginIsolated = true;
  sandbox.importScripts = (name: string) => vm.runInContext(readFileSync(path.join(workers, name), "utf8"), sandbox, { filename: name });
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
  const x = (sandbox as { __qed64TestExports?: { threadGuard: Hooks; liveness: Liveness; resident: Resident; frontDoor: FrontDoorHost } }).__qed64TestExports!;
  return { sandbox, posted, guard: x.threadGuard, liveness: x.liveness, resident: x.resident, frontDoor: x.frontDoor };
}
const deaths = (posted: Posted[]) => posted.filter((m) => m.kind === "died");
const logLines = (posted: Posted[]) => posted.filter((m) => m.kind === "log").map((m) => m.text);
const goResident = (resident: Resident) => resident.attachRing({ buffer: new SharedArrayBuffer(1 << 16) }, 0);
/** The glue's two call sites as a classic script in the worker's global scope (lean.js cfeb0559's shapes): a top-level
 * `var spawnThread` called by its free name from ___pthread_create_js (BigInt arguments → Number, as
 * bigintToI53Checked does) and from the pthread message handler's spawn command. */
const GLUE = `
var spawned = [];
var spawnThread = threadParams => { spawned.push(threadParams.pthread_ptr); return 0; };
function ___pthread_create_js(pthread_ptr, attr, startRoutine, arg) {
  var threadParams = { startRoutine: Number(startRoutine), pthread_ptr: Number(pthread_ptr), arg: Number(arg), transferList: [] };
  return spawnThread(threadParams);
}
function onSpawnMessage(d) { spawnThread(d); }
`;
/** A module whose table count the test controls (lean_wasm_symtab_stats(8); every other key -1). */
const fakeModule = (count: { n: number }) => ({ _lean_wasm_symtab_stats: (key: number) => (key === 8 ? count.n : -1) });
const TRIP = (armed: number, now: number) => `out of memory: the runtime's memory at address 0 was overwritten (native-symbol table ${armed} → ${now} entries)`;
const ODD = "[boot] WARNING: thread guard: a spawn without a numeric pthread_ptr (the glue changed shape); passed through unguarded";

describe("thread guard: the glue's spawnThread, wrapped at preRun", () => {
  it("instrumentRuntimeMailbox wraps a glue's global spawnThread; a real pthread_ptr passes through both call sites with its result", () => {
    const w = loadWorker();
    vm.runInContext(GLUE, w.sandbox);
    const orig = w.sandbox.spawnThread;
    w.liveness.instrumentRuntimeMailbox();
    expect(w.sandbox.spawnThread).not.toBe(orig);
    expect(w.guard.state()).toMatchObject({ wrapped: true, spawns: 0, nullSpawns: 0, oddSpawns: 0 });
    const create = w.sandbox.___pthread_create_js as (...a: bigint[]) => number;
    expect(create(0x1c74868n, 0n, 1n, 2n)).toBe(0);
    (w.sandbox.onSpawnMessage as (d: Params) => void)({ pthread_ptr: 0x311ef70 });
    expect(w.sandbox.spawned).toEqual([0x1c74868, 0x311ef70]);
    expect(w.guard.state()).toMatchObject({ spawns: 2, nullSpawns: 0, oddSpawns: 0 });
    expect(deaths(w.posted)).toEqual([]);
  });

  it("pthread_ptr 0 through the glue's free-name call site: one death in the oom words, 6 (EAGAIN), nothing spawned", () => {
    const w = loadWorker();
    vm.runInContext(GLUE, w.sandbox);
    w.liveness.instrumentRuntimeMailbox();
    goResident(w.resident);
    const create = w.sandbox.___pthread_create_js as (...a: bigint[]) => number;
    expect(create(0n, 0n, 1n, 2n)).toBe(6);
    expect(w.sandbox.spawned).toEqual([]);
    expect(w.guard.NULL_THREAD_DEATH).toBe("out of memory: a new thread got no memory (pthread_ptr 0)");
    expect(deaths(w.posted)).toEqual([expect.objectContaining({ code: null, reason: "crash", mode: "resident", message: w.guard.NULL_THREAD_DEATH })]);
    expect(deathCause("crash", w.guard.NULL_THREAD_DEATH)).toMatchObject({ kind: "oom", code: "crash" });
    // The memory line comes first: one posted after `died` is lost once the page has disposed the session.
    const mem = w.posted.findIndex((m) => m.kind === "log" && /^\[mem\] null-thread: \d+ MiB$/.test(m.text ?? ""));
    expect(mem).toBeGreaterThanOrEqual(0);
    expect(mem).toBeLessThan(w.posted.findIndex((m) => m.kind === "died"));
    // A burst (three threads got NULL at once): each refused, still one death; the guard refuses only pthread_ptr 0.
    expect(create(0n, 0n, 1n, 2n)).toBe(6);
    (w.sandbox.onSpawnMessage as (d: Params) => void)({ pthread_ptr: 0 });
    expect(deaths(w.posted)).toHaveLength(1);
    expect(w.guard.state()).toMatchObject({ nullSpawns: 3, spawns: 3 });
    expect(create(0x1c74868n, 0n, 1n, 2n)).toBe(0);
    expect(w.sandbox.spawned).toEqual([0x1c74868]);
  });

  it("before the loop opens (a snapshot load, a compile) the death is the batch mode's; a BigInt 0n counts as 0", () => {
    const w = loadWorker();
    let calls = 0;
    w.sandbox.spawnThread = () => { calls += 1; return 0; };
    w.guard.guardThreadSpawns();
    expect((w.sandbox.spawnThread as (p: Params) => number)({ pthread_ptr: 0n })).toBe(6);
    expect(calls).toBe(0);
    expect(w.guard.state()).toMatchObject({ spawns: 1, nullSpawns: 1, oddSpawns: 0 });
    expect(deaths(w.posted)).toEqual([expect.objectContaining({ reason: "crash", mode: "batch", message: w.guard.NULL_THREAD_DEATH })]);
    // A BigInt that is not 0 is a real thread.
    expect((w.sandbox.spawnThread as (p: Params) => number)({ pthread_ptr: 0x1c74868n })).toBe(0);
    expect(calls).toBe(1);
  });

  it("a death that throws (postMessage refuses) still answers 6: the creating thread waits on that reply", () => {
    const w = loadWorker();
    let calls = 0;
    w.sandbox.spawnThread = () => { calls += 1; return 0; };
    w.guard.guardThreadSpawns();
    goResident(w.resident);
    const refused: Posted[] = [];
    w.sandbox.postMessage = (m: Posted) => { refused.push(m); throw new Error("DataCloneError: the port refused the message"); };
    const spawn = w.sandbox.spawnThread as (p: Params) => number;
    let rc: number | undefined;
    expect(() => { rc = spawn({ pthread_ptr: 0 }); }).not.toThrow();
    expect(rc).toBe(6);
    expect(refused.map((m) => m.kind)).toContain("died"); // the death was attempted, and its post threw
    expect(spawn({ pthread_ptr: 0 })).toBe(6); // the next one meets the latched death: 6 again
    expect(refused.filter((m) => m.kind === "died")).toHaveLength(1);
    expect(calls).toBe(0);
    expect(w.guard.state()).toMatchObject({ spawns: 2, nullSpawns: 2 });
  });

  it("a spawn without a number or BigInt pthread_ptr (the glue changed shape) passes through, counted, with one WARNING line", () => {
    const w = loadWorker();
    const seen: unknown[] = [];
    w.sandbox.spawnThread = (p: Params) => { seen.push(p); return 0; };
    w.guard.guardThreadSpawns();
    goResident(w.resident);
    const spawn = w.sandbox.spawnThread as (p: Params) => number;
    expect(spawn({ ptr: 0 })).toBe(0); // the field renamed: nothing here can tell a NULL block
    expect(spawn({ pthread_ptr: "0" } as unknown as Params)).toBe(0);
    expect(spawn({ pthread_ptr: null } as unknown as Params)).toBe(0);
    expect(seen).toEqual([{ ptr: 0 }, { pthread_ptr: "0" }, { pthread_ptr: null }]);
    expect(w.guard.state()).toMatchObject({ spawns: 3, nullSpawns: 0, oddSpawns: 3 });
    expect(logLines(w.posted)).toEqual([ODD]);
    expect(w.posted.filter((m) => m.kind === "log")).toEqual([expect.objectContaining({ type: "event", requestId: null, stream: "stderr", text: ODD })]);
    expect(deaths(w.posted)).toEqual([]);
    // The guard still holds for a spawn of the known shape.
    expect(spawn({ pthread_ptr: 0 })).toBe(6);
    expect(deaths(w.posted)).toHaveLength(1);
    expect(logLines(w.posted).filter((t) => t === ODD)).toHaveLength(1);
  });

  it("a glue without a global spawnThread, or with a read-only one, is left as built: no throw, not wrapped, a WARNING line", () => {
    const none = loadWorker();
    expect(() => none.liveness.instrumentRuntimeMailbox()).not.toThrow();
    expect(none.guard.state().wrapped).toBe(false);
    expect(none.sandbox.spawnThread).toBeUndefined();
    const ro = loadWorker();
    const fixed = () => 0;
    Object.defineProperty(ro.sandbox, "spawnThread", { value: fixed, writable: false, configurable: true });
    expect(() => ro.guard.guardThreadSpawns()).not.toThrow();
    expect(ro.guard.state().wrapped).toBe(false);
    expect(ro.sandbox.spawnThread).toBe(fixed);
    expect(ro.guard.threadGuardBootLine(ro.guard.state())).toMatch(/^\[boot\] WARNING: thread guard: /);
  });

  it("installs once: a second instrumentation does not wrap the wrapper", () => {
    const w = loadWorker();
    let calls = 0;
    w.sandbox.spawnThread = () => { calls += 1; return 0; };
    w.liveness.instrumentRuntimeMailbox();
    const wrapper = w.sandbox.spawnThread;
    w.liveness.instrumentRuntimeMailbox();
    expect(w.sandbox.spawnThread).toBe(wrapper);
    expect((w.sandbox.spawnThread as (p: Params) => number)({ pthread_ptr: 0x1000 })).toBe(0);
    expect(calls).toBe(1);
    expect(w.guard.state().spawns).toBe(1);
  });
});

describe("thread guard: the tripwire on the native-symbol table count", () => {
  it("arms with the count the runtime boots with; no export, a count of 0, or a read that throws leaves it unarmed", () => {
    expect(loadWorker().guard.armThreadTripwire(fakeModule({ n: 140861 })).armedCount).toBe(140861);
    expect(loadWorker().guard.armThreadTripwire({}).armedCount).toBeNull();
    expect(loadWorker().guard.armThreadTripwire(fakeModule({ n: 0 })).armedCount).toBeNull();
    expect(loadWorker().guard.armThreadTripwire({ _lean_wasm_symtab_stats: () => { throw new Error("trap"); } }).armedCount).toBeNull();
  });

  it("an unchanged count is silent; a count that leaves its boot value dies once, in the oom words naming both", () => {
    const w = loadWorker();
    const count = { n: 140861 };
    const mod = fakeModule(count);
    w.guard.armThreadTripwire(mod);
    goResident(w.resident);
    expect(w.guard.threadTripwire(mod)).toBe(false);
    count.n = 0;
    expect(w.guard.threadTripwire(mod)).toBe(true);
    expect(deaths(w.posted)).toEqual([expect.objectContaining({ code: null, reason: "crash", mode: "resident", message: TRIP(140861, 0) })]);
    expect(deathCause("crash", TRIP(140861, 0))).toMatchObject({ kind: "oom", code: "crash" });
    expect(logLines(w.posted)).toContainEqual(expect.stringMatching(/^\[mem\] tripwire: \d+ MiB$/));
    expect(w.guard.threadTripwire(mod)).toBe(false); // dead: never twice
    expect(deaths(w.posted)).toHaveLength(1);
  });

  it("any change trips, not only a drop: a count that moves to another non-zero value dies once, naming both", () => {
    for (const now of [140862, 140860, 2 ** 40]) {
      const w = loadWorker();
      const count = { n: 140861 };
      const mod = fakeModule(count);
      w.guard.armThreadTripwire(mod);
      goResident(w.resident);
      count.n = now;
      expect(w.guard.threadTripwire(mod)).toBe(true);
      expect(w.guard.threadTripwire(mod)).toBe(false);
      expect(deaths(w.posted)).toEqual([expect.objectContaining({ reason: "crash", mode: "resident", message: TRIP(140861, now) })]);
    }
  });

  it("a read that throws or is not a number is no trip; an unarmed tripwire never trips", () => {
    const w = loadWorker();
    w.guard.armThreadTripwire(fakeModule({ n: 140861 }));
    expect(w.guard.threadTripwire({ _lean_wasm_symtab_stats: () => { throw new Error("trap"); } })).toBe(false);
    expect(w.guard.threadTripwire({ _lean_wasm_symtab_stats: () => Number.NaN })).toBe(false);
    expect(w.guard.threadTripwire({})).toBe(false);
    const u = loadWorker();
    u.guard.armThreadTripwire({});
    expect(u.guard.threadTripwire(fakeModule({ n: 0 }))).toBe(false);
    expect(deaths(w.posted)).toEqual([]);
    expect(deaths(u.posted)).toEqual([]);
  });

  it("rides the liveness tick, checked before the mailbox kick: a trip ends the tick and every later one", () => {
    const w = loadWorker();
    const count = { n: 140861 };
    w.frontDoor.host({ M: fakeModule(count) });
    expect(w.guard.armThreadTripwire().armedCount).toBe(140861); // the worker's own module
    goResident(w.resident);
    let kicks = 0;
    w.sandbox.__emscripten_check_mailbox = () => { kicks += 1; };
    w.liveness.start();
    w.liveness.stop(); // the state stays; the steps below are the only ticks
    w.liveness.step();
    expect(kicks).toBe(1);
    expect(deaths(w.posted)).toEqual([]);
    count.n = 0;
    w.liveness.step();
    expect(kicks).toBe(1);
    expect(deaths(w.posted).map((d) => [d.reason, d.message])).toEqual([["crash", TRIP(140861, 0)]]);
    w.liveness.step();
    expect(kicks).toBe(1);
  });
});

describe("thread guard: the boot line and the wiring", () => {
  it("names what guards the session; only a glue it cannot wrap is a WARNING (the prefix the showcase and the heavy lanes match)", () => {
    const { guard } = loadWorker();
    expect(guard.threadGuardBootLine({ wrapped: true, spawns: 0, nullSpawns: 0, oddSpawns: 0, armedCount: 140861 }))
      .toBe("[boot] thread guard: spawnThread wrapped; tripwire armed at 140861 native-symbol table entries");
    expect(guard.threadGuardBootLine({ wrapped: true, spawns: 0, nullSpawns: 0, oddSpawns: 0, armedCount: null }))
      .toBe("[boot] thread guard: spawnThread wrapped; no tripwire (the runtime reports no native-symbol table)");
    expect(guard.threadGuardBootLine({ wrapped: false, spawns: 0, nullSpawns: 0, oddSpawns: 0, armedCount: 140861 }))
      .toBe("[boot] WARNING: thread guard: the glue has no writable global spawnThread, left as built; tripwire armed at 140861 native-symbol table entries");
  });

  it("the hatch's state is a copy: a reader cannot disarm the guard", () => {
    const w = loadWorker();
    w.guard.armThreadTripwire(fakeModule({ n: 140861 }));
    const s = w.guard.state();
    s.armedCount = null;
    s.wrapped = true;
    expect(w.guard.state()).toMatchObject({ wrapped: false, armedCount: 140861 });
  });

  it("preRun's instrumentation wraps; the runtime-initialized hook arms and logs right after M is set, before Lean's task manager; the tick checks first", () => {
    const src = readFileSync(path.join(workers, "lean.worker.js"), "utf8");
    const instrument = src.slice(src.indexOf("function instrumentRuntimeMailbox()"), src.indexOf("function mailboxBootLine("));
    expect(instrument).toContain("guardThreadSpawns();");
    // Located by a pattern: thread-budget.test.ts and stack-probe-slots.test.ts slice the source at the first
    // occurrence of the hook's literal name and call, so no new text may carry it.
    const hook = src.search(/onRuntimeInitialized\(\) \{/);
    expect(hook).toBeGreaterThan(0);
    const init = src.slice(hook, src.indexOf("onAbort(reason) {"));
    const arm = init.indexOf("threadGuardBootLine(armThreadTripwire(M))");
    expect(arm).toBeGreaterThan(init.indexOf("M = self.Module;"));
    expect(arm).toBeLessThan(init.indexOf("M._lean_init_task_manager_using(n)"));
    expect(init.indexOf("M = self.Module;")).toBeGreaterThan(0);
    const step = src.slice(src.indexOf("function livenessStep() {"), src.indexOf("function poolThreads() {"));
    expect(step.indexOf("if (threadTripwire()) return;")).toBeGreaterThan(0);
    expect(step.indexOf("if (threadTripwire()) return;")).toBeLessThan(step.indexOf("kickMailbox();"));
    // The guard's code sits above the hook, so a second hook literal would move those two tests' slice.
    expect(src.match(/onRuntimeInitialized\(\)/g)).toHaveLength(1);
  });
});
