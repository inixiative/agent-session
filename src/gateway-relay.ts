/** What an agent signs in to a proxy with, whichever provider's agent it is. */
const TOKEN_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key'];

/**
 * Stands between an agent and a proxy, outside the agent's box: the agent calls the socket, and its
 * calls go on with the token added. So the agent holds no token to read or send away, and a token
 * that is renewed while it works needs no restart.
 */
export function serveGatewayRelay({
  url,
  token,
  socket,
}: {
  /** The proxy's own address. A call's path is added to it. */
  url: string;
  /** Asked before each call. */
  token: () => string | Promise<string>;
  /** The path of the socket to listen on. */
  socket: string;
}) {
  return Bun.serve({
    unix: socket,
    // why: a model can go quiet for minutes in the middle of an answer; Bun hangs up after ten seconds.
    // Its types leave this out for a socket, where it works.
    idleTimeout: 0 as unknown as undefined,
    error: () => new Response('The proxy could not be reached', { status: 502 }),
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      for (const name of [...TOKEN_HEADERS, 'host']) headers.delete(name);
      headers.set('authorization', `Bearer ${await token()}`);
      return fetch(`${url}${pathname}${search}`, {
        method: request.method,
        headers,
        body: request.body,
        signal: request.signal,
        redirect: 'error',
        decompress: false,
        // why: a model can think longer than the client's own limit before its first word.
        timeout: false,
      } as RequestInit);
    },
  });
}
