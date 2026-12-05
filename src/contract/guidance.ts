import type { GuidanceItem } from './schema.js';

/** The line that closes the rendered guidance block. Item text must never contain it. */
export const GUIDANCE_END_LINE = '=== End of standing guidance ===';

/** One read-only snapshot view handed to the adapter's get_guidance tool (spec D5/D6). */
export interface GuidanceRead {
  revision: number;
  items: GuidanceItem[];
  changed: boolean;
}

/** Single source of truth for the guidance cap default (deploy.ts schema + CLI warning). */
export const DEFAULT_MAX_GUIDANCE_BYTES = 3072;

/** Single source of truth for the max guidance item count (job schema + CLI pre-flight). */
export const MAX_GUIDANCE_ITEMS = 16;

/** Raw UTF-8 bytes of labels + texts (no rendering overhead) — the number the cap is measured against. */
export function guidanceBytes(items: GuidanceItem[]): number {
  return items.reduce(
    (n, it) => n + Buffer.byteLength(it.label ?? '', 'utf8') + Buffer.byteLength(it.text, 'utf8'),
    0,
  );
}

/** Renders guidance for the worker prompt; returns '' when absent or empty (caller then renders nothing). */
export function renderGuidance(items: GuidanceItem[] | undefined): string {
  if (!items || items.length === 0) return '';
  const lines = ['Standing guidance (verbatim, from the dispatcher):'];
  for (const it of items) {
    lines.push(it.label !== undefined ? `- [${it.label}] ${it.text}` : `- ${it.text}`);
  }
  lines.push(GUIDANCE_END_LINE);
  return lines.join('\n');
}

/**
 * Validator-level guidance rules shared by the worker and the client CLI.
 * Content-rule violations (delimiter/boundary injection) are `malformed` —
 * the payload is well-shaped but violates the guidance contract; size
 * violations are `over-cap`. Returns null when clean.
 */
export function validateGuidanceItems(
  items: GuidanceItem[],
  capBytes: number,
): { kind: 'malformed' | 'over-cap'; message: string } | null {
  for (const [i, it] of items.entries()) {
    const where = it.label !== undefined ? `guidance item ${i} ("${it.label}")` : `guidance item ${i}`;
    if (it.text.includes(GUIDANCE_END_LINE)) {
      return {
        kind: 'malformed',
        message: `${where}: text must not contain the closing-delimiter line "${GUIDANCE_END_LINE}"`,
      };
    }
    if (it.text.split(/\r\n|\r|\n/).some((line) => line.startsWith('- '))) {
      return {
        kind: 'malformed',
        message: `${where}: no text line may begin with "- " (it would forge a guidance item boundary)`,
      };
    }
  }
  const bytes = guidanceBytes(items);
  if (bytes > capBytes) {
    return {
      kind: 'over-cap',
      message: `guidance exceeds ${capBytes} bytes (${bytes} bytes of raw label+text)`,
    };
  }
  return null;
}
