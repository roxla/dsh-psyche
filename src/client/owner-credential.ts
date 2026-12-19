// Version 1 fixes the KDF and cipher parameters. Files never select their own KDF cost.
const OWNER_CREDENTIAL_FORMAT = 'psyche-owner-key/v1'
const OWNER_CREDENTIAL_EXT = '.psyche-owner'
const OWNER_CREDENTIAL_PASSPHRASE_MIN = 16
const OWNER_CREDENTIAL_PASSPHRASE_MAX = 256
const OWNER_CREDENTIAL_FILE_LIMIT = 2048

interface EncryptedOwnerCredential {
  format: typeof OWNER_CREDENTIAL_FORMAT
  publicKey: string
  salt: string
  iv: string
  ciphertext: string
}

function credentialEncode(value: Uint8Array): string {
  return ownerBase64Url(String.fromCharCode(...value))
}

function credentialDecode(value: unknown, byteCount: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error('E_OWNER_KEY_FORMAT')
  const bytes = Uint8Array.from(atob(value.replace(/-/gu, '+').replace(/_/gu, '/')), char => char.charCodeAt(0))
  if (bytes.length !== byteCount || credentialEncode(bytes) !== value) throw new Error('E_OWNER_KEY_FORMAT')
  return bytes
}

async function credentialKey(passphrase: string, salt: Uint8Array<ArrayBuffer>, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (passphrase.trim().length < OWNER_CREDENTIAL_PASSPHRASE_MIN || passphrase.length > OWNER_CREDENTIAL_PASSPHRASE_MAX) {
    throw new Error('E_OWNER_PASSPHRASE')
  }
  const bytes = new TextEncoder().encode(passphrase)
  const subtle = globalThis.crypto.subtle
  try {
    const seed = await subtle.importKey('raw', bytes, 'PBKDF2', false, ['deriveKey'])
    return await subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt }, seed,
      { name: 'AES-GCM', length: 256 }, false, [usage])
  } finally { bytes.fill(0) }
}

function credentialCipher(iv: Uint8Array<ArrayBuffer>, publicKey: string): AesGcmParams {
  return { name: 'AES-GCM', iv, tagLength: 128, additionalData: new TextEncoder().encode(`${OWNER_CREDENTIAL_FORMAT}\n${publicKey}`) }
}

async function createEncryptedOwnerCredential(passphrase: string): Promise<EncryptedOwnerCredential> {
  const crypto = globalThis.crypto
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await credentialKey(passphrase, salt, 'encrypt')
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])
  const publicKey = credentialEncode(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)))
  const privateKey = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  try {
    const cipher = await crypto.subtle.encrypt(credentialCipher(iv, publicKey), key, privateKey)
    return { format: OWNER_CREDENTIAL_FORMAT, publicKey, salt: credentialEncode(salt), iv: credentialEncode(iv),
      ciphertext: credentialEncode(new Uint8Array(cipher)) }
  } finally { privateKey.fill(0) }
}

const ownerKeyDigests = new WeakMap<CryptoKey, string>()

async function readPsycheOwnerKey(file: File, passphrase: string): Promise<CryptoKey> {
  if (file.size > OWNER_CREDENTIAL_FILE_LIMIT) throw new Error('E_OWNER_KEY_FORMAT')
  const text = (await file.text()).trim()
  const subtle = globalThis.crypto.subtle
  if (!text.startsWith('{')) {
    if (!/^-----BEGIN PRIVATE KEY-----\s+[A-Za-z0-9+/=\s]+\s+-----END PRIVATE KEY-----$/u.test(text)) throw new Error('E_OWNER_KEY_FORMAT')
    const value = text.replace(/^-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----$/gu, '').replace(/\s+/gu, '')
    const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0))
    try { return await subtle.importKey('pkcs8', bytes, 'Ed25519', false, ['sign']) }
    finally { bytes.fill(0) }
  }
  const bundle: Partial<EncryptedOwnerCredential> = JSON.parse(text)
  if (bundle.format !== OWNER_CREDENTIAL_FORMAT || typeof bundle.publicKey !== 'string') throw new Error('E_OWNER_KEY_FORMAT')
  const publicKeyBytes = credentialDecode(bundle.publicKey, 44)
  const iv = credentialDecode(bundle.iv, 12)
  const salt = credentialDecode(bundle.salt, 16)
  const ciphertext = credentialDecode(bundle.ciphertext, 64)
  const key = await credentialKey(passphrase, salt, 'decrypt')
  const privateKey = new Uint8Array(await subtle.decrypt(credentialCipher(iv, bundle.publicKey), key, ciphertext))
  try {
    const signer = await subtle.importKey('pkcs8', privateKey, 'Ed25519', false, ['sign'])
    const verifier = await subtle.importKey('spki', publicKeyBytes, 'Ed25519', false, ['verify'])
    const proof = new TextEncoder().encode(OWNER_CREDENTIAL_FORMAT)
    const signature = await subtle.sign('Ed25519', signer, proof)
    if (!await subtle.verify('Ed25519', verifier, signature, proof)) throw new Error('E_OWNER_KEY_FORMAT')
    ownerKeyDigests.set(signer, await ownerFingerprint(bundle.publicKey))
    return signer
  } finally { privateKey.fill(0) }
}

async function ownerFingerprint(publicKey: string): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', credentialDecode(publicKey, 44))
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}

function ownerPublicPatch(publicKey: string): string {
  credentialDecode(publicKey, 44)
  return '- id: dsh-psyche\n  config:\n    ownerPublicKey: "' + publicKey + '"\n'
}
