// ── Calendar access: which calendars and objects a tool may reach, and reading them ──
// Every URL a tool passes is checked against the calendars the account lists, so a task or event
// tool never reads, writes or deletes a calendar, a principal or another user's data.

import type {
  CalDavCalendar,
  CalDavClient,
  CalDavObject,
  CalDavSubscriptionEvent,
} from '@spy4x/caldav'
import { sameResource } from '@spy4x/caldav/url'
import { type IcalComponent, parseIcal } from '@spy4x/time/ical'
import { eventInRange } from './range.ts'
import { caldavFail, fail, ok } from './result.ts'
import type { EngineResult } from './types.ts'

/** Whether a call only reads, or may write: a write to a calendar subscription is refused. */
export type Access = 'read' | 'write'

/** Refuse a write to a calendar subscription, before any request. */
function writable(calendar: CalDavCalendar, access: Access): EngineResult<CalDavCalendar> {
  if (access === 'write' && calendar.subscribed) {
    return fail(
      'ReadOnly',
      `${calendar.displayName} (${calendar.url}) is a calendar subscription, which is read-only: ` +
        'its events come from an external feed and cannot be created, changed or deleted here',
    )
  }
  return ok(calendar)
}

/** The calendar an item URL is in, and the UID it names when it is a subscription's event. */
interface KnownObject {
  calendar: CalDavCalendar
  /** Set for `<subscription URL>#<UID>`, the form `readSubscription` gives its events. */
  uid?: string
}

/** Calendars and the objects read from them, with the calendars that failed. */
export interface Gathered<T> {
  items: { item: T; object: CalDavObject; calendar: CalDavCalendar }[]
  unreadable: number
  failed: { url: string; code: string; message: string }[]
}

/**
 * The calendars of one CalDAV account and the checked way to their objects. Every method returns
 * `{ success, output, error }` and never throws for a server failure.
 */
export class CalendarAccess {
  readonly #client: CalDavClient
  readonly #zone: string
  #homes?: string[]
  /** The last calendar list, for checking object URLs without a PROPFIND each time. */
  #calendarCache?: CalDavCalendar[]

  /** `zone`: the IANA zone a subscription's events are placed in a time range by. */
  constructor(client: CalDavClient, zone: string) {
    this.#client = client
    this.#zone = zone
  }

  /** The user's calendar homes, discovered once. */
  async homeUrls(): Promise<EngineResult<string[]>> {
    if (this.#homes) return ok(this.#homes)
    const found = await this.#client.discover()
    if (!found.success) return caldavFail(found)
    this.#homes = found.output.homeUrls
    return ok(this.#homes)
  }

  async calendars(): Promise<EngineResult<CalDavCalendar[]>> {
    const homes = await this.homeUrls()
    if (!homes.success) return homes
    const all: CalDavCalendar[] = []
    for (const home of homes.output) {
      const listed = await this.#client.listCalendars(home, { subscriptions: true })
      if (!listed.success) return caldavFail(listed)
      all.push(...listed.output)
    }
    this.#calendarCache = all
    return ok(all)
  }

  /** Drop the cached calendar list, after a calendar was deleted. */
  forget(): void {
    this.#calendarCache = undefined
  }

  /** The listed calendar `match` picks: the cached list first, then a fresh one. */
  async #findCalendar(
    match: (calendar: CalDavCalendar) => boolean,
  ): Promise<EngineResult<CalDavCalendar | undefined>> {
    const cached = this.#calendarCache?.find(match)
    if (cached) return ok(cached)
    const calendars = await this.calendars()
    return calendars.success ? ok(calendars.output.find(match)) : calendars
  }

  /**
   * Refuse an object URL that is not directly inside a listed calendar, so a task or event tool
   * never reads, writes or deletes a calendar, a principal or another user's data. The one URL
   * with a fragment allowed is a subscription's event, `<subscription URL>#<UID>`, and only to
   * read. A write (the default) inside a subscription is refused.
   */
  async #knownObject(url: string, access: Access = 'write'): Promise<EngineResult<KnownObject>> {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      return fail('InvalidArgument', `url is not a URL: ${url}`)
    }
    if (url.includes('#')) return await this.#subscriptionEvent(url, access)
    if (target.pathname.endsWith('/')) {
      return fail('InvalidArgument', `${url} is a collection, not a task or event`)
    }
    if (url.includes('?')) {
      return fail('InvalidArgument', `${url} has a query or fragment; pass the url as listed`)
    }
    // An encoded separator could step out of the calendar on the server. Dot segments need no
    // check: `new URL` resolves `.`, `..` and their `%2e` spellings before this runs.
    let name: string
    try {
      name = decodeURIComponent(target.pathname.slice(target.pathname.lastIndexOf('/') + 1))
    } catch {
      return fail('InvalidArgument', `${url} has a malformed escape`)
    }
    if (/[/\\]/.test(name)) {
      return fail('InvalidArgument', `${url} does not name one item inside a calendar`)
    }
    const parent = new URL('.', target)
    const found = await this.#findCalendar((c) => sameResource(c.url, parent))
    if (!found.success) return found
    if (!found.output) {
      return fail(
        'UnknownCalendar',
        `${url} is not inside one of the calendars list_calendars returns`,
      )
    }
    const allowed = writable(found.output, access)
    return allowed.success ? ok({ calendar: allowed.output }) : allowed
  }

  /** `<subscription URL>#<UID>`: accepted only for a listed subscription, and only to read. */
  async #subscriptionEvent(url: string, access: Access): Promise<EngineResult<KnownObject>> {
    const at = url.indexOf('#')
    const base = url.slice(0, at)
    let uid: string
    try {
      uid = decodeURIComponent(url.slice(at + 1))
    } catch {
      return fail('InvalidArgument', `${url} has a malformed escape`)
    }
    if (base.includes('?') || uid === '') {
      return fail('InvalidArgument', `${url} has a query or fragment; pass the url as listed`)
    }
    const found = await this.#findCalendar((c) =>
      c.subscribed === true && sameResource(c.url, base)
    )
    if (!found.success) return found
    if (!found.output) {
      return fail(
        'InvalidArgument',
        `${url} has a fragment, which only names an event of a calendar subscription; pass the ` +
          'url as listed',
      )
    }
    const allowed = writable(found.output, access)
    return allowed.success ? ok({ calendar: allowed.output, uid }) : allowed
  }

  /**
   * The listed calendar at `url`; anything else is refused, never guessed. A write (the default)
   * to a calendar subscription is refused.
   */
  async knownCalendar(
    url: string,
    component?: string,
    access: Access = 'write',
  ): Promise<EngineResult<CalDavCalendar>> {
    const calendars = await this.calendars()
    if (!calendars.success) return calendars
    let target: URL
    try {
      target = new URL(url)
    } catch {
      return fail('InvalidArgument', `calendarUrl is not a URL: ${url}`)
    }
    const found = calendars.output.find((c) => sameResource(c.url, target))
    if (!found) {
      return fail('UnknownCalendar', `${url} is not one of the calendars list_calendars returns`)
    }
    const allowed = writable(found, access)
    if (!allowed.success) return allowed
    if (component === 'VTODO' && found.subscribed) {
      return fail(
        'InvalidArgument',
        `${found.displayName} is a calendar subscription: it holds events`,
      )
    }
    if (component && found.components.length > 0 && !found.components.includes(component)) {
      return fail('InvalidArgument', `${found.displayName} does not hold ${component}`)
    }
    return ok(found)
  }

  /**
   * The calendars a query reads: the one at `calendarUrl`, those in `calendarUrls` that hold
   * `component`, or every one holding it. An unlisted URL is refused, never skipped.
   */
  async targets(
    query: { calendarUrl?: string; calendarUrls?: string[] },
    component: string,
  ): Promise<EngineResult<CalDavCalendar[]>> {
    const { calendarUrl, calendarUrls } = query
    if (calendarUrl && calendarUrls) {
      return fail('InvalidArgument', 'calendarUrl and calendarUrls are exclusive: pass one')
    }
    if (calendarUrl) {
      const one = await this.knownCalendar(calendarUrl, component, 'read')
      return one.success ? ok([one.output]) : one
    }
    if (calendarUrls?.length === 0) {
      return fail('InvalidArgument', 'calendarUrls is empty: leave it out to read every calendar')
    }
    const calendars = await this.calendars()
    if (!calendars.success) return calendars
    let picked = calendars.output
    if (calendarUrls) {
      // One calendar listing for the whole set, so a long set costs no extra round trips.
      const wanted: URL[] = []
      for (const url of calendarUrls) {
        let target: URL
        try {
          target = new URL(url)
        } catch {
          return fail('InvalidArgument', `calendarUrls holds something that is not a URL: ${url}`)
        }
        if (!picked.some((c) => sameResource(c.url, target))) {
          return fail(
            'UnknownCalendar',
            `${url} is not one of the calendars list_calendars returns`,
          )
        }
        wanted.push(target)
      }
      picked = picked.filter((c) => wanted.some((target) => sameResource(c.url, target)))
    }
    // A subscription is an iCalendar feed of events, so task queries leave it out.
    return ok(
      picked.filter((c) =>
        (c.components.length === 0 || c.components.includes(component)) &&
        !(c.subscribed && component === 'VTODO')
      ),
    )
  }

  /** Every event of a subscription, one object per UID, from the server's `?export`. */
  async #feed(calendar: CalDavCalendar): Promise<EngineResult<CalDavSubscriptionEvent[]>> {
    if (!this.#client.readSubscription) {
      return fail('Unsupported', `this CalDAV client cannot read the subscription ${calendar.url}`)
    }
    const read = await this.#client.readSubscription(calendar.url)
    return read.success ? ok(read.output) : caldavFail(read)
  }

  /**
   * Read every object of `component` from the target calendars. A subscription is read whole, so
   * the time range the server applies to a normal calendar is applied here.
   */
  async gather<T>(
    calendars: CalDavCalendar[],
    component: string,
    options: { includeCompleted?: boolean; timeRange?: { start?: Date; end?: Date } },
    read: (root: IcalComponent) => T | undefined,
  ): Promise<Gathered<T>> {
    const out: Gathered<T> = { items: [], unreadable: 0, failed: [] }
    const lists = await Promise.all(
      calendars.map(async (calendar): Promise<EngineResult<CalDavObject[]>> => {
        if (calendar.subscribed) return await this.#feed(calendar)
        const listed = await this.#client.listObjects(calendar.url, {
          component,
          includeCompleted: options.includeCompleted,
          timeRange: options.timeRange,
        })
        return listed.success ? ok(listed.output) : caldavFail(listed)
      }),
    )
    const range = options.timeRange
    calendars.forEach((calendar, index) => {
      const listed = lists[index]!
      if (!listed.success) {
        out.failed.push({ url: calendar.url, ...listed.error })
        return
      }
      for (const object of listed.output) {
        const parsed = parseIcal(object.data)
        const item = parsed.success ? read(parsed.output) : undefined
        if (item === undefined) {
          out.unreadable++
          continue
        }
        // The server applied the range to a normal calendar already.
        if (calendar.subscribed && range && !eventInRange(parsed.output!, range, this.#zone)) {
          continue
        }
        out.items.push({ item, object, calendar })
      }
    })
    return out
  }

  /** Check `url` for `access`, then read and parse the one object it names. */
  async read(
    url: string,
    access: Access,
  ): Promise<EngineResult<{ object: CalDavObject; root: IcalComponent }>> {
    const known = await this.#knownObject(url, access)
    if (!known.success) return known
    const { calendar, uid } = known.output
    let object: CalDavObject
    if (uid === undefined) {
      const got = await this.#client.getObject(url)
      if (!got.success) return caldavFail(got)
      object = got.output
    } else {
      const feed = await this.#feed(calendar)
      if (!feed.success) return feed
      const found = feed.output.find((event) => event.uid === uid)
      if (!found) return fail('NotFound', `${calendar.displayName} has no event with UID ${uid}`)
      object = found
    }
    const parsed = parseIcal(object.data)
    if (!parsed.success) {
      return fail('Unreadable', `the object is not valid iCalendar: ${parsed.error.message}`)
    }
    return ok({ object, root: parsed.output })
  }
}
