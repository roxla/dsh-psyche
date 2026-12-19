import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const [file] = process.argv.slice(2)
try {
  if (!file) throw new Error('Usage: node tools/psyche-ecosystem-owner-key.mjs OWNER_KEY_FILE')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
  process.stdout.write(`${publicKey.export({ format: 'der', type: 'spki' }).toString('base64url')}\n`)
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
