// ── caldav-mcp: CalDAV MCP Server ──
// Entry point. Parses args, initializes engine, starts stdio or HTTP transport.

import { type Env, loadEnv } from './env.ts'
import { createCalDavClient } from '@spy4x/caldav'
import { type EngineOptions, QueryEngine } from './caldav/query.ts'
import {
  createMcpHttpHandler,
  createMcpServer,
  type McpServer,
  serveMcpStdio,
} from '@spy4x/server/mcp'
import { MCP_PATH, type OAuth, openOAuth } from './oauth.ts'
import { runGrantsCommand } from './grants.ts'
import { AUTHORIZE_PATH } from '@spy4x/server/mcp-oauth'
import { registerAllTools, serverInstructions } from './tools/index.ts'
import {
  bearerTokenFromHeaders,
  createTokenVerifier,
  formatLogLine,
} from '@spy4x/server/http/bearer-auth'
import { createMemoryRateLimiter } from '@spy4x/platform/rate-limit/memory'
import { clientIp, clientIpBucket } from '@spy4x/platform/rate-limit/client-ip'

export const VERSION = '3.0.1'

/** What `caldav-mcp --help` (or `-h`) prints. */
export const USAGE = `caldav-mcp ${VERSION}: an MCP server for your CalDAV calendars and tasks

Usage:
  caldav-mcp                      serve MCP on stdin and stdout
  caldav-mcp --http               serve MCP over HTTP; needs MCP_BEARER_TOKEN or OAuth
  caldav-mcp grants list          list the signed-in OAuth connectors
  caldav-mcp grants revoke <id>   sign one connector out
  caldav-mcp --help               print this help

CALDAV_URL, CALDAV_USERNAME and CALDAV_PASSWORD are required. Every setting:
https://github.com/spy4x/caldav-mcp/blob/main/docs/configuration.md`

async function main(): Promise<void> {
  if (Deno.args.includes('--help') || Deno.args.includes('-h')) {
    console.log(USAGE)
    return
  }
  // `caldav-mcp grants …` manages OAuth grants and exits; it needs no CalDAV settings.
  if (Deno.args[0] === 'grants') Deno.exit(await runGrantsCommand(Deno.args.slice(1)))

  let env: Env
  try {
    env = loadEnv()
  } catch (err) {
    // A setting it cannot use: one sentence naming the variable, no stack trace.
    console.error(`caldav-mcp cannot start: ${err instanceof Error ? err.message : err}`)
    Deno.exit(1)
  }
  const log = createLogger(env, (line) => console.error(line))

  log('info', `caldav-mcp v${VERSION} starting...`)
  log('info', `CalDAV server: ${env.caldavUrl}`)

  // Initialize
  const client = createCalDavClient({
    serverUrl: env.caldavUrl,
    auth: { username: env.caldavUsername, password: env.caldavPassword },
    allowHttp: env.allowHttp,
  })
  const engine = new QueryEngine(client, engineOptions(env))
  log('info', `Time zone: ${engine.zone}`)

  const mcp = createMcpServer({
    name: 'caldav-mcp',
    version: VERSION,
    instructions: serverInstructions(engine.zone),
  })
  registerAllTools(mcp, engine, env.tools)
  if (env.tools !== 'all') log('info', `Tools: ${env.tools}`)

  // Determine transport
  const args = Deno.args
  const useHttp = args.includes('--http') || !!env.mcpBearerToken || !!env.oauth

  if (useHttp) {
    await startHttp(mcp, env, log)
  } else {
    await startStdio(mcp, log)
  }
}

type Log = (level: string, msg: string) => void

/**
 * Build the logger: drops lines below `LOG_LEVEL` and redacts the bearer token and the CalDAV
 * password from every line it writes, so no code path can log either by accident.
 */
export function createLogger(
  env: Pick<Env, 'logLevel' | 'mcpBearerToken' | 'caldavPassword' | 'oauth'>,
  write: (line: string) => void,
): Log {
  const levels = ['debug', 'info', 'warn', 'error']
  const secrets = [
    env.mcpBearerToken,
    env.caldavPassword,
    env.oauth?.ownerPasswordHash,
    env.oauth?.authPepper,
  ]
  return (level, msg) => {
    if (levels.indexOf(level) >= levels.indexOf(env.logLevel)) {
      write(formatLogLine(level, msg, secrets))
    }
  }
}

// ── stdio transport (default) ──
/** Serve newline-delimited JSON-RPC on stdin and stdout; logs go to stderr. Ends with stdin. */
async function startStdio(mcp: McpServer<undefined>, log: Log): Promise<void> {
  log('info', 'Ready — waiting for MCP messages on stdin')
  await serveMcpStdio(mcp, { readable: Deno.stdin.readable, writable: Deno.stdout.writable })
}

// ── HTTP transport (optional, for remote clients; needs a bearer token or OAuth) ──

/** Requests each client may make per minute. */
const RATE_LIMIT = 100
/** Requests without a right token each client may send per minute before they get 429. */
export const AUTH_FAILURE_LIMIT = 10
/**
 * Consent pages each client may open per minute. Each one may fetch the client's metadata document
 * and stores a pending consent, so it gets a tighter budget than other requests.
 */
export const CONSENT_PAGE_LIMIT = 10
/** Most clients the limiter tracks at once, so a flood of addresses cannot grow memory unbounded. */
const RATE_LIMIT_MAX_CLIENTS = 10_000
/** Largest `POST /mcp` body accepted. One JSON-RPC message is a few kilobytes at most. */
export const MAX_BODY_BYTES = 1024 * 1024

/**
 * Where the HTTP transport listens. Refuses to start without `MCP_BEARER_TOKEN` or OAuth, because
 * the server holds CalDAV credentials and an open port would hand them to anyone who can reach it.
 */
export function httpListenOptions(
  env: Pick<Env, 'host' | 'port' | 'mcpBearerToken' | 'oauth'>,
): { hostname: string; port: number; token: string | undefined } {
  if (!env.mcpBearerToken && !env.oauth) {
    throw new Error('MCP_BEARER_TOKEN or the OAuth env vars are required for HTTP mode')
  }
  return { hostname: env.host, port: env.port, token: env.mcpBearerToken }
}

async function startHttp(mcp: McpServer<undefined>, env: Env, log: Log): Promise<void> {
  const { hostname, port, token } = httpListenOptions(env)
  // Opened for the life of the process; a database that cannot be opened stops the start.
  const oauth = env.oauth ? (await openOAuth(env.oauth)).oauth : undefined
  log('info', `Starting HTTP transport on ${hostname}:${port}...`)
  if (oauth) log('info', `OAuth on for ${oauth.resource}; tokens kept in ${env.oauth?.kvPath}`)
  if (oauth && token && !env.allowBearerTokenWithOAuth) {
    log(
      'warn',
      'MCP_BEARER_TOKEN is refused: OAuth is on and ALLOW_BEARER_TOKEN_WITH_OAUTH is off',
    )
  }
  Deno.serve(
    { hostname, port },
    createHttpHandler(mcp, token, log, httpHandlerOptions(env, oauth)),
  )
  log('info', `HTTP server listening on ${hostname}:${port}`)
}

/** Options for {@link createHttpHandler}. */
export interface HttpHandlerOptions {
  trustedProxies?: readonly string[]
  oauth?: OAuth
  /** Accept the static token while `oauth` is set. Without it the static token is refused. */
  allowBearerTokenWithOAuth?: boolean
  /**
   * Origins a browser may call `/mcp` from. A request with any other `Origin` header gets `403`;
   * a request without one, like Claude's, is not affected.
   */
  allowedOrigins?: readonly string[]
}

/** The engine options the server runs with: the owner's time zone, when the environment names one. */
export function engineOptions(env: Pick<Env, 'timeZone'>): EngineOptions {
  return { zone: env.timeZone }
}

/** The handler options the HTTP transport runs with, taken from the environment. */
export function httpHandlerOptions(
  env: Pick<Env, 'trustedProxies' | 'allowBearerTokenWithOAuth' | 'oauth'>,
  oauth: OAuth | undefined,
): HttpHandlerOptions {
  return {
    trustedProxies: env.trustedProxies,
    oauth,
    allowBearerTokenWithOAuth: env.allowBearerTokenWithOAuth,
    // The server's own pages are the only browser origin it trusts; without PUBLIC_URL, none.
    allowedOrigins: env.oauth ? [env.oauth.publicUrl] : [],
  }
}

/** The part of `Deno.ServeHandlerInfo` the handler reads. */
interface PeerInfo {
  remoteAddr?: Deno.Addr
}

/**
 * Build the HTTP request handler. `/health` is open; `/mcp` needs the static token as
 * `Authorization: Bearer <token>`, a bare `Authorization: <token>` or `X-Api-Key: <token>`, or,
 * with `oauth`, an access token it issued. Tokens in the query string are refused: URLs end up in
 * proxy and access logs. Without `oauth`, a wrong token gets `401` with a `Bearer` challenge. With
 * `oauth`, a request without a valid token gets `401` with `WWW-Authenticate` pointing at the
 * protected resource metadata, and the OAuth routes are open. An authorized `/mcp` request goes to
 * `@spy4x/server/mcp`: 2026-07-28 statelessly, and the `initialize` handshake for older clients.
 *
 * With `oauth` the static token is refused unless `allowBearerTokenWithOAuth` is set. A refused
 * static token is checked as an OAuth token and gets the same `401` as any wrong token, so a client
 * cannot tell whether a static token is configured.
 *
 * Clients are rate limited per IP address: the peer address, or the first `X-Forwarded-For` hop
 * when the peer is one of `trustedProxies`. The token is compared first: a right one is always
 * served, and only a refused request counts. Each client gets `AUTH_FAILURE_LIMIT` refused
 * requests a minute, then `429` for the next refused ones; `RATE_LIMIT` authorized requests a
 * minute; and, separately, `RATE_LIMIT` requests to the open OAuth routes, of which at most
 * `CONSENT_PAGE_LIMIT` open a consent page.
 *
 * A request to `/mcp` with an `Origin` header outside `allowedOrigins` gets `403` before anything
 * else, so a web page the owner visits cannot use the server through their browser (DNS
 * rebinding, a local server). Clients that send no `Origin`, like Claude's, are not affected.
 */
export function createHttpHandler(
  mcp: McpServer<undefined>,
  token: string | undefined,
  log: Log,
  options: HttpHandlerOptions = {},
): (req: Request, info?: PeerInfo) => Promise<Response> {
  const oauth = options.oauth
  const staticTokenOn = !!token && (!oauth || options.allowBearerTokenWithOAuth === true)
  const verifier = staticTokenOn ? createTokenVerifier(token) : undefined
  const window = { windowMs: 60_000, maxBuckets: RATE_LIMIT_MAX_CLIENTS }
  const limiter = createMemoryRateLimiter({ ...window, limit: RATE_LIMIT })
  // The open OAuth routes get their own budget, so they never spend the authorized requests'.
  const openRoutes = createMemoryRateLimiter({ ...window, limit: RATE_LIMIT })
  // Counts refused requests only: a right token is served before this is looked at.
  const authFailures = createMemoryRateLimiter({ ...window, limit: AUTH_FAILURE_LIMIT })
  const consentPages = createMemoryRateLimiter({ ...window, limit: CONSENT_PAGE_LIMIT })
  const ipOptions = { trustedProxies: options.trustedProxies ?? [] }
  const allowedOrigins = new Set(options.allowedOrigins ?? [])
  const mcpHttp = createMcpHttpHandler(mcp, {
    allowedOrigins: [...allowedOrigins],
    maxBodyBytes: MAX_BODY_BYTES,
  })

  return async (req: Request, info?: PeerInfo): Promise<Response> => {
    const url = new URL(req.url)

    if (url.pathname === '/health') {
      return json({ status: 'ok', version: VERSION })
    }

    const origin = req.headers.get('origin')
    if (url.pathname === MCP_PATH && origin !== null && !allowedOrigins.has(origin)) {
      log('debug', `Refused ${req.method} ${url.pathname} from a browser origin it does not allow`)
      return json({ error: 'Forbidden origin' }, 403)
    }

    const addr = info?.remoteAddr
    const peer = addr && 'hostname' in addr ? addr.hostname : undefined
    const client = clientIpBucket(clientIp(req, peer, 'x-forwarded-for', ipOptions))

    if (oauth?.handles(url.pathname)) {
      const decision = openRoutes.check(client)
      if (!decision.allowed) return tooManyRequests(decision.retryAfterMs)
      // Opening a consent page may fetch a client document and stores a pending consent. Wrong
      // owner passwords on its submission are capped by the library, per client and in total.
      if (url.pathname === AUTHORIZE_PATH && req.method === 'GET') {
        const page = consentPages.check(client)
        if (!page.allowed) return tooManyRequests(page.retryAfterMs)
      }
      return await oauth.fetch(req, client)
    }

    // The token is compared first and a right one is always served, so a stranger who shares the
    // owner's address cannot lock the owner out. Only a refused request spends the budget.
    if (!(verifier && isAuthorized(req, verifier))) {
      const refused = oauth
        ? await oauth.authenticate(req)
        : json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': BEARER_CHALLENGE })
      if (refused) {
        // Never log what the client sent: a near-miss token is still a secret.
        log('debug', `Auth failed for ${req.method} ${url.pathname}`)
        const failure = authFailures.check(client)
        if (failure.allowed) return refused
        await refused.body?.cancel()
        return tooManyRequests(failure.retryAfterMs)
      }
    }

    const decision = limiter.check(client)
    if (!decision.allowed) return tooManyRequests(decision.retryAfterMs)

    if (url.pathname === MCP_PATH) return await mcpHttp(req)

    return json({ error: 'Not found' }, 404)
  }
}

function tooManyRequests(retryAfterMs: number): Response {
  const retryAfter = String(Math.max(1, Math.ceil(retryAfterMs / 1000)))
  return json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': retryAfter })
}

/** Check the `Authorization` header, then `X-Api-Key`, through the constant-time verifier. */
function isAuthorized(req: Request, verifier: ReturnType<typeof createTokenVerifier>): boolean {
  const candidates = [bearerTokenFromHeaders(req.headers), req.headers.get('X-Api-Key')]
  return candidates.some((candidate) => !!candidate && verifier.verifySync(candidate))
}

/** The challenge a `401` carries in bearer-token mode (RFC 6750); OAuth mode sends its own. */
export const BEARER_CHALLENGE = 'Bearer realm="caldav-mcp"'

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

// ── Entry ──
if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err)
    Deno.exit(1)
  })
}
