/**
 * One way to run a coding agent, whosever model it is. A caller says what the agent
 * runs on, a proxy or a login, and what it wants; what differs between Claude, Codex, Gemini and Grok is all in `AGENTS`.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AGY_COMPETING_ENV } from './acp-protocol';
import { agyAcpLaunch, grokAcpLaunch } from './acp-session';
import type { ClaudeCodeSessionConfig } from './claude-code-session';
import { codexPermissions } from './codex-session';
import type { HarnessSession, HostPermissionMode, PipedSubprocess } from './harness-session';
import { assertPrivateDirectory, writePrivateFile } from './private-file';
import { inheritedProcessEnv } from './process-env';
import {
  antigravityGatewayFiles,
  antigravityLoginFiles,
  CODEX_FILE_CREDENTIAL_CONFIG,
  COMPETING_ENV,
} from './sign-in';
import { createSession, type TransportConfigs } from './transports';

/** A lent subscription login. Claude and Codex run through a proxy only. */
export type AgentLogin = { readonly runtime: 'gemini'; readonly refreshToken: string };
export type AgentRuntime = 'claude' | 'codex' | 'gemini' | 'grok';

/**
 * A proxy that holds the account and makes the calls, as Kingdom's does. `token` signs the agent in
 * to the proxy and to nothing else. Behind `serveGatewayRelay` it can be any text.
 */
export interface AgentGateway<Runtime extends AgentRuntime = AgentRuntime> {
  readonly runtime: Runtime;
  /** What the proxy puts on each call. On a subscription the agent calls as it does when signed in to one. */
  readonly authentication: 'subscription' | 'api-key';
  readonly gateway: { readonly url: string; readonly token: string };
}
/** What an agent runs on. */
export type AgentAccess = AgentLogin | AgentGateway;
type AccessOf<Runtime extends AgentRuntime> =
  | Extract<AgentLogin, { runtime: Runtime }>
  | AgentGateway<Runtime>;

export interface AgentOptions {
  access: AgentAccess;
  /** A private directory for this agent alone: its login, its settings, its history. */
  home: string;
  cwd: string;
  model: string;
  effort?: string;
  /** What the agent is told before its first message, wherever its provider takes that. */
  instructions?: string;
  /** The provider's own web search. Off unless asked for. */
  webSearch?: boolean;
  permissionMode?: HostPermissionMode;
  timeout?: number;
  /** Added to the agent's environment, less anything that would sign it in as somebody else. */
  env?: Readonly<Record<string, string | undefined>>;
  spawn?: (
    argv: readonly string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ) => PipedSubprocess;
}

/** What an agent needs in its home before it starts, and in its environment. */
export interface AgentHome {
  /** By path under `home`. They hold the login: only their owner may read them. */
  readonly files: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}

type SessionKind = 'claude-cli' | 'codex-app-server' | 'acp';
export type AgentLaunch = AgentHome &
  { [Kind in SessionKind]: { kind: Kind; config: TransportConfigs[Kind] } }[SessionKind];

type Common = Pick<ClaudeCodeSessionConfig, 'cwd' | 'effort' | 'timeout'> & {
  model: string;
  spawn?: AgentOptions['spawn'];
  baseContext?: string;
  env: Record<string, string | undefined>;
};
interface Agent<Access extends AgentAccess> {
  readonly bin: string;
  /** Everything it must reach to work on a login, and nothing else it asks for. */
  readonly addresses: readonly string[];
  home(
    access: Access,
    options: Pick<AgentOptions, 'home' | 'model' | 'effort'>,
    webSearch: boolean,
  ): AgentHome;
  session(
    access: Access,
    common: Common,
    permissionMode: HostPermissionMode,
    webSearch: boolean,
  ): { [Kind in SessionKind]: { kind: Kind; config: TransportConfigs[Kind] } }[SessionKind];
}

// why: a repository can hold agent files of its own, so ours has a name none would take.
const GEMINI_AGENT = 'inixiative-agent-session';
const codexWebSearch = (webSearch: boolean) => (webSearch ? 'live' : 'disabled');
const geminiAgentFile = (webSearch: boolean) => {
  const tools = ['read_file', 'write_file', 'edit_file', 'run_command', 'ask_question'];
  return `---
name: ${GEMINI_AGENT}
description: Works on this project
mainAgent: true
subagent: false
tools: [${[...tools, ...(webSearch ? ['search_web'] : [])].join(', ')}]
skills: []
plugins: []
mcpServers: []
---
`;
};

const codexGateway = (url: string) => ({
  name: 'Gateway',
  base_url: url,
  wire_api: 'responses',
  env_key: 'AGENT_GATEWAY_TOKEN',
});
const tomlLines = (values: Readonly<Record<string, string>>) =>
  Object.entries(values)
    .map(([key, value]) => `${key} = ${JSON.stringify(value)}\n`)
    .join('');

const antigravityGatewayEnv = (
  { authentication, gateway }: AgentGateway,
  model: string,
): Record<string, string> =>
  authentication === 'subscription'
    ? { CLOUD_CODE_URL: gateway.url, USER_INFO_OVERRIDE_URL: `${gateway.url}/userinfo` }
    : {
        AGY_LLM_GATEWAY_URL: gateway.url,
        AGY_LLM_GATEWAY_API_KEY: gateway.token,
        // why: without its models named it asks the proxy for a list.
        AGY_LLM_GATEWAY_MODELS: model,
      };

const antigravityAccessFiles = (access: AccessOf<'gemini'>): Readonly<Record<string, string>> => {
  if (!('gateway' in access)) return antigravityLoginFiles(access.refreshToken);
  if (access.authentication === 'api-key') return {};
  return antigravityGatewayFiles(access.gateway.token);
};

// why: a lent account lends its model. The apps and connectors its owner linked to it stay out of
// reach here, so what an agent may touch is only ever what its Signet grants.
const AGENTS: { readonly [Runtime in AgentRuntime]: Agent<AccessOf<Runtime>> } = {
  claude: {
    bin: 'claude',
    addresses: ['api.anthropic.com:443'],
    home: (access, { home }) => ({
      files: {},
      env: {
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
        ANTHROPIC_BASE_URL: access.gateway.url,
        // why: a repository's settings can name a proxy, Bedrock or Vertex address, which would be sent the token.
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        ...(access.authentication === 'subscription'
          ? { CLAUDE_CODE_OAUTH_TOKEN: access.gateway.token }
          : {
              ANTHROPIC_AUTH_TOKEN: access.gateway.token,
              // why: a proxy drops the headers these need, and their fields are refused without them.
              CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
            }),
      },
    }),
    session: (access, common, permissionMode, webSearch) => ({
      kind: 'claude-cli',
      config: {
        ...common,
        settings: {
          permissions: { deny: webSearch ? [] : ['WebSearch', 'WebFetch'] },
          // why: a skill's commands run with no tool call to show for them.
          disableSkillShellExecution: true,
        },
        ...(access.authentication === 'api-key' ? { gatewayToken: access.gateway.token } : {}),
        permissionMode,
        maxTurns: null,
        toolGate: permissionMode !== 'bypassPermissions',
      },
    }),
  },
  codex: {
    bin: 'codex',
    addresses: ['chatgpt.com:443'],
    home: (access, { home }, webSearch) => ({
      files: {
        '.codex/config.toml': `${CODEX_FILE_CREDENTIAL_CONFIG}web_search = "${codexWebSearch(webSearch)}"
model_provider = "gateway"
[features]
apps = false
goals = false
plugins = false
remote_plugin = false
[model_providers.gateway]
${tomlLines(codexGateway(access.gateway.url))}`,
      },
      env: {
        CODEX_HOME: join(home, '.codex'),
        AGENT_GATEWAY_TOKEN: access.gateway.token,
      },
    }),
    session: (access, common, permissionMode, webSearch) => ({
      kind: 'codex-app-server',
      config: {
        ...common,
        appServer: {
          ...codexPermissions(permissionMode),
          // why: a repository's own `.codex/config.toml` outranks the one in its home, not this.
          config: {
            model_provider: 'gateway',
            'model_providers.gateway': codexGateway(access.gateway.url),
            web_search: codexWebSearch(webSearch),
            'features.apps': false,
            // why: a goal has Codex start turns nobody sent.
            'features.goals': false,
            'features.plugins': false,
            'features.remote_plugin': false,
          },
        },
      },
    }),
  },
  gemini: {
    bin: 'agy',
    addresses: ['daily-cloudcode-pa.googleapis.com:443', 'oauth2.googleapis.com:443'],
    home: (access, { model }, webSearch) => ({
      files: {
        ...antigravityAccessFiles(access),
        [`.gemini/config/agents/${GEMINI_AGENT}.md`]: geminiAgentFile(webSearch),
      },
      env: 'gateway' in access ? antigravityGatewayEnv(access, model) : {},
    }),
    session: (access, common, permissionMode) => {
      const gatewayEnv = 'gateway' in access ? antigravityGatewayEnv(access, common.model) : {};
      return {
        kind: 'acp',
        // why: `agyAcpLaunch` turns bypass into a flag that skips the CLI's own checks; the session
        // answering each request is enough.
        config: {
          ...agyAcpLaunch({ ...common, agent: GEMINI_AGENT, disableTelemetry: true }),
          stripEnv: AGY_COMPETING_ENV.filter((key) => !(key in gatewayEnv)),
          permissionMode,
        },
      };
    },
  },
  grok: {
    bin: 'grok',
    addresses: ['cli-chat-proxy.grok.com:443', 'auth.x.ai:443', 'api.x.ai:443'],
    home: (access, { home, model, effort }) => ({
      files: {
        // why: the CLI picks its own models for titles and web search, and drops an effort its config does not list.
        '.grok/config.toml': `[models]
${tomlLines({ default: model, session_summary: model, web_search: model })}[model.${JSON.stringify(model)}]
${tomlLines({
  model,
  base_url: access.gateway.url,
  api_backend: 'responses',
  env_key: 'AGENT_GATEWAY_TOKEN',
})}${
  effort
    ? `supports_reasoning_effort = true\nreasoning_efforts = [{ value = ${JSON.stringify(effort)}, default = true }]\n`
    : ''
}`,
      },
      env: {
        GROK_HOME: join(home, '.grok'),
        AGENT_GATEWAY_TOKEN: access.gateway.token,
      },
    }),
    session: (_access, common, permissionMode, webSearch) => ({
      kind: 'acp',
      config: grokAcpLaunch({ ...common, permissionMode, webSearch }),
    }),
  },
};

const agentOf = <Runtime extends AgentRuntime>(runtime: Runtime) =>
  AGENTS[runtime] as unknown as Agent<AgentAccess>;

/** The program that runs an account's agent. */
export const agentBinary = (runtime: AgentRuntime) => AGENTS[runtime].bin;

/** The addresses an agent has to reach, as `host:port`. The rest may be closed to it. */
export function agentAddresses(access: AgentAccess | { runtime: AgentRuntime }): readonly string[] {
  if (!('gateway' in access)) return AGENTS[access.runtime].addresses;
  const { hostname, port, protocol } = new URL(access.gateway.url);
  return [`${hostname}:${port || (protocol === 'https:' ? 443 : 80)}`];
}

// why: the XDG variables would have an agent read its settings outside its own home.
const outside = (key: string) =>
  COMPETING_ENV.test(key) || key.startsWith('XDG_') || key === 'CLOUDSDK_CONFIG';

/**
 * How to start an agent, without starting it: for a caller that puts the files in place itself,
 * on another machine for one. `createAgentSession` does both.
 */
export function agentLaunch(options: AgentOptions): AgentLaunch {
  const { access, home, webSearch = false, permissionMode = 'default', instructions } = options;
  const agent = agentOf(access.runtime);
  const { files, env: signsIn } = agent.home(access, options, webSearch);
  const env = { HOME: home, ...signsIn };
  const dropped = Object.keys({ ...inheritedProcessEnv(), ...options.env }).filter(outside);
  const session = agent.session(
    access,
    {
      cwd: options.cwd,
      model: options.model,
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(instructions ? { baseContext: instructions } : {}),
      env: {
        ...options.env,
        ...Object.fromEntries(dropped.map((key) => [key, undefined])),
        ...env,
      },
    },
    permissionMode,
    webSearch,
  );
  return { files, env, ...session };
}

/** Puts an agent's files in its home, each readable by its owner alone. */
export function writeAgentHome(home: string, files: AgentHome['files']) {
  assertPrivateDirectory(home);
  for (const [name, content] of Object.entries(files)) {
    const file = join(home, name);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writePrivateFile(file, content);
  }
}

/** A session with whichever agent `access` is for. The caller removes `home` when it is done. */
export function createAgentSession(options: AgentOptions): HarnessSession {
  const { files, kind, config } = agentLaunch(options);
  writeAgentHome(options.home, files);
  return createSession(kind, config);
}
