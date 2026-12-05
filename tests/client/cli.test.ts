// Coverage scope: the update-guidance ARG PARSER only (D10 owner amendment).
// The cli.ts action wiring (ledger lookup, client call, exit codes) is not
// exercised here — see the Task 8 T1.5 review fold note; mocking the action is
// a documented follow-up, not part of plan Task 8.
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
