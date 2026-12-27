/**
 * A subscription sign-in with no terminal of the person's own: `claude setup-token` (Anthropic's
 * inference-only, one-year token), `codex login` or `grok login` runs on a pseudo-terminal in a directory of its
 * own, and so does `agy login`, whose login is read back from that directory. The machine's own
 * logins are never read or written, and a printed token never reaches `onOutput`.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { assertPrivateDirectory, writePrivateFile } from './private-file';
import { inheritedProcessEnv } from './process-env';
import { PROFILE_VARIABLE } from './profile-variable';

export { assertPrivateDirectory };

export type SignInRuntime = keyof typeof PROFILE_VARIABLE | 'agy';

export interface SignInTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Antigravity only: the seconds the access token has left. */
  expiresIn?: number;
  /** Grok only: the account it signed in, which its tokens do not name. */
  accountEmail?: string;
}

/** The provider no longer accepts the stored login: only a new sign-in helps. */
export class LoginEndedError extends Error {
  override name = 'LoginEndedError';
}

/** A sign-in command on a terminal: what it prints, what is typed into it, how it ends. */
export interface SignInProcess {
  output: ReadableStream<Uint8Array>;
  write(text: string): void;
  exited: Promise<number>;
  kill(): void;
}

export interface SignInOptions {
  /** An existing private directory that holds only this sign-in. */
  profileDirectory: string;
  /** The environment the CLI inherits; keys that would select another login or metered billing are dropped. */
  env?: Record<string, string | undefined>;
  /** Codex and Grok: a page and a one-time code, for a person on another machine than the CLI. */
  deviceAuth?: boolean;
  /** What the CLI prints, a line at a time, with any token masked. */
  onOutput?: (text: string) => void;
  /** Runs the command; the default is Bun's pseudo-terminal. There is no time limit: `cancel`. */
  spawn?: (argv: string[], env: Record<string, string | undefined>) => SignInProcess;
}

export interface SignIn {
  /** The page to open. Rejects if the CLI ends without printing one. */
  url: Promise<string>;
  /** With `deviceAuth`, the code to enter on that page. */
  userCode: Promise<string>;
  /** Types the code the sign-in page shows into the CLI. */
  sendCode(code: string): void;
  result: Promise<SignInTokens>;
  cancel(): void;
}

/** What would sign a CLI in as somebody else, or send its calls elsewhere. */
export const COMPETING_ENV =
  /^(ANTHROPIC_|OPENAI_|CODEX_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|XAI_|GROK_)/;
export const CODEX_FILE_CREDENTIAL_CONFIG = 'cli_auth_credentials_store = "file"\n';
const SETUP_TOKEN = /sk-ant-oat\d+-[A-Za-z0-9_-]{20,}/g;
const SIGN_IN_URL = /https:\/\/[^\s"'<>]*(?:oauth|authorize|auth\.openai\.com)[^\s"'<>]*/i;
const USER_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/;
// why: `claude setup-token` reports a refused code and then waits on "Press Enter to retry" for ever.
const REFUSED_CODE = /OAuth error:\s*([^\r\n]+)/;
// why: the CLI places words with cursor-column moves, which would otherwise strip to run-together text.
const CURSOR_COLUMN = new RegExp(`${String.fromCharCode(27)}\\[\\d*G`, 'g');

// why: a wide terminal keeps a printed token and URL on one line.
const onTerminal = (argv: string[], env: Record<string, string | undefined>): SignInProcess => {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const output = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
    cancel() {
      open = false;
    },
  });
  const close = () => {
    if (!open) return;
    open = false;
    stream.close();
  };
  const child = Bun.spawn(argv, {
    env,
    terminal: {
      cols: 4000,
      rows: 40,
      data: (_terminal, data) => {
        if (open) stream.enqueue(new Uint8Array(data));
      },
      exit: close,
    },
  });
  const exited = child.exited.then((code) => {
    setTimeout(close, 200);
    return code;
  });
  return {
    output,
    write: (text) => child.terminal?.write(text),
    exited,
    kill: () => child.kill(),
  };
};

/**
 * Links an existing Codex profile's `auth.json` into a private `0700` `CODEX_HOME` with file-backed
 * credential storage: Codex rewrites `auth.json` in place, so a token refresh lands in
 * `profileDirectory` and every holder of the login sees it (a copy would fork the single-use
 * refresh token). Nothing else from `profileDirectory` is reachable.
 */
export function linkCodexLogin(
  codexHome: string,
  profileDirectory: string,
  extraConfigToml = '',
): void {
  if (!isAbsolute(profileDirectory))
    throw Error('Codex profile directory must be an absolute path');
  if (/^\s*cli_auth_credentials_store\s*=/m.test(extraConfigToml))
    throw Error('extraConfigToml cannot override cli_auth_credentials_store');
  if (resolve(codexHome) === resolve(profileDirectory))
    throw Error('Codex home and profile directory must be different directories');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(codexHome);
  if (existsSync(profileDirectory) && realpathSync(codexHome) === realpathSync(profileDirectory))
    throw Error('Codex home and profile directory must be different directories');
  const configToml = extraConfigToml
    ? `${CODEX_FILE_CREDENTIAL_CONFIG}${extraConfigToml}`
    : CODEX_FILE_CREDENTIAL_CONFIG;
  writePrivateFile(join(codexHome, 'config.toml'), configToml);
  const link = join(codexHome, 'auth.json'),
    target = join(profileDirectory, 'auth.json');
  const temporary = join(codexHome, `.auth-${randomUUID()}`);
  symlinkSync(target, temporary);
  try {
    renameSync(temporary, link);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
}

const fetchCodexLoginOrThrow = (profileDirectory: string): SignInTokens => {
  const file = join(profileDirectory, 'auth.json');
  if (!existsSync(file)) throw Error('codex login left no ChatGPT login');
  const { tokens } = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  const { access_token, refresh_token, id_token } = tokens ?? {};
  if (!access_token || !refresh_token || !id_token)
    throw Error('codex login left no ChatGPT login');
  return { accessToken: access_token, refreshToken: refresh_token, idToken: id_token };
};

const fetchGrokLoginOrThrow = (profileDirectory: string): SignInTokens => {
  const file = join(profileDirectory, 'auth.json');
  // why: the CLI keys its one login by issuer and client, `https://auth.x.ai::<client id>`.
  const [login] = existsSync(file)
    ? Object.values<Record<string, string>>(JSON.parse(readFileSync(file, 'utf8')) ?? {})
    : [];
  if (!login?.key || !login.refresh_token) throw Error('grok login left no Grok login');
  return {
    accessToken: login.key,
    refreshToken: login.refresh_token,
    ...(login.email ? { accountEmail: login.email } : {}),
  };
};

const ANTIGRAVITY_LOGIN_FILE = '.gemini/antigravity-cli/antigravity-oauth-token-unified';
const antigravityLoginFilePath = (home: string) => join(home, ANTIGRAVITY_LOGIN_FILE);

const fetchAntigravityLogin = (home: string): SignInTokens | null => {
  const file = antigravityLoginFilePath(home);
  if (!existsSync(file)) return null;
  const { token } = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  const { access_token, refresh_token, expiry } = token ?? {};
  if (!access_token || !refresh_token || !expiry) return null;
  // why: `agy` wrote the end by this machine's clock, which can be hours behind on one that slept.
  const expiresIn = Math.floor((Date.parse(expiry) - Date.now()) / 1000);
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  return { accessToken: access_token, refreshToken: refresh_token, expiresIn };
};

const antigravityTokenFiles = (token: {
  access_token: string;
  refresh_token: string;
  expiry: string;
}) => ({
  [ANTIGRAVITY_LOGIN_FILE]: JSON.stringify({
    token: { ...token, token_type: 'Bearer' },
    auth_method: 'consumer',
    unified: true,
  }),
  // why: the CLI reads the login only when this empty file sits beside it.
  [`${ANTIGRAVITY_LOGIN_FILE}-session`]: '',
});

/** The files a stored Antigravity login is, by path under the home `agy` runs with. */
export const antigravityLoginFiles = (refreshToken: string) =>
  antigravityTokenFiles({
    // why: empty and expired, so the CLI renews from the refresh token before its first request.
    access_token: '',
    refresh_token: refreshToken,
    expiry: new Date(0).toISOString(),
  });

/** The same files for a proxy's own token, which the CLI never renews. */
export const antigravityGatewayFiles = (token: string) =>
  antigravityTokenFiles({
    access_token: token,
    // why: the CLI takes an empty one for no login at all.
    refresh_token: 'held-by-the-proxy',
    expiry: '9999-12-31T23:59:59Z',
  });

/** Puts a stored Antigravity login in a private home. Run `agy` with `HOME` set to it; the CLI renews the login there. */
export function writeAntigravityLogin(home: string, refreshToken: string) {
  mkdirSync(dirname(antigravityLoginFilePath(home)), { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(antigravityLoginFiles(refreshToken)))
    writePrivateFile(join(home, name), content);
}

const antigravityEnvironment = (home: string, path: string | undefined) => ({
  PATH: path,
  HOME: home,
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'),
  XDG_DATA_HOME: join(home, '.local', 'share'),
  AGY_CLI_DISABLE_AUTO_UPDATE: '1',
});

// why: `agy` prints the same line for a login Google ended and for Google being down; its log tells them apart.
const antigravityLoginEnded = (home: string) => {
  const directory = join(home, '.gemini', 'antigravity-cli', 'log');
  return (
    existsSync(directory) &&
    readdirSync(directory).some((name) =>
      readFileSync(join(directory, name), 'utf8').includes(
        'token refresh failed: oauth2: "invalid_grant"',
      ),
    )
  );
};

/**
 * Has `agy` renew a stored login, in an existing private home that holds nothing else. Rejects with
 * `LoginEndedError` when Google has ended the login; after any other failure, try again.
 */
export async function renewAntigravityLogin(
  home: string,
  refreshToken: string,
  { env = inheritedProcessEnv() }: Pick<SignInOptions, 'env'> = {},
): Promise<SignInTokens> {
  assertPrivateDirectory(home);
  writeAntigravityLogin(home, refreshToken);
  // why: listing the models is the smallest command that needs the login, and it asks no model.
  const child = Bun.spawn(['agy', 'models'], {
    env: antigravityEnvironment(home, env.PATH),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  await child.exited;
  const login = fetchAntigravityLogin(home);
  if (login) return login;
  if (antigravityLoginEnded(home)) throw new LoginEndedError('Google ended this Antigravity login');
  throw Error('agy could not renew the Antigravity login');
}

function signInCommand(runtime: SignInRuntime, deviceAuth?: boolean) {
  if (runtime === 'agy') return ['agy', 'login', '--no-browser'];
  if (runtime === 'claude') return ['claude', 'setup-token'];
  return [runtime, 'login', ...(deviceAuth ? ['--device-auth'] : [])];
}

function fetchSignInEnvironmentOrThrow(runtime: SignInRuntime, options: SignInOptions) {
  const { profileDirectory } = options;
  const source = options.env ?? inheritedProcessEnv();
  if (runtime === 'agy') {
    if (!isAbsolute(profileDirectory))
      throw Error('Antigravity requires a private profile directory');
    assertPrivateDirectory(profileDirectory);
    // why: an earlier login left here would be returned as this sign-in's.
    if (existsSync(antigravityLoginFilePath(profileDirectory)))
      throw Error('This profile directory already holds an Antigravity login');
    return antigravityEnvironment(profileDirectory, source.PATH);
  }
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) if (!COMPETING_ENV.test(key)) env[key] = value;
  env[PROFILE_VARIABLE[runtime]] = profileDirectory;
  if (runtime === 'grok') env.GROK_DISABLE_AUTOUPDATER = '1';
  return env;
}

function isGoogleConsentPage(link: string) {
  if (!URL.canParse(link)) return false;
  const url = new URL(link);
  if (
    url.origin !== 'https://accounts.google.com' ||
    url.username ||
    url.password ||
    !['/o/oauth2/auth', '/o/oauth2/v2/auth'].includes(url.pathname) ||
    !url.searchParams.get('state') ||
    !url.searchParams.get('code_challenge')
  )
    return false;
  return true;
}

export function startSignIn(runtime: SignInRuntime, options: SignInOptions): SignIn {
  const { profileDirectory, deviceAuth, onOutput, spawn = onTerminal } = options;
  const argv = signInCommand(runtime, deviceAuth);
  let sent = false;
  let page = false;
  const url = Promise.withResolvers<string>();
  const userCode = Promise.withResolvers<string>();
  let child: SignInProcess | undefined;
  let state: 'running' | 'ended' | 'cancelled' = 'running';

  const run = async (): Promise<SignInTokens> => {
    const env = fetchSignInEnvironmentOrThrow(runtime, options);
    if (runtime === 'codex')
      writePrivateFile(join(profileDirectory, 'config.toml'), CODEX_FILE_CREDENTIAL_CONFIG);
    // why: spawned before the first await, so `sendCode` and `cancel` reach it from the start.
    child = spawn(argv, env);

    const decoder = new TextDecoder();
    let pending = '';
    let token: string | undefined;
    let refused: string | undefined;
    const take = (raw: string) => {
      // why: a token is matched with every escape removed, so a cursor move cannot split it.
      const bare = stripVTControlCharacters(raw);
      const found = bare.match(SETUP_TOKEN)?.[0];
      token ??= found;
      const text = found
        ? bare.replace(SETUP_TOKEN, '[token captured]')
        : stripVTControlCharacters(raw.replace(CURSOR_COLUMN, ' '));
      const link =
        runtime === 'agy'
          ? bare.match(new RegExp(SIGN_IN_URL, 'gi'))?.find(isGoogleConsentPage)
          : text.match(SIGN_IN_URL)?.[0];
      if (link) {
        page = true;
        url.resolve(link);
      }
      // The terminal may echo the authorization code. Never forward its output.
      if (runtime === 'agy') return;
      const code = deviceAuth && page && text.replace(SIGN_IN_URL, '').match(USER_CODE)?.[0];
      if (code) userCode.resolve(code);
      if (text) onOutput?.(text);
      const refusal = runtime === 'claude' && !refused && text.match(REFUSED_CODE)?.[1]?.trim();
      if (refusal) {
        refused = refusal;
        child?.kill();
      }
    };
    for await (const chunk of child.output) {
      pending += decoder.decode(chunk, { stream: true });
      const cut = Math.max(pending.lastIndexOf('\n'), pending.lastIndexOf('\r'));
      if (cut < 0) continue;
      take(pending.slice(0, cut + 1));
      pending = pending.slice(cut + 1);
    }
    take(pending + decoder.decode());
    const exit = await child.exited;
    if (state === 'cancelled') throw Error('Sign-in cancelled');
    if (refused) throw Error(refused);
    const command = argv.slice(0, 2).join(' ');
    if (exit !== 0) throw Error(`${command} did not finish`);
    if (runtime === 'agy') {
      if (!page || !sent) throw Error('Antigravity did not complete a new sign-in');
      const login = fetchAntigravityLogin(profileDirectory);
      if (!login) throw Error('agy login left no Antigravity login');
      return login;
    }
    if (runtime === 'codex') return fetchCodexLoginOrThrow(profileDirectory);
    if (runtime === 'grok') return fetchGrokLoginOrThrow(profileDirectory);
    if (!token) throw Error(`${command} did not print a token`);
    return { accessToken: token };
  };

  const result = run()
    .catch((error) => {
      if (state === 'cancelled') throw Error('Sign-in cancelled');
      child?.kill();
      throw error;
    })
    .finally(() => {
      if (state === 'running') state = 'ended';
      url.reject(Error('The sign-in ended without a page'));
      userCode.reject(Error('The sign-in ended without a code'));
    });
  // why: a caller may await only some of these; the rest must not end the process as unhandled.
  for (const promise of [url.promise, userCode.promise, result]) promise.catch(() => {});

  return {
    url: url.promise,
    userCode: userCode.promise,
    result,
    sendCode(code) {
      const text = code.trim();
      const typable = text && text.length <= 2_000 && !/[\p{Cc}]/u.test(text);
      if (!typable) throw Error('That is not a code');
      if (state !== 'running' || !child) throw Error('No sign-in is waiting');
      if (runtime === 'agy' && (!page || sent)) throw Error('No sign-in is waiting');
      sent = true;
      // why: Claude treats a long code and its trailing Return as one paste and waits for Enter.
      child.write(runtime === 'claude' ? `\u001b[200~${text}\u001b[201~\r` : `${text}\r`);
    },
    cancel() {
      if (state !== 'running') return;
      state = 'cancelled';
      child?.kill();
    },
  };
}
