// ---------------------------------------------------------------------------
// HarnessSession — provider-agnostic interface for long-lived agent sessions
// ---------------------------------------------------------------------------
//
// A HarnessSession wraps a live agent subprocess (Claude Code, Codex, Cursor)
// with bidirectional JSON streaming. One process startup per session, then
// messages flow as JSON lines over stdin/stdout.
//
// This is NOT an LLMProvider. LLMProvider is stateless (complete → result).
// HarnessSession is stateful: it owns a running process, tracks turns,
// captures every event for Oracle, and supports fork/interrupt.
//
// Implementations: ClaudeCodeSession, CodexAppServerSession,
// ClaudeAgentSdkSession, MuseSession. How a model is reached is the session's transport
// (see transport.ts); every transport implements this one contract.
// ---------------------------------------------------------------------------

import type { LimitSnapshot } from './limits';
import type { TransportDescriptor } from './transport';

// ---------------------------------------------------------------------------
// Event taxonomy — classified events from the agent stream
// ---------------------------------------------------------------------------

/** IDs are native only when observed. admissionId is generated locally, never a native turn ID. */
export interface SessionIdentity {
  readonly admissionId?: string;
  readonly nativeSessionId?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly itemId?: string;
  readonly callId?: string;
  readonly messageId?: string;
  readonly rpcRequestId?: number;
  readonly correlation?: 'native-turn' | 'ordered-stream' | 'unknown';
}
export type NativeOutcome = 'unknown' | 'completed' | 'failed';
export interface NativeTerminal {
  readonly type: string;
  readonly eventId?: string;
  readonly turnId?: string;
  readonly subtype?: string;
  readonly reason?: string;
  readonly apiErrorStatus?: number;
}
export interface SessionAttempt extends SessionIdentity {
  readonly nativeOutcome: NativeOutcome;
  readonly localOutcome: 'pending' | 'resolved' | 'rejected';
  readonly dispatch: 'not-dispatched' | 'attempted';
  readonly transportOutcome: 'open' | 'failed' | 'closed';
  readonly terminal?: NativeTerminal;
  readonly rpcOutcome?: 'pending' | 'resolved' | 'failed' | 'unknown';
  readonly localFailure?:
    | 'timeout'
    | 'interrupt-request'
    | 'transport'
    | 'rpc'
    | 'validation'
    | 'blocked'
    | 'killed'
    | 'unrecognized-terminal'
    | 'registration'
    /** The session detached to a later process, which settles this turn (`SessionDetached`). */
    | 'detached'
    /** Never written: handed back to the caller at detach, to send after the restart (`SessionReturned`). */
    | 'returned';
  readonly content: string;
  readonly events: readonly SessionEvent[];
  readonly tokens?: SessionTokens;
}
/**
 * The session detached while this was still with the CLI (a turn in flight, a steer written): the
 * CLI keeps running it, and the session rebuilt from the snapshot settles it. Not a failure.
 */
export class SessionDetached extends Error {
  constructor(
    message = 'Session detached; the CLI keeps running this and a later session settles it',
  ) {
    super(message);
    this.name = 'SessionDetached';
  }
}

/**
 * The session is detaching or detached, and this send or steer was never written: the caller holds
 * it and sends it after the restart. Not a failure.
 */
export class SessionReturned extends Error {
  constructor(message = 'Session detaching; this was not written and is handed back') {
    super(message);
    this.name = 'SessionReturned';
  }
}

/** A rejected local send can still have a later native terminal; read attempt again to reconcile. */
export class SessionTurnError extends Error {
  constructor(
    message: string,
    private readonly evidence: () => SessionAttempt,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SessionTurnError';
  }
  get attempt(): SessionAttempt {
    return this.evidence();
  }
}

/**
 * The native binding a session was told to resume was not found by the runtime, from this
 * session's cwd and config home: Claude found no transcript ("No conversation found with session
 * ID": cleaned up, deleted, or kept under another project directory or `CLAUDE_CONFIG_DIR`), or
 * Codex found no rollout ("no rollout found for thread id": deleted, or under another
 * `CODEX_HOME`), or Muse answered `sessionNotFound` (deleted, under another `XDG_DATA_HOME`, or
 * an ephemeral host that died with it). No turn ran. The caller decides what comes next, typically a fresh session seeded
 * from its own record of the conversation; `cwd` says where the lookup was made.
 */
export class NativeBindingMissingError extends Error {
  constructor(
    readonly runtime: 'claude-code' | 'codex-app-server' | 'muse' | 'acp',
    readonly binding: string,
    message: string,
    readonly cwd?: string,
  ) {
    super(message);
    this.name = 'NativeBindingMissingError';
  }
}

/** The missing-binding error behind a session error, if any (it may ride as a turn error's cause). */
export function nativeBindingMissing(error: unknown): NativeBindingMissingError | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof NativeBindingMissingError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The runtime said the requested model does not exist: Claude's `model_not_found` (404
 * `not_found_error`), Codex's `modelNotFound`, or Muse's "model `<id>` does not exist". Retired
 * models answer the same way, so this is the signal to move a thread to its successor. The turn
 * ran no model work. Plan, access and rate-limit refusals are ordinary failures, never this.
 * Providers word it with an access caveat ("may not exist or you may not have access", Codex's
 * "not supported when using Codex with a ChatGPT account"): for the login in use, the model is
 * not served either way. `model` is the id the session asked for.
 */
export class NativeModelMissingError extends Error {
  constructor(
    readonly runtime: 'claude-code' | 'codex-app-server' | 'muse' | 'acp',
    readonly model: string,
    message: string,
  ) {
    super(message);
    this.name = 'NativeModelMissingError';
  }
}

/** The missing-model error behind a session error, if any (it rides as a turn error's cause). */
export function nativeModelMissing(error: unknown): NativeModelMissingError | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof NativeModelMissingError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export type SessionEventKind =
  | 'text_delta'
  | 'native_status'
  | 'session_start'
  | 'session_end'
  | 'session_compact'
  | 'text'
  | 'tool_use'
  | 'tool_result'
  | 'thinking'
  | 'usage'
  | 'rate_limit'
  | 'result'
  | 'error'
  | 'subagent'
  | 'task';

/**
 * A subagent's lifecycle as the native runtime reports it (kind `subagent`). Claude Code: its
 * `system` task frames for an Agent/Task call. Codex: a collab `spawnAgent` item and its child thread.
 */
export interface SubagentLifecycle {
  readonly phase: 'started' | 'progress' | 'updated' | 'ended';
  /** The native id of the subagent run (Claude task id, Codex child thread id). */
  readonly taskId: string;
  /** The tool call that spawned it, in its parent's stream. */
  readonly toolUseId?: string;
  /** The task that spawned it, when a subagent spawned it (Claude). */
  readonly parentTaskId?: string;
  readonly agentType?: string;
  readonly description?: string;
  /** 1 for a child of the main thread. */
  readonly depth?: number;
  readonly backgrounded?: boolean;
  /** The native status at the end (completed, stopped, failed, killed). */
  readonly status?: string;
  readonly summary?: string;
  /** The task the subagent was given. */
  readonly prompt?: string;
  /** Its own running totals, when the runtime reports them (Claude progress and end frames). */
  readonly usage?: {
    readonly totalTokens: number;
    readonly toolUses?: number;
    readonly durationMs?: number;
  };
}

/**
 * A background task that is not a subagent (kind `task`): Claude Code's `system` task frames for a
 * background shell (`local_bash`), a monitor or a workflow. Like a subagent it can outlive the turn
 * that started it, so its events belong to no admission (`unattributedReason: "task"`).
 */
export interface TaskLifecycle {
  readonly phase: 'started' | 'progress' | 'updated' | 'ended';
  /** The native task id (the id the agent's own task tools name). */
  readonly taskId: string;
  /** The runtime's task type, e.g. `local_bash`. */
  readonly taskType: string;
  /** The tool call that started it, in the session's stream (its command is that call's input). */
  readonly toolUseId?: string;
  readonly description?: string;
  /** The native status at the end (completed, failed, stopped, killed). */
  readonly status?: string;
  readonly reason?: string;
  readonly summary?: string;
}

/** Input excludes cache reads/writes when those disjoint counters are supplied.
 * Thinking is a subset of output; TTL counters are subsets of cacheWrite.
 * Missing optional counters mean the runtime did not report them.
 */
export interface SessionTokens {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  thinking?: number;
  /** Original provider usage, including tags and future fields. Never summed. */
  providerUsage?: Readonly<Record<string, unknown>>;
}

const SESSION_TOKEN_KEYS = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'cacheWrite5m',
  'cacheWrite1h',
  'thinking',
] as const;

/** Sum two token snapshots for one turn (e.g. across steered prompts). Provider usage is the latest snapshot's. */
export function addSessionTokens(
  a: SessionTokens | undefined,
  b: SessionTokens | undefined,
): SessionTokens | undefined {
  if (!a || !b) return b ?? a;
  const sum: SessionTokens = { ...b };
  for (const key of SESSION_TOKEN_KEYS)
    if (a[key] !== undefined || b[key] !== undefined) sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
  return sum;
}

export interface SessionEvent extends SessionIdentity {
  /**
   * Session-history evidence excluded from admission results and state transitions.
   * "session-configuration": a native lifecycle/configuration envelope (Claude system/init)
   * retained with its binding; it belongs to the session, never to an admission, and a
   * repeated one is not evidence of compaction or restart. "duplicate-boundary": an explicit
   * compaction boundary whose native uuid was already recorded.
   */
  readonly unattributedReason?:
    | 'no-admission'
    | 'foreign-session'
    | 'foreign-turn'
    | 'duplicate-terminal'
    | 'after-terminal'
    | 'unrecognized-event'
    | 'session-configuration'
    | 'duplicate-boundary'
    | 'duplicate-tool'
    | 'unmatched-tool'
    | 'malformed-tool'
    | 'account-status'
    | 'subagent'
    | 'task';
  /** Local transport observation, not a native terminal acknowledgment. */
  readonly transportOutcome?: SessionAttempt['transportOutcome'];
  readonly nativeOutcome?: NativeOutcome;
  readonly terminal?: NativeTerminal;
  readonly kind: SessionEventKind;
  readonly timestamp: number;
  /** Text content (for text, thinking, result, error). */
  readonly text?: string;
  /** Tool name (for tool_use). */
  readonly toolName?: string;
  /** Native MCP invocation identity, separate from call ID and SDK request IDs.
   * Display name is mcp__<server>__<tool>; use these fields for exact comparisons. */
  readonly toolServer?: string;
  readonly toolMethod?: string;
  /** Tool input arguments (for tool_use). */
  readonly toolInput?: Record<string, unknown>;
  /** Tool output (for tool_result). */
  readonly toolOutput?: string;
  /** Public text content is retained; unsupported/non-text result payload is omitted. */
  readonly toolOutputOmitted?: boolean;
  /** Exact public tool names from `tool_reference` result blocks (tool search), in order,
   * duplicates preserved; a separately owned guard judges ownership. Absent when none. */
  readonly toolReferences?: readonly string[];
  /** Public type labels of omitted non-text result blocks, in first-seen order; unknown or
   * malformed shapes are "unsupported". Present only when toolOutputOmitted is true. */
  readonly toolOutputOmittedTypes?: readonly string[];
  readonly toolInputOmitted?: string;
  /** Whether the tool call failed (for tool_result). */
  readonly toolError?: boolean;
  /** Compaction source runtime (for session_compact): "claude-code" | "codex" | etc. */
  readonly compactionSource?: string;
  /**
   * The agent runtime's native session ID (e.g. the UUID Claude Code uses
   * as the filename in ~/.claude/projects/<id>.jsonl). External to Foundry —
   * this is NOT the Foundry thread ID. A SessionAdapter maps between the two.
   */
  readonly externalSessionId?: string;
  /** Turn totals on result; request snapshots on usage. Do not sum both. */
  readonly tokens?: SessionTokens;
  /** Account-level usage limits (for rate_limit). Never attributed to an admission. */
  readonly limits?: LimitSnapshot;
  /** Owned, deeply frozen native JSON data (for Oracle introspection). */
  readonly raw?: unknown;
  /**
   * The tool call (in its parent's stream) that spawned the subagent this event came from; absent
   * for the main thread's own events. Every subagent event, its lifecycle included, is outside any
   * admission (`unattributedReason: "subagent"`), so it never touches a turn's content or results.
   */
  readonly parentToolUseId?: string;
  /** A subagent's lifecycle (kind `subagent`). */
  readonly subagent?: SubagentLifecycle;
  /** A background task's lifecycle (kind `task`). */
  readonly task?: TaskLifecycle;
}

/** Result of a single send() — the turn's content plus all classified events. */
export interface SessionResult extends SessionIdentity {
  readonly localOutcome?: SessionAttempt['localOutcome'];
  readonly transportOutcome?: SessionAttempt['transportOutcome'];
  readonly rpcOutcome?: SessionAttempt['rpcOutcome'];
  readonly nativeOutcome?: NativeOutcome;
  readonly terminal?: NativeTerminal;
  readonly content: string;
  readonly events: readonly SessionEvent[];
  readonly tokens?: SessionTokens;
  /** The runtime's native session ID. See SessionEvent.externalSessionId. */
  readonly externalSessionId?: string;
}

/** Full session record for Oracle evaluation. */
export interface SessionDiagnostics {
  /** Counts only: observer exception messages/objects are never retained. */
  readonly observerFailures: { readonly synchronous: number; readonly asynchronous: number };
}
export interface SessionArtifact {
  readonly diagnostics?: SessionDiagnostics;
  readonly attempts?: readonly SessionAttempt[];
  /** Legacy totalTokens contains observed counts only, not proof of complete accounting. */
  readonly accounting?: 'observed-only';
  /** The runtime's native session ID. See SessionEvent.externalSessionId. */
  readonly externalSessionId?: string;
  readonly events: readonly SessionEvent[];
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly turns: number;
  readonly totalTokens: SessionTokens;
  readonly toolCalls: number;
  readonly toolResults: number;
  readonly errors: number;
}

export type SessionEventHandler = (event: SessionEvent) => void;

/**
 * Pre-send hook — wraps or rewrites the outgoing message before it reaches
 * the underlying runtime. Multiple handlers compose in registration order:
 * each sees the previous handler's output. Returns the transformed message
 * (or the same message unchanged).
 *
 * This is how FlowOrchestrator injects delta context per turn: the Librarian
 * computes "what's new since the last injection," formats it as a prefix,
 * and the composed message goes to send().
 */
export type BeforeSendHook = (message: string) => string | Promise<string>;

export const SESSION_IMAGE_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;
export type SessionImageMediaType = (typeof SESSION_IMAGE_MEDIA_TYPES)[number];

/** An image sent with a turn's text, where the transport declares `capabilities.images`. */
export interface SessionImage {
  readonly mediaType: SessionImageMediaType;
  /** The image bytes, base64 (no `data:` prefix). */
  readonly data: string;
}

export interface SessionSendOptions {
  timeout?: number;
  /** Required ownership registration, not an observer. Rejection prevents the native write. */
  onAdmission?: (attempt: SessionAttempt) => void | Promise<void>;
  /**
   * Images sent with the message, in order, as part of the same user turn. Refused (before
   * anything is written) by a transport without `capabilities.images` and for any other media type.
   */
  images?: readonly SessionImage[];
}

/** Images a send may write: a copy of each, or a refusal naming the first one that is not. */
export function sendableImages(
  transport: TransportDescriptor | undefined,
  images: readonly SessionImage[] | undefined,
): SessionImage[] {
  if (!images?.length) return [];
  if (!transport?.capabilities.images)
    throw new Error(`Transport "${transport?.kind ?? 'unknown'}" does not accept image input`);
  return images.map((image, index) => {
    if (!SESSION_IMAGE_MEDIA_TYPES.includes(image?.mediaType))
      throw new Error(`Image ${index + 1}: unsupported media type ${String(image?.mediaType)}`);
    if (typeof image.data !== 'string' || !image.data || /[^A-Za-z0-9+/=]/.test(image.data))
      throw new Error(`Image ${index + 1}: data must be non-empty base64`);
    return { mediaType: image.mediaType, data: image.data };
  });
}

// ---------------------------------------------------------------------------
// Tool gate — per-call decisions from the runtime's native approval channel
// ---------------------------------------------------------------------------

export interface ToolRequest {
  /**
   * `pre-use` (Claude only; Codex has no pre-use stage): before every tool call, in every
   * permission mode (bypass included). Only a deny counts; an allow leaves the runtime's own mode
   * to decide. `permission`: the runtime's own mode would ask the user; the decision is final.
   */
  readonly stage: 'pre-use' | 'permission';
  readonly toolName: string;
  /** `mcp__<server>__<tool>` split, as tool_use events carry it. */
  readonly toolServer?: string;
  readonly toolMethod?: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
  /** Native tool_use id (Claude) or item id (Codex). */
  readonly callId?: string;
  /** The in-flight admission, when one is attributable. */
  readonly admissionId?: string;
  /** The runtime's own description of, or reason for, the call. */
  readonly description?: string;
  /** Claude `can_use_tool` decision_reason: why the runtime's mode escalated to an ask. */
  readonly decisionReason?: string;
  /** Claude `can_use_tool` blocked_path. */
  readonly blockedPath?: string;
  /** Claude subagent id (`agent_id`) when a subagent, not the main thread, makes the call. */
  readonly agentId?: string;
  /**
   * Aborted when the runtime withdraws the request or the session ends; a later decision is
   * discarded. A turn timeout does not withdraw a pending Claude ask; interruptNative() does
   * (the CLI sends control_cancel_request).
   */
  readonly signal?: AbortSignal;
}
export type ToolDecision =
  | {
      readonly behavior: 'allow';
      /**
       * `pre-use` only (Claude): the input the call runs with instead of the one the model wrote
       * (e.g. a subagent's prompt with context appended). The runtime's own mode still decides
       * whether the call runs. Later gates see it as their `toolInput`.
       */
      readonly updatedInput?: Readonly<Record<string, unknown>>;
      /**
       * `pre-use` only (Claude): text the model reads beside the call before it runs (PreToolUse
       * `additionalContext`), the call itself unchanged. Several gates' context joins in order.
       */
      readonly context?: string;
    }
  | { readonly behavior: 'deny'; readonly message: string };
/** Gates compose in registration order: the first deny wins; a thrown or rejected gate denies. */
export type ToolGate = (request: ToolRequest) => ToolDecision | Promise<ToolDecision>;

// ---------------------------------------------------------------------------
// HarnessSession interface
// ---------------------------------------------------------------------------

/** `acknowledged`: the runtime confirmed the stop and the turn reached a native terminal. */
export type NativeInterruptOutcome = 'acknowledged' | 'no-turn' | 'unacknowledged';

/** What became of a push(): `steered` (the runtime took it into the owned turn), `unknown` (sent, never confirmed), `ignored` (not delivered; `reason` says why). */
export type PushOutcome =
  | { readonly outcome: 'steered' | 'unknown' }
  | { readonly outcome: 'ignored'; readonly reason: string };

export interface HarnessSession {
  /** How this session reaches its model, with the capabilities that transport declares. */
  readonly transport?: TransportDescriptor;
  /**
   * Ask the runtime to stop the in-flight turn and wait (bounded) for its
   * acknowledgment. Present only where the transport declares
   * `interrupt: "acknowledged"`. Unlike interrupt(), a confirmed stop settles
   * native ownership through the turn's own terminal.
   */
  interruptNative?(opts?: { timeoutMs?: number }): Promise<NativeInterruptOutcome>;
  /** Poll account usage limits without a model turn. Present where the transport declares `limits.poll`. */
  readLimits?(opts?: { timeoutMs?: number }): Promise<LimitSnapshot | undefined>;
  /**
   * Stop one background task (a `task` lifecycle's `taskId`) through the runtime's own control
   * channel. Its end arrives as the task's `ended` lifecycle. Claude Code: the `stop_task` request.
   */
  stopTask?(taskId: string, opts?: { timeoutMs?: number }): Promise<void>;
  /** One immutable admission snapshot, without copying unrelated session history. */
  inspectAttempt?(admissionId: string): SessionAttempt | undefined;
  readonly admissionProtocol?: 'prewrite-v1';
  readonly diagnostics?: SessionDiagnostics;
  readonly attempts?: readonly SessionAttempt[];
  readonly accounting?: 'observed-only';
  readonly alive: boolean;
  /**
   * The agent runtime's native session ID — external to Foundry.
   * `undefined` until the runtime emits it (typically on the first turn's
   * system init event). Use a SessionAdapter to map between a Foundry
   * thread ID and this external ID.
   */
  readonly externalSessionId: string | undefined;
  readonly events: readonly SessionEvent[];
  readonly turns: number;
  readonly totalTokens: Readonly<SessionTokens>;

  /** Spawn the underlying process. Must be called before send(). */
  start(): Promise<void>;

  /** Send a message. Queued if another turn is in-flight. */
  send(message: string, opts?: SessionSendOptions): Promise<SessionResult>;

  /**
   * Fork: create a new (unstarted) session branching from current state.
   * Caller must call start() on the forked session. A fork starts with a snapshot of the
   * parent's tool gates; gates registered or unregistered afterwards on either side stay local.
   */
  fork(opts?: { cwd?: string; baseContext?: string }): HarnessSession;

  /** Reject the local waiter. No native cancellation acknowledgment is currently implemented. */
  interrupt(): void;

  /** Kill the session process and reject any pending turns. */
  kill(): void;

  /** Subscribe to live events. Returns unsubscribe function. */
  onEvent(handler: SessionEventHandler): () => void;

  /**
   * Register a pre-send transform. Runs in registration order before the
   * message is written to the runtime. Used for per-turn delta injection.
   * Returns an unregister function.
   */
  onBeforeSend(hook: BeforeSendHook): () => void;

  /**
   * Register a tool gate. Present where the transport declares `approvals: "callback"`; the
   * session must be launched for callbacks (Claude: `toolGate: true`; Codex app-server: an
   * `approvalPolicy` other than `never`), otherwise this throws. Forks copy the gates registered
   * at fork() time. Returns an unregister function.
   */
  onToolRequest?(gate: ToolGate): () => void;

  /**
   * Mid-turn push (steer): add input to the owned in-flight turn, where the transport declares
   * `push: "steer"`. It never opens a turn of its own: the pushed text is answered inside the turn
   * it was pushed into, whose send() settles once that turn (and everything pushed into it) ends.
   *
   * Never throws. `ignored` (with an emitted "push_ignored" error event) means nothing was
   * delivered: no owned in-flight turn, the runtime refused, or the transport cannot steer.
   * `unknown` means it was written but the runtime never confirmed it.
   */
  push(payload: { kind: string; text: string }): Promise<PushOutcome>;

  /** Full session record for Oracle evaluation. */
  artifact(): SessionArtifact;
}

/**
 * Concrete types for Bun.spawn with all pipes — also the shape tests mock. The optional members are
 * a keeper-held process's (`spawnThroughKeeper`, `attachKeeper`): one that can outlive this daemon.
 */
export interface PipedSubprocess {
  stdin: {
    write(data: string): void;
    flush(): void;
    end(): void;
    /** Resolves once every write so far reached the CLI's pipe. */
    drained?(): Promise<void>;
  };
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  readonly pid?: number | undefined;
  /** Settles the spawn; a rejection is a failed start. */
  readonly ready?: Promise<void>;
  /** True once detach began: the streams end without the CLI having exited. */
  readonly detached?: boolean;
  /** Leave the CLI running with no daemon attached; returns the last frame handed out. */
  detach?(options: { readonly orphanDeadlineMs: number }): Promise<{ readonly offset: number }>;
  /** Forward frames numbered above `after`, then live (a reattached process starts held). */
  release?(after: number): void;
  /** Settles once the frames spooled while detached are handed out. */
  replayed?(): Promise<void>;
  kill(): void;
}

export type HostPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
