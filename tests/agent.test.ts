import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentLogin,
  type AgentOptions,
  agentAddresses,
  agentBinary,
  agentLaunch,
  createAgentSession,
} from '../src';
import { fakeProcess, tick } from './helpers/fake-process';

const logins: Record<AgentLogin['runtime'], AgentLogin> = {
  claude: { runtime: 'claude', accessToken: 'claude-access' },
  codex: {
    runtime: 'codex',
    accessToken: 'codex-access',
    idToken: 'codex-id',
    accountId: 'account',
  },
  gemini: { runtime: 'gemini', refreshToken: 'gemini-refresh' },
};
const everyAgent = Object.values(logins);

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.ANTHROPIC_BASE_URL;
});

const options = (login: AgentLogin, more: Partial<AgentOptions> = {}): AgentOptions => ({
  login,
  home,
  cwd: '/work',
  model: 'a-model',
  ...more,
});
const said = (login: AgentLogin, more: Partial<AgentOptions> = {}) => {
  const { files, config } = agentLaunch(options(login, more));
  return [...Object.values(files), JSON.stringify(config)].join('\n');
};

test.each(
  everyAgent,
)('$runtime: the same request starts it, on the lent login alone', async (login) => {
  process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.example';
  const elsewhere = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    OPENAI_BASE_URL: 'https://elsewhere.example',
    AGY_LLM_GATEWAY_URL: 'https://elsewhere.example',
    XDG_CONFIG_HOME: '/someone-else',
  };
  let argv: readonly string[] = [];
  let env: Record<string, string | undefined> = {};
  const { proc } = fakeProcess();
  const session = createAgentSession(
    options(login, {
      instructions: 'Plan the work.',
      env: { ...elsewhere, HOME: '/someone-else', EXTRA: 'kept' },
      spawn: (command, launch) => {
        argv = command;
        env = launch.env;
        return proc;
      },
    }),
  );
  await Promise.race([session.start().catch(() => {}), tick(20)]);
  expect(argv[0]).toBe(agentBinary(login.runtime));
  expect(env).toMatchObject({ HOME: home, EXTRA: 'kept' });
  for (const name of ['ANTHROPIC_BASE_URL', ...Object.keys(elsewhere)])
    if (login.runtime === 'gemini' || !name.startsWith('AGY_')) expect(env[name]).toBeUndefined();
  expect(agentAddresses(login.runtime).length).toBeGreaterThan(0);
  session.kill();
});

test.each(everyAgent)('$runtime: its files are readable by their owner alone', (login) => {
  createAgentSession(options(login));
  for (const [name, content] of Object.entries(agentLaunch(options(login)).files)) {
    const file = join(home, name);
    expect(statSync(file).mode & 0o077).toBe(0);
    if (!name.endsWith('auth.json')) expect(readFileSync(file, 'utf8')).toBe(content);
  }
});

test('the web is off unless it is asked for', () => {
  expect(said(logins.claude)).toContain('"deny":["WebSearch","WebFetch"]');
  expect(said(logins.codex)).toContain('web_search = "disabled"');
  expect(said(logins.gemini)).not.toContain('search_web');
  // A repository's own Codex settings outrank the ones in its home, and not these.
  const codex = agentLaunch(options(logins.codex));
  if (codex.kind !== 'codex-app-server') throw Error('Codex runs its app server');
  expect(codex.config.appServer?.config).toMatchObject({ web_search: 'disabled' });

  expect(said(logins.claude, { webSearch: true })).toContain('"deny":[]');
  expect(said(logins.codex, { webSearch: true })).toContain('web_search = "live"');
  expect(said(logins.gemini, { webSearch: true })).toContain('search_web');
});

test("what the account's owner linked to it stays out of reach", () => {
  expect(agentLaunch(options(logins.claude)).env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
  for (const feature of ['apps', 'plugins', 'remote_plugin'])
    expect(said(logins.codex)).toContain(`"features.${feature}":false`);
  expect(said(logins.gemini)).toMatch(/plugins: \[\]\nmcpServers: \[\]/);
});

test("a project's own settings cannot send Claude's login elsewhere or run a skill's commands", async () => {
  let argv: readonly string[] = [];
  const session = createAgentSession(
    options(logins.claude, {
      spawn: (command) => {
        argv = command;
        return fakeProcess().proc;
      },
    }),
  );
  await Promise.race([session.start().catch(() => {}), tick(20)]);
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1] ?? '')).toMatchObject({
    env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
    disableSkillShellExecution: true,
  });
  session.kill();
});

test('Gemini is never started with the flag that skips its own checks', () => {
  const launch = agentLaunch(options(logins.gemini, { permissionMode: 'bypassPermissions' }));
  if (launch.kind !== 'acp') throw Error('Gemini runs over ACP');
  expect(launch.config.command.join(' ')).not.toContain('skip-permissions');
  expect(launch.config.permissionMode).toBe('bypassPermissions');
});
