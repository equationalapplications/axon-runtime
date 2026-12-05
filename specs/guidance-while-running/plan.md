# Guidance Delivered While the Job Runs — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the dispatcher push updated standing guidance to a running job (`POST /jobs/:id/guidance`) and let the worker model read it on demand through one new read-only in-process tool (`get_guidance`), behind a per-deploy opt-in flag.

**Architecture:** A per-node `GuidanceStore` service (src/service/guidance-store.ts) holds one per-job snapshot `{ revision, items, lastReadRevision }`, opened by the pool at submit (revision 1 = dispatch-time `job.guidance`) and closed when the job's `done` promise settles. The server route validates FIRST (two-step pipeline: shape+count parse, then content rules + byte cap), then resolves the job. The pool passes the store into the `LocalExecutor` constructor; the executor resolves the job's snapshot reader inside `run()` and hands it to the `HarnessAdapter` constructor (mirroring `extraSystemPrompt`). The adapter dispatches tool calls BY NAME in both flag states; `get_guidance` executes in-process, never in the job shell. The adapter never sees the deploy config; the flag's only signal inside the adapter is the presence of the reader.

**Tech Stack:** TypeScript (Node 24 via `export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"`), Fastify 5, Zod 4, Vitest (`npm run test`, `npm run typecheck`).

**Spec:** specs/guidance-while-running/spec.md (r3.2, APPROVED 2026-12-05). Backbone: specs/guidance-while-running/investigation.md. Executors read both.

## Global Constraints

- `CONTRACT_VERSION` stays 3. No JobRequest field, no envelope field, no telemetry FIELD, no ledger column grows (D8).
- No ledger column; no new writable surface (invariant 1); no new worker→dispatcher egress — the worker still binds loopback only and adds no worker-initiated connection to the dispatcher (invariant 2); the configured model endpoint remains the worker's only outbound connection.
- Flag-off node byte-for-byte identical: route table (no `/jobs/:id/guidance` route registered), tools array (singleton `run_shell`), SYSTEM_PROMPT, and `HARNESS_VERSION = 'deepseek-harness-0.1'` (D2, D3, D8, invariant 5). `HARNESS_VERSION = 'deepseek-harness-0.2'` only when the flag is on, selected executor-side in src/executor/local.ts from `cfg.midJobGuidance` (D8).
- `Executor.run` signature stays `(ws, job, signal)` (D11). The guidance store is passed via constructors, never via `run()` (D11). `src/executor/types.ts` and `src/executor/fake.ts` are untouched.
- `get_guidance` executes IN-PROCESS in the adapter. It NEVER runs in the job shell, and it is exempt from the `ws.dir` workspace guard (D3, invariant 3). Unknown tool name → the string `error: unknown tool <name>`, never spawns a shell (D3).
- Mid-job guidance passes the SAME two-step validation pipeline as dispatch-time guidance: `z.array(GuidanceItemSchema).max(MAX_GUIDANCE_ITEMS)` shape+count parse, then `validateGuidanceItems` against the node's `max_guidance_bytes` (D4, invariant 4). Renders verbatim under `GUIDANCE_END_LINE`.
- Snapshot semantics (D5/D6): snapshot starts at REVISION 1 (the dispatch-time `job.guidance` already rendered verbatim in the prompt), marker starts at 1; each POST replaces whole; identical-content re-push does NOT bump the revision; `[]` is the wire-level CLEAR at a new revision; an EMPTY snapshot answers `no standing guidance.` and the empty rule WINS over the unchanged rule.
- Response contract (D4): validation failures answer `400 {job_id, status:'rejected', reason:'malformed_payload'|'limit_exceeded'}`; unknown or non-running job answers `409 {error:'job is not running'}` (deliberately NOT 404); success answers `202 {job_id, status:'updated'}`. Documented Fastify-level exceptions: invalid JSON → Fastify's own 400 body without `reason`; missing content-type → 415.
- The route is registered ONLY on flag-on nodes; a flag-off node answers 404 exactly like an older runtime (D2, D9). `/nodeinfo` does NOT grow (D9). Capability probe = validate-first POST with an invalid body: capable node → 400 with `reason`, incapable → 404 without `reason`.
- CLI (D10, owner amendment): `axon update-guidance --job <job_id> --guidance-file <path> [--clear]`; `--guidance-file` and `--clear` are MUTUALLY EXCLUSIVE at arg-parse time — passing both is a parse error with a named message, neither silently wins. `--job` option + `ledger.nodeFor` resolution, matching the `status`/`cancel` convention. `loadGuidanceFile` reused AS-IS. Empty file without `--clear` → named CLI error. `run_shell` output stays byte-pure — no notices appended (D12).
- D12 polling guidance: the `get_guidance` tool description and the flag-on system-prompt sentence tell the model WHEN to poll (entering a new area of the codebase, before resuming after long shell loops) and that a read is NOT cheap (consumes a harness step + a full-context request). B2-lite (run_shell revision notice) is OUT OF SCOPE.
- Delivery honesty (D13, invariant 8): a 202 means STORED, never read. README and docs say stored-not-read.
- Source neutrality (invariant 6): no file names a guidance source system.
- Repo merges merge-commit only (never `--squash`). Conventional commits (`feat:`/`test:`/`docs:`). Do not push from this plan; do not modify the spec files named in Scope except `specs/guidance-in-job/spec.md`'s Status line.

---

### Task 1: Deploy config field `mid_job_guidance` (D2)

**Files:**
- Modify: `src/config/deploy.ts` (schema near lines 29-40; interface near lines 53-74; mapping in `loadDeployConfig` lines 83-107)
- Test: `tests/config/deploy.test.ts`
- Modify (fixtures): `tests/service/server.test.ts:28-35`, `tests/service/pool.test.ts:14-22`, `tests/executor/local.test.ts` (cfg fixture), `tests/client/http.test.ts` (any DeployConfig literal)

**Interfaces:**
- Consumes: existing `FileSchema`/`DeployConfig` (pattern of `extra_system_prompt`, deploy.ts:32-40).
- Produces: `DeployConfig.midJobGuidance: boolean` (REQUIRED in the interface — the Zod `.default(false)` guarantees presence). No other module changes yet.

- [ ] **Step 1: Write the failing tests**

Add to `tests/config/deploy.test.ts` (inside the existing `describe('loadDeployConfig')`):

```ts
  it('defaults mid_job_guidance to false', () => {
    expect(loadDeployConfig(writeConfig(), env).midJobGuidance).toBe(false);
  });

  it('honors an explicit mid_job_guidance: true', () => {
    expect(loadDeployConfig(writeConfig({ mid_job_guidance: true }), env).midJobGuidance).toBe(true);
  });

  it('rejects a non-boolean mid_job_guidance and any unknown key (.strict())', () => {
    expect(() => loadDeployConfig(writeConfig({ mid_job_guidance: 'yes' }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ mid_job_guidance_override: true }), env)).toThrow();
  });
```

Run: `npm run test -- tests/config/deploy.test.ts`
Expected: FAIL — `midJobGuidance` undefined / PropertyMissing, and the interface does not accept the field.

- [ ] **Step 2: Implement the field**

In `src/config/deploy.ts`, add to `FileSchema` (after `artifact_ttl_days`, before `extra_system_prompt`):

```ts
    /** Opt-in: expose the get_guidance read-only tool and the guidance push route on this node. */
    mid_job_guidance: z.boolean().default(false),
```

Add to the `DeployConfig` interface (after `artifactTtlDays`):

```ts
  midJobGuidance: boolean;
```

Add to the returned object in `loadDeployConfig` (after `artifactTtlDays: parsed.artifact_ttl_days,`):

```ts
    midJobGuidance: parsed.mid_job_guidance,
```

- [ ] **Step 3: Fix the typed DeployConfig fixtures**

Because `midJobGuidance` is required on the interface, add `midJobGuidance: false,` to every object literal typed `DeployConfig` in `tests/service/server.test.ts`, `tests/service/pool.test.ts`, `tests/executor/local.test.ts`, and `tests/client/http.test.ts`. (Use `npm run typecheck` to find them all.)

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/config/deploy.ts tests/config/deploy.test.ts tests/service/server.test.ts tests/service/pool.test.ts tests/executor/local.test.ts tests/client/http.test.ts
git commit -m "feat(config): mid_job_guidance deploy field, default false (.strict())"
```

---

### Task 2: GuidanceStore service (D5/D6 snapshot + revision/marker semantics)

**Files:**
- Create: `src/service/guidance-store.ts`
- Test: `tests/service/guidance-store.test.ts`

**Interfaces:**
- Consumes: `GuidanceItem` from `../contract/schema.js`; `renderGuidance` from `../contract/guidance.js`.
- Produces (used by Tasks 3, 4, 5, 6):

```ts
export interface GuidanceRead {
  revision: number;          // current snapshot revision
  items: GuidanceItem[];     // [] when the snapshot is empty/cleared
  changed: boolean;          // true when snapshot revision differs from the pre-read marker
}
export class GuidanceStore {
  open(jobId: string, guidance: GuidanceItem[] | undefined): void;
  update(jobId: string, items: GuidanceItem[]): number | null; // new/current revision; null when job absent
  read(jobId: string): GuidanceRead | undefined;               // moves the job's marker to the snapshot revision
  close(jobId: string): void;
}
```

- [ ] **Step 1: Write the failing tests**

Create `tests/service/guidance-store.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { GuidanceStore } from '../../src/service/guidance-store.js';
import { GUIDANCE_END_LINE, renderGuidance } from '../../src/contract/guidance.js';
import type { GuidanceItem } from '../../src/contract/schema.js';

const A = '3f1a6b8e-0000-4000-8000-0000000000b1';
const items: GuidanceItem[] = [{ label: 'ADR-7', text: 'use the envelope helper' }];
const other: GuidanceItem[] = [{ text: 'prefer vitest mocks over manual stubs' }];

describe('GuidanceStore', () => {
  it('opens at revision 1 with the dispatch-time guidance', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.read(A)).toEqual({ revision: 1, items, changed: false });
  });

  it('opens a job without guidance as an EMPTY snapshot at revision 1', () => {
    const store = new GuidanceStore();
    store.open(A, undefined);
    expect(store.read(A)).toEqual({ revision: 1, items: [], changed: false });
    expect(renderGuidance(store.read(A)!.items)).toBe('');
  });

  it('the first read reports changed=false (marker starts at 1, D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    const first = store.read(A)!;
    expect(first.changed).toBe(false);
    // the marker moved: an immediate re-read is unchanged
    expect(store.read(A)!.changed).toBe(false);
  });

  it('a second read of the same revision reports changed=false', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    store.read(A);
    expect(store.read(A)).toEqual({ revision: 1, items, changed: false });
  });

  it('update replaces WHOLE (no append) at revision 2 and the next read reports changed=true', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, other)).toBe(2);
    const snap = store.read(A)!;
    expect(snap).toEqual({ revision: 2, items: other, changed: true });
  });

  it('an identical-content re-push does NOT bump the revision (D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, [{ label: 'ADR-7', text: 'use the envelope helper' }])).toBe(1);
    expect(store.update(A, JSON.parse(JSON.stringify(items)))).toBe(1);
  });

  it('update compares the RENDERED bytes, so an empty-items push to an empty snapshot does not bump', () => {
    const store = new GuidanceStore();
    store.open(A, undefined);
    expect(store.update(A, [])).toBe(1);
  });

  it('update to a non-empty snapshot with [] bumps: [] is the wire-level CLEAR (D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, [])).toBe(2);
    expect(store.read(A)).toEqual({ revision: 2, items: [], changed: true });
  });

  it('update answers null for a job that is not open (server maps this to 409)', () => {
    const store = new GuidanceStore();
    expect(store.update(A, items)).toBeNull();
    expect(store.read(A)).toBeUndefined();
  });

  it('close removes the job entirely', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    store.close(A);
    expect(store.read(A)).toBeUndefined();
    expect(store.update(A, items)).toBeNull();
  });

  it('renderGuidance output ends with GUIDANCE_END_LINE (verbatim render, invariant 4)', () => {
    expect(renderGuidance(items).endsWith(GUIDANCE_END_LINE)).toBe(true);
  });

  it('guidance for one job never leaks into another', () => {
    const B = '3f1a6b8e-0000-4000-8000-0000000000b2';
    const store = new GuidanceStore();
    store.open(A, items);
    store.open(B, undefined);
    expect(store.read(B)!.items).toEqual([]);
    expect(store.update(B, other)).toBe(2);
    expect(store.read(A)!.items).toEqual(items);
  });
});
```

Because `renderGuidance` lives in `src/contract/guidance.ts` (not a store test helper), import it directly — replace the second import line with:

```ts
import { GUIDANCE_END_LINE, renderGuidance } from '../../src/contract/guidance.js';
```

Run: `npm run test -- tests/service/guidance-store.test.ts`
Expected: FAIL — module `../../src/service/guidance-store.js` not found.

- [ ] **Step 2: Implement the store**

Create `src/service/guidance-store.ts`:

```ts
import { renderGuidance } from '../contract/guidance.js';
import type { GuidanceItem } from '../contract/schema.js';

/** One read-only snapshot view handed to the adapter's get_guidance tool. */
export interface GuidanceRead {
  revision: number;
  items: GuidanceItem[];
  changed: boolean;
}

interface Entry {
  revision: number;
  items: GuidanceItem[];
  /** Revision the job's model last observed; starts at 1 (the prompt already carries revision 1). */
  lastReadRevision: number;
}

/**
 * In-memory per-job standing-guidance snapshots (spec D5/D6, invariant 1: the
 * only write surface is the dispatcher's push; the worker's tool only reads).
 * Entries exist for exactly the job's running window: open() at submit,
 * close() when the job's done promise settles.
 */
export class GuidanceStore {
  private readonly jobs = new Map<string, Entry>();

  /** Snapshot starts at REVISION 1 with the dispatch-time guidance ([] when absent). */
  open(jobId: string, guidance: GuidanceItem[] | undefined): void {
    this.jobs.set(jobId, { revision: 1, items: guidance ?? [], lastReadRevision: 1 });
  }

  /**
   * Replace-whole at a new revision. Identical RENDERED bytes do not bump
   * (a dispatcher retry after a network timeout cannot force a re-render).
   * Returns the stored revision, or null when no such job is running.
   */
  update(jobId: string, items: GuidanceItem[]): number | null {
    const entry = this.jobs.get(jobId);
    if (!entry) return null;
    if (renderGuidance(items) === renderGuidance(entry.items)) return entry.revision;
    entry.revision += 1;
    entry.items = items;
    return entry.revision;
  }

  /**
   * Reads the snapshot and moves the job's last-read marker to the snapshot
   * revision. `changed` compares the snapshot revision to the PRE-read marker,
   * so the FIRST read of a job dispatched with guidance is already "unchanged"
   * (the prompt carries revision 1 verbatim — spec D5/D6).
   */
  read(jobId: string): GuidanceRead | undefined {
    const entry = this.jobs.get(jobId);
    if (!entry) return undefined;
    const changed = entry.revision !== entry.lastReadRevision;
    entry.lastReadRevision = entry.revision;
    return { revision: entry.revision, items: entry.items, changed };
  }

  close(jobId: string): void {
    this.jobs.delete(jobId);
  }
}
```

Run: `npm run test -- tests/service/guidance-store.test.ts`
Expected: PASS (12 tests).

- [ ] **Step 3: Run the full suite and typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/service/guidance-store.ts tests/service/guidance-store.test.ts
git commit -m "feat(service): GuidanceStore with revision/marker snapshot semantics (D5/D6)"
```

---

### Task 3: Pool wiring — open at submit, close on settle (D5/D11/D13)

> Stage-close note (2026-12-05): tests that push mid-job then call
> `pool.drain()` must release the blocked executor (`blocking.finish()`)
> BEFORE draining — `drain()` waits on the blocked executor. The in-test
> `drain()` ordering below is superseded by that rule (applied in the landed
> tests).

**Files:**
- Modify: `src/service/pool.ts` (`PoolOptions` lines 12-19; `submit` lines 41-71)
- Test: `tests/service/pool.test.ts`

**Interfaces:**
- Consumes: `GuidanceStore` (Task 2). Produces: `PoolOptions.guidanceStore?: GuidanceStore` — present ONLY on flag-on nodes (worker.ts wiring in Task 6). The store entry exists exactly while the job is in the running map (a push during `prepare()`/`teardown()` is accepted and races normally — D13).

- [ ] **Step 1: Write the failing tests**

Add to `tests/service/pool.test.ts` (reuse the existing `makePool` harness; import `GuidanceStore`):

```ts
import { GuidanceStore } from '../../src/service/guidance-store.js';
```

Inside `makePool`, pass the store through when asked — change the returned object to also expose it:

```ts
function makePool(executor: Executor, over: Partial<DeployConfig> = {}, guidanceStore?: GuidanceStore) {
  const store = new JobStore(join(mkdtempSync(join(tmpdir(), 'axon-pool-')), 'jobs.db'));
  const artifacts = new ArtifactStore(mkdtempSync(join(tmpdir(), 'axon-pool-art-')));
  const merged = { ...cfg, ...over };
  const budget = new BudgetGuard(store, merged);
  return {
    store,
    artifacts,
    guidanceStore,
    pool: new JobPool({ cfg: merged, store, executor, budget, artifacts, runtimeVersion: '0.1.0', guidanceStore }),
  };
}
```

New describe block:

```ts
describe('JobPool guidance-store lifecycle', () => {
  it('opens the snapshot at submit with the dispatch-time guidance', async () => {
    const gs = new GuidanceStore();
    const h = makePool(new FakeExecutor(), {}, gs);
    h.pool.submit(body(A, { guidance: [{ text: 'prefer vitest mocks' }] } as Partial<JobRequest>));
    expect(gs.read(A)).toMatchObject({ revision: 1, changed: false });
    await h.pool.drain();
  });

  it('closes the snapshot when the job settles (push after settle → null)', async () => {
    const gs = new GuidanceStore();
    const h = makePool(new FakeExecutor(), {}, gs);
    h.pool.submit(body(A));
    await h.pool.drain();
    expect(gs.read(A)).toBeUndefined();
    expect(gs.update(A, [])).toBeNull();
  });

  it('a push is accepted while the job runs, including during prepare (D13)', async () => {
    const gs = new GuidanceStore();
    const blocking = new BlockingExecutor();
    const h = makePool(blocking, {}, gs);
    h.pool.submit(body(A));
    await blocking.started;
    expect(gs.update(A, [{ text: 'mid-job update' }])).toBe(2);
    blocking.finish();
    await h.pool.drain();
  });
});
```

Run: `npm run test -- tests/service/pool.test.ts`
Expected: FAIL — `guidanceStore` is not a `PoolOptions` key (TS error) / snapshots never open.

- [ ] **Step 2: Implement the wiring**

In `src/service/pool.ts`:

```ts
import type { GuidanceStore } from './guidance-store.js';
```

Add to `PoolOptions`:

```ts
  /** Present only on nodes with mid_job_guidance enabled (spec D2/D11). */
  guidanceStore?: GuidanceStore;
```

In `submit()`, after `this.running.set(job.job_id, { controller, done });` replace the `finally` line with:

```ts
    this.opts.guidanceStore?.open(job.job_id, job.guidance);
    void done.finally(() => {
      this.opts.guidanceStore?.close(job.job_id);
      this.running.delete(job.job_id);
    });
```

Run: `npm run test -- tests/service/pool.test.ts`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/service/pool.ts tests/service/pool.test.ts
git commit -m "feat(pool): open/close per-job guidance snapshots around the running window (D5/D13)"
```

---

### Task 4: Adapter — name dispatch, `get_guidance` tool, tools array, system-prompt sentence (D1/D3/D6/D12)

**Files:**
- Modify: `src/harness/adapter.ts` (TOOLS lines 31-44; constructor lines 90-110; tool-call loop lines 263-269; `runTool` lines 334-359)
- Test: `tests/harness/adapter.test.ts`

**Interfaces:**
- Consumes: `GuidanceRead` type (Task 2) — the adapter takes a READER FUNCTION, never a store: `readGuidance?: () => GuidanceRead`. Produces: `HARNESS_VERSION_WITH_GUIDANCE = 'deepseek-harness-0.2'` export (Task 5 consumes); the reader's presence is the only flag signal inside the adapter.

- [ ] **Step 1: Write the failing tests**

Add to `tests/harness/adapter.test.ts` (reuse `endpoint`, `job`, `ws`, `stubFetch`, `assistantDone`, `assistantToolCall` at lines 9-65). Add imports at the top:

```ts
import { HARNESS_VERSION, HARNESS_VERSION_WITH_GUIDANCE, HarnessAdapter } from '../../src/harness/adapter.js';
import type { GuidanceRead } from '../../src/service/guidance-store.js';
import { GUIDANCE_END_LINE } from '../../src/contract/guidance.js';
```

Extend the tool-call helper to accept a tool name:

```ts
function assistantNamedToolCall(name: string, args: Record<string, unknown> = {}) {
  return {
    model: 'deepseek/deepseek-chat',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

```

Write this new describe block (the ONLY version — no draft variants). It reuses `endpoint`, `job()`, `ws()`, `assistantDone` from the file's existing helpers (lines 9-65):

```ts
describe('tool dispatch by name (D3)', () => {
  /** Two-turn stub: records every request body, answers responses in order. */
  function recordingFetch(responses: unknown[]): { fetchImpl: typeof fetch; seen: any[] } {
    const seen: any[] = [];
    let i = 0;
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      if (init?.body) seen.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  }

  const toolMsgIn = (body: any) => body.messages.find((m: any) => m.role === 'tool');

  it('flag OFF: the request tools array is exactly the run_shell singleton (invariant 5)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].tools).toHaveLength(1);
    expect(seen[0].tools[0].function.name).toBe('run_shell');
    expect(seen[0].tools[0].function.description).toBe('Run a shell command in the repository worktree and return its combined output.');
  });

  it('flag OFF: an unknown tool name answers `error: unknown tool <name>` and no shell runs (D3)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('deploy_to_prod'), assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('error: unknown tool deploy_to_prod');
  });

  it('flag OFF: a hallucinated get_guidance call answers the unknown-tool error too (no reader wired)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('error: unknown tool get_guidance');
  });

  it('flag ON: the tools array gains get_guidance after run_shell', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].tools.map((t: any) => t.function.name)).toEqual(['run_shell', 'get_guidance']);
  });

  it('flag ON: a changed snapshot returns the full render under the closing fence, plus its revision (D6)', async () => {
    const items = [{ text: 'prefer vitest mocks' }];
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 2, items, changed: true }),
    });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe(
      `Standing guidance (verbatim, from the dispatcher):\n- prefer vitest mocks\n${GUIDANCE_END_LINE}\n(revision 2)`,
    );
  });

  it('an unchanged snapshot (marker === revision) answers the one-line unchanged message (D6)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [{ text: 'g' }], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(toolMsgIn(seen[1]).content).toBe('standing guidance unchanged (revision 1).');
  });

  it('an EMPTY snapshot answers "no standing guidance." — empty wins over unchanged (D6)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(toolMsgIn(seen[1]).content).toBe('no standing guidance.');
  });

  it('get_guidance is EXEMPT from the ws.dir workspace guard (D3)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [{ text: 'g' }], changed: true }),
    });
    const noDir: Workspace = { jobId: 'j', dir: null };
    const outcome = await adapter.run(noDir, job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    // Not the workspace-guard error — the guidance render came back.
    expect(toolMsgIn(seen[1]).content).toContain('Standing guidance (verbatim, from the dispatcher):');
  });

  it('run_shell still dispatches by name on a flag-on node (byte-pure output, D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantToolCall('true'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('');
  });

  it('the flag-on system prompt gains exactly the polling sentence (D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].messages[0].role).toBe('system');
    expect(seen[0].messages[0].content).toContain(
      'call get_guidance when you enter a new area of the codebase or before resuming after a long shell loop',
    );
    expect(seen[0].messages[0].content).toContain('Each get_guidance read consumes a harness step and a full-context request');
  });

  it('the flag-off system prompt stays byte-identical to SYSTEM_PROMPT (invariant 5)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].messages[0].content).toBe(SYSTEM_PROMPT);
  });

  it('the get_guidance tool description says the read is NOT cheap and when to poll (D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    const desc = seen[0].tools.find((t: any) => t.function.name === 'get_guidance').function.description;
    expect(desc).toContain('NOT cheap');
    expect(desc).toContain('new area of the codebase');
    expect(desc).toContain('long shell loop');
  });

  it('flag-dependent harness version constants are pinned (D8)', () => {
    expect(HARNESS_VERSION).toBe('deepseek-harness-0.1');
    expect(HARNESS_VERSION_WITH_GUIDANCE).toBe('deepseek-harness-0.2');
  });
});
```

Note: the file's existing imports at line 5 already include `SYSTEM_PROMPT`; add `Workspace` to the existing `import type { Workspace } from '../../src/executor/types.js';` if not already imported as a value-free type (it is — line 7).

Run: `npm run test -- tests/harness/adapter.test.ts`
Expected: FAIL — `readGuidance` is not a constructor option; `HARNESS_VERSION_WITH_GUIDANCE` not exported; dispatch ignores `function.name`.

- [ ] **Step 2: Implement the adapter changes**

In `src/harness/adapter.ts`:

1. Version constants (replace line 8):

```ts
export const HARNESS_VERSION = 'deepseek-harness-0.1';
/** Selected executor-side from cfg.midJobGuidance — the adapter never sees the deploy config (spec D8). */
export const HARNESS_VERSION_WITH_GUIDANCE = 'deepseek-harness-0.2';
```

2. Tool definitions (replace the `TOOLS` block, lines 31-44):

```ts
const RUN_SHELL_TOOL = {
  type: 'function',
  function: {
    name: 'run_shell',
    description: 'Run a shell command in the repository worktree and return its combined output.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
} as const;

/** Flag-on only. Per spec D12: says when to poll and that a read is NOT cheap. */
const GET_GUIDANCE_TOOL = {
  type: 'function',
  function: {
    name: 'get_guidance',
    description:
      'Read the current standing guidance from the dispatcher. This read is NOT cheap: ' +
      'each call consumes a harness step and a full-context request. Poll it when you enter ' +
      'a new area of the codebase, or before resuming after a long shell loop, to check for updated standing guidance.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
} as const;

/** Flag-off nodes keep the singleton byte-for-byte (invariant 5). */
const TOOLS = [RUN_SHELL_TOOL];
```

3. Reader type + constructor. Import the type at the top:

```ts
import type { GuidanceRead } from '../service/guidance-store.js';
```

Add to the constructor opts:

```ts
    /** Present only when mid_job_guidance is enabled; its presence adds the tool + prompt sentence. */
    readGuidance?: () => GuidanceRead;
```

Add fields near the other private fields:

```ts
  private readonly readGuidance?: () => GuidanceRead;
  private readonly tools: Array<typeof RUN_SHELL_TOOL | typeof GET_GUIDANCE_TOOL>;
```

and to the constructor body (replacing the `this.systemContent` assignment, lines 104-109):

```ts
    this.readGuidance = opts.readGuidance;
    this.tools = opts.readGuidance ? [...TOOLS, GET_GUIDANCE_TOOL] : TOOLS;
    const guidanceSentence = opts.readGuidance
      ? ' Standing guidance may be updated while you work: call get_guidance when you enter a new area ' +
        'of the codebase or before resuming after a long shell loop. Each get_guidance read consumes ' +
        'a harness step and a full-context request, so do not poll gratuitously.'
      : '';
    this.systemContent = opts.extraSystemPrompt
      ? `${SYSTEM_PROMPT}${guidanceSentence}\n\n${opts.extraSystemPrompt}`
      : `${SYSTEM_PROMPT}${guidanceSentence}`;
```

4. Request body uses `this.tools` (line 147):

```ts
            body: JSON.stringify({ model: this.endpoint.model, messages, tools: this.tools }),
```

5. Name dispatch (replace the tool loop, lines 263-269):

```ts
      for (const call of calls) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: await this.runTool(ws, call.function.name, call.function.arguments),
        });
      }
```

6. `runTool` becomes a by-name dispatcher; the shell path moves to `runShell` (replace lines 334-359):

```ts
  /**
   * Dispatch BY NAME in both flag states (spec D3): run_shell keeps the shell
   * path; get_guidance reads worker-local memory in-process and never touches
   * the job shell or the ws.dir workspace guard; any other name — in either
   * flag state — never reaches execa.
   */
  private async runTool(ws: Workspace, name: string, rawArgs: string): Promise<string> {
    if (name === 'run_shell') return this.runShell(ws, rawArgs);
    if (name === 'get_guidance' && this.readGuidance) return this.getGuidance();
    return `error: unknown tool ${name}`;
  }

  /** Empty snapshot wins over the unchanged rule; unchanged re-reads cost one line (spec D5/D6). */
  private getGuidance(): string {
    const snap = this.readGuidance!();
    if (snap.items.length === 0) return 'no standing guidance.';
    if (!snap.changed) return `standing guidance unchanged (revision ${snap.revision}).`;
    return `${renderGuidance(snap.items)}\n(revision ${snap.revision})`;
  }

  private async runShell(ws: Workspace, rawArgs: string): Promise<string> {
    if (!ws.dir) return 'error: this job has no workspace';
    let command: string;
    try {
      command = (JSON.parse(rawArgs) as { command: string }).command;
    } catch {
      return 'error: tool arguments were not valid JSON';
    }
    try {
      const { stdout, stderr } = await execa(command, {
        cwd: ws.dir,
        shell: true,
        timeout: 120_000,
        reject: false,
        all: false,
        // Spec §7 / C2: the job's shell gets an allowlisted environment, never
        // the worker's. extendEnv: false is the load-bearing part — without it
        // execa merges process.env back in and the scrub is a no-op.
        env: childEnv(process.env),
        extendEnv: false,
      });
      return `${stdout}\n${stderr}`.trim().slice(0, 16_000);
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
  }
```

Note: `run_shell` output stays byte-pure — `getGuidance` never appends anything to it (D12 requirement b).

Run: `npm run test -- tests/harness/adapter.test.ts`
Expected: PASS, including all pre-existing tests (flag-off bytes unchanged).

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/harness/adapter.ts tests/harness/adapter.test.ts
git commit -m "feat(harness): by-name tool dispatch, in-process get_guidance, flag-on tool+prompt (D1/D3/D6/D12)"
```

---

### Task 5: LocalExecutor wiring — reader + flag-dependent harness version (D8/D11)

**Files:**
- Modify: `src/executor/local.ts` (constructor lines 11-20; adapter construction lines 34-46; `harnessVersion` line 62)
- Test: `tests/executor/local.test.ts`

**Interfaces:**
- Consumes: `GuidanceStore` (Task 2), `HARNESS_VERSION_WITH_GUIDANCE` (Task 4). Produces: `LocalExecutor` deps gain `guidanceStore?: GuidanceStore`; `Executor.run` signature UNCHANGED.

- [ ] **Step 1: Write the failing tests**

Check the existing harness in `tests/executor/local.test.ts` (it constructs `LocalExecutor` with a cfg + deps) and add:

```ts
import { GuidanceStore } from '../../src/service/guidance-store.js';
```

```ts
describe('LocalExecutor guidance wiring (D8/D11)', () => {
  it('selects harness version 0.2 when midJobGuidance is on, 0.1 when off', async () => {
    // Use the file's existing makeExecutor/cfg harness; run a stubbed-fetch job twice.
    const off = await runOnce({ midJobGuidance: false });
    expect(off.harnessVersion).toBe('deepseek-harness-0.1');
    const on = await runOnce({ midJobGuidance: true });
    expect(on.harnessVersion).toBe('deepseek-harness-0.2');
  });

  it('hands the adapter a reader bound to the job when the store is wired', async () => {
    const gs = new GuidanceStore();
    gs.open('job-1', [{ text: 'prefer vitest mocks' }]);
    // runOnce wires gs into deps.guidanceStore; the stubbed endpoint model calls get_guidance.
    const outcome = await runOnce({ midJobGuidance: true }, gs, 'job-1');
    expect(outcome.exitReason).toBe('completed');
  });
});
```

`runOnce` is a NEW local helper in this test file (do not import from the adapter test file). Write it exactly like this, with its own canned chat-completions stub:

```ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalExecutor } from '../../src/executor/local.js';
import { GuidanceStore } from '../../src/service/guidance-store.js';
import { CONTRACT_VERSION, type JobRequest } from '../../src/contract/schema.js';
import type { RunResult } from '../../src/executor/types.js';

const doneResponse = {
  model: 'm',
  choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};
const getGuidanceResponse = {
  model: 'm',
  choices: [{
    finish_reason: 'tool_calls',
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_guidance', arguments: '{}' } }],
    },
  }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

function stubFetch(): typeof fetch {
  const responses = [getGuidanceResponse, doneResponse];
  let i = 0;
  return (async () => new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]),
    { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

function runOnce(
  over: { midJobGuidance?: boolean },
  guidanceStore?: GuidanceStore,
  jobId = 'job-1',
): Promise<RunResult> {
  const cfg: DeployConfig = {
    nodeId: 'n1', home: mkdtempSync(join(tmpdir(), 'axon-loc-')), bearerToken: 'tok',
    maxConcurrentJobs: 1, repoAllowlist: ['repo'],
    ceilings: { max_harness_steps: 40, timeout_seconds: 1800, max_spend_usd: 2 },
    nodeDailySpendUsd: 20,
    maxGoalBytes: 1024, maxContextBytes: 1024, maxGuidanceBytes: 1024,
    maxInlinePatchBytes: 1024, artifactTtlDays: 7, midJobGuidance: false,
    endpoint: { baseUrl: 'https://x/v1', model: 'm', apiKey: 'k' },
    ...over,
  };
  const executor = new LocalExecutor(cfg, { fetchImpl: stubFetch(), guidanceStore });
  const job: JobRequest = {
    contract_version: CONTRACT_VERSION, job_id: jobId, repo: 'repo', ref: 'main', goal: 'g', context: [],
    constraints: { max_harness_steps: 3, timeout_seconds: 60, max_spend_usd: 1 },
    output: 'report',
  };
  return executor.run({ jobId, dir: null }, job, new AbortController().signal);
}
```

(Import `type DeployConfig` from `'../../src/config/deploy.js'` alongside the LocalExecutor import.) The `midJobGuidance: false` base plus `...over` covers both flag states.

Run: `npm run test -- tests/executor/local.test.ts`
Expected: FAIL — `guidanceStore` not in deps type; version always 0.1.

- [ ] **Step 2: Implement the wiring**

In `src/executor/local.ts`:

```ts
import { HARNESS_VERSION, HARNESS_VERSION_WITH_GUIDANCE, HarnessAdapter } from '../harness/adapter.js';
import type { GuidanceStore } from '../service/guidance-store.js';
```

Extend the deps object:

```ts
  private readonly deps: {
    fetchImpl?: typeof fetch;
    /** Called after each completed harness step with the running cost. */
    onStep?: (jobId: string, step: number, costUsd: number) => void;
    /** Present only on mid_job_guidance nodes; the executor resolves the per-job reader (spec D11). */
    guidanceStore?: GuidanceStore;
  } = {},
```

In `run()`, resolve the job's reader and pass it (flag-gated — the adapter's flag signal is the reader's presence):

```ts
    const readGuidance =
      this.cfg.midJobGuidance && this.deps.guidanceStore
        ? () => this.deps.guidanceStore!.read(job.job_id)!
        : undefined;
    const adapter = new HarnessAdapter({
      endpoint: this.cfg.endpoint,
      extraSystemPrompt: this.cfg.extraSystemPrompt,
      fetchImpl: this.deps.fetchImpl,
      readGuidance,
      onStep: (step, costUsd) => { /* unchanged body */ },
    });
```

(keep the existing `onStep` body verbatim). Flag-dependent harness version:

```ts
        harnessVersion: this.cfg.midJobGuidance ? HARNESS_VERSION_WITH_GUIDANCE : HARNESS_VERSION,
```

Run: `npm run test -- tests/executor/local.test.ts`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS (`src/executor/types.ts` and `src/executor/fake.ts` untouched).

- [ ] **Step 4: Commit**

```bash
git add src/executor/local.ts tests/executor/local.test.ts
git commit -m "feat(executor): constructor guidance-store wiring + flag-dependent harness version (D8/D11)"
```

---

### Task 6: Server route + worker wiring (D2/D4/D9)

**Files:**
- Modify: `src/service/server.ts` (options lines 14-19; routes after line 62)
- Modify: `src/worker.ts` (executor construction lines 61-66; pool lines 68-72; server line 74)
- Test: `tests/service/server.test.ts`

**Interfaces:**
- Consumes: `GuidanceStore` (Task 2), `pool.opts.guidanceStore` (Task 3). Produces: `ServerOptions.guidanceStore?: GuidanceStore`; route `POST /jobs/:id/guidance` registered ONLY when `opts.cfg.midJobGuidance === true`.

- [ ] **Step 1: Write the failing tests**

In `tests/service/server.test.ts`, add imports:

```ts
import { GuidanceStore } from '../../src/service/guidance-store.js';
```

Refactor `beforeEach` to build a flag-on harness too — parameterize:

```ts
let app: FastifyInstance;
let pool: JobPool;
let guidanceStore: GuidanceStore | undefined;

/**
 * An executor that blocks until released, so a "running job" stays running
 * while the tests push guidance to it (FakeExecutor would settle in a
 * microtask and the pushes would race into 409).
 */
class BlockingExecutor implements Executor {
  readonly kind = 'fake' as const;
  private release!: () => void;
  readonly started: Promise<void>;
  private gate = new Promise<void>((r) => { this.release = r; });

  constructor() {
    this.started = new Promise<void>((r) => { this.startedResolve = r; });
  }
  private startedResolve!: () => void;

  async prepare(job: JobRequest): Promise<Workspace> { return { jobId: job.job_id, dir: null }; }

  async run(_ws: Workspace, job: JobRequest, signal: AbortSignal): Promise<RunResult> {
    this.startedResolve();
    await this.gate;
    return {
      output: job.output, patch: null, summary: 'blocked',
      exitReason: signal.aborted ? 'cancelled' : 'completed',
      harnessSteps: 1, tokensIn: 0, tokensOut: 0, costUsd: 0,
      modelId: 'fake', endpointBaseUrl: 'fake://local', harnessVersion: 'fake',
    };
  }

  async teardown(): Promise<void> {}
  finish(): void { this.release(); }
}

let blocking: BlockingExecutor;

function buildHarness(midJobGuidance: boolean, executor: Executor = new FakeExecutor()): void {
  const home = mkdtempSync(join(tmpdir(), 'axon-srv-'));
  const cfg: DeployConfig = {
    nodeId: 'n1', home, bearerToken: 'tok', maxConcurrentJobs: 2,
    repoAllowlist: ['repo'],
    ceilings: { max_harness_steps: 40, timeout_seconds: 1800, max_spend_usd: 2 },
    nodeDailySpendUsd: 20,
    maxGoalBytes: 1024, maxContextBytes: 1024, maxGuidanceBytes: 64, maxInlinePatchBytes: 1024,
    artifactTtlDays: 7, midJobGuidance,
    endpoint: { baseUrl: 'https://x/v1', model: 'm', apiKey: 'k-env' },
  };
  const store = new JobStore(join(home, 'jobs.db'));
  const artifacts = new ArtifactStore(home);
  guidanceStore = midJobGuidance ? new GuidanceStore() : undefined;
  blocking = executor instanceof BlockingExecutor ? executor : new BlockingExecutor(); // unused for FakeExecutor
  pool = new JobPool({
    cfg, store, artifacts, executor,
    budget: new BudgetGuard(store, cfg), runtimeVersion: '0.1.0', guidanceStore,
  });
  app = buildServer({ cfg, pool, artifacts, runtimeVersion: '0.1.0', guidanceStore });
}

beforeEach(() => buildHarness(false));
afterEach(async () => {
  blocking.finish();
  await pool.drain();
  await app.close();
});
```

(keep `auth`, `jobBody`, `A` as-is; the existing tests run against the flag-off harness unchanged — `blocking` is inert for them since `FakeExecutor` never awaits a gate, and `blocking.finish()` on an unreleased gate is harmless). Add `import type { Executor, RunResult, Workspace } from '../../src/executor/types.js';` and `import type { JobRequest } from '../../src/contract/schema.js';` at the top.

New describe blocks:

```ts
describe('guidance push route (flag OFF, D2/D9)', () => {
  it('answers 404 like an older runtime — the capability probe', async () => {
    const res = await app.inject({ method: 'POST', url: `/jobs/${A}/guidance`, headers: auth, payload: {} });
    expect(res.statusCode).toBe(404);
    expect(res.json().reason).toBeUndefined();
  });
});

describe('guidance push route (flag ON, D4/D5)', () => {
  beforeEach(() => buildHarness(true, new BlockingExecutor()));

  async function startRunningJob(id: string, guidance?: unknown): Promise<void> {
    await app.inject({
      method: 'POST', url: '/jobs', headers: auth,
      payload: { ...jobBody, job_id: id, output: 'report', ...(guidance !== undefined ? { guidance } : {}) },
    });
    await blocking.started; // the job is now provably inside run()
  }

  it('requires bearer auth like every non-healthz route', async () => {
    expect((await app.inject({ method: 'POST', url: `/jobs/${A}/guidance`, payload: {} })).statusCode).toBe(401);
  });

  it('VALIDATION FIRST: a malformed probe against ANY job id answers 400 malformed_payload, side-effect-free (D9)', async () => {
    const res = await app.inject({ method: 'POST', url: `/jobs/${A}/guidance`, headers: auth, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ job_id: A, status: 'rejected', reason: 'malformed_payload' });
  });

  it('a WRONG-SHAPED body answers 400 malformed_payload, never 500 (r2-M1)', async () => {
    await startRunningJob(A);
    const res = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: 'not-an-array' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'malformed_payload' });
    await pool.drain();
  });

  it('more than 16 items answers 400 (shape+count parse, D4)', async () => {
    await startRunningJob(A);
    const items = Array.from({ length: 17 }, (_, i) => ({ text: `item ${i}` }));
    const res = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth, payload: { guidance: items },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'malformed_payload' });
    await pool.drain();
  });

  it('over-cap content answers 400 limit_exceeded (node maxGuidanceBytes is 64 here)', async () => {
    await startRunningJob(A);
    const res = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'x'.repeat(200) }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'limit_exceeded' });
    await pool.drain();
  });

  it('a content-rule violation (leading "- " line) answers 400 malformed_payload, not limit_exceeded', async () => {
    await startRunningJob(A);
    const res = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'ok\n- forged item' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'malformed_payload' });
    await pool.drain();
  });

  it('a valid body to an UNKNOWN or non-running job answers 409 (deliberately not 404, D5)', async () => {
    const unknown = '3f1a6b8e-0000-4000-8000-0000000000d9';
    const res = await app.inject({
      method: 'POST', url: `/jobs/${unknown}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'hello' }] },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'job is not running' });
    const settled = '3f1a6b8e-0000-4000-8000-0000000000d8';
    await startRunningJob(settled);
    await pool.drain();
    const res2 = await app.inject({
      method: 'POST', url: `/jobs/${settled}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'hello' }] },
    });
    expect(res2.statusCode).toBe(409);
  });

  it('a valid push to a running job stores and answers 202 updated; [] clears (D5)', async () => {
    await startRunningJob(A, [{ text: 'initial' }]);
    const res = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'updated' }] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ job_id: A, status: 'updated' });
    expect(guidanceStore!.read(A)).toMatchObject({ revision: 2, changed: true });
    const clear = await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth, payload: { guidance: [] },
    });
    expect(clear.statusCode).toBe(202);
    expect(guidanceStore!.read(A)).toMatchObject({ revision: 3, items: [] });
    await pool.drain();
  });

  it('an identical re-push keeps the revision (no bump, D5)', async () => {
    await startRunningJob(A, [{ text: 'initial' }]);
    await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'updated' }] },
    });
    await app.inject({
      method: 'POST', url: `/jobs/${A}/guidance`, headers: auth,
      payload: { guidance: [{ text: 'updated' }] },
    });
    expect(guidanceStore!.read(A)!.revision).toBe(2);
    await pool.drain();
  });
});
```

Run: `npm run test -- tests/service/server.test.ts`
Expected: FAIL — no `/jobs/:id/guidance` route (flag-on tests get 404).

- [ ] **Step 2: Implement the route + wiring**

In `src/service/server.ts`:

```ts
import { z } from 'zod';
import { GuidanceItemSchema } from '../contract/schema.js';
import { MAX_GUIDANCE_ITEMS, validateGuidanceItems } from '../contract/guidance.js';
import type { GuidanceStore } from './guidance-store.js';
```

Extend `ServerOptions`:

```ts
  /** Present only on mid_job_guidance nodes; the push route registers only then (spec D2). */
  guidanceStore?: GuidanceStore;
```

Add the route after the cancel route (line 62). The shape+count parse mirrors `loadGuidanceFile` (guidance-file.ts:22) and the two-step order mirrors `validateJob` (validate.ts:14-46):

```ts
  // Same two-step pipeline as dispatch-time guidance (spec D4): shape+count
  // parse first (a wrong-shaped body would otherwise throw a TypeError inside
  // validateGuidanceItems that Fastify answers as 500), then content rules +
  // the node's byte cap. VALIDATION FIRST, then job lookup — a malformed probe
  // is side-effect-free against any job id (spec D9).
  if (opts.cfg.midJobGuidance && opts.guidanceStore) {
    const GuidancePushSchema = z
      .object({ guidance: z.array(GuidanceItemSchema).max(MAX_GUIDANCE_ITEMS) })
      .strict();

    app.post<{ Params: { id: string } }>('/jobs/:id/guidance', async (req, reply) => {
      const parsed = GuidancePushSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ job_id: req.params.id, status: 'rejected', reason: 'malformed_payload' });
      }
      const ruleError = validateGuidanceItems(parsed.data.guidance, opts.cfg.maxGuidanceBytes);
      if (ruleError !== null) {
        return reply.code(400).send({
          job_id: req.params.id,
          status: 'rejected',
          reason: ruleError.kind === 'over-cap' ? 'limit_exceeded' : 'malformed_payload',
        });
      }
      // update() answers null only when no such job is running (the store entry
      // spans exactly the running window, pool wiring in submit/done.finally).
      if (opts.guidanceStore.update(req.params.id, parsed.data.guidance) === null) {
        return reply.code(409).send({ error: 'job is not running' });
      }
      // Stored, not read (spec D13): the model may never observe this update.
      return reply.code(202).send({ job_id: req.params.id, status: 'updated' });
    });
  }
```

Documented Fastify-level exceptions need no code: invalid JSON and a missing content-type are answered by Fastify itself (400 without `reason`, 415), matching the `POST /jobs` precedent.

In `src/worker.ts`:

```ts
import { GuidanceStore } from './service/guidance-store.js';
```

After `sweepOnStartup(...)`:

```ts
  // Flag-on nodes only: one in-memory snapshot store shared by the pool
  // (write at submit, delete at settle), the executor's per-job readers,
  // and the push route (spec D2/D11).
  const guidanceStore = cfg.midJobGuidance ? new GuidanceStore() : undefined;
```

Pass `guidanceStore,` into the `LocalExecutor` deps object, into `new JobPool({...})`, and into `buildServer({...})`.

Run: `npm run test -- tests/service/server.test.ts && npm run test -- tests/worker.test.ts`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS. `/nodeinfo` unchanged (existing test at server.test.ts:65-74 still pins the literal).

- [ ] **Step 4: Commit**

```bash
git add src/service/server.ts src/worker.ts tests/service/server.test.ts
git commit -m "feat(server): POST /jobs/:id/guidance with validate-first two-step pipeline (D2/D4/D9)"
```

---

### Task 7: Client HTTP method (D10)

> Stage-close note (2026-12-05): the `delivered` field in this section and in
> the Task 8 action snippet below was renamed `stored` at the Opus T3 fold
> (D13/invariant-8 alignment — a 202 means stored, never read). The
> `delivered` spelling is superseded.

**Files:**
- Modify: `src/client/http.ts` (new method after `cancel`, line 115)
- Test: `tests/client/http.test.ts`

**Interfaces:**
- Consumes: `GuidanceItem` from `../contract/schema.js`. Produces:

```ts
export type GuidancePushResult =
  | { delivered: true }
  | { delivered: false; reason: string };  // 'malformed_payload' | 'limit_exceeded' | 'job is not running'
updateGuidance(jobId: string, guidance: GuidanceItem[]): Promise<GuidancePushResult>;
```

- [ ] **Step 1: Write the failing tests**

Follow the existing harness in `tests/client/http.test.ts` (it stubs `fetch` globally; mirror how `cancel` is tested there). Add:

```ts
import type { GuidanceItem } from '../../src/contract/schema.js';

const items: GuidanceItem[] = [{ label: 'ADR-7', text: 'use the envelope helper' }];
```

```ts
describe('updateGuidance', () => {
  it('POSTs the wrapped body to /jobs/:id/guidance and reports delivered on 202', async () => {
    // stub: 202 { job_id, status: 'updated' }
    const calls: { url: string; init: RequestInit }[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ job_id: 'j1', status: 'updated' }), { status: 202 });
    }) as unknown as typeof fetch;
    const client = new AxonClient({ baseUrl: 'https://node.example', token: 'tok' });
    expect(await client.updateGuidance('j1', items)).toEqual({ delivered: true });
    expect(calls[0].url).toBe('https://node.example/jobs/j1/guidance');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ guidance: items });
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('maps 400 with a reason to delivered:false with that reason', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ job_id: 'j1', status: 'rejected', reason: 'limit_exceeded' }), { status: 400 })
    ) as unknown as typeof fetch;
    const client = new AxonClient({ baseUrl: 'https://node.example', token: 'tok' });
    expect(await client.updateGuidance('j1', items)).toEqual({ delivered: false, reason: 'limit_exceeded' });
  });

  it('maps 409 to delivered:false with the error string', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'job is not running' }), { status: 409 })
    ) as unknown as typeof fetch;
    const client = new AxonClient({ baseUrl: 'https://node.example', token: 'tok' });
    expect(await client.updateGuidance('j1', items)).toEqual({ delivered: false, reason: 'job is not running' });
  });

  it('throws on an unexpected status (e.g. 404 flag-off node — no silent loss)', async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch;
    const client = new AxonClient({ baseUrl: 'https://node.example', token: 'tok' });
    await expect(client.updateGuidance('j1', items)).rejects.toThrow(/unexpected 404/);
  });
});
```

(Adapt stub mechanics to the file's existing globalThis.fetch pattern — including its afterEach restore.)

Run: `npm run test -- tests/client/http.test.ts`
Expected: FAIL — `updateGuidance` is not a function.

- [ ] **Step 2: Implement the method**

In `src/client/http.ts`, add the type and method after `cancel`:

```ts
export type GuidancePushResult =
  | { delivered: true }
  | { delivered: false; reason: string };

  /**
   * Push updated standing guidance to a running job (spec D10). The result
   * reports STORAGE only — delivered is not read (spec D13). A 404 (flag-off
   * node) is an unexpected status: the caller must see it, never swallow it.
   */
  async updateGuidance(jobId: string, guidance: GuidanceItem[]): Promise<GuidancePushResult> {
    const res = await this.call(`/jobs/${jobId}/guidance`, {
      method: 'POST',
      body: JSON.stringify({ guidance }),
    });
    if (res.status === 202) return { delivered: true };
    if (res.status === 400 || res.status === 409) {
      const body = (await res.json()) as { reason?: string; error?: string };
      return { delivered: false, reason: body.reason ?? body.error ?? `unexpected ${res.status} body` };
    }
    throw new Error(`axon: unexpected ${res.status} pushing guidance to job ${jobId}`);
  }
```

and import the item type:

```ts
import type { GuidanceItem } from '../contract/schema.js';
```

(`GuidanceItem` is exported from schema.js — confirm at src/contract/schema.ts:39-56.)

Run: `npm run test -- tests/client/http.test.ts`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/client/http.ts tests/client/http.test.ts
git commit -m "feat(client): updateGuidance push method with typed delivery result (D10/D13)"
```

---

### Task 8: CLI `update-guidance` subcommand with arg-parse mutual exclusion (D10 owner amendment)

**Files:**
- Create: `src/client/update-guidance.ts`
- Modify: `src/client/cli.ts` (new command after the `cancel` command, line 100)
- Test: `tests/client/cli.test.ts` (new)

**Interfaces:**
- Consumes: `loadGuidanceFile` (src/client/guidance-file.ts:15-45, reused AS-IS), `AxonClient.updateGuidance` (Task 7), `Ledger.nodeFor` (src/controller/ledger.ts:100). Produces:

```ts
/** Parses the update-guidance args; throws named errors BEFORE any network call. */
export function parseUpdateGuidanceArgs(opts: {
  guidanceFile?: string;
  clear?: boolean;
}): GuidanceItem[];
```

- [ ] **Step 1: Write the failing tests**

Create `tests/client/cli.test.ts`:

```ts
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseUpdateGuidanceArgs } from '../../src/client/update-guidance.js';
import type { GuidanceItem } from '../../src/contract/schema.js';

function guidanceFile(items: GuidanceItem[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'axon-cli-'));
  const file = join(dir, 'guidance.json');
  writeFileSync(file, JSON.stringify(items));
  return file;
}

describe('update-guidance arg parsing (D10, owner amendment)', () => {
  it('--guidance-file and --clear together are a PARSE ERROR with a named message; neither silently wins', () => {
    const file = guidanceFile([{ text: 'x' }]);
    expect(() => parseUpdateGuidanceArgs({ guidanceFile: file, clear: true })).toThrow(
      '--guidance-file and --clear are mutually exclusive',
    );
  });

  it('--clear alone returns the wire-level clear: []', () => {
    expect(parseUpdateGuidanceArgs({ clear: true })).toEqual([]);
  });

  it('--guidance-file alone reuses loadGuidanceFile as-is', () => {
    const file = guidanceFile([{ label: 'ADR-7', text: 'use the envelope helper' }]);
    expect(parseUpdateGuidanceArgs({ guidanceFile: file })).toEqual([
      { label: 'ADR-7', text: 'use the envelope helper' },
    ]);
  });

  it('an EMPTY file without --clear is a named error (wiping guidance must be explicit, r3-M4)', () => {
    const file = guidanceFile([]);
    expect(() => parseUpdateGuidanceArgs({ guidanceFile: file })).toThrow(/contains no items.*--clear/);
  });

  it('neither flag is a named error', () => {
    expect(() => parseUpdateGuidanceArgs({})).toThrow(/exactly one of --guidance-file or --clear/);
  });
});
```

Run: `npm run test -- tests/client/cli.test.ts`
Expected: FAIL — module `../../src/client/update-guidance.js` not found.

- [ ] **Step 2: Implement the parse module and the subcommand**

Create `src/client/update-guidance.ts`:

```ts
import { loadGuidanceFile } from './guidance-file.js';
import type { GuidanceItem } from '../contract/schema.js';

export interface UpdateGuidanceArgs {
  guidanceFile?: string;
  clear?: boolean;
}

/**
 * Arg-parse-time gate for `update-guidance` (spec D10, owner amendment
 * 2026-12-05): --guidance-file and --clear are MUTUALLY EXCLUSIVE — passing
 * both is a parse error with a named message; neither silently wins. All
 * checks run BEFORE any network call.
 */
export function parseUpdateGuidanceArgs(opts: UpdateGuidanceArgs): GuidanceItem[] {
  if (opts.guidanceFile !== undefined && opts.clear === true) {
    throw new Error('axon: --guidance-file and --clear are mutually exclusive; pass exactly one');
  }
  if (opts.clear === true) return [];
  if (opts.guidanceFile !== undefined) {
    const items = loadGuidanceFile(opts.guidanceFile);
    if (items.length === 0) {
      throw new Error(
        `axon: guidance file ${opts.guidanceFile} contains no items; pass --clear to wipe standing guidance`,
      );
    }
    return items;
  }
  throw new Error('axon: pass exactly one of --guidance-file or --clear');
}
```

In `src/client/cli.ts`, add the import and the command after the `cancel` command (line 100):

```ts
import { parseUpdateGuidanceArgs } from './update-guidance.js';
```

```ts
program
  .command('update-guidance')
  .description('push updated standing guidance to a running job (stored, not guaranteed read)')
  .requiredOption('--job <job_id>')
  .option('--guidance-file <path>', 'JSON file of guidance items [{ label?, text }]')
  .option('--clear', 'wipe the job\'s standing guidance with an empty snapshot', false)
  .action(async (opts) => {
    const globals = program.opts();
    const guidance = parseUpdateGuidanceArgs(opts); // named parse errors; no network before this passes
    const nodeId = new Ledger(globals.ledger).nodeFor(opts.job);
    if (!nodeId) throw new Error(`axon: ledger has no node for job ${opts.job}`);
    const { client } = clientFor(nodeId, globals.nodes);
    const result = await client.updateGuidance(opts.job, guidance);
    if (!result.delivered) {
      console.error(JSON.stringify({ job_id: opts.job, status: 'rejected', reason: result.reason }, null, 2));
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({ job_id: opts.job, status: 'updated' }, null, 2));
  });
```

Run: `npm run test -- tests/client/cli.test.ts`
Expected: PASS.

- [ ] **Step 3: Full suite + typecheck**

Run: `npm run test && npm run typecheck`
Expected: ALL PASS.

- [ ] **Step 4: Commit**

```bash
git add src/client/update-guidance.ts src/client/cli.ts tests/client/cli.test.ts
git commit -m "feat(cli): update-guidance subcommand with arg-parse mutual exclusion (D10)"
```

---

### Task 9: README updates (investigation §7 + D13)

**Files:**
- Modify: `README.md` (line 51 "only tool" sentence; lines 72-73 bounded-input bullet; Worker API table lines 160-169; Worker configuration section lines ~80-101; the data-flow list at lines ~40-50)

No tests — docs only, verified by inspection.

- [ ] **Step 1: The "only tool" sentence (README:51)**

Replace:

```markdown
   mirror, then runs a tool loop against the configured model endpoint. The
   only tool is `run_shell`, scoped to the worktree.
```

with:

```markdown
   mirror, then runs a tool loop against the configured model endpoint. The
   only tool is `run_shell`, scoped to the worktree — plus one read-only
   `get_guidance` tool when the node enables `mid_job_guidance` (below).
```

- [ ] **Step 2: The bounded-input bullet (README:72-73)**

Replace:

```markdown
- **Bounded input and output.** Goal, context, guidance, and inline patch
  sizes are capped per node.
```

with:

```markdown
- **Bounded input and output.** Goal, context, guidance (dispatch-time and
  mid-job updates alike — each update is a complete replacement under the
  same byte cap), and inline patch sizes are capped per node.
```

- [ ] **Step 3: The second data-flow sentence (data-flow list, after item 1)**

After the item introducing the versioned job request, add one item:

```markdown
1. On a node with `mid_job_guidance` enabled, the controller may also POST
   updated standing guidance to a running job — a second dispatcher→worker
   data flow over the same authenticated loopback service. Success means the
   update was **stored**, not that the model read it (the model may never
   read a stored update). The snapshot is in-memory: a push lost to a worker
   restart stays lost.
```

(renumbering the following list items is fine).

- [ ] **Step 4: The Worker configuration bullet**

After the `extra_system_prompt` bullet, add:

```markdown
One boolean enables mid-job guidance:

- **`mid_job_guidance`** (optional boolean, default `false`) — when `true`,
  the node registers `POST /jobs/:id/guidance`, the harness gains one
  read-only `get_guidance` tool, and the envelope reports harness version
  `deepseek-harness-0.2` (jobs on a flag-off node keep `0.1` byte for byte).
  Each push is a complete replacement of the job's standing guidance under
  the node's `max_guidance_bytes`. An empty list `[]` clears the guidance.
```

- [ ] **Step 5: The Worker API table row**

Add to the table after the cancel row:

```markdown
| POST | `/jobs/:id/guidance` | Push updated standing guidance to a running job (flag-on nodes; 400/409/202 contract) |
```

- [ ] **Step 6: Verify and commit**

Read the changed sections back; confirm no guidance source system is named anywhere (invariant 6) and "stored, not read" appears (invariant 8).

Run: `grep -rn "guidance" README.md | grep -iv "guidance-file\|standing guidance\|mid_job_guidance\|get_guidance\|max_guidance_bytes"` — confirm nothing names a source system.

```bash
git add README.md
git commit -m "docs(readme): mid-job guidance — tool sentence, bounded bullet, API row, deploy field, stored-not-read"
```

---

### Task 10: Carry the missed step-8 cleanup — guidance-in-job spec Status flip (issue #59)

**Files:**
- Modify: `specs/guidance-in-job/spec.md` (Status line 4)

No tests — spec bookkeeping, owner-confirmed carry (r3.2 item 3).

- [ ] **Step 1: Flip the Status line**

Replace line 4:

```markdown
**Status:** APPROVED by owner 2026-11-13; implementation on this same PR, in review (spec ladder complete — see trail below)
```

with:

```markdown
**Status:** IMPLEMENTED — merged as PR #52, released in 1.4.0 (owner-approved step-8 cleanup carry, issue #59; link/close #59 on the step-2 PR merge)
```

- [ ] **Step 2: Commit**

```bash
git add specs/guidance-in-job/spec.md
git commit -m "docs(specs): guidance-in-job Status → Implemented (PR #52, release 1.4.0; issue #59 carry)"
```

---

## Spec coverage map (D1–D13 → tasks)

| Decision | Where |
|---|---|
| D1 in-process tool | Task 4 (`getGuidance`, never `runShell`) |
| D2 flag + route opt-in | Task 1, Task 6 (route registered only flag-on; 404 probe) |
| D3 name dispatch both states, unknown-tool string, ws.dir exemption | Task 4 |
| D4 route, wrapped body, two-step pipeline, 400/409/202 contract | Task 6 |
| D5 revision-1 start, replace-whole, no-bump, `[]` clear, 409 | Task 2, Task 3, Task 6 |
| D6 marker-at-1, unchanged line, empty-wins precedence | Task 2, Task 4 |
| D7 cap reuse, per-POST replacement | Task 6 (`validateGuidanceItems` vs `maxGuidanceBytes`) |
| D8 CONTRACT_VERSION 3, no field growth, flag-dependent harness version executor-side | Task 1, Task 4 (constants), Task 5 (selection) |
| D9 validate-first probe, /nodeinfo untouched | Task 6 (order + 404 test) |
| D10 CLI subcommand, `--job` convention, loadGuidanceFile reuse, empty-file guard, mutual exclusion | Task 7, Task 8 |
| D11 constructor wiring, `run()` signature kept, fake untouched | Task 3, Task 5 |
| D12 prompt sentence + tool description polling guidance, byte-pure run_shell, B2-lite out | Task 4 |
| D13 stored-not-read | Task 6 (202 semantics), Task 7 (result type), Task 9 (README) |
| #59 carry | Task 10 |
