// ── Engine results: the `{ success, output, error }` every engine call returns ──

import { type CalDavError, CalDavErrorCode, type CalDavResult } from '@spy4x/caldav'
import type { IcalResult } from '@spy4x/time/ical'
import type { EngineError, EngineResult } from './types.ts'

/** What a model reads after a write lost to a change made elsewhere. */
export const CONFLICT_HINT =
  'It changed since it was read: read it again (get_todo / get_event), re-apply the change and ' +
  'retry with the new etag.'

export function ok<T>(output: T): EngineResult<T> {
  return { success: true, output, error: null }
}

export function fail<T>(code: string, message: string): EngineResult<T> {
  return { success: false, output: null, error: { code, message } }
}

function fromCalDav(error: CalDavError): EngineError {
  const code = CalDavErrorCode[error.code] ?? 'Server'
  if (error.code === CalDavErrorCode.Conflict) {
    return { code, message: `${error.message}. ${CONFLICT_HINT}` }
  }
  return { code, message: error.message }
}

export function caldavFail<T>(result: CalDavResult<unknown>): EngineResult<T> {
  return { success: false, output: null, error: fromCalDav(result.error!) }
}

export function icalFail<T>(result: IcalResult<unknown>): EngineResult<T> {
  return fail('Refused', result.error?.message ?? 'the edit was refused')
}
