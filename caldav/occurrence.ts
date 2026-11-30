// ── Single-occurrence overrides of a recurring event (RFC 5545 RECURRENCE-ID) ──
// An override is a second VEVENT in the recurring event's own VCALENDAR: same UID, a
// RECURRENCE-ID naming the occurrence's original start, and the properties that differ —
// here, a moved start/end or a different summary, description, location or tag list. The
// master keeps its RRULE untouched, so every other occurrence still follows the series.

import {
  getProperty,
  type IcalComponent,
  IcalDateKind,
  type IcalDateValue,
  type IcalProperty,
  readDate,
  removeProperty,
  resolveInstant,
  setProperty,
  writeDate,
  writeList,
  writeText,
} from '@spy4x/time/ical'
import { formatIcalDate } from './dates.ts'

/** Which occurrences of a series an edit applies to. RFC 5545 RANGE on RECURRENCE-ID. */
export type OccurrenceScope = 'this' | 'this-and-future'

/** One occurrence to edit: its original start, as the series writes it. */
export interface OccurrenceEdit {
  /** The occurrence's original start, in the form of the series (or any form of it). */
  id: IcalDateValue
  /** `this-and-future` also moves the occurrences after this one (RANGE=THISANDFUTURE). */
  scope?: OccurrenceScope
}

/** What `get_event` reports about each override of a recurring event. */
export interface OverrideSummary {
  /** The occurrence's original start: the `id` to edit this override with. */
  recurrenceId: string
  start?: string
  end?: string
  summary?: string
}

/** The change an occurrence edit accepts: everything but the series' own fields. */
export type OccurrencePatch = {
  summary?: string | null
  description?: string | null
  location?: string | null
  start?: IcalDateValue | null
  end?: IcalDateValue | null
  duration?: string | null
  categories?: string[] | null
}

/** The VEVENT that carries the RRULE: the first one with no RECURRENCE-ID. */
export function masterEvent(root: IcalComponent): IcalComponent | undefined {
  return root.components.find((c) =>
    c.name === 'VEVENT' && getProperty(c, 'RECURRENCE-ID') === undefined
  )
}

/** The VEVENTs that override single occurrences of the master, in document order. */
export function overrideEvents(root: IcalComponent): IcalComponent[] {
  return root.components.filter((c) =>
    c.name === 'VEVENT' && getProperty(c, 'RECURRENCE-ID') !== undefined
  )
}

function instantOf(value: IcalDateValue, zone: string, root: IcalComponent): Date | undefined {
  return resolveInstant(value, { zone, root })
}

/** Whether two date values denote the same moment — or, unresolved, the same text. */
function sameDate(a: IcalDateValue, b: IcalDateValue, zone: string, root: IcalComponent): boolean {
  const ia = instantOf(a, zone, root)
  const ib = instantOf(b, zone, root)
  if (ia !== undefined && ib !== undefined) return ia.getTime() === ib.getTime()
  return a.kind === b.kind && a.date === b.date && a.time === b.time && a.tzid === b.tzid
}

/**
 * `id` in the master's own form, so RECURRENCE-ID and DTSTART keep the series' value type:
 * a zoned master keeps its TZID, a date-only master stays date-only, and so on.
 */
export function coerceToMaster(id: IcalDateValue, master: IcalComponent): IcalDateValue {
  const start = readDate(getProperty(master, 'DTSTART')!)
  if (start === undefined || start.kind === id.kind) return id
  switch (start.kind) {
    case IcalDateKind.Date:
      return { kind: IcalDateKind.Date, date: id.date }
    case IcalDateKind.Utc:
      return { kind: IcalDateKind.Utc, date: id.date, time: id.time ?? start.time }
    case IcalDateKind.Zoned:
      return {
        kind: IcalDateKind.Zoned,
        date: id.date,
        time: id.time ?? start.time,
        tzid: start.tzid,
      }
    default:
      return { kind: IcalDateKind.Floating, date: id.date, time: id.time ?? start.time }
  }
}

/** The override of occurrence `id`, if the document already has one. */
export function findOverride(
  root: IcalComponent,
  id: IcalDateValue,
  zone: string,
): IcalComponent | undefined {
  return overrideEvents(root).find((c) => {
    const rid = readDate(getProperty(c, 'RECURRENCE-ID')!)
    return rid !== undefined && sameDate(rid, id, zone, root)
  })
}

/** Each date of a list-valued date property, such as `EXDATE;TZID=…:d1,d2`. */
function readIcalDates(property: IcalProperty): IcalDateValue[] {
  return property.value.split(',').flatMap((raw) => {
    const single: IcalProperty = { name: property.name, params: property.params, value: raw }
    const read = readDate(single)
    return read ? [read] : []
  })
}

/** Drop the EXDATE item that names `id`; the master's other exceptions stay. */
export function removeExdate(
  master: IcalComponent,
  id: IcalDateValue,
  zone: string,
  root: IcalComponent,
): void {
  for (const property of getPropertiesAll(master, 'EXDATE')) {
    const items = readIcalDates(property)
    const kept = items.filter((item) => !sameDate(item, id, zone, root))
    if (kept.length === items.length) continue
    if (kept.length === 0) {
      removeProperty(master, 'EXDATE')
      continue
    }
    setProperty(master, 'EXDATE', kept.map(formatRaw).join(','), property.params)
  }
}

function getPropertiesAll(component: IcalComponent, name: string): IcalProperty[] {
  return component.properties.filter((p) => p.name === name)
}

/** The digits an iCalendar date value is written with, without the value-type parameters. */
function formatRaw(value: IcalDateValue): string {
  const date = value.date.replaceAll('-', '')
  return value.kind === IcalDateKind.Date
    ? date
    : `${date}T${(value.time ?? '00:00:00').replaceAll(':', '')}${
      value.kind === IcalDateKind.Utc ? 'Z' : ''
    }`
}

/** The wall clock an instant is, in `tzid` (or the server zone for a floating value). */
function zonedParts(instant: Date, tzid: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tzid,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(instant)
  const [date, time] = parts.replace(',', '').split(' ')
  return { date: date!, time: `${time!.slice(0, 2)}:${time!.slice(3, 5)}:${time!.slice(6, 8)}` }
}

/**
 * An event's end moved with its start: the same length, counted from the new start. The
 * form follows `form` (the master's or the override's own end), so a zoned end stays in
 * its zone and a date stays a date. Returns `undefined` when the length cannot be read.
 */
export function endMovedWith(
  masterStart: IcalDateValue,
  masterEnd: IcalDateValue,
  newStart: IcalDateValue,
  zone: string,
  root: IcalComponent,
): IcalDateValue | undefined {
  const start = instantOf(masterStart, zone, root)
  const end = instantOf(masterEnd, zone, root)
  const moved = instantOf(newStart, zone, root)
  if (start === undefined || end === undefined || moved === undefined) return undefined
  const length = end.getTime() - start.getTime()
  const instant = new Date(moved.getTime() + length)
  switch (masterEnd.kind) {
    case IcalDateKind.Date: {
      // Whole days: count the length in days and add it to the new start's date.
      const days = Math.round(length / 86_400_000)
      const utc = Date.parse(`${newStart.date}T00:00:00Z`) + days * 86_400_000
      return { kind: IcalDateKind.Date, date: new Date(utc).toISOString().slice(0, 10) }
    }
    case IcalDateKind.Utc:
      return {
        kind: IcalDateKind.Utc,
        date: instant.toISOString().slice(0, 10),
        time: instant.toISOString().slice(11, 19),
      }
    case IcalDateKind.Zoned: {
      const parts = zonedParts(instant, masterEnd.tzid!)
      return { kind: IcalDateKind.Zoned, date: parts.date, time: parts.time, tzid: masterEnd.tzid }
    }
    default: {
      const parts = zonedParts(instant, zone)
      return { kind: IcalDateKind.Floating, date: parts.date, time: parts.time }
    }
  }
}

function stamp(component: IcalComponent, name: string, now: Date): void {
  const iso = now.toISOString()
  const value: IcalDateValue = {
    kind: IcalDateKind.Utc,
    date: iso.slice(0, 10),
    time: iso.slice(11, 19),
  }
  const written = writeDate(component, name, value)
  if (!written.success) throw new Error(written.error!.message)
}

/**
 * Write the override of `edit` into `root`: add a second VEVENT when there is none, or edit
 * the one already there. Only the fields given are written; the master and every other
 * override are untouched.
 */
export function writeOverride(
  root: IcalComponent,
  master: IcalComponent,
  edit: OccurrenceEdit,
  patch: OccurrencePatch,
  zone: string,
  now: Date,
): OverrideSummary {
  const id = coerceToMaster(edit.id, master)
  const existing = findOverride(root, id, zone)
  removeExdate(master, id, zone, root)

  const startPatch = patch.start === null ? undefined : patch.start
  const component = existing ?? { name: 'VEVENT', properties: [], components: [] }
  if (existing === undefined) {
    // A fresh override names itself with the master's UID and the occurrence's original
    // start, then takes the master's fields as its base so the occurrence keeps its
    // summary, description and location until the patch changes them.
    const uid = getProperty(master, 'UID')
    if (uid !== undefined) setProperty(component, 'UID', uid.value, uid.params)
    const range = edit.scope === 'this-and-future'
    const written = writeDate(component, 'RECURRENCE-ID', id, { root })
    if (!written.success) throw new Error(written.error!.message)
    if (range) {
      const rid = getProperty(component, 'RECURRENCE-ID')!
      setProperty(component, 'RECURRENCE-ID', rid.value, [
        { name: 'RANGE', values: ['THISANDFUTURE'] },
        ...rid.params,
      ])
    }
    for (const name of ['SUMMARY', 'DESCRIPTION', 'LOCATION', 'CATEGORIES', 'URL'] as const) {
      const property = getProperty(master, name)
      if (property !== undefined) setProperty(component, name, property.value, property.params)
    }
    const sequence = getProperty(master, 'SEQUENCE')
    if (sequence !== undefined) setProperty(component, 'SEQUENCE', sequence.value, sequence.params)
    const masterStart = readDate(getProperty(master, 'DTSTART')!)
    const start = startPatch ?? id
    const writtenStart = writeDate(component, 'DTSTART', start, { root })
    if (!writtenStart.success) throw new Error(writtenStart.error!.message)
    const masterEnd = masterStart === undefined
      ? undefined
      : readDate(getProperty(master, 'DTEND')!)
    if (masterEnd !== undefined && patch.end === undefined && patch.duration === undefined) {
      // The occurrence keeps the series' length: its end moves with its start.
      const moved = endMovedWith(masterStart!, masterEnd, start, zone, root) ?? masterEnd
      const writtenEnd = writeDate(component, 'DTEND', moved, { root })
      if (!writtenEnd.success) throw new Error(writtenEnd.error!.message)
    } else if (masterEnd === undefined) {
      const duration = getProperty(master, 'DURATION')
      if (duration !== undefined && patch.duration === undefined) {
        setProperty(component, 'DURATION', duration.value, duration.params)
      }
    }
    root.components.push(component)
  } else if (startPatch !== undefined) {
    // Read the override's own window first: its DTSTART is about to be replaced, and the
    // length must come from the window as it was before the move.
    const ownStart = readDate(getProperty(component, 'DTSTART')!)
    const ownEnd = readDate(getProperty(component, 'DTEND')!)
    const writtenStart = writeDate(component, 'DTSTART', startPatch, { root })
    if (!writtenStart.success) throw new Error(writtenStart.error!.message)
    if (ownStart !== undefined && ownEnd !== undefined && patch.end === undefined) {
      const moved = endMovedWith(ownStart, ownEnd, startPatch, zone, root)
      if (moved !== undefined) {
        const writtenEnd = writeDate(component, 'DTEND', moved, { root })
        if (!writtenEnd.success) throw new Error(writtenEnd.error!.message)
      }
    }
  }
  stamp(component, 'DTSTAMP', now)
  stamp(component, 'LAST-MODIFIED', now)
  if (patch.summary !== undefined && patch.summary !== null) {
    writeText(component, 'SUMMARY', patch.summary)
  }
  if (patch.description !== undefined) {
    if (patch.description === null) removeProperty(component, 'DESCRIPTION')
    else writeText(component, 'DESCRIPTION', patch.description)
  }
  if (patch.location !== undefined) {
    if (patch.location === null) removeProperty(component, 'LOCATION')
    else writeText(component, 'LOCATION', patch.location)
  }
  if (patch.categories !== undefined) {
    if (patch.categories === null) removeProperty(component, 'CATEGORIES')
    else writeList(component, 'CATEGORIES', patch.categories)
  }
  if (patch.end !== undefined) {
    if (patch.end === null) removeProperty(component, 'DTEND')
    else {
      const writtenEnd = writeDate(component, 'DTEND', patch.end, { root })
      if (!writtenEnd.success) throw new Error(writtenEnd.error!.message)
      removeProperty(component, 'DURATION')
    }
  }
  if (patch.duration !== undefined) {
    if (patch.duration === null) removeProperty(component, 'DURATION')
    else {
      setProperty(component, 'DURATION', patch.duration)
      removeProperty(component, 'DTEND')
    }
  }
  return overrideSummary(component)
}

/** `get_event`'s view of one override. */
export function overrideSummary(component: IcalComponent): OverrideSummary {
  const rid = readDate(getProperty(component, 'RECURRENCE-ID')!)
  const start = readDate(getProperty(component, 'DTSTART')!)
  const end = readDate(getProperty(component, 'DTEND')!)
  const summary = getProperty(component, 'SUMMARY')
  return {
    recurrenceId: rid === undefined ? '' : formatIcalDate(rid),
    start: start === undefined ? undefined : formatIcalDate(start),
    end: end === undefined ? undefined : formatIcalDate(end),
    summary: summary === undefined ? undefined : summary.value,
  }
}

/** Every override of `root`, in document order. */
export function overrideSummaries(root: IcalComponent): OverrideSummary[] {
  return overrideEvents(root).map(overrideSummary)
}