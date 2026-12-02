// Pins the pure helpers of the adversarial harness (review C7): `--only`
// matches whole names, the page URL determines the pairing the run boots,
// and the pill's terminal classes map onto the corpus's `expect.terminal`.
import { describe, expect, test, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { MODE, batteryArgv, browserArgv, browserName, coolDown, laneSections, memoryReading, onlyMatches, parseMeminfo, parseVmStat, resolveTarget, settleClass, settleClassFromPhase, strayBrowsers, suiteExitCode } from "../../tests/adversarial/harness.mjs";
import { COMPILE_ONLY, classify, messageLines, missingInputs } from "../../tests/adversarial/compiler-battery.mjs";
import { haltedLabel, refusedLabel } from "../../frontend/src/library-choice";

describe("onlyMatches", () => {
  test("a plain name matches exactly, never as a substring", () => {
    expect(onlyMatches("import-composition", "import-composition")).toBe(true);
    expect(onlyMatches("unresolvable-import-composition", "import-composition")).toBe(false);
  });
  test("a pattern is anchored to the whole name", () => {
    expect(onlyMatches("switch-init", "switch-.*")).toBe(true);
    expect(onlyMatches("rapid-example-switch-storm", "switch-.*")).toBe(false);
    expect(onlyMatches("undo-redo-storm-15x", "undo|redo")).toBe(false);
    expect(onlyMatches("undo", "undo|redo")).toBe(true);
  });
});

describe("resolveTarget", () => {
  test("default page → mutable manifest, /snapshots/, resident (the only transport since 2026-09-04)", () => {
    const t = resolveTarget("http://localhost:5187/");
    expect(t).toMatchObject({ mode: "resident", runtimeOverride: null, snapshotsDir: "snapshots",
      manifestUrl: "http://localhost:5187/runtime/runtime-manifest.json", indexUrl: "http://localhost:5187/snapshots/index.json" });
    expect(MODE).toBe("resident");
  });
  test("a stale ?resident= query no longer selects anything (the page ignores it; the run dir stays resident)", () => {
    expect(resolveTarget("http://localhost:5184/?resident=0").mode).toBe("resident");
    expect(resolveTarget("http://localhost:5184/?resident=1").mode).toBe("resident");
  });
  test("dev overrides follow qed64-boot.ts (?runtime=, ?snapshots=)", () => {
    const t = resolveTarget("http://localhost:5184/?runtime=wasm64-464463c696d9aa2d&snapshots=snapshots-0031");
    expect(t).toMatchObject({ mode: "resident", runtimeOverride: "wasm64-464463c696d9aa2d", snapshotsDir: "snapshots-0031",
      manifestUrl: "http://localhost:5184/runtime/runtime-manifest.wasm64-464463c696d9aa2d.json", indexUrl: "http://localhost:5184/snapshots-0031/index.json" });
  });
});

describe("settleClass", () => {
  test("maps the page's pill labels (main.ts PHASE_LABEL) onto the terminal enum", () => {
    expect(settleClass("ready")).toBe("ready");
    expect(settleClass("ready — 3 s")).toBeNull();
    expect(settleClass("this import is not available here — check the module name (this playground serves a curated Mathlib)")).toBe("headerUnresolvable");
    expect(settleClass("the checker keeps crashing on this content — edit the file to retry")).toBe("halted");
    // The breaker on a session that had reached ready: "halted — <reason>".
    expect(settleClass("halted — heartbeat")).toBe("halted");
    expect(settleClass("elaborating")).toBeNull();
    expect(settleClass("the checker crashed — restarting (~15 s)")).toBeNull();
    // Under the visitor's library the pill names it (HARDENING #100): the label still settles as refused, and so do the
    // words of a refused session that does not load it.
    expect(settleClass(refusedLabel({ name: "full", bytes: 1, label: "All of Mathlib (experimental)" }))).toBe("headerUnresolvable");
    expect(settleClass(refusedLabel({ name: "full", bytes: 1, label: "All of Mathlib (experimental)" }, false))).toBe("headerUnresolvable");
    // A halt on its stored copy, or on another file, has its own words (they agree with the note): still halted.
    expect(settleClass(haltedLabel({ name: "full", bytes: 1, label: "All of Mathlib (experimental)" }, { kind: "storage", code: "SNAPSHOT_NOT_CACHED", subject: "full" })!)).toBe("halted");
    expect(settleClass(haltedLabel({ name: "full", bytes: 1, label: "All of Mathlib (experimental)" }, { kind: "corrupt", code: "SNAPSHOT_FAILED", subject: "init" })!)).toBe("halted");
  });
  test("main.ts's own headerRefused label settles as headerUnresolvable (no drift from the literal above)", () => {
    const main = fs.readFileSync(path.resolve(__dirname, "../../frontend/src/main.ts"), "utf8");
    const m = /const PHASE_LABEL\b[^{]*\{[^}]*?\bheaderRefused:\s*"([^"]+)"/.exec(main);
    expect(m, "PHASE_LABEL.headerRefused in frontend/src/main.ts").not.toBeNull();
    expect(settleClass(m![1]!)).toBe("headerUnresolvable");
  });
  test("the phase enum is the primary oracle: ready / headerRefused / halted are terminal, the rest are not", () => {
    expect(settleClassFromPhase("ready")).toBe("ready");
    expect(settleClassFromPhase("headerRefused")).toBe("headerUnresolvable");
    expect(settleClassFromPhase("halted")).toBe("halted");
    for (const ph of ["booting", "starting", "elaborating", "dead", null]) expect(settleClassFromPhase(ph)).toBeNull();
  });
});

describe("compiler-battery classify", () => {
  // What snapshot-probe --dump-messages prints for an unresolvable header:
  // Lean's own wording (Lean/Util/Path.lean) contains "No directory", which
  // must read as the compiler's verdict, never as harness infrastructure.
  const unresolvable = [
    "== load snapshot: mathlib.snap (1234 bytes) ==",
    "load: tag=0 scalar=0 elapsed=9000ms",
    "== compile the probe against the seeded environment ==",
    `[lean:stdout] {"caption":"","severity":"error","pos":{"line":1,"column":0},"data":"unknown module prefix 'ZZZ'\\n\\nNo directory 'ZZZ' or file 'ZZZ.olean' in the search path entries:\\n/lib/lean"}`,
    "compile: tag=1 elapsed=40ms errors=1",
    "  error: unknown module prefix 'ZZZ'\n\nNo directory 'ZZZ' or file 'ZZZ.olean' in the search path entries",
    "SNAPSHOT PROBE FAIL: probe compile failed",
  ].join("\n");
  const item = (expect: Record<string, unknown>) => ({ name: "header-bogus-roots", category: "imports/header-import", expect: { panicFree: true, ...expect } });

  test("Lean's 'No directory' import error is a product verdict: mustError passes, mustSucceed fails", () => {
    const pass = classify(item({ mustError: true }), { out: unresolvable, code: 1, wallMs: 9000, budget: 20000 });
    expect(pass.outcome).toBe("pass");
    expect(pass.failures).toEqual([]);
    const fail = classify(item({ mustSucceed: true }), { out: unresolvable, code: 1, wallMs: 9000, budget: 20000 });
    expect(fail.outcome).toBe("fail");
    expect(fail.failures).toContain("expected success, saw errors");
  });

  test("a probe that died before its compile step is infra; a panic there is not", () => {
    const dead = "== load snapshot: mathlib.snap ==\nError: ENOENT: no such file or directory, open '/x/lib-tree-slim'\n";
    const r = classify(item({ mustError: true }), { out: dead, code: 1, wallMs: 100, budget: 20000 });
    expect(r.outcome).toBe("infra");
    expect(r.failures[0]).toMatch(/^infra: Error: ENOENT/);
    const spawn = classify(item({ mustSucceed: true }), { out: "", code: 1, wallMs: 1, budget: 20000, spawnError: Object.assign(new Error("spawn node EACCES"), { code: "EACCES" }) });
    expect(spawn.outcome).toBe("infra");
    const panic = classify(item({ mustSucceed: true }), { out: "== load snapshot ==\nPANIC at Lean.Environment.find? Lean.Environment:123\nABORT: unreachable\n", code: 3, wallMs: 100, budget: 20000 });
    expect(panic.outcome).toBe("fail");
    expect(panic.failures).toContain("PANIC detected in output");
  });

  test("a clean compile passes mustSucceed; the hang and budget checks still apply", () => {
    const ok = "== compile the probe against the seeded environment ==\ncompile: tag=0 elapsed=30ms errors=0\nSNAPSHOT PROBE PASS\n";
    expect(classify(item({ mustSucceed: true }), { out: ok, code: 0, wallMs: 12000, budget: 20000 }).outcome).toBe("pass");
    const hung = classify(item({ mustSucceed: true }), { out: "== load snapshot ==\n", code: null, wallMs: 80000, budget: 20000 });
    expect(hung.outcome).toBe("fail");
    expect(hung.failures).toContain("killed (hang)");
  });

  // --transport fileworker (R4): resident-probe's marker, its message lines and its verdict line.
  test("the FileWorker lane: a document's errors are the verdict; a probe that elaborated then failed is a fail; one that died before is infra", () => {
    const errored = [
      "[9.1s] resident: reached elaboration",
      `{"caption":"","severity":"error","pos":{"line":3,"column":8},"endPos":{"line":3,"column":11},"data":"Unknown identifier \`foo\`"}`,
      "compile: tag=0 elapsed=900ms errors=1",
      `RESIDENT PROBE PASS {"ok":true,"why":"progress drained (file probe)"}`,
    ].join("\n");
    const pass = classify(item({ mustError: true, containsMsgs: ["Unknown identifier"] }), { out: errored, code: 0, wallMs: 16000, budget: 20000 });
    expect([pass.outcome, pass.failures]).toEqual(["pass", []]);
    const late = "[9.1s] resident: reached elaboration\n[50.0s] ring state read=1 write=1 wake=2\nRESIDENT PROBE FAIL {\"ok\":false,\"why\":\"budget exceeded\"}\n";
    const fail = classify(item({ mustSucceed: true }), { out: late, code: 1, wallMs: 50000, budget: 20000 });
    expect(fail.outcome).toBe("fail");
    expect(fail.failures).toContain("resident probe: budget exceeded");
    const died = classify(item({ mustSucceed: true }), { out: `RESIDENT PROBE FAIL {"ok":false,"why":"ABORT: Aborted(OOM)"}\n`, code: 1, wallMs: 4000, budget: 20000 });
    expect(died.outcome).toBe("infra");
    expect(died.failures).toEqual([`infra: RESIDENT PROBE FAIL {"ok":false,"why":"ABORT: Aborted(OOM)"}`]);
  });

  // R4 (L4): resident-probe prints a message only as a JSON line, where a fragment's `"` is escaped; snapshot-probe's plain `  error:` echo hid this on the compile lane.
  test("containsMsgs also matches a message's decoded data: a quote that exists only JSON-escaped in the output", () => {
    const line = JSON.stringify({ caption: "", severity: "error", pos: { line: 3, column: 20 }, endPos: { line: 3, column: 31 }, data: 'Type mismatch\n  "forty-two"\nhas type\n  String' });
    const out = `[0.8s] resident: reached elaboration\n${line}\ncompile: tag=0 elapsed=1210ms errors=1\nRESIDENT PROBE PASS {"ok":true}\n`;
    const run = { out, code: 0, wallMs: 3000, budget: 20000 };
    expect(out).not.toContain('"forty-two"'); // the case's point: the plain quoted text is nowhere in the raw output
    const quoted = classify(item({ mustError: true, containsMsgs: ["Type mismatch", '"forty-two"'] }), run);
    expect([quoted.outcome, quoted.failures]).toEqual(["pass", []]);
    // The raw match stays: the escaped spelling and a line that is not a message still match.
    const raw = classify(item({ mustError: true, containsMsgs: ['\\"forty-two\\"', "RESIDENT PROBE PASS"] }), run);
    expect([raw.outcome, raw.failures]).toEqual(["pass", []]);
    const absent = classify(item({ mustError: true, containsMsgs: ['"sixty-one"'] }), run);
    expect([absent.outcome, absent.failures]).toEqual(["fail", ['missing message fragment: "\\"sixty-one\\""']]);
    // A message line cut off mid-JSON decodes to nothing: a missing fragment, not a throw.
    const cut = classify(item({ mustError: true, containsMsgs: ['"forty-two"'] }), { ...run, out: out.replace(line, line.slice(0, -20)) });
    expect([cut.outcome, cut.failures]).toEqual(["fail", ['missing message fragment: "\\"forty-two\\""']]);
  });

  // R16 (L2): snapshot-probe's failure tail repeats its last Lean lines indented and cut short; --messages-dir must not carry them.
  test("messageLines keeps the echo and a raw line, not snapshot-probe's failure tail", () => {
    const echoed = JSON.stringify({ caption: "", severity: "error", pos: { line: 1, column: 0 }, endPos: { line: 1, column: 5 }, data: "first" });
    const raw = JSON.stringify({ caption: "", severity: "warning", pos: { line: 2, column: 0 }, endPos: { line: 2, column: 5 }, data: "second" });
    const out = `[lean:stdout] ${echoed}\nSNAPSHOT PROBE FAIL: snapshot load reported failure\n  [lean:stdout] {"caption":"","da\n${raw}\n`;
    expect(messageLines(out)).toEqual([echoed, raw]);
  });

  test("COMPILE_ONLY names corpus items (a renamed item would silently run on the FileWorker lane)", () => {
    const names = new Set(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../adversarial/corpus.json"), "utf8")).items.map((it: { name: string }) => it.name));
    expect(COMPILE_ONLY.size).toBeGreaterThan(0);
    for (const n of COMPILE_ONLY) expect(names.has(n), n).toBe(true);
  });

  test("missing snapshot or runtime is decided from the harness's inputs, before any probe", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-battery-"));
    try {
      const art = path.join(tmp, "stage1");
      fs.mkdirSync(path.join(art, "bin"), { recursive: true });
      const snap = path.join(tmp, "mathlib.snap");
      expect(missingInputs({ snap, artifact: art })).toEqual([snap, path.join(art, "bin/lean.wasm")]);
      fs.writeFileSync(snap, "x");
      fs.writeFileSync(path.join(art, "bin/lean.wasm"), "\0asm");
      expect(missingInputs({ snap, artifact: art })).toEqual([]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe("corpus", () => {
  test("editor-action items carry only keys the e2e lane evaluates", () => {
    const corpus = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../adversarial/corpus.json"), "utf8"));
    const actionItems = corpus.items.filter((it: { actions?: unknown[] }) => Array.isArray(it.actions) && it.actions.length);
    expect(actionItems.length).toBeGreaterThan(0);
    for (const it of actionItems) {
      for (const dead of ["containsMsgs", "budgetMs", "mustError"]) expect(it.expect, it.name).not.toHaveProperty(dead);
      if (it.expect.terminal) expect(["ready", "headerUnresolvable", "halted"]).toContain(it.expect.terminal);
      // D1 retired "Load exact imports": no op drives the #action button, and actionOffered pins its presence or absence.
      for (const a of it.actions) expect(["clickAction", "waitAction"], it.name).not.toContain(a.op);
      if ("actionOffered" in it.expect) expect(typeof it.expect.actionOffered).toBe("boolean");
    }
    expect(actionItems.find((it: { name: string }) => it.name === "unresolvable-import-composition").expect.terminal).toBe("headerUnresolvable");
  });
});

describe("run.mjs: the battery's argv, the merged report's lanes, the suite's exit code", () => {
  test("--snap/--artifact/--lib given to run.mjs are forwarded after --run-dir; absent ones are not", () => {
    const given: Record<string, string> = { snap: "/p/m.snap", lib: "/p/slim" };
    expect(batteryArgv("/run", (f: string, d: string) => given[f] ?? d)).toEqual(["--run-dir", "/run", "--snap", "/p/m.snap", "--lib", "/p/slim"]);
    expect(batteryArgv("/run", (_f: string, d: string) => d)).toEqual(["--run-dir", "/run"]);
  });
  test("the battery's 2 (path-rule refusal) and any lane's 3 are refusals (3); other failures 1; green 0", () => {
    expect(suiteExitCode(2, 0)).toBe(3);
    expect(suiteExitCode(2, 1)).toBe(3);
    expect(suiteExitCode(3, 0)).toBe(3);
    expect(suiteExitCode(0, 3)).toBe(3);
    expect(suiteExitCode(1, 0)).toBe(1);
    expect(suiteExitCode(0, 1)).toBe(1);
    expect(suiteExitCode(0, 0)).toBe(0);
  });
  test("a lane that ran and left no report is a REFUSED / NO REPORT line, never silently absent; a lane that did not run is absent", () => {
    expect(laneSections([{ name: "compiler", report: null, code: 2, log: "compiler.log" }])[0])
      .toBe("## compiler: REFUSED (exit 2: no compiler-report.json was written; see compiler.log)");
    expect(laneSections([{ name: "e2e", report: null, code: 1, log: "run.log" }])[0]).toBe("## e2e: NO REPORT (exit 1: no e2e-report.json was written; see run.log)");
    expect(laneSections([{ name: "compiler", report: null, code: null, log: "x" }, { name: "e2e", report: null, code: 0, log: "x" }])).toEqual([]);
  });
  test("the battery's refusal report: the tally, the REFUSED reason, one INFRA row per item", () => {
    const why = "compiler-battery: no --snap given and QED64_MATHLIB_SNAP is unset — pass --snap <file> or set QED64_MATHLIB_SNAP";
    const report = { lane: "compiler", total: 2, failed: 2, infra: 2, refused: why,
      results: ["a", "b"].map((name) => ({ name, category: "c", outcome: "infra", pass: false, failures: [`infra: ${why}`] })) };
    expect(laneSections([{ name: "compiler", report, code: 2, log: "compiler.log" }])).toEqual([
      "## compiler: 0/2 passed (fail 0, infra 2, aborted 0)", "",
      `**REFUSED (exit 2):** ${why}`, "",
      `- **INFRA** \`a\` [c] — infra: ${why}`,
      `- **INFRA** \`b\` [c] — infra: ${why}`, "",
    ]);
  });
  test("run.mjs builds its argv, report and exit code from these helpers", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../../tests/adversarial/run.mjs"), "utf8");
    expect(src).toContain("...batteryArgv(dir)");
    expect(src).toContain("laneSections([");
    expect(src).toContain("process.exit(suiteExitCode(");
    expect(src).not.toContain("filter(Boolean)");
    // Re-listing for its refusal line would throw on an unreadable list: exit 1, not the refusal's 3.
    expect(src).not.toContain("strayBrowsers");
  });
});

// The cool-down's memory reading (plan step A3b): macOS vm_stat, else Linux
// /proc/meminfo, else os.freemem(), else a REFUSED line. VM_STAT is captured
// on the owner's Apple Silicon Mac (2026-10-06); MEMINFO is the Linux format
// (procfs, `fs/proc/meminfo.c`), with MEMINFO_OLD as a pre-3.14 kernel prints
// it (no MemAvailable).
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     9839.
Pages active:                                 964521.
Pages inactive:                               929689.
Pages speculative:                             34593.
Pages throttled:                                   0.
Pages wired down:                             287723.
Pages purgeable:                                 993.
"Translation faults":                      951434378.
Pages copy-on-write:                        38483871.
Pages zero filled:                         623042842.
Pages reactivated:                          69380345.
Pages purged:                                4818633.
File-backed pages:                            230159.
Anonymous pages:                             1698644.
Pages stored in compressor:                  1575958.
Pages occupied by compressor:                  72954.
Decompressions:                             44312146.
Compressions:                               95683436.
Pageins:                                    25160470.
Pageouts:                                      78469.
Swapins:                                     2420500.
Swapouts:                                    5638650.
`;
const MEMINFO = `MemTotal:       16303428 kB
MemFree:          812344 kB
MemAvailable:    9876544 kB
Buffers:          254112 kB
Cached:          8420096 kB
SwapCached:            0 kB
Active:          7208120 kB
Inactive:        6721904 kB
HugePages_Total:       0
Hugepagesize:       2048 kB
`;
const MEMINFO_OLD = `MemTotal:        8174352 kB
MemFree:          512000 kB
Buffers:          100000 kB
Cached:          2000000 kB
SwapCached:            0 kB
`;

describe("the cool-down's memory reading", () => {
  test("parseVmStat: free + inactive + speculative pages times the page size; null without the counts", () => {
    expect(parseVmStat(VM_STAT)).toBe((9839 + 929689 + 34593) * 16384);
    expect(parseVmStat(VM_STAT.replace("page size of 16384", "page size of 4096"))).toBe((9839 + 929689 + 34593) * 4096);
    expect(parseVmStat("")).toBeNull();
    expect(parseVmStat("zsh: command not found: vm_stat")).toBeNull();
    expect(parseVmStat(VM_STAT.replace(/^Pages free:.*\n/m, ""))).toBeNull();
  });

  test("parseMeminfo: MemAvailable, else MemFree + Buffers + Cached; null without them", () => {
    expect(parseMeminfo(MEMINFO)).toBe(9876544 * 1024);
    expect(parseMeminfo(MEMINFO_OLD)).toBe((512000 + 100000 + 2000000) * 1024);
    expect(parseMeminfo("")).toBeNull();
    expect(parseMeminfo("MemTotal: 1 kB\n")).toBeNull();
  });

  const enoent = Object.assign(new Error("spawnSync vm_stat ENOENT"), { code: "ENOENT" });
  const noProc = () => { throw Object.assign(new Error("no such file"), { code: "ENOENT" }); };
  test("memoryReading: vm_stat on macOS; without it /proc/meminfo, then os.freemem(); else a reason naming each", () => {
    expect(memoryReading({ platform: "darwin", vmStat: () => ({ stdout: VM_STAT, status: 0 }), meminfo: noProc, freemem: () => 1 }))
      .toEqual({ bytes: (9839 + 929689 + 34593) * 16384, source: "vm_stat (free + inactive + speculative)" });
    expect(memoryReading({ platform: "darwin", vmStat: () => ({ stdout: null, status: null, error: enoent }), meminfo: () => MEMINFO, freemem: () => 1 }))
      .toEqual({ bytes: 9876544 * 1024, source: "/proc/meminfo" });
    expect(memoryReading({ platform: "darwin", vmStat: () => ({ stdout: null, status: null, error: enoent }), meminfo: noProc, freemem: () => 8e9 }))
      .toEqual({ bytes: 8e9, source: "os.freemem() (free pages only)" });
    expect(memoryReading({ platform: "linux", vmStat: () => { throw new Error("vm_stat must not run off macOS"); }, meminfo: () => MEMINFO_OLD, freemem: () => 1 }))
      .toEqual({ bytes: (512000 + 100000 + 2000000) * 1024, source: "/proc/meminfo" });
    expect(memoryReading({ platform: "darwin", vmStat: () => ({ stdout: null, status: null, error: enoent }), meminfo: noProc, freemem: () => 0 }))
      .toEqual({ bytes: null, reason: "no memory reading (vm_stat ENOENT; /proc/meminfo ENOENT; os.freemem() returned 0)" });
    expect(memoryReading({ platform: "linux", meminfo: () => "garbage", freemem: () => { throw new Error("unsupported"); } }))
      .toEqual({ bytes: null, reason: "no memory reading (/proc/meminfo has no MemAvailable or MemFree; os.freemem() threw unsupported)" });
  });

  test("coolDown: names the reading's source, passes with enough memory, and REFUSES without a reading", async () => {
    const log: string[] = [];
    const ok = await coolDown({ minFreeGB: 6, maxWaitS: 0, log: (l) => log.push(l), strays: () => [], reading: () => ({ bytes: 7 * 1024 ** 3, source: "/proc/meminfo" }) });
    expect(ok).toBe(true);
    expect(log).toEqual(["cool-down: memory from /proc/meminfo", "cool-down: 7.0 GB reclaimable (need 6) after 0 s — ok"]);
    log.length = 0;
    const refused = await coolDown({ minFreeGB: 6, maxWaitS: 0, log: (l) => log.push(l), strays: () => [], reading: () => ({ bytes: null, reason: "no memory reading (vm_stat ENOENT; /proc/meminfo ENOENT; os.freemem() returned 0)" }) });
    expect(refused).toBe(false);
    expect(log).toEqual(["cool-down: REFUSED — no memory reading (vm_stat ENOENT; /proc/meminfo ENOENT; os.freemem() returned 0)"]);
    log.length = 0;
    expect(await coolDown({ minFreeGB: 6, maxWaitS: 0, log: (l) => log.push(l), strays: () => ["123 chrome-headless-shell --x"], reading: () => { throw new Error("not read while a browser is alive"); } })).toBe(false);
    expect(log[0]).toMatch(/^cool-down: 1 browser process\(es\) alive .* refusing to start a browser lane:/);
  });
});

describe("the stray-browser list: executables, never command text", () => {
  const HEADLESS = "/Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell";
  const FIREFOX = "/Users/me/Library/Caches/ms-playwright/firefox-1538/firefox/Nightly.app/Contents/MacOS/firefox";
  const pidOf = (line: string) => Number(/^\d+/.exec(line)?.[0]);
  // Above every OS's pid range (Linux tops out at 4194304, macOS at 99999): a test that lost its injected kill gets ESRCH and hurts nothing on this shared host.
  const [P1, P2, P3] = [5000001, 5000002, 5000003];
  // Blocked in `read`, so it has no child to leave behind; its stdin pipe also ends it with the test process.
  const sleepingShell = (text: string) => {
    const shell = spawn("sh", ["-c", `read x; : ${text}`], { stdio: ["pipe", "ignore", "ignore"] });
    const exit = new Promise<[number | null, string | null]>((r) => shell.once("exit", (code, signal) => r([code, signal])));
    return { shell, pid: shell.pid!, exit };
  };

  test("a live sh whose text mentions the names is not listed (the old text match does see it)", async () => {
    const { shell, pid, exit } = sleepingShell("chrome-headless-shell ms-playwright/firefox-");
    try {
      const text = spawnSync("pgrep", ["-f", "chrome-headless-shell"], { encoding: "utf8" });
      if (!text.error) expect(text.stdout.split("\n")).toContain(String(pid));
      // /bin/ps is setuid, so a sandboxed macOS shell cannot run it: there the reader must say so, and there is no listing to look at.
      const ps = spawnSync("ps", ["-axo", "pid=,comm="]);
      if (process.platform !== "linux" && (ps.error || ps.status !== 0)) expect(() => strayBrowsers()).toThrow("cannot read the process list");
      else expect(strayBrowsers().map(pidOf)).not.toContain(pid);
      expect(shell.exitCode).toBeNull();
    } finally {
      process.kill(pid, "SIGKILL");
      await exit;
    }
  });

  test("a ps listing: a matching executable is listed as `<pid> <executable>`; other programs are not", () => {
    const stdout = `    1 /sbin/launchd\n 2811 ${HEADLESS}\n 2812 ${HEADLESS}\n  640 -zsh\n  641 /bin/sh\n  700 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n12345 ${FIREFOX}\n`;
    expect(strayBrowsers({ platform: "darwin", ps: () => ({ stdout, status: 0 }) })).toEqual([`2811 ${HEADLESS}`, `2812 ${HEADLESS}`, `12345 ${FIREFOX}`]);
    expect(strayBrowsers({ platform: "darwin", ps: () => ({ stdout: "  640 -zsh\n", status: 0 }) })).toEqual([]);
  });

  // A fake `ps` first on PATH: it only prints the path, so no live process is named like a browser (the lock would see one).
  test("the default reader runs `ps -axo pid=,comm=` (every user's processes, the path each was started as) and lists what it prints", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-ps-"));
    const savedPath = process.env.PATH;
    try {
      const args = path.join(tmp, "args");
      fs.writeFileSync(path.join(tmp, "ps"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\necho '  640 /bin/sh'\necho ' 2811 ${HEADLESS}'\n`, { mode: 0o755 });
      process.env.PATH = `${tmp}${path.delimiter}${savedPath}`;
      expect(strayBrowsers({ platform: "darwin" })).toEqual([`2811 ${HEADLESS}`]);
      expect(fs.readFileSync(args, "utf8")).toBe("-axo\npid=,comm=\n");
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("reload-storm's recorded figure takes an unreadable list as null: it must not end the run", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../adversarial/reload-storm.mjs"), "utf8");
    expect(src).toContain("const foreignBrowsers = () => { try { return strayBrowsers().length; } catch { return null; } };");
    expect(src).toContain("foreignHeadlessShell: foreignBrowsers(),");
  });

  test("Linux reads /proc/<pid>/exe: an exe it cannot read is not listed, nor is a non-pid entry", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-proc-"));
    try {
      for (const [pid, exe] of [["41", HEADLESS], ["42", "/usr/bin/dash"], ["43", `${FIREFOX} (deleted)`], ["self", HEADLESS]] as const) {
        fs.mkdirSync(path.join(tmp, pid));
        fs.symlinkSync(exe, path.join(tmp, pid, "exe"));
      }
      fs.mkdirSync(path.join(tmp, "44")); // no exe link, as a process of another user or a kernel thread reads
      const ps = () => { throw new Error("ps must not run on Linux"); };
      expect(strayBrowsers({ platform: "linux", procRoot: tmp, ps }).sort()).toEqual([`41 ${HEADLESS}`, `43 ${FIREFOX} (deleted)`]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  test("a process list that cannot be read throws: it never reads as 'no browsers'", () => {
    const eperm = Object.assign(new Error("spawnSync ps EPERM"), { code: "EPERM" });
    expect(() => strayBrowsers({ platform: "darwin", ps: () => ({ stdout: null, status: null, error: eperm }) })).toThrow("cannot read the process list (ps EPERM)");
    expect(() => strayBrowsers({ platform: "darwin", ps: () => ({ stdout: "", status: 1 }) })).toThrow("cannot read the process list (ps exit 1)");
    expect(() => strayBrowsers({ platform: "darwin", ps: () => ({ stdout: "", status: 0 }) })).toThrow("cannot read the process list (it came back empty)");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-proc-"));
    try {
      expect(() => strayBrowsers({ platform: "linux", procRoot: empty })).toThrow("cannot read the process list (it came back empty)");
      expect(() => strayBrowsers({ platform: "linux", procRoot: path.join(empty, "gone") })).toThrow(/cannot read the process list \(.*gone ENOENT\)/);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });

  const enough = () => ({ bytes: 7 * 1024 ** 3, source: "/proc/meminfo" });
  // coolDown waits 2 s between the kill and the second listing.
  const cool = async (opts: Parameters<typeof coolDown>[0]) => {
    vi.useFakeTimers();
    try {
      const done = coolDown({ minFreeGB: 6, maxWaitS: 0, reading: enough, ...opts });
      await vi.advanceTimersByTimeAsync(2000);
      return await done;
    } finally { vi.useRealTimers(); }
  };

  test("--kill-strays signals exactly the listed PIDs with SIGKILL, ESRCH is fine, then it lists again", async () => {
    const lists = [[`${P1} ${HEADLESS}`, `${P2} ${HEADLESS}`, `${P3} ${FIREFOX}`], []];
    const calls: [number, string][] = [];
    const log: string[] = [];
    const kill = (pid: number, signal: string) => {
      calls.push([pid, signal]);
      if (pid === P2) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    };
    expect(await cool({ killStrays: true, strays: () => lists.shift()!, kill, log: (l) => log.push(l) })).toBe(true);
    expect(calls).toEqual([[P1, "SIGKILL"], [P2, "SIGKILL"], [P3, "SIGKILL"]]);
    expect(lists).toEqual([]);
    expect(log[0]).toBe(`cool-down: --kill-strays — SIGKILL 3 browser process(es):\n  ${`${P1} ${HEADLESS}`.slice(0, 160)}\n  ${`${P2} ${HEADLESS}`.slice(0, 160)}\n  ${`${P3} ${FIREFOX}`.slice(0, 160)}`);
    expect(log.slice(1)).toEqual(["cool-down: memory from /proc/meminfo", "cool-down: 7.0 GB reclaimable (need 6) after 0 s — ok"]);
    expect(fs.readFileSync(path.resolve(__dirname, "../adversarial/harness.mjs"), "utf8")).not.toMatch(/"(pkill|pgrep)"/);
  });

  test("the second listing waits 2 s after the kill: a process still dying must not read as a survivor", async () => {
    const lists = [[`${P1} ${HEADLESS}`], []];
    vi.useFakeTimers();
    try {
      const done = coolDown({ minFreeGB: 6, maxWaitS: 0, reading: enough, killStrays: true, strays: () => lists.shift()!, kill: () => {}, log: () => {} });
      await vi.advanceTimersByTimeAsync(1999);
      expect(lists).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(lists).toHaveLength(0);
      expect(await done).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  test("a survivor refuses after SIGKILL; a failed kill is named; pid 0, pid 1 and a line without a pid are never signalled", async () => {
    const survivor = `${P1} ${HEADLESS}`;
    const calls: number[] = [];
    const log: string[] = [];
    const kill = (pid: number) => { calls.push(pid); throw Object.assign(new Error("kill EPERM"), { code: "EPERM" }); };
    const reading = () => { throw new Error("not read while a browser is alive"); };
    expect(await cool({ killStrays: true, strays: () => [survivor, survivor, "0 x", "1 x", "x y"], kill, log: (l) => log.push(l), reading })).toBe(false);
    expect(calls).toEqual([P1]);
    expect(log[1]).toBe(`cool-down: SIGKILL ${P1} failed: EPERM`);
    expect(log[2]).toMatch(/^cool-down: 5 browser process\(es\) alive after SIGKILL — refusing to start a browser lane:/);
  });

  test("without --kill-strays nothing is signalled; with nothing listed nothing is signalled", async () => {
    const calls: number[] = [];
    const kill = (pid: number) => { calls.push(pid); };
    const log: string[] = [];
    expect(await cool({ killStrays: false, strays: () => [`${P1} ${HEADLESS}`], kill, log: (l) => log.push(l) })).toBe(false);
    expect(log[0]).toMatch(/alive \(another run's, or a leak — pass --kill-strays to kill leaks\) — refusing/);
    log.length = 0;
    expect(await cool({ killStrays: true, strays: () => [], kill, log: (l) => log.push(l) })).toBe(true);
    expect(log.join("\n")).not.toContain("--kill-strays");
    expect(calls).toEqual([]);
  });

  test("a list that cannot be read refuses, before a kill and after one", async () => {
    const unreadable = () => { throw new Error("cannot read the process list (ps EPERM)"); };
    const log: string[] = [];
    expect(await cool({ killStrays: true, strays: unreadable, kill: () => { throw new Error("no kill expected"); }, log: (l) => log.push(l) })).toBe(false);
    expect(log).toEqual(["cool-down: REFUSED — cannot read the process list (ps EPERM)"]);
    log.length = 0;
    const lists = [[`${P1} ${HEADLESS}`]];
    const calls: number[] = [];
    expect(await cool({ killStrays: true, strays: () => lists.shift() ?? unreadable(), kill: (pid) => { calls.push(pid); }, log: (l) => log.push(l) })).toBe(false);
    expect(calls).toEqual([P1]);
    expect(log[1]).toBe("cool-down: REFUSED — cannot read the process list (ps EPERM)");
  });

  test("the default kill SIGKILLs the listed PID, and only that one", async () => {
    const victim = sleepingShell("victim");
    const bystander = sleepingShell("bystander");
    try {
      const lists = [[`${victim.pid} fake-browser`], []];
      expect(await cool({ killStrays: true, strays: () => lists.shift()!, log: () => {} })).toBe(true);
      expect(await victim.exit).toEqual([null, "SIGKILL"]);
      expect(bystander.shell.exitCode).toBeNull();
    } finally {
      process.kill(bystander.pid, "SIGKILL");
      await bystander.exit;
    }
  });
});

describe("--browser (HARDENING #75)", () => {
  const withArgv = <T>(extra: string[], f: () => T): T => {
    const saved = process.argv;
    process.argv = [...saved, ...extra];
    try { return f(); } finally { process.argv = saved; }
  };
  test("defaults to chromium and forwards nothing; firefox is forwarded as the flag; anything else is refused when asked", () => {
    expect(withArgv([], () => [browserName(), browserArgv()])).toEqual(["chromium", []]);
    expect(withArgv(["--browser", "firefox"], () => [browserName(), browserArgv()])).toEqual(["firefox", ["--browser", "firefox"]]);
    expect(() => withArgv(["--browser", "webkit"], () => browserName())).toThrow(/--browser webkit: chromium or firefox/);
  });
});
