# @inixiative/agent-session

> One of the [inixiative](https://www.inixiative.com) building blocks. Stop rediscovering what you need to build. See [all the projects](https://github.com/inixiative).

**Persistent, streaming TypeScript session adapters for coding-agent CLIs (Claude Code, Codex, Muse Code, Claude Agent SDK, and Agent Client Protocol for Antigravity and Gemini CLI) behind one `HarnessSession` interface.**

One-shot CLI calls (`claude -p`, `codex exec`) restart the runtime on every turn, discard structured tool and usage frames, and cannot intercept approvals or steer an in-flight turn. `@inixiative/agent-session` keeps one long-lived process per session, streams classified events, records pre-write turn admissions, and lets hosts switch transports by changing a config key. MIT licensed.

[Full technical reference](./docs/REFERENCE.md) | [Host-restart keeper protocol](./docs/session-snapshot.md)

## Five transports behind one contract

Every transport implements `HarnessSession` (`start`, `send`, `fork`, `interrupt`, `push`, `kill`, `onEvent`, `onBeforeSend`, `artifact`) plus optional capability-gated methods (`onToolRequest`, `interruptNative`, `readLimits`, `stopTask`, `inspectAttempt`). Callers branch on `TRANSPORTS[kind].capabilities` rather than transport names:

| Transport | Adapter class | Verified | Key capabilities |
| --- | --- | --- | --- |
| `claude-cli` | `ClaudeCodeSession` | live | Resume, fork, steer, two-stage tool gate, limits stream + poll, `textOnly`, images, primed decisions, host-restart keeper. |
| `codex-app-server` | `CodexAppServerSession` | live | Resume, steer, `permission` gate, limits stream + poll, `textOnly`, images, primed fork. |
| `muse-serve` | `MuseSession` | live | Resume, fork, steer, explicit `musePermissions` gate, `onUserInput`, limits stream + poll, images. |
| `claude-agent-sdk` | `ClaudeAgentSdkSession` | live | Caller-supplied `query()`, resume, fork, `permission` gate, limits stream, `textOnly`, images. |
| `acp` | `AcpSession` | controlled | ACP v1 stdio (`agyAcpLaunch`, `geminiCliAcpLaunch`), resume, steer, `permission` gate, images. |

A sixth descriptor, `api` (`ApiSession`), is a typed stub that requires `allowApiBilling: true` and throws `TransportUnavailableError`; subscription transports never fall back to metered APIs. See the [full capability matrix](./docs/REFERENCE.md#transports-and-capabilities) in `docs/REFERENCE.md`.

## Install

```bash
bun add @inixiative/agent-session
```

Requires **Bun `>= 1.4.4`** (uses `Bun.spawn`, Bun's pseudo-terminal for headless sign-in, and `node:*` built-ins) plus whichever agent CLI binary you drive (`claude`, `codex`, `muse`, `agy`, or `gemini`).

**Dependencies:** Four direct runtime dependencies install automatically: `@inixiative/json-rules` (`^4.15.1`), `@inixiative/secret-scratch` (`^0.1.0`), `@muse-code/sdk` (`1.5.5`), and `zod` (`4.6.7`). There are zero peer dependencies; `ClaudeAgentSdkSession` takes `@anthropic-ai/claude-agent-sdk`'s `query` function from the caller.

## One call for any agent

Hand `createAgentSession` a lent subscription login and it runs that provider's agent. Nothing in the call says which one:

```ts
import { createAgentSession, toolCallOf } from '@inixiative/agent-session';

const session = createAgentSession({ login, home, cwd, model, effort, instructions });
session.onEvent((event) => {
  const call = toolCallOf(event); // { kind: 'command', command: 'bun test' }, from any of them
});
```

Claude, Codex and Gemini work today. The provider's own web search is off unless you pass `webSearch: true`, and apps the account's owner linked to it are never reachable. How each one signs in and what it may reach is in [the reference](./docs/REFERENCE.md#one-way-to-run-any-agent).

## Persistent sessions and typed recovery

Start one subprocess, send multiple turns over stdin, inspect the normalized `SessionEvent` stream, and handle missing native histories or retired models with typed helpers:

```ts
import {
  ClaudeCodeSession,
  nativeBindingMissing,
  nativeModelMissing,
} from '@inixiative/agent-session';

const session = new ClaudeCodeSession({
  cwd: '/workspaces/billing-api',
  model: 'sonnet',
  permissionMode: 'bypassPermissions',
});
await session.start();

try {
  const turn = await session.send('Add idempotency key validation to POST /charges');
  console.log(turn.content);
  console.log(turn.tokens); // { input, output, cacheRead?, cacheWrite?, thinking? }
  for (const event of turn.events) {
    if (event.kind === 'tool_use') console.log('tool:', event.toolName);
  }
} catch (error) {
  const missingSession = nativeBindingMissing(error);
  if (missingSession) console.log('start fresh; missing id:', missingSession.binding);
  const retiredModel = nativeModelMissing(error);
  if (retiredModel) console.log('switch model; missing:', retiredModel.model);
} finally {
  session.kill();
}
```

- **Normalized events:** Every adapter emits the same `SessionEventKind` values (`text`, `text_delta`, `thinking`, `tool_use`, `tool_result`, `usage`, `rate_limit`, `result`, `error`, `session_start`, `session_end`, `session_compact`, `native_status`, `subagent`, `task`).
- **Pre-write admissions:** `send(text, { onAdmission, images, timeout })` records a `SessionAttempt` before writing to stdin and attaches images (`image/png`, `image/jpeg`, `image/gif`, `image/webp` base64) where `capabilities.images` is true.
- **Typed recovery:** `nativeBindingMissing(error)` detects missing Claude transcripts, Codex rollouts, Muse sessions, or ACP sessions (`NativeBindingMissingError`) with zero model work run. `nativeModelMissing(error)` detects retired or unknown model IDs (`NativeModelMissingError`).
- **Subscription isolation:** `claude-cli`, `claude-agent-sdk`, `codex-app-server`, and `muse-serve` strip competing metered API keys from the child environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `MUSE_COMPETING_ENV`). ACP sessions strip them when built with `agyAcpLaunch` or `geminiCliAcpLaunch` (`AGY_COMPETING_ENV`, `GEMINI_CLI_COMPETING_ENV`); a hand-built `AcpSessionConfig` strips only what its `stripEnv` lists.

### Selecting transports and launching ACP agents

Use `createSession` with `TRANSPORTS` capability checks, or use `agyAcpLaunch` and `geminiCliAcpLaunch` to build `AcpSessionConfig` values for Antigravity (`agy acp --stdio`) and Gemini CLI (`gemini --acp`):

```ts
import {
  agyAcpLaunch,
  createSession,
  geminiCliAcpLaunch,
  TRANSPORTS,
} from '@inixiative/agent-session';

if (TRANSPORTS['codex-app-server'].capabilities.push === 'steer') {
  const codex = createSession('codex-app-server', {
    cwd: '/workspaces/billing-api',
    model: 'gpt-6-luna',
    env: { CODEX_HOME: '/profiles/work-primary' },
  });
  await codex.start();
  codex.kill();
}

const antigravity = createSession(
  'acp',
  agyAcpLaunch({ cwd: '/workspaces/billing-api', model: 'gemini-4-neon', permissionMode: 'default' }),
);
const geminiCli = createSession(
  'acp',
  geminiCliAcpLaunch({ cwd: '/workspaces/billing-api', permissionMode: 'plan', skipTrust: true }),
);
```

- **`agyAcpLaunch`:** Launches `agy acp --stdio`, disables CLI auto-update, drops inherited Crashpad pipes, and strips `AGY_COMPETING_ENV` when `billing` is `'subscription'` (default).
- **`geminiCliAcpLaunch`:** Launches `gemini --acp`, maps `HostPermissionMode` to `--approval-mode`, and strips `GEMINI_CLI_COMPETING_ENV` by default.

## Tool gates, pre-send hooks, and mid-turn steering

Register `onBeforeSend` hooks to rewrite outgoing prompts in order, `onToolRequest` gates to approve, deny, rewrite, or annotate tool calls, and `push` to steer an owned in-flight turn:

```ts
import { ClaudeCodeSession, type ToolDecision } from '@inixiative/agent-session';

const session = new ClaudeCodeSession({
  cwd: '/workspaces/billing-api',
  permissionMode: 'default',
  toolGate: true,
});

session.onBeforeSend((message) => `[branch: main]\n${message}`);

session.onToolRequest((request): ToolDecision => {
  if (request.stage === 'pre-use' && request.toolName === 'Bash') {
    const command = String(request.toolInput.command ?? '');
    if (command.includes('rm -rf')) {
      return { behavior: 'deny', message: 'Destructive delete blocked' };
    }
    return { behavior: 'allow', context: 'Run bun test after shell edits.' };
  }
  return { behavior: 'allow' };
});

await session.start();
const pending = session.send('Refactor charge retries and run the test suite');
const outcome = await session.push({ kind: 'note', text: 'Cap retry backoff at 30s.' });
console.log(outcome.outcome); // 'steered' | 'unknown' | 'ignored'
await pending;
session.kill();
```

- **Two gate stages:** On Claude (`toolGate: true`), `pre-use` fires before every tool call in every mode (including `bypassPermissions`); a deny blocks the call, and an allow may attach `updatedInput` or `context` (`additionalContext`). `permission` fires when the runtime's permission mode asks for approval (Claude, Codex with `codexPermissions(mode)`, Muse with `musePermissions(mode)`, ACP). Gates compose in order; the first deny or thrown error denies.
- **Mid-turn steering:** `push` injects follow-up text into the active turn without opening a second turn (`priority: "next"` on Claude, `turn/steer` on Codex and Muse, concurrent `session/prompt` on steering-capable ACP agents). When no owned turn is running, it returns `{ outcome: 'ignored', reason }` without throwing.
- **Subagents and background tasks:** Subagent frames (`kind: 'subagent'`) and background task frames (`kind: 'task'`, including Claude wake turns and Muse autonomous runs) emit on `onEvent` with `unattributedReason: 'subagent' | 'task'` so they stay out of any turn's `result.content` and `result.events`. Stop a Claude background task with `stopTask(taskId)`. See [Subagents and background tasks](./docs/REFERENCE.md#subagents-and-background-tasks).

## Warm text-only decision sessions

For classifiers, routers, and evaluators that run repeatedly over stable instructions and context, `PrimedSessions` implementations enforce tool-free execution and reuse warm processes and prompt caches across cycles:

```ts
import {
  ClaudePrimedSessions,
  CodexPrimedSessions,
  GeminiPrimedSessions,
} from '@inixiative/agent-session';
import { linkCodexLogin } from '@inixiative/agent-session/sign-in';

linkCodexLogin('/var/run/decisions/codex-home', '/profiles/work-primary');

const codexDecisions = new CodexPrimedSessions({
  model: 'gpt-6-luna',
  effort: 'low',
  cwd: '/var/run/decisions/codex-work',
  env: { CODEX_HOME: '/var/run/decisions/codex-home' },
});

const verdict = await codexDecisions.decide(
  {
    key: 'billing-api:review-gate',
    instructions: 'Reply PASS or FAIL with one short reason.',
    context: 'Rule: every POST /charges handler validates Idempotency-Key.',
  },
  { input: 'Diff: added Idempotency-Key check in src/routes/charges.ts' },
);
console.log(verdict.prime, verdict.content); // 'cold' until the key's background prime lands, then 'warm'
await codexDecisions.close();

// Same PrimedSessions contract on Claude (1 h system-prompt cache) and Gemini (warm `agy acp`):
const claudeDecisions = new ClaudePrimedSessions({ model: 'haiku', cwd: '/var/run/decisions/claude-work' });
const geminiDecisions = new GeminiPrimedSessions({
  model: 'gemini-4-hydrogen',
  cwd: '/var/run/decisions/gemini-work', // private directory outside any git checkout
});
await Promise.all([claudeDecisions.close(), geminiDecisions.close()]);
```

- **`CodexPrimedSessions`:** Hosts every key as a persisted thread on one `codex app-server` process and forks it ephemerally per decision. Prepare a private `CODEX_HOME` with `linkCodexLogin` so Codex refreshes `auth.json` in place without loading user `AGENTS.md` files or MCP servers.
- **`ClaudePrimedSessions`:** Puts instructions and standing context in the appended system prompt (cached 1 hour via `CLAUDE_DECISION_CACHE_ENV`, per-cycle input cached 5 minutes) and keeps a pre-spawned spare session per key.
- **`GeminiPrimedSessions`:** Runs each decision on its own copy (`session/fork` -> `session/prompt` -> `session/close`) of one configured session that is never asked anything, inside one warm `agy acp --stdio` process with a private `tools: []` agent file placed ahead of the per-session metadata so static prefixes hit cache.
- **Batched and in-session Claude decision hosts:** For high-fan-out Claude workloads, `ClaudeSubagentSessions` batches roles into side sessions and `ClaudeInSessionDecisions` attaches to a main `ClaudeCodeSession` via `session.extend(decisions)`. See [Primed decision hosts](./docs/REFERENCE.md#primed-decision-sessions).

## Subscription pools, routing, and limit polling

`SubscriptionPool` leases accounts across `claude-cli`, `codex-app-server`, and `claude-agent-sdk` instances, refreshes stale usage windows with no model turn, ranks candidates deterministically via `@inixiative/json-rules`, and hands threads across instances only when both share native history (`continueOn`):

```ts
import { fullWindowsResetAt, probeLimits, SubscriptionPool } from '@inixiative/agent-session';

const pool = new SubscriptionPool({
  instances: [
    { id: 'work-primary', transport: 'claude-cli', profileDirectory: '/profiles/work-primary', organizationIds: ['acme'], concurrencyLimit: 2 },
    { id: 'work-backup', transport: 'claude-cli', profileDirectory: '/profiles/work-backup', organizationIds: ['acme'], priority: 1 },
  ],
});

const { session, lease } = await pool.open(
  { runtime: 'claude', model: 'sonnet', organizationId: 'acme', preferredInstanceId: 'work-primary', ordering: 'priority-balanced' },
  { cwd: '/workspaces/billing-api' },
);
console.log('leased:', lease.instanceId);
await session.start();
session.kill(); // also releases the lease

const limits = await probeLimits('claude', { env: { CLAUDE_CONFIG_DIR: '/profiles/work-primary' } });
if (limits?.blocked) console.log('resets at (epoch ms):', fullWindowsResetAt(limits.windows));
```

- **Named strategies and custom ordering:** Choose `'quartile-balanced'` (default), `'owner-first'`, `'priority-balanced'`, `'priority-strict'`, `'least-used'`, or pass an explicit `OrderingTerm[]` over `priority`, `utilization`, `quartile`, `headroom`, and `preferred`. Every ineligible candidate reports a typed `ExclusionReason`.
- **Standalone routing and probes:** Import `rankCandidates`, `assessCandidate`, and `rankSubscriptionAccounts` from `@inixiative/agent-session/routing` without loading subprocess transports. `probeLimits` supports `'claude'`, `'codex'`, and `'gemini'` (`agy usage`).

## Surviving a host restart

A `claude-cli` session without extensions can keep running across a host process restart when spawned through a detached keeper process (`spawnThroughKeeper`):

```ts
import {
  attachKeeper,
  ClaudeCodeSession,
  type ClaudeSessionSnapshot,
  type KeeperHandle,
  type KeeperSubprocess,
  spawnThroughKeeper,
} from '@inixiative/agent-session';

let proc: KeeperSubprocess | undefined;
const sessionConfig = { cwd: '/workspaces/billing-api', model: 'sonnet' };
const stateFile = '/var/run/agent-host/billing-api.json';
const session = new ClaudeCodeSession({
  ...sessionConfig,
  spawn: (cmd, opts) => {
    proc = spawnThroughKeeper(cmd, opts, { configDir: '/var/run/agent-host' });
    return proc;
  },
});
await session.start();

// Before restart: detach leaves the CLI running under the keeper; persist snapshot + handle
const snapshot = await session.detach({ orphanDeadlineMs: 10 * 60_000 });
await Bun.write(stateFile, JSON.stringify({ snapshot, keeper: proc?.keeper }));

// After restart in the new host process: read persisted state and reattach
const saved = (await Bun.file(stateFile).json()) as {
  snapshot: ClaudeSessionSnapshot;
  keeper?: KeeperHandle;
};
if (saved.keeper) {
  const reattached = await attachKeeper({ socketPath: saved.keeper.socketPath, token: saved.keeper.token });
  const resumed = ClaudeCodeSession.fromSnapshot(saved.snapshot, sessionConfig);
  resumed.resume(reattached);
  await resumed.adoptedTurn; // settles the turn that was in flight, if any
}
```

See [docs/session-snapshot.md](./docs/session-snapshot.md) for the snapshot schema, frame spooling, orphan deadlines, and `package.json` compatibility fields (`keeperProtocol` and `attachCompat`).

## Secret scratch pad and headless sign-in

Lift `$$secret` values out of user text into a `0600` per-thread scratch pad inside a `0700` directory before the model sees them, block direct file reads through a tool gate, and authenticate subscription logins headlessly over a pseudo-terminal:

```ts
import { mkdirSync } from 'node:fs';
import {
  ClaudeCodeSession,
  privatePathDenial,
  SecretScratchPad,
} from '@inixiative/agent-session';
import { startSignIn, writeAntigravityLogin } from '@inixiative/agent-session/sign-in';

const pad = new SecretScratchPad('/var/run/scratch');
const lifted = pad.lift('Set STRIPE_KEY=$$sk_live_example in .env', { thread: 'billing-api', message: 'm1' });
console.log(lifted.text); // replaces $$sk_live_example with †m1.1

const session = new ClaudeCodeSession({ cwd: '/workspaces/billing-api', toolGate: true });
session.onToolRequest((request) => {
  const denial = privatePathDenial(request, { scratchDir: pad.dir, heldFiles: pad.heldFiles() });
  return denial ? { behavior: 'deny', message: denial } : { behavior: 'allow' };
});

mkdirSync('/var/run/sign-in/agy-new', { recursive: true, mode: 0o700 });
const signIn = startSignIn('agy', { profileDirectory: '/var/run/sign-in/agy-new' });
console.log('Open in browser:', await signIn.url);
signIn.sendCode('oauth-code-from-browser');
const tokens = await signIn.result;
if (tokens.refreshToken) writeAntigravityLogin('/var/run/agy-home', tokens.refreshToken);
```

- **Reference-based secrets:** Re-exported from `@inixiative/secret-scratch`. The host (or an MCP tool the agent calls) writes secrets via `pad.env` or `pad.write`, or pipes them to a command's stdin via `pad.pipe`, so the agent never reads raw values.
- **Headless sign-in:** `startSignIn('claude' | 'codex' | 'agy', options)` runs `claude setup-token`, `codex login` (with optional `deviceAuth: true`), or `agy login --no-browser` in an isolated directory while masking printed tokens from `onOutput`. `agy` requires an existing, absolute, owned `0700` directory that holds no Antigravity login yet. `writeCodexLogin` and `writeAntigravityLogin` stage stored logins for headless hosts.

## Package entry points

| Import path | Purpose |
| --- | --- |
| `@inixiative/agent-session` | Full API: all session adapters, `TRANSPORTS`, `createSession`, primed hosts, keeper, limits, `SubscriptionPool`, routing, `startSignIn`, and `@inixiative/secret-scratch` re-exports. |
| `@inixiative/agent-session/routing` | Pure deterministic candidate ranking (`rankCandidates`, `assessCandidate`, `rankSubscriptionAccounts`, `repositoryIdentity`, `ROUTING_STRATEGIES`, `resolveOrdering`). |
| `@inixiative/agent-session/sign-in` | Headless PTY sign-in (`startSignIn`) and credential staging (`linkCodexLogin`, `writeCodexLogin`, `writeAntigravityLogin`, `assertPrivateDirectory`) and renewal (`renewAntigravityLogin`). |
| `@inixiative/agent-session/gateway` | Strict Zod-validated SSE frame parser and response decoder (`gatewayEvents`, `decodeGateway`, `GatewayError`) for Codex and Gemini streams. |
| `@inixiative/agent-session/muse-env` | Zero-import `MUSE_COMPETING_ENV` regex for callers invoking the `muse` CLI directly. |

## How it composes

- [`@inixiative/json-rules`](https://github.com/inixiative/json-rules) supplies `OrderBy` and `orderRecords`, which `@inixiative/agent-session/routing` and `SubscriptionPool` use to sort candidate logins deterministically (NULLs last, stable, `id` as the final tie-breaker).
- [`@inixiative/secret-scratch`](https://github.com/inixiative/secret-scratch) supplies `SecretScratchPad`, `privatePathGate`, and `privatePathDenial`, which plug directly into `HarnessSession.onToolRequest` to keep lifted secret files unreadable by the agent.
- [`Foundry`](https://github.com/inixiative/foundry) runs its agent threads, tool gates, and primed middleware decisions on `@inixiative/agent-session`.

**Footprint (`v0.31.1`):** 21,953 lines (812 KB) of production TypeScript across 37 files in `src/`; 18,853 lines (696 KB) across 39 TypeScript files in `tests/` (620 tests, 4,986 assertions across 34 test files).

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

MIT
