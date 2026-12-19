import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadOrCreateRecallKey } from 'dsh-psyche-core'

type Dialogue = { input: string; text: string }
type Binding = { dataDir: string; owner: string; identity: string }
const unavailable = () => new Error('ECOSYSTEM_PET_HISTORY_UNAVAILABLE')

/** A local display cache, outside the portable archive and the model context. */
export function openPetHistory(authority: () => Binding | null) {
  const binding = authority()
  if (!binding) throw unavailable()
  const { dataDir, owner, identity } = binding
  const aad = Buffer.from(JSON.stringify(['pet-dialogue:v1', owner, identity]))
  const key = createHmac('sha256', loadOrCreateRecallKey(dataDir).key).update('psyche:pet-history:v1').digest()
  const file = join(dataDir, 'pet-history.bin')
  const check = () => {
    const now = authority()
    if (!now || now.owner !== owner || now.identity !== identity || now.dataDir !== dataDir) throw unavailable()
  }
  let entries: Dialogue[] = []
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat) {
    if (!stat.isFile() || stat.size < 28 || stat.size > 180_000) throw unavailable()
    const bytes = readFileSync(file)
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decipher.setAAD(aad)
    decipher.setAuthTag(bytes.subarray(-16))
    entries = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'))
    if (!Array.isArray(entries) || entries.length > 5 || entries.some(row =>
      typeof row?.input !== 'string' || row.input.length > 1200 || typeof row.text !== 'string' || row.text.length > 4000)) {
      throw unavailable()
    }
  }
  return {
    view() {
      check()
      return entries.map(({ input, text }) => ({ input, text }))
    },
    append(input: string, text: string) {
      check()
      // Keep the completed reply visible during the grant even on disk failure.
      entries = [...entries, { input, text }].slice(-5)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad)
      const sealed = Buffer.concat([iv, cipher.update(JSON.stringify(entries), 'utf8'), cipher.final(), cipher.getAuthTag()])
      const staging = file + '.' + randomUUID() + '.tmp'
      try {
        writeFileSync(staging, sealed, { flag: 'wx', mode: 0o600 })
        check()
        renameSync(staging, file)
      } finally {
        rmSync(staging, { force: true })
      }
    },
    clear() {
      check()
      rmSync(file, { force: true })
      entries = []
    },
  }
}
