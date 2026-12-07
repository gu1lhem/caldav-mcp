// ── Shapes the engine takes and the tools return ──
// Dates are text as `formatIcalDate` writes them; statuses are their iCalendar names.

import type { TodoPatch, TodoStatus } from '@spy4x/time/ical-tasks'

/** Filters of `QueryEngine.queryTodos`. */
export interface TodoQuery {
  calendarUrl?: string
  /** Only these calendars, skipping any that cannot hold tasks; exclusive with `calendarUrl`. */
  calendarUrls?: string[]
  status?: TodoStatus
  /** Case-insensitive, in summary and description. */
  text?: string
  /** Only tasks due before this instant. */
  dueBefore?: Date
  priority?: { min?: number; max?: number }
  /** Also list completed tasks. Implied by `status: Completed`. */
  includeCompleted?: boolean
  /** Full task details instead of the compact list. */
  detail?: boolean
  limit?: number
}

/** Filters of `QueryEngine.queryEvents`. */
export interface EventQuery {
  calendarUrl?: string
  /** Only these calendars, skipping any that cannot hold events; exclusive with `calendarUrl`. */
  calendarUrls?: string[]
  from?: Date
  to?: Date
  text?: string
  limit?: number
}

/** A change to a task: the library patch plus the fields this server handles itself. */
export interface TodoChange extends Omit<TodoPatch, 'status' | 'relatedTo' | 'completed'> {
  /** `Completed` completes like Tasks.org (a repeating task moves to its next date). */
  status?: TodoStatus | null
  /** UID of the parent task; `null` removes the parent link. Other links are kept. */
  parent?: string | null
}

/** What `QueryEngine.updateTodo` reports. */
export interface TodoUpdate extends WriteResult {
  /** `advanced`: a repeating task moved to its next date and is still open. */
  completion?: 'completed' | 'advanced'
  todo: TodoDetail
}

/** A failed engine call: a stable code for the model to branch on, and a message. */
export interface EngineError {
  /** A `CalDavErrorCode` name such as `Conflict` or `NotFound`, or one of the engine's own. */
  code: string
  message: string
}

/** `{ success, output, error }`, the shape every engine call returns. */
export type EngineResult<T> =
  | { success: true; output: T; error: null }
  | { success: false; output: null; error: EngineError }

export interface CalendarInfo {
  url: string
  displayName: string
  /** Component names it accepts, such as `VTODO`; empty means any. */
  components: string[]
  color?: string
  ctag?: string
  /** Present and true on a calendar subscription: an external feed, readable but read-only. */
  subscribed?: true
}

/** One task in a `query_todos` list. */
export interface TodoSummary {
  url: string
  etag: string | null
  summary?: string
  status?: string
  due?: string
  priority?: number
  /** Present and true when the task has a repeat rule. */
  repeats?: true
  calendar: string
}

/** Everything the tools show about one task. */
export interface TodoDetail {
  url: string
  etag: string | null
  calendarUrl: string
  uid?: string
  summary?: string
  description?: string
  status?: string
  priority?: number
  start?: string
  due?: string
  completed?: string
  percentComplete?: number
  categories: string[]
  /** The UID of the parent task (RELATED-TO without RELTYPE, or RELTYPE=PARENT). */
  parent?: string
  relatedTo: { uid: string; type: string }[]
  rrule?: string
  sortOrder?: number
  /** Reminders, read-only: action and trigger as written. */
  reminders: { action?: string; trigger?: string }[]
}

export interface TodoQueryResult {
  /** Tasks matching the filters, before `limit`. */
  total: number
  byStatus: Record<string, number>
  byPriority: { high: number; medium: number; low: number; none: number }
  overdue: number
  /** True when `todos` holds fewer than `total`. */
  truncated: boolean
  todos: (TodoSummary | TodoDetail)[]
  /** Objects whose iCalendar text could not be read, so they are not counted. */
  unreadable?: number
  /** Calendars that could not be read; the counts above leave them out. */
  failedCalendars?: { url: string; code: string; message: string }[]
}

export interface EventSummary {
  url: string
  etag: string | null
  summary?: string
  start?: string
  end?: string
  location?: string
  status?: string
  repeats?: true
  calendar: string
}

export interface EventDetail {
  url: string
  etag: string | null
  calendarUrl: string
  summary?: string
  start?: string
  end?: string
  location?: string
  status?: string
  repeats?: true
  uid?: string
  description?: string
  duration?: string
  categories: string[]
  rrule?: string
  reminders: { action?: string; trigger?: string }[]
  /** Only for a repeating event: the occurrences that differ from the series. */
  overrides?: { recurrenceId: string; start?: string; end?: string; summary?: string }[]
}

export interface EventQueryResult {
  total: number
  upcoming: number
  truncated: boolean
  events: EventSummary[]
  unreadable?: number
  failedCalendars?: { url: string; code: string; message: string }[]
}

/** The outcome of a write: where the object is and the etag to use for the next write. */
export interface WriteResult {
  url: string
  /** `null` when the server sent none and a re-read failed; call get_todo/get_event for it. */
  etag: string | null
}