import { afterEach, expect, test } from 'bun:test';
import {
  CODEX_DECISION_THREAD_CONFIG,
  CodexAppServerSession,
  type CodexSessionConfig,
  codexDecisionLaunchArgs,
  NativeBindingMissingError,
  NativeModelMissingError,
  nativeBindingMissing,
  nativeModelMissing,
  toolCallOf,
} from '../src';

// Synthetic installed-0.153.4 schema cases, never a recorded native success.
const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
const tick = () => Bun.sleep(0);
type Request = { id?: number; method: string; params?: any };
function fixture(
  opts: {
    binding?: string;
    threadError?: string;
    returnedThread?: string;
    holdThread?: boolean;
    writeError?: Error;
    threadStatus?: string;
    threadState?: unknown;
    nativeSessionId?: string;
    textOnly?: boolean;
    appServer?: CodexSessionConfig['appServer'];
    instructionSources?: string[];
    mcpServers?: unknown[];
    threadPolicy?: { approvalPolicy?: unknown; sandbox?: unknown } | 'omit';
  } = {},
) {
  let out!: ReadableStreamDefaultController<Uint8Array>,
    exit!: (code: number) => void,
    closed = false;
  const requests: Request[] = [],
    commands: string[][] = [];
  const threadId = opts.returnedThread ?? opts.binding ?? 'thread-owned';
  const emit = (value: unknown) => {
    if (!closed) out.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`));
  };
  const replyThread = () => {
    const req = requests.find((r) => ['thread/start', 'thread/resume'].includes(r.method))!;
    emit({
      id: req.id,
      ...(opts.threadError
        ? { error: { code: -1, message: opts.threadError } }
        : {
            result: {
              thread: {
                id: threadId,
                turns: [],
                status: Object.hasOwn(opts, 'threadState')
                  ? opts.threadState
                  : { type: opts.threadStatus ?? 'idle' },
                ...(opts.nativeSessionId ? { sessionId: opts.nativeSessionId } : {}),
              },
              model: 'observed-model',
              reasoningEffort: 'high',
              ...(opts.threadPolicy === 'omit'
                ? {}
                : opts.threadPolicy
                  ? opts.threadPolicy
                  : opts.textOnly
                    ? { approvalPolicy: 'never', sandbox: { type: 'readOnly' } }
                    : {}),
              ...(opts.instructionSources ? { instructionSources: opts.instructionSources } : {}),
            },
          }),
    });
  };
  const proc = {
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        out = c;
      },
    }),
    stderr: new ReadableStream<Uint8Array>({
      start(c) {
        c.close();
      },
    }),
    exited: new Promise<number>((r) => {
      exit = r;
    }),
    kill() {
      if (!closed) {
        closed = true;
        out.close();
        exit(143);
      }
    },
    stdin: {
      write(line: string) {
        const r: Request = JSON.parse(line);
        requests.push(r);
        if (r.method === 'initialize') queueMicrotask(() => emit({ id: r.id, result: {} }));
        if (['thread/start', 'thread/resume'].includes(r.method) && !opts.holdThread)
          queueMicrotask(replyThread);
        if (r.method === 'mcpServerStatus/list')
          queueMicrotask(() => emit({ id: r.id, result: { data: opts.mcpServers ?? [] } }));
        if (r.method === 'turn/start' && opts.writeError) throw opts.writeError;
      },
      flush() {},
      end() {},
    },
  };
  const session = new CodexAppServerSession({
    externalSessionId: opts.binding,
    cwd: '/controlled',
    model: 'requested-model',
    effort: 'xhigh',
    timeout: 250,
    textOnly: opts.textOnly,
    appServer: opts.appServer,
    spawn: (cmd) => {
      commands.push([...cmd]);
      return proc;
    },
  });
  // A failed assertion still tears down owned work without an unhandled waiter.
  const send = session.send.bind(session);
  session.send = (...args) => {
    const pending = send(...args);
    void pending.catch(() => {});
    return pending;
  };
  closes.push(() => session.kill());
  const calls = () => requests.filter((r) => r.method === 'turn/start');
  const turn = (id: string, status = 'inProgress', error: unknown = null) => ({
    id,
    status,
    items: [],
    error,
  });
  const notify = (method: string, params: Record<string, unknown>) =>
    emit({ method, params: { threadId, ...params } });
  return {
    session,
    requests,
    commands,
    calls,
    emit,
    notify,
    replyThread,
    threadId,
    emitBatch(values: unknown[]) {
      out.enqueue(
        new TextEncoder().encode(values.map((value) => `${JSON.stringify(value)}\n`).join('')),
      );
    },
    rpc(id = 'turn-one', error?: string) {
      emit({
        id: calls().at(-1)!.id,
        ...(error ? { error: { code: -1, message: error } } : { result: { turn: turn(id) } }),
      });
    },
    begin(id = 'turn-one') {
      notify('turn/started', { turn: turn(id) });
    },
    terminal(id = 'turn-one', status = 'completed', error: unknown = null) {
      notify('turn/completed', { turn: turn(id, status, error) });
    },
    text(text = 'public output', turnId = 'turn-one') {
      notify('item/completed', {
        turnId,
        completedAtMs: 1,
        item: { id: 'message-one', type: 'agentMessage', text },
      });
    },
    eof() {
      if (!closed) {
        closed = true;
        out.close();
        exit(1);
      }
    },
  };
}

test('app-server uses stdio, prewrite registration, typed input, supported effort and own configuration', async () => {
  const f = fixture({ binding: 'retained-thread' });
  await f.session.start();
  let registered = '',
    allow!: () => void;
  const wait = new Promise<void>((resolve) => {
    allow = resolve;
  });
  const pending = f.session.send('sentinel', {
    onAdmission: async (a) => {
      registered = a.admissionId!;
      expect(a.dispatch).toBe('not-dispatched');
      await wait;
    },
  });
  await tick();
  expect(f.calls()).toHaveLength(0);
  allow();
  await tick();
  expect(f.commands[0]).toEqual(['codex', 'app-server', '--listen', 'stdio://']);
  expect(f.requests.find((r) => r.method === 'thread/resume')?.params).toMatchObject({
    threadId: 'retained-thread',
    model: 'requested-model',
    cwd: '/controlled',
  });
  expect(f.calls()[0].params).toEqual({
    threadId: 'retained-thread',
    input: [{ type: 'text', text: 'sentinel' }],
    effort: 'xhigh',
  });
  f.rpc();
  f.begin();
  f.text();
  f.terminal();
  const result = await pending;
  expect(result).toMatchObject({
    admissionId: registered,
    threadId: 'retained-thread',
    turnId: 'turn-one',
    nativeOutcome: 'completed',
    rpcOutcome: 'resolved',
    content: 'public output',
  });
  expect(result.tokens).toBeUndefined();
  expect(
    f.session.events.find((e) => e.unattributedReason === 'session-configuration')?.raw,
  ).toMatchObject({ model: 'observed-model', reasoningEffort: 'high' });
  expect(f.session.externalSessionId).toBe('retained-thread');
});

test('app-server sends images as data-URL image inputs after the text in turn/start', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('describe', {
    images: [{ mediaType: 'image/jpeg', data: '/9j/4AAQ' }],
  });
  await tick();
  await tick();
  expect(f.calls()[0].params.input).toEqual([
    { type: 'text', text: 'describe' },
    { type: 'image', url: 'data:image/jpeg;base64,/9j/4AAQ' },
  ]);
  f.rpc();
  f.begin();
  f.text();
  f.terminal();
  expect((await pending).nativeOutcome).toBe('completed');
});

for (const mode of ['error', 'foreign', 'timeout'] as const)
  test(`app-server ${mode} during cold resume preserves binding and never sends a turn`, async () => {
    const f = fixture({
      binding: 'original',
      ...(mode === 'error'
        ? { threadError: 'RESUME_FAILURE' }
        : mode === 'foreign'
          ? { returnedThread: 'foreign' }
          : { holdThread: true }),
    });
    await f.session.start();
    const pending = f.session.send('one', { timeout: 10 }).catch((e) => e);
    const error = await pending;
    if (mode === 'timeout') {
      f.replyThread();
      await tick();
    }
    expect(error).toBeInstanceOf(Error);
    expect(f.calls()).toHaveLength(0);
    expect(f.requests.filter((r) => r.method === 'thread/start')).toHaveLength(0);
    expect(f.session.externalSessionId).toBe('original');
    if (mode === 'error') expect(error.message).toContain('RESUME_FAILURE');
  });

test('app-server registration rejection never initializes a thread or sends a turn', async () => {
  const f = fixture();
  await f.session.start();
  const original = Error('JOURNAL_DENIED');
  const error = await f.session
    .send('one', {
      onAdmission: () => {
        throw original;
      },
    })
    .catch((e) => e);
  expect(error.cause).toBe(original);
  expect(error.attempt.dispatch).toBe('not-dispatched');
  expect(f.requests.some((r) => ['thread/start', 'turn/start'].includes(r.method))).toBe(false);
});

test('app-server resume of an explicitly active thread cannot steer pre-existing native work', async () => {
  const f = fixture({ binding: 'original', threadStatus: 'active' });
  await f.session.start();
  const error = await f.session.send('do not steer', { timeout: 10 }).catch((e) => e);
  expect(error.message).toContain('idle');
  expect(f.calls()).toHaveLength(0);
  expect(f.session.externalSessionId).toBe('original');
});

for (const state of [
  undefined,
  null,
  {},
  { type: 'unknown' },
  { type: 'active', activeFlags: [] },
  { type: 'notLoaded' },
  { type: 'systemError' },
]) {
  test(`app-server requires explicit idle before cold admission: ${JSON.stringify(state)}`, async () => {
    const f = fixture({ binding: 'original', threadState: state });
    await f.session.start();
    const error = await f.session.send('do not infer capacity', { timeout: 10 }).catch((e) => e);
    expect(error.message).toContain('idle');
    expect(f.calls()).toHaveLength(0);
    expect(f.session.externalSessionId).toBe('original');
    expect(error.attempt.nativeOutcome).toBe('unknown');
    expect(error.attempt.localOutcome).toBe('rejected');
    await expect(f.session.send('no automatic retry')).rejects.toThrow();
    expect(f.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(1);
    expect(f.requests.filter((r) => r.method === 'thread/start')).toHaveLength(0);
  });
}

test('app-server preserves observed session-tree identity separately and omits unowned/private payloads', async () => {
  const f = fixture({ nativeSessionId: 'native-tree', threadStatus: 'idle' });
  await f.session.start();
  const pending = f.session.send('one');
  await tick();
  f.rpc();
  f.begin();
  f.notify('PRIVATE_UNKNOWN_METHOD', {
    turnId: 'turn-one',
    credentials: 'PRIVATE',
    reasoning: 'PRIVATE',
  });
  f.notify('item/completed', {
    turnId: 'turn-one',
    item: { id: 'private', type: 'PRIVATE_UNKNOWN_TYPE', text: 'PRIVATE' },
  });
  f.notify('item/completed', {
    turnId: 'turn-one',
    item: { id: 'analysis', type: 'agentMessage', phase: 'analysis', text: 'PRIVATE' },
  });
  f.text();
  f.terminal();
  const result = await pending;
  expect(result).toMatchObject({ nativeSessionId: 'native-tree', threadId: 'thread-owned' });
  expect(JSON.stringify(f.session.events)).not.toContain('PRIVATE');
});

for (const status of ['completed', 'failed', 'interrupted'] as const)
  test(`app-server ${status} terminal retains exact outcome, separate from RPC resolution`, async () => {
    const f = fixture();
    await f.session.start();
    const pending = f.session.send('one');
    await tick();
    f.begin();
    f.text();
    f.terminal('turn-one', status, status === 'failed' ? { message: 'NATIVE_FAILURE' } : null);
    await tick();
    expect(f.session.attempts[0]).toMatchObject({
      nativeOutcome: status === 'completed' ? 'completed' : 'failed',
      localOutcome: 'pending',
      rpcOutcome: 'pending',
      terminal: { subtype: status },
    });
    f.rpc();
    const result = await pending;
    expect(result.content).toBe('public output');
    expect(result.terminal?.subtype).toBe(status);
  });

test('app-server wrong/malformed/unmatched/duplicate terminals cannot release or relabel another admission', async () => {
  const f = fixture();
  await f.session.start();
  const first = f.session.send('one');
  await tick();
  f.terminal();
  f.notify('turn/started', {
    threadId: 'foreign',
    turn: { id: 'foreign', items: [], status: 'inProgress' },
  });
  await tick();
  expect(f.session.attempts[0].nativeOutcome).toBe('unknown');
  f.rpc();
  f.begin();
  f.terminal('foreign');
  f.terminal('turn-one', 'inProgress');
  await tick();
  expect(f.session.attempts[0].nativeOutcome).toBe('unknown');
  f.terminal();
  const historical = await first;
  const second = f.session.send('two');
  await tick();
  f.terminal();
  f.rpc('turn-two');
  f.begin('turn-two');
  await tick();
  expect(f.session.attempts[1].nativeOutcome).toBe('unknown');
  f.terminal('turn-two');
  expect((await second).nativeOutcome).toBe('completed');
  expect(f.requests.filter((r) => r.method === 'thread/start')).toHaveLength(1);
  expect(historical.turnId).toBe('turn-one');
  expect(f.session.events.some((e) => e.unattributedReason === 'foreign-turn')).toBe(true);
});

test('app-server permissive terminal without a valid start is unknown, not native success', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('one', { timeout: 10 }).catch((e) => e);
  await tick();
  f.emit({ id: f.calls()[0].id, result: {} });
  f.notify('turn/started', { turn: { id: 'turn-one', status: 'inProgress' } });
  f.terminal();
  const error = await pending;
  expect(error).toBeInstanceOf(Error);
  expect(error.attempt.nativeOutcome).toBe('unknown');
  await expect(f.session.send('two')).rejects.toThrow();
  expect(f.calls()).toHaveLength(1);
});

test('app-server matching RPC turn identity applies before the next buffered terminal without turn/started', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('one', { timeout: 20 }).catch((e) => e);
  await tick();
  f.emitBatch([
    { id: f.calls()[0].id, result: { turn: { id: 'turn-one', items: [], status: 'inProgress' } } },
    {
      method: 'item/completed',
      params: {
        threadId: f.threadId,
        turnId: 'turn-one',
        completedAtMs: 1,
        item: { id: 'message-one', type: 'agentMessage', text: 'public output' },
      },
    },
    {
      method: 'turn/completed',
      params: {
        threadId: f.threadId,
        turn: { id: 'turn-one', items: [], status: 'completed', error: null },
      },
    },
  ]);
  const result = await pending;
  expect(result).toMatchObject({
    turnId: 'turn-one',
    nativeOutcome: 'completed',
    content: 'public output',
    rpcOutcome: 'resolved',
  });
});

test('app-server explicit terminal error overrides completed status without overwriting returned evidence', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('one');
  await tick();
  f.rpc();
  f.begin();
  f.terminal('turn-one', 'completed', { message: 'EXPLICIT_NATIVE_ERROR' });
  const result = await pending;
  expect(result).toMatchObject({
    nativeOutcome: 'failed',
    terminal: { subtype: 'completed', reason: 'EXPLICIT_NATIVE_ERROR' },
  });
  const historical = result.events;
  f.session.onEvent((event) => {
    try {
      (event as any).terminal.reason = 'forged';
    } catch {}
  });
  f.terminal();
  await tick();
  expect(result.events).toBe(historical);
  expect(result.terminal?.reason).toBe('EXPLICIT_NATIVE_ERROR');
});

test('app-server late terminal after timeout belongs to original admission; queued/new work never replays', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('one', { timeout: 10 }).catch((e) => e);
  await tick();
  f.begin();
  const queued = f.session.send('queued').catch((e) => e);
  const error = await pending,
    historical = error.attempt;
  expect((await queued).attempt.dispatch).toBe('not-dispatched');
  await expect(f.session.send('new')).rejects.toThrow();
  f.text();
  f.terminal();
  await tick();
  expect(error.attempt).toMatchObject({
    nativeOutcome: 'completed',
    localFailure: 'timeout',
    rpcOutcome: 'pending',
  });
  await expect(f.session.send('still occupied')).rejects.toThrow();
  f.rpc();
  await tick();
  expect(historical.nativeOutcome).toBe('unknown');
  expect(f.calls()).toHaveLength(1);
  const next = f.session.send('explicit next');
  await tick();
  f.rpc('turn-two');
  f.begin('turn-two');
  f.terminal('turn-two');
  await next;
  expect(f.commands).toHaveLength(1);
  expect(f.calls()).toHaveLength(2);
});

for (const failure of ['rpc', 'write', 'eof'] as const)
  test(`app-server native success and ${failure} failure retain independent evidence and original output`, async () => {
    const original = Error('WRITE_AFTER_FORWARD');
    const f = fixture(failure === 'write' ? { writeError: original } : {});
    await f.session.start();
    f.session.onEvent(async () => {
      throw Error('OBSERVER_FAILURE');
    });
    const pending = f.session.send('one').catch((e) => e);
    await tick();
    f.begin();
    f.text();
    f.terminal();
    if (failure === 'rpc') f.rpc('turn-one', 'RPC_AFTER_SUCCESS');
    if (failure === 'eof') f.eof();
    const error = await pending;
    await tick();
    expect(error.attempt).toMatchObject({
      nativeOutcome: 'completed',
      content: 'public output',
      localOutcome: 'rejected',
    });
    if (failure === 'write') {
      expect(error.cause).toBe(original);
      await expect(f.session.send('no ambiguous replacement')).rejects.toThrow();
    }
    if (failure === 'rpc') expect(error.message).toBe('RPC_AFTER_SUCCESS');
    expect(f.session.diagnostics.observerFailures.asynchronous).toBeGreaterThan(0);
  });

test('app-server unconfirmed EOF blocks automatic restart and preserves original binding', async () => {
  const f = fixture({ binding: 'original' });
  await f.session.start();
  const pending = f.session.send('one').catch((e) => e);
  await tick();
  f.begin();
  f.text();
  await tick();
  f.eof();
  const error = await pending;
  expect(error.attempt).toMatchObject({
    nativeOutcome: 'unknown',
    transportOutcome: 'failed',
    content: 'public output',
  });
  f.session.kill();
  await expect(f.session.start()).rejects.toThrow();
  expect(f.commands).toHaveLength(1);
  expect(f.session.externalSessionId).toBe('original');
});

test('app-server owned shell items stream once with IDs; repeated usage snapshots do not double count', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('one');
  await tick();
  f.rpc();
  f.begin();
  const item = {
    id: 'item-shell',
    type: 'commandExecution',
    command: 'bun --version',
    cwd: '/controlled',
    commandActions: [],
    status: 'inProgress',
  };
  f.notify('item/started', { turnId: 'turn-one', item, startedAtMs: 1 });
  f.notify('item/completed', {
    turnId: 'foreign',
    item: { ...item, status: 'completed', aggregatedOutput: 'FOREIGN' },
    completedAtMs: 2,
  });
  const completed = { ...item, status: 'completed', aggregatedOutput: '1.3.14', exitCode: 0 };
  f.notify('item/completed', { turnId: 'turn-one', item: completed, completedAtMs: 2 });
  f.notify('item/completed', { turnId: 'turn-one', item: completed, completedAtMs: 2 });
  for (let i = 0; i < 2; i++)
    f.notify('thread/tokenUsage/updated', {
      turnId: 'turn-one',
      tokenUsage: {
        last: { inputTokens: 10, outputTokens: 2 },
        total: { inputTokens: 100, outputTokens: 20 },
      },
    });
  f.text();
  f.terminal();
  const result = await pending;
  expect(result.events.filter((e) => e.kind === 'tool_use')).toHaveLength(1);
  expect(result.events.filter((e) => e.kind === 'tool_result')).toMatchObject([
    { itemId: 'item-shell', toolOutput: '1.3.14', toolError: false },
  ]);
  expect(result.events.find((e) => e.kind === 'tool_use')?.callId).toBeUndefined(); // item ID is not an observed call ID
  expect(result.tokens).toEqual({ input: 10, output: 2 });
  expect(f.session.totalTokens).toEqual({ input: 10, output: 2 });
});

test('a turn of several model requests counts them all, and the next one starts from there', async () => {
  const f = fixture();
  await f.session.start();
  const turn = async (turnId: string, ...inputs: number[]) => {
    const pending = f.session.send('go');
    await tick();
    f.rpc(turnId);
    f.begin(turnId);
    for (const inputTokens of inputs) {
      total += inputTokens;
      const last = { inputTokens, outputTokens: 1 };
      const tokenUsage = { last, total: { inputTokens: total, outputTokens: ++requests } };
      f.notify('thread/tokenUsage/updated', { turnId, tokenUsage });
    }
    f.text('ok', turnId);
    f.terminal(turnId);
    return (await pending).tokens;
  };
  // A resumed thread has a total of its own before the first turn here.
  let total = 5000,
    requests = 50;
  expect(await turn('turn-one', 100, 200, 300)).toEqual({ input: 600, output: 3 });
  expect(await turn('turn-two', 400)).toEqual({ input: 400, output: 1 });
  expect(f.session.totalTokens).toEqual({ input: 1000, output: 4 });
});

test('a command left running shows once, with where it ran, though it ends in a later turn', async () => {
  const f = fixture();
  await f.session.start();
  const shell = { id: 'shell', type: 'commandExecution', command: 'cat', cwd: '/elsewhere' };
  const first = f.session.send('start it');
  await tick();
  f.rpc();
  f.begin();
  f.notify('item/started', { turnId: 'turn-one', item: { ...shell, status: 'inProgress' } });
  f.text();
  f.terminal();
  await first;
  const second = f.session.send('end it');
  await tick();
  f.rpc('turn-two');
  f.begin('turn-two');
  f.notify('item/completed', { turnId: 'turn-one', item: { ...shell, status: 'completed' } });
  f.text('ok', 'turn-two');
  f.terminal('turn-two');
  await second;
  const shown = f.session.events.filter(({ kind }) => kind.startsWith('tool_'));
  expect(shown.map(({ kind }) => kind)).toEqual(['tool_use', 'tool_result']);
  expect(toolCallOf(shown[0]!)).toEqual({ kind: 'command', command: 'cat', cwd: '/elsewhere' });
});

test('app-server tokenUsage uncollapses cachedInputTokens and reasoningOutputTokens into SessionTokens', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('inspect');
  await tick();
  f.rpc();
  f.begin();
  f.notify('thread/tokenUsage/updated', {
    turnId: 'turn-one',
    tokenUsage: {
      last: {
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 120,
        reasoningOutputTokens: 90,
      },
      total: {
        inputTokens: 1000,
        cachedInputTokens: 800,
        outputTokens: 120,
        reasoningOutputTokens: 90,
      },
    },
  });
  f.text('ok');
  f.terminal();
  const result = await pending;
  expect(result.tokens).toEqual({ input: 200, output: 120, cacheRead: 800, thinking: 90 });
});

test('app-server sub-agents: a spawn is a subagent event, the child thread is tagged with it, a close ends it', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('delegate');
  await tick();
  f.rpc();
  f.begin();
  const spawn = {
    id: 'spawn-call',
    type: 'collabAgentToolCall',
    tool: 'spawnAgent',
    senderThreadId: 'thread-owned',
    receiverThreadIds: ['child-thread'],
    prompt: 'You are Warden 0.',
  };
  // The child thread is named when the call starts: its first frames are already tagged.
  f.notify('item/started', { turnId: 'turn-one', item: { ...spawn, status: 'inProgress' } });
  f.emit({
    method: 'item/completed',
    params: {
      threadId: 'child-thread',
      turnId: 'child-turn',
      item: { id: 'child-message', type: 'agentMessage', text: 'CHILD ANSWER' },
    },
  });
  f.notify('item/completed', { turnId: 'turn-one', item: { ...spawn, status: 'completed' } });
  f.emit({
    method: 'turn/completed',
    params: {
      threadId: 'child-thread',
      turn: { id: 'child-turn', status: 'completed', items: [], error: null },
    },
  });
  f.notify('item/completed', {
    turnId: 'turn-one',
    item: {
      id: 'close-call',
      type: 'collabAgentToolCall',
      tool: 'closeAgent',
      status: 'completed',
      receiverThreadIds: ['child-thread'],
    },
  });
  f.text('PARENT ANSWER');
  f.terminal();
  const result = await pending;
  expect(result.content).toBe('PARENT ANSWER');
  const lifecycle = result.events.filter((e) => e.kind === 'subagent').map((e) => e.subagent);
  expect(lifecycle).toEqual([
    {
      phase: 'started',
      taskId: 'child-thread',
      toolUseId: 'spawn-call',
      agentType: 'spawnAgent',
      depth: 1,
      backgrounded: true,
      prompt: 'You are Warden 0.',
    },
    { phase: 'ended', taskId: 'child-thread', toolUseId: 'spawn-call', status: 'closed' },
  ]);
  const child = f.session.events.filter((e) => e.parentToolUseId === 'spawn-call');
  expect(child.map((e) => [e.kind, e.unattributedReason, e.threadId])).toEqual([
    ['text', 'subagent', 'child-thread'],
    ['subagent', 'subagent', 'child-thread'],
  ]);
  expect(child[0]!.text).toBe('CHILD ANSWER');
  expect(child[1]!.subagent).toMatchObject({ phase: 'updated', status: 'completed' });
  // A closed child is no longer this session's.
  f.emit({
    method: 'item/completed',
    params: { threadId: 'child-thread', item: { id: 'late', type: 'agentMessage', text: 'LATE' } },
  });
  await tick();
  expect(f.session.events.at(-1)).toMatchObject({ unattributedReason: 'foreign-session' });
});

test('app-server resume of a thread whose rollout is gone is a typed, settled no-send', async () => {
  const f = fixture({
    binding: 'gone-thread',
    threadError: 'no rollout found for thread id gone-thread',
  });
  await f.session.start();
  const error = await f.session.send('revive me').catch((e) => e);
  const missing = nativeBindingMissing(error);
  expect(missing).toBeInstanceOf(NativeBindingMissingError);
  expect(missing).toMatchObject({ runtime: 'codex-app-server', binding: 'gone-thread' });
  expect(f.calls()).toHaveLength(0);
  // Codex said no thread exists, so nothing ran: the attempt is a no-send, not uncertain work.
  expect(error.attempt.dispatch).toBe('not-dispatched');
  expect(error.attempt.localOutcome).toBe('rejected');
  // The session is not wedged behind an unknown outcome: the next send asks Codex again.
  const again = await f.session.send('still gone').catch((e) => e);
  expect(again.message).not.toMatch(/unresolved/);
  expect(f.requests.filter((r) => r.method === 'thread/resume')).toHaveLength(2);
});

test('any other resume failure keeps its outcome unknown and blocks a retry', async () => {
  const f = fixture({ binding: 'original', threadError: 'RESUME_FAILURE' });
  await f.session.start();
  const error = await f.session.send('one').catch((e) => e);
  expect(nativeBindingMissing(error)).toBeUndefined();
  expect(error.attempt.dispatch).toBe('attempted');
  await expect(f.session.send('two')).rejects.toThrow(/unresolved/);
});

test('a resume that times out and is then answered "no rollout" still settles as a no-send', async () => {
  const f = fixture({
    binding: 'gone-thread',
    threadError: 'no rollout found for thread id gone-thread',
    holdThread: true,
  });
  await f.session.start();
  const error = await f.session.send('slow').catch((e) => e);
  expect(error.message).toMatch(/timed out/);
  f.replyThread();
  await Bun.sleep(5);
  const attempt = f.session.attempts.at(-1)!;
  expect(attempt.dispatch).toBe('not-dispatched');
  expect(f.calls()).toHaveLength(0);
  // Released: a later send asks Codex again instead of refusing on an unresolved outcome.
  const again = await f.session.send('again').catch((e) => e);
  expect(again.message).not.toMatch(/unresolved/);
});

// Recorded 2026-11-15 from codex-cli 0.169.0 app-server on a ChatGPT login (turn/completed
// `turn.error`). Codex tags a made-up id (gpt-nonexistent-9), a retired one (gpt-5-codex) and an
// API-only one (gpt-4o) alike: the login will never serve it. `codex exec` prints the same message.
const CODEX_MODEL_NOT_FOUND = {
  message: "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.",
  codexErrorInfo: 'modelNotFound',
  additionalDetails: null,
  misalignment: null,
};

test('a turn Codex fails with modelNotFound rejects with a typed missing-model error', async () => {
  const f = fixture();
  await f.session.start();
  const pending = f.session.send('hi');
  await tick();
  f.rpc();
  f.begin();
  f.notify('error', { error: CODEX_MODEL_NOT_FOUND, willRetry: false, turnId: 'turn-one' });
  f.terminal('turn-one', 'failed', CODEX_MODEL_NOT_FOUND);
  const error = await pending.catch((e) => e);
  const missing = nativeModelMissing(error);
  expect(missing).toBeInstanceOf(NativeModelMissingError);
  expect(missing).toMatchObject({
    runtime: 'codex-app-server',
    model: 'requested-model',
    message: CODEX_MODEL_NOT_FOUND.message,
  });
  expect(error.attempt).toMatchObject({ nativeOutcome: 'failed', localOutcome: 'rejected' });
  expect(error.attempt.terminal.reason).toBe(CODEX_MODEL_NOT_FOUND.message);
  // A settled native failure: the next send is dispatched, not refused as unresolved.
  const next = f.session.send('again');
  await tick();
  expect(f.calls()).toHaveLength(2);
  f.rpc('turn-two');
  f.begin('turn-two');
  f.terminal('turn-two');
  expect((await next).nativeOutcome).toBe('completed');
});

test('a turn Codex fails with invalid_encrypted_content rejects with NativeBindingMissingError and scrubs headers', async () => {
  const f = fixture({ binding: 'thread-enc' });
  await f.session.start();
  const pending = f.session.send('hi');
  await tick();
  f.rpc();
  f.begin();
  f.terminal('turn-one', 'failed', {
    codexErrorInfo: 'other',
    message: JSON.stringify({
      error: {
        type: 'invalid_request_error',
        code: 'invalid_encrypted_content',
        message: 'Encrypted content could not be decrypted or parsed.',
      },
      headers: { 'x-codex-turn-state': 'secret-turn-state-token' },
      status: 400,
    }),
  });
  const error = await pending.catch((e) => e);
  const missing = nativeBindingMissing(error);
  expect(missing).toBeInstanceOf(NativeBindingMissingError);
  expect(missing).toMatchObject({ runtime: 'codex-app-server', binding: 'thread-enc' });
  expect(error.attempt.terminal.reason).not.toContain('secret-turn-state-token');
  expect(error.attempt.terminal.reason).toContain('Encrypted conversation history');

  // Unrelated prose mentioning invalid_encrypted_content does NOT drop the native binding.
  const f2 = fixture({ binding: 'thread-ok' });
  await f2.session.start();
  const pending2 = f2.session.send('hi');
  await tick();
  f2.rpc();
  f2.begin();
  f2.terminal('turn-one', 'failed', {
    codexErrorInfo: 'other',
    message: 'User note mentioned invalid_encrypted_content in prose',
  });
  const res2 = await pending2;
  expect(res2.nativeOutcome).toBe('failed');
});

// Synthetic: a plan refusal could not be reproduced on this login; the shapes follow Codex's taxonomy.
test('usage limits and other failures naming the model stay ordinary failed turns', async () => {
  for (const error of [
    { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' },
    { message: 'The model gpt-5.6-luna is overloaded', codexErrorInfo: 'serverOverloaded' },
    { message: "The 'gpt-5.6-luna' model is not supported on your plan.", codexErrorInfo: null },
  ]) {
    const f = fixture();
    await f.session.start();
    const pending = f.session.send('hi');
    await tick();
    f.rpc();
    f.begin();
    f.terminal('turn-one', 'failed', error);
    const result = await pending;
    expect(result.nativeOutcome).toBe('failed');
    expect(nativeModelMissing(result)).toBeUndefined();
  }
});

test('serviceTier is sent on thread/start, thread/resume, and turn/start when configured', async () => {
  const requests: Request[] = [];
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  let closed = false;
  const emit = (value: unknown) => {
    if (!closed) out.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`));
  };
  const proc = {
    stdout: new ReadableStream<Uint8Array>({
      start(c) {
        out = c;
      },
    }),
    stderr: new ReadableStream<Uint8Array>(),
    stdin: {
      write(chunk: string | Uint8Array) {
        const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        for (const line of text.split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as Request;
          requests.push(msg);
          if (msg.method === 'initialize')
            emit({ id: msg.id, result: { userAgent: 'codex/0.169' } });
          else if (msg.method === 'thread/start')
            emit({
              id: msg.id,
              result: {
                thread: { id: 'thread-tier', turns: [], status: { type: 'idle' } },
                model: 'gpt-6.2-sol',
                reasoningEffort: 'medium',
                serviceTier: 'fast',
              },
            });
          else if (msg.method === 'turn/start') {
            emit({
              id: msg.id,
              result: { turn: { id: 'turn-tier', items: [], status: 'inProgress' } },
            });
            emit({
              method: 'turn/completed',
              params: {
                threadId: 'thread-tier',
                turn: { id: 'turn-tier', items: [], status: 'completed' },
              },
            });
          }
        }
        return text.length;
      },
      flush() {},
      end() {},
    },
    exited: new Promise<number>((resolve) => {
      exit = resolve;
    }),
    kill() {
      if (!closed) {
        closed = true;
        out.close();
        exit(0);
      }
    },
  };
  const session = new CodexAppServerSession({
    model: 'gpt-6.2-sol',
    serviceTier: 'fast',
    cwd: '/repo',
    spawn: () => proc,
  });
  closes.push(() => session.kill());
  await session.start();
  const res = await session.send('go');
  expect(res.nativeOutcome).toBe('completed');
  const threadStart = requests.find((r) => r.method === 'thread/start');
  const turnStart = requests.find((r) => r.method === 'turn/start');
  expect(threadStart?.params?.serviceTier).toBe('fast');
  expect(turnStart?.params?.serviceTier).toBe('fast');
  const configured = session.events.find(
    (e) =>
      e.kind === 'native_status' &&
      (e.raw as { type?: string } | undefined)?.type === 'thread-configured',
  );
  expect((configured?.raw as { serviceTier?: string } | undefined)?.serviceTier).toBe('fast');
});

test('text-only rejects contradictory options and tool gates', () => {
  expect(
    () =>
      new CodexAppServerSession({
        textOnly: true,
        appServer: { approvalPolicy: 'on-request' },
      }),
  ).toThrow('approvalPolicy "never"');
  expect(
    () =>
      new CodexAppServerSession({
        textOnly: true,
        appServer: { sandbox: 'workspace-write' },
      }),
  ).toThrow('sandbox "read-only"');
  expect(
    () =>
      new CodexAppServerSession({
        textOnly: true,
        appServer: { requiredMcpServer: { name: 'foundry', tools: ['ping'] } },
      }),
  ).toThrow('textOnly sessions have none');
  for (const key of [
    'mcp_servers',
    'mcp_servers.node_repl',
    'features.shell_tool',
    'tools',
    'tools.web_search',
    'skills',
    'web_search',
    'sandbox_mode',
    'approval_policy',
  ]) {
    expect(
      () =>
        new CodexAppServerSession({
          textOnly: true,
          appServer: { config: { [key]: true } },
        }),
    ).toThrow(`forbid thread config key "${key}"`);
  }
  const session = new CodexAppServerSession({ textOnly: true });
  expect(() => session.onToolRequest(() => ({ behavior: 'deny', message: 'no tools' }))).toThrow(
    'approvalPolicy',
  );
});

test('text-only uses decision launch args, authoritative decision config, empty MCP check, and keeps image inputs', async () => {
  const f = fixture({
    textOnly: true,
    appServer: { config: { model_provider: 'custom', 'skills.enabled': true } },
  });
  await f.session.start();
  expect(f.commands[0]?.slice(1)).toEqual(codexDecisionLaunchArgs());

  const pending = f.session.send('inspect screenshot', {
    images: [{ mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
  });
  await tick();
  await tick();
  f.rpc('turn-1');
  f.begin('turn-1');
  f.notify('item/completed', {
    turnId: 'turn-1',
    item: { id: 'm1', type: 'agentMessage', text: '{"ok":true}' },
  });
  f.terminal('turn-1');

  const res = await pending;
  expect(res.content).toBe('{"ok":true}');

  const threadStart = f.requests.find((r) => r.method === 'thread/start');
  expect(threadStart?.params?.approvalPolicy).toBe('never');
  expect(threadStart?.params?.sandbox).toBe('read-only');
  expect(threadStart?.params?.config).toEqual({
    model_provider: 'custom',
    ...CODEX_DECISION_THREAD_CONFIG,
  });
  expect(f.requests.some((r) => r.method === 'mcpServerStatus/list')).toBe(true);
  expect(f.calls()[0]?.params?.input).toEqual([
    { type: 'text', text: 'inspect screenshot' },
    { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' },
  ]);
});

test('text-only refuses loaded instructionSources without leaking paths and refuses loaded MCP servers before turn/start', async () => {
  const leaked = fixture({
    textOnly: true,
    instructionSources: ['/Users/me/.codex/AGENTS.md'],
  });
  await leaked.session.start();
  await expect(leaked.session.send('go')).rejects.toThrow('instruction-sources-loaded');
  expect(leaked.calls()).toHaveLength(0);
  const refusedEvent = leaked.session.events.find(
    (e) =>
      e.kind === 'native_status' &&
      (e.raw as { type?: string } | undefined)?.type === 'thread-refused',
  );
  expect(JSON.stringify(refusedEvent)).not.toContain('AGENTS.md');

  const withMcp = fixture({
    textOnly: true,
    mcpServers: [{ name: 'node_repl', runtimeStatus: 'connected' }],
  });
  await withMcp.session.start();
  await expect(withMcp.session.send('go')).rejects.toThrow('mcp-servers-loaded');
  expect(withMcp.calls()).toHaveLength(0);

  const missingPolicy = fixture({ textOnly: true, threadPolicy: 'omit' });
  await missingPolicy.session.start();
  await expect(missingPolicy.session.send('go')).rejects.toThrow(
    'configuration-missing-or-incompatible',
  );
  expect(missingPolicy.calls()).toHaveLength(0);

  const wrongSandbox = fixture({
    textOnly: true,
    threadPolicy: { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } },
  });
  await wrongSandbox.session.start();
  await expect(wrongSandbox.session.send('go')).rejects.toThrow(
    'configuration-missing-or-incompatible',
  );
  expect(wrongSandbox.calls()).toHaveLength(0);
});

test('text-only fails and kills the process on MCP startup, non-text items, or server requests', async () => {
  const mcpStart = fixture({ textOnly: true });
  await mcpStart.session.start();
  const mcpPending = mcpStart.session.send('go');
  await tick();
  await tick();
  mcpStart.rpc('turn-1');
  mcpStart.begin('turn-1');
  mcpStart.emitBatch([
    { method: 'mcpServer/startupStatus/updated', params: { name: 'node_repl' } },
    { method: 'mcpServer/startupStatus/updated', params: { name: 'node_repl' } },
  ]);
  await expect(mcpPending).rejects.toThrow('mcp-server-started');
  expect(mcpStart.session.alive).toBe(false);
  expect(
    mcpStart.session.events.filter(
      (e) =>
        e.kind === 'native_status' &&
        (e.raw as { type?: string } | undefined)?.type === 'text-only-violation',
    ),
  ).toHaveLength(1);

  const nonText = fixture({ textOnly: true });
  await nonText.session.start();
  const itemPending = nonText.session.send('go');
  await tick();
  await tick();
  nonText.rpc('turn-1');
  nonText.begin('turn-1');
  nonText.emit({
    method: 'item/started',
    params: { threadId: 'other-thread', item: { id: 'c1', type: 'commandExecution' } },
  });
  await expect(itemPending).rejects.toThrow('non-text-item');
  expect(nonText.session.alive).toBe(false);

  const serverReq = fixture({ textOnly: true });
  await serverReq.session.start();
  const reqPending = serverReq.session.send('go');
  await tick();
  await tick();
  serverReq.rpc('turn-1');
  serverReq.begin('turn-1');
  serverReq.emit({
    id: 99,
    method: 'item/commandExecution/requestApproval',
    params: { threadId: serverReq.threadId, turnId: 'turn-1', command: 'ls' },
  });
  await expect(reqPending).rejects.toThrow('server-request');
  expect(serverReq.session.alive).toBe(false);
});
