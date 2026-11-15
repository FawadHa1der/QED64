-- Regenerates the `wire0044` vectors of tests/fixtures/stack-limit-messages.json (HARDENING #92): the fork's runtime
-- with kernel patch 0044 (lean-v4.35.0-0bf1fb2 on) elaborates the two stack-guard cases for real at a browser
-- Worker's stack and encodes each error as the FileWorker does: the whole getInteractiveDiagnostics entry (widgets on,
-- its `code` included) and publishDiagnostics' message and code. The cases are the release gate's (its probe
-- stack-guard-code.lean): the Meta guard under `decide`, the kernel guard under `decide +kernel` (since 0044 without
-- `decide`'s wrapper) and an ordinary error. Run with a 0044 artifact (its lib/lean beside it):
--   mkdir <dir> && cp tests/fixtures/stack-limit-wire-0044.lean <dir>/input.lean
--   LEAN4_WASM64_PTHREAD_STACK_MB=0.68 node --stack-size=8192 <lean4-wasm64>/node-runner.mjs --artifact <artifact> \
--     --work <dir> -- /work/input.lean
-- It prints one JSON line per error, then WIRE DONE, and never exits (the one-shot CLI stays alive): stop it then.
-- The helpers are small top-level definitions, as in the gate's probe: one `elab` with the whole body nested in `do`
-- exhausts Chrome's stack while it is itself being elaborated.
import Lean
open Lean Elab Command Widget Server

-- the cases' errors must reach `messages` before `#wire` reads them, not an async task's snapshot
set_option Elab.async false

def elabCaptured (cmd : Syntax) : CommandElabM MessageLog := do
  let saved := (← get).messages
  modify fun s => { s with messages := {} }
  try elabCommand cmd catch ex => logException ex
  let msgs := (← get).messages
  modify fun s => { s with messages := saved ++ msgs }
  return msgs

def rpcJson (d : InteractiveDiagnostic) : Json :=
  (Id.run ((rpcEncode d).run {})).1

def wireLine (name : String) (d : InteractiveDiagnostic) : String :=
  let p := d.toDiagnostic
  s!"\{\"name\":{(toJson name).compress},\"code\":{(toJson p.code?).compress},\"pub\":{(toJson p.message).compress},\"rpc\":{(rpcJson d).compress}}"

def printWire (name : String) (fm : FileMap) (m : Message) : IO Unit := do
  unless m.severity == .error do return
  IO.println (wireLine name (← msgToInteractiveDiagnostic fm m true))

syntax (name := wireCmd) "#wire " str command : command

@[command_elab wireCmd] def elabWire : CommandElab := fun stx => do
  let msgs ← elabCaptured stx[2]
  let fm ← getFileMap
  msgs.toList.forM (printWire (stx[1].isStrLit?.getD "?") fm ·)

#wire "meta" theorem deepMeta : ∀ n : Fin 40, ∀ m : Fin 40, n * m = m * n := by decide
#wire "kernel" theorem deepKernel : ∀ n : Fin 320, ∀ m : Fin 320, n * m = m * n := by decide +kernel
#wire "plain" example : (2 : Nat) + 2 = 5 := by decide
#eval IO.println "WIRE DONE"
