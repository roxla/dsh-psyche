import { DAILY_SPEECH_LIMIT, speechExpression, speechSegments, validateVoicePayload } from './ecosystem-voice.js'
import { verifiedSkillPage } from './web-import-source.js'
import { appendSkillReview, readSkillReview, detectExternalInstructionRisk, type Db } from 'dsh-psyche-core'
import { createHash, randomUUID } from 'node:crypto'
import { defineProtocolDeclaration } from '@dsh-std/core'
import { PSYCHE_PROTOCOLS, VOICE_BUSINESS_OPERATIONS, type PsycheCapabilityRuntime, type PsycheEcosystemService, type PsycheParticipant,
  type PsycheParticipantRegistration, type PsychePersonaDialogue, type PsychePersonaPresence, type PsycheProtocol,
  type PsycheWireValue } from 'dsh-psyche-contract'
import { createEcosystemCatalog, dataRecord, ecosystemWire, protocolKey, readEcosystemManifest, settingApplication, settingReferences, settingValue,
  type CapabilityOffer, type EcosystemDescriptor, type EcosystemPermission, type EcosystemRequirement } from './ecosystem-manifest.js'
import { guardSharedSnapshot, MEMORY_COMPONENT, SEARCH_SHARED } from './ecosystem-memory.js'
import { PROJECT_CONTEXT_OPERATION, PROJECT_MCP_COMPONENT, PROJECT_SUBMISSION_OPERATION, projectMemoryRequest,
  type ProjectMemoryAccess, type ProjectMemoryScope } from './ecosystem-project.js'
import type { ActivityBudgetAction, ProjectIntakeScope, RunBudgetedActivity } from 'dsh-psyche-core'
import { readEcosystemRecognizers, readEcosystemVoices, synthesizeEcosystemVoice, transcribeEcosystemVoice, VOICE_CLONE_OPERATION, VOICE_CLONE_STATUS_OPERATION, VOICE_PRELOAD_OPERATION, VOICE_COMPONENT, VOICE_LIST_OPERATION, VOICE_OUTPUT_LIMIT, VOICE_PREVIEW_OPERATION, VOICE_RECOGNIZERS_OPERATION, VOICE_REFERENCE_OPERATION,
  VOICE_TRANSCRIBE_OPERATION, VOICE_TRANSCRIBE_INPUT_LIMIT, VOICE_TRANSCRIBE_OUTPUT_LIMIT } from './ecosystem-voice.js'
import type { openPetHistory } from './pet-dialogue-history.js'
import { channelPreview } from './ecosystem-channel.js'
import { peerOperations } from './ecosystem-peer.js'
import { CORE_STATE_COMPONENT } from './ecosystem-state.js'
import type { createEcosystemSettingsStore } from './ecosystem-settings-store.js'
import type { HostPersonaTurns } from './persona-host-turns.js'
import type { DesktopStickerLibrary } from './desktop-sticker-library.js'

const PET_COMPONENT = 'roxla.psyche-pet'
const meteredMedia: Partial<Record<string, ActivityBudgetAction>> = {
  'normalize-subtitles': 'normalize-subtitles',
  'voice-synthesize': 'voice-preview',
  'voice-transcribe': 'voice-transcribe',
  [VOICE_TRANSCRIBE_OPERATION]: 'voice-transcribe',
  [VOICE_PREVIEW_OPERATION]: 'voice-preview',
  [VOICE_CLONE_OPERATION]: 'voice-clone',
}

interface Dependency {
  requirement: EcosystemRequirement
  provider: Entry
  activation: Activation
  signal: AbortSignal
}

interface PersonaMediaGrant {
  permit: AbortController
  signal: AbortSignal
  providerId: string
  instanceId: string
  engine: string
}

type PersonaMedia = 'playback' | 'recording'

interface PersonaStickerGrant {
  permit: AbortController
  signal: AbortSignal
  library: DesktopStickerLibrary
  pending: boolean
}

interface CapabilityReceipt {
  kind: string
  operation: string
  at: string
  elapsedMs: number
  outcome: 'returned' | 'failed' | 'cancelled' | 'timeout'
}

const ownerMediaOperations = new Set<string>([
  VOICE_PREVIEW_OPERATION, VOICE_LIST_OPERATION, VOICE_RECOGNIZERS_OPERATION, VOICE_TRANSCRIBE_OPERATION,
  'voice-model-state', 'voice-model-release',
  VOICE_CLONE_STATUS_OPERATION, VOICE_PRELOAD_OPERATION, VOICE_CLONE_OPERATION, VOICE_REFERENCE_OPERATION,
])

function mediaOperations(entry: Entry, role: 'provide' | 'use'): string[] {
  const media = entry.descriptor.requires.find(req => protocolKey(req) === protocolKey(PSYCHE_PROTOCOLS.media))
  const voice = VOICE_BUSINESS_OPERATIONS.filter(operation =>
    entry.descriptor.permissions.includes(`${operation}.${role}`) &&
    (role === 'provide' || media?.operations?.includes(operation)))
  return ['normalize-subtitles', 'video-coverage', ...voice]
}

function dependencyOperations(provider: Entry, offer: CapabilityOffer): readonly string[] {
  const key = protocolKey(offer.protocol)
  if (!provider.descriptor.permissions.includes('capability.public') || provider.descriptor.skill ||
      key === protocolKey(PSYCHE_PROTOCOLS.settings) || key === protocolKey(PSYCHE_PROTOCOLS.channel)) return []
  if (key === protocolKey(PSYCHE_PROTOCOLS.intake) && provider.descriptor.permissions.includes('intake.review')) return []
  if (key === protocolKey(PSYCHE_PROTOCOLS.memory) &&
      (!provider.trusted || provider.descriptor.component !== MEMORY_COMPONENT)) return []
  if (key === protocolKey(PSYCHE_PROTOCOLS.media)) {
    const allowed = mediaOperations(provider, 'provide')
    return offer.operations.filter(op => allowed.includes(op))
  }
  return offer.operations
}

function callerOperations(entry: Entry, protocol: PsycheProtocol): readonly string[] | undefined {
  if (!entry.descriptor.permissions.includes('capability.public')) return []
  if (protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.media)) return mediaOperations(entry, 'use')
  return entry.peerFingerprint ? peerOperations(entry.descriptor.component, protocol) : undefined
}

const TASK_LIMIT = 4

interface Activation {
  skillTask?: AbortController
  skillSession?: AbortSignal
  lastCall?: CapabilityReceipt
  lastFailure?: CapabilityReceipt
  id: string
  controller: AbortController
  availability: Map<string, AbortController | null>
  dependencies: readonly Dependency[]
  cleanup: Array<() => void | Promise<void>>
  cleanupFinished: boolean
  starting: Promise<PsycheCapabilityRuntime>
  runtime: PsycheCapabilityRuntime | null
  tasks: Set<Promise<unknown>>
  outgoing: Set<Promise<unknown>>
  memoryShares: Map<string, { revision: number; permit: AbortController }>
  projectShare: { scope: ProjectMemoryScope; permit: AbortController; allowEvidence: boolean; allowHistory: boolean; allowSubmission: boolean } | null
  personaShare: { permit: AbortController; signal: AbortSignal; playback?: PersonaMediaGrant; recording?: PersonaMediaGrant;
    history?: ReturnType<typeof openPetHistory>; historyFailed?: boolean; stickers?: PersonaStickerGrant } | null
}

interface Entry {
  id: string
  descriptor: EcosystemDescriptor
  verifyBundle?: () => boolean
  activate: PsycheParticipant['activate']
  revision: number
  mediaVersion?: { revision: number; stop: AbortController }
  activation: Activation | null
  retirement: { activation: Activation; channelPending: boolean; work: Promise<void> | null } | null
  draining: Promise<void> | null
  removing: boolean
  writePending: boolean
  reason: string | null
  trusted: boolean
  peerFingerprint?: string
}

// Recompute the standalone bundle digest here. The provider cannot supply a
// precomputed checksum instead of the bytes of the declared snapshot.
function watchSkillBundle(read: NonNullable<PsycheParticipant['readSkillBundle']>, expected: string) {
  let invalid = false
  return () => {
    if (invalid) return false
    try {
      const rows = read()
      if (!Array.isArray(rows) || !rows.length || rows.length > 512) throw Error()
      let total = 0
      const names = new Set<string>()
      const files = rows.map(({path, bytes, executable}) => {
        if (typeof path !== 'string' || path.length > 2400 || !path || path !== path.normalize('NFC') ||
            /[\p{Cc}\p{Cf}\\:*?"<>|]/u.test(path) || path.split('/').some(p => !p || /[. ]$/.test(p)) ||
            names.has(path.toUpperCase()) || typeof executable !== 'boolean' || !(bytes instanceof Uint8Array) ||
            (total += bytes.byteLength) > 8 * 1024 * 1024) throw Error()
        names.add(path.toUpperCase())
        return { path, bytes:bytes.byteLength, sha256:createHash('sha256').update(bytes).digest('hex'), executable }
      }).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
      if (!files.some(file=>file.path === 'SKILL.md')) throw Error()
      const actual = createHash('sha256').update(JSON.stringify({format:'dsh-skill-bundle/1',files})).digest('hex')
      invalid = actual !== expected
    } catch { invalid = true }
    return !invalid
  }
}

function settingsIdentity(entry: Entry): string {
  const { component, facet } = entry.descriptor
  // Preserve the native namespace. A matching component name cannot claim a different signing key's fields.
  return JSON.stringify(entry.peerFingerprint ? [component, facet, 'ipc', entry.peerFingerprint] : [component, facet, entry.trusted])
}

function settingsWritable(entry: Entry): boolean {
  return entry.descriptor.permissions.includes('settings.write') && entry.descriptor.settings.some(field => !field.readOnly) &&
    entry.descriptor.capabilities.some(offer =>
    protocolKey(offer.protocol) === protocolKey(PSYCHE_PROTOCOLS.settings) && offer.operations.includes('write'))
}

export interface EcosystemOptions {
  ready(): boolean
  permits(component: string, permission: EcosystemPermission, builtIn: boolean): boolean
  changed?(): void
  drainChannel?(component: string, builtIn: boolean): Promise<void>
  projectMemory?: ProjectMemoryAccess
  personaTurns?(): HostPersonaTurns
  voiceProfiles?(): import('./voice-profile.js').VoiceProfiles
  openPetHistory?(): ReturnType<typeof openPetHistory>
  personaPresence?(): PsychePersonaPresence | null
  openPetStickerLibrary?(): DesktopStickerLibrary | null
  skillDatabase?(): Db | null
  profileSettings?: ReturnType<typeof createEcosystemSettingsStore>
  desktopPlacementWritable?(): boolean
  onCapabilityResult?(): void
  activityBudget?: RunBudgetedActivity
  cleanupTimeoutMs?: number
}

function withAbort<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('ECOSYSTEM_TASK_CANCELLED'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void result.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export class EcosystemRuntime {
  readonly #catalog = createEcosystemCatalog()
  readonly #entries = new Map<string, Entry>()
  readonly #options: EcosystemOptions
  #closed = false
  readonly service: PsycheEcosystemService

  constructor(options: EcosystemOptions) {
    this.#options = options
    this.service = Object.freeze({ register: (participant: PsycheParticipant) => this.register(participant) })
  }

  register(participant: PsycheParticipant, trusted = false, peerFingerprint?: string): PsycheParticipantRegistration {
    if (this.#closed || !this.#options.ready()) throw new Error('ECOSYSTEM_NOT_READY')
    if (this.#entries.size >= 48 || typeof participant.activate !== 'function') throw new Error('ECOSYSTEM_REGISTRATION_LIMIT')
    const descriptor = readEcosystemManifest(participant.manifest, this.#catalog)
    const bundle = descriptor.skill?.bundle
    if (!!bundle !== (typeof participant.readSkillBundle === 'function') || (bundle && peerFingerprint)) {
      throw new Error('ECOSYSTEM_SKILL_BUNDLE_UNAVAILABLE')
    }
    if ([...this.#entries.values()].some(entry => entry.descriptor.component === descriptor.component &&
        entry.descriptor.facet === descriptor.facet && entry.trusted === trusted &&
        (!entry.peerFingerprint || !peerFingerprint || entry.peerFingerprint === peerFingerprint))) {
      throw new Error('ECOSYSTEM_PARTICIPANT_EXISTS')
    }
    const id = randomUUID()
    const entry: Entry = { id, descriptor, activate: participant.activate.bind(participant), revision: 1, activation: null,
      verifyBundle: bundle ? watchSkillBundle(participant.readSkillBundle!.bind(participant), bundle.sha256) : undefined,
      retirement: null, draining: null,
      removing: false, writePending: false, reason: null, trusted, peerFingerprint }
    this.#entries.set(id, entry)
    this.#changed()
    return Object.freeze({ registrationId: id, dispose: () => this.#remove(entry) })
  }

  dailySpeechExpression(text: string) {
    try { return speechExpression(text, this.#options.personaPresence?.()) }
    catch { return undefined }
  }

  list(includeMemoryShares = false) {
    return [...this.#entries.values()].map(entry => {
      const { descriptor, activation } = entry
      const reason = entry.retirement ? entry.reason : this.#unavailable(entry) ?? entry.reason
      const status = entry.draining ? 'stopping' : entry.retirement ? 'quarantined'
        : activation?.runtime ? 'active' : activation ? 'activating'
        : reason === 'ECOSYSTEM_INCOMPATIBLE' ? 'incompatible' : reason ? 'blocked' : 'discovered'
      const capabilities = descriptor.capabilities.map(offer => ({ ...offer.protocol, operations: offer.operations,
        dependencyOperations: dependencyOperations(entry, offer),
        available: activation !== null && this.#public(entry, activation, offer.protocol) }))
      const settingsReady = capabilities.some(offer => offer.available &&
        protocolKey(offer) === protocolKey(PSYCHE_PROTOCOLS.settings))
      const ready = capabilities.filter(offer => offer.available).length
      const readiness = status !== 'active' ? 'inactive' : ready === 0 ? 'unavailable' :
        ready < capabilities.length || activation?.dependencies.some(binding => binding.signal.aborted)
          ? 'degraded' : 'ready'
      const diagnosticActivation = activation ?? entry.retirement?.activation
      return {
        id: entry.id, revision: entry.revision, readiness,
        skill: includeMemoryShares && descriptor.skill ? structuredClone(descriptor.skill) : undefined,
        component: descriptor.component, version: descriptor.version, label: descriptor.label,
        status, reason, instanceId: activation?.id ?? null, builtIn: entry.trusted,
        peerFingerprint: entry.peerFingerprint ?? null,
        requires: descriptor.requires.map(requirement => ({
          ...requirement, allowedOperations: callerOperations(entry, requirement),
        })),
        permissions: [...descriptor.permissions],
        memoryShares: includeMemoryShares && activation
          ? [...activation.memoryShares].map(([artifactId, grant]) => ({ artifactId, revision: grant.revision })) : [],
        projectShare: includeMemoryShares && activation?.projectShare && this.#projectSignal(activation)
          ? { projectId: activation.projectShare.scope.projectId, branchKey: activation.projectShare.scope.branchKey,
            allowEvidence: activation.projectShare.allowEvidence, ...(activation.projectShare.allowHistory ? { allowHistory: true } : {}),
            ...(activation.projectShare.allowSubmission ? { allowSubmission: true } : {}) } : null,
        personaAccess: Boolean(includeMemoryShares && activation?.personaShare && !activation.personaShare.signal.aborted),
        personaHistory: includeMemoryShares && activation?.personaShare && !activation.personaShare.signal.aborted
          ? activation.personaShare.historyFailed ? 'failed' : activation.personaShare.history ? 'enabled' : 'disabled' : null,
        personaVoice: includeMemoryShares && activation?.personaShare?.playback && !activation.personaShare.playback.signal.aborted
          ? activation.personaShare.playback.engine : null,
        personaRecognizer: includeMemoryShares && activation?.personaShare?.recording && !activation.personaShare.recording.signal.aborted
          ? activation.personaShare.recording.engine : null,
        personaStickers: Boolean(includeMemoryShares && activation?.personaShare?.stickers &&
          !activation.personaShare.stickers.signal.aborted && activation.personaShare.stickers.library.current()),
        capabilities,
        diagnostics: includeMemoryShares && diagnosticActivation ? {
          inFlight: diagnosticActivation.tasks.size, outgoing: diagnosticActivation.outgoing.size, taskLimit: TASK_LIMIT,
          cleanupPending: entry.retirement ? diagnosticActivation.cleanup.length : 0,
          lastCall: diagnosticActivation.lastCall ?? null, lastFailure: diagnosticActivation.lastFailure ?? null,
          bindings: diagnosticActivation.dependencies.map(binding => ({
            ...binding.requirement, providerId: binding.provider.id, instanceId: binding.activation.id,
            available: !!activation && !binding.signal.aborted && binding.activation === binding.provider.activation &&
              this.#public(binding.provider, binding.activation, binding.requirement),
          })),
        } : null,
        fields: settingsReady ? descriptor.settings : [],
        canWriteSettings: settingsReady && settingsWritable(entry),
      }
    })
  }

  async authorize(id: string, revision: unknown, ownerSignal?: AbortSignal, selections?: unknown,
    ownerCurrent: () => boolean = () => true): Promise<void> {
    const entry = this.#entry(id, revision)
    const blocked = this.#unavailable(entry)
    if (blocked) throw new Error(blocked)
    if (entry.activation || entry.retirement || entry.draining || entry.writePending) throw new Error('ECOSYSTEM_BUSY')
    if (ownerSignal?.aborted || !ownerCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    const dependencies = this.#negotiate(entry, selections)
    const controller = new AbortController()
    const activation: Activation = {
      id: randomUUID(), controller, dependencies, availability: new Map(
        entry.descriptor.capabilities.map(offer => [protocolKey(offer.protocol), new AbortController()])),
      cleanup: [], cleanupFinished: false, runtime: null, tasks: new Set(), outgoing: new Set(),
      memoryShares: new Map(),
      projectShare: null,
      personaShare: null,
      starting: Promise.resolve().then(() => {
        if (!this.#current(entry, activation)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
        if (ownerSignal?.aborted || !ownerCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
        if (entry.verifyBundle && !entry.verifyBundle()) throw new Error('ECOSYSTEM_SKILL_BUNDLE_CHANGED')
        return entry.activate(Object.freeze({
          ...(entry.verifyBundle ? { verifiedSkillBundle:entry.descriptor.skill!.bundle!.sha256 } : {}),
          participantId: entry.id, instanceId: activation.id, signal: controller.signal,
          desktopPlacement: this.#desktopPlacement(entry, activation),
          initialSettings: settingsWritable(entry) && entry.descriptor.settings.some(field => field.persistent) &&
              this.#options.profileSettings
            ? Object.freeze(this.#options.profileSettings.read(settingsIdentity(entry), entry.descriptor.settings)) : undefined,
          addCleanup: (dispose: () => void | Promise<void>) => {
            if (typeof dispose !== 'function') throw new TypeError('ECOSYSTEM_INVALID_CLEANUP')
            if (activation.cleanupFinished) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
            activation.cleanup.push(dispose)
          },
          setAvailable: (protocol: PsycheProtocol, available: boolean) => {
            if (!this.#current(entry, activation)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
            const key = protocolKey(protocol)
            if (typeof available !== 'boolean' || !entry.descriptor.capabilities.some(item => protocolKey(item.protocol) === key)) {
              throw new Error('ECOSYSTEM_CAPABILITY_NOT_DECLARED')
            }
            const permit = activation.availability.get(key)
            if (Boolean(permit) === available) return
            permit?.abort()
            activation.availability.set(key, available ? new AbortController() : null)
            entry.revision++
            this.#stopDependents()
            this.#changed()
          },
          isActive: () => activation.runtime !== null && this.#current(entry, activation),
          sharedMemorySignal: (artifactId: string) => this.#current(entry, activation)
            ? activation.memoryShares.get(artifactId)?.permit.signal ?? null : null,
          sharedProjectSignal: () => this.#current(entry, activation) ? this.#projectSignal(activation) : null,
          personaDialogue: () => this.#personaDialogue(entry, activation),
          discoverPublic: () => {
            if (!this.#current(entry, activation) || !entry.descriptor.permissions.includes('capability.public')) return []
            return dependencies.flatMap(({ requirement, provider, activation: providerActivation, signal }) => {
              if (signal.aborted || !provider.descriptor.permissions.includes('capability.public') ||
                  !this.#public(provider, providerActivation, requirement)) return []
              const offer = provider.descriptor.capabilities.find(item => protocolKey(item.protocol) === protocolKey(requirement))
              if (!offer) return []
              const allowed = callerOperations(entry, requirement)
              const operations = dependencyOperations(provider, offer).filter(operation =>
                (!allowed || allowed.includes(operation)) &&
                (!requirement.operations || requirement.operations.includes(operation)) &&
                (operation !== PROJECT_SUBMISSION_OPERATION || (entry.descriptor.component === PROJECT_MCP_COMPONENT &&
                  entry.peerFingerprint && activation.projectShare?.allowSubmission && this.#projectSignal(activation))))
              return operations.length ? [{ protocol: { ...offer.protocol }, operations }] : []
            })
          },
          requestPublic: async (protocol: PsycheProtocol, operation: string, input: PsycheWireValue, signal?: AbortSignal) => {
            if (!this.#current(entry, activation)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
            if (protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.media) &&
                ownerMediaOperations.has(operation)) {
              throw new Error('ECOSYSTEM_PERMISSION_DENIED')
            }
            const dependency = dependencies.find(item => protocolKey(item.requirement) === protocolKey(protocol))
            const allowed = callerOperations(entry, protocol)
            if (!dependency || (allowed && !allowed.includes(operation)) ||
                (dependency.requirement.operations && !dependency.requirement.operations.includes(operation))) {
              throw new Error('ECOSYSTEM_CAPABILITY_NOT_DECLARED')
            }
            if (dependency.signal.aborted) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
            this.#checkPublicPermission(entry, protocol)
            this.#checkPublicPermission(dependency.provider, protocol)
            const signals = [controller.signal, dependency.signal]
            if (signal) signals.push(signal)
            if (protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.media)) {
              const offer = dependency.provider.descriptor.capabilities.find(item => protocolKey(item.protocol) === protocolKey(protocol))
              if (!offer || !dependencyOperations(dependency.provider, offer).includes(operation)) {
                throw new Error('ECOSYSTEM_PERMISSION_DENIED')
              }
            }
            if (protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.memory)) {
              if (!dependency.provider.trusted ||
                  dependency.provider.descriptor.component !== MEMORY_COMPONENT) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
              if (operation === PROJECT_SUBMISSION_OPERATION) {
                const share = activation.projectShare
                const access = this.#options.projectMemory
                if (!share?.allowSubmission || !entry.peerFingerprint || entry.descriptor.component !== PROJECT_MCP_COMPONENT || !access?.submit) {
                  throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
                }
                const scope = { ...share.scope, peerFingerprint: entry.peerFingerprint }
                return access.submit(share.scope, entry.peerFingerprint, ecosystemWire(input), () => {
                  if (signal?.aborted || dependency.signal.aborted || !this.#current(entry, activation) ||
                      activation.projectShare !== share || !this.projectSubmissionAllowed(scope)) {
                    throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
                  }
                })
              } else if (operation === PROJECT_CONTEXT_OPERATION) {
                const projectSignal = this.#projectSignal(activation)
                const share = activation.projectShare
                if (!projectSignal || !share) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
                const requested = projectMemoryRequest(input)
                if (requested.kind === 'search' && !share.allowEvidence) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
                const past = requested.kind === 'history' || requested.kind === 'revision' || requested.kind === 'decisions' ||
                  (requested.kind === 'search' && requested.revision !== undefined)
                if (past && !share.allowHistory) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
                signals.push(projectSignal)
                input = { ...share.scope, request: input }
              } else if (operation === SEARCH_SHARED) {
                const request = dataRecord(ecosystemWire(input))
                if (!activation.memoryShares.size || typeof request.query !== 'string' || Object.keys(request).length !== 1) {
                  throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
                }
                const grants = [...activation.memoryShares].map(([artifactId, share]) => {
                  signals.push(share.permit.signal)
                  return { artifactId, revision: share.revision }
                })
                input = { query: request.query, grants }
              } else {
                const artifactId = this.#memoryId(dataRecord(input).artifactId)
                const share = activation.memoryShares.get(artifactId)
                if (!share || operation !== 'read-shared') throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
                signals.push(share.permit.signal)
                input = { artifactId, revision: share.revision }
              }
            }
            return this.#call(dependency.provider, dependency.activation, protocol, operation, input,
              { callerSignal: AbortSignal.any(signals), caller: activation })
          },
        }))
      }),
    }
    entry.revision++
    entry.reason = null
    entry.activation = activation
    this.#changed()
    try {
      const result = await withAbort(activation.starting, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000),
        ...(ownerSignal ? [ownerSignal] : [])]))
      ownerSignal?.throwIfAborted()
      if (!ownerCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
      if (!this.#current(entry, activation)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
      if (!result || typeof result.invoke !== 'function') throw new Error('ECOSYSTEM_INVALID_RUNTIME')
      activation.runtime = result
      entry.revision++
      this.#changed()
      result.onReady?.()
    } catch {
      if (entry.activation === activation) {
        entry.reason = 'ECOSYSTEM_ACTIVATION_FAILED'
        void this.#retire(entry)
      }
      throw new Error('ECOSYSTEM_ACTIVATION_FAILED')
    }
  }

  async revoke(id: string, revision: unknown, beforeRevoke?: () => void): Promise<void> {
    const entry = this.#entry(id, revision)
    beforeRevoke?.()
    await this.#retire(entry)
  }

  async retryCleanup(id: string, revision: unknown): Promise<void> {
    const entry = this.#entries.get(id)
    if (!entry?.retirement) throw new Error('ECOSYSTEM_PARTICIPANT_MISSING')
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    await this.#retire(entry)
  }

  async setMemoryShare(id: string, instanceId: string, expectedRevision: unknown, rawId: unknown, revision: unknown,
    ownerSignal?: AbortSignal): Promise<void> {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== expectedRevision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const artifactId = this.#memoryId(rawId)
    const previous = activation.memoryShares.get(artifactId)
    if (revision === null) {
      previous?.permit.abort()
      activation.memoryShares.delete(artifactId)
    } else {
      const protocol = PSYCHE_PROTOCOLS.memory
      const binding = activation.dependencies.find(item => protocolKey(item.requirement) === protocolKey(protocol))
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || !binding?.provider.trusted ||
          binding.provider.descriptor.component !== MEMORY_COMPONENT) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
      this.#checkPublicPermission(entry, protocol)
      this.#checkPublicPermission(binding.provider, protocol)
      if (!previous && activation.memoryShares.size >= 12) throw new Error('ECOSYSTEM_BUSY')
      const signal = ownerSignal ? AbortSignal.any([activation.controller.signal, ownerSignal]) : activation.controller.signal
      const available = await this.#call(binding.provider, binding.activation, protocol, 'read-shared', { artifactId, revision },
        { callerSignal: signal, caller: activation })
      signal.throwIfAborted()
      this.#active(id, instanceId)
      if (entry.revision !== expectedRevision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
      if (available === null) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
      previous?.permit.abort()
      activation.memoryShares.set(artifactId, { revision, permit: new AbortController() })
    }
    entry.revision++
    this.#changed()
  }

  setProjectShare(id: string, instanceId: string, expectedRevision: unknown, sessionRef: unknown, branchKey: unknown,
    allowEvidence: unknown = false, allowHistory: unknown = false, allowSubmission: unknown = false): void {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== expectedRevision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    if (sessionRef === null) {
      activation.projectShare?.permit.abort()
      activation.projectShare = null
    } else {
      if (typeof allowEvidence !== 'boolean' || typeof allowHistory !== 'boolean' || typeof allowSubmission !== 'boolean' ||
          (allowSubmission && (!this.#options.projectMemory?.submit || !entry.peerFingerprint || entry.descriptor.component !== PROJECT_MCP_COMPONENT))) {
        throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      }
      const binding = activation.dependencies.find(item => protocolKey(item.requirement) === protocolKey(PSYCHE_PROTOCOLS.memory))
      if (!binding?.provider.trusted || binding.provider.descriptor.component !== MEMORY_COMPONENT ||
          !binding.provider.descriptor.capabilities.some(offer => offer.operations.includes(PROJECT_CONTEXT_OPERATION))) {
        throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      }
      this.#checkPublicPermission(entry, PSYCHE_PROTOCOLS.memory)
      this.#checkPublicPermission(binding.provider, PSYCHE_PROTOCOLS.memory)
      const scope = this.#options.projectMemory?.prepare(sessionRef, branchKey)
      if (!scope) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      activation.projectShare?.permit.abort()
      activation.projectShare = { scope, permit: new AbortController(), allowEvidence, allowHistory, allowSubmission }
    }
    entry.revision++
    this.#changed()
  }

  projectSubmissionAllowed(scope: ProjectIntakeScope): boolean {
    for (const entry of this.#entries.values()) {
      const activation = entry.activation
      const share = activation?.projectShare
      const dependency = activation?.dependencies.find(item => protocolKey(item.requirement) === protocolKey(PSYCHE_PROTOCOLS.memory))
      if (entry.peerFingerprint === scope.peerFingerprint && entry.descriptor.component === PROJECT_MCP_COMPONENT &&
          activation && share?.allowSubmission && dependency && !dependency.signal.aborted &&
          this.#current(entry, activation) && this.#projectSignal(activation) &&
          share.scope.projectId === scope.projectId && share.scope.branchKey === scope.branchKey &&
          share.scope.bindingId === scope.bindingId && share.scope.generation === scope.generation) return true
    }
    return false
  }

  #projectSignal(activation: Activation): AbortSignal | null {
    const share = activation.projectShare
    try { return share && this.#options.projectMemory?.current(share.scope) ? share.permit.signal : null }
    catch { return null }
  }

  setPersonaHistory(id: string, instanceId: string, revision: unknown, enabled: unknown, owner: AbortSignal) {
    const { entry, activation } = this.#active(id, instanceId)
    const share = activation.personaShare
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    if (typeof enabled !== 'boolean' || !share || share.signal.aborted || owner.aborted ||
        !this.#options.openPetHistory || !entry.descriptor.permissions.includes('persona.history')) {
      throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    }
    if (enabled && share.history) return
    if (enabled && this.#options.personaTurns?.().view(share.signal).turn?.state === 'running') {
      throw new Error('ECOSYSTEM_PERSONA_BUSY')
    }
    try {
      if (enabled) share.history = this.#options.openPetHistory()
      else {
        share.history?.clear()
        delete share.history
      }
      share.historyFailed = false
    } catch {
      throw new Error('ECOSYSTEM_PET_HISTORY_UNAVAILABLE')
    }
    entry.revision++
    this.#changed()
  }

  async setPersonaAccess(id: string, instanceId: string, revision: unknown, enabled: unknown, owner: AbortSignal): Promise<void> {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const turns = this.#options.personaTurns?.()
    const provider = activation.dependencies.find(item => protocolKey(item.requirement) === protocolKey(PSYCHE_PROTOCOLS.persona))
    if (typeof enabled !== 'boolean' || owner.aborted || !turns || !provider?.provider.trusted ||
        provider.provider.descriptor.component !== CORE_STATE_COMPONENT || entry.peerFingerprint ||
        entry.descriptor.component !== PET_COMPONENT || !entry.descriptor.permissions.includes('persona.dialogue')) {
      throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    }
    const previous = activation.personaShare
    if (enabled && previous && !previous.signal.aborted) return
    if (!enabled && !previous) return
    if (previous) {
      previous.permit.abort()
      await turns.reset(previous.signal)
      if (activation.personaShare !== previous) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    }
    if (!this.#current(entry, activation) || owner.aborted || entry.revision !== revision) {
      throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
    }
    const permit = new AbortController()
    activation.personaShare = enabled ? { permit, signal: AbortSignal.any([permit.signal, owner, activation.controller.signal]) } : null
    entry.revision++
    this.#changed()
  }

  async setPersonaMedia(id: string, instanceId: string, kind: PersonaMedia, revision: unknown, enabled: unknown, owner: AbortSignal): Promise<void> {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const grant = activation.personaShare
    if (!grant || grant.signal.aborted || owner.aborted || typeof enabled !== 'boolean' ||
        !entry.descriptor.permissions.includes(kind === 'playback' ? 'persona.playback' : 'persona.recording')) {
      throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    }
    if (!enabled) {
      grant[kind]?.permit.abort()
      delete grant[kind]
    } else {
      if (grant[kind] && !grant[kind].signal.aborted) return
      const media = PSYCHE_PROTOCOLS.media
      const required = kind === 'playback' ? [VOICE_LIST_OPERATION, VOICE_PREVIEW_OPERATION] : [VOICE_RECOGNIZERS_OPERATION, VOICE_TRANSCRIBE_OPERATION]
      const providers = [...this.#entries.values()].filter(provider => provider.descriptor.component === VOICE_COMPONENT &&
        !provider.peerFingerprint && provider.activation && this.#public(provider, provider.activation, media) &&
        provider.descriptor.capabilities.some(offer => protocolKey(offer.protocol) === protocolKey(media) &&
          required.every(operation => offer.operations.includes(operation))))
      if (providers.length !== 1) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      const [provider] = providers
      const voiceActivation = provider.activation!
      const lifetime = this.mediaLifetime(provider.id, voiceActivation.id, provider.revision)
      const permit = new AbortController()
      const signal = AbortSignal.any([permit.signal, grant.signal, owner, lifetime])
      const engines = kind === 'playback' ? (await readEcosystemVoices(this, provider.id, voiceActivation.id, signal)).voices
        : await readEcosystemRecognizers(this, provider.id, voiceActivation.id, signal)
      if (signal.aborted || activation.personaShare !== grant || entry.revision !== revision || !this.#current(entry, activation)) {
        throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
      }
      const engine = engines.find(candidate => /^zh(?:-|$)/iu.test(candidate.culture)) ?? engines[0]
      if (!engine) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
      grant[kind] = { permit, signal, engine: engine.name, providerId: provider.id, instanceId: voiceActivation.id }
    }
    entry.revision++
    this.#changed()
  }

  setPersonaStickers(id: string, instanceId: string, revision: unknown, enabled: unknown, owner: AbortSignal): void {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const grant = activation.personaShare
    if (!grant || grant.signal.aborted || owner.aborted || typeof enabled !== 'boolean' ||
        !entry.descriptor.permissions.includes('persona.stickers')) throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
    const previous = grant.stickers
    if (!enabled) {
      if (!previous) return
      delete grant.stickers
      previous.permit.abort()
    } else {
      if (previous && !previous.signal.aborted && previous.library.current()) return
      const library = this.#options.openPetStickerLibrary?.()
      if (!library?.current()) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
      const permit = new AbortController()
      const signal = AbortSignal.any([permit.signal, grant.signal, owner])
      grant.stickers = { permit, signal, library, pending: false }
      previous?.permit.abort()
    }
    entry.revision++
    this.#changed()
  }

  refreshStickerGrants(): void {
    let changed = false
    for (const entry of this.#entries.values()) {
      const grant = entry.activation?.personaShare
      const previous = grant?.stickers
      if (!grant || !previous || previous.library.current()) continue
      delete grant.stickers
      entry.revision++
      previous.permit.abort()
      changed = true
    }
    if (changed) this.#changed()
  }

  #personaDialogue(entry: Entry, activation: Activation): PsychePersonaDialogue | null {
    const turns = this.#options.personaTurns?.()
    const grant = activation.personaShare
    if (!turns || !grant || grant.signal.aborted || !this.#current(entry, activation)) return null
    const check = () => {
      if (grant.signal.aborted || activation.personaShare !== grant || !this.#current(entry, activation)) {
        throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
      }
    }
    return Object.freeze({
      signal: grant.signal,
      view: (id?: string) => {
        check()
        const view = turns.view(grant.signal, id)
        const presence = this.#options.personaPresence?.()
        return presence ? { ...view, presence } : view
      },
      recentDialogue: () => {
        check()
        return grant.history?.view() ?? null
      },
      clearRecentDialogue: () => {
        check()
        grant.history?.clear()
        if (grant.historyFailed) {
          grant.historyFailed = false
          entry.revision++
          this.#changed()
        }
      },
      start: (text: string) => {
        check()
        const history = grant.history
        return turns.start(grant.signal, text, (input, response) => {
          if (!history || history !== grant.history || grant.signal.aborted || activation.personaShare !== grant) return
          let failed = false
          try {
            check()
            history.append(input, response)
          } catch {
            failed = true
          }
          if (failed !== Boolean(grant.historyFailed)) {
            grant.historyFailed = failed
            entry.revision++
            this.#changed()
          }
        })
      },
      cancel: (id: string) => { check(); return turns.cancel(grant.signal, id) },
      reset: async () => { check(); return turns.reset(grant.signal) },
      playbackAvailable: () => { check(); return Boolean(grant.playback && !grant.playback.signal.aborted) },
      synthesizeReply: async (id: string, stop: AbortSignal, index = 0, voiceKey?: string,
        consume?: (frame: { wave: string; durationMs: number; index: number; signal: AbortSignal }) => Promise<void>) => {
        check()
        const playback = grant.playback
        const turn = turns.view(grant.signal, id).turn
        if (!playback || playback.signal.aborted || !turn || turn.state !== 'completed' || !turn.text.trim()) {
          throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
        }
        const coordinate = { id: playback.providerId, instanceId: playback.instanceId }
        const profiles = this.#options.voiceProfiles?.()
        const daily = profiles?.daily(coordinate)
        const key = playback.instanceId + '/' + (daily?.revision ?? 'system')
        const segments = speechSegments(turn.text, daily ? DAILY_SPEECH_LIMIT : 320)
        if (!Number.isSafeInteger(index) || !segments[index] || (index > 0 && key !== voiceKey)) {
          throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
        }
        const signal = AbortSignal.any([playback.signal, stop, ...(profiles ? [profiles.generation] : [])])
        signal.throwIfAborted()
        const text = segments[index]
        const result = daily ? await daily.synthesize(text, signal, consume && (async (wave, part, active) => {
          check()
          if (signal.aborted || active.aborted || turns.view(grant.signal, id).turn?.state !== 'completed' ||
              profiles?.daily(coordinate)?.revision !== daily.revision) throw new Error('ECOSYSTEM_TASK_CANCELLED')
          const durationMs = Math.ceil((wave.length - 44) * 1000 / wave.readUInt32LE(28))
          // Provider frames can have their own lifetime. Playback must also
          // stop when the Owner revokes the voice or switches profiles.
          const frameSignal = AbortSignal.any([signal, active])
          await consume({ wave: wave.toString('base64'), durationMs, index: part, signal: frameSignal })
          frameSignal.throwIfAborted()
          check()
        })) :
          await synthesizeEcosystemVoice(this, playback.providerId, playback.instanceId, text, playback.engine, signal, this.dailySpeechExpression(turn.text))
        check()
        if (signal.aborted || turns.view(grant.signal, id).turn?.state !== 'completed' ||
            profiles?.daily(coordinate)?.revision !== daily?.revision) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        return { wave: result.wave, durationMs: result.durationMs, signal, count: segments.length, voiceKey: key }
      },
      recordingSignal: () => {
        check()
        return grant.recording && !grant.recording.signal.aborted ? grant.recording.signal : null
      },
      transcribeRecording: async (wave: Uint8Array, stop: AbortSignal) => {
        check()
        const capture = grant.recording
        if (!capture || capture.signal.aborted || !(wave instanceof Uint8Array) || wave.byteLength < 8044 || wave.byteLength > 384_044) {
          throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
        }
        const signal = AbortSignal.any([capture.signal, stop])
        signal.throwIfAborted()
        const audio = Buffer.from(wave)
        try {
          const result = await transcribeEcosystemVoice(this, capture.providerId, capture.instanceId, audio, capture.engine, signal)
          check()
          if (signal.aborted) throw new Error('ECOSYSTEM_TASK_CANCELLED')
          return result.text.slice(0, 1200)
        } finally {
          audio.fill(0)
        }
      },
      stickerSignal: () => {
        check()
        const stickers = grant.stickers
        return stickers && !stickers.signal.aborted && stickers.library.current() ? stickers.signal : null
      },
      previewSticker: async (stop: AbortSignal) => {
        check()
        const stickers = grant.stickers
        if (!stickers || stickers.signal.aborted || !stickers.library.current()) throw new Error('ECOSYSTEM_STICKER_UNAVAILABLE')
        if (stickers.pending || activation.tasks.size >= TASK_LIMIT) throw new Error('ECOSYSTEM_BUSY')
        const signal = AbortSignal.any([stickers.signal, stop, AbortSignal.timeout(8000)])
        signal.throwIfAborted()
        stickers.pending = true
        const task = Promise.resolve().then(() => stickers.library.preview(signal))
        activation.tasks.add(task)
        try {
          const result = await withAbort(task, signal)
          check()
          if (signal.aborted || stickers !== grant.stickers || !stickers.library.current()) throw new Error('ECOSYSTEM_TASK_CANCELLED')
          return result
        } finally {
          const settled = () => { activation.tasks.delete(task); stickers.pending = false }
          void task.then(settled, settled)
        }
      },
    })
  }

  #memoryId(input: unknown): string {
    if (typeof input !== 'string' || !/^art_[a-z0-9]{4,116}$/.test(input)) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
    return input
  }

  /** Core obtains an opaque lease and keeps its own channel, account and business checks. */
  channelLease(component: string, builtIn: boolean): object | null {
    return this.localChannel(component, builtIn)?.signal ?? null
  }

  /** Runtime objects and Core ports stay inside the host process. */
  localChannel(component: string, builtIn: boolean): { signal: AbortSignal; runtime: PsycheCapabilityRuntime } | null {
    const entry = [...this.#entries.values()].find(entry => entry.descriptor.component === component &&
      entry.trusted === builtIn && entry.peerFingerprint === undefined)
    const activation = entry?.activation
    if (!entry || !activation?.runtime || !entry.descriptor.permissions.includes('channel.qq') ||
        !this.#public(entry, activation, PSYCHE_PROTOCOLS.channel)) return null
    const signal = activation.availability.get(protocolKey(PSYCHE_PROTOCOLS.channel))?.signal
    return signal ? { signal, runtime: activation.runtime } : null
  }

  async settings(id: string, instanceId: string) {
    const { entry, activation } = this.#active(id, instanceId)
    const revision = entry.revision
    const result = dataRecord(await this.#call(entry, activation, PSYCHE_PROTOCOLS.settings, 'read', null))
    if (entry.revision !== revision || entry.writePending) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const store = settingsWritable(entry) ? this.#options.profileSettings : undefined
    const saved = store?.read(settingsIdentity(entry), entry.descriptor.settings)
    const fields = entry.descriptor.settings.filter(field => !field.visibleWhen ||
      result[field.visibleWhen.key] === field.visibleWhen.equals).map(field => {
      const value = settingValue(field, result[field.key])
      const persistence = !field.persistent || !saved ? 'session' : !Object.hasOwn(saved, field.key)
        ? 'unsaved' : saved[field.key] === value ? 'matched' : 'different'
      const references = settingReferences(field, result)
      if (references && value && !references.some(item => item.value === value)) throw new Error('ECOSYSTEM_REFERENCE_EXPIRED')
      const application = settingApplication(field, result)
      return { ...field, value, persistence, ...(references ? { options: references } : {}), ...(application ? { application } : {}) }
    })
    return { id, instanceId, revision, fields }
  }

  async writeSetting(id: string, instanceId: string, revision: unknown, key: unknown, rawValue: unknown, ownerSignal?: AbortSignal,
    ownerCurrent: () => boolean = () => true): Promise<void> {
    const { entry, activation } = this.#active(id, instanceId)
    if (entry.revision !== revision || entry.writePending) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    if (!settingsWritable(entry)) throw new Error('ECOSYSTEM_PERMISSION_DENIED')
    const field = entry.descriptor.settings.find(field => field.key === key)
    if (!field) throw new Error('ECOSYSTEM_INVALID_FIELD')
    if (field.readOnly) throw new Error('ECOSYSTEM_SETTING_READ_ONLY')
    const value = settingValue(field, rawValue)
    const checkOwner = () => {
      if (ownerSignal?.aborted || !ownerCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    }
    checkOwner()
    const hadChannel = entry.descriptor.permissions.includes('channel.qq') &&
      this.#public(entry, activation, PSYCHE_PROTOCOLS.channel)
    entry.writePending = true
    const writingRevision = ++entry.revision
    // The provider may replace its engine before resolving write(). Invalidate
    // dependent audio first and prevent new leases until the write settles.
    entry.mediaVersion?.stop.abort()
    const store = field.persistent ? this.#options.profileSettings : undefined
    let saved = false
    try {
      const save = store ? () => {
        checkOwner()
        if (saved || !entry.writePending || entry.revision !== writingRevision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
        if (Array.isArray(value)) throw new Error('ECOSYSTEM_INVALID_FIELD')
        store.write(settingsIdentity(entry), field, value)
        saved = true
      } : undefined
      const protocol = PSYCHE_PROTOCOLS.settings
      if (field.visibleWhen || field.type === 'file-ref' || field.type === 'secret-ref') {
        const live = dataRecord(await this.#call(entry, activation, protocol, 'read', null, { callerSignal: ownerSignal, prepare: checkOwner }))
        if (entry.revision !== writingRevision ||
            (field.visibleWhen && live[field.visibleWhen.key] !== field.visibleWhen.equals)) {
          throw new Error('ECOSYSTEM_REVISION_CONFLICT')
        }
        const references = settingReferences(field, live)
        if (references && value && !references.some(item => item.value === value)) throw new Error('ECOSYSTEM_REFERENCE_EXPIRED')
      }
      await this.#call(entry, activation, protocol, 'write', { key: field.key, value }, {
        callerSignal: ownerSignal, prepare: checkOwner, save: entry.peerFingerprint ? undefined : save,
      })
      if (entry.peerFingerprint && save) {
        // External providers cannot receive the local commit callback. Persist only the signed value
        // after the same activation has confirmed it through a fresh read.
        const live = dataRecord(await this.#call(entry, activation, protocol, 'read', null, { callerSignal: ownerSignal, prepare: checkOwner }))
        if (!this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
        if (!Object.hasOwn(live, field.key) || live[field.key] !== value) throw new Error('ECOSYSTEM_SETTING_MISMATCH')
        save()
      }
      if (store && !saved) throw new Error('ECOSYSTEM_SETTING_PERSIST_FAILED')
    } finally {
      entry.writePending = false
      entry.revision++
      this.#changed()
      if (hadChannel && entry.activation === activation && !this.#public(entry, activation, PSYCHE_PROTOCOLS.channel)) {
        await this.#options.drainChannel?.(entry.descriptor.component, entry.trusted)
      }
    }
  }

  /** The host selects the exact activation for a public-data task. The Cordis service cannot invoke it. */
  async reviewSkill(body: Record<string, unknown>, owner: { id: string; signal: AbortSignal }, current: () => boolean) {
    if (typeof body.id !== 'string' || typeof body.instanceId !== 'string') throw new Error('ECOSYSTEM_INVALID_ACTION')
    const { entry, activation } = this.#active(body.id, body.instanceId)
    const { component, version, skill } = entry.descriptor
    const protocol = PSYCHE_PROTOCOLS.skill
    const db = this.#options.skillDatabase?.()
    if (owner.signal.aborted || !current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    if (!db || !skill || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_SKILL_UNAVAILABLE')
    if (entry.revision !== body.revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    const binding = [settingsIdentity(entry), version, skill, ...(skill.bundle ? [entry.descriptor.permissions, protocol, 'run'] : [])]
    const declarationHash = createHash('sha256').update(JSON.stringify(binding)).digest('hex')
    if (activation.skillSession !== owner.signal) {
      if (activation.skillSession) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
      activation.skillSession = owner.signal
      owner.signal.addEventListener('abort', () => {
        if (entry.activation !== activation) return
        activation.skillSession = undefined
        entry.revision++
        this.#changed()
      }, { once: true, signal: activation.controller.signal })
    }
    const review = { instanceId: activation.id, generation: entry.revision, component, version, declarationHash, ownerId: owner.id }
    const valid = () => current() && !owner.signal.aborted && this.#options.skillDatabase?.() === db &&
      entry.revision === review.generation && this.#public(entry, activation, protocol)
    const evidence = () => skill.evidencePage ? verifiedSkillPage(db, skill.evidencePage) : undefined
    let intact = true
    const verifyVersion = () => {
      intact = entry.verifyBundle?.() ?? true
      if (!intact) activation.skillTask?.abort()
      return intact
    }
    if (body.operation !== 'revoke') verifyVersion()
    const eligible = () => intact && valid() && evidence() !== null
    const view = () => {
      if (!valid()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
      return { ...readSkillReview(db, review), declarationHash, evidencePage: evidence(),
        ...(skill.bundle ? { bundleIntact: intact } : {}) }
    }
    if (body.operation === 'status') return view()
    if (body.declarationHash !== declarationHash) throw new Error('ECOSYSTEM_SKILL_CONFLICT')
    if (body.operation === 'revoke') {
      appendSkillReview(db, review, body.eventId, 'revoked', valid)
      activation.skillTask?.abort()
      verifyVersion()
      return view()
    }
    if (!intact) throw new Error('ECOSYSTEM_SKILL_BUNDLE_CHANGED')
    if (activation.skillTask || activation.tasks.size) throw new Error('ECOSYSTEM_BUSY')
    if (body.operation === 'approve') {
      appendSkillReview(db, review, body.eventId, 'approved', eligible)
      return view()
    }
    const testing = body.operation === 'test'
    if (!testing && body.operation !== 'run') throw new Error('ECOSYSTEM_INVALID_ACTION')
    const input = testing ? skill.sample : body.input
    if (typeof input !== 'string' || !input.trim() || input.length > 2000) throw new Error('ECOSYSTEM_INVALID_ACTION')
    const task = new AbortController()
    const signal = AbortSignal.any([owner.signal, task.signal])
    const eventId = appendSkillReview(db, review, body.eventId, testing ? 'testing' : 'running', eligible)
    activation.skillTask = task
    const check = () => {
      const status = view()
      if (signal.aborted || !verifyVersion() || status.eventId !== eventId || status.evidencePage === null) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
    }
    let output: string
    try {
      const value = await this.#call(entry, activation, protocol, 'run', input, { callerSignal: signal, prepare: check })
      check()
      if (typeof value !== 'string' || value.length > 4000) throw new Error('ECOSYSTEM_INVALID_SKILL_RESULT')
      output = value
      const outcome = testing ? (output === skill.expected ? 'passed' : 'failed') : 'returned'
      appendSkillReview(db, review, eventId, outcome, eligible)
    } catch {
      if (valid() && readSkillReview(db, review).eventId === eventId) {
        appendSkillReview(db, review, eventId, 'unknown', valid)
      }
      throw new Error('ECOSYSTEM_SKILL_RESULT_UNAVAILABLE')
    } finally {
      activation.skillTask = undefined
    }
    const status = view()
    if (status.evidencePage === null) throw new Error('ECOSYSTEM_SKILL_RESULT_UNAVAILABLE')
    return { ...status, output }
  }

  async reviewSource(id: string, instanceId: string, revision: unknown, current: () => boolean, signal: AbortSignal) {
    const { entry, activation } = this.#active(id, instanceId)
    const protocol = PSYCHE_PROTOCOLS.intake
    if (!entry.descriptor.permissions.includes('intake.review')) throw new Error('ECOSYSTEM_PERMISSION_DENIED')
    const authorize = () => {
      if (!current() || signal.aborted) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
      if (entry.revision !== revision || !this.#public(entry, activation, protocol)) {
        throw new Error('ECOSYSTEM_REVISION_CONFLICT')
      }
    }
    const row = dataRecord(await this.#call(entry, activation, protocol, 'preview-source', null, {
      callerSignal: signal, prepare: authorize,
    }))
    authorize()
    const { source, version, text } = row
    if (typeof source !== 'string' || !/^[a-zA-Z0-9_.:@-]{1,96}$/.test(source) ||
        typeof version !== 'string' || !/^[a-zA-Z0-9_.:@-]{1,64}$/.test(version) ||
        typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0') || /[\uD800-\uDFFF]/u.test(text)) {
      throw new Error('ECOSYSTEM_INVALID_SOURCE')
    }
    const provider = createHash('sha256').update(settingsIdentity(entry)).digest('hex')
    const document = { provider, component: entry.descriptor.component, source, version, text: text.trim() }
    const digest = createHash('sha256').update(JSON.stringify([id, instanceId, revision, document])).digest('hex')
    return { document, digest, risks: detectExternalInstructionRisk(text), authorize }
  }

  async previewChannel(id: string, instanceId: string, command: Record<string, unknown>,
    current: () => boolean, signal?: AbortSignal) {
    const { entry, activation } = this.#active(id, instanceId)
    if (!entry.descriptor.permissions.includes('channel.preview')) throw new Error('ECOSYSTEM_PERMISSION_DENIED')
    const protocol = PSYCHE_PROTOCOLS.channel
    const prepare = () => {
      if (!current() || signal?.aborted) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
      if (command.revision !== entry.revision || !this.#public(entry, activation, protocol)) {
        throw new Error('ECOSYSTEM_REVISION_CONFLICT')
      }
    }
    const preview = await channelPreview(command, (operation, input) =>
      this.#call(entry, activation, protocol, operation, input, { callerSignal: signal, prepare }))
    prepare()
    return { ...preview, component: entry.descriptor.component, participantId: id, instanceId, revision: entry.revision }
  }

  // A media capability may disappear and return within one activation. Callers
  // holding derived data must retire it with the original availability period.
  mediaLifetime(id: string, instanceId: string, revision?: number): AbortSignal {
    const { entry, activation } = this.#active(id, instanceId)
    const protocol = PSYCHE_PROTOCOLS.media
    this.#checkPublicPermission(entry, protocol)
    const permit = activation.availability.get(protocolKey(protocol))
    if (!permit || permit.signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
    const signals = [activation.controller.signal, permit.signal]
    if (revision !== undefined) {
      if (entry.revision !== revision || entry.writePending) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
      entry.mediaVersion ??= { revision, stop: new AbortController() }
      signals.push(entry.mediaVersion.stop.signal)
    }
    return AbortSignal.any(signals)
  }

  async invokePublic(id: string, instanceId: string, protocol: PsycheProtocol, operation: string,
    input: PsycheWireValue, signal?: AbortSignal, prepare?: () => void,
    emitVoiceFrame?: import('./ecosystem-voice.js').VoiceFrameSink) {
    if (protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.memory)) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
    const { entry, activation } = this.#active(id, instanceId)
    this.#checkPublicPermission(entry, protocol)
    const permit = activation.availability.get(protocolKey(protocol))
    const output = await this.#call(entry, activation, protocol, operation, input, { callerSignal: signal, prepare, emitVoiceFrame })
    const authorize = (): void => {
      if (!permit || permit.signal.aborted || signal?.aborted || !this.#public(entry, activation, protocol)) {
        throw new Error('ECOSYSTEM_TASK_CANCELLED')
      }
    }
    return { output, authorize, component: entry.descriptor.component }
  }

  #checkPublicPermission(entry: Entry, protocol: PsycheProtocol): void {
    if ((protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.intake) && entry.descriptor.permissions.includes('intake.review')) ||
        entry.descriptor.skill || !entry.descriptor.permissions.includes('capability.public') ||
        protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.settings) ||
        protocolKey(protocol) === protocolKey(PSYCHE_PROTOCOLS.channel)) throw new Error('ECOSYSTEM_PERMISSION_DENIED')
  }

  async dispose(): Promise<void> {
    this.#closed = true
    await Promise.all([...this.#entries.values()].map(entry => this.#remove(entry)))
  }

  #unavailable(entry: Entry): string | null {
    if (this.#closed || entry.removing || !this.#options.ready()) return 'ECOSYSTEM_NOT_READY'
    if (!entry.descriptor.compatible) return 'ECOSYSTEM_INCOMPATIBLE'
    if (!entry.descriptor.supportedByHost || entry.descriptor.permissions.some(permission =>
      !this.#options.permits(entry.descriptor.component, permission, entry.trusted))) return 'ECOSYSTEM_HOST_PERMISSION'
    return null
  }

  #entry(id: string, revision: unknown): Entry {
    const entry = this.#entries.get(id)
    if (!entry || entry.removing) throw new Error('ECOSYSTEM_PARTICIPANT_MISSING')
    if (entry.revision !== revision) throw new Error('ECOSYSTEM_REVISION_CONFLICT')
    return entry
  }

  #active(id: string, instanceId: string): { entry: Entry; activation: Activation } {
    const entry = this.#entries.get(id)
    const activation = entry?.activation
    if (!entry || !activation || activation.id !== instanceId || !activation.runtime || !this.#current(entry, activation)) {
      throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
    }
    return { entry, activation }
  }

  #desktopPlacement(entry: Entry, activation: Activation) {
    const store = this.#options.profileSettings
    if (!store || entry.peerFingerprint || entry.descriptor.component !== PET_COMPONENT || !settingsWritable(entry)) return
    // One atomic profile record. Never expose a general file path or writable manifest field.
    const owner = JSON.stringify(['desktop-placement', settingsIdentity(entry)])
    const field = { key: 'position', type: 'text', label: '桌宠位置', maxLength: 16, persistent: true } as const
    const current = () => this.#public(entry, activation, PSYCHE_PROTOCOLS.settings)
    return Object.freeze({
      read: () => {
        if (!current()) return
        const saved = store.read(owner, [field]).position
        const point = typeof saved === 'string' && /^p(-?\d{1,6})-(-?\d{1,6})$/u.exec(saved)
        return point ? { x: Number(point[1]), y: Number(point[2]) } : undefined
      },
      save: (x: number, y: number) => {
        if (![x, y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 999999) ||
            !current() || !this.#options.desktopPlacementWritable?.()) return false
        try {
          store.write(owner, field, `p${x}-${y}`)
          return true
        } catch { return false }
      },
    })
  }

  #current(entry: Entry, activation: Activation): boolean {
    return entry.activation === activation && !activation.controller.signal.aborted && this.#unavailable(entry) === null &&
      activation.dependencies.every(binding => binding.requirement.optional ||
        (!binding.signal.aborted && this.#public(binding.provider, binding.activation, binding.requirement)))
  }

  #public(entry: Entry, activation: Activation, protocol: PsycheProtocol): boolean {
    return activation.runtime !== null && Boolean(activation.availability.get(protocolKey(protocol))) && this.#current(entry, activation)
  }

  #negotiate(entry: Entry, selections?: unknown): Dependency[] {
    const candidates = [...this.#entries.values()].filter(provider => provider !== entry && !provider.descriptor.skill && provider.activation?.runtime)
    const requires = entry.descriptor.requires
    const declarations = candidates.map(provider => defineProtocolDeclaration({
      participant: { id: provider.id },
      supports: provider.descriptor.capabilities.filter(offer => {
        const requirement = requires.find(req => protocolKey(req) === protocolKey(offer.protocol))
        if (!requirement || !this.#public(provider, provider.activation!, offer.protocol)) return false
        const allowed = callerOperations(entry, requirement)
        const operations = dependencyOperations(provider, offer).filter(operation => !allowed || allowed.includes(operation))
        return operations.length > 0 && (!requirement.operations || requirement.operations.every(op => operations.includes(op)))
      }).map(offer => offer.protocol),
    }))
    // Explicit selection is a complete snapshot, bound to the reviewed provider activation.
    // Older clients may still omit it and use unique-provider negotiation.
    const choices = new Map<string, Record<string, unknown>>()
    if (selections !== undefined) {
      if (!Array.isArray(selections) || selections.length !== requires.length) throw new Error('ECOSYSTEM_INVALID_SELECTION')
      for (const row of selections) {
        const choice = dataRecord(row)
        const req = requires.find(item => item.apiVersion === choice.apiVersion && item.kind === choice.kind)
        if (!req || choices.has(protocolKey(req))) throw new Error('ECOSYSTEM_INVALID_SELECTION')
        choices.set(protocolKey(req), choice)
      }
    }
    const coordinates = requires.map(({ operations: _operations, ...protocol }) => protocol)
    const report = this.#catalog.negotiate([
      defineProtocolDeclaration({ participant: { id: entry.id }, requires: coordinates }), ...declarations,
    ])
    if (!report.compatible) throw new Error('ECOSYSTEM_DEPENDENCY_UNAVAILABLE')
    const dependencies: Dependency[] = []
    for (const requirement of requires) {
      const key = protocolKey(requirement)
      const choice = choices.get(key)
      if (choice?.providerId === null && requirement.optional) continue
      const matches = declarations.filter(candidate => candidate.supports.some(protocol => protocolKey(protocol) === key) &&
        (!choice || candidate.participant.id === choice.providerId))
      if (choice && matches.length !== 1) throw new Error('ECOSYSTEM_PROVIDER_CONFLICT')
      if (matches.length !== 1) {
        if (requirement.optional) continue
        throw new Error(matches.length === 0 ? 'ECOSYSTEM_DEPENDENCY_UNAVAILABLE' : 'ECOSYSTEM_AMBIGUOUS_PROVIDER')
      }
      const provider = this.#entries.get(matches[0].participant.id)!
      const activation = provider.activation!
      if (choice && (choice.instanceId !== activation.id || choice.revision !== provider.revision)) {
        throw new Error('ECOSYSTEM_PROVIDER_CONFLICT')
      }
      dependencies.push({ requirement, provider, activation, signal: activation.availability.get(key)!.signal })
    }
    return dependencies
  }

  async #call(entry: Entry, activation: Activation, protocol: PsycheProtocol, operation: string,
    input: PsycheWireValue, options: {
      caller?: Activation
      callerSignal?: AbortSignal
      prepare?: () => void
      emitVoiceFrame?: import('./ecosystem-voice.js').VoiceFrameSink
      save?: () => void
    } = {}): Promise<PsycheWireValue> {
    const { caller, callerSignal, prepare, save } = options
    if (caller && caller.outgoing.size >= TASK_LIMIT) throw new Error('ECOSYSTEM_BUSY')
    const permit = activation.availability.get(protocolKey(protocol))
    if (!permit || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
    const offer = entry.descriptor.capabilities.find(offer => protocolKey(offer.protocol) === protocolKey(protocol))
    if (!offer?.operations.includes(operation)) throw new Error('ECOSYSTEM_CAPABILITY_NOT_DECLARED')
    if (activation.tasks.size >= TASK_LIMIT) throw new Error('ECOSYSTEM_BUSY')
    const key = protocolKey(protocol)
    const business = key === protocolKey(PSYCHE_PROTOCOLS.media) &&
      VOICE_BUSINESS_OPERATIONS.find(item => item === operation)
    if (business && !dependencyOperations(entry, offer).includes(operation)) throw new Error('ECOSYSTEM_PERMISSION_DENIED')
    const voice = entry.descriptor.component === VOICE_COMPONENT && key === protocolKey(PSYCHE_PROTOCOLS.media)
    const transcribing = (business === 'voice-transcribe' || (voice && operation === VOICE_TRANSCRIBE_OPERATION)) && !entry.peerFingerprint
    const cloning = voice && operation === VOICE_CLONE_OPERATION && !entry.peerFingerprint
    const preloading = voice && operation === VOICE_PRELOAD_OPERATION && !entry.peerFingerprint
    const checkingReference = voice && operation === VOICE_REFERENCE_OPERATION && !entry.peerFingerprint
    const data = ecosystemWire(input, transcribing || cloning || checkingReference ? VOICE_TRANSCRIBE_INPUT_LIMIT : undefined)
    if (business) validateVoicePayload(business, data, 'input')
    const signal = AbortSignal.any([activation.controller.signal, permit.signal, AbortSignal.timeout(cloning || preloading ? 80_000 : transcribing ? 22_000 : 15_000),
      ...(callerSignal ? [callerSignal] : [])])
    const runtime = activation.runtime!
    const action = key === protocolKey(PSYCHE_PROTOCOLS.media) && Object.hasOwn(meteredMedia, operation) ? meteredMedia[operation] :
      key === protocolKey(PSYCHE_PROTOCOLS.intake) && operation === 'read-public-page' ? 'read-public-page' : undefined
    const result = Promise.resolve().then(() => {
      if (signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
      const saveSetting = save ? () => {
        if (signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        save()
      } : undefined
      const sink = options.emitVoiceFrame
      let frame = 0
      let emitting = false
      let bytes = 0
      const emitVoiceFrame = cloning && sink ? async (wave: Uint8Array, index: number) => {
        if (emitting || index !== frame || frame >= 112 || !(wave instanceof Uint8Array) ||
            wave.length <= 44 || bytes + wave.length > 2_005_000) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
        if (signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        const copy = Buffer.from(wave)
        const channels = copy.readUInt16LE(22)
        if (copy.toString('ascii', 0, 4) !== 'RIFF' || copy.readUInt32LE(4) !== copy.length - 8 ||
            copy.toString('ascii', 8, 16) !== 'WAVEfmt ' || copy.readUInt32LE(16) !== 16 ||
            copy.readUInt16LE(20) !== 1 || ![1, 2].includes(channels) || copy.readUInt32LE(24) !== 48000 ||
            copy.readUInt16LE(32) !== channels * 2 || copy.readUInt32LE(28) !== channels * 96000 ||
            copy.readUInt16LE(34) !== 16 || copy.toString('ascii', 36, 40) !== 'data' ||
            copy.readUInt32LE(40) !== copy.length - 44 || (copy.length - 44) % (channels * 2)) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
        emitting = true
        bytes += copy.length
        try {
          await sink(copy, frame++, signal)
          if (signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_TASK_CANCELLED')
        } finally { copy.fill(0); emitting = false }
      } : undefined
      const invoke = () => runtime.invoke({ taskId: randomUUID(), protocol: { ...offer.protocol }, operation, input: data, signal,
        ...(emitVoiceFrame ? { emitVoiceFrame } : {}), ...(saveSetting ? { saveSetting } : {}) })
      if (action && this.#options.activityBudget) return this.#options.activityBudget(action, signal, invoke, { prepare })
      prepare?.()
      return invoke()
    }).finally(() => {
      activation.tasks.delete(result)
      caller?.outgoing.delete(result)
    })
    // Cancellation can return to the caller while the provider is still running.
    activation.tasks.add(result)
    caller?.outgoing.add(result)
    const started = performance.now()
    let outcome: CapabilityReceipt['outcome'] = 'failed'
    try {
      const output = await withAbort(result, signal)
      if (signal.aborted || !this.#public(entry, activation, protocol)) throw new Error('ECOSYSTEM_ACTIVATION_EXPIRED')
      const isDocument = (key === protocolKey(PSYCHE_PROTOCOLS.intake) && operation === 'read-public-page') ||
        (key === protocolKey(PSYCHE_PROTOCOLS.media) && operation === 'normalize-subtitles')
      const voicePreview = cloning || (voice && operation === VOICE_PREVIEW_OPERATION) || business === 'voice-synthesize'
      const limit = voicePreview ? VOICE_OUTPUT_LIMIT : transcribing ? VOICE_TRANSCRIBE_OUTPUT_LIMIT : isDocument ? 64 * 1024 : undefined
      const resultForCaller = ecosystemWire(output, limit)
      if (business) validateVoicePayload(business, resultForCaller, 'output')
      this.#options.onCapabilityResult?.()
      if (key === protocolKey(PSYCHE_PROTOCOLS.memory) && (operation === 'read-shared' || operation === SEARCH_SHARED)) {
        guardSharedSnapshot(output, resultForCaller)
      }
      outcome = 'returned'
      return resultForCaller
    } finally {
      if (signal.aborted) outcome = signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled'
      const receipt = { kind: offer.protocol.kind, operation, at: new Date().toISOString(),
        elapsedMs: Math.max(0, Math.round(performance.now() - started)), outcome }
      activation.lastCall = receipt
      if (outcome === 'failed' || outcome === 'timeout') activation.lastFailure = receipt
    }
  }

  #retire(entry: Entry): Promise<void> {
    if (entry.draining) return entry.draining
    const activation = entry.activation
    if (activation) {
      entry.activation = null
      entry.retirement = { activation, channelPending: entry.descriptor.permissions.includes('channel.qq'), work: null }
      entry.revision++
      activation.controller.abort()
      for (const permit of activation.availability.values()) permit?.abort()
      for (const share of activation.memoryShares.values()) share.permit.abort()
      activation.memoryShares.clear()
      activation.projectShare?.permit.abort()
      activation.projectShare = null
      activation.personaShare?.permit.abort()
    }
    const retirement = entry.retirement
    if (!retirement) return Promise.resolve()
    retirement.work ??= Promise.resolve().then(async () => {
      const retiring = retirement.activation
      await Promise.allSettled([retiring.starting, ...retiring.tasks, ...retiring.outgoing])
      if (retiring.personaShare) {
        await this.#options.personaTurns?.().reset(retiring.personaShare.signal)
        retiring.personaShare = null
      }
      if (retirement.channelPending) {
        await this.#options.drainChannel?.(entry.descriptor.component, entry.trusted)
        retirement.channelPending = false
      }
      while (retiring.cleanup.length) {
        const index = retiring.cleanup.length - 1
        await retiring.cleanup[index]()
        retiring.cleanup.splice(index, 1)
      }
      retiring.cleanupFinished = true
      entry.retirement = null
      if (entry.reason === 'ECOSYSTEM_DRAIN_TIMEOUT' || entry.reason === 'ECOSYSTEM_CLEANUP_FAILED') entry.reason = null
      if (entry.removing) this.#entries.delete(entry.id)
    }).catch(() => {
      entry.reason = 'ECOSYSTEM_CLEANUP_FAILED'
    }).finally(() => {
      retirement.work = null
      entry.revision++
      this.#changed()
    })
    const limit = this.#options.cleanupTimeoutMs ?? 10_000
    entry.draining = withAbort(retirement.work, AbortSignal.timeout(limit)).catch(() => {
      if (entry.retirement === retirement) entry.reason = 'ECOSYSTEM_DRAIN_TIMEOUT'
    }).finally(() => {
      entry.draining = null
      entry.revision++
      this.#changed()
    })
    this.#stopDependents()
    this.#changed()
    return entry.draining
  }

  #stopDependents(): void {
    for (const dependent of this.#entries.values()) {
      const activation = dependent.activation
      if (activation && !this.#current(dependent, activation)) void this.#retire(dependent)
    }
  }

  async #remove(entry: Entry): Promise<void> {
    entry.removing = true
    await this.#retire(entry)
    if (!entry.retirement) this.#entries.delete(entry.id)
    this.#changed()
  }

  #changed(): void {
    // A settings change can replace the recognizer within one activation.
    for (const entry of this.#entries.values()) {
      const previous = entry.mediaVersion
      if (previous && previous.revision !== entry.revision) {
        delete entry.mediaVersion
        previous.stop.abort()
      }
    }
    this.#options.changed?.()
  }
}
