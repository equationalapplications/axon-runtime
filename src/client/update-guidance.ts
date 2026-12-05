import { loadGuidanceFile } from './guidance-file.js';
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
