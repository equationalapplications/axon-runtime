// Coverage scope: the update-guidance ARG PARSER (D10 owner amendment) plus
// the ACTION BODY via runUpdateGuidance (spec r3.2 test list: --job convention,
// ledger node resolution, exit codes) — added at stage close (Opus T3 fold).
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

// --- runUpdateGuidance: the action body (spec r3.2 test list: --job convention,
// ledger node resolution, exit codes). Node resolution uses a REAL Ledger
// fixture; the client is stubbed.
import { vi } from 'vitest';
import { runUpdateGuidance } from '../../src/client/update-guidance.js';
import { Ledger } from '../../src/controller/ledger.js';
import { newJobId } from '../../src/client/http.js';

describe('runUpdateGuidance (action body: --job, node resolution, exit codes)', () => {
  function fixtures(): { ledgerPath: string; jobId: string } {
    const dir = mkdtempSync(join(tmpdir(), 'axon-ug-'));
    const ledgerPath = join(dir, 'jobs.db');
    const jobId = newJobId();
    new Ledger(ledgerPath).recordDispatch(
      { contract_version: 3, job_id: jobId, repo: 'repo', ref: 'main', goal: 'g', context: [],
        constraints: { max_harness_steps: 1, timeout_seconds: 1, max_spend_usd: 1 }, output: 'report' } as Parameters<Ledger['recordDispatch']>[0],
      'n1',
    );
    return { ledgerPath, jobId };
  }

  it('resolves the node through the ledger and reports updated on 202', async () => {
    const { ledgerPath, jobId } = fixtures();
    const out: string[] = [];
    const err: string[] = [];
    let exitCode: number | undefined;
    const client = { updateGuidance: vi.fn(async (_j: string) => ({ stored: true } as const)) };
    await runUpdateGuidance(
      { ledgerPath, jobId, guidance: [{ text: 'x' }] },
      { out: (l) => out.push(l), err: (l) => err.push(l), setExitCode: (c) => { exitCode = c; } },
      () => ({ client }),
    );
    expect(client.updateGuidance).toHaveBeenCalledWith(jobId, [{ text: 'x' }]);
    expect(out.join('')).toContain('"status": "updated"');
    expect(err).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  it('a rejected push writes the rejection to stderr and sets exit code 1', async () => {
    const { ledgerPath, jobId } = fixtures();
    const err: string[] = [];
    let exitCode: number | undefined;
    const client = { updateGuidance: vi.fn(async () => ({ stored: false, reason: 'limit_exceeded' } as const)) };
    await runUpdateGuidance(
      { ledgerPath, jobId, guidance: [{ text: 'x' }] },
      { out: () => undefined, err: (l) => err.push(l), setExitCode: (c) => { exitCode = c; } },
      () => ({ client }),
    );
    expect(err.join('')).toContain('"status": "rejected"');
    expect(err.join('')).toContain('limit_exceeded');
    expect(exitCode).toBe(1);
  });

  it('a job the ledger never saw throws before any network call', async () => {
    const { ledgerPath } = fixtures();
    const client = { updateGuidance: vi.fn(async () => ({ stored: true } as const)) };
    await expect(
      runUpdateGuidance(
        { ledgerPath, jobId: newJobId(), guidance: [] },
        undefined,
        () => ({ client }),
      ),
    ).rejects.toThrow(/ledger has no node/);
    expect(client.updateGuidance).not.toHaveBeenCalled();
  });
});
