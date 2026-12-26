def accepted := (include_str "accepted.txt").toList.splitOn '\n'

theorem confined : accepted.length = 1 + 3 * 3 ∧ ∀ p ∈ accepted,
    p ≠ [] ∧ p.head? ≠ some '/' ∧ ['.', '.'] ∉ p.splitOn '/' := by decide +kernel
