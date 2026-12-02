-- The slim-bake audit's differential input (docs/SERVER-SLIM-REBAKE.md, "Repeat this audit at every Mathlib pin").
-- The slim snapshot (`snapshot-probe --via-mem`) and a fresh import of the fat tree (`--fresh-import --lib <fat tree>`),
-- both with `--dump-messages`, must print byte-identical messages. The first block holds the cases the 4.34
-- audit lists; the v4.35 and v4.36 blocks each target the new `import all` edges of their pin. At the next pin, add a block
-- for its new edges. Committed 2026-11-21 (the v4.36 landing review); the v4.36 audit ran these lines, without this
-- header, as work/slim-stress-436.lean. A line that must fail ends with `-- expect: error`: adopt-full's D1
-- (HARDENING #100) wants an error on each such line and on no other.
import QED64.Essential

-- rewriting + instances over ℝ
example (a b c : ℝ) : c * b * a = b * (a * c) := by
  rw [mul_comm c b, mul_assoc b c a, mul_comm c a]
-- linear arithmetic
example (x y : ℝ) (h1 : x < y) (h2 : 0 < x) : x * 2 < y * 2 := by linarith
-- norm_num kernel-checked arithmetic
example : (2 : ℝ) + 2 = 4 := by norm_num
example : (37 : ℕ).Prime := by norm_num
-- decide (kernel reduction)
example : (12 : ℕ) ∣ 132 := by decide
-- simp with lemma sets
example (n : ℕ) : n + 0 = n := by simp
example (l : List ℕ) : (l ++ []).length = l.length := by simp
-- typeclass-heavy: fields, groups
example (a : ℚ) (h : a ≠ 0) : a * a⁻¹ = 1 := mul_inv_cancel₀ h
-- structure projections + omega
example (n m : ℕ) (h : n ≤ m) : n ≤ m + 5 := by omega
-- exact term-mode through the algebra hierarchy
example (a b : ℝ) : a + b = b + a := add_comm a b
#check @mul_comm
#eval (2 + 2 : ℕ)
-- v4.35 additions: the targets of the new `import all` edges outside Init/Std/Lean/Lake
-- (Mathlib.Data.Nat.Digits.Defs → Init.Data.Repr, Mathlib.Tactic.ToDual → Init.Core)
example : Nat.digits 10 123 = [3, 2, 1] := by norm_num
#eval Nat.digits 10 123
example : Nat.toDigits 10 123 = ['1', '2', '3'] := by decide -- expect: error
example (a b : ℕ) (h : a ≤ b) : OrderDual.toDual b ≤ OrderDual.toDual a := h
-- v4.36 additions: the target of the new `import all` edge outside Init/Std/Lean/Lake
-- (Mathlib.Tactic.Cases → Lean.Elab.Tactic.Induction): `cases'` and `induction'`
example (n : ℕ) : n = 0 ∨ 0 < n := by
  cases' n with k
  · left; rfl
  · right; exact Nat.succ_pos k
example (n : ℕ) : 0 + n = n := by
  induction' n with k ih
  · simp
  · simp
