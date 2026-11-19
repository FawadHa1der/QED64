// mountPacks (lean.worker.js) mounts Blob-backed library packs through Emscripten's WORKERFS. emsdk 6.0.13 removed
// FS.filesystems (emscripten#27940); a runtime built with it exports WORKERFS on Module instead (the kernel's
// EXPORTED_RUNTIME_METHODS). The page boots with no packs (D1), so no browser lane reaches this line; this test is
// what pins it, for both glue shapes.
//
// The REAL worker script in a vm sandbox (the liveness.test.ts pattern), with a fake FS: no wasm, no browser.
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

type Mount = { fs: unknown; opts: { packages: { metadata: { files: unknown[] }; blob: Blob }[] }; at: string };
interface FakeFS {
  filesystems?: { WORKERFS: unknown };
  mounts: Mount[];
  dirs: string[];
  mkdir(p: string): void;
  mount(fs: unknown, opts: Mount["opts"], at: string): void;
  analyzePath?(p: string): { exists: boolean };
}
type MountPacks = (FS: FakeFS, packs: unknown[], defaultMountPoint: string) => void;

function loadWorker(module: Record<string, unknown>) {
  const workers = path.resolve(__dirname, "../../public/workers");
  const sandbox: Record<string, unknown> = {
    crypto, performance, Blob, URL, WebAssembly, SharedArrayBuffer, Atomics, TextEncoder, TextDecoder, BigInt, console,
    setTimeout, clearTimeout, clearInterval,
    setInterval: (fn: () => void, ms: number) => { const t = setInterval(fn, ms); t.unref(); return t; },
    fetch: () => Promise.reject(new Error("no network in unit tests")),
  };
  sandbox.self = sandbox;
  sandbox.postMessage = () => {};
  sandbox.addEventListener = () => {};
  sandbox.crossOriginIsolated = true;
  sandbox.importScripts = (name: string) => vm.runInContext(readFileSync(path.join(workers, name), "utf8"), sandbox, { filename: name });
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(path.join(workers, "lean.worker.js"), "utf8"), sandbox, { filename: "lean.worker.js" });
  sandbox.Module = module;
  return (sandbox as { __qed64TestExports?: { mountPacks: MountPacks } }).__qed64TestExports!.mountPacks;
}

function fakeFS(withFilesystems: unknown): FakeFS {
  const fs: FakeFS = {
    mounts: [],
    dirs: [],
    mkdir(p) { if (this.dirs.includes(p)) { const e = new Error("exists") as Error & { errno: number }; e.errno = 20; throw e; } this.dirs.push(p); },
    mount(f, opts, at) { this.mounts.push({ fs: f, opts, at }); },
  };
  if (withFilesystems) fs.filesystems = { WORKERFS: withFilesystems };
  return fs;
}

const pack = () => ({
  id: "lean-core",
  mountPoint: "/lib/lean",
  metadata: { files: [{ filename: "/Init.olean", start: 0, end: 4 }] },
  blob: new Blob([new Uint8Array([1, 2, 3, 4])]),
});

describe("mountPacks: a Blob pack mounts through whichever WORKERFS the glue offers (emscripten#27940)", () => {
  test("emsdk 6.0.5: FS.filesystems.WORKERFS", () => {
    const old = { via: "FS.filesystems" };
    const FS = fakeFS(old);
    loadWorker({})(FS, [pack()], "/lib/lean");
    expect(FS.mounts.map((m) => [m.fs, m.at])).toEqual([[old, "/lib/lean"]]);
    expect(FS.mounts[0]!.opts.packages[0]!.metadata.files).toEqual([{ filename: "/Init.olean", start: 0, end: 4 }]);
  });

  test("a glue without FS.filesystems (emsdk >= 6.0.13): Module.WORKERFS", () => {
    const next = { via: "Module.WORKERFS" };
    const FS = fakeFS(null);
    loadWorker({ WORKERFS: next })(FS, [pack()], "/lib/lean");
    expect(FS.mounts.map((m) => [m.fs, m.at])).toEqual([[next, "/lib/lean"]]);
  });

  test("both present: Module.WORKERFS wins (the same object in a real glue)", () => {
    const next = { via: "Module.WORKERFS" };
    const FS = fakeFS({ via: "FS.filesystems" });
    loadWorker({ WORKERFS: next })(FS, [pack()], "/lib/lean");
    expect(FS.mounts[0]!.fs).toBe(next);
  });

  test("no packs: nothing is mounted and neither route is read (the page's own boot, D1)", () => {
    const FS = fakeFS(null);
    expect(() => loadWorker({})(FS, [], "/lib/lean")).not.toThrow();
    expect(FS.mounts).toEqual([]);
  });
});
