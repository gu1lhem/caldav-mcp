// ── Calendar engine ──
// Tasks and events over `@spy4x/caldav` (protocol) and `@spy4x/time/ical-tasks` (lossless
// iCalendar edits). Edits re-read the object, patch only the changed properties and write it back
// with the caller's etag, so a change made elsewhere is never overwritten. Which URLs a call may
// reach is in access.ts; the JSON the model reads is shaped in present.ts.

import type { CalDavClient } from '@spy4x/caldav'
import { uuidV7 } from '@spy4x/platform/universal/uuid'
import {
  getProperty,
  type IcalComponent,
  IcalDateKind,
  type IcalDateValue,
  serializeIcal,
  setProperty,
} from '@spy4x/time/ical'
import {
  type CalendarEvent,
  completeTodo,
  CompleteTodoKind,
  type EventPatch,
  newEvent,
  newTodo,
  patchEvent,
  patchTodo,
  readEvent,
  readTodo,
  reopenTodo,
  type Todo,
  type TodoPatch,
  TodoStatus,
} from '@spy4x/time/ical-tasks'
import { addDays } from '@spy4x/time/tz'
import { CalendarAccess } from './access.ts'
import { dueInstant, formatIcalDate, startInstant } from './dates.ts'
import type { OccurrenceEdit, OccurrencePatch, OverrideSummary } from './occurrence.ts'
import { masterEvent, overrideSummaries, writeOverride } from './occurrence.ts'
import {
  calendarInfo,
  compact,
  eventDetail,
  eventSummary,
  TODO_STATUS_NAMES,
  todoDetail,
  todoSummary,
} from './present.ts'
import { caldavFail, CONFLICT_HINT, fail, icalFail, ok } from './result.ts'
import type {
  CalendarInfo,
  EngineResult,
  EventDetail,
  EventQuery,
  EventQueryResult,
  TodoChange,
  TodoDetail,
  TodoQuery,
  TodoQueryResult,
  TodoUpdate,
  WriteResult,
} from './types.ts'

export const PRODID = '-//spy4x//caldav-mcp//EN'
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200

/** Inputs the engine would otherwise take from the machine, injectable for tests. */
export interface EngineOptions {
  /** The clock for DTSTAMP, LAST-MODIFIED, COMPLETED and "overdue". Default: `new Date()`. */
  now?: () => Date
  /** IANA zone that date-only and floating values are read in. Default: the host's zone. */
  zone?: string
  /** UID generator for new tasks and events. Default: a UUID version 7. */
  uid?: () => string
}

/**
 * Each library call (reopen, patch, complete) raises SEQUENCE by one, but one tool call is one
 * change: cap the task's SEQUENCE at one above where it started.
 */
function oneSequenceStep(root: IcalComponent, before: number | undefined): void {
  const once = (before !== undefined && before > 0 ? before : 0) + 1
  const master = root.components.find((c) =>
    c.name === 'VTODO' && getProperty(c, 'RECURRENCE-ID') === undefined
  )
  const now = master && Number(getProperty(master, 'SEQUENCE')?.value)
  if (master && now !== undefined && now > once) setProperty(master, 'SEQUENCE', String(once))
}

/** What an item URL holds: a task or an event. */
export type ItemKind = 'VTODO' | 'VEVENT'

/** The refusal of a write without an etag, naming the tool that returns one. */
function etagRequired<T>(kind: ItemKind): EngineResult<T> {
  const tool = kind === 'VTODO' ? 'get_todo' : 'get_event'
  return fail('InvalidArgument', `etag is required: pass the one ${tool} returned`)
}

/**
 * Refuse an event whose end is not after its start. A value whose instant cannot be resolved
 * (an unknown TZID) is not compared.
 */
function endAfterStart<T>(
  start: IcalDateValue | undefined,
  end: IcalDateValue | undefined,
  zone: string,
): EngineResult<T> | undefined {
  const from = start && startInstant(start, zone)
  const to = end && startInstant(end, zone)
  if (!from || !to || to > from) return undefined
  return fail(
    'InvalidArgument',
    `end (${formatIcalDate(end!)}) must be after start (${formatIcalDate(start!)}); ` +
      `a whole-day end is exclusive, so a one-day event on 2026-10-20 ends 2026-10-21`,
  )
}

/**
 * Refuse a task that starts after it is due. A whole-day due date lasts to the end of that day,
 * so a start on the due day is fine. A value whose instant cannot be resolved is not compared.
 */
function startNotAfterDue<T>(
  start: IcalDateValue | null | undefined,
  due: IcalDateValue | null | undefined,
  zone: string,
): EngineResult<T> | undefined {
  const from = start && startInstant(start, zone)
  const to = due && dueInstant(due, zone)
  if (!from || !to) return undefined
  if (due!.kind === IcalDateKind.Date ? from < to : from <= to) return undefined
  return fail(
    'InvalidArgument',
    `start (${formatIcalDate(start!)}) must not be after due (${formatIcalDate(due!)})`,
  )
}

function isOpen(todo: Todo): boolean {
  return todo.status !== TodoStatus.Completed && todo.status !== TodoStatus.Cancelled &&
    todo.completed === undefined
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

/**
 * Tasks, events and calendars of one CalDAV account. Every method returns
 * `{ success, output, error }` and never throws for a server failure.
 */
export class QueryEngine {
  readonly #client: CalDavClient
  readonly #access: CalendarAccess
  readonly #now: () => Date
  readonly #zone: string
  readonly #uid: () => string

  constructor(client: CalDavClient, options: EngineOptions = {}) {
    this.#client = client
    this.#now = options.now ?? (() => new Date())
    this.#zone = options.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    this.#uid = options.uid ?? uuidV7
    this.#access = new CalendarAccess(client, this.#zone)
  }

  /** The IANA zone that date-only and floating values are read in. */
  get zone(): string {
    return this.#zone
  }

  /** Every calendar of the account. */
  async listCalendars(): Promise<EngineResult<CalendarInfo[]>> {
    const calendars = await this.#access.calendars()
    if (!calendars.success) return calendars
    return ok(calendars.output.map(calendarInfo))
  }

  /** Tasks across all calendars (or one), with counts. Compact unless `detail` is set. */
  async queryTodos(query: TodoQuery): Promise<EngineResult<TodoQueryResult>> {
    const targets = await this.#access.targets(query, 'VTODO')
    if (!targets.success) return targets
    // A closed task (COMPLETED or CANCELLED) can carry a COMPLETED date, which the server-side
    // "open only" filter drops, so asking for either status lists closed tasks too.
    const includeCompleted = query.includeCompleted === true ||
      query.status === TodoStatus.Completed || query.status === TodoStatus.Cancelled
    const gathered = await this.#access.gather(
      targets.output,
      'VTODO',
      { includeCompleted },
      readTodo,
    )
    if (gathered.failed.length > 0 && gathered.failed.length === targets.output.length) {
      const first = gathered.failed[0]!
      return fail(first.code, `${first.url}: ${first.message}`)
    }

    const now = this.#now()
    const needle = query.text?.toLowerCase()
    const min = query.priority?.min ?? 1
    const max = query.priority?.max ?? 9
    const matching = gathered.items.filter(({ item }) => {
      // A task with no STATUS line counts as NEEDS-ACTION, the way clients show it.
      if (query.status !== undefined) {
        if ((item.status ?? TodoStatus.NeedsAction) !== query.status) return false
      } else if (!includeCompleted && !isOpen(item)) return false
      if (needle) {
        const haystack = `${item.summary ?? ''}\n${item.description ?? ''}`.toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      if (query.dueBefore) {
        const due = item.due && startInstant(item.due, this.#zone)
        if (!due || due >= query.dueBefore) return false
      }
      if (query.priority) {
        if (!item.priority || item.priority < min || item.priority > max) return false
      }
      return true
    })

    const byStatus: Record<string, number> = {}
    const byPriority = { high: 0, medium: 0, low: 0, none: 0 }
    let overdue = 0
    for (const { item } of matching) {
      const label = item.status ? TODO_STATUS_NAMES[item.status] : 'NONE'
      byStatus[label] = (byStatus[label] ?? 0) + 1
      if (!item.priority) byPriority.none++
      else if (item.priority <= 3) byPriority.high++
      else if (item.priority <= 6) byPriority.medium++
      else byPriority.low++
      const due = item.due && dueInstant(item.due, this.#zone)
      if (isOpen(item) && due && due < now) overdue++
    }

    const sortKey = (todo: Todo) =>
      (todo.due && startInstant(todo.due, this.#zone)?.getTime()) ??
        Number.POSITIVE_INFINITY
    matching.sort((a, b) => sortKey(a.item) - sortKey(b.item))
    const limit = clampLimit(query.limit)
    const todos = matching.slice(0, limit).map(({ item, object, calendar }) =>
      query.detail ? todoDetail(item, object.url, object.etag) : todoSummary(item, object, calendar)
    )
    return ok(compact({
      total: matching.length,
      byStatus,
      byPriority,
      overdue,
      truncated: matching.length > todos.length,
      todos,
      unreadable: gathered.unreadable || undefined,
      failedCalendars: gathered.failed.length > 0 ? gathered.failed : undefined,
    }))
  }

  /** One task with every field this server reads. */
  async getTodo(url: string): Promise<EngineResult<TodoDetail>> {
    const read = await this.#access.read(url, 'read')
    if (!read.success) return read
    const todo = readTodo(read.output.root)
    if (!todo) return fail('NotATask', `${url} holds no VTODO`)
    return ok(todoDetail(todo, read.output.object.url, read.output.object.etag))
  }

  /** One event. */
  async getEvent(url: string): Promise<EngineResult<EventDetail>> {
    const read = await this.#access.read(url, 'read')
    if (!read.success) return read
    const event = readEvent(read.output.root)
    if (!event) return fail('NotAnEvent', `${url} holds no VEVENT`)
    const detail = eventDetail(event, read.output.object.url, read.output.object.etag)
    const overrides = overrideSummaries(read.output.root)
    return ok(overrides.length > 0 ? { ...detail, overrides } : detail)
  }

  /** The etag of a write, re-read when the server did not send one. */
  async #etagAfterWrite(url: string, etag: string | null): Promise<string | null> {
    if (etag !== null) return etag
    const again = await this.#client.getObject(url)
    return again.success ? again.output.etag : null
  }

  /**
   * Re-read `url`, refuse when its etag is not `etag`, apply `edit` to the parsed document and
   * write it back conditionally. The document is discarded when `edit` refuses.
   */
  async #edit<T>(
    kind: ItemKind,
    url: string,
    etag: string,
    edit: (root: IcalComponent) => EngineResult<T>,
  ): Promise<EngineResult<{ write: WriteResult; root: IcalComponent; result: T }>> {
    if (!etag) return etagRequired(kind)
    const read = await this.#access.read(url, 'write')
    if (!read.success) return read
    const { object, root } = read.output
    if (object.etag !== null && object.etag !== etag) {
      return fail(
        'Conflict',
        `it changed since it was read (etag ${etag} is stale): ${CONFLICT_HINT}`,
      )
    }
    const edited = edit(root)
    if (!edited.success) return edited
    const written = await this.#client.updateObject(url, serializeIcal(root), etag)
    if (!written.success) return caldavFail(written)
    const newEtag = await this.#etagAfterWrite(written.output.url, written.output.etag)
    return ok({ write: { url: written.output.url, etag: newEtag }, root, result: edited.output })
  }

  /** Turn a {@link TodoChange} into the library patch, given the task as it reads now. */
  #todoPatch(change: TodoChange, current: Todo | undefined): TodoPatch {
    const { status: _status, parent, ...rest } = change
    const patch: TodoPatch = { ...rest }
    if (parent !== undefined) {
      const others = (current?.relatedTo ?? []).filter((link) => link.type !== 'PARENT')
      patch.relatedTo = parent === null ? others : [...others, { uid: parent, type: 'PARENT' }]
    }
    return patch
  }

  /** Create a task in a listed calendar. */
  async createTodo(
    calendarUrl: string,
    change: TodoChange,
    uid?: string,
  ): Promise<EngineResult<WriteResult & { uid: string }>> {
    const calendar = await this.#access.knownCalendar(calendarUrl, 'VTODO')
    if (!calendar.success) return calendar
    const id = uid ?? this.#uid()
    const fields = this.#todoPatch(change, undefined)
    if (change.status !== undefined) fields.status = change.status
    const refused = startNotAfterDue<WriteResult & { uid: string }>(
      fields.start,
      fields.due,
      this.#zone,
    )
    if (refused) return refused
    const made = newTodo(fields, { uid: id, now: this.#now(), prodid: PRODID })
    if (!made.success) return icalFail(made)
    const created = await this.#client.createObject(
      calendar.output.url,
      serializeIcal(made.output),
    )
    if (!created.success) return caldavFail(created)
    const etag = await this.#etagAfterWrite(created.output.url, created.output.etag)
    return ok({ url: created.output.url, etag, uid: id })
  }

  /**
   * Change a task. Only the given fields change; every other line is written back as it was.
   * `status: Completed` completes the task like Tasks.org: a repeating one moves to its next
   * date and stays open. Setting an open status on a completed task reopens it.
   */
  async updateTodo(
    url: string,
    etag: string,
    change: TodoChange,
  ): Promise<EngineResult<TodoUpdate>> {
    const now = this.#now()
    let completion: TodoUpdate['completion']
    const edited = await this.#edit<boolean>('VTODO', url, etag, (root) => {
      const current = readTodo(root)
      if (!current) return fail('NotATask', `${url} holds no VTODO`)
      const wasCompleted = current.status === TodoStatus.Completed ||
        current.completed !== undefined
      const patch = this.#todoPatch(change, current)
      const status = change.status
      if (status !== undefined && status !== TodoStatus.Completed && wasCompleted) {
        const reopened = reopenTodo(root, { now })
        if (!reopened.success) return fail('Refused', reopened.error.message)
      }
      if (status !== undefined && status !== TodoStatus.Completed) {
        if (!(status === TodoStatus.NeedsAction && wasCompleted)) patch.status = status
      }
      const patched = patchTodo(root, patch, { now })
      if (!patched.success) return icalFail(patched)
      // Only a call that sets a date is checked, so a task another client saved with its start
      // after its due date can still be renamed or completed.
      if (change.start !== undefined || change.due !== undefined) {
        const after = readTodo(root)
        const refused = startNotAfterDue<boolean>(after?.start, after?.due, this.#zone)
        if (refused) return refused
      }
      if (status === TodoStatus.Completed && !wasCompleted) {
        const done = completeTodo(root, { now })
        if (!done.success) return fail('Refused', done.error.message)
        completion = done.output.kind === CompleteTodoKind.Advanced ? 'advanced' : 'completed'
      }
      oneSequenceStep(root, current.sequence)
      return ok(true)
    })
    if (!edited.success) return edited
    const todo = readTodo(edited.output.root)!
    return ok(compact({
      ...edited.output.write,
      completion,
      todo: todoDetail(todo, edited.output.write.url, edited.output.write.etag),
    }))
  }

  /**
   * Delete a task (`kind` VTODO) or an event (VEVENT) if it still has `etag`. The object is read
   * first, so delete_todo never removes an event, nor delete_event a task.
   */
  async deleteObject(url: string, etag: string, kind: ItemKind): Promise<EngineResult<null>> {
    if (!etag) return etagRequired(kind)
    const read = await this.#access.read(url, 'write')
    if (!read.success) return read
    if (!read.output.root.components.some((c) => c.name === kind)) {
      return fail(kind === 'VTODO' ? 'NotATask' : 'NotAnEvent', `${url} holds no ${kind}`)
    }
    const deleted = await this.#client.deleteObject(url, etag)
    return deleted.success ? ok(null) : caldavFail(deleted)
  }

  /** Events across all calendars (or one), optionally in a time range. */
  async queryEvents(query: EventQuery): Promise<EngineResult<EventQueryResult>> {
    const targets = await this.#access.targets(query, 'VEVENT')
    if (!targets.success) return targets
    const timeRange = query.from || query.to ? { start: query.from, end: query.to } : undefined
    const gathered = await this.#access.gather(targets.output, 'VEVENT', { timeRange }, readEvent)
    if (gathered.failed.length > 0 && gathered.failed.length === targets.output.length) {
      const first = gathered.failed[0]!
      return fail(first.code, `${first.url}: ${first.message}`)
    }
    const needle = query.text?.toLowerCase()
    const matching = gathered.items.filter(({ item }) =>
      !needle ||
      `${item.summary ?? ''}\n${item.description ?? ''}\n${item.location ?? ''}`.toLowerCase()
        .includes(needle)
    )
    const now = this.#now()
    const startOf = (event: CalendarEvent) => event.start && startInstant(event.start, this.#zone)
    const upcoming = matching.filter(({ item }) => {
      const start = startOf(item)
      return start !== undefined && start >= now
    }).length
    matching.sort((a, b) =>
      (startOf(a.item)?.getTime() ?? Number.POSITIVE_INFINITY) -
        (startOf(b.item)?.getTime() ?? Number.POSITIVE_INFINITY)
    )
    const limit = clampLimit(query.limit)
    const events = matching.slice(0, limit).map(({ item, object, calendar }) =>
      eventSummary(item, object, calendar)
    )
    return ok(compact({
      total: matching.length,
      upcoming,
      truncated: matching.length > events.length,
      events,
      unreadable: gathered.unreadable || undefined,
      failedCalendars: gathered.failed.length > 0 ? gathered.failed : undefined,
    }))
  }

  /** Create an event in a listed calendar. */
  async createEvent(
    calendarUrl: string,
    fields: EventPatch,
    uid?: string,
  ): Promise<EngineResult<WriteResult & { uid: string }>> {
    const calendar = await this.#access.knownCalendar(calendarUrl, 'VEVENT')
    if (!calendar.success) return calendar
    // A whole-day event without an end lasts that one day; the end is exclusive.
    if (!fields.end && fields.start?.kind === IcalDateKind.Date) {
      fields = { ...fields, end: { kind: IcalDateKind.Date, date: addDays(fields.start.date, 1) } }
    }
    const refused = endAfterStart<WriteResult & { uid: string }>(
      fields.start ?? undefined,
      fields.end ?? undefined,
      this.#zone,
    )
    if (refused) return refused
    const id = uid ?? this.#uid()
    const made = newEvent(fields, { uid: id, now: this.#now(), prodid: PRODID })
    if (!made.success) return icalFail(made)
    const created = await this.#client.createObject(
      calendar.output.url,
      serializeIcal(made.output),
    )
    if (!created.success) return caldavFail(created)
    const etag = await this.#etagAfterWrite(created.output.url, created.output.etag)
    return ok({ url: created.output.url, etag, uid: id })
  }

  /** Change an event; only the given fields change. */
  async updateEvent(
    url: string,
    etag: string,
    patch: EventPatch,
  ): Promise<EngineResult<WriteResult & { event: EventDetail }>> {
    const now = this.#now()
    const edited = await this.#edit<CalendarEvent>('VEVENT', url, etag, (root) => {
      const patched = patchEvent(root, patch, { now })
      if (!patched.success) return icalFail(patched)
      return endAfterStart(patched.output.start, patched.output.end, this.#zone) ??
        ok(patched.output)
    })
    if (!edited.success) return edited
    const { write, result } = edited.output
    return ok({ ...write, event: eventDetail(result, write.url, write.etag) })
  }

  /**
   * Change one occurrence of a repeating event (RFC 5545 RECURRENCE-ID): a second VEVENT in
   * the event's own object, or an edit of the one already there. The series' rule, reminders
   * and every other occurrence are untouched.
   */
  async updateEventOccurrence(
    url: string,
    etag: string,
    edit: OccurrenceEdit,
    patch: EventPatch,
  ): Promise<EngineResult<WriteResult & { event: EventDetail; override: OverrideSummary }>> {
    const now = this.#now()
    const zone = this.#zone
    const edited = await this.#edit<OverrideSummary>('VEVENT', url, etag, (root) => {
      const master = masterEvent(root)
      if (!master) return fail('NotAnEvent', `${url} holds no VEVENT`)
      if (getProperty(master, 'RRULE') === undefined) {
        return fail(
          'Refused',
          `${url} does not repeat: edit it with update_event instead`,
        )
      }
      const refused = (field: string) =>
        fail(
          'Refused',
          `${field} is the series' own; it cannot change on one occurrence`,
        )
      if (patch.rrule !== undefined) return refused('rrule')
      if (patch.alarms !== undefined) return refused('alarms')
      if (patch.status !== undefined) return refused('status')
      const narrowed: OccurrencePatch = {
        summary: patch.summary,
        description: patch.description,
        location: patch.location,
        start: patch.start,
        end: patch.end,
        duration: patch.duration,
        categories: patch.categories,
      }
      return ok(writeOverride(root, master, edit, narrowed, zone, now))
    })
    if (!edited.success) return edited
    const { write, root, result } = edited.output
    const event = readEvent(root)
    if (!event) return fail('NotAnEvent', `${url} holds no VEVENT`)
    const detail = eventDetail(event, write.url, write.etag)
    const overrides = overrideSummaries(root)
    return ok({
      ...write,
      event: overrides.length > 0 ? { ...detail, overrides } : detail,
      override: result,
    })
  }

  /** Create a calendar under the user's calendar home. */
  async makeCalendar(
    displayName: string,
    components: string[],
    color?: string,
  ): Promise<EngineResult<{ url: string; displayName: string }>> {
    const homes = await this.#access.homeUrls()
    if (!homes.success) return homes
    const made = await this.#client.makeCalendar(homes.output[0]!, {
      displayName,
      components,
      color,
    })
    return made.success ? ok({ url: made.output.url, displayName }) : caldavFail(made)
  }

  /** Delete a calendar that `listCalendars` returns, with everything in it. */
  async deleteCalendar(url: string): Promise<EngineResult<{ url: string }>> {
    const calendar = await this.#access.knownCalendar(url)
    if (!calendar.success) return calendar
    const deleted = await this.#client.deleteCalendar(calendar.output.url)
    this.#access.forget()
    return deleted.success ? ok({ url: calendar.output.url }) : caldavFail(deleted)
  }
}