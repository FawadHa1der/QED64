-- The whole-Mathlib (`full`) differential's input (pipeline/release/adopt-full.sh, D1; docs/SERVER-SLIM-REBAKE.md,
-- "The whole-Mathlib entry"). adopt-full writes the full entry's header (`import QED64.Essential`, `import Mathlib`) and
-- a module-count line above these lines, and tests/fixtures/slim-stress.lean's after them. The region
-- (`snapshot-probe --via-mem` on full.snap) and a fresh import of the fat tree must print byte-identical messages, with
-- an error on each line that ends in the mark `-- expect: error` and on no other line, and no unknown name.
-- Each `-- importer:` line lists a module beyond curated Mathlib that has an `import all` edge; one that no case below
-- reaches says so, `(no case: <why>)`. adopt-full drops full while an importer beyond curated is not listed. The check
-- is per importer: a new edge of a listed importer shows only in the edge count. At a new Mathlib pin, add a case for
-- each new edge and list each new importer. From Phase 0's edges-body.lean (Mathlib fc4f59e, Batteries b4b25a3886);
-- its `#check @Batteries.BinaryHeap.maxChild_isChild` named a module-private theorem and now checks the public
-- `size_singleton`. `decide` on `Nat.bitwise` fails on both arms (the `.server` import level, as slim-stress.lean's
-- `Nat.toDigits` case): that error is part of the expected output.
-- importer: Batteries.Control.LawfulMonadState (no case: opens Init/Std/Lean only)
-- importer: Batteries.Control.OptionT (no case: opens Init/Std/Lean only)
-- importer: Batteries.Data.Array.QSort
-- importer: Batteries.Data.BinaryHeap.Lemmas
-- importer: Batteries.Data.BinaryHeap.WF (no case: opens BinaryHeap.Basic, as BinaryHeap.Lemmas does)
-- importer: Batteries.Data.ByteSlice (no case: opens Init/Std/Lean only)
-- importer: Batteries.Data.OrderedAssocList
-- importer: Batteries.Data.String.Lemmas
-- importer: Batteries.Lean.EStateM (no case: opens Init/Std/Lean only)
-- importer: Batteries.Lean.LawfulMonad (no case: opens Init/Std/Lean only)
-- importer: Batteries.Lean.LawfulMonadLift (no case: opens Init/Std/Lean only)
-- importer: Batteries.Lean.Meta.Simp (no case: opens Init/Std/Lean only)
-- importer: Mathlib.Data.Int.Bitwise
-- importer: Mathlib.Data.Nat.Bitwise
-- importer: Mathlib.Data.Num.Lemmas
-- importer: Mathlib.Data.String.Basic
-- importer: Mathlib.NumberTheory.Height.MvPolynomial

-- Mathlib.Data.{Nat,Int}.Bitwise, Mathlib.Data.Num.Lemmas -> import all Init.Data.Nat.Bitwise.Basic (`Nat.bitwise`)
example (m : ℕ) : Nat.bitwise and 0 m = 0 := by simp [Nat.bitwise_zero_left]
example : Nat.bitwise bne 12 10 = 6 := by decide -- expect: error
#eval Nat.bitwise or 12 10
example : Int.bodd 2 = false := Int.bodd_two
-- Mathlib.Data.String.Basic -> import all Init.Data.Ord.String (`String.compare`), Init.Data.String.Iterator (`Iterator.curr`)
example {s₁ s₂ : String} : s₁ < s₂ ↔ s₁.toList < s₂.toList := String.lt_iff_toList_lt
example : compare "abc" "abd" = .lt := by decide
#eval compare "abc" "abd"
-- Mathlib.NumberTheory.Height.MvPolynomial -> import all Mathlib.NumberTheory.Height.Basic (the first Mathlib -> Mathlib edge)
#check @AbsoluteValue.iSup_abv_linearMap_apply_le
-- Batteries: 24 edges in 12 files; Batteries -> Batteries: BinaryHeap.Lemmas -> BinaryHeap.{Basic,WF}, BinaryHeap.WF -> BinaryHeap.Basic,
-- OrderedAssocList -> AssocList, String.Lemmas -> String.Legacy; Array.QSort -> Init.Data.Array.QSort.Basic; the rest open Init/Std/Lean modules
#check @Array.qsort_sorted
#eval (#[3, 1, 2] : Array Nat).qsort (· < ·)
#check @Batteries.BinaryHeap.size_singleton
example : Batteries.AssocList.headKey? (.cons 1 2 .nil : Batteries.AssocList ℕ ℕ) = some 1 := rfl
#check @String.lt_antisymm
