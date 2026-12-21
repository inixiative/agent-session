# Transports, primed sessions, pools and routing

Status: implemented (first in 0.2.0, current in 0.12.3). Each transport's live verification is
recorded in its `TRANSPORTS[kind].notes` (`src/transport.ts`).

## Ownership

- **agent-session** owns sessions, how they reach a model (transports), pools of
  subscription instances, routing across them, limit polling and continuity.
- **Foundry** decides which work needs what: roles, priorities, prompts, what is primed.
- **Kingdom** owns authority and capacity accounting: which instances,
  organizations and preferences a caller may use. Routing never widens a grant.

## Transports

How a session reaches its model is a transport. Every transport implements the
same `HarnessSession` contract, so changing how a model is reached (for example
if native subscription use is withdrawn) is a routing change: pick another
`kind` in `createSession(kind, config)` or in a pool instance.

Each transport declares its real capabilities (`TRANSPORTS[kind].capabilities`),
describing this package's implementation rather than the runtime in principle.
Callers branch on capabilities, not on kinds.

| Capability | claude-cli | codex-app-server | muse-serve | claude-agent-sdk | acp | api |
|---|---|---|---|---|---|---|
| Status | implemented | implemented | implemented | implemented | **stub** | **stub** |
| Verified | live | live | live⁴ | live | none | none |
| Resume by ID in a new process | native | native | native | native | – | – |
| Fork | native | none | native | native | – | – |
| Rollback | none¹ | none² | none | none | – | – |
| Interrupt | acknowledged | acknowledged | acknowledged | acknowledged | – | – |
| Mid-turn push | steer | steer | steer | none | – | – |
| Approvals | callback (`toolGate`) | callback | callback | callback | – | – |
| Usage per turn | yes | yes | yes | yes | – | – |
| Limits: stream / poll | yes / yes | yes / yes | yes / yes | yes / no | – | – |
| Text-only session | yes | yes³ | no | yes | – | – |
| Primed reset | system prompt + fresh session | fork | none | none | – | – |
| Billing | subscription | subscription | subscription | subscription | subscription | api |

Codex has one transport, `codex app-server --listen stdio://`; Codex CLI 0.155 has no
`mcp-server` subcommand.

¹ `--resume-session-at` exists natively but is not wired.
² codex-cli 0.155.1 refuses `thread/rollback` for ephemeral threads ("requires persisted
thread history") and for persisted ones ("paginated threads do not support thread/rollback").
³ `CodexAppServerSession({ textOnly: true })` enforces a tool-free session while keeping image
inputs; `CodexPrimedSessions` adds forked prefix caching (the "Primed reset" row).
⁴ Muse Code 1.5.1, live and recorded (`fixtures/muse`): start with the profile read back,
multi-stage shell and network approvals, text, tool and usage events, `usage/changed`,
`usage/read`. Checked live on 1.4.14 without a model turn, not recorded: fork, resume with
`session/setApprovalMode`, `sessionNotFound`. A steer (`turn/steer` into a running shell
turn) and an interrupt (`turn/interrupt`, terminal `cancelled`) were checked live on 1.4.20, not
recorded. Images, questions and Muse-initiated turns
follow the SDK's wire types without a live run. Muse is not pooled yet: its login and sessions live under two XDG homes, not one
profile variable.

Optional `HarnessSession` members, present where a transport supports them:

- `transport` — the descriptor above.
- `interruptNative()` — asks the runtime to stop the turn and waits for its own
  terminal. Claude uses the CLI control protocol (`control_request: interrupt`),
  app-server uses `turn/interrupt`, the SDK uses `Query.interrupt()`. Unlike
  `interrupt()`, a confirmed stop settles native ownership. On Claude with no message in
  flight, it stops a turn the CLI started itself (`claude-wake`, README).
- `readLimits()` — account limits without a model turn: Claude `get_usage`
  control request, Codex `account/rateLimits/read`, Muse `usage/read`.
- `stopTask(taskId)` (Claude Code's `stop_task`), `inspectAttempt(admissionId)` and
  `onToolRequest(gate)` (see the README's Tool gate).

Every session has `push()`; where a transport's `push` is `none` it returns `ignored`:

- `push()` steers the owned in-flight turn and returns what became of it (`PushOutcome`:
  `steered`, `unknown`, or `ignored` with the reason). app-server and Muse send `turn/steer`; a
  refusal is `ignored` (`push_ignored`), no answer within 10 s is `unknown` (`push-unknown`).
  `claude-cli` writes a stream-json user message with `priority: "next"` and its own `uuid` and
  tracks it by `command_lifecycle`. Claude takes it in at the turn's next model request (after a
  tool result); when the reply was already final it runs it right after that result, so the turn
  stays open and send() settles on the follow-on result, with both results' usage. A stop first
  withdraws a steer not yet started (`cancel_async_message`). `claude-agent-sdk` does not steer
  (`command_lifecycle` through the SDK stream is unverified). Recorded runs:
  `fixtures/claude-steer/`.
- `rate_limit` events carry `limits` (from Claude `rate_limit_event`, Codex
  `account/rateLimits/updated` and Muse `usage/changed`). They are account-level (`unattributedReason:
  "account-status"`) and never part of an admission's output.

Stubs: `AcpSession` and `ApiSession` are typed and throw `TransportUnavailableError`.
No ACP agent is available locally to verify a client against, and the direct API
transport requires an explicit opt-in (`allowApiBilling: true`) and is not built.
Subscription transports never fall back to either.

### Agent SDK transport

`ClaudeAgentSdkSession` takes `query` from `@anthropic-ai/claude-agent-sdk` from
the caller (this package does not depend on the SDK). It feeds SDK `query()` through
a process-shaped bridge, so ClaudeCodeSession's classification, admission and
ownership evidence apply unchanged; the CLI argv is mapped to SDK options
(`sdkOptionsFromArgv`), with unmapped flags in `extraArgs`. It adds per-call
approvals (`canUseTool`). The SDK Query API exposes no `get_usage`, so limit
polling is refused on this transport (limits still stream). `kill()` calls
`Query.close()`, and the session reports exit only when the SDK stream ends.

## Primed decision sessions

One live, warm session per middleware role. The key is Foundry's auxiliary
session identity (`${threadId}:aux:${role}`), optionally extended with a phase
tag when one role runs under several instructions.

- **Prime** once: role instructions (developer/system role) plus the stable
  context (layer content). Codex primes the context as data in the user role;
  Claude holds it in the system prompt after the instructions. That is the cached prefix.
- **Per cycle**: run the decision on a branch of that prefix (Codex: a fork;
  Claude: a fresh session over the same system prompt), then discard it. One
  cycle never sees another's turns.
- **Re-prime** only when the prime hash changes (default: sha256 of
  instructions and context; callers pass layer content hashes), after idle
  eviction, or after process loss. Those are the only cold paths, and on Codex
  they stay off the decision's critical path: a miss runs the decision inline on
  a fresh thread (context + input, same instructions) and primes in the
  background. A key whose primed context is replaced before it ever served is
  volatile and primes again only once its context repeats. On Codex,
  `prime(spec)` primes a key ahead of its first decision. With `priming: 'explicit'`,
  a roster owner chooses which keys to retain. An uncached request runs inline
  without replacing another revision. `isPrimed(spec)` checks the installed key,
  revision and process generation. Subscription startup checks the selected model
  and reasoning effort against the signed-in account. Primer and decision turns
  check the model reported by the new thread before sending input.
- **Concurrency**: decisions on one key run concurrently (forks are independent);
  priming is deduplicated per key and context. `maxBackgroundPrimes` (Codex,
  default 2) bounds primer turns outside the decision slots.
- **Hedging** (`hedgeAfterMs`, Codex): a decision still running after the
  threshold starts the same input on a second branch; the first to finish wins
  and the other is interrupted off the result path (`hedged` / `hedge-settled`
  events). It trims per-request tails for a duplicate request on the slow
  fraction; it cannot help when the provider stalls every request at once.
- **Service tier** (`serviceTier`, Codex, opt-in): gpt-6-luna `fast` measured
  p50 2.23 s vs 2.52 s with no tier; it may consume usage faster.

| | Codex (`CodexPrimedSessions`) | Claude (`ClaudePrimedSessions`) |
|---|---|---|
| Process | one `codex app-server` per account hosts every key as a thread | one CLI process per conversation |
| Prime | persisted `thread/start` + primer turn | nothing sent: instructions and context form the appended system prompt |
| Reset | `thread/fork` (ephemeral) through the primer turn, restating the instructions | a fresh `--no-session-persistence` session with the same system prompt |
| Warm path | fork ≈ 60–90 ms, then the turn | pre-spawned spare session: no process start |
| Prompt cache | the provider keys its cache per conversation | `CLAUDE_DECISION_CACHE_ENV`: the system prompt cached for 1 h, the messages (each decision's input) for 5 min |
| Cleanup | fork unsubscribed; primed thread deleted on eviction/close; orphans in the private cwd swept at start | nothing is persisted |
| Text-only | features, plugins, notify, project docs, tool instructions disabled; read-only sandbox; approvals never; run on a private `CODEX_HOME` prepared with `linkCodexLogin` (the user's AGENTS.md, memories and MCP servers live in theirs) | `--safe-mode --tools "" --strict-mcp-config …` |
| Violations | a thread reporting `instructionSources` → refused before any turn; non-text item, MCP startup or server request → interrupt, recycle process | tool activity → decision fails |

Why fork and not rollback: codex-cli 0.155.1 refuses rollback on both thread
kinds (above), and ephemeral threads cannot be forked ("no rollout found"), so
the primed thread is persisted and each cycle forks it. A fork that does not
restate `baseInstructions`/`developerInstructions` runs on Codex's default
prompt (10.8k instead of 6.6k input tokens) and misses the cache.

A violation or an unacknowledged interrupt recycles the Codex process: every
decision in flight on it fails at once (`transport`), and the next decision on
each key re-primes on a fresh process.

Decisions on one key run concurrently on both runtimes and are bounded across keys
(`maxConcurrent`: 8 on Codex, 1 on Claude); only priming is serialized per key. Claude: the first decision
takes the key's spare session, an overlapping one starts its own (a process
start), and one spare is kept afterwards. Overlapping first decisions on a cold
key each write the system prompt, since the cache fills only when the first
request lands; at `maxConcurrent` 1 that cannot happen. A key replaced or evicted
while decisions still run on it is reported evicted when the last one finishes.

Why the system prompt on Claude (2026-11-18): Claude Code caches the system
prompt and the messages under separate lifetimes, and a primed transcript put
the stable context in a message, so it could not outlive the five-minute
message cache without every decision's input also being written for an hour.
Measured on Foundry's own Warden receipts, cache writes were 85% of decision
cost; verified live on claude 2.1.327, a second decision reads the whole system
prompt from cache and writes only its input, as a 5-minute write.
`DecisionRequest.signal` cancels: a waiting decision is refused before dispatch,
a running one is interrupted and reports settlement from the acknowledgment or
the process exit.
`onAdmission` runs before the native write; `DecisionError` states whether
anything was dispatched and whether the turn is settled (terminal observed or
process exit observed). Blocked limits refuse before dispatch; there is no
fallback and no retry.

## Claude subagent decisions (`ClaudeSubagentSessions`)

One Claude CLI process per group (a Foundry thread) serves its decision roles as subagents, instead of a process per role. Each role is a custom agent (`--agents`) whose system prompt is the base instructions, the role's instructions and its stable context, read from the prompt cache. Decisions of a group arriving within `batchWindowMs` (25 ms) fan out in one dispatcher turn (`--tools Agent`, on the configured `model`): the dispatcher calls the Agent tool once per listed member, and a PreToolUse hook replaces each call's prompt with that member's exact input and denies any call it cannot match. Members settle on their own task frames (`task_notification`, the subagent's forwarded text), so a decision never waits for the dispatcher's wrap-up, which is interrupted once every member answered; the turn is then rewound (`rewind_conversation`), so each fan-out starts from an empty conversation. A member the dispatcher skipped is sent in one more fan-out, then refused unsent. A deadline or abort refuses an unsent member and stops a running subagent (`stop_task`). Batches above `maxMembers` (12, measured: all answers at 3.9 s for 8, 4.4 s for 12, 7.9 s for 23) split evenly across up to `maxSessionsPerGroup` (6) fan-out side sessions, which also serve overlapping fan-outs. A changed role definition starts a side session holding it. Measured 2026-10-12 (CLI 2.1.296): one side session is about 210 MB idle and 300–320 MB with 23 subagents running.

**Pre-started members (`prestart`, `DecisionRequest.standby`).** A group can keep its roles pre-started, so a decision starts without any dispatch. Each role also has a standby variant whose only tool is `mcp__foundry__moment`, served by the host as an SDK MCP server over the control channel (`mcp_message`). A standby fan-out (foreground, off any decision's path) starts every role with the group's standby context (in Foundry, the thread's own context, refreshed when a turn lands). Each member calls `moment` at once, and the host holds the call open (`MCP_TOOL_TIMEOUT` set to a day). A decision whose `standby` equals a spare's context is admitted, then answers that call with its `input`, so all such members continue in parallel with no dispatcher on the path. A spare serves one decision, which keeps each call fresh: what is pre-started is the composed context, never an earlier conversation. Each role keeps `sparesPerRole` (2) spares, each copy in its own standby side session, so a burst of decisions on one role (several guards in one turn) is served while the used copy refills. A decision takes the spare whose side session has the fewest free spares left, so a trigger empties whole side sessions. Refills are staggered so one copy of every role is always serving: used copies refill in a free standby side session (at most two beyond the full copy sets), while a partly used standby turn keeps serving its unused spares. It ends, and its side session is reused, once every spare is done, or once nothing it serves is in flight and every role it still holds has another held copy. New standby context retires the old spares (their turn ends once no decision uses them). A decision with no matching spare fans out with the standby context in front of its input, in a fan-out side session: standby side sessions never take a fan-out, and `maxSessionsPerGroup` bounds fan-out side sessions only. A group idle for `idleMs`, or released (`releaseGroup`, a closed thread), lets its spares go.

Measured live 2026-10-14 (CLI 2.1.299, Haiku 5.5, 25 roles, `maxMembers` 6, `scripts/measure-subagents.ts`): a trigger on all 25 served by spares took 2.5 s the first time, 1.7 s after a hold and 1.8 s after new standby context, against 7.2 s for a fan-out; 15 processes (10 standby, 5 fan-out), 3.9 GB in all.

## Live measurements (2026-09-24, this machine)

`bun scripts/measure-primed.ts --runs 5 --model gpt-6-luna --effort low --claude haiku`,
a 150-rule domain context and a one-line question per decision:

| Path | Warm latency (median, range) | Input tokens | Cached |
|---|---|---|---|
| `codex exec --ephemeral` per decision (Foundry today, without its per-call `codex login status`) | 3.9 s (3.6–8.0 s) | 11,299 | 5,888–11,008 |
| Codex primed (fork per cycle) | 2.45 s (2.4–4.0 s) | 7,416 | 1,792–6,912 |
| Claude primed, haiku (spare fork per cycle; measured before the system-prompt change) | 1.95 s (1.8–2.4 s) | 7,110 | 7,100 |

Cold primes: Codex 2.8–12.8 s (one extra model turn, off the critical path).
Claude no longer has a primer turn: its first decision on a key writes the
system prompt to the cache inside that decision's turn.

Under a full fan-out (Foundry: classifier, router, Cartographer and six experts
at once on one process), a warm Codex decision takes p50 3.5 s, p95 5.5 s; a
round costs its slowest decision. One process vs three made no difference
(turn p50 2.6 s either way), so the tail is provider-side.
Codex turn time is dominated by the model (≈2.3–2.6 s at `low`); the branch
itself costs 55–90 ms. Codex prefix-cache hits vary between runs (the provider
keys its cache per conversation); Claude reads the whole primed prefix every time.

## Pools, routing, limits, continuity

`SubscriptionPool` treats each login as an **instance** of a transport:
`{ id, transport, profileDirectory (CODEX_HOME / CLAUDE_CONFIG_DIR), continuationKey,
organizationIds, models, concurrencyLimit, priority }`.

- **Routing** (`rankCandidates`, ported from Foundry's draft account-routing policy
  a60c664): deterministic, from observed limits, priority, active leases and local
  health. Every exclusion carries a reason (`PoolExhaustedError.excluded`). The
  draft's repository entry point `rankSubscriptionAccounts` and `repositoryIdentity`
  are kept intact with its tests.

### Ordering

Ordering is an ordered list of terms over the fields projected onto each eligible
candidate, in `@inixiative/json-rules`' `OrderBy` vocabulary (`{ field, dir }[]`) —
the same type Kingdom stores on a capacity pool, so one spec travels between them.
`id` is always the final term, so ranking is total and reproducible. A term may omit
`dir` and take the direction that puts the better candidate first.

| Field | Meaning | Natural direction |
|---|---|---|
| `priority` | instance `priority`, absent is 0 | `asc` (lower serves first) |
| `utilization` | highest window's used + reserved percent | `asc` |
| `quartile` | `utilization` floored into 25-point buckets | `asc` |
| `headroom` | `concurrencyLimit - activeRuns` | `desc` |
| `preferred` | is this the request's preferred instance | `desc` |

Named strategies are presets over that list; `request.ordering` takes a name or an
explicit term list, and the resolved terms come back on the ranking and on the
`allocated` event.

| Strategy | Terms |
|---|---|
| `quartile-balanced` (default) | `quartile`, `preferred`, `utilization` |
| `owner-first` | `preferred`, `utilization` |
| `priority-balanced` | `quartile`, `priority`, `preferred`, `utilization` |
| `priority-strict` | `priority`, `utilization` |
| `least-used` | `utilization` |

`priority-balanced` and `priority-strict` differ in what priority outranks: under
`balanced` load decides between tiers a quartile apart and priority decides within
one, so a tier-2 login at 10% beats tier-1 at 60% but loses to tier-1 at 20%. Under
`strict` the top tier serves until it is excluded, then work spills to the next.

Ordering is evaluated by json-rules' `orderRecords`, so the same spec means the
same thing wherever it is stored or compiled, and NULLs sort last on every rail.
The final `id` term compares UTF-16 code units, which matches Postgres `C` /
`ucs_basic` but not a locale collation such as `en_US.UTF-8`: with mixed-case or
non-ASCII instance ids the JS and SQL rails can break an exact tie differently.
Lowercase ids, including uuids, are unaffected.

### Eligibility, billing and unknown limits

**Eligibility is separate from ordering.** `pinned` (with `preferredInstanceId`)
makes every other instance ineligible as `not-pinned` — it is a filter, not a sort,
and composes with any term list.

`allowedBilling` decides which billing modes may serve, and defaults to
`['subscription']`: spending real money is the caller's decision, never a routing
default, and a widened request never implies the other mode. Anything outside it is
excluded as `billing`. Kingdom passes `['api-key']`, where a run's spend is bounded
by its allocation policies rather than by a provider's subscription window.
Widening billing relaxes no other gate.

Unknown, stale, future or reset-crossing limit observations mean routing has no
capacity reading for an instance; `unknownUtilization` decides what that means:

- `exclude` (default) suits provider-enforced subscription windows, where an unread
  login may already be exhausted and sending work there fails the turn.
- `rank-last` suits capacity whose spend is bounded elsewhere — Kingdom gates on
  allocation policies — where a never-observed instance must stay usable. Its
  `utilizationPercent` and `quartile` are null, and a null never outranks a known
  reading on the same term. `blocked`, `exhausted`, `occupied` and the authority
  filters still exclude.

`rank-last` widens what counts as *unknown*, never what counts as *available*:

- A window that is readable and at or over 100% exhausts the instance even when
  another window is unreadable.
- A structurally impossible reading — negative, over 100, `NaN`, null — is
  `invalid` under both policies. Corrupt is not unknown.
- An instance is unknown only when a reading is genuinely missing or stale, and a
  single unreadable window makes the whole instance unknown rather than reporting
  the readable windows' maximum as if it were the true figure.

Under `owner-first` a preferred instance with an unknown reading is still tried
first, because `preferred` outranks `utilization` in that preset. Put
`utilization` or `quartile` first if an unknown reading should lose.

### Limits, leases, health, continuity and attribution

- **Limits**: `open()` refreshes instances whose limits are missing, older than
  the observation age, past a window reset, or blocked past their cooldown, with
  `probeCodexLimits` / `probeClaudeLimits` (no model turn). A poll that fails or
  returns nothing is not repeated for `probeCooldownMs`. Sessions opened by the pool
  feed their `rate_limit` events back. A window without a reported reset time counts
  as current. A caller that observes capacity the native probes cannot read supplies
  `options.probe` and returns its own `LimitSnapshot`: the pool decides, the caller
  provides the reading.
- **Leases** end when the session ends, is killed (even before start) or fails to
  start; a session whose lease ended cannot restart outside the pool. The profile
  variable is always pinned, so caller env cannot move a leased session to another login.
- **Health**: `reportFailure` cools an instance down (doubling, max 10 min); a
  completed turn clears it.
- **Continuity** (`continueOn`): a thread moves to another instance only when both
  transports resume natively, the instances share a continuation key and the old
  session has no native work of unknown outcome. The default key is the native
  history home (`codex:home:<dir>`, `claude:home:<dir>`), so two logins share
  continuity only where the caller arranged shared history. Refusals are explicit
  (`ContinuityError.reason`). Moving between providers is not continuity.
- **Attribution**: pool events (`allocated`, `released`, `limits`, `failure`,
  `exhausted`, `handoff`, `handoff-refused`) name instances and leases, never credentials.

## Migration notes for Foundry

- Decisions: replace per-decision `codex exec` with one `CodexPrimedSessions`
  per decision profile. Key by auxiliary session id + a hash of the role
  instructions (advice and guard share an aux id with different prompts). Prime
  with the role instructions and the stable layer content; send only the
  per-cycle input. Keep the scheduler's priority and fairness; its concurrency is
  now turns on one warm process, not processes.
- Account routing: use `SubscriptionPool` / `rankCandidates` rather than landing
  the draft `routing/subscription-routing.ts` in Foundry. Decision profiles become
  pool instances; `maxConcurrent` becomes per-instance `concurrencyLimit` plus the
  caller's own global cap.
- Existing `ClaudeCodeSession`/`CodexAppServerSession` behavior is unchanged unless the new
  options are used; `interrupt()` still only releases the local waiter.
