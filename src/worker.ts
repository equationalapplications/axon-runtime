import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { loadDeployConfig, type DeployConfig } from './config/deploy.js';
import { FakeExecutor } from './executor/fake.js';
import { LocalExecutor } from './executor/local.js';
import { BudgetGuard } from './harness/budget.js';
import { ArtifactStore } from './service/artifacts.js';
import { GuidanceStore } from './service/guidance-store.js';
import { JobPool } from './service/pool.js';
import { buildServer } from './service/server.js';
import { sweepOnStartup } from './service/sweep.js';
import { JobStore } from './state/store.js';

const requireJson = createRequire(import.meta.url);

export const RUNTIME_VERSION: string = (() => {
  try {
    const pkg = requireJson('../package.json') as { name: string; version: string };
    if (pkg.name !== 'axon-runtime') {
      // Guards the vendored-dist case: `<wrapper>/dist/worker.js` would otherwise
      // silently report the wrapper's version — the exact bug class this fixes.
      throw new Error(`found package.json for '${pkg.name}' instead of axon-runtime`);
    }
    return pkg.version;
  } catch (err) {
    // Fail-fast with a signature that names the actual requirement — the raw
    // createRequire failure is a nondescript `Cannot find module '../package.json'`
    // (MODULE_NOT_FOUND) that an operator cannot connect to deployment layout.
    throw new Error(
      'axon-runtime: cannot determine runtime version — package.json must sit exactly ' +
        'one directory above the compiled worker.js and name axon-runtime ' +
        '(dist-only deployments must ship package.json)',
      { cause: err },
    );
  }
})();

/**
 * Startup-log descriptor for the optional system-prompt addendum:
 * presence + byte count only, never the configured wording.
 */
export function describeExtraSystemPrompt(cfg: Pick<DeployConfig, 'extraSystemPrompt'>): string {
  return cfg.extraSystemPrompt
    ? `set (${Buffer.byteLength(cfg.extraSystemPrompt, 'utf8')} bytes)`
    : 'unset';
}

export async function startWorker(configPath: string, port = 8787): Promise<FastifyInstance> {
  const cfg = loadDeployConfig(configPath, process.env);
  console.log(`extra_system_prompt: ${describeExtraSystemPrompt(cfg)}`);
  console.log(`mid_job_guidance: ${cfg.midJobGuidance ? 'enabled (get_guidance tool + push route)' : 'disabled'}`);
  for (const sub of ['workspaces', 'artifacts', 'cache', 'state']) {
    mkdirSync(join(cfg.home, sub), { recursive: true });
  }

  const store = new JobStore(join(cfg.home, 'state', 'jobs.db'));
  sweepOnStartup({ home: cfg.home, store, artifactTtlDays: cfg.artifactTtlDays });
  // Flag-on nodes only: one in-memory snapshot store shared by the pool
  // (write at submit, delete at settle), the executor's per-job readers,
  // and the push route (spec D2/D11).
  const guidanceStore = cfg.midJobGuidance ? new GuidanceStore() : undefined;

  const artifacts = new ArtifactStore(cfg.home);
  const budget = new BudgetGuard(store, cfg);
  const executor = process.env.AXON_EXECUTOR === 'fake' ? new FakeExecutor() : new LocalExecutor(cfg, {
    // Every completed harness step is recorded durably: BudgetGuard.record
    // appends to the spend ledger (feeding the node daily cap) and
    // checkpoints cost_usd (feeding crash recovery). Spec §8, §9.3.
    onStep: (jobId, _step, costUsd) => budget.record(jobId, costUsd - budget.jobSpend(jobId)),
    guidanceStore,
  });

  const pool = new JobPool({
    cfg, store, artifacts, executor,
    budget,
    runtimeVersion: RUNTIME_VERSION,
    guidanceStore,
  });

  const app = buildServer({ cfg, pool, artifacts, runtimeVersion: RUNTIME_VERSION, guidanceStore });
  // Loopback-only bind: the Global Constraint for every node socket.
  await app.listen({ host: '127.0.0.1', port });
  return app;
}

if (process.argv[1]?.endsWith('worker.js')) {
  const configPath = process.argv[2];
  if (!configPath) {
    console.error('usage: axon-worker <deploy/nodes/<node>.json>');
    process.exit(2);
  }
  await startWorker(configPath, Number(process.env.AXON_PORT ?? 8787));
}
