import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDeployConfig } from '../../src/config/deploy.js';

const raw = {
  node_id: 'node-01',
  home: '/home/axon',
  bearer_token_env: 'AXON_NODE_TOKEN',
  max_concurrent_jobs: 2,
  repo_allowlist: ['git@github.com:example/project.git'],
  ceilings: { max_harness_steps: 60, timeout_seconds: 3600, max_spend_usd: 5 },
  node_daily_spend_usd: 20,
  endpoint: { base_url: 'https://openrouter.ai/api/v1', model: 'deepseek/deepseek-chat', api_key_env: 'AXON_ENDPOINT_KEY' },
};

function writeConfig(patch: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'axon-cfg-'));
  const file = join(dir, 'node.json');
  writeFileSync(file, JSON.stringify({ ...raw, ...patch }));
  return file;
}

const env = { AXON_NODE_TOKEN: 'tok', AXON_ENDPOINT_KEY: 'key' } as NodeJS.ProcessEnv;

describe('loadDeployConfig', () => {
  it('resolves secrets from the environment by name', () => {
    const cfg = loadDeployConfig(writeConfig(), env);
    expect(cfg.bearerToken).toBe('tok');
    expect(cfg.endpoint.apiKey).toBe('key');
  });

  it('applies documented defaults', () => {
    const cfg = loadDeployConfig(writeConfig(), env);
    expect(cfg.artifactTtlDays).toBe(7);
    expect(cfg.maxInlinePatchBytes).toBe(1_048_576);
    expect(cfg.maxGoalBytes).toBe(32_768);
    expect(cfg.maxContextBytes).toBe(1_048_576);
    expect(cfg.maxGuidanceBytes).toBe(3072);
    expect(cfg.endpoint.requestTimeoutMs).toBe(600_000);
    expect(cfg.endpoint.maxRetries).toBe(3);
  });

  it('honors an explicit max_guidance_bytes override', () => {
    expect(loadDeployConfig(writeConfig({ max_guidance_bytes: 2048 }), env).maxGuidanceBytes).toBe(2048);
  });

  it('rejects a non-positive or non-integer max_guidance_bytes', () => {
    expect(() => loadDeployConfig(writeConfig({ max_guidance_bytes: 0 }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ max_guidance_bytes: -1 }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ max_guidance_bytes: 1.5 }), env)).toThrow();
  });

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

  it('honors explicit endpoint timeout/retry overrides', () => {
    const cfg = loadDeployConfig(
      writeConfig({ endpoint: { ...raw.endpoint, request_timeout_ms: 120_000, max_retries: 0 } }),
      env,
    );
    expect(cfg.endpoint.requestTimeoutMs).toBe(120_000);
    expect(cfg.endpoint.maxRetries).toBe(0);
  });

  it('rejects a non-positive request_timeout_ms', () => {
    expect(() =>
      loadDeployConfig(writeConfig({ endpoint: { ...raw.endpoint, request_timeout_ms: 0 } }), env),
    ).toThrow();
    expect(() =>
      loadDeployConfig(writeConfig({ endpoint: { ...raw.endpoint, request_timeout_ms: -1000 } }), env),
    ).toThrow();
  });

  it('rejects a negative max_retries', () => {
    expect(() =>
      loadDeployConfig(writeConfig({ endpoint: { ...raw.endpoint, max_retries: -1 } }), env),
    ).toThrow();
  });

  it('honors explicit non-default byte/TTL overrides', () => {
    const cfg = loadDeployConfig(
      writeConfig({ max_goal_bytes: 4096, max_context_bytes: 2048, max_inline_patch_bytes: 1024, artifact_ttl_days: 30 }),
      env,
    );
    expect(cfg.maxGoalBytes).toBe(4096);
    expect(cfg.maxContextBytes).toBe(2048);
    expect(cfg.maxInlinePatchBytes).toBe(1024);
    expect(cfg.artifactTtlDays).toBe(30);
  });

  it('throws when a named secret is absent from the environment', () => {
    expect(() => loadDeployConfig(writeConfig(), {} as NodeJS.ProcessEnv)).toThrow(/AXON_NODE_TOKEN/);
  });

  it('distinguishes an empty-string secret from an absent one', () => {
    expect(() => loadDeployConfig(writeConfig(), { AXON_NODE_TOKEN: '' } as NodeJS.ProcessEnv)).toThrow(
      /empty string/,
    );
  });

  it('rejects an inline api_key inside the endpoint object', () => {
    expect(() =>
      loadDeployConfig(
        writeConfig({ endpoint: { ...raw.endpoint, api_key: 'oops' } }),
        env,
      ),
    ).toThrow(/api_key/);
  });

  it('rejects a config carrying an inline secret value', () => {
    expect(() => loadDeployConfig(writeConfig({ bearer_token: 'oops' }), env)).toThrow(/bearer_token/);
  });

  it('accepts a repo_allowlist entry ending in a /* wildcard', () => {
    const cfg = loadDeployConfig(writeConfig({ repo_allowlist: ['https://github.com/example/*'] }), env);
    expect(cfg.repoAllowlist).toEqual(['https://github.com/example/*']);
  });

  it('rejects a repo_allowlist wildcard anywhere but the final /*', () => {
    expect(() => loadDeployConfig(writeConfig({ repo_allowlist: ['https://github.com/*/x.git'] }), env)).toThrow(
      /wildcard must be the final/,
    );
  });

  it('carries an optional extra_system_prompt through to the parsed config', () => {
    const cfg = loadDeployConfig(writeConfig({ extra_system_prompt: 'Always run the test command.' }), env);
    expect(cfg.extraSystemPrompt).toBe('Always run the test command.');
  });

  it('leaves extraSystemPrompt undefined when the field is absent', () => {
    const cfg = loadDeployConfig(writeConfig(), env);
    expect(cfg.extraSystemPrompt).toBeUndefined();
  });

  it('rejects an empty or whitespace-only extra_system_prompt', () => {
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: '' }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: '\n' }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: '   ' }), env)).toThrow();
  });

  it('rejects an extra_system_prompt over 16,384 UTF-8 bytes', () => {
    expect(() =>
      loadDeployConfig(writeConfig({ extra_system_prompt: 'a'.repeat(16_385) }), env),
    ).toThrow();
    expect(() =>
      loadDeployConfig(writeConfig({ extra_system_prompt: '字'.repeat(5_462) }), env), // 16,386 bytes
    ).toThrow();
  });

  it('accepts an extra_system_prompt at the 16,384-byte boundary', () => {
    const multiByte = loadDeployConfig(
      writeConfig({ extra_system_prompt: '字'.repeat(5_461) }), // 16,383 bytes
      env,
    );
    expect(multiByte.extraSystemPrompt).toHaveLength(5_461);
    const exact = loadDeployConfig(
      writeConfig({ extra_system_prompt: 'a'.repeat(16_384) }), // exactly 16,384 bytes
      env,
    );
    expect(exact.extraSystemPrompt).toHaveLength(16_384);
  });

  it('rejects an extra_system_prompt of the wrong type (AC3)', () => {
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: 42 }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: ['x'] }), env)).toThrow();
    expect(() => loadDeployConfig(writeConfig({ extra_system_prompt: true }), env)).toThrow();
  });
});
