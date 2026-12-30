import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type DecisionBeforeTurn,
  DecisionError,
  GeminiPrimedSessions,
  nativeModelMissing,
  type PrimedEvent,
} from '../src';
import { fakeProcess, tick } from './helpers/fake-process';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-primed-test-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type PromptBehavior =
  | 'answer'
  | 'no-output-tokens'
  | 'slow'
  | 'hang-ack-cancel'
  | 'hang-ignore-cancel'
  | 'tool-call'
  | 'late-tool-after-cancel'
  | 'permission-tool'
  | 'permission-interaction'
  | 'server-request'
  | 'rate-limit'
  | 'quota-reached'
  | 'empty-content'
  | 'max-tokens'
  | 'crash';

interface AcpDoubleOptions {
  slowInitMs?: number;
  slowNewMs?: number;
  slowForkMs?: number;
  hangCreate?: (method: 'session/new' | 'session/fork') => boolean;
  closeCapability?: boolean;
  forkCapability?: boolean;
  /** Sessions the server has dropped: copying one is refused. */
  dropped?: Set<string>;
  omitConfigOptionsOnNew?: boolean;
  omitEffortOption?: boolean;
  omitConfigOptionsOnSet?: boolean;
  setModelReply?: Record<string, unknown>;
  setModelError?: { code: number; message: string };
  initialModel?: string;
  acceptedModels?: string[];
  keepWrongModel?: string;
  initialEffort?: string;
  effortOptions?: string[];
  authErrorOnInit?: boolean;
  behavior?: (input: string, callIndex: number) => PromptBehavior;
  /** `inputTokens` an answered prompt reports. Default 1200. */
  inputTokens?: (callIndex: number) => number;
}

function acpServer(opts: AcpDoubleOptions = {}) {
  const processes: ReturnType<typeof fakeProcess>[] = [];
  const argvs: string[][] = [];
  const envs: Record<string, string | undefined>[] = [];
  const createdSessions: Array<{
    sessionId: string;
    copyOf?: string;
    meta?: unknown;
    agentFileContent?: string;
  }> = [];
  const promptedSessions: string[] = [];
  const promptedTexts: string[] = [];
  const configCalls: string[] = [];
  const closedSessions: string[] = [];
  const cancelledSessions: string[] = [];
  const permissionReplies: unknown[] = [];
  const appliedEfforts = new Map<string, string>();
  let sessionSeq = 0;
  let promptSeq = 0;

  const spawn = (
    argv: readonly string[],
    options: { cwd?: string; env: Record<string, string | undefined> },
  ) => {
    argvs.push([...argv]);
    envs.push(options.env);
    const currentModels = new Map<string, string>();
    const currentEfforts = new Map<string, string>();
    const pendingPrompts = new Map<
      string,
      {
        id: string | number;
        behavior: PromptBehavior;
        emit: (frame: unknown) => void;
      }
    >();

    const fake = fakeProcess((m, io) => {
      if (!m.method && m.id !== undefined) {
        permissionReplies.push(m.result ?? m.error);
        return;
      }
      const reply = (result: unknown) => io.emit({ id: m.id, result });
      const fail = (code: number, message: string) =>
        io.emit({ id: m.id, error: { code, message } });
      const p = (m.params ?? {}) as Record<string, unknown>;

      const buildConfigOptions = (sid: string) => {
        const list: unknown[] = [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: currentModels.get(sid) ?? 'gemini-4-neon',
          },
        ];
        if (!opts.omitEffortOption) {
          list.push({
            id: 'thought_level',
            name: 'Thinking',
            category: 'thought_level',
            type: 'select',
            currentValue: currentEfforts.get(sid) ?? 'high',
            options: (opts.effortOptions ?? ['low', 'medium', 'high']).map((v) => ({
              value: v,
              name: v,
            })),
          });
        }
        return list;
      };

      switch (m.method) {
        case 'initialize': {
          const respondInit = () => {
            if (opts.authErrorOnInit)
              return fail(-32000, 'Authentication required: please sign in');
            return reply({
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: {
                  ...(opts.closeCapability === false ? {} : { close: {} }),
                  ...(opts.forkCapability === false ? {} : { fork: {} }),
                },
              },
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            });
          };
          if (opts.slowInitMs) setTimeout(respondInit, opts.slowInitMs);
          else respondInit();
          return;
        }
        case 'session/new':
        case 'session/fork': {
          if (opts.hangCreate?.(m.method)) return;
          const copyOf = m.method === 'session/fork' ? String(p.sessionId ?? '') : undefined;
          if (copyOf !== undefined && (!currentModels.has(copyOf) || opts.dropped?.has(copyOf)))
            return fail(-32002, `Session not found: ${copyOf}`);
          const finishNew = () => {
            const sid = `sess-${++sessionSeq}`;
            const sessionCwd = typeof p.cwd === 'string' ? p.cwd : options.cwd;
            let agentFileContent: string | undefined;
            if (sessionCwd) {
              try {
                agentFileContent = readFileSync(
                  join(sessionCwd, '.agents', 'agents', 'text-only.md'),
                  'utf8',
                );
              } catch {
                /* ignore missing */
              }
            }
            createdSessions.push({
              sessionId: sid,
              ...(copyOf ? { copyOf } : {}),
              meta: p._meta,
              agentFileContent,
            });
            // agy 1.6.4: a copy keeps its source's model and effort, and reads the agent file again.
            const model = currentModels.get(copyOf ?? '') ?? opts.initialModel ?? 'gemini-4-neon';
            const effort = currentEfforts.get(copyOf ?? '') ?? opts.initialEffort ?? 'high';
            currentModels.set(sid, model);
            currentEfforts.set(sid, effort);
            appliedEfforts.set(sid, effort);
            if (opts.omitConfigOptionsOnNew) {
              return reply({ sessionId: sid, models: { currentModelId: model } });
            }
            return reply({ sessionId: sid, configOptions: buildConfigOptions(sid) });
          };
          const slowMs = copyOf ? opts.slowForkMs : opts.slowNewMs;
          if (slowMs) setTimeout(finishNew, slowMs);
          else finishNew();
          return;
        }
        case 'session/set_model': {
          if (opts.setModelError) return fail(opts.setModelError.code, opts.setModelError.message);
          return reply(opts.setModelReply ?? {});
        }
        case 'session/set_config_option': {
          const sid = String(p.sessionId ?? '');
          const configId = String(p.configId ?? '');
          const value = String(p.value ?? '');
          configCalls.push(`${sid}:${configId}=${value}`);
          if (configId === 'model') {
            if (opts.acceptedModels && !opts.acceptedModels.includes(value)) {
              return fail(-32602, `Invalid value for config option 'model': ${value}`);
            }
            currentModels.set(sid, opts.keepWrongModel ?? value);
          } else if (configId === 'thought_level') {
            currentEfforts.set(sid, value);
            appliedEfforts.set(sid, value);
          }
          if (opts.omitConfigOptionsOnSet) return reply({});
          return reply({ configOptions: buildConfigOptions(sid) });
        }
        case 'session/close': {
          closedSessions.push(String(p.sessionId ?? ''));
          return reply({});
        }
        case 'session/cancel': {
          const sid = String(p.sessionId ?? '');
          cancelledSessions.push(sid);
          const pending = pendingPrompts.get(sid);
          if (pending) {
            if (
              pending.behavior === 'hang-ack-cancel' ||
              pending.behavior === 'permission-interaction'
            ) {
              pendingPrompts.delete(sid);
              pending.emit({ id: pending.id, result: { stopReason: 'cancelled' } });
            } else if (pending.behavior === 'late-tool-after-cancel') {
              pendingPrompts.delete(sid);
              pending.emit({ id: pending.id, result: { stopReason: 'cancelled' } });
              setTimeout(() => {
                pending.emit({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: 'tool_call',
                      name: 'run_command',
                      toolCallId: 'late-1',
                    },
                  },
                });
              }, 15);
            }
          }
          return;
        }
        case 'session/prompt': {
          const sid = String(p.sessionId ?? '');
          const promptArr = (p.prompt as Array<{ text?: string }>) ?? [];
          const text = promptArr[0]?.text ?? '';
          const idx = ++promptSeq;
          promptedSessions.push(sid);
          promptedTexts.push(text);
          const behavior = opts.behavior?.(text, idx) ?? 'answer';

          if (behavior === 'crash') {
            io.exit(1);
            return;
          }
          if (behavior === 'rate-limit') {
            return fail(429, 'RESOURCE_EXHAUSTED: rate limit exceeded');
          }
          if (behavior === 'quota-reached') {
            // Frames captured from agy 1.6.1 on an exhausted subscription (2026-12-20).
            io.emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 },
              },
            });
            io.emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h23m35s.\n',
                  },
                  messageId: 'step-1',
                },
              },
            });
            return reply({ stopReason: 'end_turn' });
          }
          if (behavior === 'empty-content') {
            return reply({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 40 } });
          }
          if (behavior === 'max-tokens') {
            io.emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '{"why":"adds a second rate limiter beside' },
                },
              },
            });
            return reply({ stopReason: 'max_tokens' });
          }
          if (behavior === 'no-output-tokens') {
            return reply({ stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 0 } });
          }
          if (
            behavior === 'hang-ack-cancel' ||
            behavior === 'hang-ignore-cancel' ||
            behavior === 'late-tool-after-cancel'
          ) {
            if (m.id !== undefined) pendingPrompts.set(sid, { id: m.id, behavior, emit: io.emit });
            return;
          }
          if (behavior === 'tool-call') {
            io.emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'tool_call', name: 'read_file', toolCallId: 'tc-1' },
              },
            });
            return;
          }
          if (behavior === 'permission-tool') {
            io.emit({
              jsonrpc: '2.0',
              id: `perm-${idx}`,
              method: 'session/request_permission',
              params: { sessionId: sid, toolCall: { toolCallId: 'tc-99', name: 'run_command' } },
            });
            return;
          }
          if (behavior === 'permission-interaction') {
            if (m.id !== undefined) pendingPrompts.set(sid, { id: m.id, behavior, emit: io.emit });
            io.emit({
              jsonrpc: '2.0',
              id: `ask-${idx}`,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: { toolCallId: 'interaction_ask_1', name: 'ask_user' },
              },
            });
            return;
          }
          if (behavior === 'server-request') {
            io.emit({
              jsonrpc: '2.0',
              id: `srv-${idx}`,
              method: 'fs/read_text_file',
              params: { sessionId: sid, path: '/etc/passwd' },
            });
            return;
          }
          const respond = () => {
            const inputTokens = opts.inputTokens?.(idx) ?? 1200;
            io.emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `reply:${text}` },
                },
              },
            });
            reply({
              stopReason: 'end_turn',
              usage: {
                inputTokens,
                outputTokens: 12,
                cachedReadTokens: 0,
                thoughtTokens: 10,
                totalTokens: inputTokens + 22,
              },
            });
          };
          if (behavior === 'slow') {
            setTimeout(respond, 60);
            return;
          }
          respond();
        }
      }
    });
    processes.push(fake);
    return Object.assign(fake.proc, { pid: 10_000 + processes.length });
  };

  return {
    spawn,
    processes,
    argvs,
    envs,
    createdSessions,
    promptedSessions,
    promptedTexts,
    configCalls,
    closedSessions,
    cancelledSessions,
    permissionReplies,
    appliedEfforts,
  };
}

describe('GeminiPrimedSessions', () => {
  test('launches text-only ACP agent with stripped env, runs each decision on its own copy of one configured session, and closes the copies', async () => {
    const cwd = makeTempDir();
    const srv = acpServer();
    const events: PrimedEvent[] = [];
    const sessions = new GeminiPrimedSessions({
      cwd,
      model: 'gemini-4-hydrogen',
      effort: 'low',
      baseInstructions: 'Custom text-only base.',
      env: { GEMINI_API_KEY: 'should-be-stripped', CUSTOM_OK: '1' },
      spawn: srv.spawn,
      onEvent: (e) => events.push(e),
    });
    cleanup.push(() => sessions.close());

    await sessions.start();
    expect(srv.argvs).toHaveLength(1);
    expect(srv.argvs[0]).toEqual([
      'agy',
      'acp',
      '--stdio',
      '--agent',
      'text-only',
      '--include-default-customizations=false',
      '--disable-telemetry',
    ]);
    expect(srv.envs[0]?.GEMINI_API_KEY).toBeUndefined();
    expect(srv.envs[0]?.CUSTOM_OK).toBe('1');
    expect(srv.envs[0]?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1');

    const agentFile = readFileSync(join(cwd, '.agents', 'agents', 'text-only.md'), 'utf8');
    expect(agentFile).toContain('tools: []');
    expect(agentFile).toContain('commandExecutionPolicy: "off"');
    expect(agentFile).toContain('Custom text-only base.');

    const spec = { key: 'jobs-cron', instructions: 'Classify region.', context: 'Cron rules.' };
    await sessions.prime(spec);
    expect(sessions.isPrimed(spec)).toBe(true);

    const [r1, r2] = await Promise.all([
      sessions.decide(spec, { input: 'm1' }),
      sessions.decide(spec, { input: 'm2' }),
    ]);
    expect(r1.content).toBe('reply:m1');
    expect(r2.content).toBe('reply:m2');
    expect(r1.model).toBe('gemini-4-hydrogen');
    expect(r1.prime).toBe('warm');
    expect(r1.tokens?.input).toBe(1200);
    expect(r1.threadId).not.toBe(r2.threadId);
    expect(srv.processes).toHaveLength(1);
    const [prepared, ...copies] = srv.createdSessions;
    expect(copies.map((copy) => copy.copyOf)).toEqual(Array(2).fill(prepared?.sessionId));
    expect(new Set<string | undefined>(srv.promptedSessions)).toEqual(
      new Set([r1.threadId, r2.threadId]),
    );
    expect(srv.configCalls).toEqual([
      `${prepared?.sessionId}:model=gemini-4-hydrogen`,
      `${prepared?.sessionId}:thought_level=low`,
    ]);
    // Standing context is placed in text-only.md (BEFORE Conversation ID for implicit prefix caching),
    // NOT in _meta.antigravity.systemPrompt.append (which sits AFTER Conversation ID).
    expect(copies[0]?.meta).toBeUndefined();
    expect(copies[0]?.agentFileContent).toContain('Custom text-only base.');
    expect(copies[0]?.agentFileContent).toContain('Classify region.');
    expect(copies[0]?.agentFileContent).toContain('Cron rules.');
    expect(prepared?.agentFileContent).toContain('NO INSTRUCTIONS');
    expect(prepared?.agentFileContent).not.toContain('Classify region.');

    await tick(10);
    expect(srv.closedSessions).toHaveLength(2);
    expect(events.some((e) => e.type === 'process-started')).toBe(true);
    expect(events.some((e) => e.type === 'decision')).toBe(true);
  });

  test('serializes write -> session/fork across concurrent regions, preserves frontmatter with --- in context, and handles session/fork timeouts, aborts & close', async () => {
    // 1. Concurrent distinct regions with delayed session/fork never cross-contaminate text-only.md
    const slowSrv = acpServer({ slowForkMs: 25 });
    const slowSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: slowSrv.spawn,
    });
    cleanup.push(() => slowSessions.close());

    const [ra, rb] = await Promise.all([
      slowSessions.decide(
        {
          key: 'reg-a',
          instructions: 'Region A instructions.',
          context: '---\nBody with horizontal rule\n---',
        },
        { input: 'qa' },
      ),
      slowSessions.decide(
        { key: 'reg-b', instructions: 'Region B instructions.' },
        { input: 'qb' },
      ),
    ]);
    expect(ra.content).toBe('reply:qa');
    expect(rb.content).toBe('reply:qb');
    const sessA = slowSrv.createdSessions.find((s) => s.sessionId === ra.threadId);
    const sessB = slowSrv.createdSessions.find((s) => s.sessionId === rb.threadId);
    expect(sessA?.agentFileContent?.startsWith('---\nname: text-only\n')).toBe(true);
    expect(sessA?.agentFileContent).toContain('tools: []');
    expect(sessA?.agentFileContent).toContain('commandExecutionPolicy: "off"');
    expect(sessA?.agentFileContent).toContain('Region A instructions.');
    expect(sessA?.agentFileContent).toContain('Body with horizontal rule');
    expect(sessA?.agentFileContent).not.toContain('Region B instructions.');
    expect(sessB?.agentFileContent).toContain('Region B instructions.');
    expect(sessB?.agentFileContent).not.toContain('Region A instructions.');

    // 2. Timeout waiting on _sessionCreateSlots reports 'timeout' (not 'busy') and late session/fork closes cleanly
    const lateSrv = acpServer({ slowForkMs: 60 });
    const lateSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 150,
      spawn: lateSrv.spawn,
    });
    cleanup.push(() => lateSessions.close());
    await lateSessions.start();

    const firstSlow = lateSessions
      .decide({ key: 'slow-1', instructions: 'Slow 1' }, { input: 'm1', timeoutMs: 25 })
      .catch((e) => e);
    const queuedWaiter = lateSessions
      .decide({ key: 'slow-2', instructions: 'Slow 2' }, { input: 'm2', timeoutMs: 25 })
      .catch((e) => e);
    const [firstErr, queuedErr] = await Promise.all([firstSlow, queuedWaiter]);
    expect(firstErr).toMatchObject({
      reason: 'timeout',
      dispatch: 'not-dispatched',
      settled: true,
    });
    expect(queuedErr).toMatchObject({
      reason: 'timeout',
      dispatch: 'not-dispatched',
      settled: true,
    });
    // Wait for late session/fork to settle and auto-close, keeping the process alive
    await tick(80);
    expect(lateSrv.closedSessions).toHaveLength(1);
    expect(lateSessions.snapshot().processAlive).toBe(true);
    const afterLate = await lateSessions.decide(
      { key: 'slow-3', instructions: 'After late' },
      { input: 'ok', timeoutMs: 200 },
    );
    expect(afterLate.content).toBe('reply:ok');

    // 3. Hanging session/fork aborted by caller recycles after cancelAckMs, releases _sessionCreateSlots, and recovers
    const hangEvents: PrimedEvent[] = [];
    let forks = 0;
    const hangSrv = acpServer({
      hangCreate: (method) => method === 'session/fork' && ++forks === 1,
    });
    const hangSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 40,
      spawn: hangSrv.spawn,
      onEvent: (e) => hangEvents.push(e),
    });
    cleanup.push(() => hangSessions.close());
    await hangSessions.start();
    const ac = new AbortController();
    const abortedNew = hangSessions.decide(
      { key: 'hang', instructions: 'Hang' },
      { input: 'x', signal: ac.signal },
    );
    await tick(10);
    ac.abort();
    await expect(abortedNew).rejects.toMatchObject({
      reason: 'aborted',
      dispatch: 'not-dispatched',
      settled: true,
    });
    await tick(70);
    expect(
      hangEvents.some(
        (e) => e.type === 'process-recycled' && e.reason === 'unacknowledged-session-create',
      ),
    ).toBe(true);
    const recoveredAfterHang = await hangSessions.decide(
      { key: 'hang-recovered', instructions: 'Recovered' },
      { input: 'ok', timeoutMs: 200 },
    );
    expect(recoveredAfterHang.content).toBe('reply:ok');
    expect(hangSessions.snapshot().generation).toBe(2);

    // 4. close() drains waiters queued behind _sessionCreateSlots
    const drainSrv = acpServer({ slowForkMs: 60 });
    const drainSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      maxConcurrent: 2,
      spawn: drainSrv.spawn,
    });
    await drainSessions.start();
    const inCreate = drainSessions
      .decide({ key: 'd1', instructions: 'D1' }, { input: 'x' })
      .catch((e) => e);
    const waitingCreate = drainSessions.decide({ key: 'd2', instructions: 'D2' }, { input: 'y' });
    await tick(10);
    const closePromise = drainSessions.close();
    await expect(waitingCreate).rejects.toMatchObject({
      reason: 'closed',
      dispatch: 'not-dispatched',
    });
    await inCreate;
    await closePromise;
  });

  test('prepares one session per model and effort, whoever asks first', async () => {
    const srv = acpServer({ slowNewMs: 25 });
    const sessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      effort: 'low',
      spawn: srv.spawn,
    });
    cleanup.push(() => sessions.close());
    const spec = { key: 'k', instructions: 'i' };

    // The first caller giving up doesn't cost the second its answer.
    const gone = new AbortController();
    const first = sessions.decide(spec, { input: 'a', signal: gone.signal }).catch((e) => e);
    const second = sessions.decide(spec, { input: 'b' });
    await tick(5);
    gone.abort();
    expect(await first).toMatchObject({ reason: 'aborted', dispatch: 'not-dispatched' });
    expect((await second).content).toBe('reply:b');

    await sessions.decide(spec, { input: 'c', effort: 'high' });
    await sessions.decide(spec, { input: 'd' });
    const prepared = srv.createdSessions.filter((session) => !session.copyOf);
    expect(prepared).toHaveLength(2);
    expect(srv.createdSessions.filter((session) => session.copyOf)).toHaveLength(3);
    for (const { sessionId } of prepared) {
      expect(srv.promptedSessions).not.toContain(sessionId);
      expect(srv.closedSessions).not.toContain(sessionId);
    }
  });

  test('a prepared session the server drops costs the decisions on it, not the later ones', async () => {
    const dropped = new Set<string>();
    const srv = acpServer({ dropped });
    const sessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: srv.spawn,
    });
    cleanup.push(() => sessions.close());
    const spec = { key: 'k', instructions: 'i' };
    await sessions.decide(spec, { input: 'a' });
    dropped.add(srv.createdSessions[0]?.sessionId ?? '');
    const refused = await Promise.allSettled([
      sessions.decide(spec, { input: 'b' }),
      sessions.decide(spec, { input: 'c' }),
    ]);
    for (const { status } of refused) expect(status).toBe('rejected');
    expect((await sessions.decide(spec, { input: 'd' })).content).toBe('reply:d');
    expect(srv.createdSessions.filter((session) => !session.copyOf)).toHaveLength(2);
    expect(sessions.snapshot().generation).toBe(1);
    expect([...dropped].filter((id) => !srv.closedSessions.includes(id))).toEqual([]);
  });

  test('every decision waiting on a preparation hears that it failed or that the sessions closed', async () => {
    const spec = { key: 'k', instructions: 'i' };
    const waiting = (options: AcpDoubleOptions) => {
      const sessions = new GeminiPrimedSessions({
        cwd: makeTempDir(),
        model: 'gemini-4-hydrogen',
        spawn: acpServer(options).spawn,
      });
      cleanup.push(() => sessions.close());
      const decisions = ['a', 'b', 'c'].map((input) =>
        sessions.decide(spec, { input }).catch((error) => error),
      );
      return { sessions, decisions };
    };
    const failing = waiting({ slowNewMs: 10, keepWrongModel: 'gemini-4-neon' });
    const errors = await Promise.all(failing.decisions);
    expect(errors.map(({ reason }) => reason)).toEqual(Array(3).fill('model-missing'));
    expect(new Set(errors.map(({ admissionId }) => admissionId)).size).toBe(3);

    const closing = waiting({ slowNewMs: 60 });
    await tick(10);
    await closing.sessions.close();
    for (const error of await Promise.all(closing.decisions))
      expect(error).toMatchObject({ dispatch: 'not-dispatched' });
  });

  test('a session that cannot be prepared fails its decisions, and the next one prepares again', async () => {
    let creates = 0;
    const events: PrimedEvent[] = [];
    const srv = acpServer({
      hangCreate: (method) => method === 'session/new' && ++creates === 1,
    });
    const sessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      startupTimeoutMs: 30,
      cancelAckMs: 20,
      spawn: srv.spawn,
      onEvent: (event) => events.push(event),
    });
    cleanup.push(() => sessions.close());
    const spec = { key: 'k', instructions: 'i' };
    await expect(sessions.decide(spec, { input: 'x' })).rejects.toMatchObject({
      reason: 'timeout',
      dispatch: 'not-dispatched',
      admissionId: expect.any(String),
    });
    await tick(40);
    expect(events).toContainEqual({
      type: 'process-recycled',
      generation: 1,
      reason: 'unacknowledged-session-create',
    });
    expect((await sessions.decide(spec, { input: 'y' })).content).toBe('reply:y');
    expect(sessions.snapshot().generation).toBe(2);

    const noFork = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({ forkCapability: false }).spawn,
    });
    cleanup.push(() => noFork.close());
    await expect(noFork.start()).rejects.toThrow(/session\/fork/);
  });

  test('refuses cwd inside a git checkout (including symlinks) and refuses symlinked agent file', async () => {
    const gitParent = makeTempDir();
    mkdirSync(join(gitParent, '.git'));
    const childDir = join(gitParent, 'nested');
    mkdirSync(childDir);
    expect(() => new GeminiPrimedSessions({ cwd: childDir, model: 'gemini-4-hydrogen' })).toThrow(
      /outside any git checkout/,
    );

    const symlinkHost = makeTempDir();
    const sneakyLink = join(symlinkHost, 'sneaky');
    symlinkSync(childDir, sneakyLink);
    expect(() => new GeminiPrimedSessions({ cwd: sneakyLink, model: 'gemini-4-hydrogen' })).toThrow(
      /outside any git checkout/,
    );

    const cleanDir = makeTempDir();
    const target = join(cleanDir, 'outside.txt');
    writeFileSync(target, 'keep');
    mkdirSync(join(cleanDir, '.agents', 'agents'), { recursive: true });
    symlinkSync(target, join(cleanDir, '.agents', 'agents', 'text-only.md'));
    const sessions = new GeminiPrimedSessions({
      cwd: cleanDir,
      model: 'gemini-4-hydrogen',
      spawn: acpServer().spawn,
    });
    cleanup.push(() => sessions.close());
    await expect(sessions.start()).rejects.toThrow(/symlink/);
    expect(readFileSync(target, 'utf8')).toBe('keep');

    // Dangling symlink must also be refused (existsSync returns false, lstatSync catches it)
    const danglingDir = makeTempDir();
    mkdirSync(join(danglingDir, '.agents', 'agents'), { recursive: true });
    symlinkSync(
      join(danglingDir, 'does-not-exist.txt'),
      join(danglingDir, '.agents', 'agents', 'text-only.md'),
    );
    const danglingSessions = new GeminiPrimedSessions({
      cwd: danglingDir,
      model: 'gemini-4-hydrogen',
      spawn: acpServer().spawn,
    });
    cleanup.push(() => danglingSessions.close());
    await expect(danglingSessions.start()).rejects.toThrow(/symlink/);
  });

  test('close() during startup kills the spawned process and never leaks processAlive', async () => {
    const cwd = makeTempDir();
    const srv = acpServer({ slowInitMs: 40 });
    const sessions = new GeminiPrimedSessions({
      cwd,
      model: 'gemini-4-hydrogen',
      spawn: srv.spawn,
    });

    const startPromise = sessions.start().catch((e) => e);
    await tick(5);
    await sessions.close();
    const err = await startPromise;
    expect(err).toMatchObject({ reason: 'closed' });
    expect(sessions.snapshot().processAlive).toBe(false);
    expect(sessions.snapshot().closed).toBe(true);
  });

  test('fails closed on unverified model/set_model and missing effort option', async () => {
    const unverifiedSet = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({ omitConfigOptionsOnSet: true }).spawn,
    });
    cleanup.push(() => unverifiedSet.close());
    await expect(
      unverifiedSet.decide({ key: 'k', instructions: 'i' }, { input: 'x' }),
    ).rejects.toMatchObject({ reason: 'model-missing', dispatch: 'not-dispatched' });

    const wrongModel = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({ keepWrongModel: 'gemini-4-neon' }).spawn,
    });
    cleanup.push(() => wrongModel.close());
    let caught: unknown;
    try {
      await wrongModel.decide({ key: 'k', instructions: 'i' }, { input: 'x' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DecisionError);
    expect((caught as DecisionError).reason).toBe('model-missing');
    expect(nativeModelMissing(caught)).toBeDefined();

    // session/set_model fallback: empty reply fails closed, -32601 reports not-dispatched
    const setModelUnverified = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({ omitConfigOptionsOnNew: true, setModelReply: {} }).spawn,
    });
    cleanup.push(() => setModelUnverified.close());
    await expect(
      setModelUnverified.decide({ key: 'k', instructions: 'i' }, { input: 'x' }),
    ).rejects.toMatchObject({ reason: 'model-missing', dispatch: 'not-dispatched' });

    const setModelRefused = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({
        omitConfigOptionsOnNew: true,
        setModelError: { code: -32601, message: 'Method not found' },
      }).spawn,
    });
    cleanup.push(() => setModelRefused.close());
    await expect(
      setModelRefused.decide({ key: 'k', instructions: 'i' }, { input: 'x' }),
    ).rejects.toMatchObject({ reason: 'native-failed', dispatch: 'not-dispatched' });

    // Missing effort option fails closed when effort is requested
    const noEffortOpt = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      effort: 'low',
      spawn: acpServer({ omitEffortOption: true }).spawn,
    });
    cleanup.push(() => noEffortOpt.close());
    await expect(
      noEffortOpt.decide({ key: 'k', instructions: 'i' }, { input: 'x' }),
    ).rejects.toMatchObject({ reason: 'prime-failed', dispatch: 'not-dispatched' });
  });

  test('a decision turn without usable content rejects, never returns content: quota reached, rate limit, max_tokens, no output tokens, empty content', async () => {
    const rejected: PromptBehavior[] = [
      'quota-reached',
      'rate-limit',
      'max-tokens',
      'no-output-tokens',
      'empty-content',
    ];
    const server = acpServer({
      behavior: (input) => rejected.find((behavior) => behavior === input) ?? 'answer',
    });
    const sessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-neon',
      spawn: server.spawn,
    });
    cleanup.push(() => sessions.close());
    const spec = { key: 'k', instructions: 'i' };

    let quota: unknown;
    try {
      await sessions.decide(spec, { input: 'quota-reached' });
    } catch (e) {
      quota = e;
    }
    expect(quota).toBeInstanceOf(DecisionError);
    expect(quota).toMatchObject({ reason: 'rate-limited', dispatch: 'attempted', settled: true });
    expect((quota as DecisionError).message).toStartWith('⚠ Individual quota reached');

    // A stop other than end_turn, even with no usage: the partial text sets neither the reason nor the message.
    await expect(sessions.decide(spec, { input: 'max-tokens' })).rejects.toMatchObject({
      reason: 'native-failed',
      dispatch: 'attempted',
      settled: true,
      message: 'ACP decision turn stopped with max_tokens',
    });
    await expect(sessions.decide(spec, { input: 'rate-limit' })).rejects.toMatchObject({
      reason: 'rate-limited',
      dispatch: 'attempted',
    });

    await expect(sessions.decide(spec, { input: 'no-output-tokens' })).rejects.toMatchObject({
      reason: 'native-failed',
      dispatch: 'attempted',
      message: 'ACP decision turn reported no output tokens',
    });
    await expect(sessions.decide(spec, { input: 'empty-content' })).rejects.toMatchObject({
      reason: 'native-failed',
      message: 'ACP decision returned empty content',
    });

    // A rejected decision leaves the warm process serving.
    expect((await sessions.decide(spec, { input: 'ok' })).content).toBe('reply:ok');
    expect(server.processes).toHaveLength(1);
  });

  test('timeout & abort wait for cancel ack (settled:true) or recycle on unacknowledged cancel (settled:false), and late tool_call recycles', async () => {
    // Case A: server acknowledges session/cancel -> settled:true and process stays alive
    const ackSrv = acpServer({ behavior: () => 'hang-ack-cancel' });
    const ackSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 100,
      spawn: ackSrv.spawn,
    });
    cleanup.push(() => ackSessions.close());
    await expect(
      ackSessions.decide({ key: 'k', instructions: 'i' }, { input: 'x', timeoutMs: 30 }),
    ).rejects.toMatchObject({ reason: 'timeout', dispatch: 'attempted', settled: true });
    expect(ackSessions.snapshot().processAlive).toBe(true);
    expect(ackSrv.cancelledSessions).toHaveLength(1);

    // Case B: server ignores session/cancel -> recycles and reports settled:false
    const ignoreEvents: PrimedEvent[] = [];
    const ignoreSrv = acpServer({ behavior: () => 'hang-ignore-cancel' });
    const ignoreSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 40,
      spawn: ignoreSrv.spawn,
      onEvent: (e) => ignoreEvents.push(e),
    });
    cleanup.push(() => ignoreSessions.close());
    await expect(
      ignoreSessions.decide({ key: 'k', instructions: 'i' }, { input: 'x', timeoutMs: 25 }),
    ).rejects.toMatchObject({ reason: 'timeout', dispatch: 'attempted', settled: false });
    expect(ignoreSessions.snapshot().processAlive).toBe(false);
    expect(
      ignoreEvents.some(
        (e) => e.type === 'process-recycled' && e.reason === 'unacknowledged-cancel',
      ),
    ).toBe(true);

    // Case C: late tool_call arriving after timeout/cancel on an untracked session STILL triggers violation + recycle
    const lateEvents: PrimedEvent[] = [];
    const lateSrv = acpServer({ behavior: () => 'late-tool-after-cancel' });
    const lateSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 100,
      spawn: lateSrv.spawn,
      onEvent: (e) => lateEvents.push(e),
    });
    cleanup.push(() => lateSessions.close());
    await expect(
      lateSessions.decide({ key: 'k', instructions: 'i' }, { input: 'x', timeoutMs: 25 }),
    ).rejects.toMatchObject({ reason: 'timeout', settled: true });
    await tick(40);
    expect(lateEvents.some((e) => e.type === 'violation')).toBe(true);
    expect(lateSessions.snapshot().processAlive).toBe(false);
  });

  test('preserves admissionId on violation/interaction errors, handles abort during onAdmission, and scopes interaction_*', async () => {
    const cwd = makeTempDir();
    const events: PrimedEvent[] = [];
    const srv = acpServer({
      behavior: (input) => {
        if (input === 'ask') return 'permission-interaction';
        if (input === 'tool') return 'tool-call';
        return 'answer';
      },
    });
    const sessions = new GeminiPrimedSessions({
      cwd,
      model: 'gemini-4-hydrogen',
      spawn: srv.spawn,
      onEvent: (e) => events.push(e),
    });
    cleanup.push(() => sessions.close());

    // Abort raised inside onAdmission prevents dispatch
    const ac = new AbortController();
    await expect(
      sessions.decide(
        { key: 'k0', instructions: 'i' },
        {
          input: 'never-sent',
          signal: ac.signal,
          onAdmission: async () => {
            ac.abort();
          },
        },
      ),
    ).rejects.toMatchObject({ reason: 'aborted', dispatch: 'not-dispatched', settled: true });

    // interaction_* preserves admissionId, fails only that call, keeps gen 1 alive
    let seenAdmissionId: string | undefined;
    let caughtAsk: unknown;
    try {
      await sessions.decide(
        { key: 'k1', instructions: 'i' },
        {
          input: 'ask',
          onAdmission: (a) => {
            seenAdmissionId = a.admissionId;
          },
        },
      );
    } catch (e) {
      caughtAsk = e;
    }
    expect(caughtAsk).toMatchObject({
      reason: 'native-failed',
      settled: true,
      admissionId: seenAdmissionId,
    });
    expect(sessions.snapshot().generation).toBe(1);
    expect(sessions.snapshot().processAlive).toBe(true);

    // Real tool_call preserves admissionId, recycles process, and enters violation backoff
    let violAdmissionId: string | undefined;
    let caughtViol: unknown;
    try {
      await sessions.decide(
        { key: 'k2', instructions: 'i' },
        {
          input: 'tool',
          onAdmission: (a) => {
            violAdmissionId = a.admissionId;
          },
        },
      );
    } catch (e) {
      caughtViol = e;
    }
    expect(caughtViol).toMatchObject({ reason: 'violation', admissionId: violAdmissionId });
    await tick(20);
    expect(sessions.snapshot().processAlive).toBe(false);
    // Immediate retry hits violation backoff
    await expect(
      sessions.decide({ key: 'k3', instructions: 'i' }, { input: 'too-soon' }),
    ).rejects.toMatchObject({ reason: 'transport', dispatch: 'not-dispatched' });
    await tick(550);
    const recovered = await sessions.decide({ key: 'k3', instructions: 'i' }, { input: 'ok' });
    expect(recovered.content).toBe('reply:ok');
    expect(sessions.snapshot().generation).toBe(2);
  });

  test('preserves auth error during startup backoff and skips session/close when unsupported', async () => {
    // Auth error stays 'auth' during crash backoff (never masked as 'transport')
    const authSrv = acpServer({ authErrorOnInit: true });
    const authSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: authSrv.spawn,
    });
    cleanup.push(() => authSessions.close());
    await expect(
      authSessions.decide({ key: 'k', instructions: 'i' }, { input: 'a' }),
    ).rejects.toMatchObject({ reason: 'auth', dispatch: 'not-dispatched' });
    await expect(
      authSessions.decide({ key: 'k', instructions: 'i' }, { input: 'b' }),
    ).rejects.toMatchObject({ reason: 'auth', dispatch: 'not-dispatched' });
    expect(authSrv.processes).toHaveLength(1);

    // closeCapability: false sends no session/close
    const noCloseSrv = acpServer({ closeCapability: false });
    const noCloseSessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: noCloseSrv.spawn,
    });
    cleanup.push(() => noCloseSessions.close());
    await noCloseSessions.decide({ key: 'k', instructions: 'i' }, { input: 'ok' });
    await tick(10);
    expect(noCloseSrv.closedSessions).toHaveLength(0);
  });

  test('enforces LRU maxSessions eviction and drains queued waiters on close', async () => {
    const cwd = makeTempDir();
    const events: PrimedEvent[] = [];
    const srv = acpServer({
      behavior: (input) => (input === 'slow' ? 'slow' : 'answer'),
    });
    const sessions = new GeminiPrimedSessions({
      cwd,
      model: 'gemini-4-hydrogen',
      maxConcurrent: 1,
      maxSessions: 2,
      spawn: srv.spawn,
      onEvent: (e) => events.push(e),
    });
    cleanup.push(() => sessions.close());

    await sessions.prime({ key: 'k1', instructions: 'i1' });
    await tick(5);
    await sessions.prime({ key: 'k2', instructions: 'i2' });
    await tick(5);
    await sessions.prime({ key: 'k3', instructions: 'i3' });
    expect(
      events.some((e) => e.type === 'evicted' && e.key === 'k1' && e.reason === 'capacity'),
    ).toBe(true);
    await sessions.evict('k2');
    expect(
      events.some((e) => e.type === 'evicted' && e.key === 'k2' && e.reason === 'requested'),
    ).toBe(true);

    const first = sessions.decide({ key: 'k3', instructions: 'i3' }, { input: 'slow' });
    const firstSettled = first.catch((e) => e);
    await tick(10);
    const queued = sessions.decide({ key: 'k3', instructions: 'i3' }, { input: 'after' });
    await tick(5);
    expect(sessions.snapshot().waiting).toBe(1);
    const closePromise = sessions.close();
    await expect(queued).rejects.toMatchObject({ reason: 'closed', dispatch: 'not-dispatched' });
    await firstSettled;
    await closePromise;
  });

  test('multiplexes per-decision model/effort overrides on one warm process and isolates env when inheritEnv is false', async () => {
    const cwd = makeTempDir();
    expect(() => new GeminiPrimedSessions({ cwd, model: '   ' })).toThrow('non-empty model');
    expect(
      () => new GeminiPrimedSessions({ cwd, model: 'gemini-4-hydrogen', effort: ' ' }),
    ).toThrow('non-empty effort');

    const srv = acpServer();
    const envKey = '__AS_GEMINI_ISOLATE_SECRET__';
    process.env[envKey] = 'top-secret';
    try {
      const sessions = new GeminiPrimedSessions({
        cwd,
        inheritEnv: false,
        env: { PATH: '/usr/bin', HOME: '/tmp/profile', GEMINI_API_KEY: 'must-strip' },
        spawn: srv.spawn,
      });
      cleanup.push(() => sessions.close());

      await expect(
        sessions.decide({ key: 'k0', instructions: 'i' }, { input: 'no-model' }),
      ).rejects.toMatchObject({ reason: 'admission', dispatch: 'not-dispatched' });
      await expect(
        sessions.decide(
          { key: 'k0', instructions: 'i' },
          { input: 'blank-effort', model: 'gemini-4-hydrogen', effort: '  ' },
        ),
      ).rejects.toMatchObject({ reason: 'admission', dispatch: 'not-dispatched' });
      expect(srv.argvs).toHaveLength(0);

      const r1 = await sessions.decide(
        { key: 'k1', instructions: 'i' },
        { input: 'one', model: 'gemini-4-hydrogen', effort: 'low' },
      );
      const r1Warm = await sessions.decide(
        { key: 'k1', instructions: 'i' },
        { input: 'one-again', model: 'gemini-4-hydrogen', effort: 'low' },
      );
      const r2 = await sessions.decide(
        { key: 'k1', instructions: 'i' },
        { input: 'two', model: 'gemini-4-neon', effort: 'medium' },
      );
      const r1Alternated = await sessions.decide(
        { key: 'k1', instructions: 'i' },
        { input: 'three', model: 'gemini-4-hydrogen', effort: 'low' },
      );

      expect(r1.model).toBe('gemini-4-hydrogen');
      expect(r1.prime).toBe('cold');
      expect(r1Warm.prime).toBe('warm');
      expect(r2.model).toBe('gemini-4-neon');
      expect(r2.prime).toBe('cold');
      expect(r1Alternated.prime).toBe('warm');
      expect(sessions.isPrimed({ key: 'k1', instructions: 'i' }, 'gemini-4-hydrogen')).toBe(true);
      expect(sessions.isPrimed({ key: 'k1', instructions: 'i' }, 'gemini-4-neon')).toBe(true);
      expect(sessions.isPrimed({ key: 'k1', instructions: 'i' })).toBe(true);
      expect(sessions.isPrimed({ key: 'k1', instructions: 'i' }, '   ')).toBe(false);
      expect(sessions.isPrimed({ key: 'k1', instructions: 'i' }, 'gemini-4-carbon')).toBe(false);
      expect(srv.appliedEfforts.get(r1.threadId ?? '')).toBe('low');
      expect(srv.appliedEfforts.get(r2.threadId ?? '')).toBe('medium');
      expect(srv.argvs).toHaveLength(1);
      expect(srv.envs[0]).toEqual({
        PATH: '/usr/bin',
        HOME: '/tmp/profile',
        AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      });

      // Failed decisions never record a phantom key, evict healthy keys, or wipe an existing key's models.
      const events: PrimedEvent[] = [];
      const capSrv = acpServer({ acceptedModels: ['gemini-4-hydrogen', 'gemini-4-neon'] });
      const capped = new GeminiPrimedSessions({
        cwd: makeTempDir(),
        maxSessions: 1,
        spawn: capSrv.spawn,
        onEvent: (e) => events.push(e),
      });
      cleanup.push(() => capped.close());
      const specA = { key: 'a', instructions: 'v1' };
      const specAV2 = { key: 'a', instructions: 'v2' };
      const specB = { key: 'b', instructions: 'b' };
      await expect(capped.prime(specA)).rejects.toMatchObject({ reason: 'admission' });
      await capped.prime(specA, 'gemini-4-hydrogen');
      expect(capped.isPrimed(specA, 'gemini-4-hydrogen')).toBe(true);
      await expect(capped.decide(specB, { input: 'hi', model: 'bad-model' })).rejects.toMatchObject(
        { reason: 'model-missing', dispatch: 'not-dispatched' },
      );
      expect(capped.isPrimed(specB)).toBe(false);
      expect(capped.isPrimed(specA, 'gemini-4-hydrogen')).toBe(true);
      expect(events.filter((e) => e.type === 'evicted')).toHaveLength(0);
      await expect(
        capped.decide(specAV2, { input: 'hi', model: 'bad-model' }),
      ).rejects.toMatchObject({ reason: 'model-missing', dispatch: 'not-dispatched' });
      await expect(
        capped.decide(specB, {
          input: 'hi',
          model: 'gemini-4-hydrogen',
          onAdmission: () => {
            throw new Error('budget');
          },
        }),
      ).rejects.toMatchObject({ reason: 'admission', dispatch: 'not-dispatched' });
      await expect(
        capped.decide(specAV2, {
          input: 'hi',
          model: 'gemini-4-hydrogen',
          onAdmission: () => {
            throw new Error('budget');
          },
        }),
      ).rejects.toMatchObject({ reason: 'admission', dispatch: 'not-dispatched' });
      expect(capped.isPrimed(specA, 'gemini-4-hydrogen')).toBe(true);
      expect(capped.isPrimed(specB, 'gemini-4-hydrogen')).toBe(false);
      expect(capped.isPrimed(specAV2, 'gemini-4-hydrogen')).toBe(false);
      expect(events.filter((e) => e.type === 'evicted')).toHaveLength(0);

      const srvDefaults = acpServer();
      const withDefaults = new GeminiPrimedSessions({
        cwd: makeTempDir(),
        model: 'gemini-4-hydrogen',
        effort: 'low',
        spawn: srvDefaults.spawn,
      });
      cleanup.push(() => withDefaults.close());
      await expect(
        withDefaults.decide({ key: 'd', instructions: 'i' }, { input: 'blank', model: '   ' }),
      ).rejects.toMatchObject({ reason: 'admission', dispatch: 'not-dispatched' });
      const d1 = await withDefaults.decide(
        { key: 'd', instructions: 'i' },
        { input: 'override', model: 'gemini-4-neon', effort: 'medium' },
      );
      expect(withDefaults.isPrimed({ key: 'd', instructions: 'i' })).toBe(false);
      expect(withDefaults.isPrimed({ key: 'd', instructions: 'i' }, '   ')).toBe(false);
      const d2 = await withDefaults.decide({ key: 'd', instructions: 'i' }, { input: 'fallback' });
      expect(d1.model).toBe('gemini-4-neon');
      expect(srvDefaults.appliedEfforts.get(d1.threadId ?? '')).toBe('medium');
      expect(d2.model).toBe('gemini-4-hydrogen');
      expect(srvDefaults.appliedEfforts.get(d2.threadId ?? '')).toBe('low');
    } finally {
      delete process.env[envKey];
    }
  });
});

describe('GeminiPrimedSessions before turns', () => {
  const spec = { key: 'k', instructions: 'i' };
  const open = (opts: AcpDoubleOptions = {}) => {
    const srv = acpServer(opts);
    const sessions = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      cancelAckMs: 100,
      spawn: srv.spawn,
    });
    cleanup.push(() => sessions.close());
    return { srv, sessions };
  };
  /** Only the decision's own copy was closed, and nothing is left running. */
  const expectClosed = async (
    { srv, sessions }: ReturnType<typeof open>,
    sessionId: string | undefined,
  ) => {
    await tick(10);
    expect(srv.closedSessions).toEqual([String(sessionId)]);
    expect(sessions.snapshot().active).toBe(0);
  };

  test.each([
    { before: undefined },
    { before: [] },
  ])('$before is one turn, with no beforeTokens', async ({ before }) => {
    const { srv, sessions } = open();
    const seen: DecisionBeforeTurn[] = [];
    const result = await sessions.decide(spec, {
      input: 'only',
      before,
      onBeforeTurn: (turn) => {
        seen.push(turn);
      },
    });
    expect(result.content).toBe('reply:only');
    expect('beforeTokens' in result).toBe(false);
    expect(srv.promptedTexts).toEqual(['only']);
    expect(seen).toEqual([]);
  });

  test('sends each message in order on one session, reports each turn before the next is sent, and never sums usage', async () => {
    const opened = open({ inputTokens: (call) => call * 1000 });
    const { srv, sessions } = opened;
    const seen: Array<DecisionBeforeTurn & { sent: number }> = [];
    const before = ['a', 'b', 'c'];
    const result = await sessions.decide(spec, {
      before,
      input: 'final',
      onBeforeTurn: (turn) => {
        seen.push({ ...turn, sent: srv.promptedTexts.length });
        // Mutating the caller's array mid-flight must not add turns.
        if (turn.index === 0) before.push('injected');
      },
    });

    expect(srv.promptedTexts).toEqual(['a', 'b', 'c', 'final']);
    expect(srv.promptedSessions).toEqual(Array(4).fill(result.threadId));
    expect(seen.map(({ index, content, sent }) => ({ index, content, sent }))).toEqual([
      { index: 0, content: 'reply:a', sent: 1 },
      { index: 1, content: 'reply:b', sent: 2 },
      { index: 2, content: 'reply:c', sent: 3 },
    ]);
    expect(seen.map((turn) => turn.tokens?.input)).toEqual([1000, 2000, 3000]);
    expect(result.beforeTokens?.map((tokens) => tokens?.input)).toEqual([1000, 2000, 3000]);
    expect(result.tokens?.input).toBe(4000);
    expect(result.content).toBe('reply:final');
    await expectClosed(opened, result.threadId);

    // The next decision gets a session of its own, so none of those turns reach it.
    const next = await sessions.decide(spec, { input: 'next' });
    expect(next.threadId).not.toBe(result.threadId);
  });

  test('a throwing onBeforeTurn sends nothing more, closes the session and rejects with that very error', async () => {
    class IncompleteError extends Error {}
    for (const [thrown, isAsync] of [
      [new IncompleteError('rate limit 429'), false],
      [new DecisionError('caller', 'busy', 'not-dispatched', true), false],
      [new IncompleteError('async reject'), true],
    ] as const) {
      const opened = open();
      const { srv, sessions } = opened;
      const error = await sessions
        .decide(spec, {
          before: ['a', 'b'],
          input: 'final',
          onBeforeTurn: isAsync
            ? async () => {
                throw thrown;
              }
            : () => {
                throw thrown;
              },
        })
        .catch((e: unknown) => e);
      expect(error).toBe(thrown);
      expect(srv.promptedTexts).toEqual(['a']);
      await expectClosed(opened, srv.promptedSessions[0]);
      expect((await sessions.decide(spec, { input: 'after' })).content).toBe('reply:after');
      expect(sessions.snapshot().generation).toBe(1);
    }
  });

  test('an abort or deadline during a before turn cancels it and sends nothing more', async () => {
    for (const reason of ['aborted', 'timeout'] as const) {
      const opened = open({ behavior: (input) => (input === 'b' ? 'hang-ack-cancel' : 'answer') });
      const { srv, sessions } = opened;
      const controller = new AbortController();
      const decision = sessions.decide(spec, {
        before: ['a', 'b'],
        input: 'final',
        signal: controller.signal,
        timeoutMs: reason === 'timeout' ? 60 : 5_000,
        onBeforeTurn: () => {
          if (reason === 'aborted') setTimeout(() => controller.abort(), 10);
        },
      });
      await expect(decision).rejects.toMatchObject({
        reason,
        dispatch: 'attempted',
        settled: true,
      });
      expect(srv.promptedTexts).toEqual(['a', 'b']);
      expect(srv.cancelledSessions).toEqual([String(srv.promptedSessions[0])]);
      await expectClosed(opened, srv.promptedSessions[0]);
    }
  });

  test('one deadline covers all turns', async () => {
    const { srv, sessions } = open({ behavior: () => 'slow' });
    await expect(
      sessions.decide(spec, { before: ['a', 'b', 'c'], input: 'final', timeoutMs: 150 }),
    ).rejects.toMatchObject({ reason: 'timeout', dispatch: 'attempted' });
    expect(srv.promptedTexts).not.toContain('final');
  });

  test('an abort, deadline or close between turns is attempted, since a before turn was already sent', async () => {
    for (const reason of ['aborted', 'timeout', 'closed'] as const) {
      const { srv, sessions } = open();
      const controller = new AbortController();
      const error = await sessions
        .decide(spec, {
          before: ['a'],
          input: 'final',
          signal: controller.signal,
          timeoutMs: reason === 'timeout' ? 100 : 5_000,
          onBeforeTurn: () => {
            if (reason === 'aborted') controller.abort();
            if (reason === 'timeout') Bun.sleepSync(120);
            if (reason === 'closed') void sessions.close();
          },
        })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DecisionError);
      expect(error).toMatchObject({ reason, dispatch: 'attempted' });
      expect((error as DecisionError).admissionId).toBeString();
      expect(srv.promptedTexts).toEqual(['a']);
    }
  });

  test('a tool call in a before turn is a violation', async () => {
    const { srv, sessions } = open({
      behavior: (input) => (input === 'a' ? 'tool-call' : 'answer'),
    });
    await expect(sessions.decide(spec, { before: ['a'], input: 'final' })).rejects.toMatchObject({
      reason: 'violation',
      dispatch: 'attempted',
    });
    expect(srv.promptedTexts).toEqual(['a']);
  });
});
