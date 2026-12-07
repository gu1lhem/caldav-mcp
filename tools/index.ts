// ── Tool definitions and registration ──

import type { QueryEngine } from '../caldav/query.ts'
import type { McpServer, McpToolDefinition } from '@spy4x/server/mcp'
import { registerCalendarTools } from './calendars.ts'
import { registerTodoTools } from './todos.ts'
import { registerEventTools } from './events.ts'

/** The MCP hints a client reads to decide when to ask the person before a call. */
export interface ToolAnnotations extends Record<string, unknown> {
  /** True when the tool changes nothing; `read-only` mode offers exactly these. */
  readOnlyHint: boolean
  /** True when a call can overwrite or remove what is already there. */
  destructiveHint?: boolean
  /** False when calling twice with the same arguments makes a second object. */
  idempotentHint?: boolean
}

/** A tool as `tools/list` shows it; every tool here must carry a title and its annotations. */
export interface ToolDefinition extends McpToolDefinition {
  title: string
  description: string
  annotations: ToolAnnotations
}

/** Hints of a tool that only reads. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true }

/**
 * The server `instructions` shown to the model at the handshake: how dates are read, the owner's
 * time zone, and how etags guard edits, which every tool relies on.
 */
export function serverInstructions(zone: string): string {
  return `Dates are YYYY-MM-DD for a whole day or an ISO 8601 date and time; a whole day or a ` +
    `time without an offset is read in the owner's time zone, ${zone}. ` +
    `To change or delete a task or event, pass the etag that query_* or get_* returned, exactly, ` +
    `quotes included; when it changed since then the call fails with code Conflict, so read the ` +
    `item again and retry. Pass null to clear a field in an update_* call.`
}

export type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>

/** Where a tool module registers its tools: the filter in front of the MCP server. */
export interface ToolRegistry {
  registerTool(definition: ToolDefinition, handler: ToolHandler): void
}

/**
 * Which tools the server offers, set by `CALDAV_MCP_TOOLS`. `all` offers every tool, `no-delete`
 * leaves out every `delete_*` tool, and `read-only` offers only the tools that change nothing.
 */
export const TOOL_MODES = ['all', 'no-delete', 'read-only'] as const
export type ToolMode = typeof TOOL_MODES[number]

/**
 * Whether `mode` offers `tool`. `read-only` keeps only a tool whose `readOnlyHint` is true, so
 * the mode and the hint clients see cannot disagree, and a new tool stays out until it says so.
 */
export function isToolOffered(tool: ToolDefinition, mode: ToolMode): boolean {
  switch (mode) {
    case 'all':
      return true
    case 'no-delete':
      return !tool.name.startsWith('delete_')
    case 'read-only':
      return tool.annotations.readOnlyHint === true
  }
}

/**
 * Register the tools `mode` offers. A tool it leaves out is never registered, so `tools/list`
 * does not show it and `tools/call` answers it as an unknown tool.
 */
export function registerAllTools(
  mcp: McpServer<undefined>,
  engine: QueryEngine,
  mode: ToolMode,
): void {
  const registry: ToolRegistry = {
    registerTool: (definition, handler) => {
      if (isToolOffered(definition, mode)) mcp.tool(definition, handler)
    },
  }
  registerCalendarTools(registry, engine)
  registerTodoTools(registry, engine)
  registerEventTools(registry, engine)
}
