// mkLeanString (lean.worker.js) copies a JS string into the wasm heap with the
// glue's stringToNewUTF8 and hands the copy to lean_mk_string. stringToNewUTF8
// returns 0 when its malloc fails (near the heap's cap, emsdk 6.0.5 and 7.0.0
// alike); that NULL must never reach Lean. The batch compile wraps the call in
// its try, so the throw becomes a recoverable COMPILE_CRASHED.
//
// The REAL worker script in a vm sandbox (the liveness.test.ts pattern), with a
// fake module passed in: no wasm, no browser.
import { beforeAll, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { failureKindOf } from "../../lib/failure";

type Ptr = number | bigint;
interface FakeModule {
  stringToNewUTF8(text: string): Ptr;
  _lean_mk_string(cstr: bigint): bigint;
  _free(ptr: bigint): void;
}
type MkLeanString = (text: string, mod: FakeModule) => bigint;

let mkLeanString: MkLeanString;
beforeAll(() => {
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
  mkLeanString = (sandbox as { __qed64TestExports?: { mkLeanString: MkLeanString } }).__qed64TestExports!.mkLeanString;
});

/** A fake module whose stringToNewUTF8 answers `copy`, recording every call Lean would see. */
function fakeModule(copy: Ptr) {
  const calls = { mk: [] as bigint[], free: [] as bigint[] };
  const mod: FakeModule = {
    stringToNewUTF8: () => copy,
    _lean_mk_string: (cstr) => { calls.mk.push(cstr); return 0x9000n; },
    _free: (ptr) => { calls.free.push(ptr); },
  };
  return { mod, calls };
}

describe("mkLeanString: a failed copy never reaches lean_mk_string", () => {
  test.each([["Number 0", 0], ["BigInt 0n", 0n]] as const)("stringToNewUTF8 returning %s throws, and Lean sees nothing", (_label, zero) => {
    const { mod, calls } = fakeModule(zero);
    expect(() => mkLeanString("#eval", mod)).toThrow(/could not allocate the copy of a 5-character string in the wasm heap/);
    expect(calls.mk).toEqual([]);
    expect(calls.free).toEqual([]);
  });

  test("the failure reads as out of memory to the page (lib/failure.ts)", () => {
    const { mod } = fakeModule(0);
    let message = "";
    try { mkLeanString("#eval", mod); } catch (e) { message = (e as Error).message; }
    expect(failureKindOf("COMPILE_CRASHED", message)).toBe("oom");
  });

  test("a copy that succeeds goes to lean_mk_string and is freed, as before", () => {
    const { mod, calls } = fakeModule(4096);
    expect(mkLeanString("#eval", mod)).toBe(0x9000n);
    expect(calls.mk).toEqual([4096n]);
    expect(calls.free).toEqual([4096n]);
  });
});
