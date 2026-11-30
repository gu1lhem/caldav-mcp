// ── Single-occurrence overrides: the engine writes RECURRENCE-ID VEVENTs ──

import { IcalDateKind } from '@spy4x/time/ical'
import { parseIcal } from '@spy4x/time/ical'
import {
  assert,
  assertEquals,
  assertExists,
  assertStringIncludes,
} from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { ORIGIN } from './testing/fake_caldav.ts'
import {
  EVENTS,
  MEETING,
  MEETING_ETAG,
  MEETING_PATH,
  type Setup,
  setup,
} from './testing/fixtures.ts'
import type { WriteResult } from './types.ts'

/** The original start of the first occurrence of the weekly Team sync. */
const ORIGINAL = {
  kind: IcalDateKind.Zoned,
  date: '2026-10-13',
  time: '12:00:00',
  tzid: 'Europe/Berlin',
}
/** Where the occurrence moves to: the next day, nine in the morning, still in Berlin. */
const MOVED = {
  kind: IcalDateKind.Zoned,
  date: '2026-10-14',
  time: '09:00:00',
  tzid: 'Europe/Berlin',
}

const url = (path: string) => `${ORIGIN}${path}`

function unwrap<T>(
  result: { success: boolean; output: T | null; error: { message: string } | null },
): T {
  assert(result.success, result.error?.message)
  return result.output!
}

type MoveResult = WriteResult & { override: { recurrenceId: string; start?: string; end?: string } }

/** Move the first Team sync occurrence to the next morning, and answer what the engine wrote. */
async function moveMeeting(harness: Setup): Promise<MoveResult> {
  return unwrap(
    await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, { id: ORIGINAL }, {
      start: MOVED,
    }),
  )
}

Deno.test('moving one occurrence writes a RECURRENCE-ID override and keeps the master', async () => {
  const harness = setup()
  const result = await moveMeeting(harness)
  const after = harness.fake.objects.get(MEETING_PATH)!.data

  // The override: same UID, a RECURRENCE-ID naming the original start, moved dates.
  assertStringIncludes(after, 'UID:team-sync\r\n')
  assertStringIncludes(after, 'RECURRENCE-ID;TZID=Europe/Berlin:20261013T120000\r\n')
  assertStringIncludes(after, 'DTSTART;TZID=Europe/Berlin:20261014T090000\r\n')
  // The end moved with the start: the series is one hour long.
  assertStringIncludes(after, 'DTEND;TZID=Europe/Berlin:20261014T100000\r\n')

  // The master keeps its own start, end and rule.
  assertStringIncludes(after, 'DTSTART;TZID=Europe/Berlin:20261013T120000\r\n')
  assertStringIncludes(after, 'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=20\r\n')

  // The answer reports the override where it now is.
  assertEquals(result.override.recurrenceId, '2026-10-13T12:00:00[Europe/Berlin]')
  assertEquals(result.override.start, '2026-10-14T09:00:00[Europe/Berlin]')
  assertEquals(result.override.end, '2026-10-14T10:00:00[Europe/Berlin]')
})

Deno.test('get_event lists the overrides of a recurring event', async () => {
  const harness = setup()
  await moveMeeting(harness)
  const event = unwrap(await harness.engine.getEvent(url(MEETING_PATH)))
  assertExists(event.overrides)
  assertEquals(event.overrides.length, 1)
  assertEquals(event.overrides[0]!.recurrenceId, '2026-10-13T12:00:00[Europe/Berlin]')
  assertEquals(event.overrides[0]!.start, '2026-10-14T09:00:00[Europe/Berlin]')
  assertEquals(event.overrides[0]!.summary, 'Team sync')
})

Deno.test('editing the same occurrence twice updates the override, not adds one', async () => {
  const harness = setup()
  const first = await moveMeeting(harness)
  const second = unwrap(
    await harness.engine.updateEventOccurrence(url(MEETING_PATH), first.etag!, { id: ORIGINAL }, {
      summary: 'Team sync (moved)',
    }),
  )
  const after = harness.fake.objects.get(MEETING_PATH)!.data
  const overrides = after.split('RECURRENCE-ID').length - 1
  assertEquals(overrides, 1, 'still exactly one override')
  assertStringIncludes(after, 'SUMMARY:Team sync (moved)\r\n')
  assertEquals(second.override.summary, 'Team sync (moved)')
  // The second edit changed nothing else: the moved start survived.
  assertStringIncludes(after, 'DTSTART;TZID=Europe/Berlin:20261014T090000\r\n')
})

Deno.test('a non-recurring event has no occurrence to edit', async () => {
  const harness = setup()
  // The same fixture with its rule stripped: a one-off event.
  const oneOff = MEETING.replace('RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=20\r\n', '')
  harness.fake.objects.get(MEETING_PATH)!.data = oneOff
  const result = await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, {
    id: ORIGINAL,
  }, {
    summary: 'x',
  })
  assertEquals(result.success, false)
  assertEquals(result.error!.code, 'Refused')
})

Deno.test('rrule and alarms are refused on an occurrence', async () => {
  const harness = setup()
  const rule = await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, {
    id: ORIGINAL,
  }, {
    rrule: 'FREQ=DAILY',
  })
  assertEquals(rule.success, false)
  assertEquals(rule.error!.code, 'Refused')
  const alarms = await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, {
    id: ORIGINAL,
  }, {
    alarms: [],
  })
  assertEquals(alarms.success, false)
  assertEquals(alarms.error!.code, 'Refused')
})

Deno.test('this-and-future sets RANGE=THISANDFUTURE', async () => {
  const harness = setup()
  unwrap(
    await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, {
      id: ORIGINAL,
      scope: 'this-and-future',
    }, {
      start: MOVED,
    }),
  )
  const after = harness.fake.objects.get(MEETING_PATH)!.data
  assertStringIncludes(
    after,
    'RECURRENCE-ID;RANGE=THISANDFUTURE;TZID=Europe/Berlin:20261013T120000\r\n',
  )
})

Deno.test('an EXDATE naming the moved occurrence is removed, the others stay', async () => {
  const harness = setup()
  // The series already cancelled two occurrences: the first and a later one.
  const cancelled = MEETING.replace(
    'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=20\r\n',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=20\r\nEXDATE;TZID=Europe/Berlin:20261013T120000,20261020T120000\r\n',
  )
  harness.fake.objects.get(MEETING_PATH)!.data = cancelled
  unwrap(
    await harness.engine.updateEventOccurrence(url(MEETING_PATH), MEETING_ETAG, { id: ORIGINAL }, {
      start: MOVED,
    }),
  )
  const after = harness.fake.objects.get(MEETING_PATH)!.data
  // The cancelled first occurrence is an override again, so its EXDATE is gone.
  assert(!after.includes('20261013T120000,20261020T120000'), 'the stale EXDATE list is gone')
  assertStringIncludes(after, 'EXDATE;TZID=Europe/Berlin:20261020T120000\r\n')
})

Deno.test('the edit is conditional on the etag, like every other write', async () => {
  const harness = setup()
  const stale = await harness.engine.updateEventOccurrence(url(MEETING_PATH), '"stale"', {
    id: ORIGINAL,
  }, {
    summary: 'x',
  })
  assertEquals(stale.success, false)
  assertEquals(stale.error!.code, 'Conflict')
})

Deno.test('a whole-day occurrence moves by date', async () => {
  const harness = setup()
  const created = unwrap(
    await harness.engine.createEvent(url(EVENTS), {
      summary: 'Away day',
      start: { kind: IcalDateKind.Date, date: '2026-11-02' },
      end: { kind: IcalDateKind.Date, date: '2026-11-03' },
      rrule: 'FREQ=MONTHLY;COUNT=6',
    }),
  )
  const moved = unwrap(
    await harness.engine.updateEventOccurrence(created.url, created.etag!, {
      id: { kind: IcalDateKind.Date, date: '2026-11-02' },
    }, {
      start: { kind: IcalDateKind.Date, date: '2026-11-05' },
    }),
  )
  assertEquals(moved.override.start, '2026-11-05')
  assertEquals(moved.override.end, '2026-11-06')
})

Deno.test('parse then serialise of the written object stays readable', async () => {
  const harness = setup()
  await moveMeeting(harness)
  const after = harness.fake.objects.get(MEETING_PATH)!.data
  const parsed = parseIcal(after)
  assert(parsed.success, parsed.error?.message)
  const serialised = (await import('@spy4x/time/ical')).serializeIcal(parsed.output!)
  const again = parseIcal(serialised)
  assert(again.success, again.error?.message)
  assertStringIncludes(serialised, 'RECURRENCE-ID;TZID=Europe/Berlin:20261013T120000\r\n')
})
Deno.test('moving an existing override again keeps its length, not the whole span', async () => {
  const harness = setup()
  const first = await moveMeeting(harness)
  // Move it a second time: the override now spans 10-14 09:00 to 10:00; moving it back to
  // 10-13 must keep the one-hour length, not stretch the end over the whole span.
  const second = unwrap(
    await harness.engine.updateEventOccurrence(url(MEETING_PATH), first.etag!, { id: ORIGINAL }, {
      start: ORIGINAL,
    }),
  )
  assertEquals(second.override.start, '2026-10-13T12:00:00[Europe/Berlin]')
  assertEquals(second.override.end, '2026-10-13T13:00:00[Europe/Berlin]')
})