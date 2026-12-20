/**
 * A subscription sign-in with no terminal of the person's own: `claude setup-token` (Anthropic's
 * inference-only, one-year token) or `codex login` runs on a pseudo-terminal in a directory of its
 * own. Antigravity keeps the login in its native profile and returns only its status. The
 * machine's own logins are never read or written, and a printed token never reaches `onOutput`.
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { inheritedProcessEnv } from './process-env';
import { PROFILE_VARIABLE } from './profile-variable';

type TokenRuntime = keyof typeof PROFILE_VARIABLE;
export type SignInRuntime = TokenRuntime | 'agy';

export interface SignInTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
}

/** A sign-in command on a terminal: what it prints, what is typed into it, how it ends. */
export interface SignInProcess {
  output: ReadableStream<Uint8Array>;
  write(text: string): void;
  exited: Promise<number>;
  kill(): void;
}

export interface SignInOptions {
  /** An existing private directory that holds only this sign-in. Retain it for the native Antigravity CLI only. */
  profileDirectory: string;
  /** The environment the CLI inherits; keys that would select another login or metered billing are dropped. */
  env?: Record<string, string | undefined>;
  /** Codex only: a page and a one-time code, for a person on another machine than the CLI. */
  deviceAuth?: boolean;
  /** What the CLI prints, a line at a time, with any token masked. */
  onOutput?: (text: string) => void;
  /** Runs the command; the default is Bun's pseudo-terminal. There is no time limit: `cancel`. */
  spawn?: (argv: string[], env: Record<string, string | undefined>) => SignInProcess;
}

export interface SignIn<Result = SignInTokens> {
  /** The page to open. Rejects if the CLI ends without printing one. */
  url: Promise<string>;
  /** With `deviceAuth`, the code to enter on that page. */
  userCode: Promise<string>;
  /** Types the code the sign-in page shows into the CLI. */
  sendCode(code: string): void;
  result: Promise<Result>;
  cancel(): void;
}

const COMPETING_ENV = /^(ANTHROPIC_|OPENAI_|CODEX_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$)/;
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

export function codexAuthFile(login: { idToken: string; accessToken: string; accountId: string }) {
  return {
    OPENAI_API_KEY: null,
    auth_mode: 'chatgpt',
    tokens: {
      id_token: login.idToken,
      access_token: login.accessToken,
      account_id: login.accountId,
      refresh_token: '',
    },
    last_refresh: new Date().toISOString(),
  };
}

const readCodexTokens = (directory: string): SignInTokens => {
  const file = join(directory, 'auth.json');
  if (!existsSync(file)) throw Error('codex login left no ChatGPT login');
  const { tokens } = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  const { access_token, refresh_token, id_token } = tokens ?? {};
  if (!access_token || !refresh_token || !id_token)
    throw Error('codex login left no ChatGPT login');
  return { accessToken: access_token, refreshToken: refresh_token, idToken: id_token };
};

type NativeLogin = { runtime: 'agy' };

function signInCommand(runtime: SignInRuntime, deviceAuth?: boolean) {
  if (runtime === 'agy') return ['agy', 'login', '--no-browser'];
  if (runtime === 'claude') return ['claude', 'setup-token'];
  return ['codex', 'login', ...(deviceAuth ? ['--device-auth'] : [])];
}

function fetchSignInEnvironmentOrThrow(runtime: SignInRuntime, options: SignInOptions) {
  const { profileDirectory } = options;
  const source = options.env ?? inheritedProcessEnv();
  if (runtime === 'agy') {
    const directory = lstatSync(profileDirectory);
    if (
      !isAbsolute(profileDirectory) ||
      !directory.isDirectory() ||
      (directory.mode & 0o077) !== 0 ||
      (process.getuid && directory.uid !== process.getuid())
    )
      throw Error('Antigravity requires a private profile directory');
    return {
      PATH: source.PATH,
      HOME: profileDirectory,
      XDG_CONFIG_HOME: join(profileDirectory, '.config'),
      XDG_CACHE_HOME: join(profileDirectory, '.cache'),
      XDG_DATA_HOME: join(profileDirectory, '.local', 'share'),
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    };
  }
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) if (!COMPETING_ENV.test(key)) env[key] = value;
  env[PROFILE_VARIABLE[runtime]] = profileDirectory;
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

export function startSignIn(runtime: 'agy', options: SignInOptions): SignIn<NativeLogin>;
export function startSignIn(runtime: TokenRuntime, options: SignInOptions): SignIn;
export function startSignIn(
  runtime: SignInRuntime,
  options: SignInOptions,
): SignIn<SignInTokens | NativeLogin>;
export function startSignIn(
  runtime: SignInRuntime,
  options: SignInOptions,
): SignIn<SignInTokens | NativeLogin> {
  const { profileDirectory, deviceAuth, onOutput, spawn = onTerminal } = options;
  const argv = signInCommand(runtime, deviceAuth);
  let sent = false;
  let page = false;
  const url = Promise.withResolvers<string>();
  const userCode = Promise.withResolvers<string>();
  let child: SignInProcess | undefined;
  let state: 'running' | 'ended' | 'cancelled' = 'running';

  const run = async (): Promise<SignInTokens | NativeLogin> => {
    const env = fetchSignInEnvironmentOrThrow(runtime, options);
    if (runtime === 'codex')
      writeFileSync(
        join(profileDirectory, 'config.toml'),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      );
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
      child = spawn(['agy', 'login', '--status'], env);
      await child.output.pipeTo(new WritableStream());
      const status = await child.exited;
      if (status !== 0 || state !== 'running')
        throw Error('Antigravity sign-in could not be verified');
      return { runtime };
    }
    if (runtime === 'codex') return readCodexTokens(profileDirectory);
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
