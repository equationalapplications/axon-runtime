import { execa } from 'execa';
import { childEnv } from './child-env.js';
import { DEFAULT_MAX_RETRIES, DEFAULT_REQUEST_TIMEOUT_MS, type DeployConfig } from '../config/deploy.js';
import type { ExitReason, JobRequest } from '../contract/schema.js';
import { renderGuidance } from '../contract/guidance.js';
import type { Workspace } from '../executor/types.js';
import type { GuidanceRead } from '../contract/guidance.js';

export const HARNESS_VERSION = 'deepseek-harness-0.1';
/** Selected executor-side from cfg.midJobGuidance — the adapter never sees the deploy config (spec D8). */
export const HARNESS_VERSION_WITH_GUIDANCE = 'deepseek-harness-0.2';

/** USD per 1M tokens. Estimates only — see the spec's trust boundary note. */
const RATE_IN_PER_MTOK = 0.14;
const RATE_OUT_PER_MTOK = 0.28;

export interface HarnessOutcome {
  summary: string;
  exitReason: ExitReason;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  modelId: string;
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

const RUN_SHELL_TOOL = {
  type: 'function',
  function: {
    name: 'run_shell',
    description: 'Run a shell command in the repository worktree and return its combined output.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
} as const;

/** Flag-on only. Per spec D12: says when to poll and that a read is NOT cheap. */
const GET_GUIDANCE_TOOL = {
  type: 'function',
  function: {
    name: 'get_guidance',
    description:
      'Read the current standing guidance from the dispatcher. This read is NOT cheap: ' +
      'each assistant turn that calls it consumes one harness step and a full-context request. Poll it when you enter ' +
      'a new area of the codebase, or before resuming after a long shell loop, to check for updated standing guidance. ' +
      'The latest result replaces all earlier standing guidance, including any guidance block in your task prompt; ' +
      'a `standing guidance unchanged (revision N).` result means the guidance you already have still applies; ' +
      '`no standing guidance.` means no guidance is in force — any earlier guidance is withdrawn.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
} as const;

/** Flag-off nodes keep the singleton byte-for-byte (invariant 5). */
const TOOLS = [RUN_SHELL_TOOL];

interface ChatCompletionBody {
  model?: string;
  choices: { finish_reason: string; message: ChatMessage }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** "All 5xx" per spec, plus the explicit transient 4xx trio. */
export const isRetryableStatus = (status: number): boolean =>
  (status >= 500 && status <= 599) || status === 408 || status === 429 || status === 499;
/** Test-facing injection point: the exponential backoff base (2/4/8s schedule). */
export const BASE_BACKOFF_MS = 2_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Parse a Retry-After header (seconds or HTTP-date); null when absent/unparseable/past/negative. */
function parseRetryAfter(header: string | null | undefined, now: number): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const ms = Number(trimmed) * 1_000;
    return ms > 0 ? ms : null;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  const ms = date - now;
  return ms > 0 ? ms : null;
}

/** Built-in worker system prompt. Deployments may append via DeployConfig.extraSystemPrompt. */
export const SYSTEM_PROMPT = [
  'You are an Axon subagent working inside a disposable git worktree.',
  'Make the requested change by running shell commands with the run_shell tool.',
  'You have no push access; your work is returned as a diff of the worktree.',
  'When the task is complete, reply with a short summary and stop calling tools.',
].join(' ');

export class HarnessAdapter {
  private readonly endpoint: DeployConfig['endpoint'];
  private readonly fetchImpl: typeof fetch;
  private readonly onStep?: (step: number, costUsd: number) => void;
  private readonly requestTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly systemContent: string;
  private readonly readGuidance?: () => GuidanceRead;
  private readonly tools: Array<typeof RUN_SHELL_TOOL | typeof GET_GUIDANCE_TOOL>;

  constructor(opts: {
    endpoint: DeployConfig['endpoint'];
    extraSystemPrompt?: string;
    fetchImpl?: typeof fetch;
    onStep?: (step: number, costUsd: number) => void;
    /** Test-facing: shrinks the exponential backoff schedule so real-timer tests stay fast. */
    baseBackoffMs?: number;
    /** Present only when mid_job_guidance is enabled; its presence adds the tool + prompt sentence. */
    readGuidance?: () => GuidanceRead;
  }) {
    this.endpoint = opts.endpoint;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onStep = opts.onStep;
    this.requestTimeoutMs = opts.endpoint.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxRetries = opts.endpoint.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseBackoffMs = opts.baseBackoffMs ?? BASE_BACKOFF_MS;
    // Built once per adapter; the composed system message still rides in
    // every request body like the rest of `messages` (code hygiene, not a
    // token saving — see the system-prompt extension spec §Design).
    this.readGuidance = opts.readGuidance;
    this.tools = opts.readGuidance ? [...TOOLS, GET_GUIDANCE_TOOL] : TOOLS;
    const guidanceSentence = opts.readGuidance
      ? ' Standing guidance may be updated while you work: call get_guidance when you enter a new area ' +
        'of the codebase or before resuming after a long shell loop. Each assistant turn that calls ' +
        'get_guidance consumes one harness step and a full-context request, so do not poll gratuitously. The latest get_guidance result ' +
        'replaces all earlier standing guidance, including the guidance block in your task prompt; ' +
        'a `standing guidance unchanged (revision N).` result means the guidance you already have still applies; ' +
        '`no standing guidance.` means no guidance is in force — any earlier guidance is withdrawn.'
      : '';
    this.systemContent = opts.extraSystemPrompt
      ? `${SYSTEM_PROMPT}${guidanceSentence}\n\n${opts.extraSystemPrompt}`
      : `${SYSTEM_PROMPT}${guidanceSentence}`;
  }

  async run(ws: Workspace, job: JobRequest, signal: AbortSignal): Promise<HarnessOutcome> {
    const messages: ChatMessage[] = [
      { role: 'system', content: this.systemContent },
      { role: 'user', content: this.userPrompt(job) },
    ];

    let steps = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let modelId = this.endpoint.model;
    let summary = '';

    const cost = () => (tokensIn / 1e6) * RATE_IN_PER_MTOK + (tokensOut / 1e6) * RATE_OUT_PER_MTOK;
    const outcome = (exitReason: ExitReason): HarnessOutcome => ({
      summary, exitReason, steps, tokensIn, tokensOut, costUsd: cost(), modelId,
    });

    while (steps < job.constraints.max_harness_steps) {
      if (signal.aborted) return outcome('cancelled');

      // Attempt loop (spec §Design.2): retried attempts live INSIDE the step —
      // `steps += 1` and `onStep` fire only for a step that produces an
      // assistant message, so retries never inflate step counts or cost.
      let body: ChatCompletionBody | undefined;
      let attempts = 0;
      for (;;) {
        const started = Date.now();
        let response: Response;
        try {
          response = await this.fetchImpl(`${this.endpoint.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${this.endpoint.apiKey}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model: this.endpoint.model, messages, tools: this.tools }),
            // Job signal stays authoritative via AbortSignal.any: cancellation
            // and the pool wall-clock cut into a hung request immediately.
            signal: AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]),
          });
        } catch (err) {
          // Order is load-bearing (spec): job-signal abort FIRST → cancelled,
          // zero retries. Parent cancellation must never trigger retries.
          if (signal.aborted) return outcome('cancelled');
          // Classify honestly: AbortSignal.timeout rejects with TimeoutError;
          // everything else is a network-level failure (DNS, reset, …).
          const failureClass = (err as Error)?.name === 'TimeoutError' ? 'timeout_request' : 'network_error';
          if (!this.maybeRetry(failureClass, '-', attempts, started)) return outcome('endpoint_error');
          await this.backoffSleep(attempts, signal, undefined);
          if (signal.aborted) return outcome('cancelled');
          attempts += 1;
          continue;
        }

        if (!response.ok) {
          const status = response.status;
          // "All 5xx" per spec — range check, not a hand-listed set (Cloudflare
          // 520-527 and 529 are exactly the transient gateways worth surviving).
          // Body cleanup note: json()-locked/consumed streams cannot be
          // cancelled manually; unread bodies are cancelled explicitly on each
          // abandon path below.
          if (isRetryableStatus(status)) {
            const retrying = this.maybeRetry('http_error', String(status), attempts, started);
            if (!retrying) {
              await response.body?.cancel().catch(() => {});
              return outcome('endpoint_error');
            }
            // Unread error body: release the socket now (the fetch signal would
            // otherwise hold it until the 10-min timeout or GC).
            await response.body?.cancel().catch(() => {});
            await this.backoffSleep(attempts, signal, response.headers.get('retry-after'));
            if (signal.aborted) return outcome('cancelled');
            attempts += 1;
            continue;
          }
          // Non-retryable 4xx (401/403/400/404/422…): fail fast, reusing the
          // shared log format so attempts parse uniformly in the worker log.
          this.logFailedAttempt('http_error', String(status), attempts, started);
          await response.body?.cancel().catch(() => {});
          return outcome('endpoint_error');
        }

        // Guard response.json() + choices[0]: a 200 with a malformed/truncated
        // body previously threw past all classification. Now retryable like 5xx.
        // The json() read races the job signal so cancellation cuts a hung body
        // read promptly even when the fetch implementation doesn't propagate
        // the signal into the body stream.
        // Late-abort gap: an abort between fetch resolving and the listener
        // below attaching would never fire — check before racing.
        if (signal.aborted) return outcome('cancelled');
        let parsed: unknown;
        let onAbort: () => void;
        const abortPromise = new Promise<never>((_, reject) => {
          onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
          signal.addEventListener('abort', onAbort, { once: true });
        });
        try {
          parsed = await Promise.race([response.json(), abortPromise]);
        } catch (err) {
          // Order is load-bearing: a cancel/timeout landing mid-body-read must
          // classify as cancelled FIRST, never as parse_error. (Body cleanup on
          // the cancelled return is owned by the fetch signal.)
          if (signal.aborted) return outcome('cancelled');
          const failureClass =
            (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError'
              ? 'timeout_request'
              : 'parse_error';
          if (!this.maybeRetry(failureClass, '200', attempts, started)) return outcome('endpoint_error');
          await this.backoffSleep(attempts, signal, undefined);
          if (signal.aborted) return outcome('cancelled');
          attempts += 1;
          continue;
        } finally {
          signal.removeEventListener('abort', onAbort!);
        }
        // Shape check BEFORE use: `null` is valid JSON and a choice without a
        // `message` would push undefined into the conversation and throw later
        // (review cycle-2 MAJOR 1). Both retry like any other bad 200.
        const candidate = parsed as ChatCompletionBody | null;
        if (!candidate?.choices?.[0]?.message) {
          if (!this.maybeRetry('shape_error', '200', attempts, started)) return outcome('endpoint_error');
          await this.backoffSleep(attempts, signal, undefined);
          if (signal.aborted) return outcome('cancelled');
          attempts += 1;
          continue;
        }
        body = candidate;
        if (!body.choices?.[0]) {
          if (!this.maybeRetry('empty_choices', '200', attempts, started)) return outcome('endpoint_error');
          await this.backoffSleep(attempts, signal, undefined);
          if (signal.aborted) return outcome('cancelled');
          attempts += 1;
          continue;
        }
        break;
      }

      steps += 1;
      const choice = body!.choices[0]!;
      modelId = body!.model ?? modelId;
      tokensIn += body!.usage?.prompt_tokens ?? 0;
      tokensOut += body!.usage?.completion_tokens ?? 0;
      this.onStep?.(steps, cost());
      messages.push(choice.message);

      const calls = choice.message.tool_calls ?? [];
      if (calls.length === 0) {
        summary = choice.message.content ?? '';
        return outcome('completed');
      }

      for (const call of calls) {
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: await this.runTool(ws, call.function.name, call.function.arguments),
        });
      }

      if (signal.aborted) return outcome('cancelled');
    }

    return outcome('step_cap');
  }

  private userPrompt(job: JobRequest): string {
    const context = job.context
      .map((f) => `--- ${f.path} ---\n${f.content}`)
      .join('\n\n');
    let prompt = job.goal;
    const guidance = renderGuidance(job.guidance);
    if (guidance) prompt += `\n\n${guidance}`;
    if (context) prompt += `\n\nContext files:\n${context}`;
    return prompt;
  }

  /**
   * Decide whether another attempt may run. Logs the failed attempt and
   * returns false (fail fast → endpoint_error) when the retry budget is spent.
   */
  private maybeRetry(failureClass: string, status: string, attempts: number, started: number): boolean {
    this.logFailedAttempt(failureClass, status, attempts, started);
    return attempts < this.maxRetries;
  }

  /** Single log format for failed attempts (worker-log channel). */
  private logFailedAttempt(failureClass: string, status: string, attempts: number, started: number): void {
    console.warn(
      `attempt ${attempts + 1}/${this.maxRetries + 1} failed: ${failureClass} status=${status} elapsed_ms=${Date.now() - started}`,
    );
  }

  /**
   * Sleep between attempts: Retry-After when parseable (clamped ≤ 60s),
   * otherwise exponential 2/4/8s jittered ±20%. Aborts immediately on the
   * job signal; unparseable/past/negative Retry-After falls back to the
   * exponential schedule — never throws, never sleeps 0 ms.
   */
  private async backoffSleep(attempts: number, signal: AbortSignal, retryAfter?: string | null): Promise<void> {
    if (signal.aborted) return; // pre-aborted: never sleep
    const jitter = 1 + (Math.random() * 0.4 - 0.2); // ±20%
    const exponential = this.baseBackoffMs * 2 ** attempts * jitter;
    const parsed = parseRetryAfter(retryAfter, Date.now());
    const ms = parsed !== null ? Math.min(parsed, MAX_RETRY_AFTER_MS) : Math.max(1, exponential);
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      // Remove the listener on the normal-timer path too — the job signal lives
      // for the whole job, so `once` alone would let listeners pile up across
      // steps (Node MaxListenersExceededWarning past 10 retries).
      const onTimer = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      timer = setTimeout(onTimer, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Dispatch BY NAME in both flag states (spec D3): run_shell keeps the shell
   * path; get_guidance reads worker-local memory in-process and never touches
   * the job shell or the ws.dir workspace guard; any other name — in either
   * flag state — never reaches execa.
   */
  private async runTool(ws: Workspace, name: string, rawArgs: string): Promise<string> {
    if (name === 'run_shell') return this.runShell(ws, rawArgs);
    if (name === 'get_guidance' && this.readGuidance) return this.getGuidance();
    return `error: unknown tool ${name}`;
  }

  /** Empty snapshot wins over the unchanged rule; unchanged re-reads cost one line (spec D5/D6). */
  private getGuidance(): string {
    const snap = this.readGuidance!();
    if (snap.items.length === 0) return 'no standing guidance.';
    if (!snap.changed) return `standing guidance unchanged (revision ${snap.revision}).`;
    return `${renderGuidance(snap.items)}\n(revision ${snap.revision})`;
  }

  private async runShell(ws: Workspace, rawArgs: string): Promise<string> {
    if (!ws.dir) return 'error: this job has no workspace';
    let command: string;
    try {
      command = (JSON.parse(rawArgs) as { command: string }).command;
    } catch {
      return 'error: tool arguments were not valid JSON';
    }
    try {
      const { stdout, stderr } = await execa(command, {
        cwd: ws.dir,
        shell: true,
        timeout: 120_000,
        reject: false,
        all: false,
        // Spec §7 / C2: the job's shell gets an allowlisted environment, never
        // the worker's. extendEnv: false is the load-bearing part — without it
        // execa merges process.env back in and the scrub is a no-op.
        env: childEnv(process.env),
        extendEnv: false,
      });
      return `${stdout}\n${stderr}`.trim().slice(0, 16_000);
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
  }
}
