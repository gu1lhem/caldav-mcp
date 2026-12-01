// ── Date text tests ──

import { assertEquals } from 'std/assert/mod.ts'
import { IcalDateKind } from '@spy4x/time/ical'
import { dueInstant, formatIcalDate, parseDateArg } from './dates.ts'

Deno.test('each date kind reads back as the kind it was written', () => {
  for (
    const text of [
      '2026-10-12',
      '2026-10-12T09:30:00Z',
      '2026-10-12T09:30:00',
      '2026-10-12T09:30:00[Asia/Ho_Chi_Minh]',
    ]
  ) {
    assertEquals(formatIcalDate(parseDateArg(text)!), text)
  }
})

Deno.test('a time with an offset is converted to UTC', () => {
  assertEquals(parseDateArg('2026-10-12T09:30+07:00'), {
    kind: IcalDateKind.Utc,
    date: '2026-10-12',
    time: '02:30:00',
  })
})

Deno.test('an impossible date or an offset with a zone is refused', () => {
  assertEquals(parseDateArg('2026-02-30'), undefined)
  assertEquals(parseDateArg('2026-10-12T24:00:00Z'), undefined)
  assertEquals(parseDateArg('2026-10-12T09:00:00+07:00[Asia/Ho_Chi_Minh]'), undefined)
  assertEquals(parseDateArg('next tuesday'), undefined)
})

Deno.test('a date-only due date passes at the end of that day in the zone', () => {
  const due = dueInstant({ kind: IcalDateKind.Date, date: '2026-10-12' }, 'Asia/Ho_Chi_Minh')
  assertEquals(due?.toISOString(), '2026-10-12T17:00:00.000Z')
})

/** Whether a whole-day task due `date` is overdue at `now`, in Europe/Berlin. */
const overdueInBerlin = (date: string, now: string) =>
  new Date(now) >= dueInstant({ kind: IcalDateKind.Date, date }, 'Europe/Berlin')!

Deno.test('a task due on the 25-hour day the clocks go back stays due until local midnight', () => {
  // 25 October 2026: CEST (UTC+2) ends at 03:00, so 23:30 local is 22:30Z.
  assertEquals(overdueInBerlin('2026-10-25', '2026-10-25T22:30:00Z'), false)
  assertEquals(overdueInBerlin('2026-10-25', '2026-10-25T23:30:00Z'), true)
})

Deno.test('a task due on the 23-hour day the clocks go forward is overdue at local midnight', () => {
  // 29 March 2026: CEST (UTC+2) starts at 02:00, so 00:30 local on 30 March is 22:30Z on the 29th.
  assertEquals(overdueInBerlin('2026-03-29', '2026-03-29T22:30:00Z'), true)
  assertEquals(overdueInBerlin('2026-03-29', '2026-03-29T21:30:00Z'), false)
})

Deno.test('a task due on an ordinary day passes at the next local midnight', () => {
  const due = dueInstant({ kind: IcalDateKind.Date, date: '2026-10-12' }, 'Europe/Berlin')
  assertEquals(due?.toISOString(), '2026-10-12T22:00:00.000Z')
})
