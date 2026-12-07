# How it works

How caldav-mcp is built and how the code is laid out. What it does for you is in the README, under "Why caldav-mcp".

## What it runs on

caldav-mcp is written on Deno and talks CalDAV through `@spy4x/caldav`, the CalDAV client in the shared `@spy4x/*` libraries. It runs in one of three ways:

- `deno run jsr:@spy4x/caldav-mcp@<version>`: no `npx` and no `node_modules`; Deno downloads the pinned packages on the first run and caches them.
- A single executable built with `deno compile` (`deno task compile`), which needs no Deno on the host.
- The Docker image `antonshubin/caldav-mcp`, which holds that executable.

## Architecture

```
┌──────────────┐    stdio/HTTP    ┌──────────────┐    PROPFIND/REPORT    ┌──────────┐
│  MCP Client   │ ◄────────────► │  caldav-mcp  │ ◄──────────────────► │  CalDAV  │
│  (Claude/     │   JSON-RPC 2.0  │   (Deno)     │    PUT/DELETE/MKCOL    │  Server  │
│   OpenCode/   │                 │              │                       │(Radicale)│
│   OpenWebUI)  │                 │              │                       │          │
└──────────────┘                  └──────────────┘                       └──────────┘
```

### Project Structure

```
caldav-mcp/
├── main.ts           # Entry: stdio + Streamable HTTP on @spy4x/server/mcp (MCP 2026-07-28,
│                     #   and the initialize handshake of 2025-11-25 down to 2024-11-05)
├── oauth.ts          # OAuth for remote connectors, on @spy4x/server/mcp-oauth
├── grants.ts         # `caldav-mcp grants`: list and revoke OAuth grants
├── env.ts            # Config from environment variables
├── caldav/
│   ├── query.ts      # Query engine on @spy4x/caldav + @spy4x/time/ical-tasks
│   ├── dates.ts      # Date text in tool arguments and answers
│   ├── types.ts      # Shapes the tools return
│   └── testing/      # In-memory Stalwart-shaped server and fixtures for tests
├── tools/
│   ├── calendars.ts  # list_calendars, make_calendar, delete_calendar
│   ├── todos.ts      # CRUD for VTODO
│   ├── events.ts     # CRUD for VEVENT
│   └── args.ts       # Argument checks; a bad argument is an isError result
├── Dockerfile        # Multistage → distroless
└── deno.jsonc
```

## Why Deno?

Deno runs TypeScript as it is, has `fetch()` and Web Crypto built in, comes with a standard library, and `deno compile` turns the server into one executable. Recent Node versions do much of this too; the shared `@spy4x/*` libraries this server is built on are published to JSR, Deno's registry.
