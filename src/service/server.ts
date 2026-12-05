import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import type { DeployConfig } from '../config/deploy.js';
import { z } from 'zod';
import { CONTRACT_VERSION, GuidanceItemSchema } from '../contract/schema.js';
import { MAX_GUIDANCE_ITEMS, validateGuidanceItems } from '../contract/guidance.js';
import type { GuidanceStore } from './guidance-store.js';
import type { ArtifactStore } from './artifacts.js';
import type { JobPool } from './pool.js';

function tokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface ServerOptions {
  cfg: DeployConfig;
  pool: JobPool;
  artifacts: ArtifactStore;
  runtimeVersion: string;
  /** Present only on mid_job_guidance nodes; the push route registers only then (spec D2). */
  guidanceStore?: GuidanceStore;
}

export function buildServer(opts: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.url === '/healthz') return;
    const header = req.headers.authorization ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!provided || !tokenMatches(provided, opts.cfg.bearerToken)) {
      await reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/nodeinfo', async () => ({
    node_id: opts.cfg.nodeId,
    contract_version: CONTRACT_VERSION,
    runtime_version: opts.runtimeVersion,
    active_jobs: opts.pool.activeCount(),
    max_concurrent_jobs: opts.cfg.maxConcurrentJobs,
  }));

  app.post('/jobs', async (req, reply) => {
    const result = opts.pool.submit(req.body);
    return reply.code(result.status === 'accepted' ? 202 : 400).send(result);
  });

  app.get<{ Params: { id: string } }>('/jobs/:id', async (req, reply) => {
    const envelope = opts.pool.envelope(req.params.id);
    if (envelope) return envelope;
    if (opts.pool.isRunning(req.params.id)) {
      return reply.code(200).send({ job_id: req.params.id, status: 'running' });
    }
    return reply.code(404).send({ error: 'unknown job' });
  });

  app.post<{ Params: { id: string } }>('/jobs/:id/cancel', async (req, reply) => {
    if (!opts.pool.cancel(req.params.id)) {
      return reply.code(404).send({ error: 'job is not running' });
    }
    return reply.code(202).send({ job_id: req.params.id, status: 'cancelling' });
  });

  // Same two-step pipeline as dispatch-time guidance (spec D4): shape+count
  // parse first (a wrong-shaped body would otherwise throw a TypeError inside
  // validateGuidanceItems that Fastify answers as 500), then content rules +
  // the node's byte cap. VALIDATION FIRST, then job lookup — a malformed probe
  // is side-effect-free against any job id (spec D9).
  if (opts.cfg.midJobGuidance && opts.guidanceStore) {
    const guidanceStore = opts.guidanceStore;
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
      if (guidanceStore.update(req.params.id, parsed.data.guidance) === null) {
        return reply.code(409).send({ error: 'job is not running' });
      }
      // Stored, not read (spec D13): the model may never observe this update.
      return reply.code(202).send({ job_id: req.params.id, status: 'updated' });
    });
  }

  app.get<{ Params: { id: string }; Querystring: { id?: string } }>(
    '/jobs/:id/artifact',
    async (req, reply) => {
      const artifactId = req.query.id;
      if (!artifactId) return reply.code(400).send({ error: 'missing artifact id' });
      const content = opts.artifacts.read(req.params.id, artifactId);
      if (content === undefined) return reply.code(404).send({ error: 'unknown artifact' });
      return reply.type('text/plain').send(content);
    },
  );

  return app;
}
