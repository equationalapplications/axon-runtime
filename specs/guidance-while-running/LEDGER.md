# LEDGER — guidance-while-running (PR #60)

**Spec:** [spec.md](./spec.md) r3.2 (APPROVED 2026-12-05) · **Plan:** [plan.md](./plan.md) (Tasks 1–10)
**In flight:** Task 10 (#59 Status flip) dispatched — final implementer task.

One checkbox per plan task; ticked only after that task's verification passes (controller-run gates + review disposition). Evidence link per tick.

- [x] Task 1: Deploy config field `mid_job_guidance` (D2) — commit `143b667`; controller gates green (24 files check: 23→23, 262 tests, typecheck+build rc0); T1.5 Haiku depth-high rung: APPROVE WITH NITS ($0.006), sole MINOR adjudicated ACCEPTED-transient (doc comment states end-state; wired by Tasks 3/4/6 in this same PR)
- [x] Task 2: GuidanceStore service (D5/D6 snapshot + revision/marker semantics) — commit `c28070d` + fold `e6da075`; controller gates green (278 tests, 24 files, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.006); MINOR array-aliasing FIXED + coverage pins added (fold e6da075)
- [x] Task 3: Pool wiring — open at submit, close on settle (D5/D11/D13) — commit `4eeaf52` + fold `8dd9d64`; controller gates green (282 tests, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.008); both MINORs folded (prepare-window coverage + items pin), 1 NIT declined (plan-mandated harness shape)
- [x] Task 4: Adapter — name dispatch, `get_guidance` tool, tools array, system-prompt sentence (D1/D3/D6/D12) — commit `0bc766e`; controller gates green (295 tests, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.007); both MINORs adjudicated ACCEPTED-transient (wired by Tasks 5/6 in this same PR); D3 behavior change noted as spec-intended
- [x] Task 5: LocalExecutor wiring — reader + flag-dependent harness version (D8/D11) — commits `7cc63dd` + folds `331e76d`/fold2; controller gates green (298 tests, typecheck+build rc0); T1.5 Haiku depth-high: REQUEST CHANGES -> 1 MINOR fixed (unopened-job fallback + discriminating test), 1 MAJOR adjudicated accepted-transient (worker wiring = Task 6, this same PR; flag-driven version is D8's letter)
- [x] Task 6: Server route + worker wiring (D2/D4/D9) — commit `780aac9` + fold; controller gates green (308 tests, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.011); 2 test-side MINORs folded (dispatch-202 assert + harness teardown); resolves Task 5's MAJOR (worker wiring) in-tree
- [x] Task 7: Client HTTP method (D10) — commit `e2823f9` + fold; controller gates green (313 tests, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.005); 1 MINOR folded (non-JSON error-body guard, RED-verified)
- [x] Task 8: CLI `update-guidance` subcommand with arg-parse mutual exclusion (D10 owner amendment) — commit `1f0fcea` + fold; controller gates green (318 tests, typecheck+build rc0); T1.5 Haiku depth-high: APPROVE WITH NITS ($0.004); MINOR adjudicated: filename kept (plan-mandated) + scope comment; action-mock tests = documented follow-up
- [x] Task 9: README updates (investigation §7 + D13) — commit `9100212`; controller-inspected (docs-only, plan's verification clause): all 5 plan edits verbatim + correct placement, renumbering clean, invariants 6+8 confirmed; gates re-run rc0 (318 tests); no paid rung per docs-only clause
- [ ] Task 10: Carry the missed step-8 cleanup — guidance-in-job spec Status flip (issue #59)
