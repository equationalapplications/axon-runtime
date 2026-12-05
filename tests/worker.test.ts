import { describe, expect, it } from 'vitest';
import { describeExtraSystemPrompt } from '../src/worker.js';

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

// --- startWorker wiring: ONE GuidanceStore instance shared by executor, pool
// and server (Opus T4 stage-close fold m3). vi.mock counts constructions: a
// second instance (or a dropped wiring) would make this fail.
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi, afterEach } from 'vitest';

vi.mock('../src/service/guidance-store.js', () => {
  const constructed: unknown[] = [];
  class GuidanceStore {
    static constructed = constructed;
    constructor() { constructed.push(this); }
    open(): void {}
    update(): number | null { return null; }
    read(): undefined { return undefined; }
    close(): void {}
  }
  return { GuidanceStore };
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

  afterEach(() => { vi.unstubAllEnvs(); });

  it('flag ON: exactly ONE GuidanceStore instance is constructed for the whole worker', async () => {
    writeConfig(true);
    vi.stubEnv('AXON_EXECUTOR', 'fake');
    vi.stubEnv('AXON_WIRE_TOKEN', 'tok');
    const { startWorker } = await import('../src/worker.js');
    const { GuidanceStore } = await import('../src/service/guidance-store.js') as typeof import('../src/service/guidance-store.js') & { constructed?: unknown[] };
    const app = await startWorker(configPath, 0);
    try {
      const constructed = (GuidanceStore as unknown as { constructed: unknown[] }).constructed;
      expect(constructed).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('flag OFF: no GuidanceStore is constructed (delta from prior tests)', async () => {
    writeConfig(false);
    vi.stubEnv('AXON_EXECUTOR', 'fake');
    vi.stubEnv('AXON_WIRE_TOKEN', 'tok');
    const { startWorker } = await import('../src/worker.js');
    const { GuidanceStore } = await import('../src/service/guidance-store.js') as typeof import('../src/service/guidance-store.js') & { constructed?: unknown[] };
    const constructed = (GuidanceStore as unknown as { constructed: unknown[] }).constructed;
    const before = constructed.length;
    const app = await startWorker(configPath, 0);
    try {
      expect(constructed).toHaveLength(before);
    } finally {
      await app.close();
    }
  });
});
