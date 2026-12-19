import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

export const PROFILE_SETTINGS_DIRECTORY = 'ecosystem-settings'
export const PROFILE_SETTING_FILENAME = /^[a-f0-9]{64}\.json$/u
const MAX_SETTING_BYTES = 512

export function parseProfileSetting(data: Uint8Array): boolean | number | string {
  if (data.byteLength > MAX_SETTING_BYTES) throw new Error('PROFILE_SETTING_INVALID')
  const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== 2 ||
      !Object.hasOwn(parsed, 'version') || !Object.hasOwn(parsed, 'value') ||
      (parsed as { version: unknown }).version !== 1) throw new Error('PROFILE_SETTING_INVALID')
  const value = (parsed as { value: unknown }).value
  if (typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value) ||
      typeof value === 'string' && /^[a-z][a-z0-9-]{0,47}$/u.test(value)) return value
  throw new Error('PROFILE_SETTING_INVALID')
}

export function readProfileSettingFile(path: string): { data: Buffer; value: boolean | number | string } {
  const file = openSync(path, 'r')
  try {
    if (!fstatSync(file).isFile()) throw new Error('PROFILE_SETTING_INVALID')
    const data = Buffer.alloc(MAX_SETTING_BYTES + 1)
    let length = 0
    while (length < data.length) {
      const read = readSync(file, data, length, data.length - length, null)
      if (read === 0) break
      length += read
    }
    const content = data.subarray(0, length)
    return { data: content, value: parseProfileSetting(content) }
  } finally { closeSync(file) }
}
