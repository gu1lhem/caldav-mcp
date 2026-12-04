// ── query_events and query_todos over a chosen set of calendars (calendarUrls) ──
// The use case and most of these cases come from Guilhem T's named-lists proposal, spy4x/caldav-mcp#69.

import { assert, assertEquals } from '@std/assert'
import type { EventSummary, TodoSummary } from './types.ts'
import {
  addSubscription,
  EVENTS,
  HOLIDAYS,
  HOLIDAYS_NAME,
  setup,
  TASKS,
} from './testing/fixtures.ts'
import { HOME, ORIGIN } from './testing/fake_caldav.ts'

const url = (path: string) => `${ORIGIN}${path}`

Deno.test('calendarUrls reads only the calendars it names', async () => {
  const { fake, engine } = setup()
  // A second calendar with events, so a filter that reads everything is caught.
  addSubscription(fake)
  const events = await engine.queryEvents({ calendarUrls: [url(EVENTS)] })
  assertEquals(events.success, true)
  if (!events.success) return
  assertEquals(events.output.total, 1)
  assert(events.output.events.every((e) => (e as EventSummary).calendar === 'Meetings'))
})

Deno.test('calendarUrls skips a calendar that cannot hold the component', async () => {
  const { fake, engine } = setup()
  addSubscription(fake)
  const todos = await engine.queryTodos({ calendarUrls: [url(TASKS), url(HOLIDAYS)] })
  assertEquals(todos.success, true)
  if (!todos.success) return
  assert(todos.output.total > 0)
  assert(todos.output.todos.every((t) => (t as TodoSummary).calendar === 'Inbox'))
  const events = await engine.queryEvents({ calendarUrls: [url(TASKS), url(HOLIDAYS)] })
  assertEquals(events.success, true)
  if (!events.success) return
  assert(events.output.total > 0)
  assert(events.output.events.every((e) => (e as EventSummary).calendar === HOLIDAYS_NAME))
})

Deno.test('a calendar named twice in calendarUrls is read once', async () => {
  const { engine } = setup()
  const once = await engine.queryTodos({ calendarUrls: [url(TASKS)] })
  const twice = await engine.queryTodos({ calendarUrls: [url(TASKS), url(TASKS)] })
  assertEquals(once.success && twice.success, true)
  if (!once.success || !twice.success) return
  assertEquals(twice.output.total, once.output.total)
})

Deno.test('a calendarUrls entry that is not a listed calendar is refused, naming it', async () => {
  const { engine } = setup()
  const gone = url(`${HOME}gone/`)
  const result = await engine.queryTodos({ calendarUrls: [url(TASKS), gone] })
  assertEquals(result.success, false)
  if (result.success) return
  assertEquals(result.error.code, 'UnknownCalendar')
  assert(result.error.message.includes(gone))
})

Deno.test('calendarUrl with calendarUrls, or an empty calendarUrls, is refused', async () => {
  const { engine } = setup()
  for (
    const result of [
      await engine.queryTodos({ calendarUrl: url(TASKS), calendarUrls: [url(TASKS)] }),
      await engine.queryEvents({ calendarUrl: url(EVENTS), calendarUrls: [url(EVENTS)] }),
      await engine.queryEvents({ calendarUrls: [] }),
    ]
  ) {
    assertEquals(result.success, false)
    if (result.success) continue
    assertEquals(result.error.code, 'InvalidArgument')
  }
})
