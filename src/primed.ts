// ---------------------------------------------------------------------------
// Primed decision sessions — one live, warm session per middleware role
// ---------------------------------------------------------------------------
//
// Each key (Foundry: `${threadId}:aux:${role}`) holds its stable context: role
// instructions plus owned content. That is the cached prefix: Codex primes it
// into a persisted thread and forks it per decision; Claude holds it in the
// system prompt and runs each decision in a fresh session over it. Either way a
// decision is discarded after it answers, so one cycle never sees another's
// turns. A key is primed again only when its prime hash changes, after eviction,
// or after its process is lost; those are the only cold paths.
//
// Decisions are text-only: the launch policy removes tool surfaces, and any
// tool, command or approval activity is a violation that fails the decision.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type { SessionTokens } from './harness-session';
import type { LimitSnapshot } from './limits';

export interface PrimeSpec {
  /** Session identity. One live primed session per key. */
  readonly key: string;
  /** Role instructions (developer/system role). */
  readonly instructions: string;
  /**
   * Stable owned context (layer content). May be empty. Codex primes it as data in the user role;
   * Claude holds it in the system prompt, which is cached apart from each decision's input.
   */
  readonly context?: string;
  /** Content hash of instructions and context. Re-primes when it changes. Default: sha256 of both. */
  readonly hash?: string;
}

export type PrimedRuntime = 'codex' | 'claude' | 'gemini';

export interface DecisionAdmission {
  readonly admissionId: string;
  readonly key: string;
  readonly runtime: PrimedRuntime;
  /** Native identity of the branch the decision will run on, when known before the write. */
  readonly threadId?: string;
}

/** One settled `before` turn of a decision. */
export interface DecisionBeforeTurn {
  /** Its position in `DecisionRequest.before`. */
  readonly index: number;
  /** The model's reply. */
  readonly content: string;
  /** This turn's own usage. */
  readonly tokens?: SessionTokens;
}

export interface DecisionRequest {
  /** The per-cycle input, run on top of the primed state. */
  readonly input: string;
  /**
   * User messages sent in order, each its own turn, on the decision's session before `input`
   * (GeminiPrimedSessions). Every other host refuses a non-empty list unsent (`violation`,
   * `not-dispatched`).
   */
  readonly before?: readonly string[];
  /**
   * Called as each `before` turn settles, before the next message is sent. A throw (or rejected
   * promise) ends the decision there and reaches the caller as thrown, not as a DecisionError.
   */
  readonly onBeforeTurn?: (turn: DecisionBeforeTurn) => void | Promise<void>;
  /** Bounds the whole decision, `before` turns included. */
  readonly timeoutMs?: number;
  /** Required registration before the native write; a rejection means nothing was dispatched. */
  readonly onAdmission?: (admission: DecisionAdmission) => void | Promise<void>;
  /** JSON Schema constraining the final message (Codex only). */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Cancel: refused before dispatch, or the running turn is interrupted and settled. */
  readonly signal?: AbortSignal;
  /** Decisions of one group share a side session (ClaudeSubagentSessions): a Foundry thread. */
  readonly group?: string;
  /**
   * The group's current context, which precedes `input` (ClaudeSubagentSessions): a member
   * pre-started with exactly this context receives only `input`; otherwise both are sent.
   */
  readonly standby?: string;
  /**
   * Served only by a member already holding this exact standby (ClaudeInSessionDecisions):
   * with none held, or if the held one cannot serve it, the decision is refused unsent
   * (`not-held`, `not-dispatched`) instead of starting a member cold.
   */
  readonly heldOnly?: boolean;
}

export interface DecisionResult {
  readonly key: string;
  readonly admissionId: string;
  readonly content: string;
  /** The `input` turn's own usage, never a sum with `beforeTokens`. */
  readonly tokens?: SessionTokens;
  /** Each `before` turn's own usage, in order. Present only when `before` was non-empty. */
  readonly beforeTokens?: readonly (SessionTokens | undefined)[];
  /** Model the runtime reported serving the session. */
  readonly model?: string;
  readonly threadId?: string;
  readonly turnId?: string;
  /**
   * `warm`: served from the key's primed state (Codex: a fork of its primed thread; Claude: a key whose
   * system prompt an earlier decision already sent). `cold`: the first decision for this context, which on
   * Claude writes the system prompt to the prompt cache unless one is still cached.
   */
  readonly prime: 'warm' | 'cold';
  /** A second branch was started for this slow decision; the result is the first to finish. */
  readonly hedged?: boolean;
  /** The runtime fell back from websockets to HTTPS during this decision's turn. */
  readonly transportFallback?: boolean;
  readonly timing: {
    readonly waitMs: number;
    readonly primeMs: number;
    readonly branchMs: number;
    /** From the first message sent to the final answer, `before` turns included. */
    readonly turnMs: number;
  };
}

export type DecisionFailure =
  | 'closed'
  | 'busy'
  /** `heldOnly`: no member held this standby, or the held one was lost before delivery. */
  | 'not-held'
  | 'admission'
  | 'rate-limited'
  | 'auth'
  | 'timeout'
  | 'aborted'
  | 'violation'
  | 'transport'
  | 'native-failed'
  | 'prime-failed'
  /** The runtime does not serve the model; the cause is a NativeModelMissingError. */
  | 'model-missing';

/**
 * `dispatch: "not-dispatched"`: no model input was written for this decision.
 * `settled: false`: a native turn may still be running; its process is being recycled.
 */
export class DecisionError extends Error {
  constructor(
    message: string,
    readonly reason: DecisionFailure,
    readonly dispatch: 'not-dispatched' | 'attempted',
    readonly settled: boolean,
    readonly admissionId?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DecisionError';
  }
  /** A second branch was started for this decision before it failed; both were stopped. */
  hedged?: boolean;
}

/** The refusal a host without `before` turns owes a request that has them, so none is dropped unseen. */
export function refuseBefore(request: DecisionRequest): DecisionError | undefined {
  if (!request.before?.length) return undefined;
  return new DecisionError(
    'This host does not support `before` turns',
    'violation',
    'not-dispatched',
    true,
  );
}

export type PrimedEvent =
  | { readonly type: 'process-started'; readonly generation: number; readonly ms: number }
  | { readonly type: 'process-recycled'; readonly generation: number; readonly reason: string }
  | { readonly type: 'primed'; readonly key: string; readonly hash: string; readonly ms: number }
  | {
      readonly type: 'evicted';
      readonly key: string;
      readonly reason: 'idle' | 'capacity' | 'reprime' | 'requested' | 'process-lost' | 'close';
    }
  | {
      readonly type: 'decision';
      readonly key: string;
      readonly prime: 'warm' | 'cold';
      readonly ms: number;
      readonly cacheRead?: number;
      readonly input?: number;
    }
  | {
      /** A pre-started member's standby turn, until its moment (or its end): what pre-starting costs. */
      readonly type: 'standby';
      readonly key: string;
      readonly input: number;
      readonly output: number;
      readonly cacheRead: number;
      readonly cacheWrite: number;
    }
  | { readonly type: 'limits'; readonly limits: LimitSnapshot }
  | { readonly type: 'violation'; readonly key: string; readonly detail: string }
  | { readonly type: 'hedged'; readonly key: string; readonly afterMs: number }
  | { readonly type: 'transport-fallback'; readonly key: string }
  | {
      /**
       * An in-session role's members keep ending before they hold (`InSessionCapacity.rolesDown`):
       * once, when it goes down. `key` is its decision key, `role` its definition name.
       */
      readonly type: 'role-down';
      readonly key: string;
      readonly role: string;
      readonly failedStarts: number;
      readonly retryAt: number;
    }
  | {
      /** A role that was down holds a member again: once, when it recovers. */
      readonly type: 'role-recovered';
      readonly key: string;
      readonly role: string;
    }
  | {
      /**
       * An in-session builder or dispatcher ended unasked: not recycled and empty, not during close.
       * `agentsStarted` is how many of its own agents had started running.
       */
      readonly type: 'starter-ended';
      readonly starter: 'builder' | 'dispatcher';
      readonly status: string;
      readonly agentsStarted: number;
    };

export interface PrimedSnapshot {
  readonly runtime: PrimedRuntime;
  readonly closed: boolean;
  readonly generation: number;
  readonly processAlive: boolean;
  readonly sessions: number;
  readonly active: number;
  readonly waiting: number;
  readonly limits?: LimitSnapshot;
  /** What an in-session host holds right now (ClaudeInSessionDecisions). */
  readonly capacity?: InSessionCapacity;
}

/**
 * What an in-session host holds that no other reading exposes. Setup status and held roles are
 * `setup` and `holding()`; decisions in flight are the snapshot's `active` and `waiting`.
 */
export interface InSessionCapacity {
  /** Spawns the CLI refused at its subagent cap, waiting for a slot to go out again. */
  readonly awaitingSlot: number;
  /** Spares whose dispatcher ended: they still serve but never end (`maxOrphans` caps them). */
  readonly orphans: number;
  /** Past `maxOrphans`: the session no longer serves decisions in-session. */
  readonly orphanedOut: boolean;
  /**
   * Roles whose members ended before they ever held, 3 or more times in a row: each waits before
   * its next start (`retryAt`, epoch ms; past while that start runs) until a member of it holds.
   */
  readonly rolesDown: ReadonlyArray<InSessionRoleDown>;
}

export interface InSessionRoleDown {
  /** Its decision key, as the latest roster named it. */
  readonly key: string;
  /** Its definition name (the hash of its composed text). */
  readonly role: string;
  /** Starts in a row that ended before holding. */
  readonly failedStarts: number;
  readonly retryAt: number;
}

export interface PrimedSessions {
  readonly runtime: PrimedRuntime;
  decide(spec: PrimeSpec, request: DecisionRequest): Promise<DecisionResult>;
  /** Drop a key's primed session; the next decision re-primes it. */
  evict(key: string): Promise<void>;
  /** Keep these roles of a group pre-started, holding this standby context (ClaudeSubagentSessions). */
  prestart?(group: string, entries: ReadonlyArray<{ spec: PrimeSpec; standby: string }>): void;
  /** A group is done (its thread closed): stop what it holds (ClaudeSubagentSessions). */
  releaseGroup?(group: string): Promise<void>;
  limits(): LimitSnapshot | undefined;
  snapshot(): PrimedSnapshot;
  close(): Promise<void>;
}

const STANDING_CONTEXT_HEADING = 'Standing context for the decisions that follow:';

/** Compose role instructions with optional standing owned context for system-prompt primed hosts. */
export function composeStandingContext(spec: Pick<PrimeSpec, 'instructions' | 'context'>): string {
  return spec.context
    ? `${spec.instructions}\n\n${STANDING_CONTEXT_HEADING}\n\n${spec.context}`
    : spec.instructions;
}

export function primeHash(spec: PrimeSpec): string {
  return (
    spec.hash ??
    createHash('sha256')
      .update(spec.instructions)
      .update('\0')
      .update(spec.context ?? '')
      .digest('hex')
  );
}

/** FIFO counting semaphore with deadline-bounded waits. */
export class Slots {
  private _active = 0;
  private _waiters: Array<{
    grant(): void;
    fail(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  constructor(
    private readonly _limit: number,
    private readonly _options?: {
      readonly timeoutReason?: DecisionFailure;
      readonly timeoutMessage?: string;
    },
  ) {
    if (!Number.isSafeInteger(_limit) || _limit < 1)
      throw Error('Concurrency limit must be a positive integer');
  }
  get active() {
    return this._active;
  }
  get waiting() {
    return this._waiters.length;
  }
  acquire(deadline: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted)
      return Promise.reject(
        new DecisionError('Decision aborted before dispatch', 'aborted', 'not-dispatched', true),
      );
    const release = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = this._waiters.shift();
        if (next) {
          clearTimeout(next.timer);
          next.grant();
        } else this._active--;
      };
    };
    if (this._active < this._limit) {
      this._active++;
      return Promise.resolve(release());
    }
    return new Promise((resolve, reject) => {
      const leave = (error: DecisionError) => {
        const index = this._waiters.indexOf(waiter);
        signal?.removeEventListener('abort', onAbort);
        if (index >= 0) {
          this._waiters.splice(index, 1);
          clearTimeout(waiter.timer);
          reject(error);
        }
      };
      const onAbort = () =>
        leave(
          new DecisionError('Decision aborted before dispatch', 'aborted', 'not-dispatched', true),
        );
      const waiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(release());
        },
        fail: (error: Error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
        timer: setTimeout(
          () =>
            leave(
              new DecisionError(
                this._options?.timeoutMessage ?? 'Decision expired waiting for a session slot',
                this._options?.timeoutReason ?? 'busy',
                'not-dispatched',
                true,
              ),
            ),
          Math.max(0, deadline - Date.now()),
        ),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this._waiters.push(waiter);
    });
  }
  /** A slot only if one is free now (never queues). */
  tryAcquire(): (() => void) | undefined {
    if (this._active >= this._limit || this._waiters.length) return undefined;
    this._active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this._waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.grant();
      } else this._active--;
    };
  }

  /** Reject every waiter (close). Held slots are released by their owners. */
  drain(error: Error): void {
    for (const waiter of this._waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.fail(error);
    }
  }
}

export interface PreDispatchOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMessage: string;
  readonly admissionId?: string;
  readonly isClosed?: () => boolean;
  readonly onAbandoned?: () => void;
}

/** Wait for `task` until `deadline` or `signal`; neither cancels `task`. Fires `onAbandoned` only on expiry or abort. */
export function awaitPreDispatch<T>(
  task: Promise<T>,
  deadline: number,
  options: PreDispatchOptions,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abandon = (error: DecisionError) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      options.onAbandoned?.();
      reject(error);
    };
    const onAbort = () => {
      const closed = options.isClosed?.() ?? false;
      abandon(
        new DecisionError(
          closed ? 'Primed sessions closed' : 'Decision aborted before dispatch',
          closed ? 'closed' : 'aborted',
          'not-dispatched',
          true,
          options.admissionId,
        ),
      );
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(
      () =>
        abandon(
          new DecisionError(
            options.timeoutMessage,
            'timeout',
            'not-dispatched',
            true,
            options.admissionId,
          ),
        ),
      Math.max(0, deadline - Date.now()),
    );
    options.signal?.addEventListener('abort', onAbort, { once: true });
    task.then(
      (value) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Per-key serialization: a key's tasks run one at a time, in order. */
export class KeyedQueue {
  private _tails = new Map<string, Promise<void>>();
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prior = this._tails.get(key) ?? Promise.resolve();
    const result = prior.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this._tails.set(key, tail);
    void tail.then(() => {
      if (this._tails.get(key) === tail) this._tails.delete(key);
    });
    return result;
  }
  get size() {
    return this._tails.size;
  }
}
