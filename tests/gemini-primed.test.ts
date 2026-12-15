import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DecisionError, GeminiPrimedSessions, nativeModelMissing, type PrimedEvent } from '../src';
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
  | 'empty'
  | 'slow'
  | 'hang-ack-cancel'
  | 'hang-ignore-cancel'
  | 'tool-call'
  | 'late-tool-after-cancel'
  | 'permission-tool'
  | 'permission-interaction'
  | 'server-request'
  | 'rate-limit'
  | 'crash';

interface AcpDoubleOptions {
  slowInitMs?: number;
  systemPromptAppend?: boolean;
  closeCapability?: boolean;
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
}

function acpServer(opts: AcpDoubleOptions = {}) {
  const processes: ReturnType<typeof fakeProcess>[] = [];
  const argvs: string[][] = [];
  const envs: Record<string, string | undefined>[] = [];
  const createdSessions: Array<{ sessionId: string; append?: string }> = [];
  const closedSessions: string[] = [];
  const cancelledSessions: string[] = [];
  const permissionReplies: unknown[] = [];
  let sessionSeq = 0;
  let promptSeq = 0;

  const spawn = (argv: readonly string[], options: { env: Record<string, string | undefined> }) => {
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
                  fork: {},
                },
                _meta: {
                  antigravity: {
                    systemPrompt: { append: opts.systemPromptAppend ?? true },
                  },
                },
              },
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' },
            });
          };
          if (opts.slowInitMs) setTimeout(respondInit, opts.slowInitMs);
          else respondInit();
          return;
        }
        case 'session/new': {
          const sid = `sess-${++sessionSeq}`;
          const meta = p._meta as
            | { antigravity?: { systemPrompt?: { append?: string } } }
            | undefined;
          createdSessions.push({ sessionId: sid, append: meta?.antigravity?.systemPrompt?.append });
          const model = opts.initialModel ?? 'gemini-4-neon';
          const effort = opts.initialEffort ?? 'high';
          currentModels.set(sid, model);
          currentEfforts.set(sid, effort);
          if (opts.omitConfigOptionsOnNew) {
            return reply({ sessionId: sid, models: { currentModelId: model } });
          }
          return reply({ sessionId: sid, configOptions: buildConfigOptions(sid) });
        }
        case 'session/set_model': {
          if (opts.setModelError) return fail(opts.setModelError.code, opts.setModelError.message);
          return reply(opts.setModelReply ?? {});
        }
        case 'session/set_config_option': {
          const sid = String(p.sessionId ?? '');
          const configId = String(p.configId ?? '');
          const value = String(p.value ?? '');
          if (configId === 'model') {
            if (opts.acceptedModels && !opts.acceptedModels.includes(value)) {
              return fail(-32602, `Invalid value for config option 'model': ${value}`);
            }
            currentModels.set(sid, opts.keepWrongModel ?? value);
          } else if (configId === 'thought_level') {
            currentEfforts.set(sid, value);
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
          const behavior = opts.behavior?.(text, idx) ?? 'answer';

          if (behavior === 'crash') {
            io.exit(1);
            return;
          }
          if (behavior === 'rate-limit') {
            return fail(429, 'RESOURCE_EXHAUSTED: rate limit exceeded');
          }
          if (behavior === 'empty') {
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
                inputTokens: 1200,
                outputTokens: 12,
                cachedReadTokens: 0,
                thoughtTokens: 10,
                totalTokens: 1222,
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
    closedSessions,
    cancelledSessions,
    permissionReplies,
  };
}

describe('GeminiPrimedSessions', () => {
  test('launches text-only ACP agent with stripped env, multiplexes decisions with zero history, and closes ephemeral sessions', async () => {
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
    expect(srv.createdSessions).toHaveLength(2);
    expect(srv.createdSessions[0]?.append).toContain('Cron rules.');

    await tick(10);
    expect(srv.closedSessions).toHaveLength(2);
    expect(events.some((e) => e.type === 'process-started')).toBe(true);
    expect(events.some((e) => e.type === 'decision')).toBe(true);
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

  test('fails closed on missing systemPrompt.append, unverified model/set_model, and missing effort option', async () => {
    const noAppend = new GeminiPrimedSessions({
      cwd: makeTempDir(),
      model: 'gemini-4-hydrogen',
      spawn: acpServer({ systemPromptAppend: false }).spawn,
    });
    cleanup.push(() => noAppend.close());
    await expect(noAppend.start()).rejects.toMatchObject({
      reason: 'prime-failed',
      dispatch: 'not-dispatched',
    });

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
});
