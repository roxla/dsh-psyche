import { PSYCHE_PROTOCOLS, VOICE_BUSINESS_OPERATIONS, type VoiceBusinessOperation, type PsycheActivationContext, type PsycheCapabilityCall,
  type PsycheParticipant, type PsycheWireValue, type PsycheSkillDeclaration } from 'dsh-psyche-contract'

export { PSYCHE_PROTOCOLS, VOICE_BUSINESS_OPERATIONS }
export type { PsycheParticipant, PsycheActivationContext, PsycheCapabilityCall, PsycheWireValue }

export type Domain = keyof typeof PSYCHE_PROTOCOLS
export type Handler = (call: PsycheCapabilityCall) => PsycheWireValue | Promise<PsycheWireValue>
export type Operations = Partial<Record<Domain, Record<string, Handler>>>

export type Field = {
  key: string
  label: string
  group?: string
  help?: string
  visibleWhen?: { key: string; equals: string | boolean }
  readOnly?: boolean
  persistent?: boolean
  defaultValue?: number | string | boolean | readonly string[]
} & (
  | { type: 'boolean' | 'time-range' | 'file-ref' | 'secret-ref' }
  | { type: 'number' | 'slider'; min: number; max: number }
  | { type: 'text'; maxLength: number }
  | { type: 'enum' | 'radio' | 'multi'; options: readonly { label: string; value: string }[] }
)

export interface ParticipantOptions {
  id: string
  name: string
  version: string
  entry: string
  voice?: { provide?: readonly VoiceBusinessOperation[]; use?: readonly VoiceBusinessOperation[] }
  channelPreview?: boolean
  intakeReview?: boolean
  skill?: PsycheSkillDeclaration
  readSkillBundle?: PsycheParticipant['readSkillBundle']
  fields?: readonly Field[]
  requires?: readonly { domain: Domain; optional?: boolean; operations?: readonly string[] }[]
  operations: Partial<Record<Domain, readonly string[]>>
  activate(context: PsycheActivationContext): Operations | Promise<Operations>
}

function validateOperations(operations: readonly string[]) {
  if (!Array.isArray(operations) || !operations.length || operations.length > 24 ||
      new Set(operations).size !== operations.length ||
      operations.some(op => typeof op !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(op))) {
    throw new TypeError('SDK_INVALID_OPERATION')
  }
}

/** Register only the operations named in the descriptor. Authority stays with the host. */
export function defineParticipant(options: ParticipantOptions): PsycheParticipant {
  const declared = new Map<string, { domain: Domain; operations: string[] }>()
  const offers = Object.keys(options.operations).map(key => {
    if (!Object.hasOwn(PSYCHE_PROTOCOLS, key)) throw new TypeError('SDK_UNKNOWN_DOMAIN')
    const domain = key as Domain
    const protocol = PSYCHE_PROTOCOLS[domain]
    const operations = [...(options.operations[domain] ?? [])]
    validateOperations(operations)
    declared.set(protocol.apiVersion, { domain, operations })
    return { ...protocol, id: options.id + '.' + domain, name: domain,
      spec: { operations, ...(domain === 'skill' ? { skill: options.skill } : {}), ...(domain === 'settings' ? { fields: options.fields } : {}) } }
  })
  if (Boolean(options.operations.skill) !== Boolean(options.skill) ||
      (options.skill && (offers.length !== 1 || options.requires?.length ||
        options.operations.skill?.length !== 1 || options.operations.skill[0] !== 'run'))) {
    throw new TypeError('SDK_INVALID_SKILL')
  }
  if (offers.length === 0 || Boolean(options.operations.settings) !== Boolean(options.fields?.length) ||
      (options.operations.settings && !options.operations.settings.includes('read'))) {
    throw new TypeError('SDK_INVALID_CONTRIBUTION')
  }
  const permissions = [{ name: 'capability.public', scope: 'public' }]
  if (options.intakeReview) {
    if (options.operations.intake?.length !== 1 || options.operations.intake[0] !== 'preview-source') {
      throw new TypeError('SDK_INVALID_INTAKE_REVIEW')
    }
    permissions.push({ name: 'intake.review', scope: 'personal-source' })
  }
  if (options.channelPreview) {
    const channel = options.operations.channel
    if (!channel?.includes('status') || channel.some(operation => operation !== 'status' && operation !== 'recent')) {
      throw new TypeError('SDK_INVALID_CHANNEL_PREVIEW')
    }
    permissions.push({ name: 'channel.preview', scope: 'owner-read' })
  }
  if (options.operations.settings?.includes('write')) permissions.push({ name: 'settings.write', scope: 'local-config' })
  const requiredOperations = new Map<Domain, readonly string[]>()
  const domains = new Set<Domain>()
  const contracts = (options.requires ?? []).map(({ domain, optional, operations }) => {
    if (domains.has(domain)) throw new TypeError('SDK_DUPLICATE_DEPENDENCY')
    domains.add(domain)
    if (operations !== undefined) {
      validateOperations(operations)
      requiredOperations.set(domain, operations)
    }
    if (!Object.hasOwn(PSYCHE_PROTOCOLS, domain)) throw new TypeError('SDK_UNKNOWN_DOMAIN')
    return { ...PSYCHE_PROTOCOLS[domain], ...(optional ? { optional } : {}) }
  })
  for (const role of ['provide', 'use'] as const) {
    const declaredMedia = role === 'provide' ? options.operations.media : requiredOperations.get('media')
    for (const operation of new Set(options.voice?.[role])) {
      if (!VOICE_BUSINESS_OPERATIONS.includes(operation) || !declaredMedia?.includes(operation)) {
        throw new TypeError('SDK_INVALID_VOICE_PERMISSION')
      }
      permissions.push({ name: operation + '.' + role, scope: 'own-media' })
    }
  }
  const pinned = options.skill?.bundle?.sha256
  const readSkillBundle = options.readSkillBundle
  if (!!options.skill?.bundle !== (typeof readSkillBundle === 'function') ||
      (options.skill?.bundle && !/^[a-f0-9]{64}$/.test(pinned ?? ''))) throw new TypeError('SDK_INVALID_SKILL_BUNDLE')
  const manifest = structuredClone({
    $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
    manifestVersion: '0.15', id: options.id, name: options.name, version: options.version,
    facets: { host: { entry: options.entry, apiVersion: 'v1alpha1' } }, permissions,
    ...(contracts.length ? { requires: { contracts } } : {}),
    contributes: {
      'x-psyche.capabilities': offers,
      ...(requiredOperations.size ? {
        'x-psyche.dependencies': [...requiredOperations].map(([domain, operations]) => ({
          ...PSYCHE_PROTOCOLS[domain], id: options.id + '.requires-' + domain, name: domain, spec: { operations },
        })),
      } : {}),
    },
  })
  return {
    manifest,
    ...(readSkillBundle ? { readSkillBundle } : {}),
    async activate(context) {
      if (pinned && context.verifiedSkillBundle !== pinned) throw new Error('SDK_SKILL_BUNDLE_REQUIRED')
      context.signal.throwIfAborted()
      const implementation = await options.activate(context)
      context.signal.throwIfAborted()
      const routes = new Map<string, Handler>()
      for (const [version, { domain, operations }] of declared) {
        const handlers = implementation[domain]
        for (const op of operations) {
          if (!handlers || !Object.hasOwn(handlers, op) || typeof handlers[op] !== 'function') {
            throw new TypeError('SDK_MISSING_HANDLER')
          }
          routes.set(version + '/' + op, handlers[op])
        }
      }
      return {
        async invoke(call) {
          const offer = declared.get(call.protocol.apiVersion)
          const handler = routes.get(call.protocol.apiVersion + '/' + call.operation)
          if (!offer || call.protocol.kind !== PSYCHE_PROTOCOLS[offer.domain].kind || !handler) {
            throw new Error('SDK_UNDECLARED_OPERATION')
          }
          const signal = AbortSignal.any([context.signal, call.signal])
          signal.throwIfAborted()
          const result = await handler({ ...call, signal })
          signal.throwIfAborted()
          return result
        },
      }
    },
  }
}
