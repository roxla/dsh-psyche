/** Psyche domain coordinates carried by DSH Standard protocol declarations. */
export interface PsycheSkillDeclaration {
  /** Optional single-version pin, available only with a local bundle reader. */
  readonly bundle?: { readonly key: string; readonly source: string; readonly version: string; readonly sha256: string }
  readonly purpose: string
  readonly risk: string
  readonly evidence: string
  readonly evidencePage?: { readonly url: string; readonly sha256: string }
  readonly sample: string
  readonly expected: string
}

export const VOICE_BUSINESS_OPERATIONS = ['voice-synthesize', 'voice-transcribe'] as const
export type VoiceBusinessOperation = (typeof VOICE_BUSINESS_OPERATIONS)[number]
export type VoiceBusinessPermission = `${VoiceBusinessOperation}.${'provide' | 'use'}`

export const PSYCHE_PROTOCOLS = {
  skill: { apiVersion: 'skill.psyche/v1alpha1', kind: 'Skill' },
  intake: { apiVersion: 'intake.psyche/v1alpha1', kind: 'Intake' },
  memory: { apiVersion: 'memory.psyche/v1alpha1', kind: 'Memory' },
  persona: { apiVersion: 'persona.psyche/v1alpha1', kind: 'Persona' },
  state: { apiVersion: 'state.psyche/v1alpha1', kind: 'State' },
  activity: { apiVersion: 'activity.psyche/v1alpha1', kind: 'Activity' },
  media: { apiVersion: 'media.psyche/v1alpha1', kind: 'Media' },
  channel: { apiVersion: 'channel.psyche/v1alpha1', kind: 'Channel' },
  settings: { apiVersion: 'settings.psyche/v1alpha1', kind: 'SettingsContribution' },
} as const

export interface PsycheProtocol {
  readonly apiVersion: string
  readonly kind: string
}

export type PsycheWireValue = null | boolean | number | string | readonly PsycheWireValue[] | {
  readonly [key: string]: PsycheWireValue
}

/** Owner-signed Activity calls are carried by the host management transport. */
export const PSYCHE_OWNER_ACTIVITY_OPERATIONS = ['status', 'execute', 'schedule', 'cancel', 'trace', 'reflection-export'] as const

export interface PsycheWebActivityInput {
  readonly id: string
  readonly instanceId: string
  readonly revision: number
  readonly intentionId: string
  readonly intentionRevision: number
  readonly url: string
  readonly goal: string
  readonly overridePolicyId?: string
}

export type PsycheOwnerActivityCall = {
  readonly action: 'activity'
  readonly protocol: typeof PSYCHE_PROTOCOLS.activity
} & (
  | { readonly operation: 'status' | 'reflection-export'; readonly input: null }
  | { readonly operation: 'execute'; readonly input: PsycheWebActivityInput & { readonly requestId: string } }
  | { readonly operation: 'schedule'; readonly input: PsycheWebActivityInput & {
    readonly delayMinutes: number; readonly repeatCount?: number; readonly repeatHours?: 1 | 6 | 24; readonly persistAfterRestart?: boolean
  } }
  | { readonly operation: 'cancel'; readonly input: { readonly target: 'execution' | 'schedule'; readonly id: string } }
  | { readonly operation: 'trace'; readonly input: {
    readonly status?: 'all' | 'dispatched' | 'succeeded' | 'unknown'; readonly range?: 1 | 7 | 30 | 'all'; readonly before?: string
  } }
)

/** Coarse runtime facts for the Owner-authorized native renderer. */
export interface PsychePersonaPresence {
  readonly mood: 'steady' | 'bright' | 'quiet' | 'expressive' | null
  readonly activity: 'idle' | 'web-activity'
}

export interface PsychePersonaView {
  readonly available: boolean
  readonly turn: { readonly id: string; readonly text: string; readonly state: 'running' | 'completed' | 'cancelled' | 'failed' } | null
  readonly presence?: PsychePersonaPresence
}

export interface PsycheDesktopSticker {
  readonly base64: string
  readonly caption: string
}

export interface PsychePersonaDialogue {
  readonly signal: AbortSignal
  view(turnId?: string): PsychePersonaView
  start(text: string): PsychePersonaView
  cancel(turnId: string): boolean
  reset(): Promise<boolean>
  /** Optional Owner-approved recent display history. Separate from the live Agent session. */
  recentDialogue?(): readonly { readonly input: string; readonly text: string }[] | null
  clearRecentDialogue?(): void
  /** Optional playback of this conversation's latest completed reply. */
  playbackAvailable?(): boolean
  synthesizeReply?(turnId: string, signal: AbortSignal, index?: number, voiceKey?: string,
    consume?: (frame: { wave: string; durationMs: number; index: number; signal: AbortSignal }) => Promise<void>): Promise<{
    readonly count?: number; readonly voiceKey?: string
    readonly wave: string; readonly durationMs: number; readonly signal: AbortSignal
  }>
  recordingSignal?(): AbortSignal | null
  transcribeRecording?(wave: Uint8Array, signal: AbortSignal): Promise<string>
  stickerSignal?(): AbortSignal | null
  previewSticker?(signal: AbortSignal): Promise<PsycheDesktopSticker | null>
}

export interface PsycheActivationContext {
  readonly verifiedSkillBundle?: string
  readonly participantId: string
  readonly instanceId: string
  readonly signal: AbortSignal
  /** Validated profile settings for fields that the native contribution declared persistent. */
  readonly initialSettings?: Readonly<Record<string, boolean | number | string>>
  /** Native desktop pet only. Virtual desktop pixels, bound to the active profile. */
  readonly desktopPlacement?: {
    read(): { x: number; y: number } | undefined
    save(x: number, y: number): boolean
  }
  /** Register cleanup immediately after acquiring a resource. */
  addCleanup(dispose: () => void | Promise<void>): void
  /** Publish availability for a declared protocol in this activation. */
  setAvailable(protocol: PsycheProtocol, available: boolean): void
  /** Invoke a public-data operation on an exact dependency selected during negotiation. */
  requestPublic(protocol: PsycheProtocol, operation: string, input: PsycheWireValue, signal?: AbortSignal): Promise<PsycheWireValue>
  /** Operations still available on the exact providers selected during activation. */
  discoverPublic?(): readonly { protocol: PsycheProtocol; operations: readonly string[] }[]
  isActive?(): boolean
  sharedMemorySignal?(artifactId: string): AbortSignal | null
  sharedProjectSignal?(): AbortSignal | null
  /** Available to an explicitly authorized native renderer for its own conversation. */
  personaDialogue?(): PsychePersonaDialogue | null
}

export interface PsycheCapabilityCall {
  readonly taskId: string
  readonly protocol: PsycheProtocol
  readonly operation: string
  readonly input: PsycheWireValue
  readonly signal: AbortSignal
  /** Commit the current validated Owner setting before applying it to native resources. */
  saveSetting?(): void
  /** In-process local synthesis only. Await consumption before delivering the following WAV frame. */
  emitVoiceFrame?(wave: Uint8Array, index: number): Promise<void>
}

export interface PsycheCapabilityRuntime {
  invoke(call: PsycheCapabilityCall): PsycheWireValue | Promise<PsycheWireValue>
  onReady?(): void
}

export interface PsycheParticipant {
  /** Snapshot only. Never execute bundle contents during verification. */
  readSkillBundle?(): readonly { path: string; bytes: Uint8Array; executable: boolean }[]
  /** Portable Community v0.15 descriptor. The host validates it before invoking activate. */
  readonly manifest: unknown
  activate(context: PsycheActivationContext): PsycheCapabilityRuntime | Promise<PsycheCapabilityRuntime>
}

export interface PsycheParticipantRegistration {
  readonly registrationId: string
  dispose(): Promise<void>
}

/** The Cordis service exposes registration only. Owners and Core keep their separate interfaces. */
export interface PsycheEcosystemService {
  register(participant: PsycheParticipant): PsycheParticipantRegistration
}
