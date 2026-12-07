// ── Output shaping: tasks, events and calendars as the JSON the model reads ──

import type { CalDavCalendar, CalDavObject } from '@spy4x/caldav'
import {
  type Alarm,
  AlarmRelated,
  AlarmTriggerKind,
  type CalendarEvent,
  EventStatus,
  type Todo,
  TodoStatus,
} from '@spy4x/time/ical-tasks'
import { formatIcalDate } from './dates.ts'
import type { CalendarInfo, EventDetail, EventSummary, TodoDetail, TodoSummary } from './types.ts'

export const TODO_STATUS_NAMES: Record<TodoStatus, string> = {
  [TodoStatus.NeedsAction]: 'NEEDS-ACTION',
  [TodoStatus.InProcess]: 'IN-PROCESS',
  [TodoStatus.Completed]: 'COMPLETED',
  [TodoStatus.Cancelled]: 'CANCELLED',
}

export const EVENT_STATUS_NAMES: Record<EventStatus, string> = {
  [EventStatus.Tentative]: 'TENTATIVE',
  [EventStatus.Confirmed]: 'CONFIRMED',
  [EventStatus.Cancelled]: 'CANCELLED',
}

/** The calendar an object URL belongs to: its URL without the last segment. */
function parentOf(url: string): string {
  return new URL('.', url).href
}

function triggerText(alarm: Alarm): string | undefined {
  const trigger = alarm.trigger
  if (!trigger) return undefined
  if (trigger.kind === AlarmTriggerKind.Absolute) return formatIcalDate(trigger.at)
  return trigger.related === AlarmRelated.End ? `${trigger.duration} from end` : trigger.duration
}

function reminders(alarms: Alarm[]): { action?: string; trigger?: string }[] {
  return alarms.map((alarm) => {
    const out: { action?: string; trigger?: string } = {}
    if (alarm.action) out.action = alarm.action
    const trigger = triggerText(alarm)
    if (trigger) out.trigger = trigger
    return out
  })
}

/** Drop absent fields so the JSON the model reads stays short. */
export function compact<T extends object>(value: T): T {
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] === undefined) delete value[key]
  }
  return value
}

function parentUid(todo: Todo): string | undefined {
  return todo.relatedTo.find((link) => link.type === 'PARENT')?.uid
}

/** One calendar as `list_calendars` shows it. */
export function calendarInfo(c: CalDavCalendar): CalendarInfo {
  return compact({
    url: c.url,
    displayName: c.displayName,
    components: c.components,
    color: c.color,
    ctag: c.ctag,
    subscribed: c.subscribed,
  })
}

export function todoDetail(todo: Todo, url: string, etag: string | null): TodoDetail {
  return compact({
    url,
    etag,
    calendarUrl: parentOf(url),
    uid: todo.uid,
    summary: todo.summary,
    description: todo.description,
    status: todo.status ? TODO_STATUS_NAMES[todo.status] : undefined,
    priority: todo.priority,
    start: todo.start && formatIcalDate(todo.start),
    due: todo.due && formatIcalDate(todo.due),
    completed: todo.completed && formatIcalDate(todo.completed),
    percentComplete: todo.percentComplete,
    categories: todo.categories,
    parent: parentUid(todo),
    relatedTo: todo.relatedTo,
    rrule: todo.rrule,
    sortOrder: todo.sortOrder,
    reminders: reminders(todo.alarms),
  })
}

/** One task in the compact list `query_todos` returns. */
export function todoSummary(item: Todo, object: CalDavObject, calendar: CalDavCalendar) {
  return compact<TodoSummary>({
    url: object.url,
    etag: object.etag,
    summary: item.summary,
    status: item.status ? TODO_STATUS_NAMES[item.status] : undefined,
    due: item.due && formatIcalDate(item.due),
    priority: item.priority || undefined,
    repeats: item.repeats ? true : undefined,
    calendar: calendar.displayName,
  })
}

export function eventDetail(event: CalendarEvent, url: string, etag: string | null): EventDetail {
  return compact({
    url,
    etag,
    calendarUrl: parentOf(url),
    uid: event.uid,
    summary: event.summary,
    description: event.description,
    location: event.location,
    status: event.status ? EVENT_STATUS_NAMES[event.status] : undefined,
    start: event.start && formatIcalDate(event.start),
    end: event.end && formatIcalDate(event.end),
    duration: event.duration,
    categories: event.categories,
    rrule: event.rrule,
    repeats: event.repeats ? true as const : undefined,
    reminders: reminders(event.alarms),
  })
}

/** One event in the list `query_events` returns. */
export function eventSummary(item: CalendarEvent, object: CalDavObject, calendar: CalDavCalendar) {
  return compact<EventSummary>({
    url: object.url,
    etag: object.etag,
    summary: item.summary,
    start: item.start && formatIcalDate(item.start),
    end: item.end && formatIcalDate(item.end),
    location: item.location,
    status: item.status ? EVENT_STATUS_NAMES[item.status] : undefined,
    repeats: item.repeats ? true : undefined,
    calendar: calendar.displayName,
  })
}
