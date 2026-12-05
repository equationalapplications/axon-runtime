import { randomUUID } from 'node:crypto';
import { CONTRACT_VERSION, EnvelopeSchema, type Envelope, type JobRequest } from '../contract/schema.js';
import type { SubmitResult } from '../contract/schema.js';
import type { GuidanceItem } from '../contract/schema.js';

export type { SubmitResult };

export type GuidancePushResult =
  | { stored: true }
  | { stored: false; reason: string };

/**
 * Thrown when a terminal (non-'running') response body fails envelope schema
 * validation — almost always a contract version skew between node and client.
 * Carries both versions; wait() rethrows it immediately instead of polling.
 */
export class ContractMismatchError extends Error {
  readonly nodeContractVersion: unknown;
  readonly clientContractVersion: number;

  constructor(nodeContractVersion: unknown, clientContractVersion: number, options?: { cause?: unknown }) {
    const firstIssue =
      options?.cause instanceof Error && 'issues' in options.cause
        ? ` (first issue: ${String(
            (options.cause as { issues: { message?: unknown }[] }).issues[0]?.message ?? 'unavailable',
          )})`
        : '';
    super(
      `axon: node terminal envelope failed validation` +
        ` (node contract_version ${String(nodeContractVersion)}, client contract_version ${clientContractVersion})` +
        (nodeContractVersion !== clientContractVersion
          ? '; if the node is running an older contract, upgrade in lockstep (drain, then workers, then controller)'
          : '') +
        firstIssue,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'ContractMismatchError';
    this.nodeContractVersion = nodeContractVersion;
    this.clientContractVersion = clientContractVersion;
  }
}

export function newJobId(): string {
  return randomUUID();
}

export interface NodeInfo {
  node_id: string;
  contract_version: number;
  runtime_version: string;
  active_jobs: number;
  max_concurrent_jobs: number;
}

export class AxonClient {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(opts: { baseUrl: string; token: string }) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.token = opts.token;
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers ?? {}),
        authorization: `Bearer ${this.token}`,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
      },
    });
    if (res.status === 401) throw new Error(`axon: 401 unauthorized against ${this.baseUrl}`);
    return res;
  }

  async dispatch(job: JobRequest): Promise<SubmitResult> {
    const res = await this.call('/jobs', { method: 'POST', body: JSON.stringify(job) });
    if (res.status !== 202 && res.status !== 400) {
      throw new Error(`axon: unexpected ${res.status} dispatching job`);
    }
    return (await res.json()) as SubmitResult;
  }

  async status(jobId: string): Promise<Envelope | { status: 'running' }> {
    const res = await this.call(`/jobs/${jobId}`);
    if (res.status === 404) throw new Error(`axon: unknown job ${jobId}`);
    if (!res.ok) throw new Error(`axon: unexpected ${res.status} fetching job ${jobId}`);
    const body = (await res.json()) as unknown;
    if ((body as { status?: string }).status === 'running') return { status: 'running' };
    try {
      return EnvelopeSchema.parse(body);
    } catch (err) {
      throw new ContractMismatchError(
        (body as { contract_version?: unknown } | null)?.contract_version,
        CONTRACT_VERSION,
        { cause: err },
      );
    }
  }

  async wait(jobId: string, opts: { pollMs?: number; timeoutMs?: number } = {}): Promise<Envelope> {
    const pollMs = opts.pollMs ?? 2000;
    const deadline = Date.now() + (opts.timeoutMs ?? 3_600_000);
    for (;;) {
      try {
        const current = await this.status(jobId);
        if (current.status !== 'running') return current as Envelope;
      } catch (err) {
        if (err instanceof ContractMismatchError) throw err;
        // transient (job not visible yet / unknown / 5xx HTML body): keep polling until the deadline
      }
      if (Date.now() >= deadline) throw new Error(`axon: timed out waiting for job ${jobId}`);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async cancel(jobId: string): Promise<boolean> {
    return (await this.call(`/jobs/${jobId}/cancel`, { method: 'POST' })).status === 202;
  }

  /**
   * Push updated standing guidance to a running job (spec D10). The result
   * field is `stored` because a 202 means STORED, never read (spec D13 /
   * invariant 8). A 404 (flag-off node) is an unexpected status: the caller
   * must see it, never swallow it.
   */
  async updateGuidance(jobId: string, guidance: GuidanceItem[]): Promise<GuidancePushResult> {
    const res = await this.call(`/jobs/${jobId}/guidance`, {
      method: 'POST',
      body: JSON.stringify({ guidance }),
    });
    if (res.status === 202) return { stored: true };
    if (res.status === 400 || res.status === 409) {
      let reason: string | undefined;
      try {
        const parsed: unknown = await res.json();
        if (parsed !== null && typeof parsed === 'object') {
          const body = parsed as { reason?: unknown; error?: unknown };
          if (typeof body.reason === 'string') reason = body.reason;
          else if (typeof body.error === 'string') reason = body.error;
        }
      } catch {
        // non-JSON body (e.g. a proxy's HTML error page) — use the fallback reason
      }
      return { stored: false, reason: reason ?? `unexpected ${res.status} body` };
    }
    throw new Error(`axon: unexpected ${res.status} pushing guidance to job ${jobId}` +
      (res.status === 404 ? ' (mid_job_guidance not enabled on the node, or an older runtime)' : ''));
  }

  async nodeinfo(): Promise<NodeInfo> {
    return (await (await this.call('/nodeinfo')).json()) as NodeInfo;
  }

  async artifact(jobId: string, artifactId: string): Promise<string> {
    const res = await this.call(`/jobs/${jobId}/artifact?id=${encodeURIComponent(artifactId)}`);
    if (!res.ok) throw new Error(`axon: artifact ${artifactId} not found for job ${jobId}`);
    return await res.text();
  }
}
