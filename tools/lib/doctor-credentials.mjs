import { createPrivateKey, createPublicKey, webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// The caller provides one origin-bound Peer session through a private pipe.
// Do not discover browser cookies, read host profiles or take secrets on argv.
export async function readDoctorSession(input, origin) {
  if (input.isTTY) throw new Error('请通过受信本机程序的私有管道传入宿主会话')
  let size = 0
  const chunks = []
  for await (const chunk of input) {
    size += chunk.length
    if (size > 16384) throw new Error('宿主会话输入过长')
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('宿主会话输入格式无效') }
  if (data?.origin !== origin) throw new Error('宿主会话与目标地址不一致')
  if (typeof data.cookie !== 'string' || !/^[\x21-\x7e]+(?:; [\x21-\x7e]+)*$/u.test(data.cookie) ||
      !data.cookie.split('; ').every(pair => /^[\w.-]+=[^;,\s]+$/u.test(pair))) {
    throw new Error('宿主会话格式无效')
  }
  return { cookie: data.cookie, passphrase: data.passphrase }
}

function decode(value, size) {
  if (typeof value !== 'string') throw new Error()
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.length !== size || bytes.toString('base64url') !== value) throw new Error()
  return bytes
}

// Same fixed v1 parameters as src/client/owner-credential.ts.
async function decrypt(bundle, passphrase) {
  if (bundle.format !== 'psyche-owner-key/v1' || typeof passphrase !== 'string' ||
      passphrase.trim().length < 16 || passphrase.length > 256) throw new Error()
  const publicKey = decode(bundle.publicKey, 44)
  const salt = decode(bundle.salt, 16)
  const iv = decode(bundle.iv, 12)
  const cipher = decode(bundle.ciphertext, 64)
  const secret = Buffer.from(passphrase)
  const { subtle } = webcrypto
  try {
    const seed = await subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveKey'])
    const key = await subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600000, salt },
      seed, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
    const additionalData = Buffer.from(bundle.format + '\n' + bundle.publicKey)
    const plain = Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData, tagLength: 128 }, key, cipher))
    try {
      const signer = createPrivateKey({ format: 'der', type: 'pkcs8', key: plain })
      if (!createPublicKey(signer).export({ type: 'spki', format: 'der' }).equals(publicKey)) throw new Error()
      return signer
    } finally { plain.fill(0) }
  } finally { secret.fill(0) }
}

export async function readDoctorKey(file, passphrase) {
  try {
    const contents = await readFile(file)
    try {
      if (contents.length > 2048) throw new Error()
      const key = contents.toString('utf8').trimStart().startsWith('{')
        ? await decrypt(JSON.parse(contents.toString('utf8')), passphrase)
        : createPrivateKey(contents)
      if (key.asymmetricKeyType !== 'ed25519') throw new Error()
      return key
    } finally { contents.fill(0) }
  } catch { throw new Error('无法读取 Ed25519 Owner 凭据，请检查文件和解锁口令') }
}
