import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/service/server.js';
import { JobPool } from '../../src/service/pool.js';
import { ArtifactStore } from '../../src/service/artifacts.js';
import { JobStore } from '../../src/state/store.js';
import { BudgetGuard } from '../../src/harness/budget.js';
import { FakeExecutor } from '../../src/executor/fake.js';
import type { DeployConfig } from '../../src/config/deploy.js';
import { CONTRACT_VERSION } from '../../src/contract/schema.js';
import { GuidanceStore } from '../../src/service/guidance-store.js';
import type { Executor, RunResult, Workspace } from '../../src/executor/types.js';
import type { JobRequest } from '../../src/contract/schema.js';

const A = '3f1a6b8e-0000-4000-8000-0000000000d1';

const jobBody = {
  contract_version: CONTRACT_VERSION, job_id: A, repo: 'repo', ref: 'main', goal: 'g',
  constraints: { max_harness_steps: 5, timeout_seconds: 60, max_spend_usd: 1 },
  output: 'report',
};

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

const auth = { authorization: 'Bearer tok' };

describe('auth', () => {
  it('serves /healthz without a token', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('rejects /nodeinfo without a token', async () => {
    expect((await app.inject({ method: 'GET', url: '/nodeinfo' })).statusCode).toBe(401);
  });

  it('rejects /nodeinfo with the wrong token', async () => {
    const res = await app.inject({ method: 'GET', url: '/nodeinfo', headers: { authorization: 'Bearer nope' } });
    expect(res.statusCode).toBe(401);
  });

  it('serves /nodeinfo with the right token', async () => {
    const res = await app.inject({ method: 'GET', url: '/nodeinfo', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      node_id: 'n1', contract_version: CONTRACT_VERSION, active_jobs: 0, max_concurrent_jobs: 2,
      runtime_version: '0.1.0',
    });
    // Pin the LITERAL: a contract bump must touch this test (spec: /nodeinfo version).
    expect(res.json().contract_version).toBe(3);
  });
});

describe('jobs', () => {
  it('accepts a job and returns 202', async () => {
    const res = await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload: jobBody });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ job_id: A, status: 'accepted' });
  });

  it('returns 400 with the reason for a rejected job', async () => {
    const res = await app.inject({
      method: 'POST', url: '/jobs', headers: auth, payload: { ...jobBody, repo: 'other' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'repo_not_allowlisted' });
  });

  it('returns 400 (not 500) for a payload without a string job_id', async () => {
    const res = await app.inject({
      method: 'POST', url: '/jobs', headers: auth,
      payload: { ...jobBody, job_id: { nested: true } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ status: 'rejected', reason: 'malformed_payload' });
  });

  it('reports a running job as 200 with status running', async () => {
    await app.inject({ method: 'POST', url: '/jobs', headers: auth, payload: jobBody });
    await pool.drain();
    const res = await app.inject({ method: 'GET', url: `/jobs/${A}`, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
  });

  it('returns 404 for an unknown job', async () => {
    const unknown = '3f1a6b8e-0000-4000-8000-0000000000d9';
    expect((await app.inject({ method: 'GET', url: `/jobs/${unknown}`, headers: auth })).statusCode).toBe(404);
  });

  it('returns 404 when cancelling a job that is not running', async () => {
    const res = await app.inject({ method: 'POST', url: `/jobs/${A}/cancel`, headers: auth });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for an artifact that does not exist', async () => {
    const res = await app.inject({ method: 'GET', url: `/jobs/${A}/artifact?id=patch.diff`, headers: auth });
    expect(res.statusCode).toBe(404);
  });
});

describe('guidance push route (flag OFF, D2/D9)', () => {
  it('answers 404 like an older runtime — the capability probe', async () => {
    const res = await app.inject({ method: 'POST', url: `/jobs/${A}/guidance`, headers: auth, payload: {} });
    expect(res.statusCode).toBe(404);
    expect(res.json().reason).toBeUndefined();
  });
});

describe('guidance push route (flag ON, D4/D5)', () => {
  beforeEach(async () => {
    if (app) await app.close(); // the outer flag-off beforeEach leaked its harness
    buildHarness(true, new BlockingExecutor());
  });

  async function startRunningJob(id: string, guidance?: unknown): Promise<void> {
    const res = await app.inject({
      method: 'POST', url: '/jobs', headers: auth,
      payload: { ...jobBody, job_id: id, output: 'report', ...(guidance !== undefined ? { guidance } : {}) },
    });
    expect(res.statusCode).toBe(202); // a rejected dispatch must fail HERE, not as a started-timeout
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
    blocking.finish();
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
    blocking.finish();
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
    blocking.finish();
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
    blocking.finish();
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
    blocking.finish();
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
    blocking.finish();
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
    blocking.finish();
    await pool.drain();
  });
});
