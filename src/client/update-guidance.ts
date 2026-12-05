import { loadGuidanceFile } from './guidance-file.js';
import type { GuidancePushResult } from './http.js';
import { Ledger } from '../controller/ledger.js';
import type { GuidanceItem } from '../contract/schema.js';

export interface UpdateGuidanceArgs {
  guidanceFile?: string;
  clear?: boolean;
}

/**
 * Arg-parse-time gate for `update-guidance` (spec D10, owner amendment
 * 2026-12-05): --guidance-file and --clear are MUTUALLY EXCLUSIVE — passing
 * both is a parse error with a named message; neither silently wins. All
 * checks run BEFORE any network call.
 */
export function parseUpdateGuidanceArgs(opts: UpdateGuidanceArgs): GuidanceItem[] {
  if (opts.guidanceFile !== undefined && opts.clear === true) {
    throw new Error('axon: --guidance-file and --clear are mutually exclusive; pass exactly one');
  }
  if (opts.clear === true) return [];
  if (opts.guidanceFile !== undefined) {
    const items = loadGuidanceFile(opts.guidanceFile);
    if (items.length === 0) {
      throw new Error(
        `axon: guidance file ${opts.guidanceFile} contains no items; pass --clear to wipe standing guidance`,
      );
    }
    return items;
  }
  throw new Error('axon: pass exactly one of --guidance-file or --clear');
}

export interface RunUpdateGuidanceDeps {
  ledgerPath: string;
  jobId: string;
  guidance: GuidanceItem[];
}

export interface RunUpdateGuidanceIo {
  out: (line: string) => void;
  err: (line: string) => void;
  setExitCode: (code: number) => void;
}

const defaultIo: RunUpdateGuidanceIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  setExitCode: (code) => { process.exitCode = code; },
};

type UpdateGuidanceClient = { updateGuidance(jobId: string, guidance: GuidanceItem[]): Promise<GuidancePushResult> };

/**
 * The update-guidance action body, extracted for testability (spec r3.2 test
 * list: --job convention, ledger node resolution, exit codes). The ledger
 * lookup is REAL; the client is resolved through the REQUIRED `resolveClient`
 * (production wires cli.ts's clientFor). Throws BEFORE any network call when
 * the ledger has no node for the job.
 */
export async function runUpdateGuidance(
  deps: RunUpdateGuidanceDeps,
  resolveClient: (nodeId: string) => { client: UpdateGuidanceClient },
  io: RunUpdateGuidanceIo = defaultIo,
): Promise<void> {
  const ledger = new Ledger(deps.ledgerPath);
  let nodeId: string | undefined;
  try {
    nodeId = ledger.nodeFor(deps.jobId);
  } finally {
    ledger.close(); // release the sqlite handle before any network call
  }
  if (!nodeId) throw new Error(`axon: ledger has no node for job ${deps.jobId}`);
  const { client } = resolveClient(nodeId);
  const result = await client.updateGuidance(deps.jobId, deps.guidance);
  if (!result.stored) {
    io.err(JSON.stringify({ job_id: deps.jobId, status: 'rejected', reason: result.reason }, null, 2));
    io.setExitCode(1);
    return;
  }
  io.out(JSON.stringify({ job_id: deps.jobId, status: 'updated' }, null, 2));
}
