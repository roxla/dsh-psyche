import type { PsycheWireValue } from 'dsh-psyche-contract'
import { dataRecord } from './ecosystem-manifest.js'

function reference(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:@-]{1,96}$/.test(value)) {
    throw new Error('ECOSYSTEM_INVALID_CHANNEL_RESULT')
  }
  return value
}

function identity(value: unknown) {
  const row = dataRecord(value)
  const account = reference(row.account)
  const generation = reference(row.generation)
  return { account, generation }
}

/** Owner-only, bounded view of an external participant's own untrusted data. */
export async function channelPreview(command: Record<string, unknown>,
  invoke: (operation: string, input: PsycheWireValue) => Promise<PsycheWireValue>) {
  const status = async () => {
    const row = dataRecord(await invoke('status', null))
    if (typeof row.online !== 'boolean') throw new Error('ECOSYSTEM_INVALID_CHANNEL_RESULT')
    return { ...identity(row), online: row.online }
  }
  if (command.operation === 'status') return status()
  if (command.operation !== 'recent') throw new Error('ECOSYSTEM_INVALID_ACTION')

  const expected = identity(command)
  const check = (actual: typeof expected) => {
    if (expected.account !== actual.account || expected.generation !== actual.generation) {
      throw new Error('ECOSYSTEM_CHANNEL_CHANGED')
    }
  }
  const verifyOnline = async () => {
    const current = await status()
    if (!current.online) throw new Error('ECOSYSTEM_CHANNEL_CHANGED')
    check(current)
  }
  await verifyOnline()
  const limit = 5
  const result = dataRecord(await invoke('recent', { ...expected, limit }))
  check(identity(result))
  if (!Array.isArray(result.messages) || result.messages.length > limit) throw new Error('ECOSYSTEM_INVALID_CHANNEL_RESULT')
  const ids = new Set<string>()
  const messages = result.messages.map(value => {
    const row = dataRecord(value)
    check(identity(row))
    const id = reference(row.id)
    const sender = reference(row.sender)
    if (ids.has(id) || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 500 ||
        typeof row.at !== 'number' || !Number.isSafeInteger(row.at) || row.at < 0 || row.at > 8_640_000_000_000_000) {
      throw new Error('ECOSYSTEM_INVALID_CHANNEL_RESULT')
    }
    ids.add(id)
    return { id, sender, text: row.text, at: row.at }
  })
  await verifyOnline()
  return { ...expected, online: true, messages }
}
