import { PSYCHE_PROTOCOLS } from 'dsh-psyche-contract'
import { dataRecord } from './ecosystem-manifest.js'

const WEB_TASK_FIELDS = ['id', 'instanceId', 'revision', 'intentionId', 'intentionRevision', 'url', 'goal', 'overridePolicyId']
const ACTIVITY_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u

function exactRecord(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  const record = dataRecord(value)
  if (Object.keys(record).some(key => !fields.includes(key))) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  return record
}

/** Convert a verified Activity request to the existing production action dispatcher. */
export function ownerActivityCommand(body: Record<string, unknown>): Record<string, unknown> {
  exactRecord(body, ['action', 'protocol', 'operation', 'input'])
  const protocol = exactRecord(body.protocol, ['apiVersion', 'kind'])
  if (protocol.apiVersion !== PSYCHE_PROTOCOLS.activity.apiVersion || protocol.kind !== PSYCHE_PROTOCOLS.activity.kind) {
    throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
  switch (body.operation) {
    case 'status':
      if (body.input !== null) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
      return { action: 'activity-status' }
    case 'execute': {
      const input = exactRecord(body.input, [...WEB_TASK_FIELDS, 'requestId'])
      if (typeof input.requestId !== 'string' || !ACTIVITY_ID.test(input.requestId)) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
      return { ...input, action: 'run-web-activity' }
    }
    case 'schedule': {
      const input = exactRecord(body.input, [...WEB_TASK_FIELDS, 'delayMinutes', 'repeatCount', 'repeatHours', 'persistAfterRestart'])
      if (typeof input.delayMinutes !== 'number' || (input.persistAfterRestart !== undefined && typeof input.persistAfterRestart !== 'boolean')) {
        throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
      }
      return { ...input, action: 'schedule-web-activity' }
    }
    case 'cancel': {
      const input = exactRecord(body.input, ['target', 'id'])
      if (typeof input.id !== 'string' || !ACTIVITY_ID.test(input.id)) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
      if (input.target === 'execution') return { action: 'cancel-web-activity', requestId: input.id }
      if (input.target === 'schedule') return { action: 'cancel-web-schedule', scheduleId: input.id }
      throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
    }
    case 'trace': return { ...exactRecord(body.input, ['status', 'range', 'before']), action: 'activity-trace' }
    case 'reflection-export':
      if (body.input !== null) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
      return { action: 'activity-reflection-export' }
    default: throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
  }
}
