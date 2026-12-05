import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeExtraSystemPrompt, startWorker } from '../src/worker.js';
import type { Workspace, RunResult } from '../src/executor/types.js';

const constructed: GuidanceStoreSpy[] = vi.hoisted(() => []);

interface GuidanceStoreSpy {
  open: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface LocalExecutorCtor {
  cfg: unknown;
  deps: { guidanceStore?: unknown };
  kind: string;
}
const localExecutorCtors: LocalExecutorCtor[] = vi.hoisted(() => []);
describe('describeExtraSystemPrompt', () => {
  it('reports presence with a byte count', () => {
    expect(describeExtraSystemPrompt({ extraSystemPrompt: 'HOUSE RULES' })).toBe('set (11 bytes)');
  });

  it('counts UTF-8 bytes, not characters', () => {
    // 3 CJK characters = 9 UTF-8 bytes.
    expect(describeExtraSystemPrompt({ extraSystemPrompt: '字字字' })).toBe('set (9 bytes)');
  });

  it('reports unset when no addendum is configured', () => {
    expect(describeExtraSystemPrompt({})).toBe('unset');
    expect(describeExtraSystemPrompt({ extraSystemPrompt: undefined })).toBe('unset');
  });

  it('never leaks the configured wording (AC6)', () => {
    // AC6 is asserted at the helper level by design: startup logging in
    // src/worker.ts is a thin describeExtraSystemPrompt call, and the
    // no-logging-of-config property is covered by this wording canary
    // (Tier 3 review m2b, 2026-10-22 — noted, not spied on).
    const canary = 'SUPER-SECRET-DEPLOY-WORDING';
    const out = describeExtraSystemPrompt({ extraSystemPrompt: canary });
    expect(out).not.toContain(canary);
    expect(out).not.toContain('SECRET');
  });
});


// --- startWorker wiring: executor, pool and server must hit the SAME
// GuidanceStore instance (Fable delta fold m1/m2). vi.mock replaces the store
// and the LocalExecutor with spy-recording classes; behavioral proof:
// construction counts (exactly one store), LocalExecutor deps carry THAT
// instance (executor leg), submit fires open() on it (pool leg), a push fires
// update() on it (server leg).
vi.mock('../src/service/guidance-store.js', () => {
  class MockGuidanceStore {
    open = vi.fn();
    update = vi.fn((): number | null => null);
    read = vi.fn((): undefined => undefined);
    close = vi.fn();
    constructor() { constructed.push(this); }
  }
  return { GuidanceStore: MockGuidanceStore };
});

vi.mock('../src/executor/local.js', () => {
  class LocalExecutor {
    kind = 'local';
    cfg: unknown;
    deps: { guidanceStore?: unknown };
    constructor(cfg: unknown, deps: { guidanceStore?: unknown } = {}) {
      this.cfg = cfg;
      this.deps = deps;
      localExecutorCtors.push(this);
    }
    async prepare(): Promise<Workspace> { throw new Error('not used in wiring tests'); }
    async run(): Promise<RunResult> { throw new Error('not used in wiring tests'); }
    async teardown(): Promise<void> {}
  }
  return { LocalExecutor };
});

describe('startWorker guidance wiring', () => {
  let home: string;
  let configPath: string;

  function writeConfig(midJobGuidance: boolean): void {
    home = mkdtempSync(join(tmpdir(), 'axon-wire-'));
    configPath = join(home, 'deploy.json');
    const cfg = {
      node_id: 'n1', home, bearer_token_env: 'AXON_WIRE_TOKEN', max_concurrent_jobs: 1,
      repo_allowlist: ['repo'],
      ceilings: { max_harness_steps: 4, timeout_seconds: 30, max_spend_usd: 1 },
      node_daily_spend_usd: 5,
      mid_job_guidance: midJobGuidance,
      endpoint: { base_url: 'https://x/v1', model: 'm', api_key_env: 'AXON_WIRE_TOKEN' },
    };
    writeFileSync(configPath, JSON.stringify(cfg));
    mkdirSync(join(home, 'repo'), { recursive: true });
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
    home = '';
  });

  it('flag ON: ONE store instance wired to executor, pool and server', async () => {
    writeConfig(true);
    vi.stubEnv('AXON_WIRE_TOKEN', 'tok');
    const storesBefore = constructed.length;
    const execsBefore = localExecutorCtors.length;
    const app = await startWorker(configPath, 0);
    try {
      expect(constructed).toHaveLength(storesBefore + 1); // exactly one store for the whole worker
      expect(localExecutorCtors).toHaveLength(execsBefore + 1);
      const instance = constructed[constructed.length - 1];
      // EXECUTOR leg: LocalExecutor's deps carry THAT instance.
      expect(localExecutorCtors[localExecutorCtors.length - 1].deps.guidanceStore).toBe(instance);
      const res = await app.inject({
        method: 'POST', url: '/jobs',
        headers: { authorization: 'Bearer tok' },
        payload: {
          contract_version: 3, job_id: '3f1a6b8e-0000-4000-8000-0000000000e1',
          repo: 'repo', ref: 'main', goal: 'g', context: [],
          constraints: { max_harness_steps: 2, timeout_seconds: 30, max_spend_usd: 1 },
          output: 'report',
        },
      });
      expect(res.statusCode).toBe(202); // admitted
      // POOL leg: the submit path called open() on THE constructed instance.
      expect(instance.open).toHaveBeenCalledTimes(1);
      expect(instance.open.mock.calls[0][0]).toBe('3f1a6b8e-0000-4000-8000-0000000000e1');
      // SERVER leg: a push reaches update() on the SAME instance (409 or 202 —
      // the fake executor may have settled already; either way update() ran).
      await app.inject({
        method: 'POST', url: '/jobs/3f1a6b8e-0000-4000-8000-0000000000e1/guidance',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        payload: { guidance: [{ text: 'mid-job' }] },
      });
      expect(instance.update).toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('flag OFF: no GuidanceStore is constructed (delta)', async () => {
    writeConfig(false);
    vi.stubEnv('AXON_EXECUTOR', 'fake');
    vi.stubEnv('AXON_WIRE_TOKEN', 'tok');
    const before = constructed.length;
    const app = await startWorker(configPath, 0);
    try {
      expect(constructed).toHaveLength(before);
    } finally {
      await app.close();
    }
  });
});
