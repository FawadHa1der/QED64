// A resident FileWorker exit is a precise, immediate `died` reason "exit"
// (docs/HARDENING.md #52, the exit hook), proven against the REAL glue and the REAL worker
// script under Node by pipeline/snapshot/fileworker-exit-probe.mjs — one
// process per scenario (the glue evaluates once per global). Each run boots
// the stage1 runtime + init snapshot (~0.5 min) and holds the host's single
// heavy-wasm slot: the probe waits for it (no browser, no node-runner, no
// other `node --stack-size=8192`, free+inactive ≥ 14 GB), so run this file
// on its own:  npx vitest run tests/integration/fileworker-exit.test.ts
//
// The same harness gates HARDENING #98's thread guard on the real glue: every
// run checks that it wrapped spawnThread and armed the tripwire, and the
// null-thread scenario caps the heap at 1 GiB and runs the kernel's M1 program
// in the open document, so that a thread creation meets the cap for real,
// with the guard and without it (--no-guard, the control). What that creation
// must end in is a fact about the runtime, which the probe reads before the
// run (`w1Fix`): before the kernel's W1 fix, a NULL block (the start of memory
// zeroed, pthread_ptr 0) that the guard refuses, and without the guard threads
// on the zeroed block and the tripwire's death; with the fix (the release.json
// beside the artifact has kernel.patch 0049 or later), Lean's out-of-memory
// panic in both runs. QED64_RUNTIME_W1_FIXED=1 declares a runtime with the fix
// that has no release.json (a prototype or a build tree).
//
// QED64_SLOW=1 adds the long controls (an idle session's stall is caught only
// after the next edit, as "wedged"; an exit from an elaboration task is never
// caught).
// The inputs are QED64_LEAN_ARTIFACT (the stage1 tree) and QED64_INIT_SNAP (its
// init.snap), with no default since contract 5; without them the suite skips
// and names the variables. Point them at an adoption's work/adopt/<id>/artifact
// and work/adopt/<id>/snapshot/init.snap.

import { describe, expect, test } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toolPath } from "../../pipeline/toolchain/artifact-paths.mjs";
import { deathCause } from "../../lib/failure";

const root = path.resolve(__dirname, "../..");
const probe = path.join(root, "pipeline/snapshot/fileworker-exit-probe.mjs");
const artifact = toolPath({ env: "QED64_LEAN_ARTIFACT" })?.path ?? "";
const snap = toolPath({ env: "QED64_INIT_SNAP" })?.path ?? "";
const ready = !!artifact && !!snap && existsSync(path.join(artifact, "bin/lean.js")) && existsSync(snap);
if (!ready) console.warn("fileworker-exit: skipped — set QED64_LEAN_ARTIFACT (a stage1 dir) and QED64_INIT_SNAP (its init.snap)");
const slow = process.env.QED64_SLOW === "1";
const nullThread = ["--scenario", "null-thread", ...(process.env.QED64_RUNTIME_W1_FIXED === "1" ? ["--w1-fixed"] : [])];
const describeIf = ready ? describe : describe.skip;
const TIMEOUT = 40 * 60_000; // a run is ~1 min; the rest is the probe's wait (≤ 20 min) for the heavy slot

interface Died { code: number | null; reason: string; mode: string; message: string; afterTriggerMs: number | null }
interface GuardState { wrapped: boolean; spawns: number; nullSpawns: number; oddSpawns: number; armedCount: number | null }
interface Glue { EXITSTATUS: number; keepalive: number; pthreads: number; unused: number; threadAtZero: boolean }
interface Verdict {
  ok: boolean;
  why: string;
  hookInstalled: boolean;
  guard: boolean;
  threadGuard: GuardState | null;
  proxiedExits: { name: string; index: number; code: number }[];
  onExitCalls: { code: number }[];
  died: Died[];
  latencyMs?: number | null;
  checks?: Record<string, boolean>;
  postDeath?: { lsp: number; status: number; heartbeat: number; died: number; ringWriteAfterDeath: string };
  idle?: {
    diedWithinIdle: boolean;
    glue: { EXITSTATUS: number; keepalive: number };
    worker: { frontDoor: { phase: string; liveness?: { probes: number; answered: number } } };
  };
  afterEdit?: { reason: string; code: number | null; afterEditMs: number } | null;
  compile?: { type?: string; error?: { code: string; message: string } };
  // HARDENING #98's null-thread scenario.
  nullThread?: {
    capMiB: number;
    threads: number;
    w1Fix: { fixed: boolean; source: string };
    death: string | null;
    latencyMs: number | null;
    atTrigger: { heapMiB: number | null; symtabCount: number | null; spawns: number };
    atDeath: { heapMiB: number | null; symtabCount: number | null; glue: Glue; threadGuard: GuardState | null };
    spawns: { total: number; afterTrigger: number; nullBlocks: { n: number; afterTriggerMs: number; rc: number | null }[] };
    firstNullToDeathMs: number | null;
    uncleanBeforeDeath: { afterTriggerMs: number; text: string }[];
    afterDeath: { unclean: { afterDeathMs: number; text: string }[]; errors: { code: string }[]; logs: string[] };
    panics: { afterTriggerMs: number; text: string }[];
  };
}

/** One probe process. Asynchronous on purpose: a run takes 10-20 s after up to 20 min of waiting for the heavy slot,
 * and a synchronous child blocks this vitest worker's event loop, whose calls to the runner time out after 60 s (the
 * six cases here took 64 s: "Timeout calling onTaskUpdate", an unhandled error that fails the run). */
function run(...args: string[]): Promise<Verdict> {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "qed64-exit-")), "verdict.json");
  return new Promise((resolve, reject) => {
    const child = execFile("node", ["--stack-size=8192", probe, "--artifact", artifact, "--snap", snap, "--wait-slot-s", "1200", "--json", out, ...args], {
      timeout: TIMEOUT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const status = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      // 1 = an expectation failed: the verdict file says which; anything else
      // (setup error, a null-thread run that did not exercise the scenario,
      // host rule, timeout) has no verdict to assert on, only its reason.
      if (status !== 0 && (status !== 1 || !existsSync(out))) {
        let why = "";
        try { why = `${(JSON.parse(readFileSync(out, "utf8")) as Verdict).why}\n`; } catch { /* no verdict written */ }
        reject(new Error(`probe exited ${status ?? error?.signal ?? error?.code}: ${why}${String(stderr ?? "").slice(-1000)}${String(stdout ?? "").slice(-2000)}`));
        return;
      }
      resolve(JSON.parse(readFileSync(out, "utf8")) as Verdict);
    });
    child.stdin?.end();
  });
}

/** A null-thread run on a runtime with the kernel's W1 fix, guarded or not: __pthread_create refuses before its memset
 * and Lean panics (exit 1), so no NULL block reaches the glue and the table stays whole. */
function expectRefusedBeforeMemset(v: Verdict) {
  const n = v.nullThread!;
  expect(n.death).toBe("panic");
  expect(v.died).toHaveLength(1);
  expect(v.died[0]).toMatchObject({ reason: "exit", code: 1 });
  expect(n.panics.length).toBeGreaterThanOrEqual(1);
  expect(n.spawns.nullBlocks).toEqual([]);
  expect(v.threadGuard!.nullSpawns).toBe(0);
  expect(n.atDeath.symtabCount).toBe(n.atTrigger.symtabCount);
  expect(n.uncleanBeforeDeath).toEqual([]);
}

describeIf("resident FileWorker exit → died 'exit' (real glue, real worker, under Node)", () => {
  test("`exit` notification: forceExit 0 → proxied _proc_exit → died exit 0 at once", { timeout: TIMEOUT }, async () => {
    const v = await run("--scenario", "exit");
    expect(v.hookInstalled).toBe(true);
    // HARDENING #98 on the real glue: spawnThread wrapped, the session's spawns through it (no field it cannot read),
    // the tripwire armed with the runtime's own table count, and neither fired (the one death is the exit).
    expect(v.threadGuard).toMatchObject({ wrapped: true, nullSpawns: 0, oddSpawns: 0 });
    expect(v.threadGuard!.spawns).toBeGreaterThan(0);
    expect(v.threadGuard!.armedCount).toBeGreaterThan(0);
    expect(v.checks).toBeDefined();
    expect(v.died).toHaveLength(1);
    expect(v.died[0]).toMatchObject({ reason: "exit", code: 0, mode: "resident" });
    expect(v.latencyMs!).toBeLessThan(5000);
    expect(v.proxiedExits.some((p) => p.name === "_proc_exit" && p.code === 0)).toBe(true);
    // The glue's own exit path stays silent: the keepalive is held.
    expect(v.onExitCalls).toHaveLength(0);
    // The death path on a runtime that is not quiescent (the exiting thread
    // parked, the others alive): nothing dies twice, the timers stop, a page
    // edit is dropped and a ring write refused.
    expect(v.postDeath!.died).toBe(0);
    expect(v.postDeath!.heartbeat).toBe(0);
    expect(v.postDeath!.ringWriteAfterDeath).toMatch(/^refused/);
    expect(v.ok, v.why).toBe(true);
  });

  test("`shutdown` + `exit`: the param-less request kills the main loop first → died exit 1", { timeout: TIMEOUT }, async () => {
    const v = await run("--scenario", "shutdown-exit");
    expect(v.died).toHaveLength(1);
    expect(v.died[0]).toMatchObject({ reason: "exit", code: 1, mode: "resident" });
    expect(v.proxiedExits.some((p) => p.name === "_proc_exit" && p.code === 1)).toBe(true);
    expect(v.ok, v.why).toBe(true);
  });

  test("`#eval IO.Process.exit 3` typed in the buffer: exit() → exitOnMainThread → died exit 3", { timeout: TIMEOUT }, async () => {
    const v = await run("--scenario", "eval-exit");
    expect(v.died).toHaveLength(1);
    expect(v.died[0]).toMatchObject({ reason: "exit", code: 3, mode: "resident" });
    expect(v.latencyMs!).toBeLessThan(5000);
    expect(v.proxiedExits.some((p) => p.name === "exitOnMainThread" && p.code === 3)).toBe(true);
    expect(v.onExitCalls).toHaveLength(0);
    expect(v.ok, v.why).toBe(true);
  });

  test("HARDENING #98 null-thread: a thread created at the heap's cap ends the session at once and cleanly (the guard's crash/oom, or with the kernel's fix Lean's panic)", { timeout: TIMEOUT }, async () => {
    const v = await run(...nullThread);
    const n = v.nullThread!;
    // The probe's own verdict first: its `why` names what failed.
    expect(v.ok, v.why).toBe(true);
    expect(v.guard).toBe(true);
    expect(v.died).toHaveLength(1);
    expect(v.died[0]!.reason).not.toBe("wedged");
    // Nothing unclean before the death: no trap, no pthread's error, no uncaught exception.
    expect(n.uncleanBeforeDeath).toEqual([]);
    // The branch is the runtime's, read by the probe before the run (the release record or the declaration), never
    // the outcome: on a runtime before the fix a panic is not a pass.
    if (n.w1Fix.fixed) {
      expectRefusedBeforeMemset(v);
    } else {
      // Before the fix: the guard's death, in the spawn's own call (or, rarely, the tripwire's tick landed between the
      // memset and the proxied spawn reaching the runtime thread).
      expect(["guard", "tripwire"]).toContain(n.death);
      expect(v.died[0]).toMatchObject({ reason: "crash", mode: "resident" });
      expect(deathCause(v.died[0]!.reason, v.died[0]!.message)).toMatchObject({ kind: "oom", code: "crash" });
      if (n.death === "guard") {
        expect(v.died[0]!.message).toBe("out of memory: a new thread got no memory (pthread_ptr 0)");
        expect(n.firstNullToDeathMs!).toBeLessThan(50);
      }
      expect(n.spawns.nullBlocks.length).toBeGreaterThanOrEqual(1);
      expect(v.threadGuard!.nullSpawns).toBe(n.spawns.nullBlocks.length); // each NULL block went through the guard
      expect(n.spawns.nullBlocks.every((s) => s.rc === 6)).toBe(true); // each refused: no Worker started on the block
      expect(n.atDeath.glue.threadAtZero).toBe(false);
      expect(n.atDeath.symtabCount).toBe(0); // the memset really ran: the gate met the real failure, not a stand-in
    }
  });

  test("HARDENING #98 control, guard removed: before the W1 fix threads start on the zeroed block and only the tripwire ends the session; with it the same panic", { timeout: TIMEOUT }, async () => {
    const v = await run(...nullThread, "--no-guard");
    const n = v.nullThread!;
    expect(v.ok, v.why).toBe(true);
    expect(v.guard).toBe(false);
    expect(v.threadGuard).toMatchObject({ wrapped: true, nullSpawns: 0 }); // the worker installed it; the control took it back out
    if (n.w1Fix.fixed) {
      // The guard has nothing to refuse on a runtime with the fix: without it the creation ends the same way.
      expectRefusedBeforeMemset(v);
      return;
    }
    // On lean-v4.36.0-e4ef493 the first such thread traps in its TLS set-up ("memory access out of bounds", the
    // kernel's M1 site) about 0.1 s later, and the tripwire's next tick ends the session: the backup on a real wipe.
    expect(n.spawns.nullBlocks.some((s) => s.rc === 0)).toBe(true);
    expect(v.checks).toMatchObject({ nullBlockStarted: true, guardOut: true, unclean: true, tripwire: true });
    expect(v.died).toHaveLength(1);
    expect(n.death).toBe("tripwire");
    expect(v.died[0]).toMatchObject({ reason: "crash", mode: "resident" });
    expect(v.died[0]!.message).toMatch(/^out of memory: the runtime's memory at address 0 was overwritten \(native-symbol table \d+ → 0 entries\)$/);
    expect(deathCause(v.died[0]!.reason, v.died[0]!.message)).toMatchObject({ kind: "oom", code: "crash" });
    expect(n.firstNullToDeathMs!).toBeLessThan(2000); // within two liveness ticks of the wipe
    expect(n.atDeath.symtabCount).toBe(0);
  });

  test("control, hook removed: the exit runs (EXITSTATUS set) and nothing reports it", { timeout: TIMEOUT }, async () => {
    // Code 1, not the `exit` scenario's 0: callMain's own exitJS(0) already
    // left EXITSTATUS at 0 when the loop opened, so only a non-zero code
    // shows the proxied exit ran on this thread and was swallowed there.
    const v = await run("--scenario", "shutdown-exit", "--no-hook", "--idle-ms", "15000");
    expect(v.hookInstalled).toBe(true); // the worker installed it; the control took it back out
    expect(v.proxiedExits.some((p) => p.name === "_proc_exit" && p.code === 1)).toBe(true);
    expect(v.idle!.diedWithinIdle).toBe(false);
    expect(v.idle!.glue.EXITSTATUS).toBe(1);
    expect(v.onExitCalls).toHaveLength(0);
    expect(v.ok, v.why).toBe(true);
  });

  test.runIf(slow)("control, hook removed: an idle session is caught only after the next edit, as 'wedged'", { timeout: TIMEOUT }, async () => {
    const v = await run("--scenario", "exit", "--no-hook", "--idle-ms", "20000", "--edit-after-idle");
    expect(v.idle!.diedWithinIdle).toBe(false);
    expect(v.afterEdit).toMatchObject({ reason: "wedged" });
    expect(v.ok, v.why).toBe(true);
  });

  test.runIf(slow)("control, hook removed: an exit from an elaboration task is never caught at all", { timeout: TIMEOUT }, async () => {
    // The user-reachable exit leaves the FileWorker's main loop alive (only
    // the elaboration task's pthread unwound), so the #52 liveness probe is
    // answered and the page shows "elaborating" forever: the hook is the
    // only detector of this death.
    const v = await run("--scenario", "eval-exit", "--no-hook", "--idle-ms", "40000");
    expect(v.proxiedExits.some((p) => p.name === "exitOnMainThread" && p.code === 3)).toBe(true);
    expect(v.died).toHaveLength(0);
    expect(v.idle!.glue.EXITSTATUS).toBe(3);
    expect(v.idle!.worker.frontDoor.phase).toBe("elaborating");
    expect(v.idle!.worker.frontDoor.liveness!.answered).toBeGreaterThan(0);
    expect(v.ok, v.why).toBe(true);
  });
});
