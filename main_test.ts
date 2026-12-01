// ── HTTP transport tests ──

import {
  AUTH_FAILURE_LIMIT,
  BEARER_CHALLENGE,
  createHttpHandler,
  createLogger,
  engineOptions,
  httpHandlerOptions,
  httpListenOptions,
  MAX_BODY_BYTES,
  USAGE,
  VERSION,
} from './main.ts'
import { loadEnv } from './env.ts'
import { QueryEngine } from './caldav/query.ts'
import { registerAllTools } from './tools/index.ts'
import { createFakeCalDav, HOME, ORIGIN, PASSWORD, USER } from './caldav/testing/fake_caldav.ts'
import { setup as caldavSetup } from './caldav/testing/fixtures.ts'
import { createCalDavClient } from '@spy4x/caldav'
import { createEnvReader } from '@spy4x/server/config/env'
import { createMcpServer, type JsonRpcResponse } from '@spy4x/server/mcp'
import { assert, assertEquals, assertMatch, assertThrows } from '@std/assert'

const TOKEN = 'test-token-123'

function setup(options: { trustedProxies?: string[]; allowedOrigins?: string[] } = {}) {
  const logs: string[] = []
  const mcp = createMcpServer({ name: 'test', version: '0.0.0' })
  registerAllTools(mcp, caldavSetup().engine, 'all')
  const handler = createHttpHandler(
    mcp,
    TOKEN,
    (level, msg) => logs.push(`${level} ${msg}`),
    options,
  )
  return { handler, logs }
}

function post(body: unknown, headers: Record<string, string>, path = '/mcp'): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

const PING = { jsonrpc: '2.0', id: 1, method: 'ping' }

Deno.test('HTTP mode refuses to start without MCP_BEARER_TOKEN', () => {
  assertThrows(
    () => httpListenOptions({ host: '127.0.0.1', port: 3000 }),
    Error,
    'MCP_BEARER_TOKEN',
  )
})

Deno.test('HTTP mode starts with OAuth alone, without MCP_BEARER_TOKEN', () => {
  const oauth = {
    publicUrl: 'https://mcp.example.com',
    ownerPasswordHash: 'h',
    authPepper: 'p',
    kvPath: '/data/oauth.kv',
  }
  assertEquals(httpListenOptions({ host: '127.0.0.1', port: 3000, oauth }), {
    hostname: '127.0.0.1',
    port: 3000,
    token: undefined,
  })
})

Deno.test('the HTTP transport passes ALLOW_BEARER_TOKEN_WITH_OAUTH to the handler, refusing when unset', () => {
  const allowed = (value: string | undefined) => {
    const env = loadEnv(createEnvReader({
      CALDAV_URL: 'https://cal.example.com',
      CALDAV_USERNAME: 'user',
      CALDAV_PASSWORD: 'pass',
      ALLOW_BEARER_TOKEN_WITH_OAUTH: value,
    }))
    return httpHandlerOptions(env, undefined).allowBearerTokenWithOAuth
  }
  assertEquals(allowed(undefined), false)
  assertEquals(allowed('false'), false)
  assertEquals(allowed('true'), true)
})

Deno.test('the HTTP transport allows browser calls only from PUBLIC_URL, and none without it', () => {
  const origins = (vars: Record<string, string>) => {
    const env = loadEnv(createEnvReader({
      CALDAV_URL: 'https://cal.example.com',
      CALDAV_USERNAME: 'user',
      CALDAV_PASSWORD: 'pass',
      ...vars,
    }))
    return httpHandlerOptions(env, undefined).allowedOrigins
  }
  assertEquals(origins({}), [])
  assertEquals(
    origins({
      PUBLIC_URL: 'https://mcp.example.com/',
      OWNER_PASSWORD_HASH: `pbkdf2-sha256$600000$${'0'.repeat(32)}$${'0'.repeat(64)}`,
      AUTH_PEPPER: 'p'.repeat(32),
    }),
    ['https://mcp.example.com'],
  )
})

Deno.test('a browser request to /mcp from an origin it does not allow gets 403, even with the right token', async () => {
  const { handler } = setup({ allowedOrigins: ['https://mcp.example.com'] })
  for (const origin of ['https://evil.example', 'null', 'https://mcp.example.com.evil.example']) {
    const res = await handler(post(PING, { 'Authorization': `Bearer ${TOKEN}`, 'Origin': origin }))
    assertEquals(res.status, 403, origin)
    await res.body?.cancel()
  }
})

Deno.test('a request to /mcp without an Origin header, or from an allowed one, is served', async () => {
  const { handler } = setup({ allowedOrigins: ['https://mcp.example.com'] })
  const variants: Record<string, string>[] = [{}, { 'Origin': 'https://mcp.example.com' }]
  for (const extra of variants) {
    const res = await handler(post(PING, { 'Authorization': `Bearer ${TOKEN}`, ...extra }))
    assertEquals(res.status, 200, JSON.stringify(extra))
    await res.body?.cancel()
  }
})

Deno.test('HTTP mode listens on the configured host and port', () => {
  assertEquals(httpListenOptions({ host: '127.0.0.1', port: 3001, mcpBearerToken: TOKEN }), {
    hostname: '127.0.0.1',
    port: 3001,
    token: TOKEN,
  })
})

Deno.test('a token in the api_key query parameter is refused', async () => {
  const { handler } = setup()
  const res = await handler(post(PING, {}, `/mcp?api_key=${TOKEN}`))
  assertEquals(res.status, 401)
  await res.body?.cancel()
})

Deno.test('a failed login never logs the token the client sent', async () => {
  const { handler, logs } = setup()
  const sent = 'near-miss-secret'
  const res = await handler(
    post(PING, { 'Authorization': `Bearer ${sent}`, 'X-Api-Key': sent }, `/mcp?api_key=${sent}`),
  )
  await res.body?.cancel()
  assertEquals(res.status, 401)
  assertEquals(logs.length > 0, true)
  assertEquals(logs.some((line) => line.includes(sent)), false)
})

// OAuth off: the static token is the only way in and needs no ALLOW_BEARER_TOKEN_WITH_OAUTH.
Deno.test('without OAuth the token is accepted as a Bearer header, a bare Authorization header or an X-Api-Key header', async () => {
  const { handler } = setup()
  const variants: Record<string, string>[] = [
    { 'Authorization': `Bearer ${TOKEN}` },
    { 'Authorization': TOKEN },
    { 'X-Api-Key': TOKEN },
  ]
  for (const headers of variants) {
    const res = await handler(post(PING, headers))
    assertEquals(res.status, 200)
    assertEquals(await res.json(), { jsonrpc: '2.0', id: 1, result: {} })
  }
})

Deno.test('a posted notification gets 202 with no body', async () => {
  const { handler } = setup()
  const res = await handler(
    post({ jsonrpc: '2.0', method: 'notifications/initialized' }, {
      'Authorization': `Bearer ${TOKEN}`,
    }),
  )
  assertEquals(res.status, 202)
  assertEquals(await res.text(), '')
})

Deno.test('GET /mcp is not offered', async () => {
  const { handler } = setup()
  const res = await handler(
    new Request('http://localhost/mcp', { headers: { 'Authorization': `Bearer ${TOKEN}` } }),
  )
  await res.body?.cancel()
  assertEquals(res.status, 405)
})

const AUTH = { 'Authorization': `Bearer ${TOKEN}` }

function peer(hostname: string) {
  return { remoteAddr: { transport: 'tcp' as const, hostname, port: 40000 } }
}

/** Send `count` authorized pings and return the last status. */
async function burst(
  handler: ReturnType<typeof setup>['handler'],
  count: number,
  headers: () => Record<string, string>,
  from = peer('192.0.2.1'),
): Promise<Response> {
  let res: Response | undefined
  for (let i = 0; i < count; i++) {
    await res?.body?.cancel()
    res = await handler(post(PING, { ...AUTH, ...headers() }), from)
  }
  return res!
}

Deno.test('the 101st request in a minute from one client gets 429 with Retry-After', async () => {
  const { handler } = setup()
  const last = await burst(handler, 100, () => ({}))
  assertEquals(last.status, 200)
  await last.body?.cancel()
  const over = await handler(post(PING, AUTH), peer('192.0.2.1'))
  await over.body?.cancel()
  assertEquals(over.status, 429)
  assertEquals(Number(over.headers.get('Retry-After')) > 0, true)
  const other = await handler(post(PING, AUTH), peer('192.0.2.2'))
  await other.body?.cancel()
  assertEquals(other.status, 200)
})

Deno.test('a forged X-Forwarded-For does not escape the limit from a peer that is not a trusted proxy', async () => {
  for (const trustedProxies of [[], ['10.0.0.0/8']]) {
    const { handler } = setup({ trustedProxies })
    let n = 0
    const res = await burst(handler, 101, () => ({ 'X-Forwarded-For': `198.51.100.${n++ % 250}` }))
    await res.body?.cancel()
    assertEquals(res.status, 429)
  }
})

Deno.test('behind a trusted proxy each X-Forwarded-For client gets its own budget', async () => {
  const { handler } = setup({ trustedProxies: ['10.0.0.0/8'] })
  const proxy = peer('10.0.0.1')
  const first = await burst(handler, 101, () => ({ 'X-Forwarded-For': '198.51.100.1' }), proxy)
  await first.body?.cancel()
  assertEquals(first.status, 429)
  const second = await handler(post(PING, { ...AUTH, 'X-Forwarded-For': '198.51.100.2' }), proxy)
  await second.body?.cancel()
  assertEquals(second.status, 200)
})

Deno.test('a POST /mcp body over the size cap gets 413', async () => {
  const { handler } = setup()
  const res = await handler(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: AUTH,
      body: 'x'.repeat(MAX_BODY_BYTES + 1),
    }),
  )
  await res.body?.cancel()
  assertEquals(res.status, 413)
})

Deno.test('log lines never contain the bearer token or the CalDAV password', () => {
  const lines: string[] = []
  const log = createLogger(
    { logLevel: 'debug', mcpBearerToken: TOKEN, caldavPassword: 'caldav-secret' },
    (line) => lines.push(line),
  )
  log('error', `request failed: Authorization: Bearer ${TOKEN}, password caldav-secret`)
  assertEquals(lines.length, 1)
  assertEquals(lines[0]!.includes(TOKEN), false)
  assertEquals(lines[0]!.includes('caldav-secret'), false)
  assertEquals(lines[0]!.startsWith('[ERROR] request failed'), true)
})

Deno.test('log lines never contain the owner password hash or the pepper', () => {
  const lines: string[] = []
  const oauth = {
    publicUrl: 'https://mcp.example.com',
    ownerPasswordHash: 'hash-secret-value',
    authPepper: 'pepper-secret-value',
    kvPath: '/data/oauth.kv',
  }
  const log = createLogger(
    { logLevel: 'debug', caldavPassword: 'caldav-secret', oauth },
    (line) => lines.push(line),
  )
  log('error', 'config dump: hash-secret-value pepper-secret-value')
  assertEquals(lines.length, 1)
  assertEquals(lines[0]!.includes('hash-secret-value'), false)
  assertEquals(lines[0]!.includes('pepper-secret-value'), false)
})

Deno.test('a three-character CalDAV password is still redacted from log lines', () => {
  const lines: string[] = []
  const log = createLogger({ logLevel: 'debug', caldavPassword: 'Zq7' }, (line) => lines.push(line))
  log('error', 'CalDAV login failed with password Zq7')
  assertEquals(lines, ['[ERROR] CalDAV login failed with password <REDACTED:TOKEN>'])
})

Deno.test('log lines below LOG_LEVEL are dropped', () => {
  const lines: string[] = []
  const log = createLogger({ logLevel: 'warn', caldavPassword: 'p' }, (line) => lines.push(line))
  log('info', 'quiet')
  log('warn', 'loud')
  assertEquals(lines, ['[WARN] loud'])
})

/** Send `count` requests with a wrong token from one address and return the last response. */
async function wrongTokens(
  handler: ReturnType<typeof setup>['handler'],
  count: number,
): Promise<Response> {
  let res: Response | undefined
  for (let i = 0; i < count; i++) {
    await res?.body?.cancel()
    res = await handler(post(PING, { 'Authorization': 'Bearer wrong' }), peer('192.0.2.9'))
  }
  return res!
}

Deno.test('the 11th wrong token in a minute from one address gets 429, the right token from it still 200', async () => {
  const { handler } = setup()
  const last = await wrongTokens(handler, AUTH_FAILURE_LIMIT)
  await last.body?.cancel()
  assertEquals(last.status, 401)
  const over = await wrongTokens(handler, 1)
  await over.body?.cancel()
  assertEquals(over.status, 429)
  assertEquals(Number(over.headers.get('Retry-After')) > 0, true)
  const right = await handler(post(PING, AUTH), peer('192.0.2.9'))
  await right.body?.cancel()
  assertEquals(right.status, 200)
})

Deno.test('ten requests without a token from one address do not lock out the right token from it', async () => {
  const { handler } = setup()
  for (let i = 0; i < AUTH_FAILURE_LIMIT; i++) {
    const res = await handler(post(PING, {}), peer('192.0.2.9'))
    await res.body?.cancel()
    assertEquals(res.status, 401)
  }
  const right = await handler(post(PING, AUTH), peer('192.0.2.9'))
  await right.body?.cancel()
  assertEquals(right.status, 200)
})

Deno.test('right tokens do not count toward the wrong-token limit', async () => {
  const { handler } = setup()
  const ok = await burst(handler, AUTH_FAILURE_LIMIT * 2, () => ({}), peer('192.0.2.9'))
  await ok.body?.cancel()
  assertEquals(ok.status, 200)
  const wrong = await wrongTokens(handler, 1)
  await wrong.body?.cancel()
  assertEquals(wrong.status, 401)
})

Deno.test('40 parallel requests with the right token from one address get no 429', async () => {
  const { handler } = setup()
  const responses = await Promise.all(
    Array.from({ length: 40 }, () => handler(post(PING, AUTH), peer('192.0.2.9'))),
  )
  const statuses = await Promise.all(responses.map(async (res) => {
    await res.body?.cancel()
    return res.status
  }))
  assertEquals(statuses.filter((status) => status === 429).length, 0)
})

Deno.test('VERSION matches the version in deno.jsonc', async () => {
  const config = await Deno.readTextFile(new URL('./deno.jsonc', import.meta.url))
  const match = config.match(/^\s*"version":\s*"([^"]+)"/m)
  assertEquals(VERSION, match?.[1])
})

// ── Streamable HTTP ──

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '1' },
  },
}

const MODERN = '2026-07-28'
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'

/** A 2026-07-28 request: the revision in `_meta` and the headers that must match the body. */
function modern(
  id: number,
  method: string,
  params: Record<string, unknown> = {},
  version = MODERN,
) {
  const body = {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: { [META_VERSION]: version, 'io.modelcontextprotocol/clientCapabilities': {} },
    },
  }
  const headers: Record<string, string> = {
    ...AUTH,
    'MCP-Protocol-Version': version,
    'Mcp-Method': method,
  }
  if (typeof params.name === 'string') headers['Mcp-Name'] = params.name
  return post(body, headers)
}

Deno.test('a 2026-07-28 request with no handshake gets tools/list and a tools/call answered over HTTP', async () => {
  const { handler } = setup()
  const list = await handler(modern(1, 'tools/list'))
  assertEquals(list.status, 200)
  const listed = (await list.json()).result
  assertEquals(listed.resultType, 'complete')
  assert(listed.tools.some((t: { name: string }) => t.name === 'list_calendars'))
  const call = await handler(modern(2, 'tools/call', { name: 'list_calendars', arguments: {} }))
  assertEquals(call.status, 200)
  const result = (await call.json()).result
  assertEquals([result.resultType, result.isError], ['complete', undefined])
  assertMatch(result.content[0].text, /Inbox/)
})

Deno.test('server/discover lists 2026-07-28 first and names the server, and an unknown version gets -32022 with the supported list', async () => {
  const { handler } = setup()
  const discover = await handler(modern(1, 'server/discover'))
  assertEquals(discover.status, 200)
  const found = (await discover.json()).result
  assertEquals(found.supportedVersions[0], MODERN)
  assertEquals(found._meta['io.modelcontextprotocol/serverInfo'].name, 'test')
  const unknown = await handler(modern(2, 'tools/list', {}, '2099-01-01'))
  assertEquals(unknown.status, 400)
  const { error } = await unknown.json()
  assertEquals(error.code, -32022)
  assertEquals(error.data.supported[0], MODERN)
  assertEquals(error.data.requested, '2099-01-01')
})

Deno.test('a client that sends initialize with 2025-06-18 or 2025-11-25 gets that version and then its tools', async () => {
  const { handler } = setup()
  for (const version of ['2025-06-18', '2025-11-25']) {
    const init = await handler(
      post({ ...INITIALIZE, params: { ...INITIALIZE.params, protocolVersion: version } }, AUTH),
    )
    assertEquals((await init.json()).result.protocolVersion, version)
    const headers = { ...AUTH, 'MCP-Protocol-Version': version }
    const list = await handler(post({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, headers))
    assertEquals(list.status, 200)
    const tools = (await list.json()).result.tools
    assert(tools.some((t: { name: string }) => t.name === 'list_calendars'), version)
  }
})

Deno.test('a wrong token in bearer-token mode gets 401 with a Bearer challenge', async () => {
  const { handler } = setup()
  const res = await handler(post(PING, { 'Authorization': 'Bearer wrong' }))
  await res.body?.cancel()
  assertEquals(res.status, 401)
  assertEquals(res.headers.get('WWW-Authenticate'), BEARER_CHALLENGE)
})

Deno.test('a posted batch gets a JSON array of the answers to its requests', async () => {
  const { handler } = setup()
  const res = await handler(
    post([PING, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...PING, id: 2 }], AUTH),
  )
  assertEquals(res.status, 200)
  assertEquals(res.headers.get('Content-Type'), 'application/json')
  assertEquals(await res.json(), [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 2, result: {} },
  ])
})

Deno.test('a batch under 2025-06-18, which removed batches, is refused', async () => {
  const { handler } = setup()
  const res = await handler(post([PING, PING], { ...AUTH, 'MCP-Protocol-Version': '2025-06-18' }))
  assertEquals((await res.json()).error.code, -32600)
})

Deno.test('a posted batch of notifications only gets 202 with no body', async () => {
  const { handler } = setup()
  const note = { jsonrpc: '2.0', method: 'notifications/initialized' }
  const res = await handler(post([note, note], AUTH))
  assertEquals(res.status, 202)
  assertEquals(await res.text(), '')
})

Deno.test('an unsupported MCP-Protocol-Version header gets 400', async () => {
  const { handler } = setup()
  const bad = await handler(post(PING, { ...AUTH, 'MCP-Protocol-Version': '1999-01-01' }))
  await bad.body?.cancel()
  assertEquals(bad.status, 400)
  const good = await handler(post(PING, { ...AUTH, 'MCP-Protocol-Version': '2025-06-18' }))
  await good.body?.cancel()
  assertEquals(good.status, 200)
})

const task = (uid: string, due: string) =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VTODO',
    'DTSTAMP:20261001T080000Z',
    `UID:${uid}`,
    `SUMMARY:${uid}`,
    `DUE${due}`,
    'END:VTODO',
    'END:VCALENDAR',
  ].join('\r\n') + '\r\n'

/**
 * Calls `query_todos` on a server built the way `main` builds it from `CALDAV_MCP_TIME_ZONE`, with
 * the process running in `hostZone`. Returns the overdue count and the summaries listed.
 */
async function queryTodosUnder(
  hostZone: string,
  ownerZone: string,
  now: string,
  dues: Record<string, string>,
  args: Record<string, unknown>,
): Promise<{ overdue: unknown; listed: string[] }> {
  const before = Deno.env.get('TZ')
  Deno.env.set('TZ', hostZone)
  try {
    // Guards the test itself: if the runtime ignored TZ, both host zones would be the same one.
    assertEquals(Intl.DateTimeFormat().resolvedOptions().timeZone, hostZone)
    const tasks = `${HOME}tasks/`
    const fake = createFakeCalDav(
      { [tasks]: { displayName: 'Inbox', components: ['VTODO'] } },
      Object.fromEntries(
        Object.entries(dues).map((
          [uid, due],
        ) => [`${tasks}${uid}.ics`, { etag: `"${uid}"`, data: task(uid, due) }]),
      ),
    )
    const client = createCalDavClient({
      serverUrl: `${ORIGIN}/dav/`,
      auth: { username: USER, password: PASSWORD },
      fetch: (input, init) => fake.fetch(input, init),
    })
    const env = loadEnv(createEnvReader({
      CALDAV_URL: 'https://cal.example.com',
      CALDAV_USERNAME: 'user',
      CALDAV_PASSWORD: 'pass',
      CALDAV_MCP_TIME_ZONE: ownerZone,
    }))
    const engine = new QueryEngine(client, { ...engineOptions(env), now: () => new Date(now) })
    const mcp = createMcpServer({ name: 'test', version: '0.0.0' })
    registerAllTools(mcp, engine, 'all')
    const response = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'query_todos', arguments: args },
    }) as JsonRpcResponse
    const result = response!.result as { content: { text: string }[] }
    const body = JSON.parse(result.content[0]!.text) as {
      overdue: unknown
      todos: { summary: string }[]
    }
    return { overdue: body.overdue, listed: body.todos.map((todo) => todo.summary).sort() }
  } finally {
    if (before === undefined) Deno.env.delete('TZ')
    else Deno.env.set('TZ', before)
  }
}

const HOST_ZONES = ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']

// 10:00 UTC is 17:00 in Bangkok: the floating noon has passed there, the floating 20:00 has not.
const TIMED = {
  noon: ':20261011T120000',
  evening: ':20261011T200000',
  fixed: ':20261011T120000Z',
}

Deno.test('with CALDAV_MCP_TIME_ZONE set, overdue counts floating due times in that zone under any host zone', async () => {
  for (const host of HOST_ZONES) {
    const result = await queryTodosUnder(host, 'Asia/Bangkok', '2026-10-11T10:00:00Z', TIMED, {})
    assertEquals(result.overdue, 1, `host zone ${host}`)
  }
})

Deno.test('with CALDAV_MCP_TIME_ZONE set, a UTC dueBefore picks the same floating tasks under any host zone', async () => {
  for (const host of HOST_ZONES) {
    const result = await queryTodosUnder(host, 'Asia/Bangkok', '2026-10-11T10:00:00Z', TIMED, {
      dueBefore: '2026-10-11T09:00:00Z',
    })
    assertEquals(result.listed, ['noon'], `host zone ${host}`)
  }
})

Deno.test('with CALDAV_MCP_TIME_ZONE set, a floating dueBefore is read in that zone under any host zone', async () => {
  for (const host of HOST_ZONES) {
    // 18:00 in Bangkok is 11:00 UTC: before the task fixed at 12:00 UTC.
    const result = await queryTodosUnder(host, 'Asia/Bangkok', '2026-10-11T10:00:00Z', TIMED, {
      dueBefore: '2026-10-11T18:00:00',
    })
    assertEquals(result.listed, ['noon'], `host zone ${host}`)
  }
})

Deno.test('with CALDAV_MCP_TIME_ZONE set, a whole-day task is overdue once its day ends in that zone under any host zone', async () => {
  // 18:00 UTC on the 11th is 01:00 on the 12th in Bangkok, and still the 11th in UTC.
  for (const host of HOST_ZONES) {
    const result = await queryTodosUnder(
      host,
      'Asia/Bangkok',
      '2026-10-11T18:00:00Z',
      { allDay: ';VALUE=DATE:20261011' },
      {},
    )
    assertEquals(result.overdue, 1, `host zone ${host}`)
  }
})

// ── stdio, end to end ──

/**
 * Serve the fake CalDAV server on a local port, so a `main.ts` child process can reach it. Requests
 * are passed on as if sent to the fake's own origin.
 */
function serveFakeCalDav(): Deno.HttpServer<Deno.NetAddr> {
  const { fake } = caldavSetup()
  return Deno.serve({ hostname: '127.0.0.1', port: 0, onListen: () => {} }, async (req) => {
    const url = new URL(req.url)
    const body = req.body ? await req.arrayBuffer() : undefined
    return await fake.fetch(`${ORIGIN}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body,
    })
  })
}

Deno.test('the stdio entry point answers each message on its own line, a last line without a newline included', async () => {
  const caldav = serveFakeCalDav()
  try {
    const pass = (name: string) => Deno.env.get(name) ?? ''
    const child = new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--unstable-kv', new URL('./main.ts', import.meta.url).pathname],
      clearEnv: true,
      env: {
        PATH: pass('PATH'),
        HOME: pass('HOME'),
        DENO_DIR: pass('DENO_DIR'),
        // An http: address the client refuses unless main.ts passes CALDAV_ALLOW_HTTP on to it,
        // so this test also guards that pass-through.
        CALDAV_URL: `http://127.0.0.1:${caldav.addr.port}/dav/`,
        CALDAV_ALLOW_HTTP: 'true',
        CALDAV_USERNAME: USER,
        CALDAV_PASSWORD: PASSWORD,
      },
      stdin: 'piped',
      stdout: 'piped',
      stderr: 'piped',
      signal: AbortSignal.timeout(60_000),
    }).spawn()
    const meta = {
      [META_VERSION]: MODERN,
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: meta } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_calendars', arguments: {}, _meta: meta },
      },
      { ...INITIALIZE, id: 3 },
    ].map((message) => JSON.stringify(message))
    const writer = child.stdin.getWriter()
    // No newline after the last message: it must still be answered once stdin ends.
    await writer.write(new TextEncoder().encode(lines.join('\n')))
    await writer.close()
    const { code, stdout, stderr } = await child.output()
    const out = new TextDecoder().decode(stdout)
    assertEquals(code, 0, new TextDecoder().decode(stderr))
    assert(out.endsWith('\n'), out)
    const answers = out.trimEnd().split('\n').map((line) => JSON.parse(line))
    const byId = new Map(answers.map((answer) => [answer.id, answer.result]))
    assertEquals(answers.length, 3)
    assert(byId.get(1).tools.some((t: { name: string }) => t.name === 'list_calendars'))
    assertMatch(byId.get(2).content[0].text, /Inbox/)
    assertEquals(byId.get(3).protocolVersion, '2025-06-18')
  } finally {
    await caldav.shutdown()
  }
})

Deno.test('--help and -h print the usage and exit 0, without any CalDAV setting', async () => {
  const pass = (name: string) => Deno.env.get(name) ?? ''
  for (const flag of ['--help', '-h']) {
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--unstable-kv', new URL('./main.ts', import.meta.url).pathname, flag],
      clearEnv: true,
      env: { PATH: pass('PATH'), HOME: pass('HOME'), DENO_DIR: pass('DENO_DIR') },
      stdin: 'null',
      signal: AbortSignal.timeout(60_000),
    }).output()
    const text = new TextDecoder()
    assertEquals(code, 0, `${flag}: ${text.decode(stderr)}`)
    assertEquals(text.decode(stdout).trim(), USAGE)
  }
})

Deno.test('a refused setting stops startup with exit 1 and one line naming it, a padded http: CALDAV_URL included', async () => {
  const pass = (name: string) => Deno.env.get(name) ?? ''
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', '--unstable-kv', new URL('./main.ts', import.meta.url).pathname],
    clearEnv: true,
    env: {
      PATH: pass('PATH'),
      HOME: pass('HOME'),
      DENO_DIR: pass('DENO_DIR'),
      CALDAV_URL: ' http://radicale:5232',
      CALDAV_USERNAME: USER,
      CALDAV_PASSWORD: PASSWORD,
    },
    stdin: 'null',
    signal: AbortSignal.timeout(60_000),
  }).output()
  const text = new TextDecoder()
  const lines = text.decode(stderr).trimEnd().split('\n')
  assertEquals(code, 1, lines.join('\n'))
  assertEquals(lines.length, 1, lines.join('\n'))
  assertMatch(lines[0]!, /^caldav-mcp cannot start: CALDAV_URL is an http: address/)
  assertEquals(text.decode(stdout), '')
})
