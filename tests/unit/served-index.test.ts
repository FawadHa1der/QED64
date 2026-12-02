// The tracked public/snapshots/index.json may serve an opt-in entry (QED64's `full`, All of Mathlib; HARDENING #100)
// only from a checkout that keeps it inert, and the entry must stay out of every older reader's automatic paths. The
// rules are pipeline/release/full-checks.mjs's optInProblems, which pipeline/release/adopt-full.sh applies to the
// staged set before it is served; this test holds the tracked index to them at every commit. It also runs the kill
// switch's line from docs/DEPLOY.md ("All of Mathlib"), the one way an opt-in entry leaves the served index.
import { describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as lib from "../../lib/snapshots";
import { optInProblems, type Entry, type Index, type OptInGate } from "../../pipeline/release/full-checks.mjs";

const root = path.resolve(__dirname, "../..");
// The gate is read through the CLI, as adopt-full.sh reads it: Node's own type stripping, not vitest's module runner,
// and no static import of a frontend/ file into the root tsconfig's program.
const gateCli = () => spawnSync("node", [path.join(root, "pipeline/release/full-checks.mjs"), "gate", "--repo", root], { encoding: "utf8", timeout: 30_000 });

const MiB = 1048576, GiB = 1073741824;
const entry = (name: string, bytes: number, extra: Record<string, unknown> = {}): Entry => ({ name, url: `/snapshots/${name}.x.snapz`, bytes, imports: [], ...extra });
const ROOTS = [...lib.LEGACY_UMBRELLA_ROOTS];
const INIT = entry("init", 107 * MiB);
const CUR = entry("mathlib", 1036 * MiB, { imports: ["QED64.Essential"], roots: ROOTS });
const FULL = entry("full", 2056 * MiB, { imports: ["QED64.Essential", "Mathlib"], roots: ROOTS, label: "All of Mathlib (experimental)", initialBytes: 3584 * MiB, maximumBytes: 8 * GiB, optIn: true });
const OK: OptInGate = { rules: 1, page: 1 };
const NONE: OptInGate = { rules: null, page: null };
const index = (...snapshots: Entry[]): Index => ({ schema: "qed64.snapshot-index/v1", snapshots });
const without = (e: Entry, ...keys: string[]): Entry => { const c: Entry = { ...e }; for (const k of keys) delete c[k]; return c; };
/** The problems, one per line, for `toMatch`. */
const problems = (idx: Index, gate: OptInGate = OK) => optInProblems(idx, lib, gate).join("\n");

describe("the served snapshot index and the opt-in rules (HARDENING #100)", () => {
  test("1: the tracked index meets them (init never declares optIn or maximumBytes; an opt-in entry only with both gate constants)", () => {
    const tracked = JSON.parse(fs.readFileSync(path.join(root, "public/snapshots/index.json"), "utf8")) as Index;
    let gate = OK;
    if ((tracked.snapshots as unknown as lib.SnapshotEntry[]).some((e) => lib.isOptIn(e))) {
      const r = gateCli();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const m = /OPT_IN_RULES (\d+), frontend\/src\/library-choice\.ts OPT_IN_PAGE (\d+)$/m.exec(r.stdout);
      expect(m, r.stdout).not.toBeNull();
      gate = { rules: Number(m![1]), page: Number(m![2]) };
    }
    expect(optInProblems(tracked, lib, gate)).toEqual([]);
  });

  test("2: the rules, on fixtures", () => {
    expect(optInProblems(index(INIT, CUR, FULL), lib, OK)).toEqual([]);
    expect(optInProblems(index(INIT, CUR), lib, NONE)).toEqual([]); // no opt-in entry: no gate
    // the gate: both constants, 1 or more
    const noRules = optInProblems(index(INIT, CUR, FULL), lib, { rules: null, page: 1 });
    expect(noRules).toHaveLength(1);
    expect(noRules[0]).toMatch(/OPT_IN_RULES/);
    const noPage = optInProblems(index(INIT, CUR, FULL), lib, { rules: 1, page: 0 });
    expect(noPage).toHaveLength(1);
    expect(noPage[0]).toMatch(/OPT_IN_PAGE/);
    // never on the base entry
    expect(problems(index({ ...INIT, optIn: true }, CUR, FULL))).toMatch(/init: the base entry declares optIn/);
    const maxInit = optInProblems(index({ ...INIT, maximumBytes: 8 * GiB }, CUR, FULL), lib, OK);
    expect(maxInit).toHaveLength(1);
    expect(maxInit[0]).toMatch(/init: the base entry declares maximumBytes/);
    // choosable: optIn exactly true, with roots
    expect(problems(index(INIT, CUR, { ...FULL, optIn: false }))).toMatch(/is not choosable/);
    const rootless = problems(index(INIT, CUR, without(FULL, "roots")));
    expect(rootless).toMatch(/is not choosable/);
    expect(rootless).toMatch(/are not mathlib's/);
    expect(problems(index(INIT, CUR, without(FULL, "initialBytes")))).toMatch(/full: no initialBytes/);
    expect(problems(index(INIT, CUR, without(FULL, "maximumBytes")))).toMatch(/full: no maximumBytes/);
    // beside curated, with curated's roots (equal as a set) and more bytes: an older reader's tie stays on curated
    expect(problems(index(INIT, FULL))).toMatch(/no mathlib entry beside it/);
    expect(problems(index(INIT, CUR, { ...FULL, roots: [...ROOTS, "Cslib"] }))).toMatch(/are not mathlib's/);
    expect(problems(index(INIT, CUR, { ...FULL, roots: ROOTS.filter((r) => r !== "MIL") }))).toMatch(/are not mathlib's/);
    expect(optInProblems(index(INIT, without(CUR, "roots"), FULL), lib, OK)).toEqual([]); // a legacy curated: entryRoots gives the umbrella's
    expect(optInProblems(index(INIT, CUR, { ...FULL, roots: [...ROOTS].reverse() }), lib, OK)).toEqual([]); // a set: order is free
    expect(problems(index(INIT, CUR, { ...FULL, bytes: CUR.bytes }))).toMatch(/not more than mathlib's/);
  });

  test("3: this checkout's gate: lib/snapshots.ts OPT_IN_RULES 1 and frontend/src/library-choice.ts OPT_IN_PAGE 1, read by Node's own type stripping", () => {
    const r = gateCli();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("opt-in gate: lib/snapshots.ts OPT_IN_RULES 1, frontend/src/library-choice.ts OPT_IN_PAGE 1\n");
  });

  test("4: the kill switch's line in docs/DEPLOY.md deletes the opt-in entry and keeps the index's format", () => {
    const deploy = fs.readFileSync(path.join(root, "docs/DEPLOY.md"), "utf8");
    const KILL = `node -e 'const fs = require("fs"), f = "public/snapshots/index.json"`;
    const found = deploy.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(KILL));
    expect(found).toHaveLength(1);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qed64-served-index-"));
    try {
      const file = path.join(dir, "public/snapshots/index.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [INIT, CUR, FULL] }, null, 2)); // bake-snapshot's format
      const r = spawnSync("bash", ["-c", found[0]!], { cwd: dir, encoding: "utf8", timeout: 30_000 });
      expect(r.status, r.stderr).toBe(0);
      const after = fs.readFileSync(file, "utf8");
      expect(after).toBe(JSON.stringify({ schema: "qed64.snapshot-index/v1", snapshots: [INIT, CUR] }, null, 2));
      expect(optInProblems(JSON.parse(after) as Index, lib, NONE)).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
