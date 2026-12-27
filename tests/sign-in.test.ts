import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  assertPrivateDirectory,
  LoginEndedError,
  linkCodexLogin,
  renewAntigravityLogin,
  type SignInProcess,
  startSignIn,
  writeAntigravityLogin,
} from '../src/sign-in';

const TOKEN = `sk-ant-oat01-${'x'.repeat(40)}`;
const PAGE = 'https://claude.ai/oauth/authorize?abc';
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'sign-in-'));
});
afterEach(() => {
  setSystemTime();
  rmSync(directory, { recursive: true, force: true });
});

const fakeCli = () => {
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (code: number) => void;
  let open = true;
  const seen = { argv: [] as string[], env: {} as Record<string, string | undefined> };
  const typed: string[] = [];
  const say = (text: string) => out.enqueue(new TextEncoder().encode(text));
  const end = (code: number) => {
    if (!open) return;
    open = false;
    try {
      out.close();
    } catch {
      // The reader already cancelled it.
    }
    exit(code);
  };
  const process: SignInProcess = {
    output: new ReadableStream<Uint8Array>({
      start(controller) {
        out = controller;
      },
    }),
    write: (text) => typed.push(text),
    exited: new Promise<number>((resolve) => {
      exit = resolve;
    }),
    kill: () => end(143),
  };
  const spawn = (argv: string[], env: Record<string, string | undefined>) => {
    seen.argv = argv;
    seen.env = env;
    return process;
  };
  return { spawn, seen, typed, say, end, isRunning: () => open };
};

describe('startSignIn', () => {
  test('claude: shows the page, types the code, returns the token and never prints it', async () => {
    const cli = fakeCli();
    const output: string[] = [];
    const signIn = startSignIn('claude', {
      profileDirectory: directory,
      env: { PATH: '/bin', ANTHROPIC_API_KEY: 'other', CLAUDE_CODE_OAUTH_TOKEN: 'other' },
      onOutput: (text) => output.push(text),
      spawn: cli.spawn,
    });

    cli.say(`\u001b[1mPaste\u001b[7Gcode\u001b[0m\n${PAGE}\n`);
    expect(await signIn.url).toBe(PAGE);
    const code = `${'a'.repeat(48)}#${'b'.repeat(43)}`;
    signIn.sendCode(` ${code} `);
    cli.say(`Your token:\n${TOKEN.slice(0, 20)}`);
    cli.say(`${TOKEN.slice(20)}\n`);
    cli.end(0);

    expect(await signIn.result).toEqual({ accessToken: TOKEN });
    expect(cli.typed).toEqual([`\u001b[200~${code}\u001b[201~\r`]);
    expect(cli.seen.argv).toEqual(['claude', 'setup-token']);
    expect(cli.seen.env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: directory });
    expect(output.join('')).toContain('Paste code');
    expect(output.join('')).toContain('[token captured]');
    expect(output.join('')).not.toContain('sk-ant-oat');
  });

  test('codex device sign-in: page, one-time code, tokens from its own home', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('codex', {
      profileDirectory: directory,
      deviceAuth: true,
      spawn: cli.spawn,
    });

    cli.say('Open https://auth.openai.com/codex/device\nEnter code ABCD-12345\n');

    expect(await signIn.url).toBe('https://auth.openai.com/codex/device');
    expect(await signIn.userCode).toBe('ABCD-12345');
    writeFileSync(
      join(directory, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'a', refresh_token: 'r', id_token: 'i' } }),
    );
    cli.end(0);
    expect(await signIn.result).toEqual({ accessToken: 'a', refreshToken: 'r', idToken: 'i' });
    expect(cli.seen.argv).toEqual(['codex', 'login', '--device-auth']);
    expect(cli.seen.env.CODEX_HOME).toBe(directory);
    expect(readFileSync(join(directory, 'config.toml'), 'utf8')).toContain('"file"');
  });

  test('grok device sign-in: page, one-time code, and the login its CLI left in its own home', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('grok', {
      profileDirectory: directory,
      env: { PATH: '/bin', XAI_API_KEY: 'other', GROK_HOME: '/other' },
      deviceAuth: true,
      spawn: cli.spawn,
    });

    const page = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EFGH';
    cli.say(`Open this URL to sign in:\n${page}\n`);
    cli.say('Confirm this code: ABCD-EFGH\n');

    expect(await signIn.url).toBe(page);
    expect(await signIn.userCode).toBe('ABCD-EFGH');
    writeFileSync(
      join(directory, 'auth.json'),
      JSON.stringify({
        'https://auth.x.ai::client': { key: 'a', refresh_token: 'r', email: 'a@example.com' },
      }),
    );
    cli.end(0);
    expect(await signIn.result).toEqual({
      accessToken: 'a',
      refreshToken: 'r',
      accountEmail: 'a@example.com',
    });
    expect(cli.seen.argv).toEqual(['grok', 'login', '--device-auth']);
    expect(cli.seen.env).toEqual({
      PATH: '/bin',
      GROK_HOME: directory,
      GROK_DISABLE_AUTOUPDATER: '1',
    });
  });

  test('grok: a sign-in that left no login fails', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('grok', { profileDirectory: directory, spawn: cli.spawn });
    writeFileSync(join(directory, 'auth.json'), '{}');
    cli.end(0);
    await expect(signIn.result).rejects.toThrow('left no Grok login');
  });

  test('a CLI that fails rejects the page and the result', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('claude', { profileDirectory: directory, spawn: cli.spawn });

    cli.end(1);

    await expect(signIn.result).rejects.toThrow('claude setup-token did not finish');
    await expect(signIn.url).rejects.toThrow('without a page');
  });

  test('claude: a refused code ends the sign-in with what the CLI said', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('claude', { profileDirectory: directory, spawn: cli.spawn });

    cli.say(`${PAGE}\n`);
    await signIn.url;
    signIn.sendCode('not-a-code');
    cli.say(
      "\u001b[31m✘ OAuth error: That code wasn't accepted. Sign in again to get a new code.\u001b[0m\n\n Press Enter to retry\n",
    );

    await expect(signIn.result).rejects.toThrow(
      "That code wasn't accepted. Sign in again to get a new code.",
    );
    expect(cli.isRunning()).toBe(false);
    expect(() => signIn.sendCode('again')).toThrow('No sign-in is waiting');
  });

  test('cancel ends the command, and no code can follow', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('claude', { profileDirectory: directory, spawn: cli.spawn });

    signIn.cancel();

    await expect(signIn.result).rejects.toThrow('cancelled');
    expect(() => signIn.sendCode('late')).toThrow('No sign-in is waiting');
  });

  test.each([
    '',
    'two\rlines',
    'end\u001b[201~paste',
    'x'.repeat(2_001),
  ])('refuses %j as a code', async (code) => {
    const cli = fakeCli();
    const signIn = startSignIn('claude', { profileDirectory: directory, spawn: cli.spawn });

    expect(() => signIn.sendCode(code)).toThrow('That is not a code');
    expect(cli.typed).toEqual([]);
    signIn.cancel();
    await expect(signIn.result).rejects.toThrow('cancelled');
  });

  test('a missing CLI fails the sign-in, not the caller', async () => {
    const signIn = startSignIn('claude', {
      profileDirectory: directory,
      spawn: () => {
        throw Error('no claude');
      },
    });

    await expect(signIn.result).rejects.toThrow('no claude');
    expect(() => signIn.sendCode('late')).toThrow('No sign-in is waiting');
  });

  test('a failure inside the host stops the CLI', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('claude', {
      profileDirectory: directory,
      onOutput: () => {
        throw Error('socket closed');
      },
      spawn: cli.spawn,
    });

    cli.say(`${PAGE}\n`);

    await expect(signIn.result).rejects.toThrow('socket closed');
    expect(cli.isRunning()).toBe(false);
  });
});

describe('Antigravity sign-in', () => {
  const loginFilePath = () =>
    join(directory, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified');
  const consent = 'https://accounts.google.com/o/oauth2/auth?state=test&code_challenge=challenge';
  function login() {
    const cli = fakeCli();
    const output: string[] = [];
    const signIn = startSignIn('agy', {
      profileDirectory: directory,
      env: {
        PATH: '/bin',
        HOME: '/other',
        XDG_CONFIG_HOME: '/other',
        GEMINI_API_KEY: 'metered',
        GOOGLE_API_KEY: 'metered',
        GOOGLE_APPLICATION_CREDENTIALS: '/other/key',
        GOOGLE_GENAI_USE_VERTEXAI: '1',
        AGY_ACP_CCPA_PROJECT: 'other',
        KINGDOM_BOOTSTRAP_TOKEN: 'private',
      },
      onOutput: (line) => output.push(line),
      spawn: cli.spawn,
    });
    return { cli, output, signIn };
  }
  test('accepts only Google consent, keeps the authorization code private and returns the login', async () => {
    const { cli, output, signIn } = login();
    expect(cli.seen.argv).toEqual(['agy', 'login', '--no-browser']);
    expect(cli.seen.env).toEqual({
      PATH: '/bin',
      HOME: directory,
      AGY_CLI_DISABLE_AUTO_UPDATE: '1',
      XDG_CONFIG_HOME: join(directory, '.config'),
      XDG_CACHE_HOME: join(directory, '.cache'),
      XDG_DATA_HOME: join(directory, '.local', 'share'),
    });
    expect(() => signIn.sendCode('early')).toThrow();
    cli.say(`${consent.replace('google.com', 'google.com.example.org')}\n`);
    cli.say(consent.slice(0, 44));
    cli.say(`${consent.slice(44)}\n`);
    expect(await signIn.url).toBe(consent);
    expect(() => signIn.sendCode('bad\ncode')).toThrow();
    signIn.sendCode('private-code');
    expect(() => signIn.sendCode('replay')).toThrow();
    expect(cli.typed).toEqual(['private-code\r']);
    cli.say('private-code\n');
    setSystemTime(new Date('2026-12-26T03:10:54.604Z'));
    mkdirSync(dirname(loginFilePath()), { recursive: true });
    writeFileSync(
      loginFilePath(),
      JSON.stringify({
        token: {
          access_token: 'access',
          refresh_token: 'refresh',
          expiry: '2026-12-26T04:10:54.604362799Z',
        },
      }),
    );
    cli.end(0);
    expect(await signIn.result).toEqual({
      accessToken: 'access',
      refreshToken: 'refresh',
      expiresIn: 3600,
    });
    expect(output).toEqual([]);
  });
  test('finds the consent URL even after a partial URL in the same terminal write', async () => {
    const { cli, signIn } = login();
    cli.say(`${consent.split('?')[0]}\n${consent}\n`);
    expect(await signIn.url).toBe(consent);
    signIn.cancel();
    await expect(signIn.result).rejects.toThrow('cancelled');
  });
  test('a zero exit alone cannot activate a previous profile', async () => {
    const { cli, signIn } = login();
    cli.end(0);
    await expect(signIn.result).rejects.toThrow('new sign-in');
  });
  test('a sign-in that left no login file fails', async () => {
    const { cli, signIn } = login();
    cli.say(`${consent}\n`);
    await signIn.url;
    signIn.sendCode('code');
    cli.end(0);
    await expect(signIn.result).rejects.toThrow('left no Antigravity login');
  });
  test('a stored Antigravity login is written as an expired refresh-only login file beside its empty marker', () => {
    writeAntigravityLogin(directory, 'refresh');
    const file = loginFilePath();
    chmodSync(file, 0o644);
    writeAntigravityLogin(directory, 'refresh');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: 'refresh',
        expiry: '1970-01-01T00:00:00.000Z',
      },
      auth_method: 'consumer',
      unified: true,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${file}-session`, 'utf8')).toBe('');
  });
  test('cancellation terminates the login and cannot be resumed', async () => {
    const { signIn, cli } = login();
    signIn.cancel();
    await expect(signIn.result).rejects.toThrow('cancelled');
    expect(cli.isRunning()).toBe(false);
    expect(() => signIn.sendCode('late')).toThrow();
  });
  test('refuses a directory that already holds a login before launching', async () => {
    writeAntigravityLogin(directory, 'earlier');
    const { cli, signIn } = login();
    await expect(signIn.result).rejects.toThrow('already holds an Antigravity login');
    expect(cli.seen.argv).toEqual([]);
  });
  test('rejects a shared home before launching', async () => {
    const cli = fakeCli();
    const signIn = startSignIn('agy', { profileDirectory: '.', spawn: cli.spawn });
    await expect(signIn.result).rejects.toThrow('private profile');
    expect(cli.seen.argv).toEqual([]);
  });
});

describe('renewAntigravityLogin', () => {
  // What `agy` 1.6.1 does with a stored login, recorded offline against a made-up Google.
  const renewWith = (onToken: string) => {
    const bin = join(directory, 'bin');
    const home = join(directory, 'home');
    for (const path of [bin, home]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(
      join(bin, 'agy'),
      `#!/bin/sh
cli="$HOME/.gemini/antigravity-cli"
/bin/mkdir -p "$cli/log"
echo "$* key=$GEMINI_API_KEY" > "$HOME/ran"
${onToken}
echo 'Error: Please sign in to view available models.' >&2
exit 1
`,
      { mode: 0o700 },
    );
    const env = { PATH: bin, GEMINI_API_KEY: 'another-login' };
    return { home, renewed: renewAntigravityLogin(home, '1//stored', { env }) };
  };

  test('returns the token `agy` wrote and how long it lasts, whatever the command itself says', async () => {
    setSystemTime(new Date('2026-12-26T03:10:54.604Z'));
    const { home, renewed } = renewWith(
      `echo '{"token":{"access_token":"ya29.renewed","refresh_token":"1//stored","expiry":"2026-12-26T04:10:54.604362799Z"}}' > "$cli/antigravity-oauth-token-unified"`,
    );
    expect(await renewed).toEqual({
      accessToken: 'ya29.renewed',
      refreshToken: '1//stored',
      expiresIn: 3600,
    });
    expect(readFileSync(join(home, 'ran'), 'utf8')).toBe('models key=\n');
  });
  test('tells a login Google ended from Google being down', async () => {
    const logged = (line: string) =>
      renewWith(`echo '${line}' > "$cli/log/cli-20261226_031117.log"`).renewed;
    await expect(
      logged(
        'W1226 browser.go:404] token refresh failed: oauth2: "invalid_grant" "Token has been expired or revoked."',
      ),
    ).rejects.toBeInstanceOf(LoginEndedError);
    rmSync(join(directory, 'bin'), { recursive: true });
    rmSync(join(directory, 'home'), { recursive: true });
    const down = await logged(
      'W1226 browser.go:404] token refresh failed: oauth2: cannot fetch token: 503 Service Unavailable',
    ).catch((error) => error);
    expect(down).not.toBeInstanceOf(LoginEndedError);
    expect(down.message).toBe('agy could not renew the Antigravity login');
  });
  test('treats a non-positive or unparseable expiry as a temporary renewal failure', async () => {
    setSystemTime(new Date('2026-12-26T04:10:54.604Z'));
    for (const expiry of ['2026-12-26T04:10:54.604Z', '2026-12-26T03:00:00.000Z', 'not-a-date']) {
      rmSync(join(directory, 'bin'), { recursive: true, force: true });
      rmSync(join(directory, 'home'), { recursive: true, force: true });
      const failure = await renewWith(
        `echo '{"token":{"access_token":"ya29.stale","refresh_token":"1//stored","expiry":"${expiry}"}}' > "$cli/antigravity-oauth-token-unified"`,
      ).renewed.catch((error) => error);
      expect(failure).not.toBeInstanceOf(LoginEndedError);
      expect(failure.message).toBe('agy could not renew the Antigravity login');
    }
  });
  test('refuses a home others can read', async () => {
    chmodSync(directory, 0o755);
    await expect(renewAntigravityLogin(directory, '1//stored')).rejects.toThrow('0700');
  });
});

describe('linkCodexLogin and assertPrivateDirectory', () => {
  test('creates a 0700 home with file-store config, optional extra config, and atomic auth.json symlink', () => {
    const profileDirectory = join(directory, 'user-codex');
    const codexHome = join(directory, 'private-home');
    mkdirSync(profileDirectory, { mode: 0o700 });
    writeFileSync(join(profileDirectory, 'auth.json'), '{"auth_mode":"chatgpt"}', { mode: 0o600 });

    linkCodexLogin(codexHome, profileDirectory);

    expect(statSync(codexHome).mode & 0o777).toBe(0o700);
    expect(statSync(join(codexHome, 'config.toml')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(lstatSync(join(codexHome, 'auth.json')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(codexHome, 'auth.json'))).toBe(join(profileDirectory, 'auth.json'));

    // Extra config is appended after the mandatory file-store line.
    linkCodexLogin(codexHome, profileDirectory, 'web_search = "disabled"\n');
    expect(readFileSync(join(codexHome, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\nweb_search = "disabled"\n',
    );
    expect(readlinkSync(join(codexHome, 'auth.json'))).toBe(join(profileDirectory, 'auth.json'));

    // Replaces a stale link atomically.
    const otherProfile = join(directory, 'other-codex');
    mkdirSync(otherProfile, { mode: 0o700 });
    linkCodexLogin(codexHome, otherProfile);
    expect(readlinkSync(join(codexHome, 'auth.json'))).toBe(join(otherProfile, 'auth.json'));
  });

  test('refuses relative profileDirectory, same directory, credential-store override, non-private (0755), or symlinked directories', () => {
    expect(() => linkCodexLogin(join(directory, 'h'), 'relative/profile')).toThrow('absolute path');
    expect(() => linkCodexLogin(directory, directory)).toThrow('different directories');
    expect(() =>
      linkCodexLogin(join(directory, 'h'), directory, 'cli_auth_credentials_store = "keyring"\n'),
    ).toThrow('cli_auth_credentials_store');

    const shared = join(directory, 'shared');
    mkdirSync(shared, { mode: 0o755 });
    chmodSync(shared, 0o755);
    expect(() => assertPrivateDirectory(shared)).toThrow('0700');
    expect(() => linkCodexLogin(shared, directory)).toThrow('0700');

    const real = join(directory, 'real');
    mkdirSync(real, { mode: 0o700 });
    const link = join(directory, 'link');
    symlinkSync(real, link);
    expect(() => assertPrivateDirectory(link)).toThrow('symlink');
    expect(() => linkCodexLogin(link, directory)).toThrow('symlink');
  });
});
