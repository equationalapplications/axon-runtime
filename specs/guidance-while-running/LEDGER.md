# LEDGER — guidance-while-running (PR #60)

**Spec:** [spec.md](./spec.md) r3.2 (APPROVED 2026-12-05) · **Plan:** [plan.md](./plan.md) (Tasks 1–10)
**In flight:** baseline gates running; no task dispatched yet.

One checkbox per plan task; ticked only after that task's verification passes (controller-run gates + review disposition). Evidence link per tick.

- [ ] Task 1: Deploy config field `mid_job_guidance` (D2)
- [ ] Task 2: GuidanceStore service (D5/D6 snapshot + revision/marker semantics)
- [ ] Task 3: Pool wiring — open at submit, close on settle (D5/D11/D13)
- [ ] Task 4: Adapter — name dispatch, `get_guidance` tool, tools array, system-prompt sentence (D1/D3/D6/D12)
- [ ] Task 5: LocalExecutor wiring — reader + flag-dependent harness version (D8/D11)
- [ ] Task 6: Server route + worker wiring (D2/D4/D9)
- [ ] Task 7: Client HTTP method (D10)
- [ ] Task 8: CLI `update-guidance` subcommand with arg-parse mutual exclusion (D10 owner amendment)
- [ ] Task 9: README updates (investigation §7 + D13)
- [ ] Task 10: Carry the missed step-8 cleanup — guidance-in-job spec Status flip (issue #59)
