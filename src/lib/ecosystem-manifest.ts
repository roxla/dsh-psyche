import { defineCapabilityProtocol } from '@dsh-std/connection'
import { ProtocolCatalog, type ProtocolRequirement } from '@dsh-std/core'
import { defineManifest, projectManifest, type PluginManifestInput } from '@dsh-std/manifest'
import { PSYCHE_PROTOCOLS, VOICE_BUSINESS_OPERATIONS, type VoiceBusinessPermission, type PsycheProtocol, type PsycheWireValue, type PsycheSkillDeclaration } from 'dsh-psyche-contract'

export const ECOSYSTEM_SDK_VERSION = '0.1.1'
const CAPABILITIES_LANE = 'x-psyche.capabilities'
const FIELD_KEY = /^[a-z][a-z0-9-]{0,47}$/
const DOMAINS = Object.values(PSYCHE_PROTOCOLS)

export type EcosystemPermission = VoiceBusinessPermission | 'capability.public' | 'settings.write' | 'channel.qq' | 'persona.dialogue' | 'persona.playback'
  | 'persona.recording' | 'persona.history' | 'persona.stickers' | 'channel.preview' | 'intake.review'
export type SettingValue = boolean | number | string | string[]
export type SettingField = {
  key: string; label: string; persistent?: true; readOnly?: true
  group?: string; help?: string; defaultValue?: SettingValue
  visibleWhen?: { key: string; equals: boolean | string }
} & (
  | { type: 'boolean' | 'time-range' | 'secret-ref' | 'file-ref' }
  | { type: 'text'; maxLength: number }
  | { type: 'number' | 'slider'; min: number; max: number }
  | { type: 'enum' | 'radio' | 'multi'; options: readonly { value: string; label: string }[] }
)
export interface CapabilityOffer {
  protocol: PsycheProtocol
  operations: readonly string[]
}
export type EcosystemRequirement = ProtocolRequirement & { operations?: readonly string[] }

export interface EcosystemDescriptor {
  component: string
  version: string
  label: string
  facet: string
  capabilities: readonly CapabilityOffer[]
  requires: readonly EcosystemRequirement[]
  permissions: readonly EcosystemPermission[]
  skill?: PsycheSkillDeclaration
  settings: readonly SettingField[]
  compatible: boolean
  supportedByHost: boolean
}

const PERMISSIONS = new Map<string, string>([
  ...VOICE_BUSINESS_OPERATIONS.flatMap(operation => [
    [operation + '.provide', 'own-media'] as const, [operation + '.use', 'own-media'] as const,
  ]),
  ['capability.public', 'public'],
  ['settings.write', 'local-config'],
  ['channel.qq', 'qq-runtime'],
  ['channel.preview', 'owner-read'],
  ['intake.review', 'personal-source'],
  ['persona.dialogue', 'own-conversation'],
  ['persona.playback', 'own-reply'],
  ['persona.stickers', 'local-preview'],
  ['persona.recording', 'own-draft'],
  ['persona.history', 'recent-dialogue'],
])

export function protocolKey(protocol: PsycheProtocol): string {
  return `${protocol.apiVersion}/${protocol.kind}`
}

export function createEcosystemCatalog(): ProtocolCatalog {
  const catalog = new ProtocolCatalog({ name: 'psyche', version: ECOSYSTEM_SDK_VERSION })
  for (const coordinate of DOMAINS) {
    catalog.register(defineCapabilityProtocol({ ...coordinate, multipleProviders: true }))
  }
  return catalog
}

export function dataRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('INVALID_ECOSYSTEM_OBJECT')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new TypeError('INVALID_ECOSYSTEM_OBJECT')
  return value as Record<string, unknown>
}

/** Bound input and output for each operation. Snapshot data before handing it to another participant. */
export function ecosystemWire(value: unknown, byteLimit = 16_384): PsycheWireValue {
  let nodes = 0
  let stringBytes = 0
  const visit = (input: unknown, depth: number): PsycheWireValue => {
    if (++nodes > 512 || depth > 12) throw new TypeError('ECOSYSTEM_PAYLOAD_LIMIT')
    if (input === null || typeof input === 'boolean') return input
    if (typeof input === 'number' && Number.isFinite(input)) return input
    if (typeof input === 'string') {
      stringBytes += Buffer.byteLength(input)
      if (stringBytes > byteLimit) throw new TypeError('ECOSYSTEM_PAYLOAD_LIMIT')
      return input
    }
    if (Array.isArray(input)) {
      if (input.length > 128) throw new TypeError('ECOSYSTEM_PAYLOAD_LIMIT')
      return Array.from(input, member => visit(member, depth + 1))
    }
    const entries = Object.entries(dataRecord(input))
    if (entries.length > 128) throw new TypeError('ECOSYSTEM_PAYLOAD_LIMIT')
    return Object.fromEntries(entries.map(([key, member]) => {
      if (key.length > 256 || ['__proto__', 'prototype', 'constructor'].includes(key)) {
        throw new TypeError('INVALID_ECOSYSTEM_OBJECT')
      }
      return [key, visit(member, depth + 1)]
    }))
  }
  const snapshot = visit(value, 0)
  if (Buffer.byteLength(JSON.stringify(snapshot)) > byteLimit) throw new TypeError('ECOSYSTEM_PAYLOAD_LIMIT')
  return snapshot
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError('INVALID_ECOSYSTEM_TEXT')
  }
  return value.trim()
}

function skillBundle(input: unknown) {
  const value = dataRecord(input)
  if (Object.keys(value).sort().join(',') !== 'key,sha256,source,version') throw new TypeError('INVALID_ECOSYSTEM_SKILL_BUNDLE')
  const { key, source, version, sha256 } = value
  if (typeof key !== 'string' || key.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) ||
      typeof version !== 'string' || typeof source !== 'string' ||
      ![source, version].every(s => /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(s)) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw new TypeError('INVALID_ECOSYSTEM_SKILL_BUNDLE')
  return Object.freeze({ key, source, version, sha256 })
}

function skillPage(input: unknown) {
  const page = dataRecord(input)
  const url = new URL(text(page.url, 2048))
  const sha256 = text(page.sha256, 64)
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.href.includes('?') || url.href.includes('#') || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new TypeError('INVALID_ECOSYSTEM_SKILL_PAGE')
  }
  return Object.freeze({ url: url.href, sha256 })
}

function readField(input: unknown): SettingField {
  const field = dataRecord(input)
  const key = text(field.key, 48)
  if (!FIELD_KEY.test(key)) throw new TypeError('INVALID_ECOSYSTEM_FIELD')
  const label = text(field.label, 80)
  const basis = { key, label, ...(field.persistent === true ? { persistent: true as const } : {}) }
  if (['prototype', 'constructor'].includes(key) ||
      (field.readOnly !== undefined && typeof field.readOnly !== 'boolean') ||
      (field.persistent !== undefined && typeof field.persistent !== 'boolean') ||
      (field.persistent === true && (field.readOnly === true || ['text', 'time-range', 'multi', 'secret-ref', 'file-ref'].includes(String(field.type))))) {
    throw new TypeError('INVALID_ECOSYSTEM_FIELD')
  }
  if (field.type === 'secret-ref' || field.type === 'file-ref') {
    if (field.defaultValue !== undefined && field.defaultValue !== '') throw new TypeError('INVALID_ECOSYSTEM_FIELD')
    return { ...basis, type: field.type }
  }
  if (field.type === 'boolean' || field.type === 'time-range') return { ...basis, type: field.type }
  if (field.type === 'text' && Number.isSafeInteger(field.maxLength) && Number(field.maxLength) >= 1 && Number(field.maxLength) <= 256) {
    return { ...basis, type: 'text', maxLength: Number(field.maxLength) }
  }
  if ((field.type === 'number' || field.type === 'slider') && Number.isSafeInteger(field.min) && Number.isSafeInteger(field.max) &&
      Number(field.min) <= Number(field.max)) {
    return { ...basis, type: field.type, min: Number(field.min), max: Number(field.max) }
  }
  if ((field.type === 'enum' || field.type === 'radio' || field.type === 'multi') && Array.isArray(field.options) && field.options.length > 0 && field.options.length <= 24) {
    const options = field.options.map((input: unknown) => {
      const option = dataRecord(input)
      const value = text(option.value, 48)
      if (!FIELD_KEY.test(value)) throw new TypeError('INVALID_ECOSYSTEM_FIELD')
      return { value, label: text(option.label, 80) }
    })
    if (new Set(options.map(option => option.value)).size === options.length) return { ...basis, type: field.type, options }
  }
  throw new TypeError('INVALID_ECOSYSTEM_FIELD')
}

function readFields(inputs: unknown[]): SettingField[] {
  const fields: SettingField[] = []
  for (const input of inputs) {
    const data = dataRecord(input)
    const field = readField(data)
    if (data.group !== undefined) field.group = text(data.group, 48)
    if (data.help !== undefined) field.help = text(data.help, 180)
    if (data.readOnly === true) field.readOnly = true
    if (data.defaultValue !== undefined) field.defaultValue = settingValue(field, data.defaultValue)
    if (data.visibleWhen !== undefined) {
      const condition = dataRecord(data.visibleWhen)
      const source = fields.find(item => item.key === condition.key)
      if (!source || source.visibleWhen || !['boolean', 'enum', 'radio'].includes(source.type)) {
        throw new TypeError('INVALID_ECOSYSTEM_CONDITION')
      }
      field.visibleWhen = { key: source.key, equals: settingValue(source, condition.equals) as boolean | string }
    }
    fields.push(field)
  }
  return fields
}

export function settingValue(field: SettingField, value: unknown): SettingValue {
  if ((field.type === 'secret-ref' || field.type === 'file-ref') && typeof value === 'string' &&
      (value === '' || /^ref-[a-f0-9]{32}$/.test(value))) return value
  if (field.type === 'text' && typeof value === 'string' && value.length <= field.maxLength &&
      !/[\u0000-\u001f\u007f]/u.test(value)) return value
  if (field.type === 'time-range' && typeof value === 'string' &&
      /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) &&
      value.slice(0, 5) !== value.slice(6)) return value
  if (field.type === 'multi' && Array.isArray(value) && value.length <= field.options.length &&
      new Set(value).size === value.length && value.every(v => field.options.some(option => option.value === v))) {
    return field.options.map(option => option.value).filter(key => value.includes(key))
  }
  if (field.type === 'boolean' && typeof value === 'boolean') return value
  if ((field.type === 'enum' || field.type === 'radio') && typeof value === 'string' && field.options.some(option => option.value === value)) return value
  if ((field.type === 'number' || field.type === 'slider') && typeof value === 'number' && Number.isSafeInteger(value) && value >= field.min && value <= field.max) {
    return value
  }
  throw new TypeError('INVALID_ECOSYSTEM_VALUE')
}

/** References belong to the currently active participant and stay out of portable preferences. */
export function settingReferences(field: SettingField, result: Record<string, unknown>) {
  if (field.type !== 'secret-ref' && field.type !== 'file-ref') return undefined
  const raw = dataRecord(result.$references)[field.key]
  if (!Array.isArray(raw) || raw.length > 24) throw new TypeError('INVALID_ECOSYSTEM_REFERENCES')
  const used = new Set<string>()
  return raw.map(item => {
    const option = dataRecord(item)
    const value = settingValue(field, option.value)
    const label = text(option.label, 80)
    if (typeof value !== 'string' || !value || used.has(value) || /[\\/:]/u.test(label)) {
      throw new TypeError('INVALID_ECOSYSTEM_REFERENCES')
    }
    used.add(value)
    if (field.type === 'file-ref' && typeof option.sha256 === 'string' && /^[a-f0-9]{64}$/.test(option.sha256)) {
      return { value, label, sha256: option.sha256 }
    }
    return { value, label }
  })
}

export function settingApplication(field: SettingField, result: Record<string, unknown>) {
  if (result.$application === undefined) return undefined
  const state = dataRecord(result.$application)[field.key]
  if (state === undefined || state === 'applied' || state === 'pending' || state === 'restart' || state === 'failed') return state
  throw new TypeError('INVALID_ECOSYSTEM_APPLICATION')
}

function readOperations(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 24) throw new TypeError('INVALID_ECOSYSTEM_CAPABILITIES')
  const operations = value.map(item => text(item, 48))
  if (!operations.every(op => FIELD_KEY.test(op)) || new Set(operations).size !== operations.length) {
    throw new TypeError('INVALID_ECOSYSTEM_CAPABILITIES')
  }
  return operations
}

export function readEcosystemManifest(input: unknown, catalog: ProtocolCatalog): EcosystemDescriptor {
  const manifest = defineManifest(ecosystemWire(input) as unknown as PluginManifestInput)
  const projected = projectManifest(manifest)
  const facet = projected.spec.facets[0]
  const permissions: EcosystemPermission[] = []
  let supportedByHost = true
  for (const item of manifest.permissions ?? []) {
    if (PERMISSIONS.get(item.name) !== item.scope) {
      supportedByHost = false
      continue
    }
    permissions.push(item.name as EcosystemPermission)
  }
  let skill: PsycheSkillDeclaration | undefined
  const capabilities: CapabilityOffer[] = []
  let settings: SettingField[] = []
  let compatible = manifest.facets.host.apiVersion === 'v1alpha1'
  const seen = new Set<string>()
  const rows = manifest.contributes?.[CAPABILITIES_LANE] ?? []
  if (rows.length === 0 || rows.length > 16) throw new TypeError('INVALID_ECOSYSTEM_CAPABILITIES')
  for (const row of rows) {
    const contribution = dataRecord(row)
    const protocol = { apiVersion: text(contribution.apiVersion, 100), kind: text(contribution.kind, 54) }
    const key = protocolKey(protocol)
    if (seen.has(key)) throw new TypeError('DUPLICATE_ECOSYSTEM_CAPABILITY')
    seen.add(key)
    if (!catalog.resolve(protocol)) compatible = false
    const spec = dataRecord(contribution.spec)
    const operations = readOperations(spec.operations)
    if (key === protocolKey(PSYCHE_PROTOCOLS.skill)) {
      if (rows.length !== 1 || operations.length !== 1 || operations[0] !== 'run' ||
          permissions.length !== 1 || permissions[0] !== 'capability.public' || facet.protocols?.requires?.length) {
        throw new TypeError('INVALID_ECOSYSTEM_SKILL')
      }
      const declaration = dataRecord(spec.skill)
      skill = {
        ...(declaration.bundle === undefined ? {} : { bundle: skillBundle(declaration.bundle) }),
        purpose: text(declaration.purpose, 240), risk: text(declaration.risk, 240),
        evidence: text(declaration.evidence, 320),
        ...(declaration.evidencePage === undefined ? {} : { evidencePage: skillPage(declaration.evidencePage) }),
        sample: text(declaration.sample, 256), expected: text(declaration.expected, 256),
      }
    }
    if (key === protocolKey(PSYCHE_PROTOCOLS.settings)) {
      if (!operations.includes('read') || !operations.every(op => op === 'read' || op === 'write') ||
          !Array.isArray(spec.fields) || spec.fields.length === 0 || spec.fields.length > 16) {
        throw new TypeError('INVALID_ECOSYSTEM_SETTINGS')
      }
      settings = readFields(spec.fields)
      if (new Set(settings.map(field => field.key)).size !== settings.length) throw new TypeError('INVALID_ECOSYSTEM_SETTINGS')
    }
    capabilities.push({ protocol, operations })
  }
  if (permissions.includes('intake.review')) {
    const intake = capabilities.find(item => protocolKey(item.protocol) === protocolKey(PSYCHE_PROTOCOLS.intake))
    if (intake?.operations.length !== 1 || intake.operations[0] !== 'preview-source') {
      throw new TypeError('INVALID_ECOSYSTEM_INTAKE_REVIEW')
    }
  }
  if (permissions.includes('channel.preview')) {
    const channel = capabilities.find(item => protocolKey(item.protocol) === protocolKey(PSYCHE_PROTOCOLS.channel))
    if (!channel?.operations.includes('status') || permissions.includes('channel.qq') ||
        channel.operations.some(operation => operation !== 'status' && operation !== 'recent')) {
      throw new TypeError('INVALID_ECOSYSTEM_CHANNEL_PREVIEW')
    }
  }
  const requires: EcosystemRequirement[] = (facet.protocols?.requires ?? []).map(({ apiVersion, kind, optional }) => ({
    apiVersion, kind, ...(optional === true ? { optional } : {}),
  }))
  if (requires.length > 16 || new Set(requires.map(protocolKey)).size !== requires.length) {
    throw new TypeError('INVALID_ECOSYSTEM_CAPABILITIES')
  }
  for (const row of manifest.contributes?.['x-psyche.dependencies'] ?? []) {
    const item = dataRecord(row)
    const requirement = requires.find(req => req.apiVersion === item.apiVersion && req.kind === item.kind)
    if (!requirement || requirement.operations) throw new TypeError('INVALID_ECOSYSTEM_DEPENDENCY')
    requirement.operations = readOperations(dataRecord(item.spec).operations)
  }
  return {
    component: text(projected.metadata.name, 120), version: text(projected.metadata.version, 64),
    label: text(projected.metadata.displayName ?? projected.metadata.name, 100), facet: facet.name,
    skill, capabilities, requires, permissions: [...new Set(permissions)], settings, compatible, supportedByHost,
  }
}
