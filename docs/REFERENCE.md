# @inixiative/agent-session technical reference

> Full reference manual for [`@inixiative/agent-session`](../README.md) (`v0.31.1`). Start with the [README](../README.md) for the guided overview and [session-snapshot.md](./session-snapshot.md) for the host-restart keeper protocol.

## Transports and capabilities

Every transport implements the `HarnessSession` contract. Switching how a model is reached is a change of `kind` in `createSession(kind, config)` or on a `SubscriptionPool` instance. `TRANSPORTS[kind].capabilities` describes what this package implements and verifies rather than what a runtime might support in principle.

| Capability | `claude-cli` | `codex-app-server` | `muse-serve` | `claude-agent-sdk` | `acp` | `api` |
| --- | --- | --- | --- | --- | --- | --- |
| Status | implemented | implemented | implemented | implemented | implemented | stub |
| Verified | live | live | live | live | live | none |
| Resume | native | native | native | native | native | none |
| Fork | native | none | native | native | none | none |
| Rollback | none | none | none | none | none | none |
| Interrupt | acknowledged | acknowledged | acknowledged | acknowledged | acknowledged | local-only |
| Push | steer | steer | steer | none | steer | none |
| Approvals | callback | callback | callback | callback | callback | refuse |
| Usage | yes | yes | yes | yes | yes | no |
| Limits (stream / poll) | yes / yes | yes / yes | yes / yes | yes / no | no / no | no / no |
| `textOnly` | yes | yes | no | yes | no | no |
| `images` | yes | yes | yes | yes | yes | no |
| `primed` | fork¹ | fork | none | none | none | none |
| `survivesHostRestart` | yes | no | no | no | no | no |
| Billing | subscription | subscription | subscription | subscription | subscription | api |

¹ `TRANSPORTS['claude-cli'].capabilities.primed` reports `'fork'`; `ClaudePrimedSessions` implements each decision cycle as a fresh `--no-session-persistence` session over the cached system prompt with a pre-spawned spare rather than a native fork.

### Per-transport behavior

- **`claude-cli` (`ClaudeCodeSession`):** Spawns a persistent `claude --print --input-format stream-json --output-format stream-json` process. Strips `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`; `gatewayToken` signs it in to a proxy instead of a login. `baseContext` is written to a private `0600` file passed via `--append-system-prompt-file` (avoiding Linux's 128 KiB argv cap) and removed when the process ends (`sweepOrphanedBaseContexts` cleans stale directories from dead hosts). `interruptNative()` and `readLimits()` use the CLI stdio control protocol (`interrupt`, `get_usage`). `push()` writes a `priority: "next"` user message with a `uuid` tracked by `command_lifecycle`; a steer arriving after a final reply runs as a follow-on result inside the same turn, and an interrupt withdraws unstarted steers via `cancel_async_message`. `textOnly: true` launches with `CLAUDE_TEXT_ONLY_ARGS` (no tools, MCP servers, slash commands, or user settings). Images ride as base64 `image` content blocks before the text.
- **`codex-app-server` (`CodexAppServerSession`):** Spawns `codex app-server --listen stdio://` over JSON-RPC 2.0 (`thread/start`, `thread/resume`, `turn/start`). Strips `OPENAI_API_KEY` and `CODEX_API_KEY`. Defaults to `approvalPolicy: 'never'` and `sandbox: 'danger-full-access'`; map host permission modes with `codexPermissions(mode)`. Under `on-request` or `untrusted`, threads pin `approvalsReviewer: 'user'` and refuse startup if the runtime reports another reviewer. `interruptNative()` sends `turn/interrupt`; `push()` sends `turn/steer`; `readLimits()` sends `account/rateLimits/read`. `textOnly: true` applies `codexDecisionLaunchArgs()`, `codexPermissions('plan')`, and `CODEX_DECISION_THREAD_CONFIG`, refusing threads that report `instructionSources` or MCP servers while retaining image input (`data:` URLs after the text).
- **`muse-serve` (`MuseSession`):** Drives `muse serve --trust-workspace` (adding `--disable-sandbox` only under `bypassPermissions`) through Meta's `@muse-code/sdk` `MuseClient`, pinned to `MUSE_SDK_VERSION` (`1.5.5`). Refuses hosts reporting a different CLI version. Strips `MUSE_COMPETING_ENV` so metered keys, auth endpoints, and policy override flags never reach Muse or its child tools. Resumed and forked sessions must report provider `meta`. Per-login isolation uses `env: { XDG_CONFIG_HOME, XDG_DATA_HOME }`. Maps `permissionMode` (default `'default'`) through `musePermissions(mode)` to `:ask-me`, `:read-only`, or `:unrestricted` and verifies read-back before any turn so the host default (`:auto-review`) never answers approvals with an AI reviewer. Interactive `userInput/request` prompts route to `onUserInput(handler)` (unanswered requests cancel with a reason). An approval offering neither approve-once nor reject emits an `error` event and stays open until turn timeout.
- **`claude-agent-sdk` (`ClaudeAgentSdkSession`):** Wraps a caller-supplied `query()` from `@anthropic-ai/claude-agent-sdk` behind the same stream classification and admission machinery as `ClaudeCodeSession`. Maps CLI argv to SDK options via `sdkOptionsFromArgv`. Supports either `canUseTool` or `toolGate` / `onToolRequest`, not both (combining them throws); combining `canUseTool` with `permissionMode: 'bypassPermissions'` also throws. `readLimits()` is unsupported because the SDK `Query` API exposes no `get_usage` method; streamed `rate_limit` events still arrive. `push()` returns `{ outcome: 'ignored', reason }`.
- **`acp` (`AcpSession`):** Speaks Agent Client Protocol v1 over stdio JSON-RPC 2.0. During `start()`, negotiates `initialize`, records `AcpServerCapabilities`, runs `session/new` or resumes via `session/resume` (default, falling back to `session/load`; configurable via `resumeMethod`), and applies `model` and `effort` via `session/set_config_option` or `session/set_model`. `baseContext` passes via `_meta.antigravity.systemPrompt.append` when advertised, or prepends to the first turn's text. `interruptNative()` sends `session/cancel`; `push()` steers via concurrent `session/prompt` when `steerMode` is `'prompt'` (always) or `'auto'` (default; agents advertising Antigravity `>= 1.5.0`). Helper builders: `agyAcpLaunch(opts)` (`agy acp --stdio`, strips `AGY_COMPETING_ENV` in subscription mode), `geminiCliAcpLaunch(opts)` (`gemini --acp`, strips `GEMINI_CLI_COMPETING_ENV` in subscription mode), and `grokAcpLaunch(opts)` (`grok agent stdio`, strips `GROK_COMPETING_ENV` in subscription mode and sets `GROK_DISABLE_AUTOUPDATER=1`). Live-verified on `agy` 1.6.4 for turns, tool events and approvals; resume, steering and interrupts by fake-ACP subprocess tests. `agy` never asks the gate about a file read or its own web search.
- **`api` (`ApiSession`):** Typed stub for direct metered API access (`provider`, `model`, `apiKey`, `allowApiBilling: true`). Constructing it throws `TransportUnavailableError`.

## One way to run any agent

`createAgentSession(options)` runs whichever provider's coding agent `access` is for, on a proxy or on a subscription login. The caller says what it wants; how Claude, Codex and Gemini each sign in, launch, take instructions and switch things off is in `src/agent.ts` and nowhere else.

```ts
const session = createAgentSession({
  // A proxy that holds the account, or a Gemini login (`{ runtime: 'gemini', refreshToken }`).
  access: { runtime: 'claude', authentication: 'subscription', gateway: { url, token } },
  home, // a private 0700 directory for this agent alone; remove it afterwards
  cwd,
  model,
  effort,
  instructions,
  permissionMode: 'bypassPermissions',
});
session.onEvent((event) => check(toolCallOf(event)));
```

| | Claude | Codex | Gemini | Grok |
| --- | --- | --- | --- | --- |
| Runs | `claude` | `codex app-server` | `agy acp` | `grok agent stdio` |
| On a proxy | `ANTHROPIC_BASE_URL`, with `CLAUDE_CODE_OAUTH_TOKEN` on a subscription or `ANTHROPIC_AUTH_TOKEN` on an API key | a model provider, `AGENT_GATEWAY_TOKEN` | on a subscription `CLOUD_CODE_URL` and `USER_INFO_OVERRIDE_URL`, with the proxy's token in its login file; `AGY_LLM_GATEWAY_*` on an API key | `.grok/config.toml` model entry (`api_backend = "responses"`, the run's effort, and the same model for session titles and web search), `AGENT_GATEWAY_TOKEN` |
| On a login | proxy only | proxy only | `.gemini/antigravity-cli/…` | proxy only |
| `instructions` | system prompt file | before the first message | the CLI's system prompt | before the first message |
| Web search off | denied in its `--settings` | `web_search = "disabled"` | left out of its agent file | `grok --disable-web-search agent stdio` |
| The account's own connectors | off | off | off | proxy only |
| `agentAddresses` on a login | `api.anthropic.com` | `chatgpt.com` | `daily-cloudcode-pa.googleapis.com`, `oauth2.googleapis.com` | `cli-chat-proxy.grok.com`, `auth.x.ai`, `api.x.ai` |

- **A proxy** is preferred (R-2026-12-24-10): the agent never has the account. `authentication` says what the proxy puts on each call. On a subscription, Claude calls as it does when signed in to one, so the proxy only has to change the login. `url` is where the provider's own API would start, so Codex's ends in `/v1`. On 2026-12-24 each real CLI ran a command and answered through a stand-in for Kingdom's proxy that admits only what Kingdom's own check does. Antigravity also asks for a title at its lowest effort; Kingdom refuses that one, and the turn goes on.
- **A repository's own Claude settings** can name a proxy, or a Bedrock or Vertex address, and Claude Code 2.1.358 then sent that address its calls with the gateway's token. `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` stops it; each case was run on 2026-12-24.
- **`serveGatewayRelay({ url, token, socket })`** puts the token on outside the agent's box. The agent calls the socket and holds no token to read or send away.
- **`webSearch`** is off unless asked for. Each switch was checked on the real CLI on 2026-12-24 (Claude Code 2.1.358, Codex 0.179.0, `agy` 1.6.4), one run each: with it off the agent said it had no web search and called none. It switches off the provider's own tool; a shell with a network can still reach the web. A repository's own Codex settings cannot turn it back on.
- **Connectors.** A lent account lends its model. Apps its owner linked to it stay off, because an agent's access comes from its Signet.
- **Environment.** Every variable the agents' own programs read (`ANTHROPIC_*`, `CLAUDE_CODE_*`, `CODEX_*`, `OPENAI_*` and Antigravity's) is dropped, inherited or passed in `env`: any of them may sign the agent in as somebody else or send its calls elsewhere. `launch.env` holds only what the agent needs; a caller starting it elsewhere adds its own.
- **A project's own settings still count.** `agentLaunch` pins Claude's address and turns off the commands inside a skill, and no more than that: a project's Claude hooks run and no tool call shows them, and its settings can name a proxy, another key or an `apiKeyHelper`. Leaving a project's settings out altogether would also leave out its skills. So run an agent only on a project whose settings you would run yourself, and close the network to `agentAddresses`: that is what keeps a login in, since an agent with a shell can read the one it runs on.
- **Codex goals** are off. A goal has Codex start turns nobody sent.
- **`agentLaunch(options)`** gives the same files, environment and session config without writing or starting anything, for a caller that puts them on another machine.
- **`toolCallOf(event)`** says what a `tool_use` did, whichever agent made it: `command`, `read`, `search`, `write`, `web`, `ask`, `mcp`, `internal`, or `unknown`, which is also what a call reads as when it did not say what it does. The native name and input stay on the event. It describes a call; it is never the permission check.
- **Gemini** runs with a fixed list of tools (read, write, edit, command, ask). `bypassPermissions` answers its requests in the session and never passes the CLI's own skip flag.
- **Codex** sends edits, web searches, image views, what it types into an open shell (`write_stdin`) and its helper agents' calls, at any depth, as `tool_use`. An item type this package does not know shows as `unrecognized`.

## Event taxonomy, admissions, and token accounting

### Normalized events (`SessionEvent`)

Every session emits `SessionEvent` objects through `onEvent(handler)` and records turn-scoped events in `SessionResult.events` and full history in `session.artifact()`.

| `kind` | Payload fields | Scope |
| --- | --- | --- |
| `session_start` / `session_end` | `externalSessionId`, `raw` | Session lifecycle (`session_start` on keeper resume carries `raw: { resumed: true }`). |
| `session_compact` | `compactionSource` | Native history compaction boundary. |
| `text` / `text_delta` | `text` | Final text blocks and incremental text deltas. |
| `thinking` | `text` | Model reasoning / thinking blocks. |
| `tool_use` | `toolName`, `toolServer`, `toolMethod`, `toolInput`, `callId` | Tool invocation (`mcp__<server>__<tool>` split into `toolServer` and `toolMethod`). |
| `tool_result` | `toolOutput`, `toolError`, `toolOutputOmitted`, `toolOutputOmittedTypes`, `toolReferences`, `callId` | Tool result payload, error flag, and omitted non-text type labels. |
| `usage` | `tokens`, `raw` | Per-request usage snapshot (may repeat across content blocks; do not sum with `result`). |
| `rate_limit` | `limits` (`LimitSnapshot`) | Account-level limit update (`unattributedReason: 'account-status'`). |
| `result` | `text`, `tokens`, `nativeOutcome`, `terminal`, `externalSessionId` | Completed or failed turn terminal and turn-total token counts. |
| `error` | `text`, `raw` | Runtime, protocol, or unattributed error notice. |
| `native_status` | `text`, `raw` | Runtime status updates outside turn content. |
| `subagent` | `subagent` (`SubagentLifecycle`), `parentToolUseId` | Subagent lifecycle (`started`, `progress`, `updated`, `ended`); always `unattributedReason: 'subagent'`. |
| `task` | `task` (`TaskLifecycle`) | Non-subagent background task lifecycle; always `unattributedReason: 'task'`. |

### Pre-write admissions and errors

Each `send()` builds a `SessionAttempt` (`admissionProtocol: 'prewrite-v1'`) and invokes `opts.onAdmission(attempt)` before writing to stdin. If `onAdmission` rejects, nothing is written (`dispatch: 'not-dispatched'`).

- **`SessionTurnError`:** Thrown when a `send()` fails locally or natively. Its live `error.attempt` getter exposes the `SessionAttempt` (`nativeOutcome`, `localOutcome`, `dispatch`, `transportOutcome`, `rpcOutcome`, `localFailure`, `terminal`, `content`, `events`, `tokens`). Read `error.attempt` again after a timeout to observe a late native terminal.
- **`NativeBindingMissingError` (`nativeBindingMissing(error)`):** Raised when resuming a session ID that the runtime cannot find (Claude missing transcript, Codex missing rollout, Muse `sessionNotFound`, ACP unknown session). No turn ran (`dispatch: 'not-dispatched'`); carries `runtime`, `binding`, and optional `cwd`.
- **`NativeModelMissingError` (`nativeModelMissing(error)`):** Raised when the runtime reports the requested model does not exist (Claude `model_not_found`, Codex `modelNotFound`, Muse missing model, ACP missing model). Plan, access, and rate-limit failures remain ordinary turn errors.
- **`SessionDetached` / `SessionReturned`:** Attached as `SessionTurnError.cause` during `ClaudeCodeSession.detach()`. `SessionDetached` means an in-flight turn continues running in the keeper-held CLI and settles as `adoptedTurn` after `resume()`; `SessionReturned` means a queued `send()` was never written and should be re-sent by the new host.

### Usage telemetry (`SessionTokens`)

`SessionTokens` carries `input`, `output`, and optional `cacheRead`, `cacheWrite`, `cacheWrite5m`, `cacheWrite1h`, `thinking`, plus the raw `providerUsage` object (never summed). `input` excludes disjoint cache counters when provided; `thinking` is a subset of `output`; TTL counters (`cacheWrite5m`, `cacheWrite1h`) are subsets of `cacheWrite`. `result` events and `SessionResult.tokens` carry the native turn total; `session.totalTokens` and `artifact().totalTokens` sum completed results once. Interrupted turns keep `usage` request snapshots without fabricating a completed-turn total. Use `addSessionTokens(a, b)` to combine token totals across steered sub-results.

## Tool gates and permissions

Register gates with `session.onToolRequest(gate)` on transports where `capabilities.approvals === 'callback'` (`claude-cli` with `toolGate: true`, `codex-app-server` with `approvalPolicy` other than `'never'`, `muse-serve`, `claude-agent-sdk`, `acp` when not `bypassPermissions`). Gates run in registration order; the first deny or thrown error denies. `fork()` snapshots the parent's registered gates at fork time.

- **`pre-use` (Claude only):** Triggered via the stdio control protocol before every tool call in every permission mode (`bypassPermissions` included). Only a deny stops execution; an allow may return `updatedInput` (seen by subsequent gates as `toolInput`) and `context` (joined across gates in order as `additionalContext`).
- **`permission`:** Triggered when the runtime's mode escalates for user approval. If no gate is registered, the request is denied. `request.signal` aborts when the runtime withdraws the ask or the session closes; a decision returned after abort is discarded.
- **Permission mode mappers:** `codexPermissions(mode)` maps `HostPermissionMode` (`'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'`) to `{ approvalPolicy, sandbox }`. `musePermissions(mode)` maps `HostPermissionMode` to `{ approvalMode, permissionProfile, disableSandbox }`.

## Subagents and background tasks

Subagent and background-task events reach `onEvent`, but never enter any turn's `result.events` or `result.content`:

- **Subagents (`unattributedReason: 'subagent'`):** Carry `parentToolUseId` (Claude `parent_tool_use_id`; Codex collab `spawnAgent` item id). `kind: 'subagent'` events include `subagent` (`phase`, `taskId`, `toolUseId`, `parentTaskId`, `agentType`, `description`, `depth`, `backgrounded`, `status`, `summary`, `prompt`, `usage`). On Claude, only `task_type: "local_agent"` frames become `subagent`; shells, monitors, and workflows emit as `task`. On Codex, `spawnAgent` emits `started`, child turns emit `updated`, and `closeAgent` emits `ended`.
- **Background tasks and autonomous turns (`unattributedReason: 'task'`):**
  - **Claude wake turns (`claude-wake`):** When a background task or subagent notification wakes Claude Code while no host message is running, the CLI's autonomous turn emits frames with `correlation: 'native-turn'`, `unattributedReason: 'task'`, and a minted `turnId` inside a `task` lifecycle typed `claude-wake`. The lifecycle starts at the CLI's `init` frame for that turn, before the model says anything (measured on CLI 2.1.357, Haiku: 4 to 9 ms after the background task or the turn it finished in ends, 0.7 to 1.5 s before the first words). A stopped task wakes nothing, and output left over from a killed process opens no turn. Because every host message is written with a `uuid` tracked by `command_lifecycle`, a queued user message settles on its own `result` rather than closing early on the wake turn's `result`. Calling `interruptNative()` with no host turn in flight stops the wake turn.
  - **Muse autonomous tasks:** Cron firings, monitors, goals, reminders, workflows, and external client turns emit `unattributedReason: 'task'` with `taskType` set to `muse-cron`, `muse-monitor`, `muse-goal`, `muse-reminder`, `muse-workflow`, or `muse-turn`.

## Primed decision sessions

All five decision hosts implement `PrimedSessions` (`decide`, `evict`, `limits`, `snapshot`, `close`; `ClaudeSubagentSessions` and `ClaudeInSessionDecisions` also implement `prestart` and `releaseGroup`). Every host enforces text-only execution and returns `DecisionResult` (`key`, `admissionId`, `content`, `tokens`, `beforeTokens`, `model`, `threadId`, `turnId`, `prime: 'warm' | 'cold'`, `hedged`, `transportFallback`, `timing`). Failures throw `DecisionError` with typed `reason` (`DecisionFailure`), `dispatch` (`'not-dispatched' | 'attempted'`), and `settled` (`boolean`).

| Host | Runtime | Isolation and prefix reuse | Notable options |
| --- | --- | --- | --- |
| `CodexPrimedSessions` | `codex` | Persisted primer thread per key on one `codex app-server`; ephemeral `thread/fork` per decision. | `priming: 'automatic' \| 'explicit'`, `hedgeAfterMs`, `serviceTier`, `maxBackgroundPrimes`, `maxConcurrent` (default 8), `threadConfig`. |
| `ClaudePrimedSessions` | `claude` | Instructions + context in appended system prompt; fresh `--no-session-persistence` session per decision with pre-spawned spare. | `CLAUDE_DECISION_CACHE_ENV` (1 h system prompt, 5 m messages), `spare` (default `true`), `maxConcurrent` (default 1). |
| `GeminiPrimedSessions` | `gemini` | Each decision on its own copy (`session/fork` -> `session/prompt` -> `session/close`) of one configured session per model and effort, inside one warm `agy acp --stdio` process. That session is never asked anything, so a copy carries no history. | Private `cwd` outside any git checkout; writes `.agents/agents/text-only.md` (`tools: []`) ahead of per-session metadata behind a `session/fork` lock, since `agy` reads it again for every copy; per-decision `model`/`effort` overrides; `maxConcurrent` (default 16). |
| `ClaudeSubagentSessions` | `claude` | One Claude side session per group (`DecisionRequest.group`) fanning out batched decisions (`batchWindowMs: 25`) or pre-started `moment`-tool spares (`prestart`, `DecisionRequest.standby`). | `maxMembers` (default 12), `maxSessionsPerGroup` (default 6), `sparesPerRole` (default 2), `batchWindowMs` (default 25). |
| `ClaudeInSessionDecisions` | `claude` | Attached to a main `ClaudeCodeSession` via `session.extend(decisions)` before `start()`; 3-level subagent tree (`foundry-root` -> `foundry-dispatch` -> `foundry-warden`) served over an SDK MCP channel (`IN_SESSION_SERVER`). | `heldOnly` on `DecisionRequest`, `builders`, `dispatchers`, `sparesPerRole`, `recycleTokens` (default 100k), `maxSubagents` (default 76), `maxOrphans` (default 40), `failedStartBackoffMs` (default 1 s to 60 s after 3 consecutive failed starts), `IN_SESSION_HOST_CHARTER`, `onSetup`, `serving()`, `holding()`, `ready()`. |

### Messages before the input (`before`)

`DecisionRequest.before` sends messages in order on the decision's own session, one turn each, before `input`. It is for input too large for one message.

- **`onBeforeTurn({ index, content, tokens })`** runs synchronously as each of those turns settles, before the next message is sent. If it throws, nothing more is sent, the session is closed and `decide` rejects with that same error, not a `DecisionError`.
- **Usage stays per turn.** `DecisionResult.beforeTokens` has one entry per `before` turn, and `tokens` is the `input` turn's alone, so a caller can see a prompt that shrank because the runtime dropped history. The `decision` event also reports only the `input` turn. For the whole decision, sum `[...(result.beforeTokens ?? []), result.tokens]`.
- **One deadline and signal** cover every turn (`timeoutMs`, default 30 s), and each `before` turn is held to the same rules as the last: no tools, and a non-empty answer. Once a `before` turn has been answered, any later failure is `dispatch: 'attempted'`.
- **Only `GeminiPrimedSessions` supports it.** The other hosts refuse a non-empty `before` unsent (`reason: 'violation'`, `dispatch: 'not-dispatched'`). An empty list is the same as none.

### Text-only violation handling

- **Codex:** `CODEX_DECISION_DISABLED_FEATURES` and `CODEX_DECISION_THREAD_CONFIG` strip tools, plugins, web search, skills, and instruction surfaces. Always run on a private `CODEX_HOME` linked with `linkCodexLogin` so user `AGENTS.md` files never load. Threads reporting `instructionSources`, MCP startup, non-text items, or server requests trigger a `violation` and recycle the process.
- **Claude:** Launches with `CLAUDE_TEXT_ONLY_ARGS`; tool activity fails the decision.
- **Gemini (`GeminiPrimedSessions`):** Needs an `agy` that supports `session/fork` and reads the agent file again for each copy (checked on 1.6.4). Refuses any `cwd` inside a git checkout, writes `.agents/agents/text-only.md` atomically without following symlinks, cancels inbound `session/request_permission` requests, and recycles the process with exponential backoff on tool calls or unexpected server requests.

## Subscription pools, routing, limits, and continuity

### Deterministic routing (`@inixiative/agent-session/routing`)

`rankCandidates(request, accounts)` and `assessCandidate(request, account)` filter ineligible candidates first, then sort eligible candidates using `@inixiative/json-rules`' `orderRecords` with `{ field: 'id', dir: 'asc' }` always appended as the final tie-breaker.

| Ordering field | Meaning | Natural direction |
| --- | --- | --- |
| `priority` | Instance `priority` (absent is `0`) | `asc` |
| `utilization` | Maximum live window `usedPercent + reservedPercent` | `asc` |
| `quartile` | `Math.floor(utilization / 25)` | `asc` |
| `headroom` | `concurrencyLimit - activeRuns` | `desc` |
| `preferred` | Matches `preferredId` | `desc` |

Preset strategies in `ROUTING_STRATEGIES`:

| Strategy | Resolved terms |
| --- | --- |
| `quartile-balanced` (default) | `quartile`, `preferred`, `utilization` |
| `owner-first` | `preferred`, `utilization` |
| `priority-balanced` | `quartile`, `priority`, `preferred`, `utilization` |
| `priority-strict` | `priority`, `utilization` |
| `least-used` | `utilization` |

Eligibility rules:

- **`allowedBilling`:** Defaults to `['subscription']`; pass `['api-key']` or both explicitly when metered billing is authorized. Other accounts exclude as `'billing'`.
- **`pinned`:** Requires `preferredId` (`preferredInstanceId` in `SubscriptionPool`); excludes every other account as `'not-pinned'`.
- **`unknownUtilization`:** `'exclude'` (default) excludes accounts with missing, stale, future, or reset-crossed limit observations (`'no-observation'` / `'stale-observation'`). `'rank-last'` keeps those accounts eligible with `utilizationPercent: null` and `quartile: null` (NULLs sort last); structurally impossible values remain `'invalid'` and any readable window at `>= 100%` remains `'exhausted'`.
- **Exclusion reasons (`ExclusionReason`):** `'disabled'`, `'billing'`, `'organization'`, `'runtime'`, `'model'`, `'occupied'`, `'invalid'`, `'no-observation'`, `'stale-observation'`, `'exhausted'`, `'blocked'`, `'unavailable'`, `'not-pinned'`.
- **Repository-scoped helper:** `rankSubscriptionAccounts(request, routes, accounts)` resolves a git HTTPS or SSH remote via `repositoryIdentity(remote)` to a unique `RepositoryRoute` before calling `rankCandidates`.

### `SubscriptionPool`, limits, and continuity

- **Pooled transports:** `'claude-cli'`, `'codex-app-server'`, `'claude-agent-sdk'`. Each instance pins its profile variable (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`) so caller `env` cannot redirect a leased session to another login.
- **Leases and health:** `pool.open(request, config)` refreshes stale limits (via `probeClaudeLimits`, `probeCodexLimits`, or custom `options.probe`), acquires a `Lease`, and returns `{ session, lease }`. Ending, killing, or failing to start the session releases the lease automatically and blocks restart outside the pool. `reportFailure(id, kind)` applies exponential cooldown (starting at `failureCooldownMs`, default 60 s, up to 10 min); a completed turn resets it.
- **Limit parsers and probes:** `probeLimits('claude' | 'codex' | 'gemini', options)` dispatches to `probeClaudeLimits`, `probeCodexLimits`, or `probeGeminiLimits`. Snapshot normalizers: `claudeRateLimitSnapshot`, `claudeUsageSnapshot`, `codexLimitSnapshot`, `museLimitSnapshot`, `geminiUsageSnapshot`. Helpers: `mergeLimits(prev, next)`, `limitUtilization(snapshot, now)`, and `fullWindowsResetAt(windows)` (latest `resetsAt` among windows at `>= 100%`).
- **Continuity (`continueOn`):** Moves a thread from one instance to another only when both transports declare `resume: 'native'`, share the same `runtime` and `continuationKey` (default `${runtime}:home:${resolvedProfileDir}`), and the old session has no `attempted` turn with `nativeOutcome === 'unknown'`. Refusals throw `ContinuityError` with typed `reason` (`'unknown-instance' | 'resume-unsupported' | 'unresolved-native-work' | 'no-shared-history' | 'targets-unavailable'`).

## Secret scratch pad

Re-exported from `@inixiative/secret-scratch`: `SecretScratchPad`, `SECRET_MARKER` (`'$$'`), `SECRET_SCRATCH_GUIDANCE`, `formatScratchRef`, `parseScratchRef`, `isPrivatePath`, `privatePathDenial`, `privatePathGate`, and `SecretScratchError`.

`pad.lift(text, { thread, message }, { patterns })` extracts `$$word` tokens (and optional regex matches counted in `recognised`) into a `0600` per-thread pad inside a `0700` directory, substituting `†<message>.<n>` references. The host or an MCP tool then applies references without exposing raw values via `pad.env(...)`, `pad.write(...)`, `pad.pipe(...)` (stdin-only, exit code returned), or `pad.use(ref, from, fn)`. Files touched by `env` or `write` are tracked by `pad.heldFiles()`. Pass `{ scratchDir: pad.dir, heldFiles: pad.heldFiles() }` to `privatePathDenial(request, opts)` inside your `onToolRequest` gate (or rebuild `privatePathGate` after writes) to deny direct file reads, searches, or shell prints targeting private paths.

## Headless sign-in and credential staging (`@inixiative/agent-session/sign-in`)

- **`startSignIn('claude' | 'codex' | 'grok' | 'agy', options)`** (also exported from the package root): Spawns `claude setup-token`, `codex login` or `grok login` (with optional `deviceAuth: true`), or `agy login --no-browser` on a Bun pseudo-terminal in an isolated `profileDirectory` (for `agy`: an existing, owned, `0700` absolute directory with no prior login). Competing API-key and profile variables are stripped; printed tokens are masked from `onOutput` (and `agy` terminal output is never forwarded). Returns `{ url, userCode, sendCode(code), result, cancel() }`.
- **`linkCodexLogin(codexHome, profileDirectory, extraConfigToml?)`:** Creates a private `0700` `CODEX_HOME`, writes `config.toml` with `cli_auth_credentials_store = "file"`, and atomically symlinks `profileDirectory/auth.json` so single-use refresh tokens update in place without exposing the user's `AGENTS.md` or MCP servers.
- **`writeAntigravityLogin(home, refreshToken)`:** Writes an expired unified OAuth file plus its companion `-session` file under `home/.gemini/antigravity-cli/` so `agy` renews from the refresh token on first request when run with `HOME=home`.
- **`renewAntigravityLogin(home, refreshToken, { env })`:** Has `agy` itself renew a stored login in an existing, owned, `0700` home that holds nothing else, and returns `{ accessToken, refreshToken, expiresIn }`, with `expiresIn` in seconds. It takes about two seconds and asks no model. Rejects with `LoginEndedError` when Google has ended the login, so only a new sign-in helps; after any other rejection, try again.
- **`assertPrivateDirectory(dir)`:** Throws if `dir` is missing, not a directory, a symlink, not owned by the current user, or accessible to group/other users.

## Gateway SSE decoder (`@inixiative/agent-session/gateway`)

Parses and strictly validates Server-Sent Events streams from Codex/Grok (`responses`) and Gemini HTTP gateways using Zod:

```ts
import { decodeGateway, GatewayError, gatewayEvents } from '@inixiative/agent-session/gateway';

const ssePayload = new TextEncoder().encode(
  'data: {"modelVersion":"gemini-4-hydrogen","candidates":[{"content":{"parts":[{"text":"PASS"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":1,"cachedContentTokenCount":80}}\n\n',
);
const frames = gatewayEvents(ssePayload);
const decoded = decodeGateway('gemini', 'gemini-4-hydrogen', frames);
console.log(decoded.content, decoded.tokens); // "PASS" { input: 40, output: 1, cacheRead: 80 }
```

`gatewayEvents(bytes)` decodes UTF-8 fatally and splits SSE frames (throwing `GatewayError('incomplete')` on trailing unframed data). `decodeGateway(runtime, model, frames)` verifies exact model identity (`'unexpected-model'`), stream completeness (`'incomplete'`), output limits (`'output-limit'`), and structural validity (`'invalid-stream'`), returning `{ content, tokens }` with `input` excluding `cacheRead`.

## Export catalog (values and core contract types)

Every runtime export across all five entry points is listed below alongside the core contract types; each adapter and feature module also exports its corresponding `*Config` and supporting option/event types from the root entry point (`src/index.ts`).

- **Root (`@inixiative/agent-session`):**
  - Sessions & transports: `ClaudeCodeSession`, `CodexAppServerSession`, `MuseSession`, `ClaudeAgentSdkSession`, `AcpSession`, `ApiSession`, `createSession`, `describeTransport`, `TRANSPORTS`, `TransportUnavailableError`, `agyAcpLaunch`, `geminiCliAcpLaunch`, `grokAcpLaunch`, `AGY_COMPETING_ENV`, `GEMINI_CLI_COMPETING_ENV`, `GROK_COMPETING_ENV`, `MUSE_COMPETING_ENV`, `MUSE_SDK_VERSION`, `CLAUDE_TEXT_ONLY_ARGS`, `CLAUDE_SESSION_SNAPSHOT_VERSION`, `codexPermissions`, `musePermissions`, `sdkOptionsFromArgv`, `spawnMuseHost`, `sweepOrphanedBaseContexts`.
  - Contract, events & errors: `HarnessSession`, `SessionEvent`, `SessionEventKind`, `SessionResult`, `SessionArtifact`, `SessionAttempt`, `SessionIdentity`, `SessionTokens`, `addSessionTokens`, `SessionImage`, `SESSION_IMAGE_MEDIA_TYPES`, `sendableImages`, `ToolRequest`, `ToolDecision`, `ToolGate`, `SubagentLifecycle`, `TaskLifecycle`, `SessionTurnError`, `NativeBindingMissingError`, `nativeBindingMissing`, `NativeModelMissingError`, `nativeModelMissing`, `SessionDetached`, `SessionReturned`, `parseClaudeUsage`, `codexTokens`, `JsonRpcConnection`, `JsonRpcError`, `JsonRpcClosedError`, `JsonRpcTimeoutError`.
  - Primed decision sessions: `CodexPrimedSessions`, `ClaudePrimedSessions`, `GeminiPrimedSessions`, `ClaudeSubagentSessions`, `ClaudeInSessionDecisions`, `CODEX_DECISION_DISABLED_FEATURES`, `CODEX_DECISION_THREAD_CONFIG`, `codexDecisionLaunchArgs`, `CLAUDE_DECISION_CACHE_ENV`, `IN_SESSION_AGENTS`, `IN_SESSION_SERVER`, `IN_SESSION_HOST_CHARTER`, `DecisionError`, `primeHash`, `PrimedSessions`, `PrimeSpec`, `DecisionRequest`, `DecisionBeforeTurn`, `GeminiDecisionRequest`, `DecisionResult`, `PrimedEvent`, `PrimedSnapshot`.
  - Keeper: `spawnThroughKeeper`, `attachKeeper`, `KEEPER_PROTOCOL`, `KEEPER_DEFAULT_ATTACH_DEADLINE_MS`, `KEEPER_DEFAULT_SPOOL_MAX_BYTES`, `KeeperHandle`, `KeeperSpawnOptions`, `KeeperSubprocess`.
  - Pools, limits & routing: `SubscriptionPool`, `PoolExhaustedError`, `ContinuityError`, `probeLimits`, `probeClaudeLimits`, `probeCodexLimits`, `probeGeminiLimits`, `claudeRateLimitSnapshot`, `claudeUsageSnapshot`, `codexLimitSnapshot`, `museLimitSnapshot`, `geminiUsageSnapshot`, `mergeLimits`, `fullWindowsResetAt`, `limitUtilization`, `rankCandidates`, `assessCandidate`, `rankSubscriptionAccounts`, `repositoryIdentity`, `resolveOrdering`, `ROUTING_STRATEGIES`, `DEFAULT_STRATEGY`.
  - Sign-in & secret scratch: `startSignIn`, `SecretScratchPad`, `SecretScratchError`, `SECRET_MARKER`, `SECRET_SCRATCH_GUIDANCE`, `formatScratchRef`, `parseScratchRef`, `isPrivatePath`, `privatePathDenial`, `privatePathGate`.
- **Subpath `@inixiative/agent-session/routing`:** `rankCandidates`, `assessCandidate`, `rankSubscriptionAccounts`, `repositoryIdentity`, `resolveOrdering`, `ROUTING_STRATEGIES`, `DEFAULT_STRATEGY`, plus routing types (`OrderBy`, `SortDir`, `RoutingField`, `OrderingTerm`, `RoutingStrategy`, `OrderingSpec`, `ResolvedOrdering`, `RepositoryRoute`, `SubscriptionCandidate`, `UnknownUtilizationPolicy`, `BillingMode`, `RoutingRequest`, `CandidateRequest`, `RankedCandidate`, `ExclusionReason`).
- **Subpath `@inixiative/agent-session/sign-in`:** `startSignIn`, `linkCodexLogin`, `writeAntigravityLogin`, `renewAntigravityLogin`, `LoginEndedError`, `assertPrivateDirectory`, plus `SignIn`, `SignInOptions`, `SignInProcess`, `SignInRuntime`, `SignInTokens`.
- **Subpath `@inixiative/agent-session/gateway`:** `gatewayEvents`, `decodeGateway`, `GatewayError`.
- **Subpath `@inixiative/agent-session/muse-env`:** `MUSE_COMPETING_ENV`.
