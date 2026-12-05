import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { ConstraintsSchema, type Constraints } from '../contract/schema.js';
import { DEFAULT_MAX_GUIDANCE_BYTES } from '../contract/guidance.js';
import { allowlistEntryError } from './allowlist.js';

/** Single source of truth for retry defaults (the adapter imports these). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_RETRIES = 3;

const FileSchema = z
  .object({
    node_id: z.string().min(1),
    home: z.string().min(1),
    bearer_token_env: z.string().min(1),
    max_concurrent_jobs: z.number().int().positive(),
    repo_allowlist: z
      .array(
        z.string().min(1).superRefine((entry, ctx) => {
          const message = allowlistEntryError(entry);
          if (message) ctx.addIssue({ code: 'custom', message });
        }),
      )
      .min(1),
    ceilings: ConstraintsSchema,
    node_daily_spend_usd: z.number().positive(),
    max_goal_bytes: z.number().int().positive().default(32_768),
    max_context_bytes: z.number().int().positive().default(1_048_576),
    max_guidance_bytes: z.number().int().positive().default(DEFAULT_MAX_GUIDANCE_BYTES),
    max_inline_patch_bytes: z.number().int().positive().default(1_048_576),
    artifact_ttl_days: z.number().int().positive().default(7),
    /** Opt-in: expose the get_guidance read-only tool and the guidance push route on this node. */
    mid_job_guidance: z.boolean().default(false),
    /** Operator-owned addendum appended to the built-in worker system prompt. */
    extra_system_prompt: z
      .string()
      .refine((s) => s.trim().length > 0, 'extra_system_prompt must not be empty or whitespace-only')
      .refine(
        (s) => Buffer.byteLength(s, 'utf8') <= 16_384,
        'extra_system_prompt exceeds 16,384 UTF-8 bytes',
      )
      .optional(),
    endpoint: z
      .object({
        base_url: z.string().url(),
        model: z.string().min(1),
        api_key_env: z.string().min(1),
        request_timeout_ms: z.number().int().positive().optional(),
        max_retries: z.number().int().nonnegative().optional(),
      })
      .strict(),
  })
  .strict();

export interface DeployConfig {
  nodeId: string;
  home: string;
  bearerToken: string;
  maxConcurrentJobs: number;
  repoAllowlist: string[];
  ceilings: Constraints;
  nodeDailySpendUsd: number;
  maxGoalBytes: number;
  maxContextBytes: number;
  maxGuidanceBytes: number;
  maxInlinePatchBytes: number;
  artifactTtlDays: number;
  midJobGuidance: boolean;
  extraSystemPrompt?: string;
  endpoint: {
    baseUrl: string;
    model: string;
    apiKey: string;
    requestTimeoutMs?: number;
    maxRetries?: number;
  };
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  if (!(name in env)) throw new Error(`deploy config names ${name}, but it is absent from the environment`);
  const value = env[name];
  if (value === '') throw new Error(`deploy config names ${name}, but its environment value is an empty string`);
  return value as string;
}

export function loadDeployConfig(path: string, env: NodeJS.ProcessEnv): DeployConfig {
  const parsed = FileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
  return {
    nodeId: parsed.node_id,
    home: parsed.home,
    bearerToken: requireEnv(env, parsed.bearer_token_env),
    maxConcurrentJobs: parsed.max_concurrent_jobs,
    repoAllowlist: parsed.repo_allowlist,
    ceilings: parsed.ceilings,
    nodeDailySpendUsd: parsed.node_daily_spend_usd,
    maxGoalBytes: parsed.max_goal_bytes,
    maxContextBytes: parsed.max_context_bytes,
    maxGuidanceBytes: parsed.max_guidance_bytes,
    maxInlinePatchBytes: parsed.max_inline_patch_bytes,
    artifactTtlDays: parsed.artifact_ttl_days,
    midJobGuidance: parsed.mid_job_guidance,
    extraSystemPrompt: parsed.extra_system_prompt,
    endpoint: {
      baseUrl: parsed.endpoint.base_url,
      model: parsed.endpoint.model,
      apiKey: requireEnv(env, parsed.endpoint.api_key_env),
      requestTimeoutMs: parsed.endpoint.request_timeout_ms ?? DEFAULT_REQUEST_TIMEOUT_MS,
      maxRetries: parsed.endpoint.max_retries ?? DEFAULT_MAX_RETRIES,
    },
  };
}
