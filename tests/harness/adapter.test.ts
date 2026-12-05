import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_PROMPT, HARNESS_VERSION, HARNESS_VERSION_WITH_GUIDANCE, HarnessAdapter } from '../../src/harness/adapter.js';
import type { GuidanceRead } from '../../src/service/guidance-store.js';
import { GUIDANCE_END_LINE } from '../../src/contract/guidance.js';
import { CONTRACT_VERSION, type JobRequest } from '../../src/contract/schema.js';
import type { Workspace } from '../../src/executor/types.js';

const endpoint = {
  baseUrl: 'https://api.example/v1',
  model: 'deepseek/deepseek-chat',
  apiKey: 'test-key',
};

function job(over: Partial<JobRequest> = {}): JobRequest {
  return {
    contract_version: CONTRACT_VERSION, job_id: 'j', repo: 'repo', ref: 'main', goal: 'write a file', context: [],
    constraints: { max_harness_steps: 3, timeout_seconds: 60, max_spend_usd: 1 },
    output: 'patch', ...over,
  };
}

function ws(): Workspace {
  return { jobId: 'j', dir: mkdtempSync(join(tmpdir(), 'axon-har-')), repo: 'repo', ref: 'main' };
}

/** Builds a fetch stub returning a canned chat-completions response per call. */
function stubFetch(bodies: unknown[]): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const body = bodies[Math.min(i++, bodies.length - 1)];
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

/** Builds a fetch stub returning a canned raw Response per call (status/headers as given). */
function stubResponses(responses: Array<{ status: number; headers?: Record<string, string>; body?: string }>): typeof fetch {
  let i = 0;
  return vi.fn(async () => {
    const r = responses[Math.min(i++, responses.length - 1)];
    return new Response(r.body ?? 'nope', { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
}

function assistantDone(text: string) {
  return {
    model: 'deepseek/deepseek-chat',
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

function assistantToolCall(cmd: string) {
  return {
    model: 'deepseek/deepseek-chat',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command: cmd }) } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

describe('HarnessAdapter', () => {
  it('returns the assistant summary when the model stops', async () => {
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: stubFetch([assistantDone('all done')]) });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.summary).toBe('all done');
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.steps).toBe(1);
  });

  it('accumulates token counts across steps', async () => {
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl: stubFetch([assistantToolCall('true'), assistantDone('done')]),
    });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.tokensIn).toBe(20);
    expect(outcome.tokensOut).toBe(10);
  });

  it('executes a tool call inside the workspace', async () => {
    const workspace = ws();
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl: stubFetch([assistantToolCall('echo hi > FROM_TOOL.txt'), assistantDone('done')]),
    });
    await adapter.run(workspace, job(), new AbortController().signal);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(workspace.dir!, 'FROM_TOOL.txt'))).toBe(true);
  });

  it('stops at the step cap with exit reason step_cap', async () => {
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: stubFetch([assistantToolCall('true')]) });
    const outcome = await adapter.run(ws(), job({ constraints: { max_harness_steps: 2, timeout_seconds: 60, max_spend_usd: 1 } }), new AbortController().signal);
    expect(outcome.exitReason).toBe('step_cap');
    expect(outcome.steps).toBe(2);
  });

  it('stops with cancelled when the signal aborts between steps', async () => {
    const ac = new AbortController();
    const adapter = new HarnessAdapter({
      endpoint,
      fetchImpl: stubFetch([assistantToolCall('true')]),
      onStep: () => ac.abort(),
    });
    const outcome = await adapter.run(ws(), job(), ac.signal);
    expect(outcome.exitReason).toBe('cancelled');
  });

  it('pin #10 contract: cancel after one completed step → cancelled with steps 1', async () => {
    // Pins the partial-count side of the #10 decision (Kurt 2026-11-14, "1"):
    // a cancelled job reports the count it reached — 1 here, not 0.
    const ac = new AbortController();
    const adapter = new HarnessAdapter({
      endpoint,
      fetchImpl: stubFetch([assistantToolCall('true')]),
      onStep: () => ac.abort(),
    });
    const outcome = await adapter.run(ws(), job(), ac.signal);
    expect(outcome.exitReason).toBe('cancelled');
    expect(outcome.steps).toBe(1);
  });

  it('reports per-step cost through onStep so the pool can enforce the job cap', async () => {
    const seen: number[] = [];
    const adapter = new HarnessAdapter({
      endpoint,
      fetchImpl: stubFetch([assistantToolCall('true'), assistantDone('done')]),
      onStep: (_n, costUsd) => seen.push(costUsd),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen).toHaveLength(2);
    expect(seen.every((c) => c >= 0)).toBe(true);
  });

  it('passes an AbortSignal to fetchImpl so requests can be timed out or cancelled', async () => {
    const fetchImpl = stubFetch([assistantDone('x')]);
    await new HarnessAdapter({ endpoint, fetchImpl }).run(ws(), job(), new AbortController().signal);
    const init = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls[0]![1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal!.aborted).toBe(false);
  });

  it('never sends the api key in the request body', async () => {
    const spy = vi.fn(async () => new Response(JSON.stringify(assistantDone('x')), { status: 200 }));
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: spy as unknown as typeof fetch });
    await adapter.run(ws(), job(), new AbortController().signal);
    const init = spy.mock.calls[0]![1] as RequestInit;
    expect(String(init.body)).not.toContain('test-key');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
  });

  it('does not leak worker secrets into the job shell environment', async () => {
    process.env.AXON_NODE_TOKEN = 'leaked-token-value';
    process.env.GLM_API_KEY = 'leaked-endpoint-key';
    process.env.SSH_AUTH_SOCK = '/tmp/agent-should-not-be-forwarded.sock';
    try {
      const sent: string[] = [];
      const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
        sent.push((init as { body: string }).body);
        const bodies = [assistantToolCall('env'), assistantDone('done')];
        const body = bodies[Math.min(sent.length - 1, bodies.length - 1)];
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      const adapter = new HarnessAdapter({ endpoint, fetchImpl });
      await adapter.run(ws(), job(), new AbortController().signal);

      // The second request carries the tool result: what `env` printed in the job shell.
      const toolOutput = sent[1];
      expect(toolOutput).not.toContain('leaked-token-value');
      expect(toolOutput).not.toContain('leaked-endpoint-key');
      expect(toolOutput).not.toContain('agent-should-not-be-forwarded.sock');
      expect(toolOutput).toContain('PATH');
    } finally {
      delete process.env.AXON_NODE_TOKEN;
      delete process.env.GLM_API_KEY;
      delete process.env.SSH_AUTH_SOCK;
    }
  });

  it('makes exactly one attempt when maxRetries is 0', async () => {
    const fetchImpl = stubResponses([{ status: 500 }]);
    const adapter = new HarnessAdapter({ endpoint: { ...endpoint, maxRetries: 0 }, fetchImpl });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('endpoint_error');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('HarnessAdapter guidance rendering (issue #50)', () => {
  async function capturedUserPrompt(over: Partial<JobRequest> = {}): Promise<string> {
    let userContent = '';
    const fetchImpl = vi.fn(async (_url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body) as { messages: Array<{ role: string; content: string }> };
      userContent = body.messages.find((m) => m.role === 'user')!.content;
      return new Response(JSON.stringify(assistantDone('done')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    await adapter.run(ws(), job(over), new AbortController().signal);
    return userContent;
  }

  it('renders guidance verbatim between the goal and the Context files section', async () => {
    const guidance = [
      { label: 'tests', text: 'Always run npx vitest.' },
      { text: 'line one\nline two' },
    ];
    const prompt = await capturedUserPrompt({ context: [{ path: 'a.md', content: 'ctx' }], guidance });
    const goalEnd = prompt.indexOf('write a file\n\n');
    const guidanceStart = prompt.indexOf('Standing guidance (verbatim, from the dispatcher):');
    const contextStart = prompt.indexOf('Context files:');
    expect(guidanceStart).toBeGreaterThan(goalEnd);
    expect(contextStart).toBeGreaterThan(guidanceStart);
    expect(prompt).toContain('- [tests] Always run npx vitest.');
    expect(prompt).toContain('- line one\nline two');
    expect(prompt).toContain('=== End of standing guidance ===');
  });

  it('renders no guidance section when guidance is absent', async () => {
    const prompt = await capturedUserPrompt();
    expect(prompt).toBe('write a file');
  });

  it('renders no guidance section when guidance is empty', async () => {
    const prompt = await capturedUserPrompt({ guidance: [] });
    expect(prompt).toBe('write a file');
  });
});

describe('HarnessAdapter retry + per-request timeout (spec #8)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a 500 then succeeds: steps reflect ONE step, onStep not called for the failed attempt', async () => {
    vi.useFakeTimers();
    const onStep = vi.fn();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('nope', { status: 500 });
      return new Response(JSON.stringify(assistantDone('recovered')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch, onStep });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.summary).toBe('recovered');
    expect(outcome.steps).toBe(1);
    expect(onStep).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries a network rejection (fetchImpl throws once) with the same single-step semantics', async () => {
    vi.useFakeTimers();
    const onStep = vi.fn();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('ECONNRESET');
      return new Response(JSON.stringify(assistantDone('back online')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch, onStep });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.steps).toBe(1);
    expect(onStep).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries 429 honoring Retry-After: 5 (fetch spacing matches the header, clamped ≤ 60s)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchTimes: number[] = [];
    const fetchImpl = vi.fn(async () => {
      fetchTimes.push(Date.now()); // fake Date.now under fake timers
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '5' } });
      return new Response(JSON.stringify(assistantDone('ok')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(70_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Retry-After: 5 → the adapter waits 5s (clamped at 60s max), NOT the 2s
    // exponential base (which with jitter can't exceed 2.4s).
    const gap = fetchTimes[1]! - fetchTimes[0]!;
    expect(gap).toBeGreaterThanOrEqual(5_000);
    expect(gap).toBeLessThanOrEqual(60_000);
  });

  it('honors a Retry-After HTTP-date (waits until the date, not the exponential base)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    let calls = 0;
    const fetchTimes: number[] = [];
    const fetchImpl = vi.fn(async () => {
      if (calls === 0) {
        fetchTimes.push(Date.now()); // fake Date.now under fake timers
        calls += 1;
        const retryAt = new Date(Date.now() + 5_000); // 5s in the future
        return new Response('slow down', { status: 429, headers: { 'retry-after': retryAt.toUTCString() } });
      }
      fetchTimes.push(Date.now());
      calls += 1;
      return new Response(JSON.stringify(assistantDone('ok')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(70_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const gap = fetchTimes[1]! - fetchTimes[0]!;
    expect(gap).toBeGreaterThanOrEqual(5_000);
    expect(gap).toBeLessThan(60_000);
  });

  it('clamps a huge Retry-After at 60s', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchTimes: number[] = [];
    const fetchImpl = vi.fn(async () => {
      fetchTimes.push(Date.now()); // fake Date.now under fake timers
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '3600' } });
      return new Response(JSON.stringify(assistantDone('ok')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(70_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    const gap = fetchTimes[1]! - fetchTimes[0]!;
    expect(gap).toBeGreaterThanOrEqual(60_000);
    expect(gap).toBeLessThan(70_000);
  });

  it('exhausts retries on a persistent 500 → endpoint_error with exactly maxRetries + 1 fetch calls', async () => {
    // Deliberate behavior change (spec item 10): this assertion was previously
    // a single fetch attempt; the retry ladder now makes 4 attempts before the
    // job ends as endpoint_error. (Single canonical persistent-500 test — the
    // duplicate was removed in review cycle 3, MINOR 6.)
    vi.useFakeTimers();
    const fetchImpl = stubResponses([{ status: 500 }]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('endpoint_error');
    expect(fetchImpl).toHaveBeenCalledTimes(4); // 1 + 3 retries (default maxRetries)
  });

  it('pin #10 contract: retries exhausted on the FIRST step → endpoint_error with steps 0, onStep never called', async () => {
    // Pins the #10 decision (Kurt 2026-11-14, "1"): `steps` counts assistant
    // messages on every exit — a job that never produces one reports 0.
    const onStep = vi.fn();
    const fetchImpl = stubResponses([{ status: 500 }]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl, onStep, baseBackoffMs: 10 });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('endpoint_error');
    expect(outcome.steps).toBe(0);
    expect(onStep).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(4); // 1 + 3 retries (default maxRetries)
  });

  it('fails fast on 401: exactly 1 fetch call, endpoint_error, no retries', async () => {
    vi.useFakeTimers();
    const fetchImpl = stubResponses([{ status: 401 }]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('endpoint_error');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('survives a 200 with malformed JSON body → retried, then success', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return new Response('<html>gateway error page</html>', { status: 200 });
      return new Response(JSON.stringify(assistantDone('recovered')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.steps).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('survives a 200 with valid JSON but choices: [] → retried, then success', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ model: 'deepseek/deepseek-chat', choices: [] }), { status: 200 });
      }
      return new Response(JSON.stringify(assistantDone('recovered')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.steps).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  describe('per-request timeout (spec item 8)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    // Real timers on purpose: AbortSignal.timeout (which the adapter combines
    // into the fetch signal) is a native timer vitest's fake clock does not
    // drive — under fake timers it never fires and the stub never rejects. A
    // short requestTimeoutMs keeps these tests fast and the behavior real.
    const requestTimeoutMs = 100;
    const makeTimedOutFetch = (failThrough: (calls: number) => boolean): typeof fetch => {
      const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit) => {
        const signal = init.signal!;
        if (failThrough(fetchImpl.mock.calls.length)) {
          await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              const e = new Error('The operation was aborted due to timeout');
              e.name = 'TimeoutError';
              reject(e);
            }, { once: true });
          });
        }
        return new Response(JSON.stringify(assistantDone('finally')), { status: 200 });
      });
      return fetchImpl as unknown as typeof fetch;
    };

    it('fetchImpl rejects with a TimeoutError when its passed signal aborts; adapter retries then succeeds', async () => {
      const fetchImpl = makeTimedOutFetch((n) => n <= 2);
      const adapter = new HarnessAdapter({ endpoint: { ...endpoint, requestTimeoutMs }, fetchImpl, baseBackoffMs: 10 });
      const outcome = await adapter.run(ws(), job(), new AbortController().signal);
      expect(outcome.exitReason).toBe('completed');
      expect(fetchImpl).toHaveBeenCalledTimes(3); // two timeouts, then success
    });

    it('a permanently-hanging endpoint (every attempt times out) ends endpoint_error, not timeout', async () => {
      const fetchImpl = makeTimedOutFetch(() => true);
      const adapter = new HarnessAdapter({ endpoint: { ...endpoint, requestTimeoutMs }, fetchImpl, baseBackoffMs: 10 });
      const outcome = await adapter.run(ws(), job(), new AbortController().signal);
      expect(outcome.exitReason).toBe('endpoint_error'); // classified, never surfaced as 'timeout'
      expect(fetchImpl).toHaveBeenCalledTimes(4); // 1 + 3 retries (default maxRetries)
    });
  });

  it('job-signal abort during a hung REQUEST → cancelled with ZERO additional fetch attempts', async () => {
    // Real timers on purpose: AbortSignal.any is not driven by fake timers, so
    // this exercises the actual combined-signal interplay in the adapter.
    // The stub rejects with `init.signal.reason` (how real fetch reports an
    // abort) so the test pins the "check signal.aborted FIRST" invariant even
    // if the rejection looks like a plausible retryable error.
    const ac = new AbortController();
    let hung = false;
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit) => {
      hung = true;
      await new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
      return new Response(JSON.stringify(assistantDone('never')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), ac.signal);
    await vi.waitFor(() => expect(hung).toBe(true));
    ac.abort();
    const outcome = await run;
    expect(outcome.exitReason).toBe('cancelled');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("unparseable Retry-After: 'banana' falls back to exponential backoff (no throw), then succeeds", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchTimes: number[] = [];
    const fetchImpl = vi.fn(async () => {
      fetchTimes.push(Date.now()); // fake Date.now under fake timers
      calls += 1;
      if (calls === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': 'banana' } });
      return new Response(JSON.stringify(assistantDone('ok')), { status: 200 });
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(20_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // Exponential fallback (2s base, jittered ±20%), NOT a 0ms sleep and NOT a thrown error.
    const gap = fetchTimes[1]! - fetchTimes[0]!;
    expect(gap).toBeGreaterThanOrEqual(1_600);
    expect(gap).toBeLessThanOrEqual(2_400);
  });

  it('job-signal abort during backoff resolves promptly as cancelled (does not wait out the sleep)', async () => {
    // Real timers on purpose: the guarantee under test is that a REAL abort
    // listener cuts a REAL sleep short; fake timers would fake away exactly
    // the behavior being verified.
    const ac = new AbortController();
    const fetchImpl = stubResponses([{ status: 500 }]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const run = adapter.run(ws(), job(), ac.signal);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const t0 = Date.now();
    ac.abort();
    const outcome = await run;
    const elapsed = Date.now() - t0;
    expect(outcome.exitReason).toBe('cancelled');
    expect(elapsed).toBeLessThan(2_000); // base backoff is 2s (jittered ±20%); the abort must cut it short
  });

  it('job-signal abort during a hung response BODY READ → cancelled promptly (never classified parse_error)', async () => {
    // Response whose body stream never closes: json() hangs until the job
    // signal aborts. Cancels must classify as cancelled BEFORE the parse_error
    // retry path (review MAJOR 1 / MINOR 6).
    const ac = new AbortController();
    const neverEndingBody = new ReadableStream<Uint8Array>({ start() {} }); // never enqueues, never closes
    const fetchImpl = vi.fn(async () => new Response(neverEndingBody, { status: 200 })) as unknown as typeof fetch;
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const run = adapter.run(ws(), job(), ac.signal);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    const t0 = Date.now();
    ac.abort();
    const outcome = await run;
    expect(outcome.exitReason).toBe('cancelled');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // zero retries after cancellation
  });

  it('job-signal abort during the FINAL attempt (retries exhausted) still ends cancelled, not endpoint_error', async () => {
    // CodeRabbit docs:101: on the last attempt the catch would otherwise take
    // the maybeRetry-false path to endpoint_error; the signal check must run
    // before that on EVERY catch, not just the mid-retry ones.
    // Determinism: backoff is 2/4/8s * (1 ± 20% Math.random jitter), so the
    // worst case is 14s * 1.2 = 16.8s — longer than the old 16s advance, which
    // made the 4th attempt not start (flaked CI 2026-11-01). Pin jitter to 1.0
    // (random = 0.5) so backoffs total exactly 14s, then advance fake time past it.
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const ac = new AbortController();
    let calls = 0;
    const fetchImpl = vi.fn(async (_url: unknown, init: RequestInit) => {
      calls += 1;
      if (calls < 4) return new Response('nope', { status: 500 });
      // Final attempt hangs in flight until its signal aborts.
      await new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
      throw new Error('unreachable');
    });
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: fetchImpl as unknown as typeof fetch });
    const run = adapter.run(ws(), job(), ac.signal);
    // Exhaust 3 attempts + fixed 14s of backoff, landing the final attempt
    // in flight, then cancel mid-flight.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fetchImpl).toHaveBeenCalledTimes(4); // final attempt in flight
    ac.abort();
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('cancelled');
    expect(fetchImpl).toHaveBeenCalledTimes(4); // no 5th attempt
  });

  it('retries a 200 with a choice missing `message` (shape_error), then succeeds', async () => {
    // `null` body and `choices:[{}]` previously threw past all classification
    // (null.choices TypeError / undefined pushed into messages) — review
    // cycle-2 MAJOR 1. Both must retry like any other bad 200. The sequence
    // covers both: shape-error body first, then literal `null`, then success.
    vi.useFakeTimers();
    const bodies: unknown[] = [
      { model: 'deepseek/deepseek-chat', choices: [{ finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
      null,
      assistantDone('recovered'),
    ];
    let i = 0;
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(bodies[Math.min(i++, bodies.length - 1)]), { status: 200 }),
    ) as unknown as typeof fetch;
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const run = adapter.run(ws(), job(), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await run;
    expect(outcome.exitReason).toBe('completed');
    expect(outcome.summary).toBe('recovered');
    expect(outcome.steps).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // shape-error + null body + success
  });
});

describe('HarnessAdapter extra system prompt', () => {
  /** Fetch stub that captures each request body and answers with a canned stop response. */
  function capturingFetch(captured: unknown[]): typeof fetch {
    return vi.fn(async (_url: unknown, init: unknown) => {
      captured.push(JSON.parse((init as RequestInit).body as string));
      return new Response(JSON.stringify(assistantDone('done')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
  }

  it('appends the extra system prompt to the built-in prompt exactly once per request', async () => {
    const captured: Array<{ messages: Array<{ role: string; content: string | null }> }> = [];
    const adapter = new HarnessAdapter({
      endpoint,
      extraSystemPrompt: 'Always run the test command.',
      fetchImpl: capturingFetch(captured),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.messages[0]).toEqual({
      role: 'system',
      content: SYSTEM_PROMPT + '\n\nAlways run the test command.',
    });
  });

  it('keeps the exact built-in system message when no extra prompt is configured', async () => {
    const captured: Array<{ messages: Array<{ role: string; content: string | null }> }> = [];
    const adapter = new HarnessAdapter({ endpoint, fetchImpl: capturingFetch(captured) });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(captured[0]!.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
  });

  it('sends the same system message on every request of a multi-step job', async () => {
    const captured: Array<{ messages: Array<{ role: string; content: string | null }> }> = [];
    let i = 0;
    const fetchImpl = vi.fn(async (_url: unknown, init: unknown) => {
      captured.push(JSON.parse((init as RequestInit).body as string));
      const body = i++ === 0 ? assistantToolCall('true') : assistantDone('done');
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const adapter = new HarnessAdapter({
      endpoint,
      extraSystemPrompt: 'HOUSE RULE',
      fetchImpl,
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(captured.length).toBeGreaterThanOrEqual(2);
    for (const body of captured) {
      expect(body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT + '\n\nHOUSE RULE' });
    }
  });
});

function assistantNamedToolCall(name: string, args: Record<string, unknown> = {}) {
  return {
    model: 'deepseek/deepseek-chat',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant', content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  };
}

describe('tool dispatch by name (D3)', () => {
  /** Two-turn stub: records every request body, answers responses in order. */
  function recordingFetch(responses: unknown[]): { fetchImpl: typeof fetch; seen: any[] } {
    const seen: any[] = [];
    let i = 0;
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      if (init?.body) seen.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(responses[Math.min(i++, responses.length - 1)]),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return { fetchImpl, seen };
  }

  const toolMsgIn = (body: any) => body.messages.find((m: any) => m.role === 'tool');

  it('flag OFF: the request tools array is exactly the run_shell singleton (invariant 5)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].tools).toHaveLength(1);
    expect(seen[0].tools[0].function.name).toBe('run_shell');
    expect(seen[0].tools[0].function.description).toBe('Run a shell command in the repository worktree and return its combined output.');
  });

  it('flag OFF: an unknown tool name answers `error: unknown tool <name>` and no shell runs (D3)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('deploy_to_prod'), assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('error: unknown tool deploy_to_prod');
  });

  it('flag OFF: a hallucinated get_guidance call answers the unknown-tool error too (no reader wired)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('error: unknown tool get_guidance');
  });

  it('flag ON: the tools array gains get_guidance after run_shell', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].tools.map((t: any) => t.function.name)).toEqual(['run_shell', 'get_guidance']);
  });

  it('flag ON: a changed snapshot returns the full render under the closing fence, plus its revision (D6)', async () => {
    const items = [{ text: 'prefer vitest mocks' }];
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 2, items, changed: true }),
    });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe(
      `Standing guidance (verbatim, from the dispatcher):\n- prefer vitest mocks\n${GUIDANCE_END_LINE}\n(revision 2)`,
    );
  });

  it('an unchanged snapshot (marker === revision) answers the one-line unchanged message (D6)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [{ text: 'g' }], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(toolMsgIn(seen[1]).content).toBe('standing guidance unchanged (revision 1).');
  });

  it('an EMPTY snapshot answers "no standing guidance." — empty wins over unchanged (D6)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(toolMsgIn(seen[1]).content).toBe('no standing guidance.');
  });

  it('get_guidance is EXEMPT from the ws.dir workspace guard (D3)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantNamedToolCall('get_guidance'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [{ text: 'g' }], changed: true }),
    });
    const noDir: Workspace = { jobId: 'j', dir: null };
    const outcome = await adapter.run(noDir, job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    // Not the workspace-guard error — the guidance render came back.
    expect(toolMsgIn(seen[1]).content).toContain('Standing guidance (verbatim, from the dispatcher):');
  });

  it('run_shell still dispatches by name on a flag-on node (byte-pure output, D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantToolCall('true'), assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    const outcome = await adapter.run(ws(), job(), new AbortController().signal);
    expect(outcome.exitReason).toBe('completed');
    expect(toolMsgIn(seen[1]).content).toBe('');
  });

  it('the flag-on system prompt gains exactly the polling sentence (D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].messages[0].role).toBe('system');
    expect(seen[0].messages[0].content).toContain(
      'call get_guidance when you enter a new area of the codebase or before resuming after a long shell loop',
    );
    expect(seen[0].messages[0].content).toContain('Each get_guidance read consumes a harness step and a full-context request');
    expect(seen[0].messages[0].content).toContain('The latest get_guidance result replaces all earlier standing guidance');
    expect(seen[0].messages[0].content).toContain('`no standing guidance.` means no guidance is in force');
  });

  it('the flag-off system prompt stays byte-identical to SYSTEM_PROMPT (invariant 5)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({ endpoint, fetchImpl });
    await adapter.run(ws(), job(), new AbortController().signal);
    expect(seen[0].messages[0].content).toBe(SYSTEM_PROMPT);
  });

  it('the get_guidance tool description says the read is NOT cheap and when to poll (D12)', async () => {
    const { fetchImpl, seen } = recordingFetch([assistantDone('done')]);
    const adapter = new HarnessAdapter({
      endpoint, fetchImpl, readGuidance: () => ({ revision: 1, items: [], changed: false }),
    });
    await adapter.run(ws(), job(), new AbortController().signal);
    const desc = seen[0].tools.find((t: any) => t.function.name === 'get_guidance').function.description;
    expect(desc).toContain('NOT cheap');
    expect(desc).toContain('new area of the codebase');
    expect(desc).toContain('long shell loop');
    expect(desc).toContain('The latest result replaces all earlier standing guidance');
    expect(desc).toContain('`no standing guidance.` means no guidance is in force');
    expect(desc).toContain('standing guidance unchanged (revision N).` result means what you last read still applies');
  });

  it('flag-dependent harness version constants are pinned (D8)', () => {
    expect(HARNESS_VERSION).toBe('deepseek-harness-0.1');
    expect(HARNESS_VERSION_WITH_GUIDANCE).toBe('deepseek-harness-0.2');
  });
});
