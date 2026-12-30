// ---------------------------------------------------------------------------
// ClaudeInSessionDecisions — decision roles as subagents inside a main session's own process
// ---------------------------------------------------------------------------
//
// The whole tree (the main thread, its subagents, every decision role) is one Claude CLI process.
// The extension attaches to the main session (`ClaudeCodeSession.extend`) before it starts:
//
//   setup      one internal turn asks the main model to start the builders (`foundry-root`,
//              `builders` of them, one by default) in the background. A builder never ends: it
//              calls the host's `next` tool, which the host holds open, and starts what `next`
//              returns: its share of the dispatchers (`foundry-dispatch`), each a generation that
//              starts members (`foundry-warden`) the same way. Three levels is as deep as Claude
//              Code nests subagents (the third cannot spawn; 2.1.328), and each level rebuilds
//              only the one below: a used member by its dispatcher, a dispatcher past its bound
//              by its builder, a builder that ended by a new setup turn. After the setup turn no member
//              activity ever needs a main-model turn: a nested background task ends into its
//              parent, never the main thread (verified live on Claude Code 2.1.300).
//   pinning    every spawn goes through the session's PreToolUse callback, which replaces its
//              prompt with the exact one the host composed, so what a member sees never depends
//              on the root or a dispatcher. Spawns of these agent types from anywhere else are
//              denied; the main agent's own subagents pass to the tool gate untouched.
//   standby    a pre-started member (a spare) holds the host's `moment` call. A decision whose
//              standby context matches answers that call with its input; the member answers
//              through `answer`. A decision with no spare starts a member with its input inline.
//              Each member serves one decision (fresh every call); a used one is started again.
//   slices     the roles are split into `dispatchers` fixed slices, each started by its own
//              dispatcher generation under its builder, so their refills are written at once: a
//              dispatcher writes one Agent call per member as output tokens, so one dispatcher for a
//              large roster is slow to refill (75 members took ~20 s; 2026-11-02).
//   recycle    a dispatcher's context grows with every member it starts. Past a bound its builder
//              starts a new generation of that slice; the old one's held spares are retired as
//              their replacements hold, and it ends into its builder once empty.
//   members    hold no token: every spare of a role starts from the same bytes, so a replacement
//              reads the prompt cache the first one wrote (kept an hour). The host fills a
//              member's token into its `moment` and `answer` calls from the caller's agent id.
//   backoff    a spare that ends before it ever held its `moment` call is a failed start of its
//              role. From the 3rd in a row the role waits before its next start (1 s, doubling to
//              60 s) and is reported down (`capacity.rolesDown`, a `role-down` event) until one of
//              its members holds; other roles are untouched, and setup counts it settled
//              (`degraded`) rather than waiting for its deadline. Orphans' ends never count. A member that dies on arrival is
//              otherwise replaced without bound (a test stand-in looped on it, 23 GB, 2026-11-19).
//
// Agent definitions are generic (no prompt of their own): every member's composed text rides in
// its pinned prompt, so an edit reaches the next spare without relaunching the session.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import type {
  ClaudeAgentDefinition,
  ClaudeSessionExtension,
  ClaudeSessionHost,
} from './claude-code-session';
import {
  DecisionError,
  type DecisionRequest,
  type DecisionResult,
  type InSessionCapacity,
  type PrimedEvent,
  type PrimedSessions,
  type PrimedSnapshot,
  type PrimeSpec,
  refuseBefore,
} from './primed';
import { startsNewMessage } from './starts-new-message';

export const IN_SESSION_SERVER = 'foundry-wardens';
const tool = (name: string) => `mcp__${IN_SESSION_SERVER}__${name}`;
const NEXT = tool('next');
const MOMENT = tool('moment');
const ANSWER = tool('answer');
/** How long a withdrawn member's stop may take, its ack and its end together, before it is left unsettled. */
const STOP_BUDGET_MS = 2_000;
export const IN_SESSION_AGENTS = {
  root: 'foundry-root',
  dispatch: 'foundry-dispatch',
  member: 'foundry-warden',
} as const;
const ROOT_TOKEN = 'root';

/** How long a decision reserved on a spare still starting waits for it before starting its own member. */
const RESERVE_START_MS = 2_000;

/** Max time a stopping last dispatcher is held waiting for its replacement before letting health checks recover. */
const RECYCLE_HOLD_MS = 15_000;

/** Failed starts in a row (spares that ended before they held) after which a role waits before its next. */
const FAILED_STARTS_BEFORE_BACKOFF = 3;

const noHeldSpare = (admissionId?: string) =>
  new DecisionError(
    'No held member for this decision',
    'not-held',
    'not-dispatched',
    true,
    admissionId,
  );

const STARTER = (token: string) =>
  `You start Foundry's internal agents and never answer anything yourself. Call ${NEXT} with token "${token}". ` +
  'Its result is either lines of the form `<agent type> <token>` or an instruction to stop. ' +
  'For lines: call the Agent tool once per line, all calls in one single message, each with subagent_type = the agent type, ' +
  'description = the token, prompt = "-" and run_in_background = true. ' +
  `Then call ${NEXT} with token "${token}" again, whatever those calls returned (an Agent call that fails is Foundry's to handle, never a reason to stop). ` +
  'Repeat until its result tells you to stop. Never write any other text, and never stop on your own: notices about agents that finished need no reply.';

/**
 * The charter of a process that exists only to hold a chorus (Foundry's project Warden host): its
 * system prompt, so the setup message is its stated job and never an instruction out of nowhere.
 * Without it a Haiku main session declined to start nine builders, twice (2026-11-19). A main
 * session that also does a person's work (a thread holding its own Wardens) does not take it.
 */
export const IN_SESSION_HOST_CHARTER =
  "You are the chorus host: a Foundry process whose only job is to hold a project's Wardens, the small " +
  'advisors that read each message of the work. You hold them in three levels: you start the builders, each ' +
  'builder starts its dispatchers, and each dispatcher starts and restarts its Wardens. ' +
  'Foundry sends you internal setup messages that name the builder agents to start. Starting them is your whole task: ' +
  'do exactly what a setup message says, at once, and reply only what it asks. You do no other work, answer no questions ' +
  'and never stop or message those agents yourself.';

/** The token of the `n`th builder ever started in a session (the first keeps the root's name): never reused. */
const rootToken = (n: number) => (n === 0 ? ROOT_TOKEN : `${ROOT_TOKEN}${n + 1}`);

const SETUP = (tokens: readonly string[]) =>
  "This is an internal Foundry setup message, not a message from the user. Start Foundry's builder agents in the background now: " +
  `call the Agent tool once per description, all calls in one single message, each with subagent_type "${IN_SESSION_AGENTS.root}", prompt "-" and run_in_background true. ` +
  `The descriptions: ${tokens.map((t) => `"${t}"`).join(', ')}. ` +
  'Then reply with exactly READY and nothing else. Do not mention this setup later; the agents run for Foundry, not for you.';

// why: builders and dispatchers read it too; "Never start it yourself" made them end without starting their lines.
const INTERNAL_AGENT_DESCRIPTION =
  'Foundry internal. Start it only when Foundry names it to you: in an internal Foundry setup message, ' +
  `or in a line that ${NEXT} returned to you.`;

const STOP = 'Foundry is done with you. Call nothing more; reply with exactly DONE.';
const RETIRED =
  'This standby is retired: there is no moment to assess. Call nothing; reply with exactly OK.';

// A member's prompt carries nothing of its own (no token): every spare of a role starts from the
// same bytes, so a later one reads the prompt cache the first one wrote. The host knows which
// member is calling from the hook's agent id and fills its token into the call (`preToolUse`).
const standbyPrompt = (composed: string) =>
  `${composed}\n\n---\nThe moment to assess has not arrived yet. Call ${MOMENT} now and do nothing else first. ` +
  `Its result is the moment: the rest of your input. Answer it exactly as your instructions and its response protocol say, by calling ${ANSWER} once with your whole answer as text. Then reply with exactly OK.`;

const directPrompt = (composed: string) =>
  `${composed}\n\n---\nAnswer the above exactly as your instructions and its response protocol say, by calling ${ANSWER} once with your whole answer as text. Then reply with exactly OK.`;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export interface ClaudeInSessionConfig {
  /** The members' model (Claude Code agent `model`). */
  model: string;
  effort?: string;
  /** Prepended to every member's composed text. */
  baseInstructions?: string;
  /** Pre-started spares kept per role. Default 1. */
  sparesPerRole?: number;
  /** Default decision deadline. Default 30 s. */
  timeoutMs?: number;
  /** Setup is `degraded` when not every role holds a spare by then. Default 30 s. */
  setupDeadlineMs?: number;
  /** A dispatcher whose context passes this many tokens is replaced. Default 100k. */
  recycleTokens?: number;
  /**
   * Dispatchers running at once, each starting a fixed slice of the roles (a role keeps its slice
   * while it is wanted; a new one joins the smallest). Default 1.
   */
  dispatchers?: number;
  /**
   * Builders (roots) the main session starts, each starting its share of the dispatchers at once,
   * so setup fans out: the main session types `builders` calls and each builder about
   * `dispatchers / builders`; the square root of `dispatchers` makes the two equal. Default 1:
   * on 2026-11-19 a Haiku host with 32 dispatchers and 6 builders held only 4 to 17 of 32 Wardens
   * by its setup deadline (a Sonnet host of the same shape set up in 16 s), cause not found.
   * A dispatcher past its bound is replaced by its builder; a builder that ends is set up again
   * by the main session.
   */
  builders?: number;
  /**
   * Subagents this host may run on top of the user's own concurrent-subagent cap
   * (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`, 20 by default in Claude Code 2.1.300): the root, a
   * dispatcher or two, every held spare and its replacement while the used one finishes, and
   * orphans. The launch raises the cap by this much. Default 76.
   */
  maxSubagents?: number;
  /**
   * Orphaned members (their dispatcher ended unasked) held before the session stops serving
   * decisions in-session. Default 40.
   */
  maxOrphans?: number;
  /** Setup turns per session (the first plus restarts after the root died). Default 2. */
  maxSetups?: number;
  /**
   * The wait before a role's next start once its members have ended before holding 3 times in a
   * row: `initial` after the 3rd, doubling each failed start after, at most `max`. Default 1 s, 60 s.
   */
  failedStartBackoffMs?: { initial: number; max: number };
  onEvent?: (event: PrimedEvent) => void;
  /** Setup progress: drives "setting up your thread" notices. */
  onSetup?: (setup: InSessionSetup) => void;
}

export interface InSessionSetup {
  readonly status: 'starting' | 'ready' | 'degraded';
  readonly startedAt: number;
  readonly readyAt?: number;
  /** When the root started: what precedes it is the main session's own start and first turn. */
  readonly rootStartedAt?: number;
  readonly wardens: { readonly expected: number; readonly held: number; readonly failed: string[] };
  readonly runtime: 'claude-in-session';
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
const zero = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

interface Starter {
  readonly token: string;
  readonly kind: 'root' | 'dispatch';
  readonly prompt: string;
  toolUseId?: string;
  taskId?: string;
  /** Its held `next` call. */
  next?: { requestId: string; rpcId: unknown };
  /** Lines waiting for its next `next`. */
  lines: string[];
  /** Its own context, from its latest usage. */
  context: number;
  /** A dispatcher's builder: the root that started it and starts its next generation. */
  root?: Starter;
  /** Agents of its own that started running: a builder's dispatchers, a dispatcher's members. */
  agentsStarted: number;
  stopping?: boolean;
  ended?: boolean;
  /** A dispatcher whose line went out to the root. */
  issued?: boolean;
  /** A dispatcher's slice of the roles. */
  slice?: number;
  stopSent?: boolean;
  recycleHoldReleased?: boolean;
  recycleHoldTimer?: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  refusals?: number;
}

interface Member {
  readonly spec: PrimeSpec;
  readonly name: string;
  request: DecisionRequest;
  readonly started: number;
  readonly deadline: number;
  admissionId?: string;
  admitted?: boolean;
  spare?: Spare;
  deliveredAt?: number;
  settled: boolean;
  /** Past its deadline or aborted after delivery: its subagent is being stopped. */
  withdrawn?: { message: string; reason: 'timeout' | 'aborted' };
  done: Promise<void>;
  resolve(result: DecisionResult): void;
  reject(error: DecisionError): void;
}

interface Spare {
  readonly token: string;
  /** The role's definition name (hash of its composed text). */
  readonly name: string;
  readonly standbyHash: string;
  readonly prompt: string;
  readonly direct: boolean;
  gen: Starter;
  /** Its line went out in a `next` answer. */
  issued?: boolean;
  toolUseId?: string;
  taskId?: string;
  /** Its held `moment` call. */
  held?: { requestId: string; rpcId: unknown };
  heldAt?: number;
  member?: Member;
  violation?: string;
  /**
   * Its dispatcher ended unasked. It still serves, but it never ends: a nested agent whose parent
   * is gone reports its end (completed or stopped) to the main thread, which wakes the main model
   * (verified on Claude Code 2.1.300). So it is never retired or stopped, and its answer is held.
   */
  orphan?: boolean;
  /** An orphan that answered: held in its `answer` call until the session ends. */
  parked?: boolean;
  /** Superseded by a newer generation or standby: retired once its replacement holds. */
  superseded?: boolean;
  retired?: boolean;
  answered?: boolean;
  /** Its role's failed starts in a row when it was started: spares started together fail as one step. */
  failedStartsAtStart?: number;
  done: boolean;
  model?: string;
  standby: Usage;
  usage: Usage;
  usageMessageId?: string;
}

export class ClaudeInSessionDecisions implements PrimedSessions, ClaudeSessionExtension {
  readonly runtime = 'claude' as const;
  readonly mcpServers = [IN_SESSION_SERVER] as const;
  readonly agents: Readonly<Record<string, ClaudeAgentDefinition>>;
  readonly env: Readonly<Record<string, string>>;
  private readonly _config: ClaudeInSessionConfig &
    Required<
      Pick<
        ClaudeInSessionConfig,
        | 'sparesPerRole'
        | 'timeoutMs'
        | 'setupDeadlineMs'
        | 'recycleTokens'
        | 'maxOrphans'
        | 'maxSetups'
        | 'dispatchers'
        | 'builders'
        | 'failedStartBackoffMs'
      >
    >;
  private _host?: ClaudeSessionHost;
  private _closed = false;
  private _seq = 0;
  private _generation = 0;
  /** The builders: each owns the dispatchers it started (`Starter.root`). */
  private _roots: Starter[] = [];
  /** The current dispatcher generation of each slice. */
  private _current: Array<Starter | undefined> = [];
  /** Each wanted role's slice. */
  private readonly _sliceOf = new Map<string, number>();
  /** Direct members of roles outside every slice go out round-robin. */
  private _nextDirect = 0;
  private readonly _gens = new Map<string, Starter>();
  private readonly _spares = new Map<string, Spare>();
  private readonly _members = new Set<Member>();
  /** Spawns the CLI refused (its subagent cap): they go out again once one of ours ends. */
  private _awaitingSlot: Array<Spare | Starter> = [];
  /** Roles to keep pre-started: definition name → its decision key, composed text and standby. */
  private _desired = new Map<string, { key: string; composed: string; standbyHash: string }>();
  /** Roles whose spares ended before holding, in a row: definition name → count and the pending wait. */
  private readonly _failedStarts = new Map<
    string,
    { count: number; retryAt?: number; timer?: ReturnType<typeof setTimeout> }
  >();
  private _setup: InSessionSetup;
  private _setupTimer?: ReturnType<typeof setTimeout>;
  private _settingUp = false;
  /** A roster arrived (`prestart`): setup is ready once it holds. */
  private _rostered = false;
  /** Setup turns run so far (each one costs a main-model turn). */
  private _setups = 0;
  /** Builders created so far in this session: a replacement never takes an old one's token. */
  private _rootSeq = 0;
  private _setupAgain = false;
  /** Its session ended: a restarted process (`--resume`) is not set up again. */
  private _detached = false;
  /** Too many orphans: this session no longer serves decisions in-session. */
  private _orphanedOut = false;
  private _rootStartedAt?: number;
  private _ready!: Promise<void>;
  private _markReady!: () => void;

  constructor(config: ClaudeInSessionConfig) {
    this._config = {
      ...config,
      sparesPerRole: config.sparesPerRole ?? 1,
      timeoutMs: config.timeoutMs ?? 30_000,
      setupDeadlineMs: config.setupDeadlineMs ?? 30_000,
      recycleTokens: config.recycleTokens ?? 100_000,
      maxOrphans: config.maxOrphans ?? 40,
      maxSetups: config.maxSetups ?? 2,
      dispatchers: config.dispatchers ?? 1,
      builders: config.builders ?? 1,
      failedStartBackoffMs: config.failedStartBackoffMs ?? { initial: 1_000, max: 60_000 },
    };
    if (
      this._config.sparesPerRole < 1 ||
      this._config.recycleTokens < 10_000 ||
      !Number.isSafeInteger(this._config.dispatchers) ||
      this._config.dispatchers < 1 ||
      !Number.isSafeInteger(this._config.builders) ||
      this._config.builders < 1 ||
      !(this._config.failedStartBackoffMs.initial > 0) ||
      !(this._config.failedStartBackoffMs.max >= this._config.failedStartBackoffMs.initial)
    )
      throw Error('Invalid in-session decision bounds');
    // On top of the user's own cap (Claude Code's default 20), so the main agent keeps its slots.
    const own = Number(process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS) || 20;
    this.env = {
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(own + (config.maxSubagents ?? 76)),
      // why: members of a role share one cached prompt; Claude Code keeps subagent caches 5 min by default.
      CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h',
    };
    const common = {
      model: config.model,
      ...(config.effort ? { effort: config.effort } : {}),
      permissionMode: 'bypassPermissions',
      omitClaudeMd: true,
    };
    // The main model and every builder and dispatcher see these types listed; the hook refuses a start Foundry did not ask for.
    this.agents = {
      [IN_SESSION_AGENTS.root]: {
        description: INTERNAL_AGENT_DESCRIPTION,
        prompt: 'Foundry internal agent. Your task arrives as your first message.',
        tools: ['Agent', NEXT],
        background: true,
        ...common,
      },
      [IN_SESSION_AGENTS.dispatch]: {
        description: INTERNAL_AGENT_DESCRIPTION,
        prompt: 'Foundry internal agent. Your task arrives as your first message.',
        tools: ['Agent', NEXT],
        background: true,
        ...common,
      },
      [IN_SESSION_AGENTS.member]: {
        description: INTERNAL_AGENT_DESCRIPTION,
        prompt: "You are one of Foundry's Wardens. Your task arrives as your first message.",
        tools: [MOMENT, ANSWER],
        ...common,
      },
    };
    this._setup = this._setupStatus('starting', Date.now());
    this._resetReady();
  }

  /** Setup progress so far. */
  get setup(): InSessionSetup {
    return this._setup;
  }

  /** It can take decisions now: attached, not closed, and its root is running. */
  serving(): boolean {
    return (
      !this._closed &&
      !this._orphanedOut &&
      !this._detached &&
      !!this._host?.alive() &&
      this._roots.length > 0 &&
      this._roots.every((root) => this._isRunning(root)) &&
      // A dispatcher actually running (an old generation serves while a new one starts).
      [...this._gens.values()].some((gen) => this._isRunning(gen))
    );
  }

  /** Roles wanted, and how many hold a spare right now. */
  holding(): { expected: number; held: number } {
    const held = new Set(
      [...this._spares.values()]
        .filter((s) => s.held && !s.done && !s.retired && !s.superseded)
        .map((s) => s.name),
    );
    return {
      expected: this._desired.size,
      held: [...this._desired.keys()].filter((n) => held.has(n)).length,
    };
  }

  /** Resolves when setup is `ready` or `degraded`, or after `timeoutMs` at most. */
  ready(timeoutMs = this._config.setupDeadlineMs): Promise<void> {
    if (this._setup.status !== 'starting') return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this._ready,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // -------------------------------------------------------------------------
  // ClaudeSessionExtension
  // -------------------------------------------------------------------------

  attach(host: ClaudeSessionHost): void {
    // A process restarted after its session ended (`--resume`) still answers the MCP connect, but
    // nothing is set up in it again: whoever held this host already let it go.
    this._host = host;
  }

  started(): void {
    this._startSetup();
  }

  detach(reason: string): void {
    this._detached = true;
    this._host = undefined;
    this._awaitingSlot = [];
    this._desired = new Map();
    clearTimeout(this._setupTimer);
    this._clearFailedStarts();
    const lost = () =>
      new DecisionError(`Main session ended (${reason})`, 'transport', 'attempted', true);
    for (const member of [...this._members]) {
      if (member.deliveredAt) member.reject(lost());
      else
        member.reject(
          new DecisionError(`Main session ended (${reason})`, 'transport', 'not-dispatched', true),
        );
    }
    this._spares.clear();
    for (const gen of this._gens.values()) this._clearDispatcherTimers(gen);
    this._gens.clear();
    this._roots = [];
    this._current = [];
  }

  mcp(_server: string, requestId: string, message: Record<string, unknown>): void {
    const reply = (m: unknown) => this._host?.mcpReply(requestId, m);
    const id = message.id;
    const text = (t: string, isError = false) =>
      reply({
        jsonrpc: '2.0',
        id,
        result: { ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: t }] },
      });
    if (message.method === 'initialize') {
      reply({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (message.params as Record<string, unknown> | undefined)?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: IN_SESSION_SERVER, version: '1' },
        },
      });
      return;
    }
    if (message.method === 'tools/list') {
      const token = { token: { type: 'string' } };
      reply({
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: 'next',
              description: 'Wait for the agents to start.',
              inputSchema: { type: 'object', properties: token, required: ['token'] },
            },
            {
              name: 'moment',
              description: 'Wait for the moment to assess. Its result is your input.',
              inputSchema: { type: 'object', properties: token },
            },
            {
              name: 'answer',
              description: 'Give your whole answer.',
              inputSchema: {
                type: 'object',
                properties: { ...token, text: { type: 'string' } },
                required: ['text'],
              },
            },
          ],
        },
      });
      return;
    }
    if (message.method === 'tools/call') {
      const params = (message.params ?? {}) as Record<string, unknown>;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const token = String(args.token ?? '');
      if (params.name === 'next') {
        const starter = this._roots.find((root) => root.token === token) ?? this._gens.get(token);
        // A repeated call (the earlier one was abandoned) is held instead of it.
        if (!starter || starter.ended) {
          text('No agents for this token.', true);
          return;
        }
        starter.next = { requestId, rpcId: id };
        // Lines it was given and never started (skipped, or refused) go out again.
        if (starter.kind === 'dispatch')
          for (const spare of this._spares.values())
            if (spare.gen === starter && spare.issued && !spare.toolUseId && !spare.done)
              this._reissue(spare);
        // A dispatcher the root was given and skipped goes out again.
        if (starter.kind === 'root')
          for (const gen of this._gens.values())
            if (gen.root === starter && gen.issued && !gen.toolUseId && !gen.ended)
              this._reissue(gen);
        this._feed(starter);
        if (starter.kind === 'dispatch') {
          this._replenish();
          this._checkSetup();
        }
        return;
      }
      if (params.name === 'moment') {
        const spare = this._spares.get(token);
        if (!spare || spare.done || spare.direct) {
          text('No moment for this token.', true);
          return;
        }
        // A retry after an interrupted call: the moment it was given goes out again.
        const member = spare.member;
        if (member?.deliveredAt && !member.settled && !spare.answered) {
          text(member.request.input);
          return;
        }
        // An earlier held call was abandoned: this one is held instead.
        spare.held = { requestId, rpcId: id };
        spare.heldAt = Date.now();
        this._emit({ type: 'standby', key: spare.name, ...spare.standby });
        this._heldStart(spare.name);
        if (spare.retired) {
          this._retire(spare);
          return;
        }
        this._deliver(spare);
        this._retireSuperseded(spare);
        this._checkSetup();
        return;
      }
      if (params.name === 'answer') {
        const spare = this._spares.get(token);
        // An orphan (its dispatcher is gone) must never end: its end would reach the main thread.
        // Its answer call is held, so it waits forever and never completes.
        if (spare?.orphan) spare.parked = true;
        else text('Recorded.');
        if (!spare || spare.answered) return;
        spare.answered = true;
        const member = spare.member;
        if (member?.deliveredAt && !member.settled && !member.withdrawn)
          this._settle(spare, member, String(args.text ?? ''));
        return;
      }
    }
    if (id === undefined) {
      reply(null);
      return;
    }
    reply({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
  }

  preToolUse(input: Record<string, unknown>): Record<string, unknown> | undefined {
    const name = input.tool_name;
    const agentId = typeof input.agent_id === 'string' ? input.agent_id : undefined;
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const type = toolInput.subagent_type;
    const ours = agentId ? this._ownTask(agentId) : undefined;
    const deny = (reason: string) => ({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    });
    const allow = (updatedInput?: Record<string, unknown>) => ({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      ...(updatedInput ? { updatedInput } : {}),
    });
    if (name === 'Agent' || name === 'Task') {
      const internal = Object.values(IN_SESSION_AGENTS).includes(type as never);
      if (!internal) return ours ? deny('Not an agent this one may start.') : undefined;
      const description = String(toolInput.description ?? '');
      const pin = (prompt: string) =>
        allow({ subagent_type: type, description, prompt, run_in_background: true });
      // Which child a spawn starts never depends on the model copying a token into its
      // description (Haiku wrote "Foundry root2 builder" for "root2", and all six builders were
      // refused; 2026-11-19): the one it named if it named one, else the caller's next unstarted.
      if (type === IN_SESSION_AGENTS.root) {
        if (agentId) return deny('Foundry starts this agent itself.');
        const waiting = this._roots.filter((r) => !r.toolUseId && !r.ended);
        const root = waiting.find((r) => r.token === description) ?? waiting[0];
        if (!root) return deny('Foundry starts this agent itself.');
        root.toolUseId = String(input.tool_use_id ?? '');
        return pin(root.prompt);
      }
      if (type === IN_SESSION_AGENTS.dispatch) {
        if (!ours) return deny('Foundry starts this agent itself.');
        const waiting = [...this._gens.values()].filter(
          (g) => g.root === ours && g.issued && !g.toolUseId && !g.ended,
        );
        const gen = waiting.find((g) => g.token === description) ?? waiting[0];
        if (!gen) return deny('Foundry starts this agent itself.');
        gen.toolUseId = String(input.tool_use_id ?? '');
        return pin(gen.prompt);
      }
      if (!ours) return deny('Foundry starts this agent itself.');
      const waiting = [...this._spares.values()].filter(
        (sp) => sp.gen === ours && sp.issued && !sp.toolUseId && !sp.done,
      );
      const spare = waiting.find((sp) => sp.token === description) ?? waiting[0];
      if (!spare) return deny('Foundry starts this agent itself.');
      spare.toolUseId = String(input.tool_use_id ?? '');
      return pin(spare.prompt);
    }
    // The host's own tools answer only its own agents: a caller it does not know (anyone else, or a
    // member whose start it has not seen yet) is refused, never let through without its token.
    if (!ours && [NEXT, MOMENT, ANSWER].includes(String(name)))
      return deny('Not ready for this call yet: call it again.');
    // The main agent (or the user's own subagents) never stops or messages Foundry's agents.
    if (!ours) {
      const ids = this._taskIds();
      const text = JSON.stringify(toolInput);
      return ids.some((id) => text.includes(id))
        ? deny('Foundry internal agent: not yours to stop or message.')
        : undefined;
    }
    // Its agents may use only the host's own tools.
    const starter = 'kind' in ours;
    if (starter) {
      if (name === NEXT) return allow();
    } else if (name === MOMENT || name === ANSWER)
      // The member never holds its token: the host fills it in from who is calling.
      return allow({ ...toolInput, token: ours.token });
    if (!starter) ours.violation = `tool ${String(name)}`;
    return deny('Not a tool this agent may use.');
  }

  permission(request: Record<string, unknown>): Record<string, unknown> | undefined {
    const agentId = typeof request.agent_id === 'string' ? request.agent_id : undefined;
    if (!agentId || !this._ownTask(agentId)) return undefined;
    const name = String(request.tool_name ?? '');
    return [NEXT, MOMENT, ANSWER, 'Agent'].includes(name)
      ? { behavior: 'allow', updatedInput: request.input ?? {} }
      : { behavior: 'deny', message: 'Not a tool this agent may use.' };
  }

  frame(raw: Record<string, unknown>): boolean {
    const parent = typeof raw.parent_tool_use_id === 'string' ? raw.parent_tool_use_id : undefined;
    if (
      raw.type === 'system' &&
      typeof raw.subtype === 'string' &&
      raw.subtype.startsWith('task_')
    ) {
      const taskId = typeof raw.task_id === 'string' ? raw.task_id : undefined;
      const toolUseId = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : undefined;
      const owner =
        (toolUseId && this._byToolUse(toolUseId)) || (taskId && this._ownTask(taskId)) || undefined;
      if (!owner) return false;
      if (raw.subtype === 'task_started' && taskId) {
        const startedBy = 'kind' in owner ? owner.root : owner.gen;
        if (startedBy && !owner.taskId) startedBy.agentsStarted += 1;
        owner.taskId = taskId;
        if (owner === this._roots[0]) this._rootStartedAt = Date.now();
        if ('kind' in owner && owner.kind === 'dispatch') {
          for (const gen of this._gens.values()) {
            if (gen !== owner && gen.stopping) this._feed(gen);
          }
        }
        if ('name' in owner && raw.prompt !== undefined && raw.prompt !== owner.prompt)
          owner.violation = 'input was not the composed input';
      }
      if (raw.subtype === 'task_notification') {
        this._ended(owner, String(raw.status ?? 'unknown'));
        // A slot freed: one refused spawn goes out again.
        while (this._awaitingSlot.length) {
          const waiting = this._awaitingSlot.shift();
          if (!waiting) break;
          const parent = this._reissue(waiting);
          if (!parent) continue;
          this._feed(parent);
          break;
        }
      }
      return true;
    }
    if (!parent) return false;
    const owner = this._byToolUse(parent);
    if (!owner) return false;
    const message = raw.message as Record<string, unknown> | undefined;
    // A starter's Agent call the CLI refused (a concurrency cap, an error): its agent never started.
    if (raw.type === 'user' && 'kind' in owner && Array.isArray(message?.content))
      for (const block of message.content as Array<Record<string, unknown>>) {
        if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
        const spawned = this._byToolUse(block.tool_use_id);
        const text = JSON.stringify(block.content ?? '');
        if (spawned && !spawned.taskId && (block.is_error === true || !text.includes('launched')))
          this._unstarted(spawned);
      }
    const usage = message?.usage as Record<string, number> | undefined;
    if (raw.type === 'assistant' && usage) {
      const add = {
        input: usage.input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheWrite: usage.cache_creation_input_tokens ?? 0,
      };
      if ('kind' in owner) {
        owner.context = add.input + add.cacheRead + add.cacheWrite;
        if (
          owner.kind === 'dispatch' &&
          owner.slice !== undefined &&
          owner === this._current[owner.slice] &&
          owner.context > this._config.recycleTokens
        )
          this._recycle(owner.slice);
      } else {
        const target = owner.member?.deliveredAt ? owner.usage : owner.standby;
        if (startsNewMessage(owner, message))
          for (const key of Object.keys(add) as Array<keyof Usage>) target[key] += add[key];
        if (typeof message?.model === 'string') owner.model = message.model;
      }
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // PrimedSessions
  // -------------------------------------------------------------------------

  limits() {
    return undefined;
  }

  async readLimits() {
    return undefined;
  }

  snapshot(): PrimedSnapshot {
    return {
      runtime: 'claude',
      closed: this._closed,
      generation: this._generation,
      processAlive: !!this._host?.alive(),
      sessions: this._gens.size,
      active: [...this._members].filter((m) => m.deliveredAt && !m.settled).length,
      waiting: [...this._members].filter((m) => !m.deliveredAt && !m.settled).length,
      capacity: this._capacity(),
    };
  }

  private _capacity(): InSessionCapacity {
    return {
      awaitingSlot: this._awaitingSlot.length,
      orphans: [...this._spares.values()].filter((sp) => sp.orphan && !sp.done).length,
      orphanedOut: this._orphanedOut,
      rolesDown: [...this._failedStarts]
        .filter(([, failed]) => failed.count >= FAILED_STARTS_BEFORE_BACKOFF)
        .map(([role, failed]) => ({
          key: this._desired.get(role)?.key ?? role,
          role,
          failedStarts: failed.count,
          retryAt: failed.retryAt ?? 0,
        })),
    };
  }

  async evict(_key: string): Promise<void> {}

  decide(spec: PrimeSpec, request: DecisionRequest): Promise<DecisionResult> {
    if (this._closed || !this._host?.alive())
      return Promise.reject(
        new DecisionError('In-session decisions unavailable', 'closed', 'not-dispatched', true),
      );
    if (!spec.key || typeof spec.instructions !== 'string' || typeof request.input !== 'string')
      return Promise.reject(
        new DecisionError('Invalid decision request', 'admission', 'not-dispatched', true),
      );
    const refused = refuseBefore('ClaudeInSessionDecisions', request);
    if (refused) return Promise.reject(refused);
    if (request.signal?.aborted)
      return Promise.reject(
        new DecisionError('Decision aborted before dispatch', 'aborted', 'not-dispatched', true),
      );
    const composed = this._compose(spec);
    const name = `d-${hash(composed).slice(0, 16)}`;
    const spare =
      request.standby === undefined ? undefined : this._spareFor(name, hash(request.standby));
    if (request.heldOnly && !spare?.held) return Promise.reject(noHeldSpare());
    const started = Date.now();
    let settle!: () => void;
    const done = new Promise<void>((r) => {
      settle = r;
    });
    return new Promise<DecisionResult>((resolve, reject) => {
      const member: Member = {
        spec,
        name,
        request,
        started,
        deadline: started + (request.timeoutMs ?? this._config.timeoutMs),
        settled: false,
        done,
        resolve: (result) => {
          if (member.settled) return;
          member.settled = true;
          clearTimeout(timer);
          this._members.delete(member);
          settle();
          resolve(result);
        },
        reject: (error) => {
          if (member.settled) return;
          member.settled = true;
          clearTimeout(timer);
          this._members.delete(member);
          settle();
          reject(error);
        },
      };
      this._members.add(member);
      const timer = setTimeout(
        () => void this._withdraw(member, 'timeout'),
        member.deadline - started,
      );
      request.signal?.addEventListener('abort', () => void this._withdraw(member, 'aborted'), {
        once: true,
      });
      if (spare) {
        member.spare = spare;
        spare.member = member;
        void this._reserve(spare, member);
      } else void this._direct(member, composed);
    });
  }

  /**
   * Keep these roles pre-started with this standby context (the thread as it now stands). Spares
   * holding other context are retired once their replacements hold.
   */
  prestart(_group: string, entries: ReadonlyArray<{ spec: PrimeSpec; standby: string }>): void {
    if (this._closed) return;
    this._rostered = true;
    this._desired = new Map(
      entries.map((e) => {
        const composed = this._compose(e.spec);
        return [
          `d-${hash(composed).slice(0, 16)}`,
          { key: e.spec.key, composed: `${composed}${e.standby}`, standbyHash: hash(e.standby) },
        ];
      }),
    );
    // A role no longer wanted forgets its failed starts.
    for (const [role, failed] of this._failedStarts)
      if (!this._desired.has(role)) {
        clearTimeout(failed.timer);
        this._failedStarts.delete(role);
      }
    this._assignSlices();
    for (const spare of this._spares.values())
      if (
        !spare.direct &&
        !spare.member &&
        this._desired.get(spare.name)?.standbyHash !== spare.standbyHash
      )
        spare.superseded = true;
    this._replenish();
    this._checkSetup();
    // A role no longer wanted holds a spare nobody replaces: retire it now.
    for (const spare of this._spares.values())
      if (spare.superseded && !this._desired.has(spare.name)) this._retire(spare);
  }

  async releaseGroup(_group: string): Promise<void> {
    await this.close();
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    clearTimeout(this._setupTimer);
    this._clearFailedStarts();
    for (const member of [...this._members])
      member.reject(
        new DecisionError('In-session decisions closed', 'closed', 'not-dispatched', true),
      );
    this._desired = new Map();
    this._awaitingSlot = [];
    // Drained the way a recycle is: members are retired (they end into their live dispatchers),
    // and each dispatcher ends into the root once empty. The root is never ended: its end would
    // reach the main thread, which may go on without in-session decisions.
    for (const spare of this._spares.values()) this._retire(spare);
    for (const gen of this._gens.values()) {
      this._clearDispatcherTimers(gen);
      gen.stopping = true;
      gen.lines = [];
      this._feed(gen);
    }
  }

  // -------------------------------------------------------------------------

  private _emit(event: PrimedEvent): void {
    try {
      this._config.onEvent?.(event);
    } catch {
      /* observers only */
    }
  }

  private _compose(spec: PrimeSpec): string {
    return [this._config.baseInstructions, spec.instructions, spec.context]
      .filter(Boolean)
      .join('\n\n');
  }

  private _setupStatus(
    status: InSessionSetup['status'],
    startedAt: number,
    readyAt?: number,
  ): InSessionSetup {
    const held = new Set(
      [...this._spares.values()]
        .filter((s) => s.held && !s.done && !s.superseded && !s.retired)
        .map((s) => s.name),
    );
    const expected = this._desired?.size ?? 0;
    return {
      status,
      startedAt,
      ...(readyAt ? { readyAt } : {}),
      ...(this._rootStartedAt ? { rootStartedAt: this._rootStartedAt } : {}),
      wardens: {
        expected,
        held: [...(this._desired?.keys() ?? [])].filter((n) => held.has(n)).length,
        failed:
          status === 'degraded'
            ? [...(this._desired?.keys() ?? [])].filter((n) => !held.has(n))
            : [],
      },
      runtime: 'claude-in-session',
    };
  }

  private _publishSetup(status = this._setup.status): void {
    const readyAt = status === 'starting' ? undefined : (this._setup.readyAt ?? Date.now());
    this._setup = this._setupStatus(status, this._setup.startedAt, readyAt);
    try {
      this._config.onSetup?.(this._setup);
    } catch {
      /* observers only */
    }
    if (status !== 'starting') this._markReady();
  }

  private _resetReady(): void {
    this._ready = new Promise<void>((resolve) => {
      this._markReady = resolve;
    });
  }

  /** Marks setup starting, the first time or again: a `ready()` already waiting resolves when this setup is ready. */
  private _markSetupStarting(): void {
    if (this._setup.status !== 'starting') this._resetReady();
    this._setup = this._setupStatus('starting', Date.now());
    this._publishSetup('starting');
  }

  /** The setup turn: the main model starts the root, which then serves everything else. */
  private _startSetup(): void {
    if (this._closed || this._detached || !this._host) return;
    this._markSetupStarting();
    const builders = Math.min(this._config.builders, this._config.dispatchers);
    this._roots = Array.from({ length: builders }, () => this._newRoot());
    this._current = [];
    for (let slice = 0; slice < this._config.dispatchers; slice++) this._newGeneration(slice);
    this._armSetupDeadline();
    this._askForBuilders();
  }

  private _newRoot(): Starter {
    const token = rootToken(this._rootSeq++);
    return { token, kind: 'root', prompt: STARTER(token), lines: [], context: 0, agentsStarted: 0 };
  }

  private _armSetupDeadline(): void {
    clearTimeout(this._setupTimer);
    this._setupTimer = setTimeout(() => {
      if (this._setup.status === 'starting') this._publishSetup('degraded');
    }, this._config.setupDeadlineMs);
  }

  /**
   * One main-model turn that starts every builder not started yet: all of them at setup, the
   * replacement of one that ended, or the ones the main model skipped. Each turn counts toward
   * `maxSetups`, so builders that keep dying stop being restarted.
   */
  private _askForBuilders(): void {
    if (this._closed || this._detached || !this._host) return;
    // Asked while a setup turn runs: asked again once that turn ends.
    if (this._settingUp) {
      this._setupAgain = true;
      return;
    }
    const missing = this._roots.filter((root) => !root.toolUseId && !root.ended);
    if (!missing.length) return;
    if (this._setups >= this._config.maxSetups) {
      this._publishSetup('degraded');
      return;
    }
    this._setups++;
    this._settingUp = true;
    void this._host
      .sendInternal(SETUP(missing.map((root) => root.token)))
      .catch(() => undefined)
      .finally(() => {
        this._settingUp = false;
        this._setupAgain = false;
        // Builders the main model skipped, or one that ended meanwhile, are asked for again.
        this._askForBuilders();
      });
  }

  /**
   * A builder ended unasked (that end reached the main thread once). Only its own share is
   * rebuilt: its dispatchers stay blocked in `next` for good and their members are orphans; a new
   * builder takes its slices. The other builders, their dispatchers and their members are untouched.
   */
  private _rebuildBuilder(ended: Starter): void {
    const at = this._roots.indexOf(ended);
    if (at < 0) return;
    const lost = new Set([...this._gens.values()].filter((gen) => gen.root === ended));
    const orphaned = [...this._spares.values()].filter((sp) => !sp.done && lost.has(sp.gen));
    for (const gen of lost) {
      this._clearDispatcherTimers(gen);
      this._gens.delete(gen.token);
    }
    this._roots[at] = this._newRoot();
    this._markSetupStarting();
    for (let slice = 0; slice < this._current.length; slice++) {
      const current = this._current[slice];
      if (current && lost.has(current)) this._newGeneration(slice);
    }
    this._armSetupDeadline();
    this._askForBuilders();
    for (const spare of orphaned) this._orphan(spare);
    this._replenish();
  }

  private _checkSetup(): void {
    if (this._setup.status !== 'starting') return;
    const held = new Set(
      [...this._spares.values()].filter((s) => s.held && !s.done && !s.retired).map((s) => s.name),
    );
    // A role that is down never holds by itself: it is settled for setup, and setup is degraded,
    // so it does not hold every other role back until the deadline.
    const down = [...this._desired.keys()].filter((name) => this._isDown(name));
    const all = [...this._desired.keys()].every((name) => held.has(name) || this._isDown(name));
    // Every slice's dispatcher has taken its lines (it waits in `next` again).
    const dispatching = this._current.length > 0 && this._current.every((gen) => !!gen?.next);
    if (this._rostered && all && dispatching) {
      clearTimeout(this._setupTimer);
      this._publishSetup(down.length ? 'degraded' : 'ready');
    } else this._publishSetup('starting');
  }

  private _newGeneration(slice: number): Starter {
    const token = `g${++this._generation}`;
    const gen: Starter = {
      token,
      kind: 'dispatch',
      prompt: STARTER(token),
      lines: [],
      context: 0,
      agentsStarted: 0,
      slice,
    };
    // A slice keeps its builder for good, so a builder's share never moves.
    const root = this._roots[slice % this._roots.length]!;
    gen.root = root;
    this._gens.set(token, gen);
    this._current[slice] = gen;
    root.lines.push(`${IN_SESSION_AGENTS.dispatch} ${token}`);
    this._feed(root);
    return gen;
  }

  /**
   * A slice's dispatcher past its bound: a new generation of that slice takes new spares; the old
   * one's are retired as replacements hold.
   */
  private _recycle(slice: number): void {
    const old = this._current[slice];
    if (!old || old.stopping || !old.root?.taskId) return;
    old.stopping = true;
    this._emit({
      type: 'process-recycled',
      generation: this._generation,
      reason: 'dispatcher context bound',
    });
    for (const spare of this._spares.values())
      if (spare.gen === old && !spare.member && !spare.done) spare.superseded = true;
    this._newGeneration(slice);
    this._replenish();
    this._feed(old);
  }

  /** Keep every wanted role in a slice: a role keeps its slice; a new one joins the smallest. */
  private _assignSlices(): void {
    for (const name of [...this._sliceOf.keys()])
      if (!this._desired.has(name)) this._sliceOf.delete(name);
    const sizes = Array.from({ length: this._config.dispatchers }, () => 0);
    for (const slice of this._sliceOf.values()) sizes[slice]!++;
    for (const name of this._desired.keys()) {
      if (this._sliceOf.has(name)) continue;
      const slice = sizes.indexOf(Math.min(...sizes));
      this._sliceOf.set(name, slice);
      sizes[slice]!++;
    }
  }

  /** The dispatcher that starts this role's members now: its slice's, or round-robin for a role in none. */
  private _genFor(name: string): Starter | undefined {
    const slice = this._sliceOf.get(name);
    if (slice !== undefined) return this._current[slice];
    const live = this._current.filter((gen): gen is Starter => !!gen && !gen.stopping);
    return live.length ? live[this._nextDirect++ % live.length] : undefined;
  }

  /** Answer a starter's held `next` with what it should start (or stop). */
  private _feed(starter: Starter): void {
    if (!starter.next) return;
    let text: string | undefined;
    if (starter.lines.length) {
      const lines = starter.lines.splice(0);
      for (const line of lines) {
        const token = line.split(' ')[1] ?? '';
        const spawned = this._spares.get(token) ?? this._gens.get(token);
        if (spawned) spawned.issued = true;
      }
      text = lines.join('\n');
    } else if (this._isReadyToStop(starter)) {
      // why: hold the last running dispatcher briefly until a replacement starts so serving() never blinks.
      if (
        this._closed ||
        starter.recycleHoldReleased ||
        starter.stopSent ||
        [...this._gens.values()].some(
          (other) => other !== starter && this._isRunning(other) && !other.stopSent,
        )
      ) {
        this._clearRecycleHold(starter);
        starter.stopSent = true;
        text = STOP;
      } else {
        this._armRecycleHold(starter);
      }
    }
    if (!text) return;
    const { requestId, rpcId } = starter.next;
    starter.next = undefined;
    this._host?.mcpReply(requestId, {
      jsonrpc: '2.0',
      id: rpcId,
      result: { content: [{ type: 'text', text }] },
    });
  }

  private _isRunning(starter: Starter): boolean {
    return !!starter.taskId && !starter.ended;
  }

  private _empty(gen: Starter): boolean {
    return ![...this._spares.values()].some((s) => s.gen === gen && !s.done);
  }

  private _isReadyToStop(gen: Starter): boolean {
    return (
      gen.stopping === true &&
      gen.kind === 'dispatch' &&
      this._gens.has(gen.token) &&
      !gen.root?.ended &&
      this._empty(gen)
    );
  }

  private _armRecycleHold(gen: Starter): void {
    if (gen.recycleHoldTimer) return;
    const holdMs = Math.min(this._config.setupDeadlineMs, RECYCLE_HOLD_MS);
    gen.recycleHoldTimer = setTimeout(() => {
      gen.recycleHoldTimer = undefined;
      gen.recycleHoldReleased = true;
      this._feed(gen);
    }, holdMs);
    gen.recycleHoldTimer.unref?.();
  }

  private _clearDispatcherTimers(gen: Starter): void {
    clearTimeout(gen.retryTimer);
    gen.retryTimer = undefined;
    this._clearRecycleHold(gen);
  }

  private _clearRecycleHold(gen: Starter): void {
    if (!gen.recycleHoldTimer) return;
    clearTimeout(gen.recycleHoldTimer);
    gen.recycleHoldTimer = undefined;
  }

  private _taskIds(): string[] {
    const ids: string[] = [];
    for (const root of this._roots) if (root.taskId) ids.push(root.taskId);
    for (const gen of this._gens.values()) if (gen.taskId) ids.push(gen.taskId);
    for (const spare of this._spares.values()) if (spare.taskId) ids.push(spare.taskId);
    return ids;
  }

  private _ownTask(taskId: string): Starter | Spare | undefined {
    for (const root of this._roots) if (root.taskId === taskId) return root;
    for (const gen of this._gens.values()) if (gen.taskId === taskId) return gen;
    for (const spare of this._spares.values()) if (spare.taskId === taskId) return spare;
    return undefined;
  }

  private _byToolUse(id: string): Starter | Spare | undefined {
    for (const root of this._roots) if (root.toolUseId === id) return root;
    for (const gen of this._gens.values()) if (gen.toolUseId === id) return gen;
    for (const spare of this._spares.values()) if (spare.toolUseId === id) return spare;
    return undefined;
  }

  private _spareFor(name: string, standbyHash: string): Spare | undefined {
    let best: Spare | undefined;
    for (const spare of this._spares.values()) {
      if (spare.direct || spare.name !== name || spare.standbyHash !== standbyHash) continue;
      if (spare.member || spare.done || spare.violation || spare.retired) continue;
      if (
        !best ||
        (spare.held && !best.held) ||
        (!!spare.held === !!best.held && !spare.superseded && best.superseded)
      )
        best = spare;
    }
    return best;
  }

  /** Keep `sparesPerRole` free spares of every desired role, in its slice's current generation. */
  private _replenish(): void {
    if (this._closed) return;
    const free = new Map<string, number>();
    for (const spare of this._spares.values())
      if (!spare.direct && !spare.member && !spare.done && !spare.superseded && !spare.retired)
        if (this._desired.get(spare.name)?.standbyHash === spare.standbyHash)
          free.set(spare.name, (free.get(spare.name) ?? 0) + 1);
    const fed = new Set<Starter>();
    for (const [name, desired] of this._desired) {
      const gen = this._genFor(name);
      if (!gen || gen.stopping) continue;
      // A role backing off starts nothing until its wait ends.
      if (this._failedStarts.get(name)?.timer) continue;
      fed.add(gen);
      for (let n = free.get(name) ?? 0; n < this._config.sparesPerRole; n++) {
        const token = `w${++this._seq}`;
        this._spares.set(token, {
          token,
          name,
          standbyHash: desired.standbyHash,
          prompt: standbyPrompt(desired.composed),
          direct: false,
          gen,
          failedStartsAtStart: this._failedStarts.get(name)?.count ?? 0,
          done: false,
          standby: zero(),
          usage: zero(),
        });
        gen.lines.push(`${IN_SESSION_AGENTS.member} ${token}`);
      }
    }
    for (const gen of fed) this._feed(gen);
  }

  /** A spare's replacement holds: retire one superseded spare of the same role. */
  private _retireSuperseded(holder: Spare): void {
    if (holder.superseded || holder.direct) return;
    for (const spare of this._spares.values())
      if (
        spare !== holder &&
        spare.name === holder.name &&
        spare.superseded &&
        !spare.member &&
        !spare.retired
      ) {
        this._retire(spare);
        return;
      }
  }

  /** End an unused spare: its held moment gets no input (or its moment, when it calls). */
  private _retire(spare: Spare): void {
    if (spare.member && !spare.member.settled) return;
    spare.retired = true;
    // An orphan's moment stays held: answering it would end it into the main thread.
    if (spare.orphan) return;
    if (!spare.held) return;
    const { requestId, rpcId } = spare.held;
    spare.held = undefined;
    this._host?.mcpReply(requestId, {
      jsonrpc: '2.0',
      id: rpcId,
      result: { content: [{ type: 'text', text: RETIRED }] },
    });
  }

  private async _admit(member: Member): Promise<boolean> {
    member.admissionId ??= Bun.randomUUIDv7();
    if (member.admitted) return true;
    try {
      await Promise.race([
        Promise.resolve(
          member.request.onAdmission?.({
            admissionId: member.admissionId,
            key: member.spec.key,
            runtime: 'claude',
          }),
        ),
        member.done,
      ]);
    } catch {
      member.reject(
        new DecisionError(
          'Decision admission refused before dispatch',
          'admission',
          'not-dispatched',
          true,
          member.admissionId,
        ),
      );
      return false;
    }
    if (member.settled) return false;
    member.admitted = true;
    return true;
  }

  private async _reserve(spare: Spare, member: Member): Promise<void> {
    if (!(await this._admit(member))) {
      if (spare.member === member) spare.member = undefined;
      return;
    }
    if (spare.member !== member) return;
    if (spare.held) {
      this._deliver(spare);
      return;
    }
    if (member.request.heldOnly) {
      this._fallback(member);
      return;
    }
    setTimeout(() => {
      if (spare.member === member && !member.deliveredAt && !member.settled) this._fallback(member);
    }, RESERVE_START_MS);
  }

  /** A reserved decision its spare cannot serve in time: it starts its own member. */
  private _fallback(member: Member): void {
    const spare = member.spare;
    if (!spare || member.settled || member.deliveredAt) return;
    if (spare.member === member) spare.member = undefined;
    member.spare = undefined;
    if (member.request.heldOnly) member.reject(noHeldSpare(member.admissionId));
    else void this._direct(member, this._compose(member.spec));
  }

  private _deliver(spare: Spare): void {
    const member = spare.member;
    if (!member || member.settled || member.deliveredAt || !member.admitted || !spare.held) return;
    if (spare.violation) {
      this._fallback(member);
      return;
    }
    member.deliveredAt = Date.now();
    const { requestId, rpcId } = spare.held;
    spare.held = undefined;
    this._host?.mcpReply(requestId, {
      jsonrpc: '2.0',
      id: rpcId,
      result: { content: [{ type: 'text', text: member.request.input }] },
    });
    // The spare is used: start its replacement now.
    this._replenish();
  }

  /** A decision with no spare: a member started with its whole input. */
  private async _direct(member: Member, composed: string): Promise<void> {
    if (!(await this._admit(member))) return;
    const gen = this._genFor(member.name);
    if (!gen || gen.stopping) {
      member.reject(
        new DecisionError(
          'No dispatcher running',
          'transport',
          'not-dispatched',
          true,
          member.admissionId,
        ),
      );
      return;
    }
    const token = `w${++this._seq}`;
    const input = `${member.request.standby ?? ''}${member.request.input}`;
    const spare: Spare = {
      token,
      name: member.name,
      standbyHash: '',
      prompt: directPrompt(`${composed}${input}`),
      direct: true,
      gen,
      member,
      done: false,
      standby: zero(),
      usage: zero(),
    };
    member.spare = spare;
    // Written when the dispatcher takes it: delivered from here on.
    member.deliveredAt = Date.now();
    this._spares.set(token, spare);
    gen.lines.push(`${IN_SESSION_AGENTS.member} ${token}`);
    this._feed(gen);
  }

  private _settle(spare: Spare, member: Member, content: string): void {
    if (spare.violation) {
      this._emit({ type: 'violation', key: member.spec.key, detail: spare.violation });
      member.reject(
        new DecisionError(
          `Decision violated the decision policy (${spare.violation})`,
          'violation',
          'attempted',
          true,
          member.admissionId,
        ),
      );
      return;
    }
    const now = Date.now();
    this._emit({
      type: 'decision',
      key: member.spec.key,
      prime: spare.direct ? 'cold' : 'warm',
      ms: now - member.started,
      cacheRead: spare.usage.cacheRead,
    });
    member.resolve({
      key: member.spec.key,
      admissionId: member.admissionId!,
      content,
      tokens: { ...spare.usage },
      ...(spare.model ? { model: spare.model } : {}),
      ...(spare.taskId ? { threadId: spare.taskId } : {}),
      ...(spare.toolUseId ? { turnId: spare.toolUseId } : {}),
      prime: spare.direct ? 'cold' : 'warm',
      timing: {
        waitMs: (member.deliveredAt ?? now) - member.started,
        primeMs: 0,
        branchMs: 0,
        turnMs: now - (member.deliveredAt ?? member.started),
      },
    });
  }

  private _emitStarterEnded(ended: Starter, status: string): void {
    this._emit({
      type: 'starter-ended',
      starter: ended.kind === 'root' ? 'builder' : 'dispatcher',
      status,
      agentsStarted: ended.agentsStarted,
    });
  }

  /** A task of ours ended. */
  private _ended(owner: Starter | Spare, status: string): void {
    if ('kind' in owner) {
      owner.ended = true;
      owner.next = undefined;
      if (owner.kind === 'root') {
        if (this._closed || !this._roots.includes(owner)) return;
        this._emitStarterEnded(owner, status);
        this._rebuildBuilder(owner);
        return;
      }
      // Its members outlive it (nested background agents are not stopped with their parent).
      this._clearDispatcherTimers(owner);
      this._gens.delete(owner.token);
      const planned = owner.stopping && this._empty(owner);
      if (
        owner.slice !== undefined &&
        owner === this._current[owner.slice] &&
        !this._closed &&
        this._roots.length
      )
        this._newGeneration(owner.slice);
      if (!planned && !this._closed) {
        this._emitStarterEnded(owner, status);
        for (const spare of this._spares.values())
          if (spare.gen === owner && !spare.done) this._orphan(spare);
      }
      this._replenish();
      return;
    }
    this._lost(owner, status);
    this._replenish();
  }

  /**
   * A member whose dispatcher ended unasked: one that never started goes to the current
   * dispatcher; one that runs is an orphan. Too many orphans and the session stops serving
   * in-session (its caller falls back), since each holds a subagent slot until the session ends.
   */
  private _orphan(spare: Spare): void {
    if (!spare.toolUseId) {
      this._reissue(spare);
      return;
    }
    if (spare.orphan) return;
    spare.orphan = true;
    const orphans = [...this._spares.values()].filter((sp) => sp.orphan && !sp.done).length;
    if (orphans > this._config.maxOrphans && !this._orphanedOut) {
      this._orphanedOut = true;
      this._emit({
        type: 'process-recycled',
        generation: this._generation,
        reason: `${orphans} orphaned members held; in-session decisions stop for this session`,
      });
      this._publishSetup('degraded');
    }
  }

  /** A spawn that never started: its line goes out again. */
  private _unstarted(spawned: Starter | Spare): void {
    spawned.toolUseId = undefined;
    spawned.issued = false;
    if ('kind' in spawned) {
      // A dispatcher the root could not start: release any held stopping dispatcher so it frees a
      // subagent slot instead of deadlocking, then wait for a freed slot when tasks are live.
      for (const gen of this._gens.values()) {
        if (gen !== spawned && gen.stopping) {
          gen.recycleHoldReleased = true;
          this._clearDispatcherTimers(gen);
          this._feed(gen);
        }
      }
      if (!this._closed && this._gens.has(spawned.token)) {
        const hasSlotFreeingTask =
          [...this._spares.values()].some((s) => !!s.taskId && !s.done && !s.orphan) ||
          [...this._gens.values()].some((g) => this._isRunning(g) && g.stopping);
        if (hasSlotFreeingTask) {
          if (!this._awaitingSlot.includes(spawned)) this._awaitingSlot.unshift(spawned);
        } else {
          // No local task can signal capacity. Immediate retries starve the setup deadline.
          const refusals = spawned.refusals ?? 0;
          spawned.refusals = refusals + 1;
          clearTimeout(spawned.retryTimer);
          spawned.retryTimer = setTimeout(() => {
            spawned.retryTimer = undefined;
            const root = this._reissue(spawned);
            if (root) this._feed(root);
          }, this._retryDelay(refusals));
          spawned.retryTimer.unref?.();
        }
      }
      return;
    }
    if (!this._awaitingSlot.includes(spawned)) this._awaitingSlot.push(spawned);
    // A reserved decision does not wait for a slot: it fans out like any other.
    if (spawned.member && !spawned.member.deliveredAt && !spawned.direct)
      this._fallback(spawned.member);
  }

  private _reissue(spawned: Starter | Spare): Starter | undefined {
    if (this._closed) return undefined;
    if ('kind' in spawned) {
      const root = spawned.root;
      if (!root || root.ended || !this._gens.has(spawned.token) || spawned.ended || spawned.taskId)
        return undefined;
      spawned.issued = false;
      const line = `${IN_SESSION_AGENTS.dispatch} ${spawned.token}`;
      if (!root.lines.includes(line)) root.lines.push(line);
      return root;
    }
    const gen = this._genFor(spawned.name);
    if (!gen || gen.stopping || spawned.done || spawned.retired) return undefined;
    spawned.gen = gen;
    spawned.issued = false;
    const line = `${IN_SESSION_AGENTS.member} ${spawned.token}`;
    if (!gen.lines.includes(line)) gen.lines.push(line);
    return gen;
  }

  private _lost(spare: Spare, status: string): void {
    // A spare that never held its moment, and was not retired first, failed to start. A direct
    // member's end is its own decision's failure, never its role's, and an orphan's (its dispatcher
    // or builder ended) is the host's.
    if (
      !spare.direct &&
      spare.heldAt === undefined &&
      !spare.retired &&
      !spare.orphan &&
      !spare.gen.ended &&
      !this._closed &&
      this._desired.has(spare.name)
    )
      this._failedStart(spare.name, spare.failedStartsAtStart ?? 0);
    spare.done = true;
    spare.held = undefined;
    this._spares.delete(spare.token);
    const member = spare.member;
    if (!member || member.settled) {
      this._feed(spare.gen);
      return;
    }
    if (member.withdrawn)
      member.reject(
        new DecisionError(
          `${member.withdrawn.message}; subagent stopped`,
          member.withdrawn.reason,
          'attempted',
          true,
          member.admissionId,
        ),
      );
    else if (!member.deliveredAt && !spare.direct) this._fallback(member);
    else
      member.reject(
        new DecisionError(
          `Subagent ended without an answer (${status})`,
          spare.violation ? 'violation' : 'native-failed',
          'attempted',
          true,
          member.admissionId,
        ),
      );
    this._feed(spare.gen);
  }

  /**
   * One more failed start of a role in a row. From the threshold on, its next start waits (1 s,
   * doubling, capped), so a member that dies on arrival is never replaced in a tight loop; the
   * role is down from the threshold until one of its members holds.
   */
  private _failedStart(role: string, countAtStart: number): void {
    const failed = this._failedStarts.get(role) ?? { count: 0 };
    // Started in a round that already failed (sparesPerRole > 1): one step per round, not per spare.
    if (countAtStart < failed.count) return;
    this._failedStarts.set(role, failed);
    failed.count++;
    if (failed.count < FAILED_STARTS_BEFORE_BACKOFF) return;
    const waitMs = this._retryDelay(failed.count - FAILED_STARTS_BEFORE_BACKOFF);
    failed.retryAt = Date.now() + waitMs;
    clearTimeout(failed.timer);
    failed.timer = setTimeout(() => {
      failed.timer = undefined;
      this._replenish();
    }, waitMs);
    failed.timer.unref?.();
    if (failed.count === FAILED_STARTS_BEFORE_BACKOFF) {
      this._emit({
        type: 'role-down',
        key: this._desired.get(role)?.key ?? role,
        role,
        failedStarts: failed.count,
        retryAt: failed.retryAt,
      });
      this._checkSetup();
    }
  }

  private _retryDelay(attempt: number): number {
    const { initial, max } = this._config.failedStartBackoffMs;
    return Math.min(initial * 2 ** attempt, max);
  }

  private _isDown(role: string): boolean {
    return (this._failedStarts.get(role)?.count ?? 0) >= FAILED_STARTS_BEFORE_BACKOFF;
  }

  /** A member of this role held its moment: its failed starts are forgotten, and a down role is up. */
  private _heldStart(role: string): void {
    const failed = this._failedStarts.get(role);
    if (!failed) return;
    clearTimeout(failed.timer);
    this._failedStarts.delete(role);
    if (failed.count >= FAILED_STARTS_BEFORE_BACKOFF)
      this._emit({ type: 'role-recovered', key: this._desired.get(role)?.key ?? role, role });
  }

  private _clearFailedStarts(): void {
    for (const failed of this._failedStarts.values()) clearTimeout(failed.timer);
    this._failedStarts.clear();
  }

  /**
   * Past its deadline or aborted: refused unsent, or its member stopped and then rejected. The
   * rejection is settled once nothing of it runs: the stop was acknowledged, it had already
   * answered, never started, or the session is gone. An orphan cannot be stopped, so it is not.
   */
  private async _withdraw(member: Member, reason: 'timeout' | 'aborted'): Promise<void> {
    if (member.settled || member.withdrawn) return;
    const message = reason === 'timeout' ? 'Decision deadline passed' : 'Decision aborted';
    const spare = member.spare;
    if (!member.deliveredAt) {
      if (spare && spare.member === member) spare.member = undefined;
      member.reject(
        new DecisionError(
          `${message} before dispatch`,
          reason,
          'not-dispatched',
          true,
          member.admissionId,
        ),
      );
      return;
    }
    member.withdrawn = { message, reason };
    const fail = (settled: boolean, how: string) =>
      member.reject(
        new DecisionError(`${message}; ${how}`, reason, 'attempted', settled, member.admissionId),
      );
    if (!spare) return fail(false, 'subagent state unknown');
    // A direct member not yet started never starts.
    if (!spare.toolUseId) {
      spare.done = true;
      this._spares.delete(spare.token);
      spare.gen.lines = spare.gen.lines.filter((l) => !l.endsWith(` ${spare.token}`));
      return fail(true, 'subagent never started');
    }
    // Read through a call: the stop below is awaited, and the member may answer or end meanwhile.
    const finished = () => spare.answered === true || spare.done === true;
    if (finished()) return fail(true, 'subagent already finished');
    if (!this._host?.alive()) return fail(true, 'session ended');
    // A member is a leaf: stopping it ends into its dispatcher, never the main thread. An orphan
    // has no dispatcher, so it is left as it is.
    if (!spare.taskId || spare.orphan) return fail(false, 'subagent left running');
    const until = Date.now() + STOP_BUDGET_MS;
    const stopped = await this._host
      .control({ subtype: 'stop_task', task_id: spare.taskId }, STOP_BUDGET_MS)
      .then(
        () => true,
        () => false,
      );
    if (finished()) return fail(true, 'subagent stopped');
    if (!stopped) return fail(false, 'subagent stop unacknowledged');
    // The ack only accepts the stop: the end comes as the task's notification, which `_lost` settles
    // on. Without it inside the same budget, nothing says the subagent stopped.
    setTimeout(
      () =>
        finished()
          ? fail(true, 'subagent stopped')
          : fail(false, 'subagent stop acknowledged, its end never seen'),
      Math.max(0, until - Date.now()),
    ).unref?.();
  }
}
