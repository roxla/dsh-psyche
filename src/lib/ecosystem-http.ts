import { VoicePlayback } from './voice-playback.js'
import type { HttpRequest, HttpResponse, HttpRoute } from '@deepseek-ai/cordis'
import { readManagementBody, sendJson } from './bootstrap-http.js'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import type { EcosystemIpc } from './ecosystem-ipc.js'
import type { EcosystemOwner } from './ecosystem-owner.js'
import { WEB_ACTIVITY_PROVIDER, currentWebActivityProvider, webActivityReflectionExport, type runWebActivity, type webActivityStatus, type webActivityTrace } from './web-activity.js'
import type { WebActivitySchedule } from './web-activity-schedule.js'
import { VoiceCancellations } from './voice-cancellation.js'
import { voiceWorkerState, localVoiceInput, localVoiceLease, VOICE_CLONE_STATUS_OPERATION, VOICE_RECOGNIZERS_OPERATION, createLocalVoiceOutput, incrementalSpeechSegments, speechPrefix, speechSegments, readEcosystemRecognizers, readEcosystemVoices, readVoiceCloneStatus, synthesizeEcosystemVoice } from './ecosystem-voice.js'
import type { VoicePreviewUpload } from './voice-preview-upload.js'
import type { VoiceProfiles } from './voice-profile.js'
import type { LocalVideoReview } from './local-video-review.js'
import { authenticatedOwner } from './owner-http.js'
import { ownerActivityCommand } from './ecosystem-activity-command.js'
import type { DurableWebSchedule } from './durable-web-schedule.js'
import type { HostPersonaTurns } from './persona-host-turns.js'
import { recentRecallUse, setRecallUse, searchPersonalMemories, memoryPriorities, setMemoryPriority, generateDiary, pendingProjectSubmissions, readDiaryReview, writeActivityFeedback, writeActivityReadingPolicy,
  type Core, type Db, type DiaryScope, type readActivityBudget } from 'dsh-psyche-core'
import { readPersonalIntention } from './intention-context.js'
import { decidePersonalIntention, setTopicFollow } from './topic-follow.js'
import { webLearning } from './web-learning.js'
import { localOwnerIdentity } from './proactive-owner-runtime.js'
import { dailyJournal, personaBrief } from './diary-export.js'
import { readDecisionTrace } from 'dsh-psyche-core'

const VOICE_REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u

export function ecosystemRoute(options: {
  runtime: EcosystemRuntime
  guard(request: HttpRequest, response: HttpResponse): boolean
  current(): boolean
  owner: EcosystemOwner
  ipc?: EcosystemIpc
  persona?: HostPersonaTurns
  voiceUpload?: VoicePreviewUpload
  voiceProfiles?: VoiceProfiles
  localVideo?: LocalVideoReview
  localVideoCore?(): Core | null
  diary?: { database(): Db | null; canWrite(): boolean }
  ledgerCore?(): Core | null
  webLearningCore?(): Core | null
  memoryHistoryCore?(): Core | null
  memoryPriorityDb?(): Db | null
  expressions?: ReturnType<typeof import('./expression-preferences.js').createExpressionPreferences>
  participantIntakeCore?(): Core | null
  projectIntakeCore?(): Core | null
  importPage?(id: string, instanceId: string, url: unknown, current: () => boolean): Promise<{ sourceId: string; imported: boolean }>
  activityStatus?(): Promise<ReturnType<typeof webActivityStatus> & { requestId?: string | null }>
  activityBudgetStatus?(): ReturnType<typeof readActivityBudget> | null
  activityTrace?(body: Record<string, unknown>): Promise<ReturnType<typeof webActivityTrace>>
  activityReflectionDb?(): Db | null
  activityFeedbackDb?(): Db | null
  activitySchedule?: WebActivitySchedule
  durableWebSchedule?: DurableWebSchedule
  webScheduleResumeEnabled?(): boolean
  scheduleActivity?(id: string, instanceId: string, body: Record<string, unknown>, owner: NonNullable<ReturnType<typeof authenticatedOwner>>,
    current: () => boolean): Promise<ReturnType<WebActivitySchedule['view']>>
  runActivity?(id: string, instanceId: string, body: Record<string, unknown>, current: () => boolean, signal?: AbortSignal): ReturnType<typeof runWebActivity>
  cancelActivity?(requestId: unknown): boolean
  importSubtitles?(id: string, instanceId: string, url: unknown, subtitles: unknown, current: () => boolean): Promise<{
    sourceId: string; imported: boolean; cueCount: number
  }>
}): HttpRoute {
  const desktopVoice = options.persona ? createLocalVoiceOutput(options.runtime, options.voiceProfiles) : null
  const speech = new WeakMap<AbortSignal, {
    id: string
    stop: AbortController
    stream?: { turnId: string; index: number; voiceKey: string; prefix?: string; frames: VoicePlayback }
  }>()
  const cancelledSpeech = new VoiceCancellations()
  // A pull following frame zero acknowledges a packet. Only the first dispatch
  // consumes the request ID, so polling for a complete sentence stays free.
  const dispatchedSpeech = new VoiceCancellations()
  function claimSpeech(owner:AbortSignal, requestId:string) {
    dispatchedSpeech.check(owner, requestId)
    dispatchedSpeech.stop(owner, requestId)
  }
  const stopSpeech = (owner: AbortSignal, id?: unknown) => {
    const active = speech.get(owner)
    if (!active || (id !== undefined && active.id !== id)) return false
    active.stop.abort()
    speech.delete(owner)
    return true
  }
  return {
    kind: 'exact',
    path: '/api/psyche/ecosystem',
    async handler(request, response) {
      if (!options.guard(request, response)) return
      try {
        const { ownerProof, ...command } = await readManagementBody(request)
        if (!options.current()) {
          sendJson(response, 503, { ok: false, error: 'ECOSYSTEM_NOT_READY' })
          return
        }
        if (command.action === 'list') {
          sendJson(response, 200, { ok: true, participants: options.runtime.list() })
          return
        }
        if (command.action === 'owner-challenge') {
          sendJson(response, 200, { ok: true, ...options.owner.challenge() })
          return
        }
        const owner = authenticatedOwner(request)
        if (owner && !owner.isCurrent()) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
        if (!owner) options.owner.verify(command, ownerProof)
        if (command.action === 'activity' && !owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
        const body = command.action === 'activity' ? ownerActivityCommand(command) : command
        const current = () => options.current() && (owner?.isCurrent() ?? true)
        if (body.action === 'skill') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const review = await options.runtime.reviewSkill(body, owner, current)
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, review })
          return
        }
        if (body.action === 'persona-brief' || body.action === 'decision-trace') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const core = options.ledgerCore?.()
          if (!core) throw new Error('ECOSYSTEM_LEDGER_UNAVAILABLE')
          const isCurrent = () => current() && options.ledgerCore?.() === core
          const artifact = core.db.transaction(() => {
            if (body.action === 'persona-brief') return personaBrief(core.db, core.dataDir)
            const { range, before } = body
            if ((range !== 'all' && range !== 1 && range !== 7 && range !== 30) ||
                (before !== undefined && (typeof before !== 'string' || !before || before.length > 120))) {
              throw new Error('ECOSYSTEM_LEDGER_RANGE_INVALID')
            }
            const since = range === 'all' ? '' : new Date(Date.now() - range * 86_400_000).toISOString()
            const trace = readDecisionTrace(core.db, { surface: 'personal', platform: 'desktop', isCurrent }, since, before)
            if (!trace) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
            return { filename: 'decision-trace.jsonl', next: trace.next,
              content: trace.items.map(row => JSON.stringify(row) + '\n').join('') }
          })
          if (!isCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, artifact })
          return
        }
        if (options.persona && typeof body.action === 'string' && body.action.startsWith('persona-')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const persona = options.persona
          switch (body.action) {
            case 'persona-view': sendJson(response, 200, { ok: true, ...persona.view(owner.signal, body.turnId),
              microphone: options.voiceUpload ? localVoiceInput(options.runtime) : null,
              voiceKey: desktopVoice?.instance() ?? null }); return
            case 'persona-start': {
              const started = persona.start(owner.signal, body.text)
              stopSpeech(owner.signal)
              sendJson(response, 202, { ok: true, ...started, voiceKey: desktopVoice?.instance() ?? null })
              return
            }
            case 'persona-cancel': {
              const cancelled = persona.cancel(owner.signal, body.turnId)
              if (cancelled) stopSpeech(owner.signal)
              sendJson(response, 200, { ok: true, cancelled })
              return
            }
            case 'persona-reset':
              stopSpeech(owner.signal)
              sendJson(response, 200, { ok: true, reset: await persona.reset(owner.signal) }); return
            case 'persona-voice-cancel': {
              const requestId = body.requestId
              if (typeof requestId !== 'string' || !VOICE_REQUEST_ID.test(requestId)) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
              cancelledSpeech.stop(owner.signal, requestId)
              sendJson(response, 200, { ok: true, cancelled: stopSpeech(owner.signal, requestId) }); return
            }
            case 'persona-voice-prepare': {
              const { requestId, turnId, index, voiceKey } = body
              const selected = desktopVoice?.instance()
              if (typeof requestId !== 'string' || !VOICE_REQUEST_ID.test(requestId) || typeof turnId !== 'string' ||
                  typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
              cancelledSpeech.check(owner.signal, requestId)
              if (!desktopVoice || !selected || selected !== voiceKey) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
              const follow = body.followPrefix !== undefined
              const turn = persona.view(owner.signal, turnId).turn
              if (turn?.state !== 'completed' && !(follow && turn?.state === 'running')) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
              const limit = desktopVoice.limit()
              const segments = follow ? incrementalSpeechSegments(turn.text, limit, turn.state === 'completed') : speechSegments(turn.text, limit)
              if (follow && (index > segments.length || body.followPrefix !== speechPrefix(segments, index))) {
                stopSpeech(owner.signal, requestId)
                throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              }
              if (follow && index === segments.length && body.frame === 0 && !speech.has(owner.signal)) {
                sendJson(response, 200, { ok: true, turnId, index, voiceKey, waiting: turn.state === 'running', exhausted: turn.state === 'completed' })
                return
              }
              const prefix = follow ? speechPrefix(segments, index + 1) : undefined
              const validate = () => {
                const latest = persona.view(owner.signal, turnId).turn
                if (!current() || desktopVoice.instance() !== selected || !latest) return false
                if (!follow) return latest.state === 'completed'
                if (latest.state !== 'running' && latest.state !== 'completed') return false
                const updated = incrementalSpeechSegments(latest.text, limit, latest.state === 'completed')
                return updated.length > index && speechPrefix(updated, index + 1) === prefix
              }
              const count = segments.length
              const segment = segments[index]
              if (index >= count || !segment) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
              if (follow && body.frame === undefined) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
              if (body.frame !== undefined) {
                const frame = body.frame
                if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0 || frame > 112) {
                  throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
                }
                let task = speech.get(owner.signal)
                if (frame === 0 && !task) {
                  claimSpeech(owner.signal, requestId)
                  const stop = new AbortController()
                  const frames = new VoicePlayback(stop, owner.signal, () => {
                    if (speech.get(owner.signal)?.stop === stop) speech.delete(owner.signal)
                  })
                  task = { id: requestId, stop, stream: { turnId, index, voiceKey: selected, frames, prefix } }
                  speech.set(owner.signal, task)
                  const signal = AbortSignal.any([owner.signal, stop.signal])
                  void frames.produce(emit => desktopVoice.synthesize(selected, segment, signal, emit))
                }
                const stream = task?.stream
                if (!task || !stream || task.id !== requestId || stream.turnId !== turnId ||
                    stream.index !== index || stream.voiceKey !== selected) throw new Error('ECOSYSTEM_VOICE_INVALID_REQUEST')
                if (stream.prefix !== prefix) {
                  task.stop.abort()
                  throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
                }
                const stop = task.stop
                const disconnected = () => stop.abort()
                response.once?.('close', disconnected)
                const packet = await stream.frames.pull(frame).finally(() => response.off?.('close', disconnected))
                if (speech.get(owner.signal) !== task || !validate()) {
                  task.stop.abort()
                  throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
                }
                if (packet.done) task.stop.abort()
                sendJson(response, 200, { ok: true, ...packet, turnId, index, count, voiceKey, prefix, following: follow && turn.state === 'running' })
                return
              }
              if (speech.has(owner.signal)) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
              claimSpeech(owner.signal, requestId)
              const active = { id: requestId, stop: new AbortController() }
              speech.set(owner.signal, active)
              const signal = AbortSignal.any([owner.signal, active.stop.signal])
              const disconnected = () => active.stop.abort()
              response.once?.('close', disconnected)
              try {
                const wave = await desktopVoice.synthesize(selected, segment, signal)
                if (signal.aborted || speech.get(owner.signal) !== active || !validate()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
                sendJson(response, 200, { ok: true, wave, turnId, index, count, voiceKey })
              } finally {
                response.off?.('close', disconnected)
                if (speech.get(owner.signal) === active) speech.delete(owner.signal)
              }
              return
            }
            default: throw new Error('ECOSYSTEM_INVALID_ACTION')
          }
        }
        if (body.action === 'owner-list') {
          sendJson(response, 200, { ok: true, participants: options.runtime.list(true) })
          return
        }
        if (body.action === 'source-history' || body.action === 'source-withdraw') {
          const core = options.participantIntakeCore?.()
          if (!core) throw new Error('ECOSYSTEM_NOT_READY')
          const authorize = () => {
            if (!current() || core !== options.participantIntakeCore?.()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          }
          if (body.before !== undefined && (typeof body.before !== 'number' || !Number.isSafeInteger(body.before) || body.before <= 0)) {
            throw new Error('ECOSYSTEM_INVALID_ACTION')
          }
          if (body.action === 'source-withdraw') {
            if (typeof body.sourceId !== 'string' || typeof body.digest !== 'string' || body.confirm !== true) {
              throw new Error('ECOSYSTEM_INVALID_ACTION')
            }
            const by = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
            await core.withdrawParticipantSource(body.sourceId, body.digest, by, authorize)
          }
          const history = core.participantSources(body.before)
          authorize()
          sendJson(response, 200, { ok: true, ...history })
          return
        }
        if (body.action === 'project-submissions' || body.action === 'decide-project-submission') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const core = options.projectIntakeCore?.()
          if (!core) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
          const authorize = () => {
            if (!current() || options.projectIntakeCore?.() !== core) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          }
          if (body.action === 'project-submissions') {
            const submissions = pendingProjectSubmissions(core.db)
            authorize()
            sendJson(response, 200, { ok: true, submissions })
            return
          }
          const { submissionId, draftHash, decision } = body
          if (typeof submissionId !== 'string' || !/^[a-f0-9-]{36}$/u.test(submissionId) ||
              typeof draftHash !== 'string' || !/^[a-f0-9]{64}$/u.test(draftHash) || (decision !== 'approve' && decision !== 'reject')) {
            throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
          }
          const localOwnerId = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
          const result = await core.decideProjectSubmission({ submissionId, draftHash, decision, ownerId: owner.id, localOwnerId }, authorize, item => {
            if (!options.runtime.projectSubmissionAllowed(item)) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
          })
          authorize()
          sendJson(response, 200, { ok: true, result })
          return
        }
        if (options.diary && (body.action === 'diary-review' || body.action === 'diary-save' || body.action === 'diary-export')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.diary.database()
          if (!db) throw new Error('ECOSYSTEM_DIARY_UNAVAILABLE')
          const date = body.date
          const period = body.period
          if ((date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date))) ||
              (period !== 'day' && period !== 'week')) throw new Error('ECOSYSTEM_DIARY_INVALID_RANGE')
          const scope: DiaryScope = { surface: 'personal', platform: 'desktop', isCurrent: () => current() && options.diary?.database() === db }
          const input = { scope, date, period, now: new Date(), timezone: 'Asia/Shanghai' } as const
          if (body.action === 'diary-save' && (period !== 'day' || !options.diary.canWrite())) {
            throw new Error('ECOSYSTEM_DIARY_WRITE_UNAVAILABLE')
          }
          const saved = body.action === 'diary-save' ? await generateDiary(db, input) : null
          const review = readDiaryReview(db, input)
          if (!review) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          const artifact = body.action === 'diary-export' ? dailyJournal(review) : undefined
          sendJson(response, 200, { ok: true, review, skipped: saved?.skipped ?? null, artifact })
          return
        }
        if (body.action === 'expression-list' || body.action === 'expression-mode' ||
            body.action === 'expression-pause' || body.action === 'expression-decision') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.memoryPriorityDb?.()
          if (!db || !options.expressions) throw new Error('ECOSYSTEM_NOT_READY')
          const valid = () => current() && options.memoryPriorityDb?.() === db
          const result = options.expressions.manage(db, body, valid)
          sendJson(response, 200, { ok: true, ...result })
          return
        }
        if (body.action === 'search-personal-memories' || body.action === 'memory-priorities' || body.action === 'set-memory-priority' ||
            body.action === 'recent-recall-use' || body.action === 'set-recall-use') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.memoryPriorityDb?.()
          if (!db) throw new Error('ECOSYSTEM_NOT_READY')
          const valid = () => current() && options.memoryPriorityDb?.() === db
          let items
          switch (body.action) {
            case 'recent-recall-use': items = recentRecallUse(db); break
            case 'set-recall-use': items = setRecallUse(db, body, owner.id, valid); break
            case 'search-personal-memories':
              if (Object.keys(body).some(key => key !== 'action' && key !== 'query')) throw new Error('ECOSYSTEM_INVALID_MEMORY_QUERY')
              if (!valid()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              items = searchPersonalMemories(db, body.query)
              break
            case 'memory-priorities': items = memoryPriorities(db, body.artifactId); break
            case 'set-memory-priority': items = setMemoryPriority(db, body, owner.id, valid); break
          }
          if (!valid()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, items })
          return
        }
        if (body.action === 'web-learning') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const core = options.webLearningCore?.()
          if (!core) throw new Error('ECOSYSTEM_NOT_READY')
          const valid = () => current() && options.webLearningCore?.() === core
          const result = await webLearning(core, body, valid)
          if (!valid()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, result })
          return
        }
        if (options.memoryHistoryCore && body.action === 'memory-history') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const core = options.memoryHistoryCore()
          if (!core) throw new Error('ECOSYSTEM_MEMORY_UNAVAILABLE')
          const { artifactId, browse, knownAt, validAt, limit } = body
          if ((browse !== undefined && browse !== true) || (artifactId !== undefined && typeof artifactId !== 'string') ||
              (knownAt !== undefined && typeof knownAt !== 'string') ||
              (validAt !== undefined && typeof validAt !== 'string') ||
              (limit !== undefined && typeof limit !== 'number')) throw new Error('ECOSYSTEM_MEMORY_INVALID_RANGE')
          const isCurrent = () => current() && options.memoryHistoryCore?.() === core
          const result = await core.recall({ history: { artifactId, browse, knownAt, validAt }, limit },
            { surface: 'personal', platform: 'desktop', isCurrent })
          if (!isCurrent()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, browse ? { ok: true, items: result.results } : { ok: true, item: result.results[0] ?? null })
          return
        }
        if (body.action === 'activity-status' && options.activityStatus) {
          if (owner) {
            options.activitySchedule?.recheckIntention()
            options.durableWebSchedule?.recheckIntention()
          }
          const activity = await options.activityStatus()
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, activity: { ...activity,
            ...(owner && options.activityBudgetStatus ? { unifiedBudget: options.activityBudgetStatus() } : {}),
            ...(owner ? { canResumeSchedule: options.webScheduleResumeEnabled?.() === true,
              scheduled: scheduledFor(owner) } : {}) } })
          return
        }
        if (body.action === 'activity-trace' && options.activityTrace) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const trace = await options.activityTrace(body)
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          options.activitySchedule?.recheckIntention()
          options.durableWebSchedule?.recheckIntention()
          const scheduled = scheduledFor(owner)
          const providerAvailable = !!currentWebActivityProvider(options.runtime)
          sendJson(response, 200, { ok: true, trace: { ...trace, activity: { ...trace.activity, scheduled, providerAvailable } } })
          return
        }
        if (body.action === 'activity-reflection-export' && options.activityReflectionDb) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.activityReflectionDb()
          if (!db) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
          const artifact = webActivityReflectionExport(db)
          if (!current() || options.activityReflectionDb() !== db) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, artifact })
          return
        }
        if ((body.action === 'activity-topic' || body.action === 'activity-intention') && options.activityFeedbackDb) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.activityFeedbackDb()
          if (!db) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
          const authorize = () => {
            if (!current() || options.activityFeedbackDb?.() !== db) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          }
          const topic = body.action === 'activity-topic' ? setTopicFollow(db, body, owner.id, authorize) : undefined
          if (body.action === 'activity-intention') decidePersonalIntention(db, body, authorize)
          options.activitySchedule?.recheckIntention()
          options.durableWebSchedule?.recheckIntention()
          sendJson(response, 200, { ok: true, topic })
          return
        }
        if (body.action === 'activity-feedback' && options.activityFeedbackDb) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.activityFeedbackDb()
          if (!db) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
          const feedback = writeActivityFeedback(db, { id: body.activityId, revision: body.revision, rating: body.rating, ownerId: owner.id }, () => {
            if (!current() || options.activityFeedbackDb?.() !== db) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          })
          sendJson(response, 200, { ok: true, feedback })
          return
        }
        if (body.action === 'activity-reading-policy' && options.activityFeedbackDb) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const db = options.activityFeedbackDb()
          if (!db || body.provider !== WEB_ACTIVITY_PROVIDER) throw new Error('ECOSYSTEM_ACTIVITY_POLICY_UNAVAILABLE')
          const policy = writeActivityReadingPolicy(db, { intentionId: body.intentionId, provider: body.provider, revision: body.revision,
            preferredMode: body.preferredMode, reviewHash: body.reviewHash, ownerId: owner.id }, (target, revision) => {
            if (!current() || options.activityFeedbackDb?.() !== db) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
            if (body.preferredMode !== null && !readPersonalIntention(db, { now: Date.now(), personaId: 'main',
              target: { intentionId: target.intentionId, revision } })) throw new Error('ECOSYSTEM_ACTIVITY_INTENTION_EXPIRED')
          })
          sendJson(response, 200, { ok: true, policy })
          return
        }
        if (body.action === 'cancel-web-activity' && options.cancelActivity) {
          sendJson(response, 200, { ok: true, cancelled: options.cancelActivity(body.requestId) })
          return
        }
        if (body.action === 'cancel-web-schedule' && (options.activitySchedule || options.durableWebSchedule)) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const id = body.scheduleId
          if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('ECOSYSTEM_ACTIVITY_INVALID')
          const cancelled = options.activitySchedule?.cancel(owner.signal, id) || options.durableWebSchedule?.cancel(owner.id, id) || false
          sendJson(response, 200, { ok: true, cancelled, scheduled: scheduledFor(owner) })
          return
        }
        if (options.localVideo && typeof body.action === 'string' && body.action.startsWith('video-local-')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const video = options.localVideo
          async function readVideo<T>(start:(signal:AbortSignal)=>Promise<T>) {
            const connection = new AbortController()
            const close = () => connection.abort()
            response.once?.('close', close)
            try { return await start(connection.signal) }
            finally { response.off?.('close', close) }
          }
          switch (body.action) {
            case 'video-local-status': sendJson(response, 200, { ok: true, ...video.status(owner) }); return
            case 'video-local-browse': sendJson(response, 202, { ok: true, ...video.start(owner, body) }); return
            case 'video-local-pick': sendJson(response, 202, { ok: true, ...video.start(owner) }); return
            case 'video-local-poll': sendJson(response, 200, { ok: true, ...video.poll(owner, body.token) }); return
            case 'video-local-cancel': video.cancel(owner, body.token); sendJson(response, 200, { ok: true }); return
            case 'video-local-detail': {
              const frame = await readVideo(signal => video.detail(owner, body.token, body.requestedMs, body.atMs, body.batchId, signal))
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorize(owner, body.token)
              sendJson(response, 200, { ok: true, frame })
              return
            }
            case 'video-local-discuss-stop':
            case 'video-local-speech-stop':
            case 'video-local-frame-stop': {
              const kind = body.action === 'video-local-discuss-stop' ? 'discuss' :
                body.action === 'video-local-speech-stop' ? 'speech' : 'frame'
              const stopped = video.stopSampling(owner, body.token, body.batchId, kind)
              sendJson(response, 200, { ok: true, stopped })
              return
            }
            case 'video-local-frame': {
              const frame = await readVideo(signal => video.frame(owner, body.token, body.atMs, body.batchId, body.playback, signal))
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorize(owner, body.token)
              sendJson(response, 200, { ok: true, frame })
              return
            }
            case 'video-local-correct':
            case 'video-local-transcribe': {
              const transcript = body.action === 'video-local-correct'
                ? await video.correct(owner, body.token, body)
                : await readVideo(signal => video.transcribe(owner, body.token, body, signal))
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorizeTranscript(owner, body.token, transcript.transcriptId)
              sendJson(response, 200, { ok: true, transcript })
              return
            }
            case 'video-local-preview-stop': {
              const stopped = video.stopPreview(owner, body.token, body.previewId)
              sendJson(response, 200, { ok: true, stopped })
              return
            }
            case 'video-local-preview': {
              const clip = await readVideo(signal => video.preview(owner, body.token, body, signal))
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorize(owner, body.token)
              sendJson(response, 200, { ok: true, clip })
              return
            }
            case 'video-local-subtitles': {
              const subtitles = await video.previewSubtitles(owner, body.token, body.text)
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorizeSubtitle(owner, body.token, subtitles.subtitleId)
              sendJson(response, 200, { ok: true, subtitles })
              return
            }
            case 'video-local-discuss': {
              const answer = await readVideo(signal => video.discuss(owner, body.token, body, signal))
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorize(owner, body.token)
              if (body.shareSubtitles === true) video.authorizeSubtitle(owner, body.token, body.subtitleId)
              if (body.shareTranscript === true) {
                const ids = Array.isArray(body.transcriptIds) ? body.transcriptIds : [body.transcriptId]
                for (const id of ids) video.authorizeTranscript(owner, body.token, id)
              }
              sendJson(response, 200, { ok: true, answer })
              return
            }
            case 'video-local-receipt': {
              const receipt = await video.receipt(owner, body.token, body.includeSubtitleId, body.transcriptIds, body.frameRefs)
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              video.authorizeReceipt(owner, body.token, receipt)
              sendJson(response, 200, { ok: true, receipt })
              return
            }
            case 'video-local-save': {
              if (body.saveObservations !== true) throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
              const core = options.localVideoCore?.()
              if (!core) throw new Error('ECOSYSTEM_VIDEO_UNAVAILABLE')
              const receipt = await video.receipt(owner, body.token, body.includeSubtitleId,
                body.includeSubtitleId === undefined ? body.transcriptIds : [], body.includeSubtitleId === undefined ? body.frameRefs : [])
              if (!receipt.inspectedAt) throw new Error('ECOSYSTEM_VIDEO_INVALID_OBSERVATION')
              // Keep subtitle consent independent from previously saved or withdrawn frame and audio observations.
              const selected = body.includeSubtitleId === undefined ? receipt.observations
                : receipt.observations.filter(item => item.kind === 'user-subtitles')
              const observations = JSON.stringify({ provider: receipt.provider, metadata: receipt.metadata, observations: selected })
              const localOwner = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
              const saved = await core.importLocalVideoReview({ fileSha256: receipt.sha256, name: receipt.label,
                reviewedAt: receipt.inspectedAt, observations, createdBy: localOwner }, () => {
                if (!current() || options.localVideoCore?.() !== core) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
                if (body.includeSubtitleId === undefined) video.authorizeReceipt(owner, body.token, receipt)
                else video.authorizeSubtitle(owner, body.token, body.includeSubtitleId)
              })
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              if (body.includeSubtitleId === undefined) video.authorizeReceipt(owner, body.token, receipt)
              else video.authorizeSubtitle(owner, body.token, body.includeSubtitleId)
              sendJson(response, 200, { ok: true, sourceId: saved.sourceId, imported: saved.imported })
              return
            }
            default: throw new Error('ECOSYSTEM_INVALID_ACTION')
          }
        }
        if (options.voiceProfiles && typeof body.action === 'string' && body.action.startsWith('voice-profile-')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          if (typeof body.id !== 'string' || typeof body.instanceId !== 'string') throw new Error('ECOSYSTEM_VOICE_PROFILE_INVALID_REQUEST')
          const coordinate = { id: body.id, instanceId: body.instanceId, voiceRevision: body.voiceRevision }
          const profile = options.voiceProfiles
          switch (body.action) {
            case 'voice-profile-view': sendJson(response, 200, { ok: true, profile: profile.view(owner, coordinate) }); return
            case 'voice-profile-pick': sendJson(response, 202, { ok: true, ...profile.start(owner, coordinate) }); return
            case 'voice-profile-poll': sendJson(response, 200, { ok: true, ...profile.poll(owner, body.token, coordinate) }); return
            case 'voice-profile-cancel': profile.cancel(owner, body.token); sendJson(response, 200, { ok: true }); return
            case 'voice-profile-save': sendJson(response, 200, { ok: true, profile: profile.save(owner, coordinate, body) }); return
            case 'voice-profile-change':
              if (body.transition === 'use-daily') {
                const service = localVoiceLease(options.runtime, coordinate.id, coordinate.instanceId, VOICE_CLONE_STATUS_OPERATION, coordinate.voiceRevision)
                const signal = AbortSignal.any([owner.signal, service.signal])
                const status = await readVoiceCloneStatus(options.runtime, coordinate.id, coordinate.instanceId, signal)
                if (!current() || signal.aborted || !status.ready) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
                service.check()
                coordinate.voiceRevision = service.revision
              }
              sendJson(response, 200, { ok: true, profile: profile.change(owner, coordinate, body.revision, body.transition) }); return
            case 'voice-profile-stop': sendJson(response, 200, { ok: true, stopped: profile.stop(owner, coordinate, body.previewId) }); return
            case 'voice-profile-preview': {
              const output = await profile.preview(owner, coordinate, body.revision, body.text, body.previewId)
              if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              sendJson(response, 200, { ok: true, ...output })
              return
            }
            default: throw new Error('ECOSYSTEM_INVALID_ACTION')
          }
        }
        if (options.voiceUpload && typeof body.action === 'string' && body.action.startsWith('voice-upload-')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const upload = options.voiceUpload
          if (body.action === 'voice-upload-cancel') {
            sendJson(response, 200, { ok: true, cancelled: upload.cancel(owner.signal, body.uploadId) })
          } else if (body.action === 'voice-upload-begin') {
            sendJson(response, 202, { ok: true, ...upload.begin(owner.signal, body) })
          } else if (body.action === 'voice-upload-append') {
            sendJson(response, 200, { ok: true, ...upload.append(owner.signal, body.uploadId, body.offset, body.chunk) })
          } else if (body.action === 'voice-upload-finish') {
            const disconnected = () => upload.cancel(owner.signal, body.uploadId)
            response.once?.('close', disconnected)
            const preview = await upload.finish(owner.signal, body.uploadId)
              .finally(() => response.off?.('close', disconnected))
            if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
            sendJson(response, 200, { ok: true, ...preview })
          } else throw new Error('ECOSYSTEM_INVALID_ACTION')
          return
        }
        if (body.action === 'pair-peer' && options.ipc) {
          const pairing = await options.ipc.pair(body.component, body.publicKey, current)
          sendJson(response, 200, { ok: true, pairing })
          return
        }
        if (typeof body.id !== 'string') throw new Error('ECOSYSTEM_PARTICIPANT_MISSING')
        if ((body.action === 'channel-preview' || body.action === 'source-preview' || body.action === 'source-import') &&
            typeof body.instanceId === 'string') {
          const controller = new AbortController()
          const cancel = () => controller.abort()
          response.once?.('close', cancel)
          try {
            const signal = owner ? AbortSignal.any([owner.signal, controller.signal]) : controller.signal
            if (body.action === 'channel-preview') {
              const preview = await options.runtime.previewChannel(body.id, body.instanceId, body, current, signal)
              if (signal.aborted || !current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
              sendJson(response, 200, { ok: true, preview })
              return
            }
            const core = options.participantIntakeCore?.()
            if (!core) throw new Error('ECOSYSTEM_NOT_READY')
            const review = await options.runtime.reviewSource(body.id, body.instanceId, body.revision,
              () => current() && core === options.participantIntakeCore?.(), signal)
            review.authorize()
            if (body.action === 'source-preview') {
              sendJson(response, 200, { ok: true, preview: { ...review.document, digest: review.digest, risks: review.risks } })
              return
            }
            if (body.digest !== review.digest) throw new Error('ECOSYSTEM_SOURCE_VERSION_CONFLICT')
            const createdBy = localOwnerIdentity().id.replace(/^local-owner:(?:uid:)?/, 'os:')
            const saved = await core.importParticipantSource({ ...review.document, createdBy }, review.authorize)
            review.authorize()
            sendJson(response, 200, { ok: true, sourceId: saved.sourceId, imported: saved.imported })
          } finally {
            response.off?.('close', cancel)
          }
          return
        }
        if (body.action === 'authorize') await options.runtime.authorize(body.id, body.revision, owner?.signal, body.providers, current)
        else if (body.action === 'revoke') await options.runtime.revoke(body.id, body.revision, () => {
          if (owner && options.durableWebSchedule && options.runtime.list().some(item =>
            item.id === body.id && item.builtIn && item.component === WEB_ACTIVITY_PROVIDER)) options.durableWebSchedule.cancel(owner.id)
        })
        else if (body.action === 'retry-cleanup') await options.runtime.retryCleanup(body.id, body.revision)
        else if (body.action === 'disconnect-peer' && options.ipc) await options.ipc.disconnect(body.id, body.revision)
        else if (body.action === 'share-memory' && typeof body.instanceId === 'string') {
          await options.runtime.setMemoryShare(body.id, body.instanceId, body.revision, body.artifactId, body.artifactRevision, owner?.signal)
        }
        else if (body.action === 'share-project' && typeof body.instanceId === 'string') {
          if (body.allowSubmission === true && !owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          options.runtime.setProjectShare(body.id, body.instanceId, body.revision, body.sessionRef, body.branchKey,
            body.allowEvidence, body.allowHistory, body.allowSubmission)
        } else if (body.action === 'set-persona-history' && typeof body.instanceId === 'string') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          options.runtime.setPersonaHistory(body.id, body.instanceId, body.revision, body.enabled, owner.signal)
        } else if (body.action === 'set-persona-access' && typeof body.instanceId === 'string') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          await options.runtime.setPersonaAccess(body.id, body.instanceId, body.revision, body.enabled, owner.signal)
        } else if ((body.action === 'set-persona-playback' || body.action === 'set-persona-recording') && typeof body.instanceId === 'string') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          await options.runtime.setPersonaMedia(body.id, body.instanceId, body.action === 'set-persona-playback' ? 'playback' : 'recording',
            body.revision, body.enabled, owner.signal)
        } else if (body.action === 'set-persona-stickers' && typeof body.instanceId === 'string') {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          options.runtime.setPersonaStickers(body.id, body.instanceId, body.revision, body.enabled, owner.signal)
        }
        else if (body.action === 'settings' && typeof body.instanceId === 'string') {
          const settings = await options.runtime.settings(body.id, body.instanceId)
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, ...settings })
          return
        } else if (body.action === 'write-setting' && typeof body.instanceId === 'string') {
          await options.runtime.writeSetting(body.id, body.instanceId, body.revision, body.key, body.value, owner?.signal, current)
        } else if (body.action === 'import-page' && typeof body.instanceId === 'string' && options.importPage) {
          const result = await options.importPage(body.id, body.instanceId, body.url, current)
          sendJson(response, 200, { ok: true, ...result })
          return
        } else if (body.action === 'run-web-activity' && typeof body.instanceId === 'string' && options.runActivity) {
          const result = await options.runActivity(body.id, body.instanceId, body, current, owner?.signal)
          sendJson(response, 200, { ok: true, ...result })
          return
        } else if (body.action === 'schedule-web-activity' && typeof body.instanceId === 'string' && options.scheduleActivity) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const scheduled = await options.scheduleActivity(body.id, body.instanceId, body, owner, current)
          sendJson(response, 202, { ok: true, scheduled })
          return
        } else if (body.action === 'voice-list' && typeof body.instanceId === 'string') {
          const result = await readEcosystemVoices(options.runtime, body.id, body.instanceId)
          sendJson(response, 200, { ok: true, ...result })
          return
        } else if (body.action === 'voice-preview' && typeof body.instanceId === 'string') {
          const result = await synthesizeEcosystemVoice(options.runtime, body.id, body.instanceId, body.text, body.voice, owner?.signal)
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          sendJson(response, 200, { ok: true, ...result })
          return
        } else if (typeof body.instanceId === 'string' && (body.action === VOICE_RECOGNIZERS_OPERATION ||
            body.action === 'voice-clone-status' || body.action === 'voice-model-preload' ||
            body.action === 'voice-model-state' || body.action === 'voice-model-release')) {
          if (!owner) throw new Error('ECOSYSTEM_OWNER_PROOF_REJECTED')
          const { id, instanceId, action } = body
          const service = localVoiceLease(options.runtime, id, instanceId, action, body.voiceRevision)
          const signal = AbortSignal.any([owner.signal, service.signal])
          let result
          if (action === VOICE_RECOGNIZERS_OPERATION) {
            result = { recognizers: await readEcosystemRecognizers(options.runtime, id, instanceId, signal), voiceRevision: service.revision }
          } else if (action === 'voice-model-state' || action === 'voice-model-release') {
            result = { diagnostics: await voiceWorkerState(options.runtime, id, instanceId, action, signal) }
          } else {
            result = await readVoiceCloneStatus(options.runtime, id, instanceId, signal, action === 'voice-model-preload')
          }
          if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
          if (signal.aborted) throw new Error('ECOSYSTEM_VOICE_UNAVAILABLE')
          service.check()
          sendJson(response, 200, { ok: true, ...result })
          return
        } else if (body.action === 'import-subtitles' && typeof body.instanceId === 'string' && options.importSubtitles) {
          const result = await options.importSubtitles(body.id, body.instanceId, body.url, body.subtitles, current)
          sendJson(response, 200, { ok: true, ...result })
          return
        } else throw new Error('ECOSYSTEM_INVALID_ACTION')
        if (!current()) throw new Error('ECOSYSTEM_OWNER_RESULT_EXPIRED')
        sendJson(response, 200, { ok: true, participants: options.runtime.list(true) })
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        const code = /^ECOSYSTEM_[A-Z_]{1,64}$/.test(message) ? message : 'ECOSYSTEM_ACTION_FAILED'
        const status = code.startsWith('ECOSYSTEM_OWNER_') ? 403
          : code.includes('CONFLICT') || code.includes('EXPIRED') || code.includes('BUSY') ? 409 : 400
        sendJson(response, status, { ok: false, error: code })
      }
    },
  }

  function scheduledFor(owner: NonNullable<ReturnType<typeof authenticatedOwner>>) {
    const live = options.activitySchedule?.view(owner.signal) ?? null
    const durable = options.durableWebSchedule?.view(owner.id) ?? null
    if (options.activitySchedule?.pendingState) return live
    if (options.durableWebSchedule?.pendingState) return durable
    return live && durable ? (live.dueAt > durable.dueAt ? live : durable) : durable ?? live
  }
}
