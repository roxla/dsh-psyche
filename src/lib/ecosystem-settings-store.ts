import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PROFILE_SETTINGS_DIRECTORY, readProfileSettingFile } from 'dsh-psyche-core'
import { settingValue, type SettingField } from './ecosystem-manifest.js'

function profileValue(field: SettingField, raw: unknown) {
  const value = settingValue(field, raw)
  if (!field.persistent || Array.isArray(value)) throw new Error('ECOSYSTEM_INVALID_FIELD')
  return value
}

export function createEcosystemSettingsStore(dataDir: () => string) {
  const pathFor = (participant: string, key: string) => join(dataDir(), PROFILE_SETTINGS_DIRECTORY,
    createHash('sha256').update(JSON.stringify([participant, key])).digest('hex') + '.json')
  function readScalar(participant: string, key: string) {
    try {
      return readProfileSettingFile(pathFor(participant, key)).value
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw new Error('ECOSYSTEM_SETTING_READ_FAILED')
    }
  }
  return {
    readScalar,
    read(participant: string, fields: readonly SettingField[]): Record<string, boolean | number | string> {
      const saved = Object.create(null) as Record<string, boolean | number | string>
      for (const field of fields) {
        if (!field.persistent) continue
        try {
          const value = readScalar(participant, field.key)
          if (value !== undefined) saved[field.key] = profileValue(field, value)
        } catch { /* A missing, corrupt or obsolete field falls back to its default. */ }
      }
      return saved
    },
    write(participant: string, field: SettingField, value: boolean | number | string): void {
      const file = pathFor(participant, field.key)
      const staging = `${file}.${randomUUID()}.tmp`
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(staging, JSON.stringify({ version: 1, value: profileValue(field, value) }), { flag: 'wx', mode: 0o600 })
        renameSync(staging, file)
      } catch {
        throw new Error('ECOSYSTEM_SETTING_PERSIST_FAILED')
      } finally {
        try { rmSync(staging, { force: true }) } catch { /* Cleanup must preserve the write result. */ }
      }
    },
  }
}
