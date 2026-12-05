import { describe, expect, it } from 'vitest';
import { GuidanceStore } from '../../src/service/guidance-store.js';
import { GUIDANCE_END_LINE, renderGuidance } from '../../src/contract/guidance.js';
import type { GuidanceItem } from '../../src/contract/schema.js';

const A = '3f1a6b8e-0000-4000-8000-0000000000b1';
const items: GuidanceItem[] = [{ label: 'ADR-7', text: 'use the envelope helper' }];
const other: GuidanceItem[] = [{ text: 'prefer vitest mocks over manual stubs' }];

describe('GuidanceStore', () => {
  it('opens at revision 1 with the dispatch-time guidance', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.read(A)).toEqual({ revision: 1, items, changed: false });
  });

  it('opens a job without guidance as an EMPTY snapshot at revision 1', () => {
    const store = new GuidanceStore();
    store.open(A, undefined);
    expect(store.read(A)).toEqual({ revision: 1, items: [], changed: false });
    expect(renderGuidance(store.read(A)!.items)).toBe('');
  });

  it('the first read reports changed=false (marker starts at 1, D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    const first = store.read(A)!;
    expect(first.changed).toBe(false);
    // the marker moved: an immediate re-read is unchanged
    expect(store.read(A)!.changed).toBe(false);
  });

  it('a second read of the same revision reports changed=false', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    store.read(A);
    expect(store.read(A)).toEqual({ revision: 1, items, changed: false });
  });

  it('update replaces WHOLE (no append) at revision 2 and the next read reports changed=true', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, other)).toBe(2);
    const snap = store.read(A)!;
    expect(snap).toEqual({ revision: 2, items: other, changed: true });
  });

  it('an identical-content re-push does NOT bump the revision (D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, [{ label: 'ADR-7', text: 'use the envelope helper' }])).toBe(1);
    expect(store.update(A, JSON.parse(JSON.stringify(items)))).toBe(1);
  });

  it('update compares the RENDERED bytes, so an empty-items push to an empty snapshot does not bump', () => {
    const store = new GuidanceStore();
    store.open(A, undefined);
    expect(store.update(A, [])).toBe(1);
  });

  it('update to a non-empty snapshot with [] bumps: [] is the wire-level CLEAR (D5)', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, [])).toBe(2);
    expect(store.read(A)).toEqual({ revision: 2, items: [], changed: true });
  });

  it('update answers null for a job that is not open (server maps this to 409)', () => {
    const store = new GuidanceStore();
    expect(store.update(A, items)).toBeNull();
    expect(store.read(A)).toBeUndefined();
  });

  it('close removes the job entirely', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    store.close(A);
    expect(store.read(A)).toBeUndefined();
    expect(store.update(A, items)).toBeNull();
  });

  it('renderGuidance output ends with GUIDANCE_END_LINE (verbatim render, invariant 4)', () => {
    expect(renderGuidance(items).endsWith(GUIDANCE_END_LINE)).toBe(true);
  });

  it('guidance for one job never leaks into another', () => {
    const B = '3f1a6b8e-0000-4000-8000-0000000000b2';
    const store = new GuidanceStore();
    store.open(A, items);
    store.open(B, undefined);
    expect(store.read(B)!.items).toEqual([]);
    expect(store.update(B, other)).toBe(2);
    expect(store.read(A)!.items).toEqual(items);
  });

  it('mutating the array passed to open() does not change the stored snapshot', () => {
    const store = new GuidanceStore();
    const handed: GuidanceItem[] = [{ label: 'ADR-7', text: 'use the envelope helper' }];
    store.open(A, handed);
    handed.push({ text: 'sneaky mutation' });
    expect(store.read(A)!.items).toEqual(items);
    expect(store.update(A, [])).toBe(2);
  });

  it('mutating the returned read items does not change a subsequent read (snapshot isolation)', () => {
    const store = new GuidanceStore();
    const source: GuidanceItem[] = [{ label: 'ADR-7', text: 'use the envelope helper' }];
    store.open(A, source);
    const first = store.read(A)!;
    first.items.push({ text: 'sneaky mutation' });
    first.items[0]!.text = 'tampered';
    const second = store.read(A)!;
    expect(second.items).toEqual([{ label: 'ADR-7', text: 'use the envelope helper' }]);
    expect(store.update(A, [])).toBe(2);
  });

  it('A→B→A content still bumps: revision is monotonic, next read reports changed', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    expect(store.update(A, other)).toBe(2);
    expect(store.update(A, [{ label: 'ADR-7', text: 'use the envelope helper' }])).toBe(3);
    const snap = store.read(A)!;
    expect(snap.revision).toBe(3);
    expect(snap.changed).toBe(true);
  });

  it('re-open() of the same job id resets the snapshot to revision 1', () => {
    const store = new GuidanceStore();
    store.open(A, items);
    store.update(A, other);
    store.open(A, undefined);
    expect(store.read(A)).toEqual({ revision: 1, items: [], changed: false });
  });
});
