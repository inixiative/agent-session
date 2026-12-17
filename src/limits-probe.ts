// One-shot account limit reads without a model turn: a short-lived native
// process asks the runtime for its usage, then exits. Account identity is not read.

import { ClaudeCodeSession, type ClaudeCodeSessionConfig } from './claude-code-session';
import type { CodexSpawn, PipedSubprocess } from './codex-session';
import { JsonRpcConnection } from './json-rpc';
import {
  codexLimitSnapshot,
  geminiUsageSnapshot,
  type LimitRuntime,
  type LimitSnapshot,
} from './limits';

export interface LimitProbeOptions {
  bin?: string;
  /** Merged over process.env (CODEX_HOME / CLAUDE_CONFIG_DIR for a profile). */
  env?: Record<string, string | undefined>;
  cwd?: string;
  timeoutMs?: number;
}

/** `codex app-server` → account/rateLimits/read. */
export async function probeCodexLimits(
  options: LimitProbeOptions & { spawn?: CodexSpawn } = {},
): Promise<LimitSnapshot | undefined> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const argv = [options.bin ?? 'codex', 'app-server', '--listen', 'stdio://'];
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...options.env,
    DISABLE_AUTOUPDATER: '1',
  };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const cwd = options.cwd ?? process.cwd();
  const proc = options.spawn
    ? options.spawn(argv, { cwd, env })
    : (Bun.spawn(argv, {
        cwd,
        env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      }) as unknown as PipedSubprocess);
  const conn = new JsonRpcConnection(proc);
  try {
    await conn.request(
      'initialize',
      { clientInfo: { name: 'agent-session-limits', version: '0.2.0' }, capabilities: {} },
      timeoutMs,
    );
    conn.notify('initialized');
    return codexLimitSnapshot(
      await conn.request('account/rateLimits/read', { excludeResetCreditDetails: true }, timeoutMs),
      'poll',
    );
  } finally {
    conn.kill();
    await Promise.race([conn.exited.catch(() => 0), Bun.sleep(2_000)]);
  }
}

/** Text-only `claude` process → control request get_usage. */
export async function probeClaudeLimits(
  options: LimitProbeOptions & { spawn?: ClaudeCodeSessionConfig['spawn'] } = {},
): Promise<LimitSnapshot | undefined> {
  const session = new ClaudeCodeSession({
    bin: options.bin,
    env: options.env,
    cwd: options.cwd,
    spawn: options.spawn,
    textOnly: true,
    persistSession: false,
    maxTurns: 1,
  });
  try {
    await session.start();
    return await session.readLimits({ timeoutMs: options.timeoutMs ?? 15_000 });
  } finally {
    session.kill();
  }
}

/** `agy usage` → Gemini Models LimitSnapshot (`usedPercent = 100 - remaining`). */
export async function probeGeminiLimits(
  options: LimitProbeOptions & { spawn?: CodexSpawn } = {},
): Promise<LimitSnapshot | undefined> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const argv = [options.bin ?? 'agy', 'usage'];
  const env: Record<string, string | undefined> = { ...process.env, ...options.env };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const cwd = options.cwd ?? process.cwd();
  let proc: PipedSubprocess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = options.spawn
      ? options.spawn(argv, { cwd, env })
      : (Bun.spawn(argv, {
          cwd,
          env,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'ignore',
        }) as unknown as PipedSubprocess);
    const readOut = new Response(proc.stdout as ReadableStream<Uint8Array>).text();
    const result = await Promise.race([
      Promise.all([readOut, proc.exited]).then(([stdout, code]) => ({ stdout, code })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('agy usage timed out')), timeoutMs);
      }),
    ]);
    if (result.code !== 0) return undefined;
    return geminiUsageSnapshot(result.stdout);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      proc?.kill();
    } catch {}
  }
}

export type ProbeableLimitRuntime = Exclude<LimitRuntime, 'muse'>;

const limitProbes: Record<
  ProbeableLimitRuntime,
  (options?: LimitProbeOptions) => Promise<LimitSnapshot | undefined>
> = {
  claude: probeClaudeLimits,
  codex: probeCodexLimits,
  gemini: probeGeminiLimits,
};

/** Dispatch a one-shot subscription limit poll for runtimes that support CLI probing. */
export function probeLimits(
  runtime: ProbeableLimitRuntime,
  options?: LimitProbeOptions,
): Promise<LimitSnapshot | undefined> {
  return limitProbes[runtime](options);
}
