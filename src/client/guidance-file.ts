import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_MAX_GUIDANCE_BYTES, guidanceBytes, validateGuidanceItems } from '../contract/guidance.js';
import { GuidanceItemSchema, type GuidanceItem } from '../contract/schema.js';

import { MAX_GUIDANCE_ITEMS } from '../contract/guidance.js';

/**
 * Client-side pre-flight for guidance files — reused by BOTH callers:
 * `dispatch --guidance-file` (submit-time validation) and
 * `update-guidance --guidance-file` (pre-push validation). Reads and validates
 * the file BEFORE any network call, raising a clear, named error that spells
 * out every content rule (including the no-leading-"- " and closing-delimiter
 * rules). Warns when the file exceeds the 3,072-byte default cap — the node's
 * own max_guidance_bytes has the final say (dispatch admission and push
 * validation alike).
 */
export function loadGuidanceFile(path: string): GuidanceItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`axon: --guidance-file ${path} is not readable JSON: ${(err as Error).message}`);
  }
  const parsed = z.array(GuidanceItemSchema).max(MAX_GUIDANCE_ITEMS).safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues[0]?.message ?? 'invalid payload';
    throw new Error(
      `axon: --guidance-file ${path} is not a valid guidance file. ` +
        'Expected an array of items shaped { label?, text } where label is a non-empty ' +
        'single-line string without "]" and text is non-empty, not whitespace-only, and multi-line is allowed. ' +
        `Content rules: no text line may begin with "- " and no text may contain the ` +
        `closing-delimiter line "=== End of standing guidance ===". ` +
        `First schema error: ${detail}`,
    );
  }
  const ruleError = validateGuidanceItems(parsed.data, Number.POSITIVE_INFINITY);
  if (ruleError !== null) throw new Error(`axon: --guidance-file ${path}: ${ruleError.message}`);
  const bytes = guidanceBytes(parsed.data);
  if (bytes > DEFAULT_MAX_GUIDANCE_BYTES) {
    console.warn(`axon: warning: guidance in ${path} is ${bytes} bytes, over the ${DEFAULT_MAX_GUIDANCE_BYTES}-byte default cap; ` +
      'the node will reject it unless it raised max_guidance_bytes');
  }
  return parsed.data;
}
