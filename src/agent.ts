/**
 * One way to run a coding agent, whosever model it is. A caller hands over the login it was lent
 * and says what it wants; what differs between Claude, Codex and Gemini is all in `AGENTS`.
 */
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agyAcpLaunch } from './acp-session';
import type { ClaudeCodeSessionConfig } from './claude-code-session';
import { codexPermissions } from './codex-session';
import type { HarnessSession, HostPermissionMode, PipedSubprocess } from './harness-session';
import { assertPrivateDirectory, writePrivateFile } from './private-file';
import { inheritedProcessEnv } from './process-env';
import {
  antigravityLoginFiles,
  CODEX_FILE_CREDENTIAL_CONFIG,
  COMPETING_ENV,
  codexLoginFile,
} from './sign-in';
import { createSession, type TransportConfigs } from './transports';

/** A lent subscription login, as Kingdom releases one. */
export type AgentLogin =
  | { readonly runtime: 'claude'; readonly accessToken: string }
  | {
      readonly runtime: 'codex';
      readonly accessToken: string;
      readonly idToken: string;
      readonly accountId: string;
    }
  | { readonly runtime: 'gemini'; readonly refreshToken: string };
export type AgentRuntime = AgentLogin['runtime'];

export interface AgentOptions {
  login: AgentLogin;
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

type Common = Pick<ClaudeCodeSessionConfig, 'cwd' | 'model' | 'effort' | 'timeout'> & {
  spawn?: AgentOptions['spawn'];
  baseContext?: string;
  env: Record<string, string | undefined>;
};
interface Agent<Login extends AgentLogin> {
  readonly bin: string;
  /** Everything it must reach to work, and nothing else it asks for. */
  readonly addresses: readonly string[];
  home(login: Login, home: string, webSearch: boolean): AgentHome;
  session(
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

// why: a lent account lends its model. The apps and connectors its owner linked to it stay out of
// reach here, so what an agent may touch is only ever what its Signet grants.
const AGENTS: { readonly [Runtime in AgentRuntime]: Agent<AgentLogin & { runtime: Runtime }> } = {
  claude: {
    bin: 'claude',
    addresses: ['api.anthropic.com:443'],
    home: ({ accessToken }, home) => ({
      files: {},
      env: {
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CLAUDE_CODE_OAUTH_TOKEN: accessToken,
        ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
      },
    }),
    session: (common, permissionMode, webSearch) => ({
      kind: 'claude-cli',
      config: {
        ...common,
        // why: a repository's own settings can name another address, which would be sent the login.
        settings: {
          env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
          permissions: { deny: webSearch ? [] : ['WebSearch', 'WebFetch'] },
          // why: a skill's commands run with no tool call to show for them.
          disableSkillShellExecution: true,
        },
        permissionMode,
        maxTurns: null,
        toolGate: permissionMode !== 'bypassPermissions',
      },
    }),
  },
  codex: {
    bin: 'codex',
    addresses: ['chatgpt.com:443'],
    home: (login, home, webSearch) => ({
      files: {
        '.codex/auth.json': codexLoginFile(login),
        '.codex/config.toml': `${CODEX_FILE_CREDENTIAL_CONFIG}web_search = "${codexWebSearch(webSearch)}"
[features]
apps = false
goals = false
plugins = false
remote_plugin = false
`,
      },
      env: { CODEX_HOME: join(home, '.codex') },
    }),
    session: (common, permissionMode, webSearch) => ({
      kind: 'codex-app-server',
      config: {
        ...common,
        appServer: {
          ...codexPermissions(permissionMode),
          // why: a repository's own `.codex/config.toml` outranks the one in its home, not this.
          config: {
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
    home: ({ refreshToken }, _home, webSearch) => ({
      files: {
        ...antigravityLoginFiles(refreshToken),
        [`.gemini/config/agents/${GEMINI_AGENT}.md`]: geminiAgentFile(webSearch),
      },
      env: {},
    }),
    session: (common, permissionMode) => ({
      kind: 'acp',
      // why: `agyAcpLaunch` turns bypass into a flag that skips the CLI's own checks; the session
      // answering each request is enough.
      config: {
        ...agyAcpLaunch({ ...common, agent: GEMINI_AGENT, disableTelemetry: true }),
        permissionMode,
      },
    }),
  },
};

const agentOf = <Runtime extends AgentRuntime>(runtime: Runtime) =>
  AGENTS[runtime] as unknown as Agent<AgentLogin>;

/** The program that runs an account's agent. */
export const agentBinary = (runtime: AgentRuntime) => AGENTS[runtime].bin;

/** The addresses an account's agent has to reach, as `host:port`. The rest may be closed to it. */
export const agentAddresses = (runtime: AgentRuntime) => AGENTS[runtime].addresses;

// why: the XDG variables would have an agent read its settings outside its own home.
const outside = (key: string) =>
  COMPETING_ENV.test(key) || key.startsWith('XDG_') || key === 'CLOUDSDK_CONFIG';

/**
 * How to start an agent, without starting it: for a caller that puts the files in place itself,
 * on another machine for one. `createAgentSession` does both.
 */
export function agentLaunch(options: AgentOptions): AgentLaunch {
  const { login, home, webSearch = false, permissionMode = 'default', instructions } = options;
  const agent = agentOf(login.runtime);
  const { files, env: signsIn } = agent.home(login, home, webSearch);
  const env = { HOME: home, ...signsIn };
  const dropped = Object.keys({ ...inheritedProcessEnv(), ...options.env }).filter(outside);
  const session = agent.session(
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

/** A session with whichever agent the login belongs to. The caller removes `home` when it is done. */
export function createAgentSession(options: AgentOptions): HarnessSession {
  const { files, kind, config } = agentLaunch(options);
  writeAgentHome(options.home, files);
  return createSession(kind, config);
}
