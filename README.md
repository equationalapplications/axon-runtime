[![npm version](https://img.shields.io/npm/v/axon-runtime)](https://www.npmjs.com/package/axon-runtime)
[![CI](https://img.shields.io/github/actions/workflow/status/equationalapplications/axon-runtime/ci.yml?branch=main)](https://github.com/equationalapplications/axon-runtime/actions/workflows/ci.yml)
[![npm downloads](https://img.shields.io/npm/dm/axon-runtime)](https://www.npmjs.com/package/axon-runtime)
[![Node.js](https://img.shields.io/node/v/axon-runtime)](https://www.npmjs.com/package/axon-runtime)
[![License](https://img.shields.io/github/license/equationalapplications/axon-runtime)](LICENSE)

# Axon Runtime

A distributed worker runtime for AI coding agents. A controller dispatches
goal-shaped jobs ("fix this test", "add this endpoint") to worker services on
other machines. Each worker runs its own tool-calling model loop inside a
disposable git worktree and returns a patch or a report, with telemetry and
cost accounting, under hard step, time, and spend limits.

Axon is how the [Equational Applications](https://equationalapplications.com)
agent fleet spreads spec-driven implementation work across spare laptops.
This repository is the generic runtime; machine inventory, tokens, and
network topology live in a separate private deployment repo.

**Status:** v0.1. Dispatch works end to end over SSH tunnels, with Linux and macOS
workers running under dedicated OS users. Windows onboarding and metrics-driven cross-node
placement are in progress.

## How it works

```
 controller                                     worker node (one per machine)
┌──────────────────────┐   SSH -L tunnel    ┌──────────────────────────────────┐
│ axon CLI             │ ─────────────────▶ │ Fastify service on 127.0.0.1     │
│  dispatch / status   │   bearer token     │  ├─ validate: contract, allowlist│
│  cancel / artifact   │                    │  │  size + spend ceilings        │
│                      │ ◀───────────────── │  ├─ JobPool: concurrency, cancel │
│ Ledger (SQLite)      │  result envelope   │  ├─ BudgetGuard: daily USD cap   │
│  per-node metrics    │  + telemetry       │  ├─ git mirror → worktree per job│
└──────────────────────┘                    │  ├─ Harness: model ⇄ run_shell   │
                                            │  └─ JobStore (SQLite), artifacts │
                                            └──────────────────────────────────┘
                                                      │
                                                      ▼
                                   any OpenAI-compatible /chat/completions endpoint
```

1. The controller sends a versioned **job request**: repo, ref, goal, optional
   context files, constraints (`max_harness_steps`, `timeout_seconds`,
   `max_spend_usd`), and the output it wants (`patch` or `report`).
2. The worker validates the job request with Zod, checks the repo allowlist
   and the node's ceilings, and admits it against the node's daily spend cap,
   or returns a typed rejection (`repo_not_allowlisted`, `queue_full`,
   `budget_exhausted`, …).
3. The worker checks the ref out into a fresh worktree from a shared bare
   mirror, then runs a tool loop against the configured model endpoint. The
   only tool is `run_shell`, scoped to the worktree — plus one read-only
   `get_guidance` tool when the node enables `mid_job_guidance` (below).
   While the job runs, the controller may also POST updated standing guidance
   to it — a second dispatcher→worker data flow over the same authenticated
   loopback service. Success means the update was **stored**, not that the
   model read it (the model may never read a stored update). The snapshot is
   in-memory: a push lost to a worker restart stays lost.
4. Every model step is written to a durable spend ledger before the job's
   cost checkpoint, so the daily cap never undercounts, even across crashes.
5. The job ends in an **envelope**: status, exit reason (`completed`,
   `step_cap`, `timeout`, `budget_exceeded`, `cancelled`, …), the diff (inline
   or as an artifact), and telemetry (tokens, cost estimate, duration, model,
   runtime and harness versions).
6. The controller records every dispatch and envelope in its own ledger.
   Routing stays explicit: every dispatch names its target node.

## Security model

- **Loopback only.** Workers bind to `127.0.0.1`; the only way in is an SSH
  port forward.
- **Bearer auth on every route** except `/healthz`, compared in constant time.
- **Allowlisted child environment.** The agent's shell sees only `PATH`, `HOME`,
  `LANG`, `LC_ALL`, `TZ`, and `TMPDIR`. `SSH_AUTH_SOCK` is excluded on
  purpose, so a job can't authenticate as the operator.
- **No push access.** Work comes back as a diff; the worker never pushes.
- **Secrets by reference.** Config files name environment variables
  (`bearer_token_env`, `api_key_env`); secrets never live in config.
- **Bounded input and output.** Goal, context, guidance (dispatch-time and
  mid-job updates alike — each update is a complete replacement under the
  same byte cap), and inline patch sizes are capped per node.
- **Crash recovery.** On startup, jobs left `running` are marked
  `interrupted`, orphaned worktrees are removed, and expired artifacts are
  purged.
- **OS containment is left to the deployment.** Run the worker as a
  dedicated, non-login OS user.

## Worker configuration

The worker reads a JSON deploy config (see `examples/node.json`). All
byte caps count UTF-8 bytes.

- **`repo_allowlist`** (required, at least one entry) — the repositories a
  job may name. An entry is an exact clone URL, compared as a string, or a
  prefix ending in `/*` that admits every repository directly under it:
  `https://github.com/your-org/*` allows `https://github.com/your-org/api.git`
  but not another owner, a nested path, or a name starting with `.` or `-`.
  A `*` anywhere else is a config error. A wildcard grants nothing by itself;
  the worker's git credentials still decide what it can clone.

One optional field customizes the worker's standing instructions:

- **`extra_system_prompt`** (optional string, ≤ 16,384 UTF-8 bytes,
  must not be empty or whitespace-only) — appended after the built-in
  worker system prompt. Use it for deployment-specific standing rules
  (output conventions, house rules, pointers to operator-provided tooling).
  The wording is never logged: startup prints only presence and byte
  count. Job submitters cannot set or override it — it is operator-owned
  and applies to every job on the node.

One boolean enables mid-job guidance:

- **`mid_job_guidance`** (optional boolean, default `false`) — when `true`,
  the node registers `POST /jobs/:id/guidance`, the harness gains one
  read-only `get_guidance` tool, and the envelope reports harness version
  `deepseek-harness-0.2` (jobs on a flag-off node keep `0.1` byte for byte).
  Each push is a complete replacement of the job's standing guidance under
  the node's `max_guidance_bytes`. An empty list `[]` clears the guidance.

## Quick start

Requires Node.js 22+ and git.

`better-sqlite3`'s implicit `node-gyp` install step is approved in
`package.json` (`allowScripts`), which npm 11.19+ consults before running
dependency install scripts (older npm runs them regardless). The step is a
no-op wherever `better-sqlite3` ships a prebuilt binary (macOS, Linux glibc and
musl, Windows) and compiles SQLite where it does not (Android/Termux). On
Windows a clean install can still invoke `node-gyp rebuild` before the prebuilt
check (better-sqlite3#1516), so Windows consumers need Python and the MSVC build
tools until npm honors `gypfile: false` on clean installs (npm/cli#9837). npm reads
`allowScripts` only from the project you install into, so if you depend on
`axon-runtime`, add the entry to your own `package.json` before installing:
`npm pkg set allowScripts.better-sqlite3=true --json`.

```bash
npm ci
npm run build

# Worker
export AXON_NODE_TOKEN=$(openssl rand -hex 32)
export AXON_ENDPOINT_KEY=sk-...          # key for the endpoint in node.json
node dist/worker.js examples/node.json   # listens on 127.0.0.1:8787 (AXON_PORT)

# Controller: forward a local port to the worker
ssh -N -L 18787:127.0.0.1:8787 worker-host &
export AXON_TOKEN_NODE_01=$AXON_NODE_TOKEN
export AXON_NODES=examples/nodes.json AXON_LEDGER=./ledger.db

echo "Make the failing date test pass" > goal.md
npx axon dispatch --node node-01 --repo git@github.com:your-org/your-repo.git \
  --goal-file goal.md --wait
npx axon status   --job <job_id>
npx axon artifact --job <job_id> -o patch.diff
npx axon metrics  --node node-01
```

Update standing guidance on a running job (flag-on nodes; the update is
**stored**, not guaranteed read). Dispatch WITHOUT `--wait` first — it prints
the `job_id` you push to, and the job must still be running:

```bash
echo '[{"text": "focus on the auth module first"}]' > guidance.json
npx axon update-guidance --job <job_id> --guidance-file guidance.json
npx axon update-guidance --job <job_id> --clear   # withdraw it entirely
```

`--guidance-file` and `--clear` are mutually exclusive. Each push is a complete
replacement of the job's standing guidance under the node's
`max_guidance_bytes`.

Set `AXON_EXECUTOR=fake` on a worker to exercise the whole pipeline without
calling a model.

### Android (Termux)

To run an Axon worker on a dedicated Android device via Termux:

1. **Install toolchain:** `pkg update && pkg install nodejs-lts git openssh python clang make -y`
   (`python`, `clang`, and `make` let `npm ci` compile `better-sqlite3`, which
   has no prebuilt binary for Android).
2. **Prevent process kills:** Run `termux-wake-lock`, disable battery
   optimization for Termux, and bypass Android's Phantom Process Killer via ADB
   (`adb shell device_config put activity_manager max_phantom_processes 2147483647`).
3. **Use internal storage:** Keep git repos and worktrees inside the Termux home
   (`~`) to avoid Android FUSE/scoped-storage symlink issues.
4. **SSH tunneling:** Start `sshd` on Termux (default port **8022**) and forward
   loopback from the controller:
   `ssh -N -L 18787:127.0.0.1:8787 -p 8022 user@android-ip`

## Worker API

| Method | Path | Purpose |
|---|---|---|
| GET | `/healthz` | Liveness (no auth) |
| GET | `/nodeinfo` | Node ID, runtime and contract versions, capacity |
| POST | `/jobs` | Submit a job (idempotent on `job_id`) |
| GET | `/jobs/:id` | Current status or final envelope |
| POST | `/jobs/:id/cancel` | Cancel a running job |
| POST | `/jobs/:id/guidance` | Push updated standing guidance to a running job (flag-on nodes; 400/409/202 contract — invalid JSON, missing content-type, or oversized bodies are answered by Fastify at the transport layer: 400/415/413) |
| GET | `/jobs/:id/artifact?id=` | Fetch an artifact such as `patch.diff` |

On `POST /jobs/:id/guidance`, a `409` covers both a job that never existed and one that already settled — use `GET /jobs/:id` to tell them apart.

The contract lives in [`src/contract/schema.ts`](src/contract/schema.ts)
(`CONTRACT_VERSION = 3`).

## Standing guidance (contract v3)

A dispatcher may attach optional **standing guidance** to a job — up to 16
items of `{ label?, text }` — which the worker injects verbatim into the
agent prompt between the goal and the context files, fenced by a closing
delimiter so the model can see where it ends:

```
Standing guidance (verbatim, from the dispatcher):
- [tests] Always run npx vitest before finishing.
- Keep diffs small.
=== End of standing guidance ===
```

Rules (enforced by the worker validator and by the client's
`--guidance-file` pre-flight):

- `label` is optional, non-empty, single-line (no `]` — it would forge the
  rendered heading's end); `text` is non-empty, not whitespace-only, and may
  span multiple lines (rendered byte-for-byte).
- No text line may begin with `- ` (it would forge an item boundary).
- No text may contain the closing-delimiter line
  `=== End of standing guidance ===`.
- Raw label + text bytes must total at most the node's `max_guidance_bytes`
  (default `3072`); violations are rejected as `limit_exceeded`.

```bash
axon dispatch --node n1 --repo … --goal-file goal.md --guidance-file guidance.json
```

### Lockstep upgrade order

`CONTRACT_VERSION` bumps are not backward compatible. Upgrade in order:
**drain running jobs, then upgrade workers, then upgrade the controller**
(dispatcher). Before dispatching, check each node's version via
`GET /nodeinfo` (`contract_version` field) and hold dispatch to any node
that still runs the older contract. What a mismatch looks like at
runtime: `dispatch` to an old worker returns a `contract_unsupported`
rejection (printed, exit 1); `status`/`wait` against an out-of-date
node's terminal envelope fails fast with a typed `ContractMismatchError`
naming both versions. Note the drain-first order is the real guard for
the bump itself — the old client predates the fail-fast error. During a
lagging-worker window, `contract_unsupported` rejections still leave a
`dispatched` row in the ledger (the row is written before the rejection
check) — expected, not a bug. One caveat when retrying a rejected job
over raw HTTP with the SAME job_id after upgrading a worker: the worker
already stores a `rejected` row under that id and will answer
`accepted` without running anything. Mint a fresh job_id for retries
(the CLI does this automatically on every dispatch).

## Development

```bash
npm test            # unit + in-process integration tests
npm run typecheck
AXON_SSH=1 npm test   # also runs the real SSH tunnel round trip (needs key-based `ssh localhost`)
AXON_LIVE=1 npm test  # also calls a real model endpoint
```

Cost figures are estimates from fixed per-token rates in
`src/harness/adapter.ts`. Treat them as budget guards, not billing.

## Roadmap

Planned work, ordered by gates, is in [docs/ROADMAP.md](docs/ROADMAP.md).

## License

MIT © Equational Applications LLC
