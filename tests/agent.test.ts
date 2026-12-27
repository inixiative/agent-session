import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentAccess,
  type AgentGateway,
  type AgentHome,
  type AgentLogin,
  type AgentOptions,
  type AgentRuntime,
  agentAddresses,
  agentBinary,
  agentLaunch,
  createAgentSession,
  serveGatewayRelay,
} from '../src';
import { fakeProcess, tick } from './helpers/fake-process';

const url = 'https://kingdom.example/gateway/run';
const onGateway =
  (authentication: AgentGateway['authentication']) =>
  (runtime: AgentRuntime): AgentGateway => ({
    runtime,
    authentication,
    gateway: { url, token: 'run' },
  });
const runtimes: readonly AgentRuntime[] = ['claude', 'codex', 'gemini', 'grok'];
const geminiLogin: AgentLogin = { runtime: 'gemini', refreshToken: 'gemini-refresh' };
const subscriptionGateways = {
  claude: onGateway('subscription')('claude'),
  codex: onGateway('subscription')('codex'),
  gemini: onGateway('subscription')('gemini'),
  grok: onGateway('subscription')('grok'),
};
const everyAccess: readonly AgentAccess[] = [...Object.values(subscriptionGateways), geminiLogin];
const gateways = [...runtimes.map(onGateway('api-key')), ...Object.values(subscriptionGateways)];
const antigravityGateway = subscriptionGateways.gemini;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agent-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.ANTHROPIC_BASE_URL;
});

const options = (access: AgentAccess, more: Partial<AgentOptions> = {}): AgentOptions => ({
  access,
  home,
  cwd: '/work',
  model: 'a-model',
  ...more,
});
const said = (access: AgentAccess, more: Partial<AgentOptions> = {}) => {
  const { files, config } = agentLaunch(options(access, more));
  return [...Object.values(files), JSON.stringify(config)].join('\n');
};

test.each(
  everyAccess,
)('$runtime: the same request starts it without leaking competing credentials', async (access) => {
  process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.example';
  const elsewhere = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    OPENAI_BASE_URL: 'https://elsewhere.example',
    XAI_API_KEY: 'xai-elsewhere',
    GROK_MODELS_BASE_URL: 'https://elsewhere.example',
    GROK_XAI_API_BASE_URL: 'https://elsewhere.example',
    AGY_LLM_GATEWAY_URL: 'https://elsewhere.example',
    XDG_CONFIG_HOME: '/someone-else',
  };
  let argv: readonly string[] = [];
  let env: Record<string, string | undefined> = {};
  const { proc } = fakeProcess();
  const session = createAgentSession(
    options(access, {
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
  expect(argv[0]).toBe(agentBinary(access.runtime));
  expect(env).toMatchObject({ HOME: home, EXTRA: 'kept' });
  for (const name of Object.keys(elsewhere))
    if (access.runtime === 'gemini' || !name.startsWith('AGY_')) expect(env[name]).toBeUndefined();
  if (access.runtime === 'claude') expect(env.ANTHROPIC_BASE_URL).toBe(url);
  else expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  expect(agentAddresses(access).length).toBeGreaterThan(0);
  session.kill();
});

test.each(everyAccess)('$runtime: its files are readable by their owner alone', (access) => {
  createAgentSession(options(access));
  for (const [name, content] of Object.entries(agentLaunch(options(access)).files)) {
    const file = join(home, name);
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(content);
  }
});

test('the web is off unless it is asked for', () => {
  expect(said(subscriptionGateways.claude)).toContain('"deny":["WebSearch","WebFetch"]');
  expect(said(subscriptionGateways.codex)).toContain('web_search = "disabled"');
  expect(said(subscriptionGateways.gemini)).not.toContain('search_web');
  expect(said(subscriptionGateways.grok)).toContain('--disable-web-search');
  // A repository's own Codex settings outrank the ones in its home, and not these.
  const codex = agentLaunch(options(subscriptionGateways.codex));
  if (codex.kind !== 'codex-app-server') throw Error('Codex runs its app server');
  expect(codex.config.appServer?.config).toMatchObject({ web_search: 'disabled' });

  expect(said(subscriptionGateways.claude, { webSearch: true })).toContain('"deny":[]');
  expect(said(subscriptionGateways.codex, { webSearch: true })).toContain('web_search = "live"');
  expect(said(subscriptionGateways.gemini, { webSearch: true })).toContain('search_web');
  expect(said(subscriptionGateways.grok, { webSearch: true })).not.toContain(
    '--disable-web-search',
  );
});

test("what the account's owner linked to it stays out of reach", () => {
  expect(agentLaunch(options(subscriptionGateways.claude)).env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe(
    'false',
  );
  for (const feature of ['apps', 'plugins', 'remote_plugin'])
    expect(said(subscriptionGateways.codex)).toContain(`"features.${feature}":false`);
  expect(said(subscriptionGateways.gemini)).toMatch(/plugins: \[\]\nmcpServers: \[\]/);
});

test("a project's own settings cannot redirect Claude or run a skill's commands", async () => {
  let argv: readonly string[] = [];
  const session = createAgentSession(
    options(subscriptionGateways.claude, {
      spawn: (command) => {
        argv = command;
        return fakeProcess().proc;
      },
    }),
  );
  await Promise.race([session.start().catch(() => {}), tick(20)]);
  expect(JSON.parse(argv[argv.indexOf('--settings') + 1] ?? '')).toMatchObject({
    disableSkillShellExecution: true,
  });
  expect(
    agentLaunch(options(subscriptionGateways.claude)).env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  ).toBe('1');
  session.kill();
});

test('Gemini is never started with the flag that skips its own checks', () => {
  const launch = agentLaunch(options(geminiLogin, { permissionMode: 'bypassPermissions' }));
  if (launch.kind !== 'acp') throw Error('Gemini runs over ACP');
  expect(launch.config.command.join(' ')).not.toContain('skip-permissions');
  expect(launch.config.permissionMode).toBe('bypassPermissions');
});

test.each(
  gateways,
)('$runtime: on a proxy ($authentication) it holds no login and reaches nothing else', async (access) => {
  let argv: readonly string[] = [];
  let env: Record<string, string | undefined> = {};
  const session = createAgentSession(
    options(access, {
      env: { ANTHROPIC_API_KEY: 'mine', ANTHROPIC_AUTH_TOKEN: 'mine', OPENAI_API_KEY: 'mine' },
      spawn: (command, launch) => {
        argv = command;
        env = launch.env;
        return fakeProcess().proc;
      },
    }),
  );
  await Promise.race([session.start().catch(() => {}), tick(20)]);
  expect(argv[0]).toBe(agentBinary(access.runtime));
  expect(agentAddresses(access)).toEqual(['kingdom.example:443']);
  expect(said(access) + JSON.stringify(env)).toContain(url);
  expect(Object.values(env)).not.toContain('mine');
  session.kill();
});

const loginFiles = (files: AgentHome['files']) =>
  Object.keys(files).filter((path) => /auth|token/.test(path));

test.each(
  gateways.filter((access) => access !== antigravityGateway),
)('$runtime: on a proxy ($authentication) the only token it is given is the proxy’s', (access) => {
  const { files, env } = agentLaunch(options(access));
  expect(Object.values(env)).toContain('run');
  expect(loginFiles(files)).toEqual([]);
});

test('Gemini on a subscription is given the proxy’s token as a login file, which it reads as a login only when it has all of these', () => {
  const { files } = agentLaunch(options(antigravityGateway));
  const [login, beside] = loginFiles(files);
  expect(JSON.parse(files[login])).toEqual({
    token: {
      access_token: 'run',
      refresh_token: 'held-by-the-proxy',
      token_type: 'Bearer',
      expiry: '9999-12-31T23:59:59Z',
    },
    auth_method: 'consumer',
    unified: true,
  });
  expect([beside, files[beside]]).toEqual([`${login}-session`, '']);
});

test('Gemini on a subscription sends every call to the proxy, whatever address it inherits', () => {
  let env: Record<string, string | undefined> = {};
  const inherited = { CLOUD_CODE_URL: 'https://mine', AGY_LLM_GATEWAY_URL: 'https://mine' };
  const session = createAgentSession(
    options(antigravityGateway, {
      env: inherited,
      spawn: (_, launch) => {
        env = launch.env;
        return fakeProcess().proc;
      },
    }),
  );
  session.start().catch(() => {});
  expect(env).toMatchObject({ CLOUD_CODE_URL: url, USER_INFO_OVERRIDE_URL: `${url}/userinfo` });
  expect(env).not.toHaveProperty('AGY_LLM_GATEWAY_URL');
  session.kill();
});

test('Claude calls a proxy the way it calls on what the proxy holds', () => {
  const envOn = (authentication: 'subscription' | 'api-key') =>
    agentLaunch(options({ runtime: 'claude', authentication, gateway: { url, token: 'run' } })).env;
  expect(envOn('subscription')).toMatchObject({
    ANTHROPIC_BASE_URL: url,
    CLAUDE_CODE_OAUTH_TOKEN: 'run',
  });
  expect(envOn('subscription')).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  expect(envOn('subscription')).not.toHaveProperty('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS');
  expect(envOn('api-key')).toMatchObject({ ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'run' });
  expect(envOn('api-key')).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
});

test('the relay adds the token to each call, and drops the one the agent sent', async () => {
  const heard: unknown[] = [];
  const proxy = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const { authorization, 'x-api-key': key } = Object.fromEntries(request.headers);
      heard.push([pathname + search, authorization, key, await request.text()]);
      return new Response('data: {}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const socket = join(home, 'relay.sock');
  const relay = serveGatewayRelay({
    url: `http://127.0.0.1:${proxy.port}/gateway/run`,
    token: 'run',
    socket,
  });
  for (const body of ['one', 'two']) {
    const answer = await fetch('http://box/v1/messages?beta=true', {
      unix: socket,
      method: 'POST',
      headers: { authorization: 'Bearer planted', 'x-api-key': 'planted' },
      body,
    } as RequestInit);
    expect(await answer.text()).toBe('data: {}\n\n');
  }
  expect(heard).toEqual([
    ['/gateway/run/v1/messages?beta=true', 'Bearer run', undefined, 'one'],
    ['/gateway/run/v1/messages?beta=true', 'Bearer run', undefined, 'two'],
  ]);
  await proxy.stop(true);
  const lost = await fetch('http://box/v1/messages', { unix: socket } as RequestInit);
  expect([lost.status, await lost.text()]).toEqual([502, 'The proxy could not be reached']);
  relay.stop(true);
});

test('the relay waits out a model that goes quiet in the middle of an answer', async () => {
  const proxy = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          async start(stream) {
            stream.enqueue('first ');
            await Bun.sleep(13_000);
            stream.enqueue('last');
            stream.close();
          },
        }),
      ),
  });
  const socket = join(home, 'quiet.sock');
  const url = `http://127.0.0.1:${proxy.port}`;
  const relay = serveGatewayRelay({ url, token: 'token', socket });
  const answer = await fetch('http://box/v1/messages', { unix: socket } as RequestInit);
  expect(await answer.text()).toBe('first last');
  relay.stop(true);
  proxy.stop(true);
}, 20_000);

test('Codex finds its proxy in its home too, where a text-only session reads it', () => {
  const gateway = { url: 'https://kingdom.example/run/v1', token: 'run-token' };
  const { files, env } = agentLaunch(
    options({ runtime: 'codex', authentication: 'subscription', gateway }),
  );
  expect(Bun.TOML.parse(files['.codex/config.toml'] ?? '')).toMatchObject({
    model_provider: 'gateway',
    model_providers: { gateway: { base_url: gateway.url, env_key: 'AGENT_GATEWAY_TOKEN' } },
    features: { apps: false },
  });
  expect(JSON.stringify(files)).not.toContain(gateway.token);
  expect(env.AGENT_GATEWAY_TOKEN).toBe(gateway.token);
});

test('Grok runs over ACP with an isolated GROK_HOME and gateway config.toml', () => {
  const gateway = { url: 'https://kingdom.example/run/v1', token: 'run-token' };
  const launch = agentLaunch(
    options(
      { runtime: 'grok', authentication: 'api-key', gateway },
      { model: 'grok-4.7', effort: 'low', env: { XAI_API_KEY: 'metered', GROK_HOME: '/other' } },
    ),
  );
  if (launch.kind !== 'acp') throw Error('Grok runs over ACP');
  expect(launch.config.command).toEqual(['grok', '--disable-web-search', 'agent', 'stdio']);
  expect(launch.env).toEqual({
    HOME: home,
    GROK_HOME: join(home, '.grok'),
    AGENT_GATEWAY_TOKEN: gateway.token,
  });
  expect(launch.config.env).toMatchObject({
    GROK_DISABLE_AUTOUPDATER: '1',
    GROK_HOME: join(home, '.grok'),
    AGENT_GATEWAY_TOKEN: gateway.token,
  });
  expect(Bun.TOML.parse(launch.files['.grok/config.toml'] ?? '')).toEqual({
    models: { default: 'grok-4.7', session_summary: 'grok-4.7', web_search: 'grok-4.7' },
    model: {
      'grok-4.7': {
        model: 'grok-4.7',
        base_url: gateway.url,
        api_backend: 'responses',
        env_key: 'AGENT_GATEWAY_TOKEN',
        supports_reasoning_effort: true,
        reasoning_efforts: [{ value: 'low', default: true }],
      },
    },
  });
  expect(agentAddresses({ runtime: 'grok' })).toEqual([
    'cli-chat-proxy.grok.com:443',
    'auth.x.ai:443',
    'api.x.ai:443',
  ]);
  expect(JSON.stringify(launch.files)).not.toContain(gateway.token);
});
