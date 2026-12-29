// 心灵（Psyche）· DeepSeek Harness 插件入口 · P1 核心
//
// 职责：只做「装配 + 转发」——Config Schema、Runtime（库/日志/偏好/用量）、boot、
//   11 个工具的注册、systemPrompt 段落热挂摘、webServer 六条路由、ctx.psyche 服务。
//   业务判定一律在 lib/store.ts / lib/panel.ts，本文件不写业务 SQL、不碰状态机。
// 约束：status/panel/usage/ops/sea 五条读路由只读，不写库、不改 profile；
//   写口只有 /prefs（视图偏好）与 ops 的三个动作，且每次写都落一条日志。
// 约束：工具可能在 boot 完成前被调用，所以每个桥接都先 await ready 再转发，
//   绝不把半初始化的 Core 交出去；boot 失败也不抛给宿主，而是折进 status().error。
// 设计文档：dsh-psyche-DEV.md v13 的 §14 范围（schema+migrations+适配器自检、operations 幂等、
//   五写五读工具、revision/supersedes、Event→Artifact 反向查询、慢查询记账与备份边界）。
// 调用方：宿主 Cordis 调 apply()；Web 面板打 /api/psyche/*；模型侧经工具表调到 buildTools()。
// 注意：后续阶段（检索投影、心情、QQ 通道、桌宠）不在这个包里。
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, parse as parsePath, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Service } from '@deepseek-ai/cordis'
import type { Context, HttpRequest, HttpRoute, HttpResponse } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Schema } from '@deepseek-ai/schemastery'
import { nowIso, openDatabase } from './lib/adapter.js'
import { rebuildFtsIndex, verifyFtsIndex } from './lib/fts.js'
import { markInterruptedRecallRuns } from './lib/recall-receipt.js'
import { ensureProductDataDir } from './lib/product-isolation.js'
import { installQqToolGuard, isQqSessionId, QqToolPresentation, type QqPresentationAgent,
  type QqToolCapability, type QqToolExecutionView } from './lib/qq-tool-scope.js'
import { createMemoryAccessResolver, createMemoryToolCore, createQqRememberEvidence, type GroupMemoryTurn, type MemoryAccess } from './lib/qq-memory-access.js'
import type { Db, DbHealth, DbLogger, OpenAttempt, SelfCheck } from './lib/adapter.js'
import { Core, PHASE_LABELS, decideGrowthCandidate, formatConfirmedGrowthLine, growthCandidateContentHash, listGrowthCandidates, planDigestJob, projectMoodTone, readConfirmedGrowthChanges, registerLateSourceOnCapture } from './lib/store.js'
import { resumeDigestOnStartup } from './lib/digest-resume.js'
import { digestGroupGapCounts } from './lib/digest-gaps.js'
import { groupResumeScopeAllows, runGroupDigestEntry } from './lib/group-digest-entry.js'
import { runDigestWorkerOnce } from './lib/digest-worker.js'
import { createDigestSummarizer } from './lib/digest-summarizer.js'
import { startDigestScheduler, type DigestScheduler } from './lib/digest-scheduler.js'
import { cancelReminder, createReminder, enqueueReminderReply, listReminders } from './lib/store.js'
import { NO_REPLY_WINDOW_AT, createReminderDelivery } from './lib/reminder-delivery.js'
import { isOwnerReminderScope as isOwnerReminderScopeByScope, readOwnerUin } from './lib/reminder-owner.js'
import { resolveReminderDelivery as resolveReminderDeliveryByFacade } from './lib/reminder-resolve.js'
import { ReminderTicker } from './lib/reminder-ticker.js'
import { loadAccessEpochs, saveAccessEpochs } from './lib/store.js'
import { beginAccessEpochChange, commitAccessEpochChange, loadPendingEpochs } from './lib/store.js'

/**
 * 提醒行 → 工具层视图。刻意丢掉 persona_id / request_id / contact_id：
 * 模型只需要判断「什么时候、提醒什么、现在什么状态」，
 * 内部记账字段露出去只会被它当成可引用的内容。
 */
function reminderView(row: {
  reminder_id: string
  due_at: string
  text: string
  status: string
  delivery_state: string
  created_at: string
  channel?: 'desktop' | 'qq'
  next_attempt_at?: string | null
}): {
  reminderId: string
  dueAt: string
  text: string
  status: string
  deliveryState: string
  createdAt: string
  channel?: 'desktop' | 'qq'
  nextAttemptAt: string | null
} {
  return {
    reminderId: row.reminder_id,
    dueAt: row.due_at,
    text: row.text,
    status: row.status,
    deliveryState: row.delivery_state,
    createdAt: row.created_at,
    channel: row.channel,
    nextAttemptAt: row.next_attempt_at ?? null,
  }
}
import { startQqGroupRuntime } from './lib/qq-group-runtime.js'
import { installProductionGroupInputProof } from './lib/group-production-proof.js'
import type { GroupScheduler } from './lib/group-scheduler.js'
import type { CaptureInput, DigestDb, ResolveContactInput } from './lib/store.js'
import { buildTools } from './lib/tools.js'
import { auditConfigLoad, behaviorOf, type BehaviorState } from './lib/behavior.js'
import { buildPanel } from './lib/panel.js'
import type { PanelPayload } from './lib/panel.js'
import { readPrefs, writePrefs } from './lib/prefs.js'
import type { PanelPrefs } from './lib/prefs.js'
import { buildSeaScene, buildSeaSceneV4, seaLayout, dataInstanceKey, resolveSeaWindow } from './lib/sea.js'
import { readSeaState, SEA_STATE_SECTIONS } from './lib/sea-state.js'
import { buildNodeDetail } from './lib/node-detail.js'
import { listArchiveRows } from './lib/archive.js'
import { createOwnerArchive } from './lib/owner-archive.js'
import {
  applyPendingRestore,
  readRestoreJournal,
  restoreJournalPresent,
} from './lib/restore.js'
import type { RestoreApplyOutcome } from './lib/restore.js'
import { decideProposal } from './lib/proposals.js'
import { SCHEMA_VERSION } from './lib/schema.js'
import { ALGORITHM_VERSION } from './lib/derive.js'
import { OpLogger, backupDatabase, buildOps } from './lib/ops.js'
import type { OpsPayload } from './lib/ops.js'
import { aggregateUsage } from './lib/usage.js'
import type { UsagePayload } from './lib/usage.js'
import { readSelfUsage, UsageWriter, USAGE_CATEGORIES } from './lib/self-usage.js'
import { budgetManagedModelStream, hostUsageIdentity, observeHostUsage, type HostUsageOptions } from './lib/host-usage.js'
import { CODE, PsycheError, toErrorPayload } from './lib/errors.js'
import type { ErrorPayload } from './lib/errors.js'
import { httpErrorBody, toPanelView, toStatusView } from './lib/http-dto.js'
import type { InitSnapshot } from './lib/persona-init.js'
import { createPersonaInitService } from './lib/persona-init-service.js'
import type { PersonaInitService } from './lib/persona-init-service.js'
import { buildBootstrapRoutes, sendJson as sendBootstrapJson } from './lib/bootstrap-http.js'
import { RuntimeActivation, type ActivationState } from './lib/runtime-activation.js'
import { buildGrantRoutes } from './lib/grant-routes.js'
import { buildInjectionRoutes, RecallDeliveries, seaRecallStages, type SeaRecallBinding } from './lib/injection-routes.js'
import { registerRememberRoutes } from './lib/remember-routes.js'
import { observeContinuation, overflowJournal, type ContinuationAccess } from './lib/desktop-continuation.js'
import { registerProjectHandoffRoutes } from './lib/project-handoff-routes.js'
import { buildProjectBrief, captureStepProject, readActiveProjectBinding, sessionProjectBranch } from './lib/project-brief.js'
import { findActiveProjectBinding, planDigestScopeFromCapture } from './lib/project-binding.js'
import { buildConversationRecall, conversationRecallEvidenceCurrent } from './lib/conversation-recall.js'
import {
  buildRecallMessage,
  delegationOfAgent,
  enforceConversationRecall,
  extractRecallQuery,
  retireRecallSurfaceBlocks,
  scopeConversationRecall,
  stripPreviousMemory,
  sourceKindOf,
  stripRecallBlocks,
  textOfContent,
  type ConversationRecallGrant,
  type RecallQuery,
} from './lib/pre-step-recall.js'
import { groupHash, ingestAffectSignal, inspectErase, recordRecallResponse } from 'dsh-psyche-core'
import { planAffectContact } from './lib/affect-contact.js'
import { briefPlatformFor, isDelegatedAgent, resolveSessionChannel } from './lib/session-channel.js'
import { AssemblyReceiptStore } from './lib/assembly-receipt.js'
import type { ChannelBinding } from './lib/session-channel.js'
import type { RememberPersistence } from './lib/remember-button.js'
import { PRESET_IDS, loadPresets } from './lib/presets.js'
import { CaptureHost } from './lib/capture-host.js'
import { SessionLogTurnIndex, type SessionPersistenceLike } from './lib/session-log-turns.js'
import type { SessionEventLike, SessionLike } from './lib/capture-host.js'
import { GhostSyncHost } from './lib/sync-recovery.js'
import { CaptureCursorStore } from './lib/capture-cursor.js'
import { RecoveryScanner } from './lib/recovery-scanner.js'
import { createHostBindingCapability, RuntimeInputStore } from './lib/runtime-input.js'
import { openPetHistory } from './lib/pet-dialogue-history.js'
import { HostPersonaTurns, PERSONA_SESSION_PREFIX } from './lib/persona-host-turns.js'
import type { AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import { AgentBindingLifecycle } from './lib/channel-binding.js'
import { HostChannelRegistry } from './lib/host-channels.js'
import { provideQqBridgePorts, qqAccountOfSession, qqSessionIdFor, qqTargetOf, sameQqAccessProof,
  type QqBridge, type QqAccessProof } from './lib/qq-bridge.js'
import { checkQqBusiness, QqBusinessLifecycle, QqConnectionControl } from './lib/qq-business-lifecycle.js'
import { transportCapabilities } from './lib/qq-capabilities.js'
import { EcosystemRuntime } from './lib/ecosystem-runtime.js'
import { VoicePreviewUpload } from './lib/voice-preview-upload.js'
import { VoiceProfiles } from './lib/voice-profile.js'
import { createLocalVideoEngine } from './lib/local-video-engine.js'
import { currentVideoInterest } from './lib/video-interest.js'
import { LocalVideoReview } from './lib/local-video-review.js'
import { createVideoDiscussion } from './lib/video-discussion.js'
import { ecosystemRoute } from './lib/ecosystem-http.js'
import { EcosystemIpc } from './lib/ecosystem-ipc.js'
import { EcosystemOwner, ownerPublicKeyAtStartup } from './lib/ecosystem-owner.js'
import { authenticatedOwner, OwnerHttpAuthority } from './lib/owner-http.js'
import { createCoreStateParticipant } from './lib/ecosystem-state.js'
import { createEcosystemSettingsStore } from './lib/ecosystem-settings-store.js'
import { personaPresence } from './lib/persona-presence.js'
import { createCoreMemoryParticipant } from './lib/ecosystem-memory.js'
import { createProjectMemoryAccess } from './lib/ecosystem-project.js'
import { activeContinuity, continuitySection, type ContinuityGrant } from './lib/continuity-surface.js'
import { CompactionContinuity, type ContinuityPoint } from './lib/compaction-continuity.js'
import { createCompactionProofStore } from './lib/compaction-proof-store.js'
import { importEcosystemSubtitles, importEcosystemWebPage } from './lib/ecosystem-web-intake.js'
import { ActivityForeground, currentWebActivityProvider, prepareDeferredWebActivity, runWebActivity, WebActivityExecution, webActivityAvailability,
  webActivityStatus, webActivityTrace } from './lib/web-activity.js'
import { WebActivitySchedule } from './lib/web-activity-schedule.js'
import { createQqVoiceInput, createLocalVoiceOutput } from './lib/ecosystem-voice.js'
import { DurableWebSchedule } from './lib/durable-web-schedule.js'
import { HostContextMonitor } from './lib/context-pressure.js'
import { blockedInputMessage, observeChatStream } from './lib/context-recovery.js'
import { HostDoctor, hostDoctorRoute, hostRuntimeVersion, loadedBuild, observationInventory, sessionInventory, installDesktopControlGuard, DesktopObservationPolicy } from './lib/host-doctor.js'
import { bindDshPageReader } from './lib/ecosystem-dsh-tools.js'
import { desktopStickerRoots, openDesktopStickerLibrary } from './lib/desktop-sticker-library.js'
import { createWebParticipant } from 'dsh-psyche-web'
import { QqObjectAccess } from './lib/qq-object-access.js'
import { QQ_QUOTA_TIME_ZONE, QqQuotaLedger } from './lib/qq-quota.js'
import { QqSlangStore } from './lib/qq-slang.js'
import { createQqTransport } from './lib/qq-transport.js'
import { qqGroupAllowed } from './lib/qq-group-admission.js'
import { readSnowlumaDirFile, writeSnowlumaDirFile } from './lib/qq-snowluma-dir.js'
import { normalizeQqWorkspaceDir, readQqWorkspaceDirFile, writeQqWorkspaceDirFile } from './lib/qq-workspace-dir.js'
import { QqDirPicker } from './lib/qq-dir-picker.js'
import { QqLogBuffer, buildQqAdminPayload, formatQqLogLine, logExtraFromDetail, maskQqId, recordConfigEvent, redactQqLog } from './lib/qq-admin.js'
import { buildPendingReminders } from './lib/pending-reminders.js'
import { canExportDiagnostics, parseQqDiagnosticFilter } from './lib/qq-diagnostics.js'
import { ManagedProcess } from './lib/managed-process.js'
import { QqAdminService, type QqAdminRuntime, type QqAdminSettings } from './lib/qq-admin-service.js'
import { skipCaptureForBlocked } from './lib/qq-capture-gate.js'
import { readQqGroupSessions, rememberQqGroupSession } from './lib/qq-session-origin.js'
import { clearSessionCleanup, queueSessionCleanup, readSessionCleanup } from './lib/qq-session-cleanup.js'
import { groupTriggerSenderIdentity } from './lib/group-host-turn.js'
import { readDesktopSessions, resolveBackfillAllowlist } from './lib/session-origin-registry.js'
import { collectQqDiagnosticSummary, createQqDigestPlanView } from './lib/qq-diagnostic-summary.js'
import { buildAssemblyInspectBody, parseAssemblyInspectQuery } from './lib/assembly-inspect.js'
import { parseQqContactPolicies } from './lib/qq-contact-policy.js'
import {
  buildQqWorkspaceCard,
  readWorkspaceCardWithRetry,
  type QqWorkspaceAttempt,
  type QqWorkspaceCard,
} from './lib/qq-workspace-card.js'
import { readWorkspaceBaseline } from './lib/qq-workspace-read.js'
import {
  defaultSessionsDirs,
  findExistingQqSessionCwd,
  isQualifiedWorkspacePath,
  resolveQqWorkspaceCwd,
} from './lib/qq-workspace-path.js'
import { attachQqSessionToWorkspace, type QqWorkspaceEntityLike } from './lib/qq-workspace-attach.js'
import { sameOriginWrite } from './lib/qq-request-origin.js'
import { AdminTokenHolder, adminRequestHeaderNames, checkAdminRequest, classifyAdminRequestOrigin } from './lib/qq-admin-auth.js'
import { createQqModelCatalog, type QqModelCatalog } from './lib/qq-model-catalog.js'
import { QqSettingsOverlay } from './lib/qq-settings-overlay.js'
import type { QqOverlaySnapshot } from './lib/qq-settings-overlay.js'
import { createOverlayApplier } from './lib/qq-overlay-applier.js'
import { createOverlayWiring } from './lib/qq-overlay-wiring.js'
import type { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { inspectSnowlumaDir } from './lib/snowluma.js'
import { spawn } from 'node:child_process'
import { createQqAdapter, createQqParticipant, QQ_CONNECTION_PROVIDERS, QQ_PARTICIPANT_ID, QqProviderSwitch,
  readQqChannelActivation, resolveQqConnectionProvider, type QqChannelActivation } from 'dsh-psyche-qq'
import { createQqAdminRoutes } from 'dsh-psyche-qq/business/qq-admin-routes'
import { PreStepInjector, RECALL_TOKEN_BUDGET, estimateTokens } from './lib/pre-step-injection.js'
import type { PreStepMessage } from './lib/pre-step-injection.js'
import { registerRelationshipContext } from './lib/relationship-context.js'
import { memoryToolHistory } from './lib/memory-tool-history.js'
import { bindMemoryTransport, transportAdmission } from './lib/transport-admission.js'
import { observeRecallResponse } from './lib/host-usage.js'
import { InjectionManifestStore } from './lib/injection-manifest.js'
import { createLoadDiagnostics, startupDiagnostics } from './lib/load-diagnostics.js'
import { isHostConversationMessage, validateFinalRequest } from './lib/final-check.js'
import { MoodTurnBuffer } from './lib/mood-turn-buffer.js'
import { registerMoodToneContext } from './lib/mood-tone.js'
import { ACTIVITY_MAX_CONFIGURED_READS, ACTIVITY_MAX_READS, DEFAULT_ACTIVITY_BUDGET, QqReplyOutboxStore, readActivityBudget,
  readActivityBudgetLimits, readWebActivity, reflectGrowthCandidates, revokeGrowthSource, runBudgetedActivity, setActivityBudgetPolicy,
  type RunBudgetedActivity } from 'dsh-psyche-core'
import { readPersonaProjection } from './lib/persona-runtime.js'
import { createExpressionPreferences } from './lib/expression-preferences.js'
import { TurnExpression } from './lib/turn-expression.js'
import { ProjectionController, readPersistedGrowthLine, type ProjectionAssembly } from './lib/projection-context.js'
import { captureProjectionSnapshot, type ProjectionProject } from './lib/projection-snapshot.js'
import { SlangProjectionBudgetStore } from './lib/slang-projection-budget.js'
import { readPersonalIntention } from './lib/intention-context.js'
import { runIntentionTick } from './lib/intention-tick.js'
import { intentionGrant, type ProjectPlanAccess } from './lib/project-plan-intention.js'
import { createRelationshipContextProvider } from './lib/relationship-context.js'
import { createPersonaAgentGate, registerPersonaContext } from './lib/persona-context.js'
import {
  createPersonaDominance,
  expressionTextFor,
  injectDominanceSections,
} from './lib/persona-dominance.js'
import { PROJECTION_MAX_CHARS, PROJECTION_MAX_TOKENS } from './lib/projection-composer.js'
import { readContactAffectSync } from './lib/contact-affect-read.js'
import { buildMoodPanel } from './lib/mood-panel.js'
import { applyMoodTurn, loadMood, MOOD_RULES_VERSION } from './lib/mood.js'
import {
  MoodBehaviorState,
  MoodTurnClock,
  computeMoodBehavior,
  moodStateKey,
  renderMoodProjection,
} from './lib/mood-behavior.js'

/**
 * 插件自己的版本号，写进迁移包清单（`manifest.plugin.version`）。
 *
 * 为什么读 package.json 而不是写常量：版本号只有一处真相，发版时改 package.json 就够，
 * 不会出现「代码说 0.2.0、包里写 0.1.9」这种对不上。读不到（打包剥离/权限异常）就退回
 * '0.0.0'——清单里版本号不准不影响恢复，但整个包因此打不出来才是问题。
 */
function pluginVersion(): string {
  try {
    const file = new URL('../package.json', import.meta.url)
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: string }
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * 插件名：宿主拿它当配置键、日志前缀与 effect 标签的前缀。
 */
export const name = 'dsh-psyche'
/** 硬依赖只有 tools；systemPrompt / webServer 走 ctx.inject 可选接入，缺了也照常启动。 */
export const inject: readonly string[] = []

/**
 * 注入系统提示的「记忆纪律」（§10 的 P1 缩水版：只给写入门槛，不做七段注入）。
 *
 * 为什么是常量而不是函数：内容跟运行时状态无关，每次装配都读同一份；
 * 每多一行就挤占一轮真正的任务上下文，所以措辞刻意压到最短。
 * 改这段等于改模型行为——它同时是「什么时候该写」的唯一判据，别在这里加密钥或路径。
 */
const PROMPT_SECTION = `心灵记忆（本机 SQLite）：
- 值得长期留下的才写：明确事实、稳定偏好、承诺约定、立场变化。闲聊不要写。
- 写之前想清楚类型：事实 fact、看法 belief、印象 impression、立场 stance、关系 relationship、做法 procedure。
  主观的东西不要记成 fact；证据不够会返回 promotion.ok=false，攒够独立来源再写。
- 遇到反证用 psyche_clash，改口用 psyche_revise，复核用 psyche_review，别用 remember 覆盖。
- 好感只以档位表达（亲近/友善/中立…），不报分数。
- 记忆读取工具已停用。只依据当前可见的内容，缺少证据时保留未知。`

/**
 * 插件配置的 TS 形状：与下面的 `ConfigSchema` 手工保持同形（Schema 才是运行时真相）。
 *
 * 全是启动期参数，改完要重启宿主；面板里能热改的只有 prefs（sea / promptSection），
 * 那是视图偏好、写数据目录，跟这里存在 profile 里的配置是两套东西，别混着读。
 */
export interface PsycheConfig {
  enabled: boolean
  dataDir: string
  ownerPublicKey?: string
  ecosystem?: { publicPageTool: string; petStickerRoot?: string }
  videoDiscussion?: { provider: string; model: string }
  recallAliases?: string[][]
  recallScopedAliases?: Array<{
    surface: 'personal' | 'private' | 'group'
    targetId: string
    qqAccountId?: string
    terms: string[]
  }>
  activity?: { webReadsPer24Hours: number; totalPer24Hours?: number; concurrentTasks?: number; resumeWebSchedules?: boolean }
  storage: { driver: string; db: string }
  independence: { activityWindowMinutes: number }
  affinity: { neutral: number }
  prompt: { section: boolean; order: number }
  /** P5-1b：人格原文注入；上限只能收紧（6000 字符 / 3000 token）。 */
  persona: {
    enabled: boolean
    maxChars: number
    maxTokens: number
    /** P7-1：人格主导；默认关，开启后需重启宿主。 */
    dominance: boolean
    /** P7-1：人格主导时追加的表达约束段。 */
    expression: boolean
  }
  /** P5-2b：统一投影 Context（true=单 Context；false=旧四件套；切换需重载）。 */
  projection: { enabled: boolean; intention: boolean }
  performance: { slowQueryMs: number; slowWarnMs: number }
  /** P2-CAP-1b：DSH 会话的实时捕获（C 阶段默认开：持续积累 Source，不代表自动形成记忆）。 */
  capture: {
    enabled: boolean
    /** 逗号分隔的会话 id 白名单；空表示不限制。 */
    allowSessions: string
    /** 逗号分隔的会话 id 排除表。 */
    excludeSessions: string
    maxQueue: number
    maxText: number
  }
  /** P2-CAP-1c1：Ghost 历史补采（默认关；只覆盖「上一轮用户消息没落库」这一种缺口）。 */
  ghostRecovery: {
    enabled: boolean
    /** 每次补采最多读多少条持久化事件。 */
    maxScan: number
    /** 只补最近这么多毫秒内的用户消息。 */
    lookbackMs: number
  }
  /** P2-CAP-1c3：按持久化日志的顺序补采（默认关；由 Cursor 记录水位，可重入）。 */
  recoveryScan: {
    enabled: boolean
    /** 单轮扫描最多捕获多少条；到上限就释放租约，下一轮接着扫。 */
    maxEventsPerScan: number
    /** 每次 read 的分页大小（事件条数）。 */
    pageSize: number
    /** 单条来源正文上限。 */
    maxText: number
  }
  /** P2-FTS5 E5.5-C：agent/pre-step 记忆注入（C 阶段默认开：仍受 Scope / 披露 / Recall / 预算约束）。 */
  injection: {
    enabled: boolean
    /** 单次注入最多几条记忆。 */
    maxItems: number
    /** 注入块正文上限（字符）。 */
    maxChars: number
    /** 注入前检索候选条数。 */
    searchLimit: number
  }
  /**
   * P3-A：Mood 功能总开关（B2 每轮判定 + B3 语气注入，默认开）。
   * `enabled=true`：B2 按真实用户消息更新 4 张 mood 表；B3 每轮装配读取并注入两行语气 Context。
   * `enabled=false`：B2 停止更新，B3 不注册/不输出语气；保留库中已有状态，不删不重置，
   * 重新开启后 `loadMood()` 按时间正常衰减。
   * 只写 global_mood_state / global_mood_history / mood_meta 四张心情表；
   * 不改事实、不进 Recall/Diary/Stance、不决定是否联系。
   */
  mood: {
    enabled: boolean
    /** 单维单轮最大改变量（B0 §4.3，默认 8）。 */
    maxDelta: number
    /** 单轮参与判定的用户正文上限（字符）。 */
    maxText: number
    /** 逗号分隔的会话 id 排除表；空表示不限制。 */
    excludeSessions: string
  }
  /**
   * P5-3a：成长反思候选（rule-only v1，默认开）。
   * 只写 growth_reflections / growth_candidates / growth_candidate_sources；
   * 不自动确认、不生效、不投影 Prompt；预算跳过不消耗执行额度。
   */
  growthReflection: {
    enabled: boolean
    /** 每个对象每天最多几次有效反思。 */
    perContactDaily: number
    /** 全局每天最多几次有效反思。 */
    globalDaily: number
    /** evaluating 遗留的判定超时（毫秒）。 */
    timeoutMs: number
  }
  /**
   * P6-2：自主意愿 tick（默认开）。只把已有承诺/计划派生成内部意愿并落库；
   * 不发送、不执行、不投影 Prompt。`projection.intention` 仍单独默认关。
   */
  intention: {
    enabled: boolean
  }
  /**
   * P3-B-3：关系投影注入（默认开，只对 QQ 私聊可信绑定的 Contact 生效）。
   * 每轮 `agent/pre-step` 重新解析当前 Contact，独立注入 `psyche-relationship` 块；
   * 只读关系快照，不写关系表、不影响记忆注入与 Mood 语气。
   */
  relationship: {
    enabled: boolean
  }
  /**
   * P2-FTS5 E5.5-D：llm/stream 最终完整性检查。
   * C 阶段起**强制开启**，不再定义 `enabled`、也不再接受配置覆盖。
   * 这里保留一个 `unknown` 形状的占位字段，只为让旧 profile 里的 `finalCheck`
   * 能进入运行时对象、被 `behaviorOf()` 识别为迁移提示（无论 true/false 都忽略，
   * 只写审计与 warning）——它不是有效配置项。
   */
  finalCheck?: unknown
  /** R6-3C-Live：SnowLuma OneBot 桥（默认关；只在 R6 临时 profile 里显式打开）。 */
  qq: {
    enabled: boolean
    activationSource?: 'builtin' | 'plugin'
    connectionProvider?: string
    expectedAccountId?: string
    verifiedConnectionScopedAcks?: boolean
    privateVoiceRecognition?: boolean
    privateVoiceReplies?: boolean
    groupVoiceRecognition?: boolean
    /** D-1 默认关的群采集白名单；逐条 fail-closed，不创建群 Agent。 */
    groups?: unknown
    /** OneBot WS 服务端。 */
    wsUrl: string
    /** OneBot access token（Bearer）。留空时从 SnowLuma 配置只读发现。 */
    accessToken: string
    /** SnowLuma 安装目录（含 `config/onebot_<QQ>.json`）；留空则不做 token 发现。 */
    snowlumaHome: string
    /** 创建 Agent 时使用的 provider（沿用宿主已配置的模型路由）。 */
    provider: string
    /** 创建 Agent 时使用的 model。 */
    model: string
    /** QQ 会话所属工作区目录（`cwd`）；留空时先用磁盘上已有 QQ 会话的目录，没有才用 `<宿主工作目录>/QQ 聊天`，相对值按宿主工作目录补全。 */
    cwd: string
    /** 断线重连间隔（毫秒，指数退避到 30 秒）。 */
    reconnectMs: number
    /** 单条消息正文上限（字符）。 */
    maxText: number
    /**
     * P4-A：QQ 私聊准入白名单。`owner` 必填、`extra` 可选，纯数字 QQ 号字符串；
     * 缺失/空/含通配符/非法条目时整份白名单失效（全部私聊先被拒绝）。
     */
    allowFrom: { owner: string; extra: string[] }
    /** 未授权来源的处理策略；P4-A 只允许 `reject`。 */
    unknownPolicy: 'reject'
    /** P4-B-3：QQ 私聊联系人级策略；结构由 `parseQqContactPolicies` 严格校验。 */
    contacts?: unknown
    /** P4-B-4-2b：私聊回复 Outbox（默认关；只在启动时读取，切换需重载）。 */
    replyOutbox: { enabled: boolean; intervalMs: number }
    /** 同一陌生人两次拒绝回复的最小间隔（毫秒，默认 24 小时）。 */
    rejectCooldownMs: number
    /** 进程内滚动窗口里最多发送的拒绝回复条数（默认 20）。 */
    rejectGlobalLimit: number
    /** 拒绝回复的滚动窗口（毫秒，默认 1 小时）。 */
    rejectGlobalWindowMs: number
    /** UI-5：词条注入段的字符预算（0..600；0 = 这一轮一个字都不注入）。 */
    slangBudgetChars: number
    /**
     * UI-5：当前 provider/model 的分词契约。
     *
     * `'byte-bpe'` 才允许用「token 数 ≤ UTF-8 字节数」核额度；`'unknown'` 表示没核验，
     * 此时拿不到额度、也不猜上界——整段不注入。换 provider/model 必须重新声明。
     */
    slangTokenizer: string
    /** 上面那条契约是给哪个 provider 声明的（与下一项成对；任一为空即按未核验处理）。 */
    slangTokenizerProvider: string
    /** 上面那条契约是给哪个 model 声明的（换模型必须重新声明，否则不注入）。 */
    slangTokenizerModel: string
  }
}

// 每段都是「内层字段 default + 外层对象 default」写两遍，缺一不可：
// 整段没配时靠外层兜底，配了但少键时靠内层兜底——schemastery 不会把两层默认值合并。
const ConfigSchema = z.object({
  enabled: z.boolean().default(true).description('是否启用心灵记忆'),
  // 留空是常态：真实路径要异步解析（可能 import 宿主的 dsh-home-paths），见 resolveDataDir。
  dataDir: z.string().default('').description('数据目录，留空用 $DSH_HOME/psyche'),
  ownerPublicKey: z.string().default('').description('本机 Owner 的 Ed25519 公钥（SPKI Base64URL）。保存后重载心灵以使旧会话失效。'),
  ecosystem: z.object({
    publicPageTool: z.string().default('').description('手动映射已注册的 DSH 公开网页工具。默认空置，接入后需单独授权'),
    petStickerRoot: z.string().max(512).default('').description('桌宠允许预览的额外本机表情图库目录。使用绝对路径，留空使用 dsh-meme 默认图库。'),
  }).default({ publicPageTool: '', petStickerRoot: '' }),
  videoDiscussion: z.object({
    provider: z.string().max(160).default('').description('陪看问答使用的宿主 Provider 路由。留空停用。'),
    model: z.string().max(160).default('').description('陪看问答的模型。每次发送前由 Owner 确认转写及路由。'),
  }).default({ provider: '', model: '' }),
  recallAliases: z.array(z.array(z.string().max(80)).min(2).max(6)).max(32).default([])
    .description('记忆检索别名。每组填写同一主题的名称、简称或不同语言写法。'),
  recallScopedAliases: z.array(z.object({
    surface: z.union(['personal', 'private', 'group']),
    targetId: z.string().min(1).max(160).description('当前联系人 ID，群聊填内部 Room ID。'),
    qqAccountId: z.string().max(32).default('').description('QQ 私聊和群聊须指定登录账号，个人会话留空。'),
    terms: z.array(z.string().min(1).max(80)).min(2).max(6),
  })).max(32).default([]).description('限定会话范围的记忆别名。同名有歧义时仅按原词检索。'),
  storage: z
    .object({
      driver: z.string().default('auto').description('SQLite 驱动：auto / node:sqlite / better-sqlite3'),
      db: z.string().default('memory.sqlite3').description('数据库文件名'),
    })
    .default({ driver: 'auto', db: 'memory.sqlite3' }),
  activity: z.object({
    webReadsPer24Hours: z.number().min(0).max(ACTIVITY_MAX_CONFIGURED_READS).default(ACTIVITY_MAX_READS)
      .description('手动网页活动每滚动 24 小时的上限。设为 0 可停用手动网页活动。'),
    totalPer24Hours: z.number().min(0).max(2_000).default(DEFAULT_ACTIVITY_BUDGET.actions)
      .description('受治理活动每滚动 24 小时的共享上限。'),
    concurrentTasks: z.number().min(0).max(16).default(DEFAULT_ACTIVITY_BUDGET.concurrency)
      .description('跨插件的受治理活动并发上限。'),
    resumeWebSchedules: z.boolean().default(false)
      .description('启动时激活内置网页能力，允许恢复 Owner 明确授权的跨重启预约。默认关闭。'),
  }).default({ webReadsPer24Hours: ACTIVITY_MAX_READS, totalPer24Hours: DEFAULT_ACTIVITY_BUDGET.actions,
    concurrentTasks: DEFAULT_ACTIVITY_BUDGET.concurrency, resumeWebSchedules: false }),
  independence: z
    .object({
      // 同一窗口内的多条消息只算一条独立证据；窗口太短会把一次长谈拆成「多次独立确认」。
      activityWindowMinutes: z
        .number()
        .min(1)
        .max(120)
        .default(10)
        .description('独立证据的连续活动窗口（分钟）'),
    })
    .default({ activityWindowMinutes: 10 }),
  affinity: z
    .object({
      neutral: z.number().min(0).max(100).default(50).description('新人默认好感值'),
    })
    .default({ neutral: 50 }),
  prompt: z
    .object({
      section: z.boolean().default(true).description('是否向系统提示注入心灵记忆约定'),
      order: z.number().default(60).description('系统提示段落顺序'),
    })
    .default({ section: true, order: 60 }),
  // P5-1b：人格原文注入。上限只能收紧，不能超过 P5-0 冻结的 6000 字符 / 3000 token。
  persona: z
    .object({
      enabled: z.boolean().default(true).description('是否把已锁定的人格原文注入系统提示'),
      maxChars: z.number().min(1).max(6000).default(6000).description('人格字符硬上限（不超过 6000）'),
      maxTokens: z.number().min(1).max(3000).default(3000).description('人格 token 硬上限（不超过 3000）'),
      dominance: z.boolean().default(false).description('P7-2：人格主导（waterfall 原子注入 + 替换宿主身份句 + 表达约束）；仅在无 complete section 的宿主有效，默认关，改动需重启'),
      expression: z.boolean().default(true).description('启用人格主导表达约束与桌面会话的当轮表达调整'),
    })
    .default({ enabled: true, maxChars: 6000, maxTokens: 3000, dominance: false, expression: true }),
  performance: z
    .object({
      slowQueryMs: z.number().min(10).max(5000).default(50).description('超过这个毫秒数记慢查询（§14 性能边界）'),
      slowWarnMs: z.number().min(50).max(20000).default(200).description('超过这个毫秒数记警告'),
    })
    .default({ slowQueryMs: 50, slowWarnMs: 200 }),
  // P2-CAP-1b：默认关。1c 通过之前不默认开全量自动监听，也不把它说成生产级可靠捕获。
  capture: z
    .object({
      enabled: z.boolean().default(true).description('是否把桌面会话里的用户消息与模型回复自动捕获成来源（默认开；只采 Source，不代表自动形成记忆）'),
      allowSessions: z.string().default('').description('逗号分隔的会话 id 白名单；留空不按白名单限制'),
      excludeSessions: z.string().default('').description('逗号分隔的会话 id 排除表'),
      maxQueue: z.number().min(1).max(5000).default(200).description('有界队列上限，满时记溢出而不是静默丢弃'),
      maxText: z.number().min(100).max(100000).default(8000).description('单条来源正文上限（字符）'),
    })
    .default({ enabled: true, allowSessions: '', excludeSessions: '', maxQueue: 200, maxText: 8000 }),
  // P2-CAP-1c1：默认关。补采只覆盖「上一轮用户消息没落库」；没有原文的溢出事件不假装能恢复。
  ghostRecovery: z
    .object({
      enabled: z.boolean().default(false).description('是否在每轮开始时检查上一轮用户消息是否漏记并补采'),
      maxScan: z.number().min(10).max(2000).default(200).description('每次补采最多读取的持久化事件条数'),
      lookbackMs: z.number().min(1000).max(86400000).default(300000).description('只补最近这么多毫秒内的用户消息'),
    })
    .default({ enabled: false, maxScan: 200, lookbackMs: 300000 }),
  // P2-CAP-1c3：默认关。按 Cursor 水位顺序补采，可反复扫同一会话而不重复落库。
  recoveryScan: z
    .object({
      enabled: z.boolean().default(false).description('是否按持久化日志顺序补采（Cursor 记录水位，可重入）'),
      maxEventsPerScan: z.number().min(1).max(10000).default(200).description('单轮扫描最多捕获条数，到上限释放租约下一轮继续'),
      pageSize: z.number().min(1).max(1000).default(200).description('每次 read 分页的事件条数'),
      maxText: z.number().min(100).max(100000).default(8000).description('单条来源正文上限（字符）'),
    })
    .default({ enabled: false, maxEventsPerScan: 200, pageSize: 200, maxText: 8000 }),
  // P2-FTS5 E5.5-C：C 阶段默认开。开只代表「允许检索 + 组装 + 注入」，
  // 是否真的注入仍由 Scope / 披露 / Recall / Composer / 预算决定；
  // 关闭它只停止注入，不影响 capture 继续采集。
  injection: z
    .object({
      enabled: z.boolean().default(true).description('是否在 agent/pre-step 注入记忆上下文（默认开；仍受 Scope / 披露 / 预算约束）'),
      maxItems: z.number().min(1).max(20).default(6).description('单次注入最多几条记忆'),
      maxChars: z.number().min(100).max(4000).default(800).description('注入块正文上限（字符）'),
      searchLimit: z.number().min(1).max(100).default(12).description('注入前检索候选条数'),
    })
    .default({ enabled: true, maxItems: 6, maxChars: 800, searchLimit: 12 }),
  // P3-A：Mood 功能总开关，默认开。B2 写 4 张 mood 表；B3 注入两行语气 Context；不进记忆链路。
  mood: z
    .object({
      enabled: z.boolean().default(true).description('Mood 功能总开关（默认开）：开=B2 更新情绪 + B3 注入语气；关=停止更新且不注入，保留库中状态（只写 mood 表，不进记忆）'),
      maxDelta: z.number().min(1).max(20).default(8).description('单维单轮最大改变量'),
      maxText: z.number().min(100).max(20000).default(4000).description('单轮参与判定的用户正文上限（字符）'),
      excludeSessions: z.string().default('').description('逗号分隔的会话 id 排除表'),
    })
    .default({ enabled: true, maxDelta: 8, maxText: 4000, excludeSessions: '' }),
  // P5-3a：成长反思候选（rule-only v1），默认开。只写 growth_reflections /
  // growth_candidates / growth_candidate_sources；不自动确认、不生效、不投影 Prompt。
  growthReflection: z
    .object({
      enabled: z.boolean().default(true).description('成长反思候选开关（默认开）：只生成候选，不确认、不生效'),
      perContactDaily: z.number().min(1).max(10).default(1).description('每个对象每天最多几次有效反思'),
      globalDaily: z.number().min(1).max(20).default(3).description('全局每天最多几次有效反思'),
      timeoutMs: z.number().min(1000).max(600000).default(120000).description('evaluating 遗留的判定超时'),
    })
    .default({ enabled: true, perContactDaily: 1, globalDaily: 3, timeoutMs: 120000 }),
  // P6-2：意愿 tick。默认开，只派生成内部意愿并落库；不发送、不执行、不投影。
  intention: z
    .object({
      enabled: z.boolean().default(true).description('意愿 tick 开关（默认开）：只生成内部意愿，不发送、不执行'),
    })
    .default({ enabled: true }),
  // P3-B-3：关系投影注入开关，默认开。只在 QQ 私聊可信绑定存在时注入独立块；只读、不写库。
  relationship: z
    .object({
      enabled: z.boolean().default(true).description('关系投影注入开关（默认开）：只对 QQ 私聊可信绑定生效；只读关系快照，不写库、不影响记忆与 Mood'),
    })
    .default({ enabled: true }),
  // P5-2b：统一投影 Context。默认开：只注册 `psyche-projections`（order 60），
  // 由组合器统一分配投影预算；关=沿用 P5-1 的 memory Section + persona/mood/relationship 四件套。
  // 两模式互斥，切换需要插件重载（apply 时只读一次）。
  projection: z
    .object({
      enabled: z
        .boolean()
        .default(true)
        .description('P5-2b 统一投影 Context（默认开）：开=单 Context + 投影预算；关=沿用旧四件套；切换需重载插件'),
      intention: z
        .boolean()
        .default(false)
        .description('P6-1 自主意愿分段（默认关）：开=有 internal 意愿时在投影末尾追加一行；不新增 Context'),
    })
    .default({ enabled: true, intention: false }),
  // 保留一个「任意值」占位字段，只为让旧 profile 里的 `finalCheck` 进入运行时对象、
  // 被 `behaviorOf()` 识别为迁移提示（无论 true/false 都不影响行为，只写审计与 warning）。
  // 注意：这里用 `z.any()` 的断言形式，因为默认导出的类型是实例接口、没有 Static 的 `any`。
  finalCheck: (z as unknown as { any: () => Schema<unknown> }).any().description(
    '已废弃：仅用于识别旧配置；最终完整性检查始终开启，此字段不生效',
  ),
  // R6-3C-Live：SnowLuma OneBot 桥。默认关；只有 R6 临时 profile 里显式打开。
  // 身份仍然由 Host 注册的 `qq-snowluma` Adapter 声明，桥本身不接触 RuntimeInputStore。
  qq: z
    .object({
      enabled: z.boolean().default(false).description('是否连接 QQ OneBot 网关（默认关）'),
      activationSource: z.union(['builtin', 'plugin']).default('builtin').description('内置兼容接线，或由已安装的心灵 QQ 插件授权接入'),
      connectionProvider: z.union([...QQ_CONNECTION_PROVIDERS]).default('snowluma').description('QQ 接入端。修改后重新加载插件'),
      expectedAccountId: z.string().default('').description('预期登录的机器人 QQ 号。通用 OneBot、NapCat 和 Waylay 必填，与管理 Owner 分开'),
      verifiedConnectionScopedAcks: z.boolean().default(false).description('当前 SnowLuma 地址和账号已独立验证回执仅返回请求连接时，允许兼容缺少 echo 的回执'),
      privateVoiceRecognition: z.boolean().default(false).description('允许本机 Voice 识别已授权 QQ 私聊的语音并纳入原私聊会话，需要支持 get_record 返回 WAV 的 OneBot 接入端'),
      privateVoiceReplies: z.boolean().default(false).description('允许 QQ 已授权私聊以 /voice 请求短回复语音，需要本机 Voice 及接入端语音发送能力'),
      groupVoiceRecognition: z.boolean().default(false).description('允许本机 Voice 转写当前规则本来就会采集的 QQ 群语音，保留原群采集及回复权限'),
      wsUrl: z.string().default('ws://127.0.0.1:3001').description('OneBot WS 服务端地址'),
      accessToken: z.string().default('').description('OneBot access token（Bearer）；留空时从 SnowLuma 配置只读发现'),
      snowlumaHome: z.string().default('').description('SnowLuma 安装目录（含 config/onebot_<QQ>.json）；留空不做 token 发现'),
      provider: z.string().default('').description('创建 QQ Agent 时使用的 provider（沿用宿主模型路由）'),
      model: z.string().default('').description('创建 QQ Agent 时使用的 model'),
      cwd: z.string().default('').description('QQ 会话所属工作区目录；留空先用磁盘上已有 QQ 会话的目录，没有才用 <宿主工作目录>/QQ 聊天（相对值按宿主工作目录补全）'),
      reconnectMs: z.number().min(200).max(60000).default(3000).description('断线重连初始间隔（毫秒，指数退避到 30 秒）'),
      maxText: z.number().min(100).max(100000).default(8000).description('单条消息正文上限（字符）'),
      groups: (z as unknown as { any: () => Schema<unknown> }).any().default({ enabled:false,allowed:[] }).description('群白名单与确定性回复（D-2）：采集/回复默认关闭；回复需受信模型输入证明能力'),
      allowFrom: z
        .object({
          owner: z.string().default('').description('主人 QQ 号（纯数字；缺失/非法时所有私聊先被拒绝）'),
          extra: z.array(z.string()).default([]).description('额外允许私聊的 QQ 号（纯数字，不支持通配符）'),
        })
        .default({ owner: '', extra: [] }),
      unknownPolicy: z.const('reject').default('reject').description('未授权来源的处理策略；P4-A 只允许 reject'),
      contacts: (z as unknown as { any: () => Schema<unknown> }).any().default([]).description('P4-B-3：QQ 私聊联系人策略（enabled/silence/maxPerHour）；缺失时保持 B-2 行为'),
      // P4-B-4-2b：默认关。开启后私聊助手回复只入 Outbox，由 Worker 独占发送；
      // 关闭时走原直发路径。开关只在启动时读取，修改后需重载插件。
      replyOutbox: z
        .object({
          enabled: z.boolean().default(false).description('私聊回复 Outbox 开关（默认关；重启生效）：开=助手回复入队由 Worker 独占发送，关=原直发路径'),
          intervalMs: z.number().min(250).max(60000).default(2000).description('Worker 轮询间隔（毫秒）'),
        })
        .default({ enabled: false, intervalMs: 2000 }),
      rejectCooldownMs: z
        .natural()
        .min(0)
        .max(7 * 24 * 60 * 60 * 1000)
        .default(24 * 60 * 60 * 1000)
        .description('同一陌生人两次拒绝回复的最小间隔（毫秒，默认 24 小时）'),
      rejectGlobalLimit: z
        .natural()
        .min(0)
        .max(1000)
        .default(20)
        .description('进程内滚动窗口里最多发送的拒绝回复条数（默认 20）'),
      rejectGlobalWindowMs: z
        .natural()
        .min(1000)
        .max(24 * 60 * 60 * 1000)
        .default(60 * 60 * 1000)
        .description('拒绝回复的滚动窗口（毫秒，默认 1 小时）'),
      slangBudgetChars: z
        .natural()
        .min(0)
        .max(600)
        .default(600)
        .description('UI-5 词条注入段的字符预算（0..600；0 = 这一轮一个字都不注入）'),
      slangTokenizer: z
        .string()
        .default('unknown')
        .description('UI-5 分词契约：byte-bpe 才允许用「token ≤ UTF-8 字节数」核额度；unknown 表示未核验，此时不注入（换模型要重新声明）'),
      slangTokenizerProvider: z
        .string()
        .default('')
        .description('UI-5 上面那条契约是给哪个 provider 声明的；与下一项成对，任一为空即按未核验处理'),
      slangTokenizerModel: z
        .string()
        .default('')
        .description('UI-5 上面那条契约是给哪个 model 声明的；实际执行的模型与它不一致时不注入'),
    })
    .default({
      enabled: false,
      connectionProvider: 'snowluma',
      activationSource: 'builtin',
      expectedAccountId: '',
      verifiedConnectionScopedAcks: false,
      privateVoiceRecognition: false,
      privateVoiceReplies: false,
      groupVoiceRecognition: false,
      wsUrl: 'ws://127.0.0.1:3001',
      groups: { enabled:false,allowed:[] },
      accessToken: '',
      snowlumaHome: '',
      provider: '',
      model: '',
      cwd: '',
      reconnectMs: 3000,
      maxText: 8000,
      allowFrom: { owner: '', extra: [] },
      unknownPolicy: 'reject',
      contacts: [],
      replyOutbox: { enabled: false, intervalMs: 2000 },
      rejectCooldownMs: 24 * 60 * 60 * 1000,
      rejectGlobalLimit: 20,
      rejectGlobalWindowMs: 60 * 60 * 1000,
      slangBudgetChars: 600,
      slangTokenizer: 'unknown',
      slangTokenizerProvider: '',
      slangTokenizerModel: '',
    }),
})

/** 导出的 Schema：宿主据此渲染设置页、校验 profile；默认值以这里为准。 */
export const Config: Schema<PsycheConfig> = ConfigSchema

/**
 * 状态快照：`/api/psyche/status` 与 `psyche.status()` 共用这一个形状（只读、可直接 JSON 化）。
 *
 * 设计上「启动失败」不是异常而是字段：`ok=false` + `error` + `attempts` 足以让运维页说明为什么起不来。
 * `driver` / `selfCheck` / `storage` 在库没起来时是 null，调用方不要当它们一定有值。
 */
export interface StatusPayload {
  ok: boolean
  enabled: boolean
  driver: string | null
  dataDir: string
  startedAt: string
  selfCheck: SelfCheck | null
  attempts: OpenAttempt[]
  error: ErrorPayload | null
  storage: DbHealth | null
  /** 人格初始化状态（I-3）：启动时只读判定一次；null 表示还没走到或判定失败。 */
  personaInit: InitSnapshot | null
  /**
   * C 阶段：三个记忆功能在**运行时实际生效**的状态。
   * 面板只认这个字段，不回显配置文件里的字面值——配置可能被默认值 / 旧字段覆盖。
   * 类型直接用 `BehaviorState`（唯一计算点），避免这里再写一遍形状。
   */
  behavior: BehaviorState
}

/**
 * 进程内单例运行时：boot 把东西填进来，其余函数只读它。
 *
 * 为什么用可变对象而不是闭包返回值：`status()` 要能在 boot 前后都被调到，
 * 而且 `ctx.psyche` 服务、路由、工具桥接共享同一份引用——换对象会让它们看到不同的库。
 */
interface Runtime {
  resumeUsage?: () => void
  toolsReady?: boolean
  core: Core | null
  db: Db | null
  current?: () => boolean
  /** boot 抛出的原始错误；非 null 表示启动失败，后续所有读写都应报它。 */
  bootError: unknown
  dataDir: string
  driver: string | null
  selfCheck: SelfCheck | null
  attempts: OpenAttempt[]
  startedAt: string
  /** 数据目录下的子目录表（assets/narrative/view/exports/backups），boot 时一次建好。 */
  dirs: Record<string, string>
  /** 面板视图偏好（意识海开关等）；写/读都在数据目录里，改完立刻生效。 */
  prefs: PanelPrefs
  /** 引擎日志（内存环形缓冲）：boot、DB、路由的重要事件都往里写，运维页直接读。 */
  log: OpLogger
  /** 心灵**自己**的模型调用账本（内存，重启清零）：只记插件内部发起的调用。 */
  /**
   * 启动门禁的结果（§34.14）：这次启动有没有应用待恢复任务。
   *
   * `null` 表示门禁还没走到（例如 enabled=false）。门禁必须在 `openDatabase()` 之前跑完，
   * 否则「换目录」会撞上本进程已经打开的库句柄（Windows 上直接失败）。
   */
  restore: RestoreApplyOutcome | null
  /** 门禁抛错的原因（现场不明确/回滚失败等）；非 null 时启动被拦下，页面要显式报出来。 */
  restoreError: string | null
  /** 人格初始化判定结果（I-3）：启动时只读一次，null 表示还没判定/判定失败。 */
  personaInit: InitSnapshot | null
  /** 人格判定抛错的原因（不影响库读写，只影响「是否已初始化」的展示）。 */
  personaInitError: string | null
  /**
   * 人格初始化服务（I-7）：路由层唯一入口。
   *
   * 路由不直接碰 claim / 人格文件 / 数据库快照——所有初始化动作都经这个服务，
   * 由它在 Core 侧完成锁归属、状态门与跨存储一致性校验。boot 失败时为 null。
   */
  init: PersonaInitService | null
  /** boot 的 promise：工具/路由都 await 它，保证不会读到半初始化的状态。 */
  ready?: Promise<Runtime>
  status(): StatusPayload
}

/**
 * 拼一份状态快照（不缓存、不抛错）。
 *
 * @param runtime 当前运行时；boot 前后都可传。
 * @param cfg 宿主配置，决定 `enabled` 的显示值。
 * @returns 可直接 JSON 化的 `StatusPayload`。
 *
 * 副作用：`db.health()` 会跑几条 PRAGMA 加一次表计数（还会进慢查询统计），
 * 所以它只在真有库的时候调用；面板每次刷新都会打一次，别把它放到热循环里。
 */
function statusOf(runtime: Runtime, cfg: PsycheConfig): StatusPayload {
  return {
    ok: !runtime.bootError,
    enabled: cfg.enabled !== false,
    driver: runtime.driver,
    dataDir: runtime.dataDir,
    startedAt: runtime.startedAt,
    selfCheck: runtime.selfCheck,
    attempts: runtime.attempts,
    error: runtime.bootError ? toErrorPayload(runtime.bootError) : null,
    storage: runtime.db ? runtime.db.health() : null,
    personaInit: runtime.personaInit,
    // 只认 lib/behavior.ts 的计算：面板与启动审计都从这里来，避免两处判断漂移。
    behavior: behaviorOf(cfg),
  }
}

/**
 * C 阶段：把三个记忆功能的生效状态、旧配置迁移提示与非法值告警追加到
 * `<dataDir>/config-audit.jsonl`。规则在 `lib/behavior.ts`，这里只负责落盘与告警。
 * 审计失败不回滚任何配置语义（只告警），见 C1 决议第 5 条。
 */
function writeConfigAudit(dataDir: string, cfg: PsycheConfig, logger: DbLogger): void {
  const behavior = behaviorOf(cfg)
  for (const message of behavior.legacy) {
    logger.warn?.(`[psyche] 旧配置已忽略：${message}`)
  }
  for (const message of behavior.warnings) {
    logger.warn?.(`[psyche] 配置值非法，已按默认处理：${message}`)
  }
  if (!auditConfigLoad(dataDir, cfg, nowIso())) {
    logger.warn?.('[psyche] 写配置审计失败（不影响启动，也不回滚已生效配置）')
  }
}

/** 把 unknown 错误压成一行字符串（日志用）；不判断错误类型，失败也就失败在日志上。 */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 解析数据目录：配置优先，其次 $DSH_HOME，最后退回 ~/.dsh/psyche。
 *
 * 为什么是 async：`@deepseek-ai/dsh-home-paths` 是可选依赖，用动态 import 解析——
 * 宿主外（单测、无该包）拿不到就静默回退，不能让「取路径」把整个插件启动拖死。
 *
 * @param configured 配置里的 `dataDir`，空白串视为「没配」。
 * @returns 绝对路径（已 resolve，不含末尾分隔符）。
 * 副作用：仅一次模块动态 import；不建目录。
 */
async function resolveDataDir(configured: string | undefined): Promise<string> {
  if (configured && configured.trim()) return resolve(configured.trim())
  let home = process.env.DSH_HOME
  // 环境变量是快路径；没有才去问宿主包（可能根本没装，所以整段 try/catch）。
  if (!home) {
    try {
      const mod: typeof import('@deepseek-ai/dsh-home-paths') = await import('@deepseek-ai/dsh-home-paths')
      if (typeof mod.resolveDshHome === 'function') home = mod.resolveDshHome()
    } catch {
      // 宿主没提供这个包就用 ~/.dsh
    }
  }
  return resolve(home || join(homedir(), '.dsh'), 'psyche')
}

/**
 * 建好数据目录及全部子目录（幂等，已存在不报错）。
 *
 * @param dataDir 已 resolve 的根目录。
 * @returns 子目录名 → 绝对路径，后续路由/导出直接查表。
 * 副作用：`mkdirSync(..., { recursive: true })`，会真的落盘。
 * 异常：磁盘不可写时抛 fs 的 EACCES / EPERM / ENOSPC 等——boot 外层会把它收成 bootError。
 */
function prepareDirs(dataDir: string): Record<string, string> {
  const dirs: Record<string, string> = {
    root: dataDir,
    assets: join(dataDir, 'assets'),
    narrative: join(dataDir, 'narrative'),
    view: join(dataDir, 'memory-view'),
    exports: join(dataDir, 'exports'),
    backups: join(dataDir, 'backups'),
  }
  // 一次建全：后面任何一条路由都不该再关心「目录在不在」。
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return dirs
}

/**
 * 服务接口（§13.2）：§13.2 的十一个方法，外加 later 阶段补的 growth / context / redact 口子，全部 Promise。
 *
 * @param runtime 闭包捕获的运行时；服务实例自身不持有库句柄，只是转发。
 * @returns 一个可交给 `ctx.plugin()` 的 Service 子类（构造时以 `psyche` 名注册）。
 *
 * 为什么用工厂而不是直接写 class：基类必须拿到 boot 阶段的 runtime 才能转发，
 * 而 runtime 是 apply() 里的局部对象——工厂让 class 定义推迟到 runtime 存在之后。
 * 错误约定：任何方法在 boot 失败/未完成时都抛 bootError 或 `心灵还没准备好`，
 * 不返回 null、也不吞异常——工具的 `wrap()` 会把它折成 E_INTERNAL 载荷给模型看。
 */
function createServiceClass(runtime: Runtime) {
  const activeCore = (): Core => {
    if (!runtime.core || runtime.current?.() === false) {
      throw runtime.bootError ?? new Error('心灵还没准备好')
    }
    return runtime.core
  }
  return class PsycheService extends Service {
    constructor(ctx: Context) { super(ctx, 'psyche') }

    // 下面全是薄转发：签名一律用 ReturnType<Core[...]> 从真实实现推导，避免手写第二份形状。
    status(): StatusPayload {
      return runtime.status()
    }

    // capture 与 perceive 目前同义（都只落一条 Source，区别仅是 debug 日志），
    // 保留两个名字是为了给通道插件一个稳定口子；别以为 perceive 会顺手升成结论。
    capture(input?: CaptureInput): ReturnType<Core['capture']> {
      return activeCore().capture(input)
    }

    perceive(input?: CaptureInput): ReturnType<Core['perceive']> {
      return activeCore().perceive(input)
    }

    remember(input?: Parameters<Core['remember']>[0]): ReturnType<Core['remember']> {
      return activeCore().remember(input)
    }

    clash(input?: Parameters<Core['clash']>[0]): ReturnType<Core['clash']> {
      return activeCore().clash(input)
    }

    revise(input?: Parameters<Core['revise']>[0]): ReturnType<Core['revise']> {
      return activeCore().revise(input)
    }

    review(input?: Parameters<Core['review']>[0]): ReturnType<Core['review']> {
      return activeCore().review(input)
    }

    // 服务层允许不传参：`?? {}` 让 recall() 等价于「全库最近几条」，
    // 而不是把 undefined 透给 Core（那边虽然也有默认值，但签名要求实参形状）。
    recall(input?: Parameters<Core['recall']>[0]): ReturnType<Core['recall']> {
      return activeCore().recall(input ?? {})
    }

    fetch(ids?: string, budget?: number): ReturnType<Core['fetch']> {
      return activeCore().fetch(ids, budget)
    }

    getState(): ReturnType<Core['getState']> {
      return activeCore().getState()
    }

    getRelationship(contactId?: string): ReturnType<Core['getRelationship']> {
      return activeCore().getRelationship(contactId)
    }

    /** 成长派生（v14 §21–§22）：纯读，不写库；阶段推进只发生在写入之后或人确认整合时。 */
    getGrowth(): ReturnType<Core['getGrowth']> {
      return activeCore().getGrowth()
    }

    /** 显式补一次闸门评估（启动自检、迁移后回填用）；幂等。 */
    syncGrowth(): ReturnType<Core['syncGrowth']> {
      return activeCore().syncGrowth()
    }

    /** Core 内部口子：生成一条 growth 提案（模型工具没有这个能力）。 */
    createGrowthProposal(input: { statement?: string; rationale?: string } = {}): ReturnType<
      Core['createGrowthProposal']
    > {
      return activeCore().createGrowthProposal(input)
    }

    /** 人类确认口子：接受/驳回 growth 提案；接受仍要前三道闸全过。 */
    confirmGrowthProposal(input: {
      proposalId: string
      accept: boolean
      actor?: string
    }): ReturnType<Core['confirmGrowthProposal']> {
      return activeCore().confirmGrowthProposal(input)
    }

    /** 证据撤回（隐私第二档）：只打脱敏标记，里程碑与阶段都不动。 */
    redactMilestone(milestoneId: string): ReturnType<Core['redactMilestone']> {
      return activeCore().redactMilestone(milestoneId)
    }

    /** 模型视角的最小上下文（§10）：阶段 + 几条立住的判断，不含计数与阈值。 */
    context(): ReturnType<Core['context']> {
      return activeCore().context()
    }

    resolveContact(input?: ResolveContactInput): ReturnType<Core['resolveContact']> {
      return activeCore().resolveContact(input ?? {})
    }
  }
}

/**
 * 插件入口：宿主加载时调一次，之后所有能力都挂在这一个 ctx 上。
 *
 * @param ctx 宿主上下文；tools / systemPrompt / webServer 都从这里注入。
 * @param config 已按 ConfigSchema 校验过的配置；整段禁用时宿主可能传 undefined。
 * @returns void——同步返回，真正的初始化在后台 boot 里跑。
 *
 * 副作用：建目录、开库、注册 11 个工具、挂 6 条路由、注册 systemPrompt 段落，
 * 外加一个卸载时关库的 effect。任何一步失败都只写进 `runtime.bootError`，
 * 不向宿主抛——插件加载抛异常会连累整个 profile，启动问题必须降级成页面上的提示。
 * 可能抛的错误：只有 effect 注册本身（宿主已拆）会抛，其余都被吞进日志。
 */
function createRuntime(cfg: PsycheConfig): Runtime {
  const runtime: Runtime = {
    core: null,
    db: null,
    bootError: null,
    dataDir: '',
    driver: null,
    selfCheck: null,
    attempts: [],
    startedAt: nowIso(),
    dirs: {},
    prefs: { sea: false, promptSection: null },
    log: new OpLogger({ limit: 300 }),
    restore: null,
    restoreError: null,
    personaInit: null,
    personaInitError: null,
    init: null,
    status: () => statusOf(runtime, cfg),
  }
  return runtime
}

const startupBuild = loadedBuild(import.meta.url, SCHEMA_VERSION)

type StartupBlock = 'preparing' | 'setup' | 'restore' | 'failed'

export function apply(ctx: Context, config: PsycheConfig): void {
  const cfg = config ?? ({} as PsycheConfig)
  const bootstrap = createRuntime(cfg)
  const admin = new AdminTokenHolder()
  const ownerHttp = new OwnerHttpAuthority(new EcosystemOwner(
    ownerPublicKeyAtStartup(cfg.ownerPublicKey, process.env.PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY)), admin)
  let prepared = false
  let startupFailure: unknown = null
  let active: { runtime: Runtime; current(): boolean; panel?: () => Promise<PanelPayload> } | null = null
  const diagnostics = createLoadDiagnostics(bootstrap.log, ctx.logger)
  const warn = (error: unknown) => diagnostics.report('初始化', 'operation-failed', '操作失败', error)
  const inspect = (): ActivationState<StartupBlock> => {
    if (cfg.enabled === false) return { reason: 'disabled' }
    if (!prepared) return { reason: 'preparing' }
    if (bootstrap.bootError || startupFailure) return { reason: 'failed' }
    try {
      const journal = readRestoreJournal(bootstrap.dataDir)
      if (journal ? journal.phase !== 'prepared' && journal.phase !== 'completed' : restoreJournalPresent(bootstrap.dataDir)) {
        return { reason: 'restore' }
      }
      const snapshot = bootstrap.init?.status().snapshot ?? null
      bootstrap.personaInit = snapshot
      if (snapshot?.state === 'locked' && snapshot.personaId === 'main' && snapshot.hashMatches === true &&
          snapshot.claim === null && snapshot.identityHash && snapshot.lockedAt) return { identity: snapshot.identityHash }
      if (snapshot?.state === 'identity-drift' || snapshot?.state === 'damaged' || snapshot?.state === 'locked') {
        diagnostics.report('人格校验', snapshot.state === 'locked' ? 'lock-unverified' : snapshot.state, '暂停运行')
      }
      return { reason: 'setup' }
    } catch (error) {
      diagnostics.report('人格校验', 'inspect-failed', '暂停运行', error)
      bootstrap.personaInitError = errorText(error)
      return { reason: 'failed' }
    }
  }
  const lifecycle = new RuntimeActivation(inspect, () => { active?.runtime.core?.freezeWrites('人格或恢复状态已变化') })
  const refresh = (): void => {
    void lifecycle.reconcile((isCurrent) => {
      const runtime = createRuntime(cfg)
      runtime.log = bootstrap.log
      runtime.dataDir = bootstrap.dataDir
      runtime.personaInit = bootstrap.personaInit
      runtime.restore = bootstrap.restore
      const activation: NonNullable<typeof active> = { runtime, current: isCurrent }
      active = activation
      const toolsDeadline = setTimeout(() => {
        if (active === activation && !activation.panel && isCurrent()) {
          diagnostics.report('运行时', 'tools-service-timeout', '暂停运行')
        }
      }, 1000)
      toolsDeadline.unref()
      const fiber = ctx.plugin({
        name: 'psyche-runtime',
        inject: ['tools'],
        apply(child: Context) {
          if (!isCurrent()) return
          clearTimeout(toolsDeadline)
          activation.panel = activateBusiness(child, cfg, runtime, ownerHttp, () => isCurrent() && !runtime.bootError)
          void runtime.ready?.then(() => {
            if (active === activation && runtime.bootError && isCurrent()) {
              startupFailure = runtime.bootError
              refresh()
            }
          })
        },
      })
      return async () => {
        clearTimeout(toolsDeadline)
        runtime.core?.freezeWrites('人格或恢复状态已变化')
        ownerHttp.rotate()
        if (active === activation) active = null
        await fiber.dispose()
      }
    }).catch(error => {
      startupFailure = error
      diagnostics.report('运行时', 'activation-failed', '暂停运行', error)
    })
  }

  const ready = (async () => {
    try {
      bootstrap.dataDir = await resolveDataDir(cfg.dataDir)
      if (cfg.enabled === false) return
      ensureProductDataDir(bootstrap.dataDir)
      bootstrap.restore = applyPendingRestore({ dataDir: bootstrap.dataDir })
      if (bootstrap.restore.reason === 'recovery-required') {
        bootstrap.restoreError = bootstrap.restore.note
        diagnostics.report('备份恢复', 'recovery-required', '暂停运行')
      }
      bootstrap.init = createPersonaInitService({ dataDir: bootstrap.dataDir })
      if (!bootstrap.restoreError) bootstrap.personaInit = bootstrap.init.reconcile().snapshot
    } catch (error) {
      bootstrap.bootError = error
      bootstrap.restoreError = errorText(error)
      diagnostics.report('初始化', 'bootstrap-failed', '暂停运行', error)
    } finally { prepared = true }
    refresh()
  })()
  const hasExisting = (): boolean => Boolean(bootstrap.dataDir) && [cfg.storage?.db || 'memory.sqlite3', 'identity.md', 'persona.json']
    .some((name) => existsSync(join(bootstrap.dataDir, name)))

  ctx.inject(['webServer'], (host) => {
    const management = buildBootstrapRoutes({
      ready, admin: ownerHttp.bootstrap, version: pluginVersion, schemaVersion: SCHEMA_VERSION, algorithmVersion: ALGORITHM_VERSION,
      read: () => ({
        dataDir: bootstrap.dataDir, service: bootstrap.init,
        db: active?.runtime.db ?? null, core: active?.runtime.core ?? null,
        restore: bootstrap.restore, restoreError: bootstrap.restoreError,
      }),
      presets: () => {
        const loaded = loadPresets()
        return !loaded.ok ? [] : loaded.presets.filter((preset) => (PRESET_IDS as readonly string[]).includes(preset.presetId))
          .map((preset) => ({ id: preset.presetId, name: preset.presetName, version: preset.presetVersion,
            summary: preset.summary, recommended: preset.recommended, draft: preset.draft }))
      },
      guardInit(body, action) {
        if (cfg.enabled === false || bootstrap.bootError) throw new PsycheError(CODE.state, '初始化管理目前不可写')
        const journal = readRestoreJournal(bootstrap.dataDir)
        if (journal ? journal.phase !== 'completed' : restoreJournalPresent(bootstrap.dataDir)) {
          throw new PsycheError(CODE.state, '请先完成或取消待恢复任务')
        }
        if (action !== 'accept-drift' && hasExisting() && body.confirmExisting !== true) {
          throw new PsycheError(CODE.validation, '请确认保留已有数据并补全人格')
        }
      },
      beforeRestore: async () => { await active?.runtime.ready },
      changed(snapshot) {
        if (snapshot) {
          bootstrap.personaInit = snapshot
          bootstrap.personaInitError = null
          startupFailure = null
        }
        refresh()
        if (active?.current()) active.runtime.resumeUsage?.()
      },
      onError: warn,
    })
    const routes: HttpRoute[] = [...management, {
      kind: 'exact', path: '/api/psyche/status',
      handler: (_request, response) => {
        sendBootstrapJson(response, 200, { ok: true, ready: !!active?.runtime.core && active.runtime.toolsReady === true && !active.runtime.bootError && active.current(), enabled: cfg.enabled !== false })
      },
    }, {
      kind: 'exact', path: '/api/psyche/panel',
      handler: async (_request, response) => {
        try {
          await ready
          const gate = lifecycle.status()
          const running = active
          const reason = 'reason' in gate ? gate.reason : running?.runtime.bootError ? 'failed' :
            running?.runtime.core && running.runtime.toolsReady ? null : 'starting'
          const panel = reason === null && running?.panel ? await running.panel() : await buildPanel({
            dataDir: bootstrap.dataDir, enabled: cfg.enabled !== false, driver: null, startedAt: bootstrap.startedAt,
            selfCheck: null, attempts: [], db: null, core: null, bootError: startupFailure ?? bootstrap.bootError,
            config: cfg, prefs: bootstrap.prefs, personaInit: bootstrap.personaInit, personaInitError: bootstrap.personaInitError,
          })
          const live = reason === null && running?.current() === true
          sendBootstrapJson(response, 200, {
            ...(live || reason !== null ? toPanelView(panel) : { personaInit: bootstrap.personaInit, prefs: bootstrap.prefs }),
            bootstrap: {
              build: startupBuild, ready: live, reason: live ? null : reason ?? 'preparing', protectedExisting: hasExisting(),
              diagnostics: live || reason === 'disabled' ? [] : startupDiagnostics(bootstrap.log),
            },
          })
        } catch (error) {
          ctx.logger?.warn?.('[psyche] panel.response.failed')
          throw error
        }
      },
    }]
    for (const route of routes) host.effect(() => ownerHttp.register(route), `dsh-psyche.bootstrap(${route.path})`)
    host.effect(() => {
      const dispose = host.webServer.register(ownerHttp.gateway())
      host.logger?.debug?.('[psyche] webServer.gateway.registered')
      return dispose
    }, 'dsh-psyche.owner-http()')
  })
  ctx.effect(() => {
    const poll = setInterval(refresh, 1000)
    poll.unref()
    return async () => { clearInterval(poll); ownerHttp.close(); await lifecycle.dispose() }
  }, 'dsh-psyche.bootstrap()')
}

function activateBusiness(ctx: Context, config: PsycheConfig, runtime: Runtime, ownerHttp: OwnerHttpAuthority,
  runtimeCurrent: () => boolean): () => Promise<PanelPayload> {
  const cfg = config
  const qqAdminToken = ownerHttp.admin
  const hostDoctor = new HostDoctor(import.meta.url)
  const hostRuntime = hostRuntimeVersion()
  const contextMonitor = new HostContextMonitor(message => runtime.log.push('warn', '上下文压力', message), session => {
    const id = (session as SessionLike).id
    if (!id || !runtime.db || !ecosystemOwner.principalId || digestAgents?.get?.(id)?.session !== session) return
    const access = continuationAccess(id, ecosystemOwner.principalId)
    if (access) return overflowJournal(runtime.db, access)
  })
  const desktopPolicy = new DesktopObservationPolicy(agent => {
    const session = (agent as { session?: { id?: string } }).session
    if (!session?.id || digestAgents?.get?.(session.id) !== agent || !desktopGuard) return null
    return desktopBinding(agent, session.id)
  })
  let desktopGuard = false
  const diagnostics = createLoadDiagnostics(runtime.log, ctx.logger)
  const readPersona = (options: Parameters<typeof readPersonaProjection>[0]) => {
    const projection = readPersonaProjection(options)
    diagnostics.persona(projection)
    return projection
  }
  runtime.current = runtimeCurrent
  // 日志双写：环形缓冲给面板/运维页回看，宿主 logger 给控制台。
  // 宿主 logger 全是可选的（宿主外跑单测时没有），所以每个方法都要 ?.。
  const logger: DbLogger = {
    debug: (message) => {
      runtime.log.debug('db', message)
      ctx.logger?.debug?.(message)
    },
    info: (message) => {
      runtime.log.info('db', message)
      ctx.logger?.info?.(message)
    },
    warn: (message) => {
      runtime.log.warn('db', message)
      ctx.logger?.warn?.(message)
    },
    error: (message) => {
      runtime.log.error('db', message)
      ctx.logger?.error?.(message)
    },
  }

  let usageWriter: UsageWriter | undefined

  // ── 启动：开库 → 自检 → 迁移（§11.6 / §11.10）───────────────
  if (cfg.enabled === false) {
    logger.info?.('[psyche] 已在配置里关闭，跳过启动')
  } else {
    // dataDir 需要异步解析（可选 import），所以先建占位 runtime，再在 ready 里填
    let bootStage: '记忆库' | '人格同步' | '运行时' = '记忆库'
    const boot = async (): Promise<Runtime> => {
      const dataDir = runtime.dataDir
      if (!runtimeCurrent()) return runtime
      writeConfigAudit(dataDir, cfg, logger)
      runtime.prefs = readPrefs(dataDir)
      const dirs = prepareDirs(dataDir)
      // 库文件名拼在数据目录下；改名等于换一个新库，旧库留在原处不会被删。
      const dbFile = join(dataDir, cfg.storage?.db || 'memory.sqlite3')
      mkdirSync(dirname(dbFile), { recursive: true })
      // openDatabase 负责驱动自检/回退 + migration；它抛错就是真的起不来
      // （磁盘满、二进制不兼容、库损坏），由外层 catch 收成 bootError。
      const opened = await openDatabase({
        file: dbFile,
        driverPreference: cfg.storage?.driver ?? 'auto',
        logger,
        slowQueryMs: cfg.performance?.slowQueryMs ?? 50,
        slowWarnMs: cfg.performance?.slowWarnMs ?? 200,
      })
      if (!runtimeCurrent()) { opened.db.close(); return runtime }
      runtime.db = opened.db
      runtime.driver = opened.driver
      runtime.selfCheck = opened.selfCheck
      runtime.attempts = opened.attempts
      const applied = opened.applied
      bootStage = '人格同步'
      runtime.init = createPersonaInitService({ dataDir, db: opened.db })
      const synced = runtime.init.sync()
      if (!synced.synced && synced.reason !== 'already-in-sync') throw new Error(synced.reason)
      bootStage = '运行时'
      runtime.core = new Core({ db: opened.db, config: cfg, logger, dataDir })
      usageWriter = new UsageWriter(opened.db, () => runtime.db === opened.db && runtime.core?.writesFrozen === false,
        code => logger.warn?.(`[psyche][usage] ${code}`), runtime.personaInit?.identityHash ?? '')
      runtime.resumeUsage = () => {
        if (runtimeCurrent() && runtime.db === opened.db && runtime.core?.writesFrozen === false) usageWriter?.resume()
      }
      if (!runtime.core.writesFrozen) setActivityBudgetPolicy(opened.db, {
        actions: Math.floor(cfg.activity?.totalPer24Hours ?? DEFAULT_ACTIVITY_BUDGET.actions),
        concurrency: Math.floor(cfg.activity?.concurrentTasks ?? DEFAULT_ACTIVITY_BUDGET.concurrency),
      })
      // ── R4-C：上次进程留下的 pending 回执标 interrupted ──────────────────
      // 单写者下，启动时还停在 pending 的 run 只可能是进程在 Composer 回填前退出。
      // 只动 pending；completed / not_applicable 都是已定论状态，不因重启回退。
      try {
        const interrupted = markInterruptedRecallRuns(opened.db)
        if (interrupted > 0) {
          logger.warn?.(`[psyche] 标记 ${interrupted} 条中断的召回回执为 interrupted`)
        }
      } catch (error) {
        logger.warn?.(`[psyche] 中断回执标记失败（不影响启动）：${errorText(error)}`)
      }
      runtime.dirs = dirs
      logger.info?.(
        `[psyche] 就绪：${opened.driver}（迁移 ${applied.length} 步，自检 ${opened.selfCheck.ok ? '通过' : '未通过'}）`,
      )
      // ── FTS5 索引一致性（E4）：旧库升级/数据库恢复后，索引可能为空或与 head 不一致 ──
      // 只做两件事：空索引且库里有 head → 按 head 原子重建（首次启用/恢复后的正常路径）；
      // 其余不一致只告警，不自动修（自动修会把「为什么坏」一起修掉，损坏要人来判断）。
      try {
        const fts = verifyFtsIndex(opened.db)
        const drift =
          fts.missing.length + fts.orphan.length + fts.duplicate.length + fts.contentMismatch.length
        if (fts.headCount > 0 && fts.rowCount === 0) {
          const rebuilt = rebuildFtsIndex(opened.db)
          logger.info?.(`[psyche] FTS5 索引为空，已按 ${rebuilt.indexed} 条 head 重建`)
        } else if (drift > 0 || !fts.integrityOk) {
          logger.warn?.(
            `[psyche] FTS5 索引不一致（missing ${fts.missing.length} / orphan ${fts.orphan.length} / ` +
              `duplicate ${fts.duplicate.length} / contentMismatch ${fts.contentMismatch.length} / ` +
              `integrity ${fts.integrityOk ? 'ok' : 'bad'}）：只报告，按需调用 rebuildFtsIndex 修复`,
          )
        }
      } catch (error) {
        diagnostics.report('记忆索引', 'fts-check-failed', '继续启动', error)
      }
      // ── P0-B2：启动恢复摘要积压 ────────────────────────────────────────
      // 进程可能在「摘要已提交、续排还没落库」之间退出，留下的积压不会再有人补。
      // 实现在 `src/lib/digest-resume.ts`（抽出去是为了让测试能调用宿主真正走的这一段），
      // 内部按同一套资格判定（绑定仍活动 + 项目 active + 自动模式开）补出真正缺的那一条：
      // 幂等，不建定时器、不调用模型、不发消息。
      //
      // 「自动模式」开关属于 AM-1，本批尚未落到配置上；在它出现之前按开启处理，
      // 参数已经接好，等开关落地只改调用点。
      // QQ 摘要积压由已核验账号的连接恢复。这里先处理桌面绑定。
      resumeDigestOnStartup({
        db: opened.db as never,
        now: new Date(),
        autoEnabled: true,
        log: (line) => logger.info?.(line),
        allowBinding: (binding) => binding.platform === 'desktop' &&
          authorizeDigestBinding(opened.db, binding.bindingId, binding.sessionRef),
      })
      // 自检不通过也不阻止启动：缺的只是某项能力（例如 FTS 不可用），降级能用好过整个不可用。
      if (!opened.selfCheck.ok) {
        const failed = opened.selfCheck.items
          .filter((item) => !item.ok)
          .map((item) => `${item.name}: ${item.detail}`)
        logger.warn?.(`[psyche] 能力自检有问题：${failed.join('；')}`)
      }
      // 启动时补一次闸门评估：上次写入后如果进程崩了，阶段在这里补齐（幂等，不重复写里程碑）。
      try {
        const synced = await runtime.core.syncGrowth()
        if (synced.advanced.length > 0) {
          logger.info?.(`[psyche] 启动补齐 ${synced.advanced.length} 个阶段里程碑`)
        }
      } catch (error) {
        logger.warn?.(`[psyche] 启动时的阶段评估失败（不影响读写）：${errorText(error)}`)
      }
      // ── C2-2D D2：摘要执行器（启动后跑一次，此后固定间隔轮询）──────────
      try {
        if (runtimeCurrent()) startDigestWorker(opened.db)
      } catch (error) {
        logger.warn?.(`[psyche] 摘要执行器启动失败（不影响其他功能）：${errorText(error)}`)
      }
      return runtime
    }
    runtime.ready = boot().catch((error: unknown) => {
      runtime.bootError = error
      diagnostics.report(bootStage, 'startup-failed', '暂停运行', error)
      return runtime
    })
  }

  // enabled=false 时上面没赋 ready：这里补一个已完成的 promise，
  // 让后面所有 await ready 立刻通过（只是 core 仍是 null，工具会报「没准备好」）。
  runtime.ready ??= Promise.resolve(runtime)

  // ready 与 core() 两层分开：读路径只要数据（db/selfCheck）就能渲染页面，
  // 只有真正要查 Core 的入口才用 core()——它会把 bootError 原样抛出来定位根因。
  const ready = runtime.ready
  const core = (): Promise<Core> =>
    ready.then(() => {
      if (!runtimeCurrent() || !runtime.core) throw runtime.bootError ?? new Error('心灵还没准备好')
      return runtime.core
    })

  // 面板数据（v14 §24）：只读聚合，供侧栏状态页渲染。
  // 这里等的是 ready 而不是 core()：库没起来时面板仍要能显示启动记录与失败原因。
  const panel = async (): Promise<PanelPayload> => {
    await ready
    const result = await buildPanel({
      dataDir: runtime.dataDir,
      enabled: cfg.enabled !== false,
      driver: runtime.driver,
      startedAt: runtime.startedAt,
      selfCheck: runtime.selfCheck,
      attempts: runtime.attempts,
      bootError: runtime.bootError,
      db: runtime.db,
      core: runtime.core,
      config: cfg,
      prefs: runtime.prefs,
      personaInit: runtime.personaInit,
      personaInitError: runtime.personaInitError,
    })
    // Report the current capability, never infer a delivered request from it.
    if (runtimeCurrent() && runtime.core && !runtime.bootError) {
      result.memoryTransport = transportAdmission(llmApi) ? 'per-attempt' : 'local-only'
    }
    return result
  }

  const usage = async (hours: number, params: URLSearchParams): Promise<UsagePayload> => {
    await ready
    const now = Date.now()
    const time = (key: string, fallback: number) => {
      const raw = params.get(key)
      const value = raw !== null && /^\d{1,16}$/u.test(raw) ? Number(raw) : fallback
      return Number.isSafeInteger(value) ? Math.min(now, value) : fallback
    }
    const since = time('from', hours > 0 ? now - hours * 3_600_000 : 0)
    const until = time('to', now)
    const category = USAGE_CATEGORIES.find(item => item === params.get('category'))
    const filterKey = (key: string) => params.get(key)?.trim().slice(0, 160) || undefined
    const { samples, ...ledger } = readSelfUsage(runtime.db, since, until, {
      category, model: filterKey('model'), provider: filterKey('provider'), sessionKey: filterKey('session'), accountKey: filterKey('account'),
      jobKey: filterKey('job'), runKey: filterKey('run'),
    })
    const requestedCurrency = params.get('detailCurrency')
    const detailCurrency = ledger.pricedTotals.find(entry => entry.currency === requestedCurrency)?.currency
      ?? ledger.pricedTotals.find(entry => entry.currency === 'CNY')?.currency ?? ledger.pricedTotals[0]?.currency
    const result = aggregateUsage(samples, {
      detailCurrency,
      hours: params.has('from') ? 0 : hours,
      now,
      emptyNote: ledger.unavailable ? '筛选范围内的调用缺少正式用量回执。'
        : ledger.pendingReceipts ? '尚无已结算的用量回执。'
        : ledger.unconfirmedDispatches ? '宿主未提供可核实的派发回执。' : '筛选范围内没有已记录的模型调用。',
    })
    result.notes.push('账本保留最近 5,000 笔记录。旧版本的宿主调用及未留回执的历史没有回填。')
    const missing = ledger.unavailable - ledger.unverifiedZeros
    if (missing) result.notes.push(`${missing} 次调用缺少有效用量回执。`)
    if (ledger.unverifiedZeros) result.notes.push(`${ledger.unverifiedZeros} 次调用的宿主计数为 0/0，来源待核实，费用未知。`)
    if (ledger.unpriced) result.notes.push(`${ledger.unpriced} 次有 token 回执的调用缺少价格快照。`)
    if (usageWriter?.deferred) result.notes.push(`全库还有 ${usageWriter.deferred} 笔回执等待入账，合计可能暂缺。`)
    if (usageWriter?.recoveryPaused) result.notes.push('摘要用量核对已暂停。恢复写入后会自动继续，不会重发请求。')
    if (usageWriter?.incomplete) result.notes.push('部分回执无法可靠保存或恢复，账本可能不完整。')
    result.unavailableCalls = ledger.unavailable
    result.unpricedCalls = ledger.unpriced
    result.ledger = ledger
    return result
  }

  // 运维（v14 §32）：健康、计数、最近操作、日志、备份。
  const ops = (): OpsPayload =>
    buildOps({
      db: runtime.db,
      logger: runtime.log,
      logLimit: runtime.log.limit,
      dataDir: runtime.dataDir,
      slowQueryMs: cfg.performance?.slowQueryMs ?? 50,
      note: runtime.bootError ? `启动有问题：${errorText(runtime.bootError)}` : undefined,
    })

  // 迁移包（v14 §33）：把这一份人格打成一个能搬到另一台电脑的文件。
  // 与 backups/ 的区别：backup 只有库、用于回滚；archive 带人格原文/配置/素材/清单，用于搬家。
  const makeArchive = async (owner: { isCurrent(): boolean; signal: AbortSignal }) => {
    const { db, dataDir } = runtime
    if (!db || !dataDir) throw new Error('数据库还没准备好')
    const result = await createOwnerArchive({
      db, dataDir, version: pluginVersion(), algorithmVersion: ALGORITHM_VERSION,
      signal: owner.signal,
      isCurrent: () => owner.isCurrent() && runtime.db === db && runtime.dataDir === dataDir,
    })
    runtime.log.info(
      'archive',
      `迁移包已导出：${result.file}（${Math.round(result.bytes / 1024)} KB，${result.manifest.files.length} 个文件，${result.durationMs} ms）`,
    )
    return result
  }

  // 列出 exports/ 里的迁移包，并顺手逐包校验（文件不多，页面上一次性给出「能不能用」更有用）。
  const archives = () => {
    const dataDir = runtime.dataDir
    if (!dataDir) return { ok: true, rows: [], note: '数据目录还没解析出来' }
    try {
      return { ok: true, rows: listArchiveRows(dataDir) }
    } catch (error) {
      return { ok: false, rows: [], error: errorText(error) }
    }
  }

  // 包路径归一：面板只给文件名（exports/ 下的），CLI 与测试给绝对路径。
  // 提前判存在是为了让 404 之前先给出「找不到哪个文件」，而不是让底层抛一个 ENOENT。
  // ── 工具（§9.1 的五写五读 + v14 补的 psyche_context）────────────
  // ── P2-Recall R3：可信身份绑定（工具与自动注入共用同一份）──
  // 只由宿主 Adapter / 探针写入；模型的工具参数永远进不到这里。
  const runtimeInputs = new RuntimeInputStore()
  const continuityGrants = new WeakMap<object, ContinuityGrant>()
  const growthGrants = new WeakMap<object, ContinuityGrant>()
  const intentionGrants = new WeakMap<object, ContinuityGrant>()
  const compactionHeads = new WeakMap<object, number>()
  const compactionContinuity = new CompactionContinuity(createCompactionProofStore(
    () => runtimeCurrent() && runtime.core?.writesFrozen === false ? runtime.db : null,
    () => runtime.personaInit?.state === 'locked' && runtime.personaInit.hashMatches === true && runtime.personaInit.claim === null
      ? runtime.personaInit.identityHash : null,
    sessionRef => {
      const session = digestAgents?.get?.(sessionRef)?.session
      const through = session && typeof session === 'object' ? compactionHeads.get(session) : undefined
      return session && typeof session === 'object' && through !== undefined ? { session, through } : undefined
    },
  ))
  const activityForeground = new ActivityForeground()
  const activityExecution = new WebActivityExecution()
  const activitySchedule = new WebActivitySchedule()
  const webActivityInput = (body: Record<string, unknown>) => ({ participantRevision: body.revision,
    intentionId: body.intentionId, intentionRevision: body.intentionRevision, goal: body.goal, url: body.url, overridePolicyId: body.overridePolicyId })

  // ── P3-A B2：每轮情绪判定的内存缓冲（默认开，见 Config.mood）──
  // 只收集 pre-step 里 source.kind === 'user' 的正文；turn-stopping 取走即清空。
  // 有界、不落盘；enabled=false 时监听器不注册（见 apply 里的 mood effect）。
  const moodTurns = new MoodTurnBuffer({
    maxText: cfg.mood?.maxText,
    excludeSessions: cfg.mood?.excludeSessions,
    // 轮首固化：本轮用哪版规则判定，之后改规则不回溯已完成轮次。
    configVersion: MOOD_RULES_VERSION,
  })
  // P5-4：Host 可信 Turn 时钟 + 每 (agent, session) 的档位状态；卸载时一并清空。
  const expressions = createExpressionPreferences(() => runtime.dataDir, () => runtime.personaInit?.identityHash ?? undefined,
    () => cfg.persona?.enabled !== false && cfg.persona?.expression !== false && cfg.projection?.enabled !== false)
  const turnExpression = new TurnExpression()
  const moodTurnClock = new MoodTurnClock()
  const moodBehaviorStates = new Map<string, MoodBehaviorState>()
  const moodBehaviorStateFor = (agent: { id?: string; session?: { id?: string } } | undefined): MoodBehaviorState | null => {
    const key = moodStateKey(agent)
    if (key === null) return null
    let state = moodBehaviorStates.get(key)
    if (state === undefined) {
      state = new MoodBehaviorState()
      moodBehaviorStates.set(key, state)
    }
    return state
  }

  // ── R6-1：桌面 personal 表面的可信身份绑定 ────────────────────────
  // 只由宿主 Agent 生命周期建立：agent/created 时绑定、agent/disposed 时清理。
  // 身份来自宿主信任域，不来自模型工具参数、用户文本、显示名或普通 HTTP 请求体。
  // stableUserId 优先用 DSH 自己的匿名用户 id（$DSH_HOME/.anonymous-user-id，随机 UUID、
  // 与机器名/网络地址无关）；缺失时由 psyche 在数据根内生成一份（同样随机 UUID）。
  const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  let desktopStableUserId: string | null = null
  const loadDesktopStableUserId = async (): Promise<string | null> => {
    if (desktopStableUserId !== null) return desktopStableUserId
    try {
      await ready
      const dshHome = dirname(runtime.dataDir)
      const anonymousFile = join(dshHome, '.anonymous-user-id')
      const persisted = existsSync(anonymousFile) ? readFileSync(anonymousFile, 'utf8').trim() : ''
      if (UUID_PATTERN.test(persisted)) {
        desktopStableUserId = persisted
        return persisted
      }
      const ownFile = join(runtime.dataDir, 'desktop-user-id')
      const own = existsSync(ownFile) ? readFileSync(ownFile, 'utf8').trim() : ''
      if (UUID_PATTERN.test(own)) {
        desktopStableUserId = own
        return own
      }
      const created = randomUUID()
      mkdirSync(runtime.dataDir, { recursive: true })
      writeFileSync(ownFile, `${created}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      desktopStableUserId = created
      return created
    } catch (error) {
      logger.warn?.(`[psyche] 桌面身份初始化失败：${String(error)}`)
      return null
    }
  }
  // ── R6-3A / R6-3C：可信通道绑定（Adapter 声明 → Host 校验 → Core 解析 → 能力绑定）──
  // Adapter 只能提交身份声明；Contact / Room 由 Core 解析；RuntimeInputStore.bind()
  // 只接受 Host 发放的一次性能力。注册入口收在 HostChannelRegistry 里：
  // 只有 Host 白名单内的内建 Adapter 能注册，普通插件拿不到 registry，也调不到 bind()。
  const hostChannels = new HostChannelRegistry()
  const agentLifecycle = new AgentBindingLifecycle()
  // R6-3C-Live：QQ Adapter 只在配置启用时由 Host 注册；桥本身只在收到 messages 时
  // 通过 `adapter.announce()` 提交声明，不接触 RuntimeInputStore.bind()。
  let qqBridge: QqBridge | null = null
  let qqToolGuardAvailable = false
  let qqBootReady = false
  const qqConnection = new QqConnectionControl()
  let stopNativePageReader: (() => Promise<void>) | undefined
  const builtInQq = config.qq?.activationSource !== 'plugin'
  const ecosystemReady = (): boolean => runtimeCurrent() && qqBootReady && runtime.core !== null && runtime.bootError == null
  const activityBudget: RunBudgetedActivity = (action, signal, invoke, controls) => {
    const db = runtime.db
    if (!ecosystemReady() || !db || runtime.core?.writesFrozen !== false) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
    return runBudgetedActivity(db, () => readActivityBudgetLimits(db), action, signal, invoke, controls)
  }
  const projectMemory = createProjectMemoryAccess(() => runtime.db, () => ecosystemReady() && runtime.core?.writesFrozen === false)
  const ecosystem: EcosystemRuntime = new EcosystemRuntime({
    ready: ecosystemReady,
    activityBudget,
    skillDatabase: () => ecosystemReady() && runtime.core?.writesFrozen === false ? runtime.db : null,
    profileSettings: createEcosystemSettingsStore(() => runtime.dataDir),
    desktopPlacementWritable: () => ecosystemReady() && runtime.core?.writesFrozen === false,
    projectMemory,
    personaTurns: () => personaTurns,
    voiceProfiles: () => voiceProfiles,
    openPetHistory: () => openPetHistory(() => {
      const identity = mediaIdentity()
      const lockedAt = runtime.personaInit?.lockedAt
      const owner = ecosystemOwner.principalId
      return identity && lockedAt && owner ? { identity: JSON.stringify([identity, lockedAt]), owner, dataDir: runtime.dataDir } : null
    }),
    openPetStickerLibrary: () => {
      const identity = mediaIdentity()
      if (process.platform !== 'win32' || !ctx.tools || identity === null) return null
      const extra = cfg.ecosystem?.petStickerRoot?.trim()
      const roots = desktopStickerRoots()
      if (extra && isAbsolute(extra) && resolve(extra) !== parsePath(extra).root) roots.push(resolve(extra))
      const library = openDesktopStickerLibrary(ctx.tools, roots)
      return library ? { current: () => mediaIdentity() === identity && library.current(), preview: library.preview } : null
    },
    personaPresence: () => mediaIdentity() === null ? null : personaPresence(
      cfg.mood?.enabled === false ? null : readMoodValues, activityExecution.requestId !== null,
    ),
    onCapabilityResult: () => hostDoctor.observe('crossPlugin'),
    permits: (component, permission, builtIn) => permission !== 'channel.qq' ||
      (component === QQ_PARTICIPANT_ID && config.qq?.enabled === true && builtIn === builtInQq),
    changed: () => refreshQq(),
    drainChannel: async (component, builtIn) => {
      if (component !== QQ_PARTICIPANT_ID || builtIn !== builtInQq) return
      await reconcileQq()
      if (qqBlocked() === 'shutdown-failed') throw new Error('QQ_BUSINESS_STOP_FAILED')
    },
  })
  ctx.effect(() => ctx.on('tools/change', () => ecosystem.refreshStickerGrants()), 'psyche.pet-sticker-tools')
  const ecosystemIpc = new EcosystemIpc(ecosystem, ecosystemReady)
  const voiceUpload = new VoicePreviewUpload(ecosystem)
  const mediaIdentity = () => {
    const persona = runtime.personaInit
    return ecosystemReady() && runtime.core?.writesFrozen === false && persona?.state === 'locked' &&
      persona.hashMatches === true && persona.claim === null ? persona.identityHash : null
  }
  const voiceProfiles = new VoiceProfiles(ecosystem, join(runtime.dataDir, 'voice-profile.json'), mediaIdentity,
    undefined, () => ownerHttp.owner.principalId)
  const videoDiscussion = createVideoDiscussion({
    route: () => config.videoDiscussion,
    llm: () => llmApi,
    attachments: () => ctx.get?.('attachments') ?? null,
    persona: () => readPersona({ dataDir: runtime.dataDir, enabled: config.persona?.enabled,
      maxChars: config.persona?.maxChars, maxTokens: config.persona?.maxTokens }),
    budget: activityBudget,
    beginUsage: attempt => usageWriter?.begin(attempt),
    usageRecorder: () => receipt => usageWriter?.record(receipt),
    warnUsage: () => logger.warn?.('[psyche][video] VIDEO_DISCUSSION_USAGE_WRITE_FAILED'),
  })
  const localVideo = new LocalVideoReview(ecosystem, process.platform === 'win32' ? createLocalVideoEngine() : null, mediaIdentity,
    undefined, activityBudget, videoDiscussion, {
      idleSignal: () => activityForeground.signal,
      interest: () => runtime.core && cfg.intention?.enabled !== false && !activityForeground.signal.aborted && ecosystemReady()
        ? currentVideoInterest(runtime.core) : null,
    })
  const ecosystemOwner = ownerHttp.owner
  const webScheduleResumeEnabled = () => cfg.activity?.resumeWebSchedules === true
  const webScheduleBlocked = () => activityForeground.signal.aborted ? 'ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY'
    : activityExecution.requestId ? 'ECOSYSTEM_ACTIVITY_BUSY' : null
  const durableWebSchedule = new DurableWebSchedule({
    enabled: webScheduleResumeEnabled,
    authority: () => {
      const identityHash = mediaIdentity()
      const persona = runtime.personaInit
      const db = runtime.db
      if (!identityHash || !db || !persona?.lockedAt) return null
      const restore = readRestoreJournal(runtime.dataDir)
      const generation = restore?.phase === 'completed' ? restore.restoreId : ''
      return { owner: ecosystemOwner.principalId, identity: JSON.stringify([identityHash, persona.lockedAt, generation]),
        db, dataDir: runtime.dataDir }
    },
    provider: () => currentWebActivityProvider(ecosystem),
    blocked: webScheduleBlocked,
    run: async ({ provider, current, signal, occurrence, ...input }) => {
      const preparedCore = runtime.core
      if (!preparedCore || !current()) throw new Error('ECOSYSTEM_ACTIVITY_RESUME_UNAVAILABLE')
      return activityExecution.run(undefined, stop => runWebActivity({
        ...input, participantRevision: provider.revision, core: preparedCore, runtime: ecosystem,
        foreground: activityForeground, current, stop: AbortSignal.any([stop, signal]),
        id: provider.id, instanceId: provider.instanceId, executionMode: 'scheduled', occurrence, limit: cfg.activity?.webReadsPer24Hours,
      }))
    },
    warn: () => logger.warn?.('[psyche][activity] WEB_SCHEDULE_RECOVERY_FAILED'),
  })
  ctx.effect(() => ownerHttp.onLogout(owner => { durableWebSchedule.cancel(owner) }), 'dsh-psyche.web-schedule-logout()')
  const qqLease = () => {
    const local = ecosystem.localChannel(QQ_PARTICIPANT_ID, builtInQq)
    const channel = local && readQqChannelActivation(local.runtime)
    return local && channel ? { signal: local.signal, channel } : null
  }
  const configuredProvider = resolveQqConnectionProvider(config.qq?.connectionProvider)
  const providerSwitch = configuredProvider === null ? null : new QqProviderSwitch(join(runtime.dataDir, 'qq-provider.json'), {
    provider: configuredProvider, wsUrl: config.qq?.wsUrl ?? '', token: config.qq?.accessToken ?? '',
    account: config.qq?.expectedAccountId ?? '',
  }, () => qqSnowlumaDir())
  type StartQq = (isCurrent: () => boolean, channel: QqChannelActivation) => () => Promise<void>
  let activateQq: StartQq | null = null
  let qqAuthority: { lease: object | null; start: StartQq | null } = { lease: null, start: null }
  const qqLifecycle = new QqBusinessLifecycle(() => {
    const lease = qqLease()?.signal ?? null
    if (qqAuthority.lease !== lease || qqAuthority.start !== activateQq) qqAuthority = { lease, start: activateQq }
    return checkQqBusiness({
      enabled: cfg.enabled !== false && config.qq?.enabled === true,
      paused: qqConnection.paused || providerSwitch?.canConnect === false,
      ready: runtimeCurrent() && qqBootReady && runtime.core !== null && runtime.bootError == null,
      agents: activateQq !== null,
      authority: qqAuthority,
      participantReady: lease !== null,
      toolGuard: qqToolGuardAvailable,
      restorePending: () => {
        if (runtime.core?.writesFrozen) return true
        const journal = readRestoreJournal(runtime.dataDir)
        return journal ? journal.phase !== 'prepared' && journal.phase !== 'completed'
          : restoreJournalPresent(runtime.dataDir)
      },
      persona: () => runtime.personaInit,
    })
  })
  const reconcileQq = (): Promise<void> => qqLifecycle.reconcile((isCurrent) => {
    const local = qqLease()
    if (!activateQq || !local) throw new Error('QQ 宿主服务不可用')
    return activateQq(isCurrent, local.channel)
  })
  const qqBlocked = (): string | null => {
    const status = qqLifecycle.status()
    return 'reason' in status ? status.reason : null
  }
  const refreshQq = (): void => {
    void reconcileQq().catch((error) => logger.warn?.(`[psyche][qq] 生命周期应用失败：${errorText(error)}`))
  }
  const switchQq = (revision: unknown, useSaved: boolean, owner: { isCurrent(): boolean; signal?: AbortSignal }): Promise<void> => {
    if (!providerSwitch || !config.qq?.enabled || !runtimeCurrent() || !activateQq || !qqToolGuardAvailable || !qqLease()) {
      return Promise.reject(new Error('QQ_PROVIDER_RUNTIME_UNAVAILABLE'))
    }
    return providerSwitch.apply(revision, useSaved, {
      signal: owner.signal,
      isCurrent: owner.isCurrent,
      stop: async () => { qqConnection.pause(); await reconcileQq() },
      connect: async () => {
        await qqConnection.resume(() => !owner.signal?.aborted && owner.isCurrent(), reconcileQq)
        if (!qqBridge) throw new Error(qqBlocked() ?? 'QQ_PROVIDER_RUNTIME_UNAVAILABLE')
      },
      failure: () => qqBridge?.adminSnapshot().protocol.failure ?? null,
    })
  }
  void ready.then(async () => {
    if (!runtimeCurrent() || !runtime.core || runtime.bootError) return
    qqBootReady = true
    ctx.provide?.('psycheEcosystem', ecosystem.service)
    const state = ecosystem.register(createCoreStateParticipant(() => ({
      initialized: true, writesFrozen: runtime.core!.writesFrozen,
    }), () => webActivityAvailability(ecosystem, ecosystemReady() && runtime.core?.writesFrozen === false,
      cfg.activity?.webReadsPer24Hours), () => personaTurns.available()), true)
    const memory = ecosystem.register(createCoreMemoryParticipant(() => {
      if (!runtime.db) throw new Error('ECOSYSTEM_NOT_READY')
      return runtime.db
    }, projectMemory), true)
    await Promise.all([ecosystem.authorize(state.registrationId, 1), ecosystem.authorize(memory.registrationId, 1)])
    const web = ecosystem.register(createWebParticipant(), true)
    if (webScheduleResumeEnabled() && ecosystemOwner.principalId) {
      await ecosystem.authorize(web.registrationId, 1).catch(() => logger.warn?.('[psyche][activity] WEB_SCHEDULE_PROVIDER_UNAVAILABLE'))
    }
    durableWebSchedule.wake()
    const toolName = config.ecosystem?.publicPageTool?.trim()
    if (toolName && ctx.tools) {
      let reported = false
      stopNativePageReader = bindDshPageReader({
        runtime: ecosystem, tools: ctx.tools, toolName, current: runtimeCurrent,
        onChange: (listener) => ctx.on('tools/change', listener),
        report: () => {
          if (!reported) logger.warn?.('[psyche] ECOSYSTEM_DSH_TOOL_UNAVAILABLE')
          reported = true
        },
      })
    }
    if (builtInQq && config.qq?.enabled) {
      const builtIn = ecosystem.register(createQqParticipant(), true)
      await ecosystem.authorize(builtIn.registrationId, 1)
    }
    refreshQq()
  }).catch(() => logger.warn?.('[psyche] ECOSYSTEM_BIND_FAILED'))
  let readGroupMemoryTurn: ((agent: object, sessionId: string, groupId: string) => GroupMemoryTurn | null) | null = null
  /** UI-5：词库（服务层只读它；构造在桥之后）。 */
  let qqSlangStore: QqSlangStore | null = null
  /**
   * UI-5（第 223 轮③）：投影剩余预算的采样口。
   *
   * 桥与群回复都要在「组装本轮模型输入」那一刻读它，而投影控制器建得更晚，
   * 所以这里先留句柄；投影启用前它一直是 null，注入就只受 `slangBudgetChars` 约束。
   */
  let slangBudgetStore: SlangProjectionBudgetStore | null = null
  /**
   * C2-2D D3：QQ 私聊采集成功后触发摘要规划的口子。
   *
   * 桥接比 `maybePlanDigest` 先构造，闭包里不能直接引用后者的 `const`；
   * 这里先留 null，函数定义好之后再挂上去。规划失败只记日志，不影响采集与投递。
   */
  let planDigestFromIngest: ((sessionRef: string, eventAt: string | null) => void) | null = null
  /**
   * P1-C：回复队列的 store 句柄。工具侧要用它做 `unknown` 的人工裁决
   * （`resolveUnknownByReminder`），而它是随桥接一起构造的，所以留个引用；
   * outbox 没启用时为 null，裁决工具会如实说「当前没有可用队列」。
   */
  let replyOutboxStore: QqReplyOutboxStore | null = null
  /**
   * 桥接最近一次的启动错误。
   *
   * `qqBridge === null` 有两种完全不同的原因：配置里没开（正常），
   * 和构造函数抛错（故障）。面板过去只看 `qqBridge !== null`，
   * 两者都显示成「QQ 通道没有启用」——故障就伪装成了「你没开」。
   */
  let qqStartError: string | null = null
  let bridgeFailedEpoch = 0
  // 提醒派发器：桥接就绪后才 start()，桥接重建时先 stop() 再换新的。
  let reminderTicker: ReminderTicker | null = null
  let groupScheduler: GroupScheduler | null = null
  let groupStarting: Promise<GroupScheduler|null> | null = null
  let groupRuntimeClosed=false
  let groupProofWarned=false
  /** A（第 39 轮）：H-1 证明的装配句柄；null = 尚未装配或宿主没给能力。 */
  let groupProof: { boundary: unknown; dispose: () => void } | null = null
  /** 只记第一条不可用原因，避免每次检查都刷同一行。 */
  let groupProofCode: string | null = null
  // P4-A-3：只保留本次进程内的 QQ 桥日志（脱敏在入环前完成），供只读管理页消费。
  const qqLogs = new QqLogBuffer()
  /**
   * 配置生命周期事件写进运行日志（第 116/8 轮）。
   *
   * 去重按「事件签名」：同一份快照 + 同一结果只记一次。轮询只读 `qqLogs`，不会生成新事件；
   * 只有真的又应用了一遍（revision 变了或结果翻转）才追加一行。
   */
  let qqConfigEventSig = ''
  const recordQqConfigEvent = (
    kind: 'applied' | 'recovered' | 'failed' | 'pending',
    snapshot: QqOverlaySnapshot,
    reason: string | null,
  ): void => {
    qqConfigEventSig = recordConfigEvent(qqLogs, qqConfigEventSig, kind, snapshot.revision, reason)
  }
  // QQ-UI-0a（GPT 第 107/108 轮 A3）：管理写入口的进程级 capability token。
  // 仅内存、不落盘、不展示、不进日志；宿主重启后自然失效。
  let qqManager: ManagedProcess | null = null
  /** Q1：QQ 访问控制与默认模型的插件覆盖层；数据目录不可写时为 null。 */
  let qqOverlay: QqSettingsOverlay | null = null
  /** QQ-UI-2a：模型目录只建一次（两个管理入口共用同一份能力视图）。 */
  let qqAdminCatalog: QqModelCatalog | null = null
  /** QQ-UI-2a：原生编辑入口的管理服务。与控制中心内部那份共享同一 overlay 与 apply。 */
  let qqAdmin: QqAdminService | null = null
  /**
   * 第 112/8 轮：桥接**实际在用**的那份快照（生效状态的唯一依据）。
   * 只有应用成功才更新；应用失败保留旧值，页面据此显示「应用失败 / 待应用」。
   */
  let qqAppliedSnapshot: QqOverlaySnapshot | null = null
  let qqApplyLog: { at: string; ok: boolean; error?: string } | null = null
  /**
   * 第 113/8 轮第 ③条：应用失败后必须能「再保存一次同一份配置」把它救回来。
   *
   * 热重载入口有无变更优化（内容签名相同 + 修订号更高 = record-revision，不重放），
   * 所以同值保存本来会被跳过 apply。这里在应用失败后把运行时标成「不可信」：
   * decideOverlayApply 对不可信状态一律返回 apply，于是下一次保存（哪怕内容一模一样）
   * 会真正重放一次。成功即清除，不引入第二套恢复逻辑。
   */
  let qqApplyFailedReason: string | null = null
  /**
   * 6a 第二批：诊断聚合的两个进程内事实源。只记「真的发生过什么」，
   * 不做推算——采集计数按 CaptureHost 的 sink 实际调用记，摘要记最近一次规划结论。
   */
  const qqCaptureStats = { received: 0, stored: 0, skipped: 0 }
  const qqLastDigestPlan = createQqDigestPlanView()
  /**
   * 覆盖配置的唯一应用入口（第 56/8 轮 QQ-CONFIG-RELOAD）。
   *
   * 启动加载、运行期每秒一次的热重载、控制中心「保存」三处都走它；判定与记账在
   * lib/qq-overlay-reload 里，按「文件签名 + 生效签名 + 已接受修订号水位」决定。
   * 判定不含来源，所以同一份配置走哪条入口，最终生效结果都一样。
   *
   * 失败关闭：修订号回退、同版本内容冲突都标记桥不可信并保持暂停（第 59/8 轮）；
   * 只有完整应用成功之后才恢复可信并抬水位。损坏**不清空**水位，否则
   * 「revision 4 → 损坏 → 恢复 revision 3」这条路径能绕过防回滚检查。
   */
  const overlayApplier = createOverlayApplier({ bridge: () => qqBridge, logger })
  /**
   * 覆盖配置的三条生产入口：启动加载、每秒热重载、控制中心保存。
   * 三条都只负责「拿到最终生效快照 → 交给 applier」，判定与失败关闭只在 applier 里。
   */
  const overlayWiring = createOverlayWiring({
    applier: overlayApplier,
    overlay: () => qqOverlay,
    setOverlay: (next) => {
      qqOverlay = next
    },
    dataDir: () => runtime.dataDir,
    hostAccess: () => ({ ...(config.qq?.allowFrom ?? { owner: '', extra: [] }), groups: [] }),
    hostModel: () => ({ provider: config.qq?.provider ?? '', model: config.qq?.model ?? '' }),
    onUnreadable: (message, origin) => {
      // 第 59/8 轮：损坏期间只标记不可信，不清 applier 的水位。
      qqBridge?.markConfigUntrusted(message)
      if (origin === 'boot') {
        logger.warn?.(`[psyche][qq] 覆盖配置不可信，QQ 收发已暂停：${message}`)
      }
    },
    logger,
  })
  /**
   * Q5-E：组装回执。只在内存里，不落库、不升 Schema。
   * 有了它，「召回到了但被预算裁掉」和「根本没召回」才分得开。
   */
  const assemblyReceipts = new AssemblyReceiptStore({ perSession: 20, total: 200 })
  /** 最近一次原话召回的明细，供回执读取（同一轮内同步写入，不会串）。 */
  /**
   * 召回结果按会话存，不是全局一份。
   *
   * 第 37 轮外部评审 P2（11）：「回执用共享最近值 + sessionId 关联，并行可丢、同会话可误挂上轮」。
   * 真机复现：用户会话 `session-1cf1920b` 的三条回执里，`recallSourceIds` 挂的是我这边
   * `session-6d420bb0` 的召回来源——两个会话同时在跑，最后一次写 wins。
   *
   * 改成按会话 id 存：pre-step 写自己那条，Composer 组装时取自己那条。
   * 侧栏并行、子代理并行都不会串。
   */
  const recallMetaBySession = new Map<
    string,
    {
      sourceIds: string[]
      sessionRef: string | null
      skipped: string | null
      /** Q5-F：这一轮是怎么判定的（ok / delegated / no-user-input / unresolved）。 */
      status: string | null
      queryMode: 'none' | 'continue' | 'specific' | null
      /** 命中的本轮用户消息 id，便于与回执对照。 */
      messageId: string | null
      turnId: string | null
      at: number
    }
  >()
  /** 同轮只注入一次召回；按 (会话, 轮) 记，重入时不再重复追加。 */
  const recallTurnSeen = new Map<string, number>()
  const conversationRecallRequests = new Map<string, ConversationRecallGrant>()
  /**
   * Q5 渠道判定：回答「谁在问」时要知道 Owner 是谁。优先取插件覆盖层的有效值
   * （管理员可能在控制中心改过），覆盖层不可用时退回宿主配置。取不到就是空串，
   * `resolveSessionChannel` 会把 QQ 私聊判成 other、读不到跨侧内容。
   *
   * 提前到这里是因为 pre-step 的日常召回也要用它，而它原先定义在
   * systemPrompt 注入块内部。
   */
  const ownerUin = (): string =>
    readOwnerUin({
      overlay: qqOverlay,
      host: config.qq?.allowFrom,
      runtime: {
        provider: config.qq?.provider ?? '',
        model: config.qq?.model ?? '',
      },
      onCorrupt: (reason) => {
        // 第 57 轮 P1-D：覆盖文件损坏时**不**退回宿主值——坏配置期间 QQ 侧不授予 Owner，
        // 否则名单里残留的旧号可能借宿主旧值拿到主人权限。桌面侧不受影响。
        // 第 20 轮追加：顺手把桥标成不可信，否则桥可能还在「上一次读是好的」的状态里。
        if (qqBridge !== null) qqBridge.markConfigUntrusted(reason)
      },
      // 第 113/8 轮：应用失败过就一律按不可信处理——热度优化不能把「重放一次」也跳过，
      // 否则用户再保存同一份配置也救不回来。
      trusted: () => qqApplyFailedReason === null && (qqBridge === null || qqBridge.configTrust().trusted),
    })
  /**
   * P1-C 第 16 轮：判断「现在这个会话是不是主人本人在说话」——只有主人能裁决 unknown 投递。
   * 判据与失败关闭口径见 `lib/reminder-owner.ts`（那边有单测）。
   */
  const isOwnerReminderScope = (
    db: { get?: <T>(sql: string, params?: readonly (string | number | null)[]) => T | undefined },
    receiver: { channel: 'qq' | 'desktop'; contactId?: string | null },
  ): boolean => isOwnerReminderScopeByScope(db, receiver, ownerUin())
  /**
   * SnowLuma 安装目录的唯一写入者（第 116/8 轮：写入所有权也要统一）。
   * 覆盖值先落盘到控制中心那同一份 `snowluma-dir.txt`，再更新内存；重启后从文件读回。
   */
  let snowlumaOverride: string | null = null
  let snowlumaDirLoaded = false
  /**
   * 持久化目录：优先用宿主给的 dataDir（与控制中心 stateDir 同一位置）。
   * 拿不到就返回 null —— 此时只更新内存，不假装落盘。
   */
  const snowlumaStateDir = (): string | null => {
    const base = runtime.dataDir
    return typeof base === 'string' && base !== '' ? join(base, 'qq-control') : null
  }
  const loadSnowlumaDirOnce = (): void => {
    if (snowlumaDirLoaded) return
    snowlumaDirLoaded = true
    const dir = snowlumaStateDir()
    if (dir === null) return
    const persisted = readSnowlumaDirFile(dir)
    if (persisted !== '') snowlumaOverride = persisted
  }
  const qqSnowlumaDir = (): string => {
    loadSnowlumaDirOnce()
    return snowlumaOverride ?? cfg.qq?.snowlumaHome ?? ''
  }
  const setQqSnowlumaDir = (dir: string): void => {
    loadSnowlumaDirOnce()
    snowlumaOverride = dir
    const stateDir = snowlumaStateDir()
    if (stateDir === null) return
    try {
      writeSnowlumaDirFile(stateDir, dir)
    } catch (error) {
      logger.warn?.(`[psyche] 保存 SnowLuma 目录失败：${errorText(error)}`)
    }
  }

  // 原生「打开 WebUI」按钮用：把 SnowLuma 的本地地址交给系统默认浏览器。
  // （旧控制中心的 open/embed 入口已在 6b 退役，这个函数只剩原生入口在用。）
  const openLocalUrl = (url: string): void => {
    try {
      const spec = process.platform === 'win32'
        ? { command: 'cmd.exe', args: ['/d', '/s', '/c', 'start', '', url] }
        : process.platform === 'darwin'
          ? { command: 'open', args: [url] }
          : { command: 'xdg-open', args: [url] }
      spawn(spec.command, spec.args, { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    } catch (error) {
      logger.warn?.(`[psyche][qq] 打开本地地址失败：${errorText(error)}`)
    }
  }

  // 原生入口不再依赖旧控制中心：装配回执走 /api/psyche/assemblies，
  // 所有写动作走 qq-admin-service（同一 overlay/CAS）。
  // Q1：默认模型目录来自宿主 `llm` 服务。它可能晚于本插件注册，所以这里只取引用，
  // 真正查询放到 GET /api/psyche/qq/admin/model/efforts 时再走；服务缺失时模型页
  // 显示「目录不可用」并禁用保存，而不是给一个能填但校验不了的表单。
  let llmApi: LlmRuntime | null = null
  let llmGeneration = 0
  const injectLlm = ctx.inject.bind(ctx) as (
    deps: string[],
    callback: (llmCtx: Context) => void,
  ) => unknown
  injectLlm(['llm'], (llmCtx) => {
    const api = (llmCtx as unknown as { llm: LlmRuntime }).llm
    const generation = ++llmGeneration
    llmApi = api
    if (!transportAdmission(api)) {
      diagnostics.report('记忆复核', 'BLOCKED-HOST', '宿主缺少逐次发送准入，召回正文仅供本地查看')
    }
    llmCtx.effect(() => () => {
      if (llmGeneration === generation) llmApi = null
    }, 'dsh-psyche.release-llm()')
  })

  // ── C2-2D D2：摘要执行器的生产接线 ────────────────────────────────
  // 路由只能来自「作业所属会话的 Agent 当前真正在跑的模型」（评审第 11 轮第 1 条）。
  // 读不到就不调模型、把作业留在队列里——绝不借用前台会话的模型，把后台会话的
  // 原文发给一个不相干的 provider。
  // 宿主 `Agent` 上真正可读的是 `options`（provider/model/maxTokens）；
  // `model.current()` 是本仓库早期测试替身用的形状，留作兜底。
  // 第 17 轮隔离宿主实测：只读 `model.current()` 时，真实 Agent 永远读不到路由，
  // 作业会一直停在 route-unavailable——所以 `options` 必须在前。
  type DigestAgentLookup = {
    get?: (sessionId: string) => {
      session?: unknown
      options?: { provider?: string; model?: string }
      model?: { current?: () => { provider?: string; model?: string } | null }
    } | undefined
  }
  let digestAgents: DigestAgentLookup | null = null
  let personaAgents: { create(options: CreateAgentOptions): Promise<AgentHandle> } | null = null
  const personaTurns = new HostPersonaTurns({
    current: () => ecosystemReady() && runtime.core?.writesFrozen === false &&
      Boolean(personaAgents && promptApi) && cfg.persona?.enabled !== false,
    create: (options) => {
      if (!personaAgents) throw new Error('ECOSYSTEM_PERSONA_UNAVAILABLE')
      return personaAgents.create(options)
    },
    bind: async (sessionId, current) => {
      const generation = agentLifecycle.begin(sessionId)
      const stableUserId = await loadDesktopStableUserId()
      if (!stableUserId || !current() || !agentLifecycle.isCurrent(sessionId, generation)) return false
      runtimeInputs.bind(createHostBindingCapability({ sessionId, platform: 'pet', adapterId: 'host-persona' }), {
        sessionId, platform: 'pet', stableUserId, contactId: null, trustedSource: 'host',
      })
      return true
    },
    listen: (listener) => ctx.on('session/event', listener),
  })
  let digestWorker: DigestScheduler | null = null
  const digestAbort = new AbortController()
  /** 只是「生产摘要调用器已接通」；写没写摘要看 session_digests（DG-07 口径）。 */
  let digestWorkerWired = false

  const resolveDigestRoute = (sessionRef: string): { provider: string; model: string } | null => {
    if (digestAgents === null || sessionRef.trim() === '') return null
    try {
      const agent = digestAgents.get?.(sessionRef)
      const declared = agent?.options
      const fallback = agent?.model?.current?.()
      const provider = typeof declared?.provider === 'string' && declared.provider.trim() !== ''
        ? declared.provider.trim()
        : (typeof fallback?.provider === 'string' ? fallback.provider.trim() : '')
      const model = typeof declared?.model === 'string' && declared.model.trim() !== ''
        ? declared.model.trim()
        : (typeof fallback?.model === 'string' ? fallback.model.trim() : '')
      return provider === '' || model === '' ? null : { provider, model }
    } catch {
      return null
    }
  }

  const authorizeDigestBinding = (db: unknown, bindingId: string, sessionRef: string): boolean => {
    try {
      const row = (db as { get?: (sql: string, params: unknown[]) => {
        unbound_at: string | null; status: string; session_ref: string; platform: string; persona_id: string
      } | undefined })
        .get?.(
          `SELECT b.unbound_at, p.status, b.session_ref, b.platform, b.persona_id
             FROM project_session_bindings b JOIN projects p ON p.project_id = b.project_id
            WHERE b.binding_id = ?`,
          [bindingId],
        )
      if (!row || row.unbound_at !== null || row.status !== 'active' ||
          row.persona_id !== 'main' || row.session_ref !== sessionRef || runtime.core?.writesFrozen) return false
      if (!sessionRef.startsWith('qq-')) return row.platform === 'desktop'
      const target = qqTargetOf(sessionRef)
      const account = qqAccountOfSession(sessionRef)
      return row.platform === 'qq' && target !== null && account !== null && qqBridge?.accessProof(target)?.accountId === account
    } catch {
      return false
    }
  }

  const startDigestWorker = (db: Db): void => {
    if (digestWorker !== null || db == null) return
    digestWorker = startDigestScheduler({
      onInterval: () => hostDoctor.observe('scheduler'),
      run: async () => {
        const api = llmApi
        // 能力缺失时不领任何作业（规矩 1：不能拿「领取后失败」冒充「能力缺失」）。
        if (!runtimeCurrent() || !api || !transportAdmission(api) || digestAgents === null) return null
        const persona = runtime.personaInit?.identityHash
        if (!persona) return null
        digestWorkerWired = true
        const bridge = qqBridge
        const accessBySession = new Map<string, QqAccessProof>()
        return runDigestWorkerOnce({
          db: db as DigestDb,
          canStart: () => !activityForeground.signal.aborted,
          summarize: createDigestSummarizer({
            stream: api,
            admission: { db, current: () => runtimeCurrent() && llmApi === api && runtime.db === db &&
              runtime.personaInit?.identityHash === persona && !activityForeground.signal.aborted },
            signal: digestAbort.signal,
            activityBudget,
            beforeDispatch: () => {
              if (activityForeground.signal.aborted) throw new Error('ECOSYSTEM_ACTIVITY_FOREGROUND_BUSY')
            },
            beginUsage: attempt => usageWriter?.begin(attempt),
            recordUsage: receipt => usageWriter?.record(receipt),
            warnUsage: () => logger.warn?.('[psyche][digest] DIGEST_USAGE_WRITE_FAILED'),
          }),
          resolveRoute: (target) => resolveDigestRoute(target.sessionRef),
          authorize: ({ bindingId, sessionRef }) => {
            if (!runtimeCurrent() || !authorizeDigestBinding(db, bindingId, sessionRef)) return false
            if (!sessionRef.startsWith('qq-')) return true
            const target = qqTargetOf(sessionRef)
            if (!bridge || qqBridge !== bridge || !target) return false
            const current = bridge.accessProof(target)
            if (!current) return false
            const original = accessBySession.get(sessionRef)
            if (original) return sameQqAccessProof(current, original)
            accessBySession.set(sessionRef, current)
            return true
          },
          autoEnabled: true,
          maxJobs: 1,
          warn: (code) => logger.warn?.(`[psyche][digest] ${code}`),
        })
      },
      log: (line) => logger.info?.(line),
    })
  }

  // 归档是 Workspace 级状态：被归档的会话在 `agent/pre-step` 就被 Host 的
  // `ArchivedSessionGate` 拒掉——消息投进去了却没有回应，桥接只会看到
  // 「投递成功」然后永远等不到 assistant/message。QQ 会话归桥接独占管理，
  // 所以每个入站消息投递前都先确保它不在归档名单里。
  type WorkspaceControllerLike = {
    unarchiveSession?: (request: { sessionId: string }) => Promise<unknown>
    create?: (request: { path: string }) => Promise<{
      workspace: { workspaceId: string; title: string }
      created: boolean
    }>
    rename?: (request: { workspaceId: string; title: string }) => Promise<unknown>
    insertSessionBefore?: (request: {
      workspaceId: string
      sessionId: string
      beforeSessionId?: string
    }) => Promise<unknown>
    /**
     * 宿主没有 `workspace/list`（HTTP 方法表里确认过），唯一的读取面是这条流：
     * 每代先给一份完整 baseline，再给增量。工作区卡只取第一帧就断开。
     */
    follow?: (signal: AbortSignal) => AsyncIterable<WorkspaceFollowFrameLike>
  }
  type WorkspaceViewLike = {
    workspaceId: string
    path: string
    title: string
    sessionIds: string[]
  }
  type WorkspaceFollowFrameLike =
    | { type: 'baseline'; value: { items: WorkspaceViewLike[] } }
    | { type: 'replace'; value: { items: WorkspaceViewLike[] } }
    | { type: 'upsert'; workspace: WorkspaceViewLike }
    | { type: 'remove'; workspaceId: string }
    | { type: 'order'; workspaceIds: string[] }
    | { type: 'archived'; archivedSessionIds: string[] }
    | { type: 'pinned'; pinnedSessionIds: string[] }
  // session/create 同时带 workspaceId 与 sessionId 时，宿主会接受我们给的 id 并把
  // 它登记进该工作区（真机验证：返回 { sessionId: 'qq-private-probe-b-1' }，
  // workspace.json 里该工作区 members 出现这一条）。用它把桥接自己造的会话补进账目。
  type SessionsLike = {
    create?: (request: {
      workspaceId?: string
      cwd?: string
      sessionId?: string
      agentPreset?: string
    }) => Promise<{ sessionId: string }>
  }
  let sessionsApi: SessionsLike | null = null
  let workspaceApi: WorkspaceControllerLike | null = null
  /**
   * 工作区注册表。宿主的两条路里，只有实体上的 `attachSession` 能把**账外**会话
   * 补挂进工作区（`workspace/insertSessionBefore` 只做已登记会话的排序，账外会话
   * 直接被拒 `the session is not accounted`）。RPC 面没有 attach，所以只能注入服务。
   */
  type WorkspaceRegistryLike = {
    resolveByPath?: (path: string) => Promise<QqWorkspaceEntityLike | undefined>
  }
  let workspaceRegistryApi: WorkspaceRegistryLike | null = null
  injectLlm(['workspaceRegistry'], (rctx) => {
    workspaceRegistryApi =
      (rctx as unknown as { workspaceRegistry?: WorkspaceRegistryLike }).workspaceRegistry ?? null
  })
  injectLlm(['workspaceController'], (wctx) => {
    workspaceApi =
      (wctx as unknown as { workspaceController?: WorkspaceControllerLike }).workspaceController ?? null
  })
  injectLlm(['sessionController'], (sctx) => {
    sessionsApi = (sctx as unknown as { sessionController?: SessionsLike }).sessionController ?? null
  })
  /**
   * 管理页要看对象的历史。宿主不让我们自己存消息，所以读的就是会话日志本身：
   * `sessionQuery.readSession` 给出「header + 完整事件流」，我们只取 user/assistant 两条文本。
   * 三处都按「可选注入」处理：没有这个服务时页面明说看不到历史，不假装空历史。
   */
  type SessionQueryLike = {
    readSession?: (sessionId: string) => Promise<{
      session?: { id?: string; createdAt?: number }
      events?: Array<{ type?: string; seq?: number; time?: number; data?: unknown }>
    }>
  }
  let sessionQueryApi: SessionQueryLike | null = null
  injectLlm(['sessionQuery'], (qctx) => {
    sessionQueryApi = (qctx as unknown as { sessionQuery?: SessionQueryLike }).sessionQuery ?? null
  })

  // 宿主只在 `workspace/create` 时登记工作区条目：只给会话写 `meta.cwd` 的话，
  // 侧栏会把它归到「未分组」。dsh-qq 的做法是先建工作区、首次创建后改名，
  // 再把会话挂进去——这里照做，历史会话也会在下次投递时被搬回去。
  let qqWorkspaceId: string | null = null
  /**
   * 等 `workspaceController` 服务就绪。
   *
   * 启动补归属那一刻，宿主可能还没把这个服务注入进来；直接返回会让历史会话
   * 一直留在「未分组」，所以短暂等一会儿（最多约 3 秒）。
   */
  const waitWorkspaceApi = async (): Promise<WorkspaceControllerLike | null> => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (workspaceApi !== null) return workspaceApi
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return workspaceApi
  }
  /** 等 `sessionController` 服务就绪（原因同上：插件可能先于服务注入完成注册）。 */
  const waitSessionsApi = async (): Promise<SessionsLike | null> => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (sessionsApi !== null) return sessionsApi
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return sessionsApi
  }
  /** 等 `workspaceRegistry` 服务就绪（历史会话补挂唯一的入口，值得等这一下）。 */
  const waitWorkspaceRegistry = async (): Promise<WorkspaceRegistryLike | null> => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (workspaceRegistryApi !== null) return workspaceRegistryApi
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return workspaceRegistryApi
  }
  /** 记录工作区补登/新建走到哪一步；宿主不落文本日志，只能自己写文件留证据。 */
  const noteWorkspaceStep = (sessionId: string, cwd: string, step: string): void => {
    try {
      writeFileSync(
        join(dirname(cwd), 'qq-workspace-probe.json'),
        JSON.stringify(
          {
            at: new Date().toISOString(),
            sessionId,
            cwd,
            step,
            workspaceApi: workspaceApi !== null,
            sessionsApi: sessionsApi !== null,
            workspaceId: qqWorkspaceId,
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch {
      // 留证据失败不能影响主流程。
    }
  }
  // 工作区卡：宿主的 HTTP 方法表里**没有** `workspace/list`（只有 create/rename/
  // insertSessionBefore/follow 等），所以「宿主实际名 + 成员数」只能靠 `workspace/follow`
  // 的 baseline 读一眼就断开。读不到就如实标「未核实」，不拿缓存猜。
  const QQ_WORKSPACE_TITLE = 'QQ 聊天'
  let qqWorkspaceCwd: string | null = null
  let qqWorkspaceCwdSource: 'config' | 'default' | 'override' | 'unknown' = 'unknown'
  /** 管理页写入的覆盖值；空串表示没有覆盖，回落宿主配置。 */
  let qqWorkspaceCwdOverride = ''
  let qqWorkspaceAttempt: QqWorkspaceAttempt | null = null
  /**
   * 回执版本号：每次登记 +1。
   *
   * `attempt.at` 只有毫秒精度，同一会话在同一毫秒里重新登记会得到同一个时间戳；
   * 补读核对「还是不是同一份回执」需要时间戳之外的判据（GPT 第 34 轮）。
   */
  let qqWorkspaceAttemptSeq = 0
  let qqWorkspaceInFlight = 0
  /** 「查工作区 → 建工作区」的单次执行锁：并发到达的消息共用同一个 promise。 */
  let qqWorkspaceSetup: Promise<string | null> | null = null
  /**
   * 记一次登记尝试。
   *
   * `sessionId` 只在**会话级**动作（建会话、补挂、排序）上给：卡要用它核对「这条会话
   * 到底在不在成员里」（GPT 第 31 轮）。建工作区、改名不针对任何会话，给了就是假回执。
   */
  const recordWorkspaceAttempt = (
    step: string,
    ok: boolean,
    error?: string,
    sessionId?: string,
  ): void => {
    qqWorkspaceAttemptSeq += 1
    qqWorkspaceAttempt = {
      at: new Date().toISOString(),
      step,
      ok,
      seq: qqWorkspaceAttemptSeq,
      ...(error === undefined ? {} : { error }),
      ...(sessionId === undefined ? {} : { sessionId }),
    }
  }
  /** 路径比较：斜杠/反斜杠、大小写、末尾分隔符都不该让同一个目录判成两个。 */
  const workspacePathKey = (path: string): string =>
    path.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase()
  /** 读一次宿主工作区 baseline；`follow` 缺失、超时或没拿到有效帧返回 null（≠ 空清单）。 */
  const readWorkspaceViews = async (): Promise<WorkspaceViewLike[] | null> => {
    const api = await waitWorkspaceApi()
    const follow = api?.follow
    if (follow === undefined) return null
    return await readWorkspaceBaseline((signal) => follow.call(api, signal), {
      timeoutMs: 800,
      onError: (error) => logger.warn?.(`[psyche][qq] 读工作区清单失败：${String(error)}`),
    })
  }
  const currentQqWorkspace = async (): Promise<{
    items: WorkspaceViewLike[] | null
    found: WorkspaceViewLike | null
  }> => {
    const items = await readWorkspaceViews()
    if (items === null || qqWorkspaceCwd === null) return { items, found: null }
    const wanted = workspacePathKey(qqWorkspaceCwd)
    return { items, found: items.find((item) => workspacePathKey(item.path) === wanted) ?? null }
  }
  /**
   * 读一次清单并判一张卡。
   *
   * `readAt` 记的是**发起**时刻，判「读回是否早于登记」要用它；`priorMisses` 是此前
   * 已经有过几次「登记之后发起、且都没看到目标会话」的有效读回（第 32 轮：第一次缺席
   * 只算还没看到，第二次仍缺席才是矛盾）。
   */
  const buildWorkspaceCardOnce = async (priorMisses = 0): Promise<QqWorkspaceCard> => {
    const readAt = new Date().toISOString()
    const { items, found } = await currentQqWorkspace()
    return buildQqWorkspaceCard({
      cwd: qqWorkspaceCwd,
      cwdSource: qqWorkspaceCwdSource,
      expectedTitle: QQ_WORKSPACE_TITLE,
      serviceAvailable: workspaceApi?.create !== undefined,
      inFlight: qqWorkspaceInFlight > 0,
      attempt: qqWorkspaceAttempt,
      actual:
        found === null
          ? null
          : {
              workspaceId: found.workspaceId,
              title: found.title,
              path: found.path,
              memberCount: found.sessionIds.length,
              sessionIds: found.sessionIds,
            },
      read: items === null ? 'unavailable' : 'ok',
      readAt,
      priorMisses,
      checkedAt: new Date().toISOString(),
    })
  }
  /**
   * 工作区卡。
   *
   * 第 31/32 轮：补读策略在 `readWorkspaceCardWithRetry()` 里（纯函数、可测）——
   * 读回早于登记的缺席不算数，第二次有效缺席才报 `needs-review`；两次读之间目标换了
   * 就丢弃旧核验，按新目标重新核验。第 35 轮：每次读取前后都比一次回执版本（目标 + `seq`），
   * 期间变了就整份作废。
   */
  const qqWorkspaceCard = async (): Promise<QqWorkspaceCard> =>
    readWorkspaceCardWithRetry(
      (priorMisses) => buildWorkspaceCardOnce(priorMisses),
      () => qqWorkspaceAttempt,
    )
  /**
   * UI-6c 第 ② 项：白名单 → 会话清单的原料。
   *
   * 页面只拿**不透明句柄**（随机串，内存里绑定可信登录账号 + 类型 + 稳定 ID）与脱敏标签；
   * 完整 QQ 号既不出现在标签里，也不出现在句柄里（`base64(private:<号>)` 能解码，不算句柄）。
   * `state` 由工作区成员清单现算：`created` / `none` / `unknown`（读不到成员）。
   * 切号、重启、撤权后旧句柄一律失效——`#qqObjectHandles` 只活在当前进程与当前账号下。
   */
  let qqAccessIds: { owner: string; extra: string[]; groups: string[] } = { owner: '', extra: [], groups: [] }
  /**
   * v29.201：**管理页与对象清单必须是同一份名单**。
   *
   * `qqAccessIds` 只在启动时从宿主配置读一次；而「联系人策略」写的是覆盖层
   * （`qq-overrides.json`）。所以按 `qqAccessIds` 生成对象行时，管理页里加的人永远
   * 不会出现在「聊天对象」卡里——这正是用户报的现象。这里改成先问覆盖层的有效值，
   * 覆盖层缺失/损坏时才退回启动时那份宿主配置。
   */
  const qqEffectiveAccess = (): { owner: string; extra: string[]; groups: string[] } => {
    const host = config.qq?.allowFrom
    if (qqOverlay === null || host === undefined) return qqAccessIds
    try {
      const snapshot = qqOverlay.effective(host, {
        provider: config.qq?.provider ?? '',
        model: config.qq?.model ?? '',
      })
      return {
        owner: snapshot.access.owner,
        extra: snapshot.access.extra,
        groups: snapshot.access.groups,
      }
    } catch {
      // 覆盖文件坏掉时不把管理页卡死：退回宿主配置，桥那边会另行标不可信。
      return qqAccessIds
    }
  }
  const qqObjects = new QqObjectAccess(() => qqApplyFailedReason === null ? qqBridge : null)
  const qqCurrentAccount = (): string => qqBridge?.accessAccount() ?? ''
  /**
   * v29.203：对象行的三态要分清——
   *   1. **会话是否存在**（问宿主 `sessionQuery.filterSessions`，不是看工作区成员）；
   *   2. **是否已加入工作区**（成员清单）；
   *   3. **宿主是否已选中它**（宿主没有这个能力，一律不声称「已打开」）。
   *
   * 旧实现的错有两处：一是 `sessionId` 拼成了 `qq-private-<对端号>`，把登录账号丢了，
   * 于是永远匹配不上成员清单（真实 id 是 `qq-private-<账号>-<对端号>`）；二是拿「成员资格」
   * 冒充「会话存在性」，主人号明明有会话却标成「尚未创建」。
   */
  const qqWorkspaceObjects = (accountId: string, memberIds: string[] | null): Array<Record<string, unknown>> => {
    const rows: Array<Record<string, unknown>> = []
    const push = (kind: 'private' | 'group', id: string, title: string): void => {
      const text = String(id ?? '').trim()
      if (text === '') return
      const target = kind === 'private' ? { kind, userId: text } as const : { kind, groupId: text } as const
      const sessionId = qqSessionIdFor(target, accountId)
      rows.push({
        handle: qqObjects.issue(accountId, target),
        label: `${title} · ${maskQqId(text) ?? ''}`,
        kind,
        id: text,
        sessionId,
        inWorkspace: memberIds === null ? null : memberIds.includes(sessionId),
        // 先按「不知道」出厂：会话存在性要问宿主，拿到结果再改。
        state: 'unknown' as 'unknown' | 'created' | 'detached' | 'none',
      })
    }
    const access = qqEffectiveAccess()
    push('private', access.owner, 'Owner')
    for (const id of access.extra) push('private', id, '私聊')
    for (const id of access.groups) push('group', id, '群聊')
    return rows
  }
  /**
   * 只读探一次「这些会话在不在」。
   * 用 `filterSessions([{kind:'id'}])`——一次调用覆盖全部对象，比逐个 `readSession` 轻得多，
   * 也不会因为会话很长而把事件日志整个读出来。宿主没这个能力就保持 `unknown`（状态未核验）。
   */
  const qqMarkObjectExistence = async (rows: Array<Record<string, unknown>>): Promise<void> => {
    const api = sessionQueryApi as { filterSessions?: (filters: unknown[], signal?: AbortSignal) => Promise<unknown[]> } | null
    if (api?.filterSessions === undefined || rows.length === 0) return
    const wanted = rows.map((row) => String(row.sessionId ?? '')).filter((id) => id !== '')
    if (wanted.length === 0) return
    let existing = new Set<string>()
    try {
      const records = await api.filterSessions([{ kind: 'id', values: wanted }])
      if (!Array.isArray(records)) return
      const ids = records.map((record) => (record as { header?: { id?: unknown } } | null)?.header?.id)
      if (ids.some((id) => typeof id !== 'string' || !wanted.includes(id))) return
      existing = new Set(ids as string[])
    } catch {
      return
    }
    for (const row of rows) {
      const sessionId = String(row.sessionId ?? '')
      const exists = existing.has(sessionId)
      const inWorkspace = row.inWorkspace
      row.exists = exists
      row.state = exists
        ? inWorkspace === true ? 'created' : inWorkspace === false ? 'detached' : 'unknown'
        : 'none'
    }
  }
  /**
   * 工作区卡的对外快照：在宿主卡的基础上补三项管理页要用的值——
   * `pendingDir`（已保存、待重启的覆盖值，空串＝没有覆盖）、当前生效目录、可打开对象清单。
   */
  /**
   * v29.202：**「账号与授权」卡也要看有效名单**。
   *
   * 那张卡原来读宿主配置（`data.allowFrom`），而对象卡与「联系人策略」读覆盖层，
   * 同一页出现两种答案（Owner `695****98` 对 `332****44`）。这里把有效名单的摘要
   * 一并塞进工作区快照，页面优先用它；`source` 说明这份名单来自覆盖层还是宿主配置，
   * 让人一眼看出「是不是被覆盖层改过」。
   */
  const qqAccessSummary = (): Record<string, unknown> => {
    const access = qqEffectiveAccess()
    let source = 'host'
    const host = config.qq?.allowFrom
    if (qqOverlay !== null && host !== undefined) {
      try {
        source = qqOverlay.effective(host, {
          provider: config.qq?.provider ?? '',
          model: config.qq?.model ?? '',
        }).accessSource
      } catch {
        source = 'host'
      }
    }
    return {
      ownerMasked: maskQqId(access.owner) ?? '',
      ownerConfigured: access.owner !== '',
      extraCount: access.extra.length,
      groupsCount: access.groups.length,
      source,
    }
  }
  const qqWorkspaceSnapshot = async (): Promise<Record<string, unknown>> => {
    const card = await qqWorkspaceCard()
    const members = Array.isArray((card as { memberIds?: unknown }).memberIds)
      ? ((card as { memberIds: string[] }).memberIds)
      : null
    const accountId = qqCurrentAccount()
    let objects = qqWorkspaceObjects(accountId, members)
    // 会话存在性问宿主；拿不到就保持 unknown（页面显示「会话状态未核验」），绝不猜。
    //
    // 2026-12-04：登录账号还没确认时**不查**存在性。没有账号时 qqSessionIdFor 只能
    // 生成不带账号的旧形态 id（`qq-private-<对端>`），拿它去问宿主必然查不到，
    // 于是「查不到」会被误读成「确认没有会话」，页面给用户一个「创建并打开」——
    // 真点下去就会在下错 id 上建一个新的空会话。所以账号不明时一律保持 unknown。
    if (accountId !== '') await qqMarkObjectExistence(objects.filter((row) => row.handle !== ''))
    if (qqCurrentAccount() !== accountId || objects.some((row) => {
      if (typeof row.handle !== 'string' || row.handle === '') return false
      try { qqResolveHandle(row.handle); return false } catch { return true }
    })) objects = qqWorkspaceObjects(qqCurrentAccount(), null)
    return {
      ...card,
      cwd: qqWorkspaceCwd,
      cwdSource: qqWorkspaceCwdSource,
      pendingDir: qqWorkspaceCwdOverride,
      objects,
      access: qqAccessSummary(),
    }
  }
  /**
   * UI-6c 第 ② 项（方案 B）：把「白名单里有、但还没会话」的对象**点开**。
   *
   * 宿主唯一的入口是 `session/create`，它会连 Agent 一起建（见 createQqSession 注释），
   * 所以这里不预建、不批量：只有用户真的点了某一项，才为那一个对象建会话。
   * 已在账上就返回 `created:false`——重复点击、重启后再点都幂等。
   */
  const openQqSession = async (sessionId: string, assertAccess: () => void): Promise<{ sessionId: string; created: boolean }> => {
    if (!/^qq-(private|group)-[0-9A-Za-z_-]{1,64}$/.test(sessionId)) {
      throw new Error('会话 id 不是 QQ 会话的形态')
    }
    const views = await readWorkspaceViews()
    assertAccess()
    if (views?.some((item) => item.sessionIds.includes(sessionId)) === true) {
      return { sessionId, created: false }
    }
    if (qqWorkspaceCwd === null) throw new Error('QQ 工作区目录还没解析出来，稍后再试')
    const row: Record<string, unknown> = { sessionId, inWorkspace: views === null ? null : false, state: 'unknown' }
    await qqMarkObjectExistence([row])
    assertAccess()
    if (row.state === 'detached') {
      await ensureQqWorkspace(sessionId, qqWorkspaceCwd, assertAccess)
      assertAccess()
      return { sessionId, created: false }
    }
    if (row.exists === true) return { sessionId, created: false }
    if (row.state !== 'none') throw new Error('宿主暂时无法确认会话是否存在，请稍后再试')
    const created = await createQqSession(sessionId, qqWorkspaceCwd, assertAccess)
    assertAccess()
    return { sessionId: created, created: true }
  }
  const qqResolveHandle = (handle: string) => qqObjects.resolve(handle)
  /** 解句柄 → 建/开会话。 */
  const qqOpenInflight = new Map<string, { handle: string; task: Promise<{ sessionId: string; created: boolean }> }>()
  const openQqObject = async (handle: string, assertOwner: () => void): Promise<{ sessionId: string; created: boolean }> => {
    const { sessionId } = qqResolveHandle(handle)
    const key = handle.trim()
    const assertAccess = () => { assertOwner(); qqResolveHandle(key) }
    const running = qqOpenInflight.get(sessionId)
    if (running !== undefined) {
      if (running.handle === key) return running.task
      await running.task.catch(() => undefined)
      assertOwner()
      return openQqObject(key, assertOwner)
    }
    const task = openQqSession(sessionId, assertAccess).finally(() => { qqOpenInflight.delete(sessionId) })
    qqOpenInflight.set(sessionId, { handle: key, task })
    return task
  }
  /** 一条消息里只取 text 块：推理、工具调用、附件都不该出现在「历史」里。 */
  const textOfQqMessage = (message: unknown): string => {
    const blocks = (message as { content?: unknown } | null | undefined)?.content
    if (!Array.isArray(blocks)) return ''
    const parts: string[] = []
    for (const block of blocks) {
      const item = block as { type?: unknown; text?: unknown } | null | undefined
      if (item?.type === 'text' && typeof item.text === 'string' && item.text !== '') parts.push(item.text)
    }
    return redactQqLog(parts.join('\n').trim())
  }
  /**
   * 只读：某个白名单对象的会话历史。
   *
   * 守卫与 `openQqObject` 同源（同一把 `qqResolveHandle`），所以切号、撤权、句柄失效的判定
   * 与「打开会话」完全一致；区别是这里**不建会话**——没会话的对象点历史只会得到空列表，
   * 不会因为看历史就把 Agent 拉起来。
   */
  const qqObjectHistory = async (
    handle: string,
    limit: number,
  ): Promise<Record<string, unknown>> => {
    const resolved = qqResolveHandle(handle)
    const api = sessionQueryApi
    const bridge = qqBridge
    if (api?.readSession === undefined || bridge?.capabilities().sessionHistory.effective !== 'available') {
      return { ok: false, error: 'history-unavailable', sessionId: resolved.sessionId, message: '宿主没有提供会话读取服务，暂时看不到历史' }
    }
    let snapshot: Awaited<ReturnType<NonNullable<SessionQueryLike['readSession']>>>
    try {
      snapshot = await qqObjects.read(handle, (sessionId) => api.readSession!(sessionId))
    } catch (error) {
      qqResolveHandle(handle)
      // v29.202：宿主对「还没建过的会话」抛的是英文原文
      // `session "qq-private-..." not found`，直接透传会让页面显示一串英文。
      // 这里翻译成人话；其它错误照旧抛给路由层（带可读原因回 400）。
      const reason = error instanceof Error ? error.message : String(error)
      if (/not\s*found/i.test(reason)) {
        return {
          ok: false,
          error: 'history-not-found',
          sessionId: resolved.sessionId,
          message: '这个对象还没有会话——先在它那里说过话，或点「打开会话」建一个，再回来看历史。',
        }
      }
      return { ok: false, error: 'history-unavailable', message: '宿主暂时无法读取会话历史' }
    }
    qqResolveHandle(handle)
    if (!Array.isArray(snapshot?.events)) return { ok: false, error: 'history-unavailable', message: '宿主返回的会话历史不完整' }
    const target = qqTargetOf(resolved.sessionId)
    if (qqBridge !== bridge || !target || !bridge.observeScopedHistory(target)) throw new Error('history-access-unavailable')
    const events = snapshot.events
    const capped = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 50
    const rows: Array<{ seq: number; at: number; role: 'user' | 'assistant'; text: string; truncated: boolean }> = []
    let total = 0
    let remaining = 60_000
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      const type = String(event?.type ?? '')
      if (type !== 'user/message' && type !== 'assistant/message') continue
      const data = event?.data as { message?: unknown } | undefined
      const message = type === 'assistant/message' ? data?.message : data
      const metadata = message as { id?: string; source?: { kind?: string; psyche?: { injection?: string } } } | undefined
      if (metadata?.id?.startsWith('msg_psyche_') || metadata?.source?.psyche?.injection) continue
      if (metadata?.source?.kind && metadata.source.kind !== (type === 'user/message' ? 'user' : 'model')) continue
      const text = textOfQqMessage(message)
      if (text === '') continue
      total += 1
      if (rows.length >= capped || remaining === 0) continue
      const limited = text.slice(0, Math.min(remaining, 12_000))
      remaining -= limited.length
      rows.push({
        seq: Number(event?.seq ?? 0),
        at: Number(event?.time ?? 0),
        role: type === 'user/message' ? 'user' : 'assistant',
        text: limited,
        truncated: limited.length < text.length,
      })
    }
    return {
      ok: true,
      sessionId: resolved.sessionId,
      kind: resolved.kind,
      total,
      messages: rows.reverse(),
    }
  }
  /**
   * UI-6c 第 ② 项：改工作区目录。只落盘覆盖值并回新快照，**不动已解析的 `qqWorkspaceCwd`**——
   * 目录在启动时解析一次，页面要能同时看到「当前生效」与「已保存、待重启」两个值。
   */
  const setQqWorkspaceCwd = async (dir: string): Promise<unknown> => {
    const stateDir = snowlumaStateDir()
    if (stateDir !== null) writeQqWorkspaceDirFile(stateDir, dir)
    qqWorkspaceCwdOverride = dir
    return await qqWorkspaceSnapshot()
  }
  /** 内嵌编辑表单唯一的写动作：改显示名。目录与配置来源只读展示。 */
  const renameQqWorkspace = async (title: string, assertOwner: () => void): Promise<QqWorkspaceCard> => {
    const api = await waitWorkspaceApi()
    assertOwner()
    if (api?.rename === undefined) throw new Error('宿主没有提供 workspace/rename')
    const { found } = await currentQqWorkspace()
    const workspaceId = found?.workspaceId ?? qqWorkspaceId
    if (workspaceId === null) throw new Error('宿主里还没有 QQ 工作区，先让一条 QQ 消息把它建出来')
    assertOwner()
    await api.rename({ workspaceId, title })
    assertOwner()
    recordWorkspaceAttempt('renamed', true)
    return await qqWorkspaceCard()
  }
  /**
   * 确保「QQ 聊天」工作区存在，返回它的 id（服务不可用或目录建不出来时返回 null）。
   *
   * 宿主的 `workspace/create` 会先 realpath 这个路径，目录不存在就直接 invalid-path；
   * 早期版本只把 cwd 写进 meta、从未建过目录，所以这里必须先落盘。
   */
  const ensureQqWorkspaceRoot = async (cwd: string, sessionId: string, assertAccess?: () => void): Promise<string | null> => {
    // 同一时刻只执行一次「查已有工作区 → 建工作区」：两条 QQ 消息几乎同时到达时，
    // 如果各查各建，就会产出两个同路径工作区（GPT 第 2 轮第 1 条）。
    if (qqWorkspaceSetup !== null) return await qqWorkspaceSetup
    const run = (async (): Promise<string | null> => {
      qqWorkspaceInFlight += 1
      try {
        // 非全限定路径一定过不了宿主的 realpath 校验，没必要送去撞一次——
        // 就地记成 invalid-cwd，卡上会显示「需人工核对」，也不会留下半成品工作区。
        if (!isQualifiedWorkspacePath(cwd)) {
          noteWorkspaceStep(sessionId, cwd, 'invalid-cwd')
          recordWorkspaceAttempt('invalid-cwd', false, `工作区路径不是绝对路径：${cwd}`, sessionId)
          return null
        }
        const api = await waitWorkspaceApi()
        assertAccess?.()
        noteWorkspaceStep(sessionId, cwd, api === null ? 'workspace-api-missing' : 'workspace-api-ready')
        if (api?.create === undefined) {
          recordWorkspaceAttempt('workspace-api-missing', false, undefined, sessionId)
          return null
        }
        try {
          mkdirSync(cwd, { recursive: true })
        } catch (error) {
          logger.warn?.(`[psyche][qq] 创建工作区目录失败：${cwd}（${String(error)}）`)
          recordWorkspaceAttempt('mkdir', false, String(error))
          return null
        }
        if (qqWorkspaceId === null) {
          // 先按目录找已有的：workspace/create 成功但 session/create 失败后重试、
          // 或插件重启把内存里的 id 丢了，都不该再建一个同路径的工作区（GPT 第 1 轮第 1 条：
          // 非幂等重试会产生重复工作区）。找到就复用，不再 create。
          let views = await readWorkspaceViews()
          if (views === null) views = await readWorkspaceViews()
          assertAccess?.()
          if (views === null) {
            // follow 超时或 baseline 读不到时，不能据此推断「工作区不存在」——
            // 宁可这次失败，也不拿一次失败的读取去 create（GPT 第 2 轮第 1 条）。
            recordWorkspaceAttempt('workspace/read', false, '读取宿主工作区清单失败')
            throw new Error('读取宿主工作区清单失败，这次先不创建工作区')
          }
          const wanted = workspacePathKey(cwd)
          const existing = views.find((item) => workspacePathKey(item.path) === wanted) ?? null
          if (existing !== null) {
            qqWorkspaceId = existing.workspaceId
            recordWorkspaceAttempt('reused', true)
            return qqWorkspaceId
          }
          let value: Awaited<ReturnType<NonNullable<WorkspaceControllerLike['create']>>>
          try {
            value = await api.create({ path: cwd })
          } catch (error) {
            recordWorkspaceAttempt('workspace/create', false, String(error))
            throw error
          }
          qqWorkspaceId = value.workspace.workspaceId
          assertAccess?.()
          if (value.created && api.rename !== undefined) {
            try {
              await api.rename({ workspaceId: qqWorkspaceId, title: QQ_WORKSPACE_TITLE })
            } catch (error) {
              // 标题重复等情况不影响使用：工作区已经建好，只是名字没改成。
              // 记成失败，卡上会显示「需人工核对」，用户可以就地改名。
              logger.warn?.(`[psyche][qq] 工作区改名失败：${String(error)}`)
              recordWorkspaceAttempt('rename', false, String(error))
              return qqWorkspaceId
            }
          }
          recordWorkspaceAttempt(value.created ? 'created' : 'reused', true)
        }
        return qqWorkspaceId
      } finally {
        qqWorkspaceInFlight -= 1
      }
    })()
    qqWorkspaceSetup = run
    try {
      return await run
    } finally {
      qqWorkspaceSetup = null
    }
  }
  /**
   * BL-07-C（GPT 第 137 轮方案 A）：群模拟会话补挂工作区之前，按登记表里的成员稳定号
   * 再判一次运行时权限。返回 null 表示可以继续；否则返回「该记哪条待复查」。
   *
   * 为什么用 `qq-group-` 前缀圈定范围：登记表只登记群会话，私聊会话根本不在表里，
   * 不圈定就会把所有私聊会话误判成「查不到」。前缀在这里只用于**圈定检查范围**，
   * 不用于证明归属——归属仍由「谁创建谁登记」的那一行 JSON 证明。
   *
   * 跳过补挂只影响侧栏归属（会话留在「未分组」），不影响会话本身能不能跑；
   * 所以这里可以放心按失败关闭处理，不会因为一条旧会话把整条 QQ 回复打停。
   */
  const qqSessionOriginGate = (sessionId: string): { target: string; reason: string } | null => {
    if (!sessionId.startsWith('qq-group-')) return null
    const dir = snowlumaStateDir()
    const read = readQqGroupSessions(dir)
    if (!read.ok) return { target: sessionId, reason: 'origin-unreadable' }
    const entry = read.entries.find((item) => item.sessionId === sessionId)
    if (entry === undefined) return { target: sessionId, reason: 'origin-missing' }
    if (entry.userId === null) return { target: sessionId, reason: 'origin-user-unknown' }
    // 第 138 轮：登记行必须与这条会话自洽（聊天类型 + 所属群号）。对不上就当归属不明，
    // 不要拿「看起来像群会话」去猜——那正是把猜测写进放行的路子。
    const sessionTarget = qqTargetOf(sessionId)
    if (entry.kind !== 'group' || entry.groupId === null || sessionTarget?.kind !== 'group' || entry.groupId !== sessionTarget.groupId) {
      return { target: sessionId, reason: 'origin-group-mismatch' }
    }
    // 群成员会话的权限对象是群：群被移出名单 / 拉黑 / 待重新授权时同样不许补挂。
    // 第 139 轮评审：成员白名单判的是私聊，拿它当群成员补挂的准入条件
    // 等于给群会话加了一道私聊门槛——沿用既有群权限语义，成员号只作归属证据。
    if (qqBridge?.isGroupAllowed(entry.groupId) !== true) return { target: entry.groupId, reason: 'group-revoked' }
    // 重新授权成功：把之前按成员号 / 按会话记的待复查都结清，诊断页不该继续提示。
    clearSessionCleanup(
      dir,
      [
        { target: entry.userId, kind: 'group' },
        { target: sessionId, kind: 'group' },
      ],
      (message) => logger.warn?.(`[psyche][qq] ${message}`),
    )
    return null
  }
  const ensureQqWorkspace = async (sessionId: string, cwd: string, assertAccess?: () => void): Promise<void> => {
    assertAccess?.()
    const blocked = qqSessionOriginGate(sessionId)
    if (blocked !== null) {
      const at = new Date().toISOString()
      queueSessionCleanup(
        snowlumaStateDir(),
        { target: blocked.target, kind: 'group', reason: blocked.reason, at },
        (message) => logger.warn?.(`[psyche][qq] ${message}`),
      )
      logger.warn?.(`[psyche][qq] 群会话补挂已跳过（${blocked.reason}）：${sessionId}`)
      recordWorkspaceAttempt(`skip:${blocked.reason}`, false, blocked.reason, sessionId)
      noteWorkspaceStep(sessionId, cwd, `session-attach-skipped:${blocked.reason}`)
      return
    }
    const workspaceId = await ensureQqWorkspaceRoot(cwd, sessionId, assertAccess)
    const registry = await waitWorkspaceRegistry()
    assertAccess?.()
    const api = workspaceApi
    const result = await attachQqSessionToWorkspace({
      workspaceId,
      sessionId,
      cwd,
      assertAccess,
      ...(registry?.resolveByPath === undefined
        ? {}
        : { resolveWorkspace: (path: string) => registry.resolveByPath!(path) }),
      ...(api?.insertSessionBefore === undefined
        ? {}
        : {
            insertSessionBefore: (request: { workspaceId: string; sessionId: string }) =>
              api.insertSessionBefore!(request),
          }),
    })
    if (result.status === 'attached') {
      // 顺序没调成不影响归属，只是新会话排到了末尾；如实记一步，卡上可查。
      recordWorkspaceAttempt(result.ordered ? 'attached' : 'attached-unordered', true, undefined, sessionId)
      noteWorkspaceStep(sessionId, cwd, result.ordered ? 'session-attached' : 'session-attached-unordered')
      return
    }
    // 补挂失败就是补挂失败：不退到 insertSessionBefore（它对账外会话只会再失败一次），
    // 也不假装成功。卡上会显示「需人工核对」并带上阶段与原因。
    logger.warn?.(`[psyche][qq] 会话补挂工作区失败（${result.stage}）：${result.error}`)
    recordWorkspaceAttempt(`attach:${result.stage}`, false, result.error, sessionId)
    noteWorkspaceStep(sessionId, cwd, `session-attach-failed:${result.stage}`)
  }

  /**
   * 按固定 id 建 QQ 会话（`createSessionThroughControllers` 的生产实现）。
   *
   * 先把「QQ 聊天」工作区确保出来，再让宿主的 `session/create` 带着 workspaceId 与
   * 我们给的 sessionId 建会话：宿主会同时建出 Agent 并登记进工作区（真机实测，
   * 返回后 `session/state` 就是 active 的活 Agent），不再出现「agents.create 造出来
   * 的会话不在宿主账目里」那种账外会话。
   *
   * @returns 宿主实际使用的会话 id，由桥接核对是不是我们要的那个。
   */
  const createQqSessionInHost = async (sessionId: string, cwd: string, assertAccess?: () => void): Promise<string> => {
    const workspaceId = await ensureQqWorkspaceRoot(cwd, sessionId, assertAccess)
    if (workspaceId === null) throw new Error('workspaceController 不可用，无法把 QQ 会话登记进工作区')
    const sessions = await waitSessionsApi()
    assertAccess?.()
    if (sessions?.create === undefined) throw new Error('sessionController 不可用，无法按指定 id 建会话')
    let created: { sessionId: string }
    try {
      created = await sessions.create({ workspaceId, sessionId })
    } catch (error) {
      recordWorkspaceAttempt('session/create', false, String(error), sessionId)
      throw error
    }
    if (created.sessionId !== sessionId) throw new Error('宿主返回的会话 ID 与目标不一致')
    recordWorkspaceAttempt('session/create', true, undefined, sessionId)
    noteWorkspaceStep(sessionId, cwd, 'session-created')
    return created.sessionId
  }
  const qqSessionCreations = new Map<string, Promise<string>>()
  const createQqSession = async (sessionId: string, cwd: string, assertAccess?: () => void): Promise<string> => {
    assertAccess?.()
    let task = qqSessionCreations.get(sessionId)
    if (task === undefined) {
      task = createQqSessionInHost(sessionId, cwd, assertAccess).finally(() => { qqSessionCreations.delete(sessionId) })
      qqSessionCreations.set(sessionId, task)
    }
    const created = await task
    assertAccess?.()
    return created
  }

  /**
   * 访问控制与默认模型这组配置的宿主依赖（QQ-UI-2a）。
   *
   * 两个入口共用同一份：控制中心（loopback 页面）与 QQ Tab 原生编辑。overlay 与 apply
   * 都是同一实例/同一入口，所以无论从哪边保存，桥接看到的快照与热重载路径完全一致；
   * 不允许出现「两处各写一套」的分叉（GPT 第 107/108 轮：单一配置写入口）。
   */
  const qqAdminSettings = async (): Promise<QqAdminSettings> => {
    const dataDir = runtime.dataDir || (await resolveDataDir(cfg.dataDir))
    if (qqOverlay === null) {
      qqOverlay = new QqSettingsOverlay({ file: join(dataDir, 'qq-overrides.json'), logger })
    }
    if (qqAdminCatalog === null) qqAdminCatalog = createQqModelCatalog(() => llmApi)
    return {
      overlay: qqOverlay,
      hostAccess: () => config.qq?.allowFrom,
      hostModel: () => ({ provider: config.qq?.provider ?? '', model: config.qq?.model ?? '' }),
      apply: (snapshot) => {
        // 第 56/8 轮 QQ-CONFIG-RELOAD 第③条：保存动作与文件热重载走同一个入口。
        // 第 59/8 轮第 3 条：入口不再按来源区分语义——同一份最终生效配置，保存、
        // 热重载、重启三种路径必须得到同一个结果，所以这里也不传 origin。
        try {
          const appliedNow = overlayWiring.save(snapshot)
          // 第 117/8 轮：磁盘已写完但运行时没接上（典型是桥还没连）——这是「已保存、待应用」，
          // 必须与「保存失败」分开记，否则日志里看不出配置停在哪一步。
          if (appliedNow === false) {
            recordQqConfigEvent('pending', snapshot, '桥接未连接，配置已保存但尚未应用')
            return
          }
        } catch (error) {
          // 第 112/8 轮：应用失败不等于「运行时回到旧状态」——只记事实，不回滚磁盘、
          // 不宣称已恢复，由页面按 applyState 显示「应用失败」并由 C4 契约失败关闭。
          qqApplyLog = { at: new Date().toISOString(), ok: false, error: errorText(error) }
          qqApplyFailedReason = errorText(error)
          // 第 116/8 轮：配置生命周期事件进运行日志。去重按「事件签名」，轮询读日志不会再生成一条。
          recordQqConfigEvent('failed', snapshot, errorText(error))
          throw error
        }
        const wasFailed = qqApplyFailedReason !== null
        qqAppliedSnapshot = snapshot
        qqApplyFailedReason = null
        qqApplyLog = { at: new Date().toISOString(), ok: true }
        // 第 117/8 轮：恢复成功要和「普通应用成功」分开记——否则日志里看不出
        // 「之前失败过、现在已经恢复」，排障时容易把一次恢复误当成一次普通保存。
        recordQqConfigEvent(wasFailed ? 'recovered' : 'applied', snapshot, wasFailed ? '此前应用失败已恢复' : null)
      },
      // 迁移 37：写覆盖文件**之前**先把「打算怎么变」落盘。记不下来就整次变更作废。
      prepareAccess: (access) => {
        qqBridge?.beginAccessChange(access)
      },
      reapplyAccess: () => qqBridge?.reapplyAccess() ?? { ok: true, peers: [] },
      catalog: qqAdminCatalog,
      runtime: qqAdminRuntime(),
      appliedSnapshot: () => qqAppliedSnapshot,
      configTrust: () =>
        qqApplyFailedReason !== null
          ? { trusted: false, reason: `上次应用失败：${qqApplyFailedReason}` }
          : (qqBridge?.configTrust() ?? { trusted: false, reason: 'QQ 桥接尚未启动' }),
      applyLog: () => qqApplyLog,
    }
  }
  /**
   * QQ-UI-2c：运行时动作的接线（桥接、SnowLuma 进程、工作区）。
   *
   * 这里只**转发**到已有的宿主能力，不重写任何判定：控制中心与原生页拿到的是同一个
   * 实现，所以「先检查再动手」的顺序只存在一份。
   */
  const qqAdminRuntime = (): QqAdminRuntime => ({
    bridge: {
      connect: isCurrent => qqConnection.resume(isCurrent, reconcileQq),
      disconnect: async () => { providerSwitch?.cancel(); qqConnection.pause(); await reconcileQq() },
      reconnect: isCurrent => {
        const previous = qqBridge as QqBridge | null
        return qqConnection.resume(isCurrent, reconcileQq, () => {
          if (previous !== null && previous === qqBridge) previous.reconnectNow()
        })
      },
      blocked: qqBlocked,
      snapshot: () => qqBridge?.adminSnapshot() ?? null,
      contactLimitsInEffect: () => qqBridge?.contactLimitsInEffect?.() ?? {},
    },
    workspace: {
      snapshot: () => qqWorkspaceSnapshot(),
      rename: renameQqWorkspace,
      setDir: (dir: string) => setQqWorkspaceCwd(dir),
      openObject: openQqObject,
      // v29.198：只读历史。与 openObject 同一把句柄解析，永不建会话。
      readHistory: (token: string, limit: number) => qqObjectHistory(token, limit),
    },
    snowluma: providerSwitch?.activation().choice.provider !== 'snowluma' ? undefined : {
      dir: qqSnowlumaDir,
      setDir: setQqSnowlumaDir,
      manager: {
        start: (spec) => (qqManager ??= new ManagedProcess('snowluma')).start(spec),
        restart: (spec, isCurrent) => (qqManager ??= new ManagedProcess('snowluma')).restart(spec, isCurrent),
        stop: () => (qqManager ??= new ManagedProcess('snowluma')).stop(),
      },
      openBrowser: openLocalUrl,
      // UI-6c 第 ③ 项：原生目录选择器只在 Windows 上可用；其它平台缺这两个钩子，
      // 页面据此把「选择目录…」按钮置灰，手填路径照旧可用。
      ...(process.platform === 'win32'
        ? (() => {
            const picker = new QqDirPicker({ spawn: spawn as never })
            return {
              pickDirStart: () => picker.start(),
              pickDirPoll: (id: string) => picker.poll(id),
            }
          })()
        : {}),
    },
    // 第 164/8 轮：宿主配置里的每对象小时上限，供页面显示「继承值」。
    // 只读、只取 `private:<stableUserId>`，不在这里做任何判定。
    hostContactLimits: () => {
      const raw = config.qq?.contacts
      const out: Record<string, number> = {}
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const record = typeof item === 'object' && item !== null ? item as Record<string, unknown> : null
          const id = typeof record?.stableUserId === 'string' ? record.stableUserId : ''
          const max = record?.maxPerHour
          if (id !== '' && typeof max === 'number' && Number.isSafeInteger(max) && max > 0) {
            out[`private:${id}`] = max
          }
        }
      }
      return out
    },
    // UI-5：词库入口。服务层再核账号与对象，这里只给能力。
    slang: () => qqSlangStore,
    slangRemainingChars: (sessionId) => slangBudgetStore?.remaining(sessionId ?? null)?.chars ?? null,
    slangRemainingTokens: (sessionId) => slangBudgetStore?.remaining(sessionId ?? null)?.tokens ?? null,
    selfId: () => qqBridge?.adminSnapshot().selfId ?? null,
  })
  /** 原生编辑入口用的服务；与控制中心内部实例共享同一 overlay/apply，只是省一次包装。 */
  const ensureQqAdmin = async (): Promise<QqAdminService> => {
    if (qqAdmin === null) qqAdmin = new QqAdminService(await qqAdminSettings(), logger)
    return qqAdmin
  }
  const registerHostDesktopAdapter = (): void => {
    hostChannels.register('host-desktop', {
      adapterId: 'host-desktop',
      platform: 'desktop',
      allowedSurfaces: ['personal', 'private'],
      resolveIdentity: async (context) => {
        const stableUserId = await loadDesktopStableUserId()
        if (stableUserId === null) return null
        // Desktop 会话按 personal 表面认领；本人 private 是否可见，取决于 Core 能否解析出本人 Contact。
        return { kind: 'personal', stableUserId, channelId: context.sessionId }
      },
    })
  }
  const sessionIdOf = (payload: unknown): string | null => {
    const agent = (payload as { agent?: { id?: string; session?: { id?: string } } } | undefined)?.agent
    const id = agent?.id ?? agent?.session?.id
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  /** QQ 桥的日志适配：把 detail 折成一行，避免 logger 支持结构化字段。 */
  const formatBridgeLog = (message: string, detail?: Record<string, unknown>): string =>
    detail === undefined ? message : `${message} ${JSON.stringify(detail)}`
  // R6-3C-Live：QQ 通道依赖宿主 `agents` 服务。这里用 ctx.inject 声明，
  // 服务缺失时 QQ 桥不启动、其余功能照常；同时避免在无 inject 时访问
  // `ctx.agents` 抛「cannot get property without inject」把进程带崩。
  // agents 由 dsh-agent 在运行时注册，但本仓库的 ServiceMap 类型没有合并该服务名，
  // 所以这里用一次类型断言调用 inject；运行时行为与 ctx.inject(['agents']) 一致。
  const injectAgents = ctx.inject.bind(ctx) as (
    deps: string[],
    callback: (agentsCtx: Context) => void,
  ) => unknown
  const startQqBusiness = (agentsCtx: Context, businessAllowed: () => boolean,
    channel: QqChannelActivation): (() => Promise<void>) => {
    const qqConfig = config.qq!
    const selection = providerSwitch?.activation()
    if (!selection) throw new Error('QQ 接入端配置非法')
    const connectionProvider = selection.choice.provider
    const groupAvailable = runtime.db?.userVersion() === SCHEMA_VERSION
    const qqAdapter = createQqAdapter()
    let releaseAdapter: (() => void) | null = null
    let activeBridge: QqBridge | null = null
    // 使用产生这条日志的桥；旧桥退出时的异步回调不能借用接替者的身份。
    const logView = (): string | null => {
      if (!activeBridge || activeBridge !== qqBridge) return null
      try { return activeBridge.adminSnapshot().accountView ?? null } catch { return null }
    }
    groupRuntimeClosed = false
    const stop = async (): Promise<void> => {
      groupRuntimeClosed = true
      if (qqBridge === activeBridge) {
        qqLastDigestPlan.clear()
        qqBridge = null
      }
      replyOutboxStore = null
      qqSlangStore = null
      reminderTicker?.stop()
      reminderTicker = null
      releaseAdapter?.()
      readGroupMemoryTurn = null
      groupProof?.dispose()
      groupProof = null
      const exitingBridge = activeBridge ? channel.release(activeBridge) : undefined
      try {
        await groupStarting
        await groupScheduler?.stop()
      } finally {
        groupScheduler = null
        qqAdapter.dispose()
        await exitingBridge
      }
    }
    qqAccessIds = {
      owner: typeof qqConfig.allowFrom?.owner === 'string' ? qqConfig.allowFrom.owner : '',
      extra: Array.isArray(qqConfig.allowFrom?.extra) ? qqConfig.allowFrom.extra.map((id) => String(id)) : [],
      groups: Array.isArray((qqConfig.allowFrom as { groups?: string[] }).groups)
        ? (qqConfig.allowFrom as { groups?: string[] }).groups!.map((id: string) => String(id))
        : [],
    }
    // ── 群回复的 H-1 证明：生产装配（第 39 轮裁定 A）────────────────────
    // 过去 `createProductionGroupInputProof` 只有测试调用，线上恒为 GROUP_PROOF_UNAVAILABLE：
    // 群运行时读不到 `psycheGroupInputProof`，采集照常、回复静默不工作。
    // 这里把证明真正装起来，并在**首次**检查失败时留一条指名道姓的原因，
    // 而不是让「宿主没有这个能力」看起来像「没配路由」。
    // P4-B 不受影响：`reply.enabled` 仍由群策略单独决定，能力到位不会替谁打开回复。
    const servicedCtx = ctx as unknown as {
      get: (name: string, strict?: boolean) => unknown
      provide: (name: string, value: unknown) => unknown
    }
    const ensureGroupProof = (provider: string, model: string): void => {
      if (!groupAvailable || groupProof !== null) return
      // 宿主 `llm` 可能晚于本插件就绪：读不到就等真正要建群运行时再试，
      // 不能把「还没到时候」误报成「宿主没有这个能力」。
      const llm = servicedCtx.get('llm', true) ?? llmApi
      if (llm === null || llm === undefined) return
      try {
        groupProof = installProductionGroupInputProof({
          llm,
          provider,
          model,
          provide: (name, value) => servicedCtx.provide(name, value),
          onUnavailable: (code) => {
            if (groupProofCode === code) return
            groupProofCode = code
            logger.warn?.(`[psyche][group] ${code}`)
            qqLogs.push('warn', `群回复能力检查未通过：${code}`, new Date())
          },
        })
      } catch (error) {
        logger.warn?.(`[psyche][group] GROUP_PROOF_INSTALL_FAILED：${errorText(error)}`)
      }
    }
    try {
      releaseAdapter = hostChannels.register('qq-snowluma', qqAdapter.definition).dispose
      ensureGroupProof(qqConfig.provider, qqConfig.model)
      // QQ 会话统一落在「QQ 聊天」工作区：DSH 用 session header 的 cwd 分组，
      // 不传就落到 sessions/_no-cwd（界面上看不见工作区，也不好归档）。
      // 注意：DSH 会校验 cwd 目录必须真实存在，否则 turn 直接报
      // `working-directory: directory does not exist`，所以先建目录。
      // 路径必须是全限定的：宿主 `workspace/create` 会先 realpath，非绝对路径直接
      // 报 `Workspace path is not fully qualified`，工作区建不出来、会话就留在未分组。
      // 这里统一走 resolveQqWorkspaceCwd：配置 → 磁盘上已有 QQ 会话的 cwd → 宿主工作
      // 目录。中间的「已有会话目录」很关键——宿主按会话 header 的 cwd 归属工作区，历史
      // QQ 会话的 cwd 早就定死在当时解析出来的绝对路径（本机是 D:\project\psyche\QQ 聊天），
      // 而插件进程的工作目录在升级后变成了 %USERPROFILE%\.dsh\profiles\<profile>，
      // 只按 process.cwd() 推会把新旧会话劈成两组。
      const existingQqCwd = findExistingQqSessionCwd({
        sessionsDirs: defaultSessionsDirs(runtime.dataDir),
      })
      // UI-6c：管理页写的覆盖值优先（`stateDir/qq-control/workspace-dir.txt`），
      // 其次是宿主配置 `qq.cwd`，最后才按「已有 QQ 会话目录 → 进程 cwd」推。
      const workspaceStateDir = snowlumaStateDir()
      qqWorkspaceCwdOverride = workspaceStateDir === null ? '' : readQqWorkspaceDirFile(workspaceStateDir)
      const qqCwd = resolveQqWorkspaceCwd({
        configured: qqWorkspaceCwdOverride !== '' ? qqWorkspaceCwdOverride : qqConfig.cwd,
        existing: existingQqCwd,
        cwd: process.cwd(),
      })
      // 工作区卡要如实说这个目录是从配置里读的，还是按默认规则推出来的。
      qqWorkspaceCwd = qqCwd
      qqWorkspaceCwdSource = qqWorkspaceCwdOverride !== ''
        ? 'override'
        : qqConfig.cwd !== '' ? 'config' : 'default'
      mkdirSync(qqCwd, { recursive: true })
      let bridge:QqBridge
      // UI-4（v47）：对象级额度账本。启动时推进一次执行者代次，并回收上一代
      // 留下的 dispatching —— 只有「确认上一代已失效」的预占才会被判 unknown。
      // 时区只影响「每日」自然日窗口；A 批只开小时档，先给默认时区，B 批接配置。
      const qqQuota = runtime.db === null || runtime.db === undefined
        ? null
        : new QqQuotaLedger({ db: runtime.db, timeZone: QQ_QUOTA_TIME_ZONE, executorId: `bridge_${process.pid}` })
      qqSlangStore = runtime.db === null || runtime.db === undefined ? null : new QqSlangStore({ db: runtime.db })
      if (qqQuota !== null) {
        try {
          qqQuota.beginEpoch()
          const swept = qqQuota.recoverStaleDispatching()
          if (swept > 0) logger.warn?.(`[psyche][qq] 上一代执行者留下了 ${swept} 条未结算派发，已置 unknown 等裁决`)
          // 第 187 轮边界③：崩溃遗留的、从未派发的预占过了 TTL 就不再占额度（启动时先收一轮）。
          const expired = qqQuota.expireReserved()
          if (expired > 0) logger.info?.(`[psyche][qq] 回收了 ${expired} 条已过期的未派发预占`)
        } catch (error) {
          logger.warn?.(`[psyche][qq] 额度账本初始化失败：${String(error)}`)
        }
      }
      const ensureGroupRuntime=async(target:Core,isActive:()=>boolean):Promise<GroupScheduler|null>=>{
        if(!groupAvailable||!isActive()||groupRuntimeClosed)return null
        if(groupScheduler?.ready)return groupScheduler
        if(groupScheduler){await groupScheduler.stop();groupScheduler=null}
        // 启动时宿主的 `llm` 可能还没就绪，这里再试一次；没有能力时 `ensureGroupProof` 会留一条原因。
        ensureGroupProof(qqConfig.provider, qqConfig.model)
        groupStarting??=startQqGroupRuntime({
          // BL-04：群模拟会话必须先登记来历再建；登记成功的同时把它加进补采排除表，
          // 这样 GHOST / Recovery 不会把群会话当普通桌面会话扫。
          // BL-07-C：登记行带开会话成员的实际身份（成员号 + 聊天类型 + 群号），
          // 撤权后补挂时才复核得了；身份由 GroupHostTurns 从库里取，不看会话名。
          rememberSession:(sessionId,identity)=>{
            const ok=rememberQqGroupSession(snowlumaStateDir(),sessionId,identity)
            if(ok&&!qqCaptureExclusions.includes(sessionId))qqCaptureExclusions.push(sessionId)
            if(!ok)logger.warn?.(`[psyche][qq] 群会话来历登记失败（成员 ${identity.userId}），已拒绝创建：${sessionId}`)
            return ok
          },
          core:target,host:agentsCtx,bridge,groups:qqConfig.groups,provider:qqConfig.provider,model:qqConfig.model,cwd:qqCwd,
          active:()=>isActive()&&!groupRuntimeClosed&&qqToolGuardAvailable,
          registerMemoryTurn: (read) => { readGroupMemoryTurn = read },
          warn:(code)=>{if(code==='GROUP_PROOF_UNAVAILABLE'){if(groupProofWarned)return;groupProofWarned=true}logger.warn?.(`[psyche][group] ${code}`)},
          announce(snapshot){
            const b=snapshot.batch
            const identity=groupTriggerSenderIdentity(target,b.batch_id)
            if(!identity)throw new Error('GROUP_SENDER_BINDING_UNAVAILABLE')
            qqAdapter.announce(b.session_id,{kind:'group',stableUserId:identity.userId,externalRoomId:JSON.parse(b.policy_json).externalRoomId})
          },
          bound(sessionId,roomId){
            const binding=runtimeInputs.read(sessionId)
            return binding?.platform==='qq'&&binding.contactId===null&&!!target.db.get("SELECT 1 FROM rooms WHERE room_id=? AND platform='qq' AND external_room_id=?",[roomId,binding.groupId??''])
          },
          // UI-5（第 223 轮①）：群回复的模型输入在这里注入「本登录账号 + 本群」的黑话。
          // 只认这一批自己的账号：登录账号换了、房间查不到群号，都按零注入走。
          modelText:(text,snapshot)=>{
            const account=bridge.adminSnapshot().selfId
            if(!account||groupHash(account)!==snapshot.batch.account_key)return text
            const room=target.db.get<{external_room_id:string|null}>('SELECT external_room_id FROM rooms WHERE room_id=?',[snapshot.batch.room_id])
            const groupId=typeof room?.external_room_id==='string'&&room.external_room_id!==''?room.external_room_id:null
            if(groupId===null)return text
            return bridge.slangModelText({kind:'group',groupId},text,{
              remainingChars:slangBudgetStore?.remaining(snapshot.batch.session_id)?.chars??null,
              remainingTokens:slangBudgetStore?.remaining(snapshot.batch.session_id)?.tokens??null,
            })
          },
          forget(sessionId){qqAdapter.forget(sessionId);runtimeInputs.clear(sessionId)},
        }).then(async scheduler=>{
          if(!isActive()||groupRuntimeClosed){await scheduler?.stop();return null}
          groupScheduler=scheduler;return scheduler
        }).catch((error)=>{const code=error instanceof Error&&/^GROUP_[A-Z_]+$/.test(error.message)?error.message:'GROUP_START_UNAVAILABLE';logger.warn?.(`[psyche][group] ${code}`);return null}).finally(()=>{groupStarting=null})
        return groupStarting
      }
      bridge = channel.open(
        {
          enabled: true,
          connectionProvider,
          expectedAccountId: selection.choice.account,
          verifiedConnectionScopedAcks: connectionProvider === 'snowluma' && qqConfig.verifiedConnectionScopedAcks === true &&
            selection.choice.wsUrl !== '' && selection.choice.token !== '' &&
            selection.choice.wsUrl === qqConfig.wsUrl && selection.choice.token === qqConfig.accessToken &&
            selection.choice.account !== '' && selection.choice.account === qqConfig.expectedAccountId,
          wsUrl: selection.choice.wsUrl,
          accessToken: selection.choice.token,
          snowlumaHome: qqConfig.snowlumaHome,
          provider: qqConfig.provider,
          model: qqConfig.model,
          cwd: qqCwd,
          reconnectMs: qqConfig.reconnectMs,
          maxText: qqConfig.maxText,
          groups: qqConfig.groups,
          accountScopedGroups: groupAvailable,
          contacts: qqConfig.contacts,
          replyOutbox: qqConfig.replyOutbox,
          resolveContactId: async (stableUserId) => {
            try {
              return (await core()).findContactId('qq', stableUserId)
            } catch {
              return null
            }
          },
          allowFrom: qqConfig.allowFrom,
          unknownPolicy: qqConfig.unknownPolicy,
          rejectCooldownMs: qqConfig.rejectCooldownMs,
          rejectGlobalLimit: qqConfig.rejectGlobalLimit,
          rejectGlobalWindowMs: qqConfig.rejectGlobalWindowMs,
          slangBudgetChars: qqConfig.slangBudgetChars,
          // 配置是字符串（schemastery 这里只有 string）；认不出的值一律当「没核验」。
          slangTokenizer: qqConfig.slangTokenizer === 'byte-bpe' ? 'byte-bpe' : 'unknown',
          slangTokenizerProvider: qqConfig.slangTokenizerProvider,
          slangTokenizerModel: qqConfig.slangTokenizerModel,
        },
        provideQqBridgePorts({
          host: agentsCtx as unknown as import('./lib/qq-bridge.js').QqBridgeHost,
          businessAllowed,
          historyAvailable: () => typeof sessionQueryApi?.readSession === 'function',
          ...(qqConfig.privateVoiceRecognition === true ? { voiceInput: createQqVoiceInput(ecosystem) } : {}),
          ...(qqConfig.privateVoiceReplies === true ? { voiceOutput: createLocalVoiceOutput(ecosystem, voiceProfiles) } : {}),
          ...(qqConfig.groupVoiceRecognition === true ? { groupVoiceInput: { ...createQqVoiceInput(ecosystem),
            async eligible(input, current) {
              if (!groupAvailable || groupRuntimeClosed || !current()) return false
              const database = await core()
              return current() && !groupRuntimeClosed && database.groupVoiceCaptureEligible(input)
            },
          } } : {}),
          trafficAllowed: () => providerSwitch?.trafficAllowed === true,
          onAccountReady(accountId) {
            const accountView = bridge.adminSnapshot().accountView
            if (selection.attempt && providerSwitch?.trafficAllowed !== true) {
              providerSwitch?.verified(selection.attempt, accountId, {
                current: () => qqBridge === bridge && businessAllowed() && bridge.recheckConfigNow(true) &&
                  bridge.verifiedAccount() === accountId && bridge.adminSnapshot().accountView === accountView,
                resume() {
                  startQqWorkers()
                  resumeQqAccount(accountId, accountView)
                },
              })
              return
            }
            resumeQqAccount(accountId, accountView)
          },
          adapter: {
            announce(sessionId, claim) { if (businessAllowed()) qqAdapter.announce(sessionId, claim) },
            forget(sessionId) {
              qqAdapter.forget(sessionId)
              runtimeInputs.clear(sessionId)
              agentLifecycle.end(sessionId)
            },
            size: () => qqAdapter.size(),
          },
          // 消息投递前确认 Host 已完成身份绑定，避免 Capture 先于绑定写 null。
          isSessionBound: (sessionId) => runtimeInputs.read(sessionId) !== null,
          // 被归档的会话在 Host 的 `agent/pre-step` 直接被拒，桥接这边只会看到
          // 「投递成功」然后永远等不到回复。走 Host 的正式接口恢复，不直接改存储文件。
          unarchiveSession: async (sessionId) => {
            const api = workspaceApi
            if (api?.unarchiveSession === undefined) return
            await api.unarchiveSession({ sessionId })
          },
          // 让 QQ 会话落在「QQ 聊天」工作区：只写 meta.cwd 会掉进「未分组」。
          ensureSessionWorkspace: async (sessionId) => {
            await ensureQqWorkspace(sessionId, qqCwd)
          },
          // 全新 QQ 会话的生产创建路径：workspace/create + session/create 按固定 id 建，
          // 宿主当场发布活 Agent 并把它登记进工作区（真机实测），不再出现账外会话。
          createSessionThroughControllers: (sessionId, isCurrent) => createQqSession(sessionId, qqCwd, () => {
            if (!isCurrent()) throw new Error('QQ 会话授权已变化')
          }),
          ingestGroupMessage: async (input, isActive) => {
            if (!groupAvailable) return null
            const target = await core()
            if(!isActive()||groupRuntimeClosed)return null
            if(input.policy?.reply.enabled)await ensureGroupRuntime(target,isActive)
            if(!isActive()||groupRuntimeClosed)return null
            const result=await target.ingestGroupMessage({...input,schedulingReady:groupScheduler?.ready===true}, () => {
              if (!isActive() || groupRuntimeClosed) throw new Error('QQ_GROUP_ACCESS_EXPIRED')
            })
            // C2-2D 第 5 片（评审第 37 轮）：群采集成功后的生产规划入口。
            // 闸门顺序与理由见 `src/lib/group-digest-entry.ts`；这里只负责转发，
            // 异常一律吞掉——规划永远不改采集结果，也不影响群回复调度。
            if(isActive()&&!groupRuntimeClosed)runGroupDigestEntry({
              replayed:result.replayed,
              sourceId:result.sourceId,
              selfId:input.selfId,
              groupId:input.externalRoomId,
              eventAt:typeof input.eventAt==='string'?input.eventAt:null,
              groupAllowed:qqBridge?.isGroupAllowed(input.externalRoomId)===true,
              routeAvailable:(sessionRef)=>resolveDigestRoute(sessionRef)!==null,
            },{
              db:runtime.db as never,
              routeAvailable:(sessionRef)=>resolveDigestRoute(sessionRef)!==null,
              plan:(sessionRef,eventAt)=>{planDigestFromIngest?.(sessionRef,eventAt)},
              log:logger,
            })
            if(!result.replayed&&groupScheduler?.active&&isActive())try{await groupScheduler.notify(result.roomId)}catch{logger.warn?.('[psyche][group] GROUP_PUMP_FAILED')}
            return result
          },
          onGroupConnectionGap:()=>groupScheduler?.noteInboundGap(),
          // 第二批（GPT 第 2 轮裁定 a）：时段外的独立私聊采集。只写 Source + Event，
          // 不建回复轮、不排队、不发送——「时段外不进记忆」是不允许的。
          ingestPrivateMessage: async (input, isCurrent) => {
            const target = await core()
            if (!isCurrent() || !input.accountId) return null
            const sessionRef = qqSessionIdFor({ kind: 'private', userId: input.stableUserId }, input.accountId)
            const result = await target.ingestPrivateMessage({ ...input, sessionRef }, () => {
              if (!isCurrent()) throw new Error('QQ_PRIVATE_ACCESS_EXPIRED')
            })
            // C2-2D D3（第 17 轮 A）：QQ 私聊不经过 CaptureHost 的 sink，原先永远不会触发
            // 摘要规划。这里在「采集已成功提交、且不是重放」之后补一次触发：
            // - 会话用账号化 id（与投影/词库同一口径），没有可信账号就不规划；
            // - 事件时间只认入站自带的 at，缺失就交给规划器按 event-time-unknown 失败关闭，
            //   绝不拿接收时间或写库时间补；
            // - 规划失败只记日志，不改采集结果，也不影响 QQ 投递。
            if (!result.replayed && isCurrent()) {
              try {
                const eventAt = typeof input.eventAt === 'string' && input.eventAt.trim() !== '' ? input.eventAt.trim() : null
                planDigestFromIngest?.(sessionRef, eventAt)
              } catch (error) {
                logger.warn?.(
                  `[psyche][qq] 私聊采集已提交，但摘要规划入口异常（不影响采集）：${error instanceof Error ? error.message : String(error)}`,
                )
              }
            }
            return { sourceId: result.sourceId, eventId: result.eventId, replayed: result.replayed }
          },
          // 采集开关跟着宿主走：关掉自动采集时，时段外这条独立路径也不许写记忆。
          captureEnabled: cfg.capture?.enabled === true,
          toolGuardAvailable: () => qqToolGuardAvailable,
          // UI-4（v47）：对象级额度的预占账本。null 时退回进程内限流（重启清零）。
          quota: qqQuota,
          slang: qqSlangStore,
          // UI-5（第 223 轮③）：私聊入站注入时同样服从投影的剩余预算。
          slangRemainingChars: (sessionId) => slangBudgetStore?.remaining(sessionId ?? null)?.chars ?? null,
          slangRemainingTokens: (sessionId) => slangBudgetStore?.remaining(sessionId ?? null)?.tokens ?? null,
          // 迁移 36：授权代次的策略侧持久化。不注入的话重启后代次归零，而任务行
          // 上的 access_epoch 还停在旧值，所有在途回复都会被判 access-superseded——
          // 库不可用时让桥暂停相关业务，恢复读取后再按持久化的代次继续。
          accessEpochStore: {
            load: () => {
              const db = runtime.db
              if (db === null) throw new Error('QQ_EPOCH_STORE_UNAVAILABLE')
              return loadAccessEpochs(db as unknown as Parameters<typeof loadAccessEpochs>[0], 'main')
            },
            save: (epochs) => {
              const db = runtime.db
              if (db === null) throw new Error('QQ_EPOCH_STORE_UNAVAILABLE')
              saveAccessEpochs({
                db: db as unknown as Parameters<typeof saveAccessEpochs>[0]['db'],
                personaId: 'main',
                epochs,
                now: new Date().toISOString(),
              })
            },
            // 迁移 37 两阶段提交：先把「打算涨到几代」落盘，再改名单，最后提交并清标记。
            // 这样做是为了覆盖「撤销 → 重新授权 → 代次写失败 → 重启」这个组合：
            // 只看覆盖文件会以为是新名单、只看库会看到旧代次，两者拼起来正好把旧任务放回来。
            begin: (targets) => {
              const db = runtime.db
              if (db === null) throw new Error('数据库不可用，无法记录待完成的授权变更')
              beginAccessEpochChange({
                db: db as unknown as Parameters<typeof beginAccessEpochChange>[0]['db'],
                personaId: 'main',
                targets,
                now: new Date().toISOString(),
              })
            },
            commit: (epochs) => {
              const db = runtime.db
              if (db === null) throw new Error('数据库不可用，无法提交授权代次')
              commitAccessEpochChange({
                db: db as unknown as Parameters<typeof commitAccessEpochChange>[0]['db'],
                personaId: 'main',
                epochs,
                now: new Date().toISOString(),
              })
            },
            loadPending: () => {
              const db = runtime.db
              if (db === null) throw new Error('QQ_EPOCH_STORE_UNAVAILABLE')
              return loadPendingEpochs(db as unknown as Parameters<typeof loadPendingEpochs>[0], 'main')
            },
          },
          // BL-07-C：撤权后把对象记进「待复查会话」清单。宿主没有 removeSession /
          // archiveSession（第 135/8 轮确认），插件摘不掉会话，只能记账供人工复查；
          // 记不上只影响提示，不影响权限判定。
          onAccessRevoked: (peers) => {
            const dir = snowlumaStateDir()
            const at = new Date().toISOString()
            for (const peer of peers) {
              const id = peer.key.includes(':') ? peer.key.slice(peer.key.indexOf(':') + 1) : peer.key
              // 幂等：同一对象重复撤权只留一条；写失败必须留下可见诊断，不能只 return false。
              queueSessionCleanup(
                dir,
                { target: id, kind: peer.kind, reason: 'access-revoked', at },
                (message) => logger.warn?.(`[psyche][qq] ${message}`),
              )
            }
          },
          // 第 138 轮 2：重新授权**实际生效**后结清对应记录（不是等下次补挂放行）。
          // 只结清这一层的「按对象」记录；归属不明的（origin-* / group-revoked 里
          // 拿不到成员号的那批）没有可结清的键，只能人工处理。
          onAccessRestored: (peers) => {
            const dir = snowlumaStateDir()
            const targets: Array<{ target: string; kind: 'private' | 'group' }> = []
            for (const peer of peers) {
              const id = peer.key.includes(':') ? peer.key.slice(peer.key.indexOf(':') + 1) : peer.key
              targets.push({ target: id, kind: peer.kind })
            }
            clearSessionCleanup(dir, targets, (message) => logger.warn?.(`[psyche][qq] ${message}`))
          },
          // 显式注入定时器：桥内部创建发送超时计时器后需要能清理，
          // 否则每次成功发送都会在 10 秒后多打一条「回复发送超时」的误报。
          setTimeout: (fn, ms) => setTimeout(fn, ms),
          clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
          logger: {
            // 同时进内存 ring buffer 与 stdout：管理页只能看最近 200 条，stdout 保留排障可见性。
            info: (message, detail) => {
              const line = formatQqLogLine(message, detail)
              qqLogs.push('info', line, new Date(), logExtraFromDetail(detail), logView())
              console.warn(line)
            },
            warn: (message, detail) => {
              const line = formatQqLogLine(message, detail)
              qqLogs.push('warn', line, new Date(), logExtraFromDetail(detail), logView())
              console.warn(line)
            },
            error: (message, detail) => {
              const line = formatQqLogLine(message, detail)
              qqLogs.push('error', line, new Date(), logExtraFromDetail(detail), logView())
              console.warn(line)
            },
          },
        }),
      )
      activeBridge = bridge
      // UI-6c 第 ② 项：句柄绑定「可信登录账号」，账号从桥的实时快照读。
      // P4-C-0：把桥包装成 ChatTransport；助手回复走 Transport，准入仍由桥处理。
      bridge.attachTransport(
        createQqTransport({
          sendText: (target, text, replyToMessageId, isActive, preferVoice) => bridge.sendOutgoingText(target, text, { replyToMessageId, isActive, preferVoice }),
          status: () => bridge.transportStatus(),
          capabilities: () => transportCapabilities(bridge.capabilities()),
          waitConnected: (timeoutMs) => bridge.transportWaitConnected(timeoutMs),
        }, { id: bridge.configuredTransportId() }),
      )
      // Q1：应用插件覆盖层（如果有），让第一次连上就用有效名单而不是宿主旧值。
      // 第 57 轮 P1-D：覆盖文件坏了**不再**退回宿主配置继续发——整份校验失败就无法可靠
      // 识别哪些对象原本被暂停，退回旧名单等于让主人设的暂停悄悄失效。改为把桥标记成
      // 「配置不可信」：入站不回复、出站返回 config-corrupt、队列保持等待，直到文件被还原。
      // 这里不 await 解析数据目录：能走到这一步说明 boot 已经把它解析好了。
      overlayWiring.load()

      // 配置可信性检查入口：桥内节流 1 秒，每次入站/出站都试一次，所以
      // ①文件还原后无需重启；②文件在运行中被改坏也能立刻发现（不等重启）。
      bridge.setConfigRecheck(() => overlayWiring.recheck())
      qqBridge = bridge
      qqStartError = null
      const startQqWorkers = (): void => {
        // P4-B-4-2b：默认关闭；开启时由 Outbox Worker 独占私聊回复发送。
        if (qqConfig.replyOutbox.enabled) {
          void core().then((target) => {
            if (qqBridge !== bridge || !businessAllowed()) return
            const store = new QqReplyOutboxStore({
              db: target.db,
              ownerId: 'main',
              // P1-B：提醒行撞上安静时段要延后而不是取消。普通对话回复不走这里。
              // P1-D 第 20 轮：这里同时充当「发送前重读配置」的触发点——Worker 领取时读的是
              // 排队前的缓存结论，文件可能在那之后被改坏。重读一次，坏了就退化成暂停。
              nextAllowedAt: (row, now) => {
                overlayWiring.recheck()
                const current = qqBridge
                if (current === null) return null
                current.recheckConfigNow()
                const at = current.nextPrivateSendAt(row.stableUserId, new Date(now))
                if (at === null) return null
                // 规则暂停 / 八天内无窗口 / 配置不可信：用远未来占位，行停在等待态而不是被判死。
                return at === 'paused' ? NO_REPLY_WINDOW_AT : at.toISOString()
              },
            })
            replyOutboxStore = store
            bridge.attachReplyOutbox(store, { enabled: true })
          }).catch(() => logger.warn?.('[psyche][qq] replyOutbox 初始化失败，助手回复将由 Worker 之外路径兜底'))
        }
        // 提醒派发：桥接就绪后才开始扫——扫出来的行要立刻能进 QQ 队列，
        // 所以 transportId 必须已经存在，否则那一轮只会空转到下一分钟。
        void core()
          .then((target) => {
            if (qqBridge !== bridge || !businessAllowed()) return
            const delivery = createReminderDelivery({
              db: target.db as never,
              personaId: 'main',
              ownerId: 'main',
              bridge: () => {
                const current = qqBridge
                if (current === null) return null
                // 桥接没连上时 transportId 为空，delivery 自己会跳过整轮；这里只做类型上的收窄。
                return current
              },
              enqueue: (input) => enqueueReminderReply(input as never),
              // BL-06：到期提醒入队前再判一次运行时权限（拉黑期间不得把提醒塞进队列）。
              isAllowed: (stableUserId: string) => qqBridge?.isUserAllowed(stableUserId) === true,
            })
            reminderTicker?.stop()
            reminderTicker = new ReminderTicker({
              tick: delivery.tick,
              onError: (error) => logger.warn?.(`[psyche][reminder] 扫描失败：${errorText(error)}`),
            })
            reminderTicker.start()
          })
          .catch(() => logger.warn?.('[psyche][reminder] 派发器初始化失败，到点提醒不会自动送出'))
        // Recovery is independent of a new message; no previous submitted Turn/intent is resent.
        void core().then(target=>ensureGroupRuntime(target,()=>businessAllowed()&&!groupRuntimeClosed&&qqBridge===bridge)).catch(()=>logger.warn?.('[psyche][group] GROUP_START_UNAVAILABLE'))
      }
      const resumeQqAccount = (accountId: string, accountView: string): void => {
        const current = () => qqBridge === bridge && businessAllowed() && bridge.accessAccount() === accountId &&
          bridge.adminSnapshot().accountView === accountView
        void core().then(async (target) => {
          if (!current()) return
          resumeDigestOnStartup({
            db: target.db as never,
            log: (line) => logger.info?.(line),
            allowBinding: (binding) => current() && binding.platform === 'qq' &&
              authorizeDigestBinding(target.db, binding.bindingId, binding.sessionRef) && groupResumeScopeAllows({
                sessionRef: binding.sessionRef,
                currentAccount: accountId,
                groupAllowed: (groupId) => bridge.isGroupAllowed(groupId),
                routeAvailable: (sessionRef) => resolveDigestRoute(sessionRef) !== null,
              }),
          })
          const rows = target.db.all<{ session_ref: string }>(
            'SELECT DISTINCT session_ref FROM sources WHERE session_ref LIKE ? OR session_ref LIKE ?',
            [`qq-private-${accountId}-%`, `qq-group-${accountId}-%`],
          )
          for (const row of rows) {
            if (!current()) return
            const peer = qqTargetOf(row.session_ref)
            if (!peer || bridge.accessProof(peer) === null) continue
            await ensureQqWorkspace(row.session_ref, qqCwd, () => {
              if (!current() || bridge.accessProof(peer) === null) throw new Error('QQ 工作区访问已失效')
            })
          }
        }).catch((error) => {
          logger.warn?.(`[psyche][qq] 恢复已核验账号的摘要或工作区失败：${errorText(error)}`)
        })
      }
      bridge.start()
      if (selection.attempt === null) startQqWorkers()
      return stop
    } catch (error) {
      const message = errorText(error)
      if (qqStartError !== message) {
        logger.warn?.(`[psyche] QQ 通道启动失败：${message}`)
        qqStartError = message
        bridgeFailedEpoch += 1
      }
      void stop().catch(() => logger.warn?.('[psyche][qq] 启动失败后的清理未完成'))
      throw error
    }
  }
  injectAgents(['agents'], (agentsCtx) => {
    const registry = (agentsCtx as unknown as { agents?: DigestAgentLookup & NonNullable<typeof personaAgents> }).agents
    digestAgents = registry ?? null
    personaAgents = typeof registry?.create === 'function' ? registry : null
    agentsCtx.effect(() => async () => {
      if (personaAgents === registry) { personaAgents = null; await personaTurns.dispose() }
      if (digestAgents === registry) digestAgents = null
    }, 'dsh-psyche.persona-agent-provider()')
    if (!config.qq?.enabled || cfg.enabled === false) return
    const activate: StartQq = (isCurrent, channel) => startQqBusiness(agentsCtx, isCurrent, channel)
    activateQq = activate
    refreshQq()
    agentsCtx.effect(() => {
      const watch = setInterval(refreshQq, 1000)
      watch.unref()
      return () => {
        clearInterval(watch)
        if (activateQq === activate) activateQq = null
        refreshQq()
      }
    }, 'dsh-psyche.qq-persona-gate()')
  })
  ctx.effect(() => {
    registerHostDesktopAdapter()
    const onCreated = ctx.on('agent/created', (payload: unknown) => {
      const sessionId = sessionIdOf(payload)
      if (sessionId === null) return
      hostDoctor.agentCreated(sessionId)
      const agent = (payload as { agent?: object })?.agent
      if (agent) desktopPolicy.present(agent)
      if (sessionId.startsWith(PERSONA_SESSION_PREFIX)) return
      // R6-4A：每个 Agent 生命周期一个代际。异步解析结束前必须复核代际仍然有效，
      // 否则 disposed 之后迟到的解析会把刚清掉的绑定重新写回来。
      const generation = agentLifecycle.begin(sessionId)
      // 不阻塞宿主创建 Agent：绑定在后台完成；首个请求若还没绑上，
      // pre-step 会按「无可信身份」只召回全局（fail closed）。
      void (async () => {
        const instance = await core()
        const db = runtime.db
        if (db === null) return
        const binding = await hostChannels.resolve(
          {
            db,
            store: runtimeInputs,
            lifecycle: agentLifecycle,
            resolveContact: async (input) => {
              const resolved = await instance.resolveContact(input)
              return { contactId: resolved.contactId }
            },
          },
          {
            agentId: sessionId,
            sessionId,
            generation,
            // QQ 会话 id 由 QQ 桥约定（qq-private-* / qq-group-*）。只有 Host 认识这个前缀，
            // Adapter 自己不能指定 platformHint；其他会话仍由 desktop Adapter 认领。
            platformHint: sessionId.startsWith('qq-') ? 'qq' : undefined,
          },
        )
        if (binding === null) return
        logger.debug?.(binding.surface==='group'?'[psyche] runtime binding: platform=qq surface=group bound=true':
          `[psyche] runtime binding: session=${binding.sessionId} platform=${binding.platform} surface=${binding.surface} contact=${binding.contactId ?? '-'} room=${binding.roomId ?? '-'}`)
      })().catch((error: unknown) => {
        logger.warn?.(`[psyche] 会话 ${sessionId} 身份绑定失败，本轮只召回全局：${String(error)}`)
      })
    })
    const onDisposed = ctx.on('agent/disposed', (payload: unknown) => {
      const agent = (payload as { agent?: object })?.agent
      if (agent) desktopPolicy.release(agent)
      const sessionId = sessionIdOf(payload)
      if (sessionId === null) return
      hostDoctor.agentDisposed(sessionId)
      // 先让代际失效，再清理绑定——顺序不能反：先 clean 再失效，
      // 中间窗口里迟到的解析仍可能写回来。
      agentLifecycle.end(sessionId)
      runtimeInputs.clear(sessionId)
      moodTurns.dropSession(sessionId)
    })
    return () => {
      onCreated?.()
      onDisposed?.()
      desktopPolicy.dispose()
    }
  }, 'dsh-psyche.runtime-bindings()')

  // 工具可能在 boot 完成前被调用：这里的每个方法都先等 ready 再转发。
  // 注意 propose 不能走 ctx.psyche 服务——它要拿到 Core 的写路径与 E_PARTITION 校验，
  // 而 growth 分区在 Core 里被显式拒绝，别在这里做「顺手放行」。
  const channelAccessOptions: Omit<Parameters<typeof createMemoryAccessResolver>[0], 'enabled'> = {
    read: (agent) => runtimeInputs.readForAgent(agent),
    bridge: () => qqBridge,
    active: runtimeCurrent,
    groupTurn: (agent, target) => readGroupMemoryTurn?.(agent, agent.id ?? agent.session?.id ?? '', target.groupId) ?? null,
  }
  const resolveMemoryAccess = createMemoryAccessResolver({ ...channelAccessOptions,
    enabled: () => qqToolGuardAvailable && qqApplyFailedReason === null })
  const resolveQqUsageAccess = createMemoryAccessResolver({ ...channelAccessOptions,
    enabled: () => qqApplyFailedReason === null })
  const tools = buildTools(
    {
      ...createMemoryToolCore(() => runtime.core),
      clash: async (args) => (await core()).clash(args),
      revise: async (args) => (await core()).revise(args),
      review: async (args) => (await core()).review(args),
      forget: async (args) => (await core()).forget(args),
      propose: async (args) => (await core()).propose(args),
      stances: async (args) => (await core()).stances(args),
      getState: async () => (await core()).getState(),
      getRelationship: async (id) => (await core()).getRelationship(id),
      context: async () => (await core()).context(),
      // G5 提醒：三件事都要求接收者身份，缺了直接拒绝（不兜底记到 Owner 名下）。
      createReminder: async (input) => {
        const db = runtime.db
        if (!db) return { ok: false, status: 'no-receiver', reason: '记忆库还没准备好' }
        if (!input.receiver) return { ok: false, status: 'no-receiver', reason: '这个会话没有可归属的接收者' }
        const result = createReminder({
          db: db as never,
          personaId: 'main',
          receiver: input.receiver,
          dueAt: input.dueAt,
          timezone: input.timezone,
          text: input.text,
          requestId: input.requestId,
          now: input.now,
        })
        return { ok: result.status === 'created' || result.status === 'replayed', status: result.status, reminder: result.reminder ? reminderView(result.reminder) : undefined, reason: result.reason }
      },
      listReminders: async (limit, receiver) => {
        const db = runtime.db
        if (!db || !receiver) return { ok: true, items: [], total: 0 }
        const rows = listReminders({ db: db as never, personaId: 'main', receiver, limit })
        return { ok: true, items: rows.map(reminderView), total: rows.length }
      },
      cancelReminder: async (reminderId, now, receiver) => {
        const db = runtime.db
        if (!db || !receiver) return { ok: false, status: 'no-permission' }
        const result = cancelReminder({ db: db as never, personaId: 'main', reminderId, receiver, now })
        return { ok: result.status === 'cancelled' || result.status === 'replayed', status: result.status, reminder: result.reminder ? reminderView(result.reminder) : undefined }
      },
      /**
       * P1-C：`unknown` 的人工出口。只有 Owner（本机 `ownerId === 'main'`）能裁决，
       * 且必须能拿到这条提醒（接收者身份与归属都核对）——普通联系人即使是接收人也不行。
       */
      resolveReminderDelivery: async ({ reminderId, verdict, receiver, now }) => {
        const db = runtime.db
        if (!db || !receiver) return { ok: false, status: 'no-permission' as const }
        const store = replyOutboxStore
        // 归属核对：提醒必须挂在当前会话的接收者上，否则连裁决入口都不给。
        const owned =
          store !== null &&
          listReminders({ db: db as never, personaId: 'main', receiver, limit: 50 }).some(
            (row) => row.reminder_id === reminderId,
          )
        return resolveReminderDeliveryByFacade({
          reminderId,
          verdict,
          now,
          deps: {
            // 第 16 轮第 3 条：身份看渠道，不看「这条提醒在不在你能看见的列表里」——
            // 普通联系人本来就是接收人。未启用队列时 store 为 null，门面返回 unavailable。
            isOwner: isOwnerReminderScope(db as never, receiver),
            owned,
            store: store as never,
            ownerId: 'main',
          },
        })
      },
      // 人格成长：确认是这条候选进入投影的唯一入口。没有这两个方法，
      // 候选会永远停在 proposed，`readConfirmedGrowthChanges` 读到的永远是空。
      growthCandidates: async (limit) => {
        const db = runtime.db
        if (!db) return { ok: true, total: 0, items: [] }
        const rows = listGrowthCandidates(db as never, { status: 'proposed', limit: limit ?? 5 })
        const items = rows.slice(0, 10).map((row) => ({
          candidateId: row.candidateId,
          type: row.type,
          statement: row.statement,
          independentCount: row.independentCount,
          hash: growthCandidateContentHash(db as never, row.candidateId).hash,
        }))
        return { ok: true, total: items.length, items }
      },
      growthDecide: async (candidateId, decision, hash) => {
        const db = runtime.db
        if (!db) return { ok: false, decision: 'confirm', candidateId, idempotent: false }
        const normalized = decision === 'confirm' || decision === 'reject' || decision === 'withdraw' ? decision : 'reject'
        const result = decideGrowthCandidate(db as never, {
          candidateId,
          decision: normalized,
          decidedBy: 'user',
          expectedHash: hash,
        })
        return { ok: true, decision: result.decision, candidateId: result.candidateId, idempotent: result.idempotent }
      },
    },
    {
      memoryAccess: resolveMemoryAccess,
      // Tool history lacks a revision manifest. Keep memory text in the
      // Owner panel until the host can bind tool results to transport attempts.
      localMemoryOnly: true,
      qqRememberEvidence: createQqRememberEvidence(() => runtime.core),
      // G5：提醒的接收者。QQ 会话按联系人，桌面会话按会话标识；
      // 两者都取不到就返回 null，工具层会拒绝登记——宁可让模型说「记不了」，
      // 也不要落一条没人认领的提醒。
      reminderScope: (exec) => {
        const agent = (exec as { agent?: { id?: string; session?: { id?: string } } } | undefined)?.agent
        const sessionId = agent?.session?.id ?? null
        const input = runtimeInputs.readForAgent(agent ?? null)
        const platform = (input?.platform ?? '').toLowerCase()
        const contactId = input?.contactId ?? null
        if (platform === 'qq') {
          return contactId && sessionId ? { channel: 'qq' as const, contactId, sessionRef: sessionId } : null
        }
        return sessionId ? { channel: 'desktop' as const, sessionRef: sessionId } : null
      },
    },
  )

  const canUseQqToolCapability = (agent: QqToolExecutionView['agent'], capability: QqToolCapability): boolean => {
    const binding = runtimeInputs.readForAgent(agent)
    const target = binding?.platform === 'qq' ? qqTargetOf(binding.sessionId) : null
    const bridge = qqBridge
    return target !== null && bridge !== null && bridge.accessProof(target) !== null &&
      bridge.capabilities()[capability].effective === 'available'
  }
  function continuationAccess(sessionId: string, ownerId: string): ContinuationAccess | null {
    const agent = digestAgents?.get?.(sessionId)
    const identity = agent && desktopBinding(agent, sessionId)
    const init = runtime.personaInit
    if (!identity || !runtimeCurrent() || runtime.core?.writesFrozen !== false ||
        init?.state !== 'locked' || !init.hashMatches || init.claim !== null || !init.identityHash) return null
    return {
      sessionId, ownerId, now: Date.now(), personaHash: init.identityHash,
      latestUserSource: captureHost.latestUser(agent?.session)?.sourceId,
      stableUserId: identity.stableUserId, contactId: identity.contactId,
      projectCurrent: branch => {
        const grant = projectMemory.prepare(sessionId, branch)
        return !!grant && projectMemory.current(grant)
      },
    }
  }

  function saveDesktopProgress(session: unknown, event: SessionEventLike, expectedRevision?: string, receiptOnly = false) {
    if (!runtimeCurrent() || !runtime.db || !ecosystemOwner.principalId) return
    try {
      const id = (session as SessionLike)?.id
      if (!id || digestAgents?.get?.(id)?.session !== session) return
      const access = continuationAccess(id, ecosystemOwner.principalId)
      if (!access) return
      const result = observeContinuation(runtime.db, access, event, expectedRevision, receiptOnly)
      if (result && 'pendingRevision' in result) {
        const user = captureHost.latestUser(session)
        if (!user) return
        // Coalesce pressure, tool and turn events, rechecking the live session
        // and policy revision after capture. Never replay the tool event.
        user.afterCommit = () => {
          if (captureHost.latestUser(session) === user) {
            saveDesktopProgress(session, { type: 'pressure' }, result.pendingRevision)
          }
        }
      }
    } catch (error) {
      // A missing, private or expired reference cannot interrupt normal chat.
      if (error instanceof Error && error.message === 'E_CONTINUATION_INCOMPLETE') {
        logger.warn?.('[psyche][context] 原消息可能已截断，请在原会话重新写明目标和限制后再保存进度')
      } else if (!(error instanceof Error && error.message === 'E_CONTINUATION_UNAVAILABLE')) {
        logger.warn?.('[psyche][context] 无法保存接续状态，请在原会话核对进度和操作结果')
      }
    }
  }

  function desktopBinding(agent: object, id: unknown) {
    const identity = runtimeInputs.readForAgent(agent)
    if (!ecosystemReady() || identity?.sessionId !== id || identity?.platform !== 'desktop' ||
        identity.groupId || identity.sessionId.startsWith(PERSONA_SESSION_PREFIX) ||
        delegationOfAgent(agent) !== false || resolveMemoryAccess({ agent })?.kind !== 'personal') return null
    return identity
  }
  ctx.effect(() => ctx.on('tools/execute', (call: unknown, next: unknown) =>
    desktopPolicy.dispatch(call as Parameters<typeof desktopPolicy.dispatch>[0], next as () => Promise<unknown>)),
    'dsh-psyche.observation-source()')
  ctx.effect(() => ctx.on('tools/result', (call: unknown, result: unknown) => {
    if (result && typeof result === 'object') desktopPolicy.observe(call as Parameters<typeof desktopPolicy.observe>[0], result)
  }), 'dsh-psyche.desktop-region()')
  ctx.effect(() => installDesktopControlGuard(ctx.tools, active => { desktopGuard = active }, desktopPolicy),
    'dsh-psyche.desktop-control-guard()')
  ctx.effect(() => installQqToolGuard(ctx.tools, logger, (available) => {
    qqToolGuardAvailable = available
    refreshQq()
  }, (agent) => runtimeInputs.readForAgent(agent)?.platform === 'qq', canUseQqToolCapability))

  ctx.effect(() => {
    const presentation = new QqToolPresentation(ctx.tools)
    let disposed = false
    let refreshQueued = false
    const present = (agent: QqPresentationAgent): void => {
      try { presentation.update(agent, capability => canUseQqToolCapability(agent, capability)) }
      catch { logger.warn?.('[psyche][qq] 当前会话工具呈现过滤无法安装，执行仍由守卫复核') }
    }
    const denyWithoutGuard = async function (
      this: { id?: string },
      payload: { agent?: { id?: string; session?: { id?: string } } },
      next: () => Promise<unknown>,
    ) {
      const agent = payload.agent ?? this
      const isQq = isQqSessionId(agent.id) || isQqSessionId(payload.agent?.session?.id) ||
        runtimeInputs.readForAgent(agent)?.platform === 'qq'
      if (!isQq) return next()
      if (!qqToolGuardAvailable) return { kind: 'reject' }
      present(agent)
      const decision = await next()
      return qqToolGuardAvailable ? decision : { kind: 'reject' }
    }
    const preStep = ctx.on('agent/pre-step', denyWithoutGuard as (...args: unknown[]) => unknown)
    // rc.5 resolves and assembles the tool schemas before agent/pre-step.
    const agentCreated = ctx.on('agent/created', (payload: unknown) => {
      const agent = (payload as { agent?: QqPresentationAgent } | undefined)?.agent
      if (agent && (isQqSessionId(agent.session?.id) || isQqSessionId(agent.id))) present(agent)
    })
    const turnStarted = ctx.on('session/event', (session: unknown, event: unknown) => {
      if ((event as { type?: string } | undefined)?.type !== 'turn/start') return
      const sessionId = (session as { id?: string } | undefined)?.id
      if (!sessionId) return
      if (!isQqSessionId(sessionId)) {
        if (session && typeof session === 'object' && desktopPolicy.restricted(session)) {
          const live = digestAgents?.get?.(sessionId) as { session?: object } | undefined
          if (live?.session === session) desktopPolicy.present(live)
        }
        return
      }
      const agent = digestAgents?.get?.(sessionId) as (QqPresentationAgent & { session?: object }) | undefined
      if (agent && agent.session === session) present(agent)
    })
    const toolsChanged = ctx.on('tools/change', () => {
      if (refreshQueued || disposed) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (disposed) return
        desktopPolicy.refreshSources(ctx.tools)
        try { presentation.refresh() } catch { logger.warn?.('[psyche][qq] 工具呈现刷新失败，执行仍由守卫复核') }
      })
    })
    const agentDisposed = ctx.on('agent/disposed', (payload: unknown) => {
      const sessionId = sessionIdOf(payload)
      if (sessionId !== null) presentation.release(sessionId)
    })
    return () => {
      disposed = true
      preStep?.()
      agentCreated?.()
      turnStarted?.()
      toolsChanged?.()
      agentDisposed?.()
      presentation.release()
    }
  }, 'dsh-psyche.qq-tool-availability()')

  ctx.effect(() => {
    const disposers: Array<() => void> = []
    const release = () => {
      runtime.toolsReady = false
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch { /* continue releasing the other tools */ }
      }
    }
    try {
      for (const tool of tools) {
        const dispose = ctx.tools.register(tool)
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      runtime.toolsReady = true
    } catch {
      release()
      runtime.bootError = new Error('tools-registration-failed')
      diagnostics.report('运行时', 'tools-registration-failed', '暂停运行')
    }
    return release
  }, 'dsh-psyche.tools()')

  // ── P2-CAP-1b：桌面会话的双向捕获（默认关，见 Config.capture）────
  // 边界：只写 Source。这里不调 remember / clash / revise / review，也不碰成长、关系、人格。
  // session/event 是 Post-commit、fire-and-forget：监听器里只做过滤与入队，真正的写入放到
  // 队列消费器里；消费失败只记日志（1c 再做失败保留、重启补采与 Fork 去重）。
  const splitCsv = (value: string | undefined): string[] =>
    (value ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  // G2-A 接入层：每写进一条 Source 就看一次「这个绑定的连续前缀够不够 8 轮」。
  // 放在这里而不是 turn/end 上，是因为宿主的 turn/end 不保证带正文、而助手正文
  // 落库才意味着这一轮真的完整了。planDigestJob 自己是幂等的（同一区间只会建一个
  // 任务），所以重复调用无害。
  //
  // C1：绑定查询改走 findActiveProjectBinding —— 必须带上 persona/platform，
  // 且事件时间要晚于绑定时间。证明不了「这条事件属于这条绑定」就不排队：
  // 解绑后重新绑到别的项目时，旧绑定的迟到事件不会触发新项目的摘要。
  // C1：摘要入队的归属必须来自**采集记录本身**——persona/platform 都由 CaptureInput 带过来，
  // 事件时间是采集到的原始 at。这里不做任何推断：缺项、时间非法、命中多条一律失败关闭，
  // 解绑后重新绑到别的项目时，旧绑定的迟到事件不会触发新项目的摘要。
  /**
   * 从采集记录里读「时间来源」标记（`metadata.dsh.timeSource`）。
   *
   * 只认明确的 `'event'`；缺失或 `'capture'` 都按「时间不可证明」处理。
   */
  const readTimeSource = (input: CaptureInput): string => {
    const metadata = (input as { metadata?: unknown }).metadata
    if (metadata === null || typeof metadata !== 'object') return ''
    const dsh = (metadata as { dsh?: unknown }).dsh
    if (dsh === null || typeof dsh !== 'object') return ''
    const value = (dsh as { timeSource?: unknown }).timeSource
    return typeof value === 'string' ? value.trim() : ''
  }

  /**
   * 规划诊断的去重记录（C2-1a 第 5 条）。
   *
   * 每次 Source 落库都会触发一次规划，同样的「暂停原因」不该刷屏：
   * 只有当绑定、结论或计数真的变了才记一条。
   */
  const digestPlanLogMemo = new Map<string, string>()

  const logDigestPlan = (
    bindingId: string,
    result: {
      status: string
      watermark: number
      pendingTurns: number | null
      latePendingReview?: number
      latePendingReviewTotal?: number
      diagnostics?: unknown
    },
  ): void => {
    const diagnostics = result.diagnostics as
      | { effectiveTurns?: number; excluded?: Record<string, number> }
      | undefined
    if (diagnostics === undefined) return
    const latePendingReview = result.latePendingReview ?? 0
    const latePendingReviewTotal = result.latePendingReviewTotal ?? latePendingReview
    const key = [
      result.status,
      result.watermark,
      result.pendingTurns,
      diagnostics.effectiveTurns,
      JSON.stringify(diagnostics.excluded ?? {}),
      // 第 86/8 轮：新增量与累计量都进 key——「累计没变」与「本次没有新增」是两件事，
      // 只放新增会让「已有待复查、但这轮没新登记」的日志被去重吞掉。
      latePendingReview,
      latePendingReviewTotal,
    ].join('|')
    if (digestPlanLogMemo.get(bindingId) === key) return
    digestPlanLogMemo.set(bindingId, key)
    // 只带计数与原因码：不含正文、联系人。
    logger.info?.(
      `[psyche][digest] plan ${JSON.stringify({
        bindingId,
        status: result.status,
        watermark: result.watermark,
        pendingTurns: result.pendingTurns,
        latePendingReview,
        latePendingReviewTotal,
        diagnostics,
      })}`,
    )
  }

  const maybePlanDigest = (
    sessionRef: string,
    eventAt: string | null,
    scope: { personaId: string; platform: string },
  ): void => {
    const db = runtime.db
    if (!db) return
    try {
      const planned = planDigestScopeFromCapture(db as never, {
        sessionRef,
        personaId: scope.personaId,
        platform: scope.platform,
        eventAt,
      })
      if (!planned.planned) {
        if (planned.reason !== 'no-binding') {
          logger.warn?.(`[psyche] 跳过摘要入队（${planned.reason}）：session=${sessionRef}`)
        }
        return
      }
      const plannedJob = planDigestJob({
        db: db as never,
        bindingId: planned.bindingId,
        sessionRef,
        personaId: scope.personaId,
        platform: scope.platform,
        now: new Date(),
      })
      logDigestPlan(planned.bindingId, plannedJob)
      if (scope.platform !== 'qq' || scope.personaId !== 'main') return
      qqLastDigestPlan.remember(qqBridge, planned.bindingId, sessionRef, {
        status: plannedJob.status,
        pendingTurns: plannedJob.pendingTurns,
        blockingReason: plannedJob.blockedBy?.dispatchUnresolved
          ? '摘要派发结果待核对，未自动重发'
          : plannedJob.blocking?.reason ?? null,
        lastPlanAt: new Date().toISOString(),
      })
    } catch (error) {
      logger.warn?.(`[psyche] 摘要入队检查失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // C2-2D D3（第 17 轮 A）：把规划器挂到 QQ 采集入口上。
  //
  // 只做转发，不再包 try/catch——`maybePlanDigest` 自己已经吞掉异常并记 warn，
  // 调用方（桥接的 ingestPrivateMessage）另有兜底，保证规划永远不影响采集结果。
  planDigestFromIngest = (sessionRef: string, eventAt: string | null): void => {
    maybePlanDigest(sessionRef, eventAt, { personaId: 'main', platform: 'qq' })
  }
  // 摘要积压恢复在 `boot()` 里、打开库之后执行（见上文「自检」之前那一段）；
  // 它需要 `qqBridge` 与 `resolveDigestRoute` 就绪，而这两个都在本同步段里初始化，
  // 早于 `boot()` 的续体，因此不必挪到这里。
  // 第 96/8 轮 S2 采集侧：插件重启后内存 Map 为空，轮次身份回读宿主会话历史补（只读接口，
  // 不直接读压缩日志）。拿不到 `sessionPersistence`（headless）时不补，按 unproven 落库。
  const sessionLogTurns = new SessionLogTurnIndex({
    serviceProvider: () =>
      (ctx.get?.('sessionPersistence') as SessionPersistenceLike | undefined) ?? null,
    logger: { warn: (message: string) => logger.warn?.(message) },
  })
  const captureHost = new CaptureHost({
    sink: {
      capture: async (input: CaptureInput) => {
        const result = await (await core()).capture(input)
        qqCaptureStats.received += 1
        if (result.replayed) qqCaptureStats.skipped += 1
        else qqCaptureStats.stored += 1
        const sessionRef = typeof input.sessionRef === 'string' ? input.sessionRef : ''
        const rawAt = typeof input.at === 'string' && input.at.trim() !== '' ? input.at.trim() : null
        // 第 70/8 轮第 1 条：兜底时间（落库时间）不能当事件时间传进规划入口。
        // 采集侧在拿不到事件时间时会写 timeSource='capture'，这里据此把它降级成「没有时间」，
        // 让规划走 event-time-unknown 失败关闭，而不是拿近似时间做归属判定。
        const timeSource = readTimeSource(input)
        const eventAt = timeSource === 'event' ? rawAt : null
        // C1 第 1 条：归属只认采集记录自带的 persona/platform，不在这里推测。
        const personaId = typeof input.personaId === 'string' ? input.personaId.trim() : ''
        const platform = typeof input.platform === 'string' ? input.platform.trim() : ''
        // 第 86/8 轮第 3 条「正常入口」：迟到登记不能只依赖下一次规划——规划可能永远不再
        // 发生（这一轮已经被消费过，不会再排区间）。这一行如果落在「已消费、且封存时间早于
        // 它」的轮次里，现在就登记待复查；判定在 core 里，这里只负责触发与日志。
        if (sessionRef.length > 0 && typeof result.sourceId === 'string' && result.sourceId !== '') {
          const db = runtime.db
          if (db) {
            try {
              const added = registerLateSourceOnCapture({
                db: db as never,
                sourceId: result.sourceId,
                now: new Date(),
              })
              if (added > 0) logger.info?.(`[psyche] 迟到素材已登记待复查：新增 ${added} 条（采集入口）`)
            } catch (error) {
              logger.warn?.(
                `[psyche] 迟到素材登记失败（不影响采集）：${error instanceof Error ? error.message : String(error)}`,
              )
            }
          }
        }
        if (sessionRef.length > 0) maybePlanDigest(sessionRef, eventAt, { personaId, platform })
        return result      },
    },
    scope: {
      enabled: cfg.capture?.enabled === true,
      allowSessions: splitCsv(cfg.capture?.allowSessions),
      excludeSessions: splitCsv(cfg.capture?.excludeSessions),
    },
    maxQueue: cfg.capture?.maxQueue,
    maxText: cfg.capture?.maxText,
    // QQ 私聊的来源域靠 senderContactId 解析；取不到就写 null（域 unknown，宁可不可见）。
    resolveSender: (sessionId) => runtimeInputs.read(sessionId)?.contactId ?? null,
    resolveQqAccount: (sessionId, messageId) => qqBridge?.admittedAccount(sessionId, messageId) ?? null,
    // C1：人格随每条采集记录落库；摘要规划只认这个值，不回退「当前人格」。
    personaId: 'main',
    logger: { warn: (message) => logger.warn?.(message) },
  })
  // BL-04：补采排除表。配置里的 excludeSessions 与「QQ 群模拟会话登记表」合并成一个
  // 数组实例，GHOST / Recovery 各持同一引用；群会话创建时登记成功即 push 进来（live），
  // 不必等重载。
  const qqCaptureExclusions: string[] = splitCsv(cfg.capture?.excludeSessions)
  // GPT 第 129/130 轮：登记表读不出来时不能当空表放行，否则「无法证明归属安全」的
  // 群会话会被当作普通桌面会话扫描。这里改为 fail-closed——整条补采扫描停掉，
  // 而不是带着不完整的排除表继续跑。正常 Desktop 会话的补采只在排除表可读时运行。
  const qqGroupSessions = readQqGroupSessions(snowlumaStateDir())
  if (qqGroupSessions.ok) {
    for (const sessionId of qqGroupSessions.ids) {
      if (!qqCaptureExclusions.includes(sessionId)) qqCaptureExclusions.push(sessionId)
    }
  } else {
    logger.warn?.(
      '[psyche][qq] QQ 群会话登记表不可读，补采扫描已按失败关闭停止；排除表不完整时继续扫描会把群会话当成桌面会话采集',
    )
  }
  const qqGroupOriginProven = qqGroupSessions.ok
  // GPT 第 132/8 轮：会话归属只有三态，未登记 ≠ Desktop。
  // 这里把「配置里想采的会话」收敛成「归属可证且非 QQ」的允许表；
  // 收敛后为空就整体停用扫描器（旧语义里空 allowSessions 表示「全部」）。
  const desktopSessions = readDesktopSessions(snowlumaStateDir())
  if (!desktopSessions.ok) {
    logger.warn?.('[psyche] Desktop 会话归属登记表不可读，补采扫描按失败关闭停止')
  }
  const backfillScope =
    qqGroupSessions.ok && desktopSessions.ok
      ? resolveBackfillAllowlist(
          splitCsv(cfg.capture?.allowSessions),
          qqGroupSessions.ids,
          desktopSessions.ids,
        )
      : { allow: [] as string[], disabled: true, unknown: [] as string[] }
  if (backfillScope.unknown.length > 0) {
    logger.info?.(
      `[psyche] 补采跳过 ${backfillScope.unknown.length} 个归属未确认的会话（未登记为 Desktop，按 fail-closed 不采）`,
    )
  }
  const backfillAllowed = backfillScope.disabled === false
  // 采集时间下界（BL-11）：键是 `private:<QQ号>`；群聊采集按群号记录。
  // 只认已应用的快照（qqAppliedSnapshot），不读磁盘——磁盘可能已写但运行时没接上。
  const captureFloorFor = (stableUserId: string | null): string | null => {
    if (!stableUserId) return null
    const floors = qqAppliedSnapshot?.captureNotBefore
    if (!floors) return null
    return floors[`private:${stableUserId}`] ?? null
  }
  const guardedCapture = async (input: unknown): Promise<void> => {
    const candidate = input as { stableUserId?: string | null }
    const skip = skipCaptureForBlocked(
      { stableUserId: candidate.stableUserId ?? null, capturedAt: (candidate as { capturedAt?: string | null }).capturedAt ?? null },
      qqBridge ? (userId) => qqBridge!.isUserAllowed(userId) : null,
      captureFloorFor(candidate.stableUserId ?? null),
    )
    if (skip !== null) return
    await (await core()).capture(input as never)
  }
  // P2-CAP-1c1：Ghost 补采。只在 turn/start 时读一次持久化日志，确认上一轮用户消息
  // 是否已有 Source；没有才补。没有 sessionPersistence 的宿主（headless）明确降级。
  const ghostHost =
    cfg.ghostRecovery?.enabled === true && backfillAllowed
      ? new GhostSyncHost({
          ctx,
          sink: { capture: guardedCapture },
          scope: {
            enabled: true,
            allowSessions: backfillScope.allow,
            excludeSessions: qqCaptureExclusions,
          },
          maxScan: cfg.ghostRecovery?.maxScan,
          lookbackMs: cfg.ghostRecovery?.lookbackMs,
          logger: { warn: (message) => logger.warn?.(message) },
        })
      : null
  // P2-CAP-1c3：Recovery Scanner。turn/start 时后台扫当前会话；Cursor 保证同一会话
  // 只有一个扫描器在写，失败/到预算上限就释放租约，下一次 turn/start 从水位处接着扫。
  // 默认关（recoveryScan.enabled），1c 完成前不默认开全量历史回填。
  let recoveryScanner: RecoveryScanner | null = null
  const ensureRecoveryScanner = async (): Promise<RecoveryScanner | null> => {
    if (cfg.recoveryScan?.enabled !== true) return null
    if (!backfillAllowed) return null
    await ready
    if (!runtime.db) return null
    recoveryScanner ??= new RecoveryScanner({
      sink: { capture: guardedCapture },
      cursors: new CaptureCursorStore({ db: runtime.db }),
      ctx,
      scope: {
        enabled: true,
        allowSessions: backfillScope.allow,
        excludeSessions: qqCaptureExclusions,
      },
      maxEventsPerScan: cfg.recoveryScan?.maxEventsPerScan,
      pageSize: cfg.recoveryScan?.pageSize,
      maxText: cfg.recoveryScan?.maxText,
      logger: { warn: (message) => logger.warn?.(message) },
    })
    return recoveryScanner
  }
  const scheduleRecoveryScan = (sessionId: string): void => {
    void ensureRecoveryScanner()
      .then((scanner) => scanner?.scanSession(sessionId))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn?.(`恢复扫描失败：${message}`)
      })
  }
  // ── P2-FTS5 E5.5-C：agent/pre-step 记忆注入（默认关，见 Config.injection）──
  // 职责边界：只做「取身份 → 召回 → Composer 组装 → 按 turn 幂等 → 一次性改写消息」。
  // 不建立 Contact 身份、不接受模型传入身份；没有 RuntimeInput 时只放行全局记忆。
  // runtimeInputs 在工具构造之前已声明：主动 Recall 与自动注入必须共用同一份绑定。
  // E5.5-D：注入清单与最终检查器共用同一份宿主内存状态——模型与普通消息都创建不了它。
  const injectionManifests = new InjectionManifestStore()
  const deliveries = new RecallDeliveries()
  // A new pre-step supersedes the previous admission, even in the same turn.
  const ordinaryToolProofs = new WeakMap<object, WeakMap<object, object>>()
  const memorySteps = new WeakMap<object, {
    turn: number
    step: number
    current(options: HostUsageOptions): boolean
  }>()
  let seaTurn: (() => SeaRecallBinding | null) | null = null
  let preStepInjector: PreStepInjector | null = null
  const ensurePreStepInjector = async (): Promise<PreStepInjector | null> => {
    if (cfg.injection?.enabled !== true) return null
    await ready
    if (!runtime.db) return null
    preStepInjector ??= new PreStepInjector({
      db: runtime.db,
      runtimeInputs,
      manifests: injectionManifests,
      maxItems: cfg.injection?.maxItems,
      maxChars: cfg.injection?.maxChars,
      searchLimit: cfg.injection?.searchLimit,
      aliases: cfg.recallAliases,
      scopedAliases: cfg.recallScopedAliases,
      // R4-B：自动注入也写召回回执（composition_status=pending，等 R4-C 回填）。
      receipt: {
        dataDir: runtime.dataDir,
        onError: (stage, error) => diagnostics.report('记忆回执', 'receipt-' + stage + '-failed', '跳过回执记录', error),
      },
    })
    return preStepInjector
  }
  /**
   * Q5-F：在 pre-step 上注入日常原话召回。
   *
   * 为什么不在 Composer：那条路上拿不到本轮用户问题（`ProjectionAssembly` 只有
   * 会话 id，`SessionSurface` 只给事件序号），只能退化成「取最近一轮」，真机上
   * 把「别人问过同一句话 + 答不知道」顶进了提示。
   *
   * 返回 null 表示「这一轮不动 messages」；返回数组表示已替换。
   * 不论查不查，都先把历史里的旧召回块摘掉——否则上一轮的内容会跟着
   * agent-loop 的 append 一直留在会话里。
   */
  const applyRecallInjection = async (input: {
    db: { get?: unknown } | null
    agent: { id?: string; session?: { id?: string } }
    turn: number
    query: RecallQuery
    messages: unknown[]
    maxBodyChars: number
    maxTokens: number
    signal?: AbortSignal
  }): Promise<unknown[] | null> => {
    // 会话标识优先取 `session.id`：`agent.id` 是 agent 实例标识，与回执里
    // `assembly.agent.session.id` 不是同一个值。此前拿 agent.id 当键去存召回元数据，
    // 组装回执按 session.id 去取，两边对不上——于是用户会话的回执里读到的是
    // 另一个会话留下的那一条（第 37 轮真机：receiver 是用户会话，ref 却是我这边）。
    const sessionId = input.agent.session?.id ?? input.agent.id ?? ''
    const turnId = activityForeground.turnId(input.agent.session)
    conversationRecallRequests.delete(sessionId)
    const stripped = stripRecallBlocks(input.messages)
    const settle = (patch: Partial<{ sourceIds: string[]; sessionRef: string | null; skipped: string | null; status: string | null; queryMode: 'none' | 'continue' | 'specific' | null; messageId: string | null }>): void => {
      if (sessionId === '' || activityForeground.turnId(input.agent.session) !== turnId) return
      const existing = recallMetaBySession.get(sessionId)
      const prev = turnId !== null && existing?.turnId === turnId ? existing : undefined
      recallMetaBySession.set(sessionId, {
        sourceIds: prev?.sourceIds ?? [],
        sessionRef: prev?.sessionRef ?? null,
        skipped: prev?.skipped ?? null,
        status: prev?.status ?? null,
        queryMode: prev?.queryMode ?? null,
        messageId: prev?.messageId ?? null,
        turnId,
        at: Date.now(),
        ...patch,
      })
    }
    const hadBlock = stripped.length !== input.messages.length
    settle({
      sourceIds: [],
      sessionRef: null,
      skipped: input.query.status === 'ok' ? 'pending' : input.query.status,
      status: input.query.status,
      queryMode: input.query.queryMode,
      messageId: input.query.messageId,
    })
    // 没拿到唯一可归属的本轮输入、没有库、没有会话标识：一律不猜。
    if (
      input.query.status !== 'ok' ||
      input.query.query === null ||
      input.db === null ||
      sessionId === ''
    ) {
      settle({ skipped: input.query.status })
      return hadBlock ? stripped : null
    }
    // 第 37 轮外部评审 P1：总开关此前只挡住原来的 injector，原话召回照样查库。
    // 关闭态应当连 Source 查询一起停——否则「关掉了记忆」只是关掉了注入。
    if (cfg.injection?.enabled === false) {
      settle({ skipped: 'disabled' })
      return hadBlock ? stripped : null
    }
    // 同轮重入保护：宿主可能在同一轮再次调用 pre-step，重复追加会叠块。
    if (recallTurnSeen.get(sessionId) === input.turn) {
      return hadBlock ? stripped : null
    }
    // 渠道判定：QQ 会话只读自己那侧，委派会话已在 query 阶段短路。
    const channel = resolveSessionChannel(sessionId, ownerUin(), channelBindingOf(input.agent))
    if (channel.platforms.length === 0) {
      settle({ skipped: 'no-channel' })
      return hadBlock ? stripped : null
    }
    const access = resolveMemoryAccess({ agent: input.agent, signal: input.signal })
    if (!access?.isCurrent() || (channel.kind === 'owner-private'
      ? access.kind !== 'qq' || access.scope.surface !== 'private'
      : access.kind !== 'personal')) {
      settle({ skipped: 'access-unavailable' })
      return hadBlock ? stripped : null
    }
    const sourceScope = {
      personaId: 'main',
      platform: channel.platforms,
      sourceChannel: channel.sourceChannel,
      allowedContactId: access.kind === 'qq' ? access.scope.contactId ?? undefined : undefined,
      qqScope: access.kind === 'qq' ? access.scope : undefined,
    }
    const recall = buildConversationRecall({
      db: input.db as never,
      ...sourceScope,
      currentSessionRef: sessionId,
      query: input.query.query,
      maxBodyChars: input.maxBodyChars,
      maxTokens: input.maxTokens,
    })
    recallTurnSeen.set(sessionId, input.turn)
    const sourceIds = recall.items.flatMap((item) => item.sourceIds)
    settle({
      sourceIds,
      sessionRef: recall.items[0]?.sessionRef ?? null,
      skipped: recall.skipped,
      status: input.query.status,
      queryMode: input.query.queryMode,
      messageId: input.query.messageId,
    })
    if (recall.text === null) return hadBlock ? stripped : null
    const message = buildRecallMessage({
      text: recall.text,
      sourceIds,
      sessionRef: recall.items[0]?.sessionRef ?? null,
      id: randomUUID(),
    })
    const db = runtime.db
    if (db === null || db !== input.db || !access.isCurrent()) return hadBlock ? stripped : null
    conversationRecallRequests.set(sessionId, {
      messageId: message.id,
      content: JSON.stringify(message.content),
      canRead: () => db === runtime.db && activityForeground.turnId(input.agent.session) === turnId &&
        access.isCurrent() && conversationRecallEvidenceCurrent(db, sourceScope, sourceIds),
    })
    return [...stripped, message]
  }
  ctx.effect(() => {
    // cordis 的监听器签名统一是 (...args: unknown[]) => unknown；事件契约在运行时由
    // dsh-agent-loop 保证：args[0] 是 { messages, turn, step, signal }，args[1] 是 next()。
    const listener = function (
      this: { id?: string; session?: { id?: string } },
      ...args: unknown[]
    ): unknown {
      const payload = args[0] as {
        turn: number
        step: number
        modelSelection?: { provider?: string; model?: string }
        messages?: unknown[]
        agent?: { id?: string; session?: { id?: string } }
        signal?: AbortSignal
      }
      const next = args[1] as () => Promise<{ kind?: string; messages?: unknown[] }>
      return (async () => {
        const decision = await next()
        if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
          return decision
        }
        const agent = (payload.agent ?? this) as { id?: string; session?: { id?: string } }
        const pressure = runtimeCurrent() && !payload.signal?.aborted
          ? contextMonitor.step(agent, payload.modelSelection, decision.messages) : undefined
        if (pressure && ['near', 'compact', 'insufficient'].includes(pressure.capacity)) {
          saveDesktopProgress(agent.session, { type: 'pressure' })
        }
        // DSH 的模型请求由会话日志派生并深度冻结，llm/stream 不能再原地删消息。
        // 旧召回块在请求构建前就从模型可见表面退休（换成空的 user 消息，适配器会跳过），只留在日志里。
        const sessionId = agent.session?.id ?? agent.id ?? ''
        seaTurn = null
        if (agent.session && cfg.persona?.enabled !== false && cfg.persona?.expression !== false &&
            cfg.projection?.enabled !== false && !payload.signal?.aborted) {
          try {
            const turn = activityForeground.turnId(agent.session, payload.turn)
            const identity = runtimeInputs.readForAgent(agent)
            if (turn && identity?.platform === 'desktop' && identity.sessionId === sessionId &&
                delegationOfAgent(agent) === false && resolveMemoryAccess({ agent })?.kind === 'personal') {
              turnExpression.observe(agent.session, turn, payload.messages, payload.signal)
            }
          } catch (error) {
            turnExpression.drop(agent.session)
            diagnostics.report('上下文组装', 'expression-read-failed', '跳过本轮表达调整', error)
          }
        }
        const identity = runtimeInputs.readForAgent(agent)
        if (identity) memorySteps.delete(identity)
        conversationRecallRequests.delete(sessionId)
        const toolProofs = new WeakMap<object, object>()
        if (identity) ordinaryToolProofs.set(identity, toolProofs)
        const retired = retireRecallSurfaceBlocks(agent.session, error =>
          diagnostics.report('历史清理', 'surface-replace-failed', '等待请求复核', error), toolProofs)
        if (retired > 0) logger.debug?.(`[psyche] pre-step 已退休旧记忆块=${retired}`)
        let messages = stripPreviousMemory(decision.messages)
        let changed = messages.length !== decision.messages.length
        let failed = false
        let included = false
        let limited = false
        let searched = false
        const cleaned = () => {
          if (runtimeCurrent() && !payload.signal?.aborted && cfg.injection?.enabled !== false) {
            let outcome = '跳过召回'
            if (included) outcome = failed || limited ? '部分召回' : '正常召回'
            else if (failed) outcome = '安全降级'
            else if (limited) outcome = '预算或查询限制'
            else if (searched) outcome = '无匹配记忆'
            runtime.log.push('info', '记忆组装', outcome)
          }
          return changed ? { ...decision, messages } : decision
        }
        let remainingRecallTokens = RECALL_TOKEN_BUDGET
        let remainingRecallChars = cfg.injection?.maxChars ?? 800
        let injector: PreStepInjector | null
        let access: ReturnType<typeof resolveMemoryAccess>
        try {
          const input = runtimeInputs.readForAgent(agent)
          const qqSession = input?.platform === 'qq' || isQqSessionId(agent.id) || isQqSessionId(agent.session?.id)
          injector = await ensurePreStepInjector()
          access = qqSession && input?.groupId && (groupRuntimeClosed || !qqGroupAllowed(cfg.qq, input))
            ? null : resolveMemoryAccess({ agent, signal: payload.signal })
          if (!access?.isCurrent() || (qqSession && access.kind !== 'qq')) {
            failed = true
            return cleaned()
          }
        } catch (error) {
          failed = true
          diagnostics.report('记忆库', 'access-unavailable', '跳过本轮召回', error)
          return cleaned()
        }
        const admission = transportAdmission(llmApi)
        let projectCurrent: (() => boolean) | undefined
        if (admission && identity && runtimeInputs.readForAgent(agent) === identity) {
          const stepDb = runtime.db
          if (!stepDb) return cleaned()
          try {
            projectCurrent = captureStepProject(stepDb, sessionId, identity.platform)
          } catch (error) {
            failed = true
            diagnostics.report('记忆复核', 'project-scope-unavailable', '跳过本轮召回', error)
            return cleaned()
          }
          const generation = llmGeneration
          const { provider, model } = payload.modelSelection ?? {}
          const signal = payload.signal
          memorySteps.set(identity, {
            turn: payload.turn, step: payload.step,
            current: options => !signal?.aborted && generation === llmGeneration &&
              runtime.db === stepDb && access.isCurrent() && projectCurrent?.() === true &&
              admission === transportAdmission(llmApi) &&
              (provider === undefined || provider === options.provider) &&
              (model === undefined || model === options.model),
          })
        }
        if (pressure?.capacity === 'compact' || pressure?.capacity === 'insufficient') {
          limited = true
          return cleaned()
        }
        // ① 记忆注入（既有）。注意这里不再因为「没有注入器」就整体早退——
        //    日常召回走的是另一条链路，早退会把它一起丢掉。
        if (injector !== null) {
          try {
            const result = injector.inject(agent, messages as PreStepMessage[], {
              turn: payload.turn,
              step: payload.step,
            }, access)
            logger.debug?.(
              `[psyche] pre-step turn=${payload.turn} step=${payload.step} bound=${result.requestId !== null} injected=${result.injected} skipped=${result.skipped ?? '-'} abstained=${result.abstained}`,
            )
            if (result.injected || result.skipped === 'empty') diagnostics.reset('结构化召回')
            searched = result.skipped === 'empty'
            failed = result.skipped === 'access-unavailable'
            limited = result.skipped === 'query-too-long' || result.skipped === 'query-too-complex'
            if (result.injected && result.manifest?.runId) {
              deliveries.begin(result.manifest.runId, result.manifest.requestId, !admission)
            }
            if (result.injected && !admission) {
              // Preserve local selection/composition for the Owner receipt. Never
              // append the body to a host surface that can replay it unguarded.
              if (result.requestId) injectionManifests.drop(result.requestId)
              runtime.log.push('warn', '记忆组装', 'BLOCKED-HOST · 已在本地召回，未加入模型请求')
              return changed ? { ...decision, messages } : decision
            }
            if (result.injected) {
              const db = runtime.db
              const turn = payload.turn
              const activeTurn = activityForeground.singleTurn(agent.session, turn)
              const requestId = result.requestId
              const persona = runtime.personaInit?.identityHash
              if (db && persona && activeTurn && requestId && result.manifest?.runId &&
                access.kind === 'personal' && access.scope.platform === 'desktop' && delegationOfAgent(agent) === false) {
                try {
                  const current = () => {
                    if (!runtimeCurrent() || runtime.db !== db || runtime.core?.writesFrozen !== false ||
                        runtime.personaInit?.identityHash !== persona || !access.isCurrent() ||
                        activityForeground.singleTurn(agent.session, turn) !== activeTurn ||
                        delegationOfAgent(agent) !== false || agent.session?.id !== sessionId) return false
                    return projectCurrent?.() === true
                  }
                  const scope = access.scope
                  seaTurn = () => {
                    const manifest = injectionManifests.get(requestId)
                    if (!manifest || manifest.sessionId !== sessionId || manifest.turn !== turn || !current()) return null
                    const delivery = manifest.runId ? deliveries.get(manifest.runId, requestId) : undefined
                    return { manifest, current, scope, delivery }
                  }
                } catch (error) {
                  diagnostics.report('记忆回执', 'sea-binding-failed', '跳过本轮高亮', error)
                }
              }
              included = true
              messages = result.messages
              changed = true
              remainingRecallChars -= result.composed?.usedChars ?? 0
              remainingRecallTokens -= estimateTokens(textOfContent(result.messages.at(-1)?.content))
            }
          } catch (error) {
            failed = true
            diagnostics.report('结构化召回', 'lookup-failed', '跳过结构化注入', error)
          }
        } else {
          logger.debug?.('[psyche] pre-step: 注入器未启用（injection.enabled=false 或库未就绪）')
        }
        if (!admission) return cleaned()
        // ② 日常原话召回（Q5-F）。它与记忆注入互不依赖：Composer 拿不到本轮问题，
        //    只有 pre-step 同时有 payload.messages（本轮新增输入）和 decision.messages
        //    （即将提交的完整列表，可以摘旧块）。
        try {
          // 第 35 轮曾在 `Agent.meta` 上找委派信号，但 `Agent` 接口没有 `meta`
          // （runtime-types.d.ts:60 起只有 id/options/session/inbox/status/ctx）。
          // 第 36 轮从 asar 里查到宿主的真实判据是持久化的会话委派深度：
          // `SessionHeader.delegationDepth`（顶层缺席＝0，子代理为父深度 + 1），
          // 另一个信号是 `SessionHeader.origin === 'subagent'`。
          // header 拿不到才算「判不出」，此时 fail-closed 不查。
          const delegated = delegationOfAgent(payload.agent ?? this)
          const query = extractRecallQuery({
            messages: payload.messages,
            delegated,
            // 判得出委派深度（header 在）就算身份已验证；判不出才 fail-closed。
            receiverVerified: delegated !== null,
          })
          const next = await applyRecallInjection({
            db: runtime.db,
            agent,
            turn: payload.turn,
            query,
            messages,
            maxBodyChars: remainingRecallChars,
            maxTokens: remainingRecallTokens,
            signal: payload.signal,
          })
          const skipped = recallMetaBySession.get(sessionId)?.skipped
          if (skipped === 'no-match' || skipped === 'no-sources' || skipped === 'empty') {
            searched = true
            diagnostics.reset('原话召回')
          }
          if (next !== null && conversationRecallRequests.has(sessionId)) diagnostics.reset('原话召回')
          if (skipped === 'budget') limited = true
          if (skipped === 'access-unavailable' || skipped === 'no-db') failed = true
          if (next !== null) {
            included ||= conversationRecallRequests.has(sessionId)
            messages = next
            changed = true
          }
        } catch (error) {
          failed = true
          diagnostics.report('原话召回', 'lookup-failed', '跳过原话注入', error)
          const meta = recallMetaBySession.get(sessionId)
          if (meta?.skipped === 'pending') meta.skipped = 'read-failed'
          conversationRecallRequests.delete(sessionId)
        }
        return cleaned()
      })()
    }
    const off = ctx.on('agent/pre-step', listener as (...args: unknown[]) => unknown)
    logger.debug?.('[psyche] agent/pre-step 监听已注册')
    return () => {
      off?.()
    }
  }, 'dsh-psyche.injection()')

  // ── P3-A B2：pre-step 文本收集（只收真实用户消息；进决策才收）──
  // 原则：不收 decision.messages（注入层可能往同一条消息里拼记忆块），
  // 只收宿主已分类的 payload.messages 里 source.kind === 'user' 的那些。
  ctx.effect(() => {
    // 第 37 轮外部评审 P1（04）：这两件事原先是绑在一起的——关掉 mood 就整个
    // 监听器不注册，关系信号也跟着停。它们是两条独立链路：mood 算全局心情，
    // 关系信号只认四种明确表达。所以这里按各自开关分别决定跑不跑，只有两条
    // 都关才不注册监听器。
    const moodEnabled = cfg.mood?.enabled !== false
    const relationshipEnabled = cfg.relationship?.enabled !== false
    if (!moodEnabled && !relationshipEnabled) {
      logger.debug?.('[psyche] mood 与关系采集都关闭：不收集每轮文本')
      return () => {}
    }
    const listener = function (
      this: { id?: string; session?: { id?: string } },
      ...args: unknown[]
    ): unknown {
      const payload = args[0] as {
        turn: number
        messages?: unknown[]
        agent?: { id?: string; session?: { id?: string } }
      }
      const next = args[1] as () => Promise<{ kind?: string }>
      return (async () => {
        const decision = await next()
        if (decision?.kind !== 'enter') return decision
        const agent = payload.agent ?? this
        const sessionId = agent.id ?? agent.session?.id
        if (typeof sessionId !== 'string' || sessionId === '') return decision
        try {
          if (moodEnabled) {
            moodTurns.record(sessionId, payload.turn, payload.messages)
            // P5-4：使用 Host 提供的可信 Turn 作为档位驻留门控；重复/回退不推进。
            moodTurnClock.record(agent, payload.turn)
          }
        } catch (error) {
          // 收集失败不能挡住对话：Mood 是旁路状态。
          logger.warn?.(`[psyche] mood 文本收集失败（已跳过本 step）：${String(error)}`)
        }
        // v29.18：关系信号入账。和 mood 不同源——mood 读全部用户文本算 33 维，
        // 这里只认「明确表达」的四种（感谢/夸赞/道歉/抱怨），而且**必须先有可信
        // 联系人**：contactId 来自 Adapter 绑定，拿不到就不写，绝不默认记到 Owner
        // 名下。同一条消息重放用 (contactId, sessionId, turn, messageId) 去重。
        //
        // 第 37 轮外部评审 P1（04）：去重键里的 messageId 是必需的。此前拿
        // `text.length` 当兜底，两条同长但内容不同的消息会撞成同一条，第二次
        // 被判成 replayed 直接丢掉。拿不到 ID 就跳过，不猜。
        try {
          if (relationshipEnabled && runtime.db) {
            const contactId = resolveAffectContact(agent)
            if (typeof contactId === 'string' && contactId.length > 0) {
              for (const raw of payload.messages ?? []) {
                if (sourceKindOf(raw) !== 'user') continue
                const text = textOfContent((raw as { content?: unknown }).content)
                if (text.length === 0) continue
                const messageId = (raw as { id?: unknown }).id
                if (typeof messageId !== 'string' || messageId.length === 0) continue
                ingestAffectSignal(runtime.db, {
                  contactId,
                  text,
                  independenceKey: `${contactId}:${sessionId}:${payload.turn}:${messageId}`,
                  opId: `affect:${contactId}:${payload.turn}`,
                })
              }
            }
          }
        } catch (error) {
          // 关系数值是旁路状态，写失败不能挡住对话。
          logger.warn?.(`[psyche] 关系信号入账失败（已跳过本 step）：${String(error)}`)
        }
        return decision
      })()
    }
    const off = ctx.on('agent/pre-step', listener as (...args: unknown[]) => unknown)
    return () => {
      off?.()
      moodTurns.clear()
      moodTurnClock.clear()
      moodBehaviorStates.clear()
    }
  }, 'dsh-psyche.mood-collect()')

  // ── P3-B-3：关系投影（Prompt Context，注册在下面 systemPrompt 注入块）──
  // 不能用 agent/pre-step 追加：pre-step 的 messages 只有本轮新消息，
  // 追加的块会被宿主持久化并随历史累积（实测 2/3 轮出现 2/3 份旧块）。
  // Context 由宿主按快照替换，天然不累积；provider 从 assembly.agent 解析可信 Contact。

  // ── P3-A B2：turn-stopping 写库（每轮一次；serial、awaited）──
  // 失败一律吞掉：不回滚对话、不改 prompt、不抛 error。
  ctx.effect(() => {
    if (cfg.mood?.enabled === false) return () => {}
    const listener = async (...args: unknown[]): Promise<void> => {
      const payload = args[0] as {
        agent?: { id?: string; session?: { id?: string } }
        turn?: number
      }
      const db = runtime.db
      if (db === null) return
      const agent = payload?.agent
      const sessionId = agent?.id ?? agent?.session?.id
      const turn = Number(payload?.turn)
      if (typeof sessionId !== 'string' || sessionId === '') return
      if (!Number.isInteger(turn) || turn < 1) return
      const snapshot = moodTurns.take(sessionId, turn)
      if (snapshot === null) return
      try {
        const result = applyMoodTurn(db, {
          sessionRef: sessionId,
          turn,
          texts: snapshot.texts,
          evidenceIds: snapshot.evidenceIds,
          // 轮首固化：pre-step 只收真实用户消息，所以这里恒为 user；
          // turn-stopping 不再从最后一条消息的 role 推断。
          initiator: snapshot.initiator,
          eventType: 'user_message',
          configVersion: snapshot.configVersion,
          userMessageCount: snapshot.userMessageCount,
          maxDelta: cfg.mood?.maxDelta,
        })
        if (result.reason === 'applied') {
          logger.debug?.(
            `[psyche] mood turn=${turn} applied op=${result.opId} version=${result.stateVersion ?? '-'} signals=${result.signals.join(',') || '-'}`,
          )
        } else {
          logger.debug?.(`[psyche] mood turn=${turn} skipped reason=${result.reason}`)
        }
      } catch (error) {
        // 只记错误摘要，不带用户原文。
        logger.warn?.(`[psyche] mood 写入失败（已跳过本轮）：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const off = ctx.on('agent/turn-stopping', listener as (...args: unknown[]) => unknown)
    return () => {
      off?.()
    }
  }, 'dsh-psyche.mood()')

  // ── P5-3a：turn-stopping 后生成成长反思候选（rule-only v1）──
  // 只写 growth_* 三表；失败吞掉，不影响对话；预算/scope 由 core 判定。
  ctx.effect(() => {
    if (cfg.growthReflection?.enabled === false) return () => {}
    const listener = async (): Promise<void> => {
      const db = runtime.db
      if (db === null) return
      try {
        const result = reflectGrowthCandidates(db, {
          perContactDaily: cfg.growthReflection?.perContactDaily,
          globalDaily: cfg.growthReflection?.globalDaily,
          timeoutMs: cfg.growthReflection?.timeoutMs,
        })
        if (result.status !== 'no_source') {
          logger.debug?.(
            `[psyche] growth reflection ${result.status} candidates=${result.candidates} reason=${result.reason ?? '-'}`,
          )
        }
      } catch (error) {
        logger.warn?.(
          `[psyche] growth reflection 失败（已跳过本轮）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const off = ctx.on('agent/turn-stopping', listener as (...args: unknown[]) => unknown)
    return () => {
      off?.()
    }
  }, 'dsh-psyche.growth-reflection()')

  // ── P6-2：turn-stopping 后跑一次意愿 tick（只写内部 intentions）──
  // 既有账本派生关注。手动项目计划只进入当前绑定的内部意愿。
  // 失败吞掉，不影响对话；projection.intention 仍默认关。
  ctx.effect(() => {
    if (cfg.intention?.enabled === false) return () => {}
    const listener = async (payload?: { agent?: ProjectionAssembly['agent'] }): Promise<void> => {
      const db = runtime.db
      if (db === null || runtime.core?.writesFrozen !== false) return
      try {
        const agent = payload?.agent
        const sessionId = agent?.session?.id
        const identity = runtimeInputs.readForAgent(agent)
        const access = resolveMemoryAccess({ agent })
        const binding = sessionId && identity?.platform === 'desktop' && delegationOfAgent(agent) === false &&
            access?.kind === 'personal' && access.isCurrent() ? readActiveProjectBinding(db, sessionId, 'main', 'desktop') : null
        const result = runIntentionTick({
          db,
          now: new Date().toISOString(),
          personaId: 'main',
          ...(binding && sessionId && access ? { project: { ...binding, sessionId,
            isCurrent: () => runtimeCurrent() && runtime.db === db && runtimeInputs.readForAgent(agent) === identity &&
              access.isCurrent() } } : {}),
        })
        if (result.error !== undefined) {
          logger.warn?.(`[psyche] intention tick 失败（已跳过本轮）：${result.error}`)
          return
        }
        activitySchedule.recheckIntention()
        durableWebSchedule.recheckIntention()
        if (result.created > 0 || result.updated > 0 || result.expired > 0) {
          logger.debug?.(
            `[psyche] intention tick attention=${result.attention} candidates=${result.candidates} created=${result.created} updated=${result.updated} expired=${result.expired}`,
          )
        }
      } catch (error) {
        logger.warn?.(
          `[psyche] intention tick 失败（已跳过本轮）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const off = ctx.on('agent/turn-stopping', listener as (...args: unknown[]) => unknown)
    return () => {
      off?.()
    }
  }, 'dsh-psyche.intention-tick()')

  // DSH 0.3 的 adapterStream 是异步生成器。首次拉取时先检查宿主实际请求，
  // 再调用 next()，避免拒绝的请求提前启动下游。冻结后不再尝试修改数组。
  ctx.effect(() => {
    const listener = function (...args: unknown[]): unknown {
      const options = args[0] as HostUsageOptions & { messages?: unknown[]; tools?: unknown[] }
      const next = args[1] as () => unknown
      // C 阶段冻结：最终完整性检查始终开启，不再读 cfg.finalCheck.enabled。
      // 旧配置里显式写过 enabled:false 的，在启动配置审计里告警并忽略。
      const db = runtime.db
      const managedPersona = typeof options.sessionId === 'string' && options.sessionId.startsWith(PERSONA_SESSION_PREFIX)
      if (!Array.isArray(options.messages)) {
        if (managedPersona) throw new PsycheError(CODE.finalCheck, '独立人格对话暂不可用')
        return next()
      }
      return (async function* guarded() {
        const requestMessages = options.messages
        if (!Array.isArray(requestMessages)) throw new PsycheError(CODE.finalCheck, '模型消息列表已变更')
        const rejectRequest = (reason: string, description: string): never => {
          runtime.log.push('error', '记忆组装', '无法安全组装 · ' + reason)
          diagnostics.report('记忆复核', reason, '阻止发送')
          throw new PsycheError(CODE.finalCheck, description)
        }
        // R6-2.1：把当前请求的可信绑定一起交给检查器——只对消息做完整性检查不够，
        // 还要确认「到达 Provider 时仍是注入时那个 Session / 表面 / Contact / Room」。
        const sessionKey = typeof options.sessionId === 'string' ? options.sessionId : null
        const runtimeInput = sessionKey === null ? null : runtimeInputs.read(sessionKey)
        const qqSession = runtimeInput?.platform === 'qq' || isQqSessionId(sessionKey)
        const readProjections = () => activeContinuity(requestMessages,
          runtimeInput ? continuityGrants.get(runtimeInput) : undefined,
          runtimeInput ? growthGrants.get(runtimeInput) : undefined,
          runtimeInput ? intentionGrants.get(runtimeInput) : undefined)
        const projections = readProjections()
        if (!projections) return rejectRequest('continuity-expired', '会话接续信息已失效，已拒绝这次模型调用')
        const projectionsCurrent = () => {
          const current = readProjections()
          return current?.length === projections.length && current.every((grant, index) => grant === projections[index])
        }
        const toolProofs = runtimeInput ? ordinaryToolProofs.get(runtimeInput) : undefined
        if (requestMessages.some(memoryToolHistory(toolProofs))) {
          rejectRequest('memory-tool-history', '旧记忆工具回执无法安全复核，请在新会话继续')
        }
        const grant = db === null || sessionKey === null ? undefined : conversationRecallRequests.get(sessionKey)
        const recall = enforceConversationRecall(requestMessages, grant)
        if (!recall.ok) {
          runtime.log.push('warn', '记忆组装', '需重建请求 · 原话召回失效')
          rejectRequest('conversation-cleanup-failed', '原话召回已失效，请重新发送本轮消息')
        }
        if (recall.applied) runtime.log.push('info', '记忆组装', '安全降级 · 已移除失效原话')
        if (db === null) {
          if (managedPersona || requestMessages.some(message => !isHostConversationMessage(message) &&
              (JSON.stringify(message)?.includes('<memory-context') || sourceKindOf(message) === 'psyche-memory'))) {
            rejectRequest('db-unavailable', '无法验证记忆权限，已拒绝这次模型调用')
          }
          yield* next() as AsyncIterable<unknown>
          return
        }
        const verifyFinal = () => {
          try {
            return validateFinalRequest({
              manifests: injectionManifests,
              db,
              messages: requestMessages,
              sessionId: options.sessionId,
              purpose: options.purpose,
              runtimeInput,
              requireQqAccess: qqSession,
              groupAllowed: input => !groupRuntimeClosed && qqGroupAllowed(cfg.qq, input),
            })
          } catch (error) {
            diagnostics.report('记忆复核', 'validation-failed', '阻止发送', error)
            return rejectRequest('permission-read-failed', '读取记忆权限失败，请稍后重新发送')
          }
        }
        let result = verifyFinal()
        if (!result.ok) {
          rejectRequest(result.violations[0]?.kind ?? 'invalid-request', '最终请求完整性检查失败，已拒绝这次模型调用')
        }
        // 旧宿主允许在调用下游之前原地清理一次。新版只能在 Surface 上提前处理。
        if (result.strippedBlocks > 0 || result.strippedMessages > 0) {
          runtime.log.push('warn', '记忆组装', '需重建请求 · 结构化记忆失效')
          if (Object.isFrozen(requestMessages)) {
            rejectRequest('frozen-stale-memory', '旧记忆已失效，请重新发送本轮消息')
          }
          try {
            requestMessages.splice(0, requestMessages.length, ...result.messages)
          } catch {
            rejectRequest('memory-cleanup-failed', '当前请求无法安全清理，已阻止发送')
          }
          // 仅对实际将被消费的数组重检一次，同时复核原话与结构化记忆。
          result = verifyFinal()
          if (!result.ok || result.strippedBlocks || result.strippedMessages ||
              scopeConversationRecall(requestMessages, grant).removed > 0) {
            rejectRequest('cleanup-recheck-failed', '清理后记忆复核失败，已拒绝这次模型调用')
          }
          runtime.log.push('info', '记忆组装', '安全降级 · 已清理并复核')
        }
        // A preflight is not evidence that any transport accepted the request.
        for (const requestId of result.verifiedRequestIds) injectionManifests.markVerified(requestId)
        const gate = transportAdmission(llmApi)
        const persona = runtime.personaInit?.identityHash
        const needsAdmission = result.verifiedRequestIds.length > 0 || recall.keptGrant ||
          projections.some(item => item.requiresAdmission)
        let binding: ReturnType<typeof bindMemoryTransport> | undefined
        const checked = result.verifiedRequestIds.map(id => injectionManifests.get(id))
        const origin = runtimeInput && memorySteps.get(runtimeInput)
        const stepCurrent = () => !!origin && !!runtimeInput && memorySteps.get(runtimeInput) === origin &&
          origin.current(options) && checked.every(item => item?.turn === origin.turn && item.step === origin.step)
        if (needsAdmission && !stepCurrent()) {
          rejectRequest('memory-route-changed', '本轮模型或记忆接入已切换，请重新组装后发送')
        }
        const liveBinding = () => runtimeCurrent() && runtime.db === db && runtime.core?.writesFrozen === false &&
          !options.signal?.aborted && !!sessionKey && !!runtimeInput && runtimeInputs.read(sessionKey) === runtimeInput
        const recordResponse = () => {
          if (!liveBinding() || !stepCurrent() || !binding?.accepted()) return
          db.transaction(() => {
            recheckMemory()
            for (const manifest of checked) {
              if (!manifest || manifest.sessionId !== sessionKey) continue
              recordRecallResponse(db, manifest, () => liveBinding() && stepCurrent() &&
                injectionManifests.get(manifest.requestId) === manifest && manifest.access?.isCurrent() !== false)
            }
          })
        }
        const recheckMemory = () => {
          const currentGrant = sessionKey ? conversationRecallRequests.get(sessionKey) : undefined
          if (!projectionsCurrent() ||
              scopeConversationRecall(requestMessages, currentGrant).removed > 0 ||
              (recall.keptGrant && currentGrant !== grant)) {
            rejectRequest('recall-expired', '对话记忆授权已变化，请重新发送')
          }
          const current = verifyFinal()
          if (!current.ok || current.strippedBlocks || current.strippedMessages ||
              current.verifiedRequestIds.length !== checked.length ||
              checked.some((manifest, index) => !manifest || current.verifiedRequestIds[index] !== manifest.requestId ||
                injectionManifests.get(manifest.requestId) !== manifest)) {
            rejectRequest('manifest-expired', '本轮记忆已失效，请重新发送')
          }
        }
        const initialPurpose = options.purpose
        let enteredHost = false
        let beginUsage: (() => void) | undefined
        const source = (async function* dispatch() {
          if (options.messages !== requestMessages) rejectRequest('messages-replaced', '模型请求已改变，已阻止发送')
          options.signal?.throwIfAborted()
          // Attribution, budget and stream wrappers run after the initial verification.
          // Re-read the exact request at the last synchronous boundary before next().
          if (checked.length || recall.keptGrant || projections.length) {
            if (!liveBinding() || options.sessionId !== sessionKey || options.purpose !== initialPurpose) {
              rejectRequest('memory-binding-expired', '本轮记忆授权已变更，请重新发送')
            }
            recheckMemory()
          }
          if (needsAdmission) {
            if (!gate || !persona) rejectRequest('host-admission-unavailable', '当前宿主无法安全发送这次记忆，请重新发送')
            binding = bindMemoryTransport(gate, db, options, () => liveBinding() && stepCurrent() &&
              runtime.personaInit?.identityHash === persona && gate === transportAdmission(llmApi) &&
              options.sessionId === sessionKey && options.purpose === initialPurpose, recheckMemory, outcome => {
                for (const manifest of checked) {
                  if (manifest?.runId) deliveries.record(manifest.runId, manifest.requestId, outcome)
                }
              })
          }
          try {
            let pressure: ReturnType<HostContextMonitor['beforeRequest']>
            let pressureSession: object | undefined
            try {
              const session = sessionKey ? digestAgents?.get?.(sessionKey)?.session : undefined
              if (session && typeof session === 'object') {
                pressureSession = session
                pressure = contextMonitor.beforeRequest(session, options, () => {
                  if (!options.signal?.aborted) saveDesktopProgress(session, { type: 'pressure' })
                }, checked)
              }
            } catch {
              diagnostics.report('上下文组装', 'pressure-unavailable', '请求容量暂不可读')
            }
            if (pressure?.blocked) {
              throw new Error(blockedInputMessage(pressureSession && contextMonitor.forSession(pressureSession)))
            }
            beginUsage?.()
            enteredHost = true
            yield* observeChatStream(() => next() as AsyncIterable<unknown>, pressure, options.signal)
          } finally {
            binding?.close()
            if (!binding?.accepted()) for (const manifest of checked) if (manifest) injectionManifests.drop(manifest.requestId)
          }
        })()
        const actual = checked.length && result.mode === 'full' && (options.purpose === undefined || options.purpose === 'chat') && liveBinding()
          ? observeRecallResponse(source, recordResponse, () => logger.warn?.('[psyche] RECALL_RESPONSE_WRITE_FAILED'),
              chunk => binding?.attemptFor(chunk) ?? null)
          : source
        let identity: ReturnType<typeof hostUsageIdentity> = null
        if (sessionKey && runtimeInput && runtimeCurrent() && runtime.db === db) {
          try {
            const agent = digestAgents?.get?.(sessionKey) as Parameters<typeof runtimeInputs.readForAgent>[0]
            if (agent && runtimeInputs.readForAgent(agent) === runtimeInput) {
              const qq = qqSession ? resolveQqUsageAccess({ agent, signal: options.signal }) : null
              const trustedQq = qq?.kind === 'qq' && qq.accountId === qqAccountOfSession(sessionKey) ? qq : null
              const persona = !qqSession && cfg.persona?.enabled !== false ? readPersona({
                dataDir: runtime.dataDir, maxChars: cfg.persona?.maxChars ?? 6000, maxTokens: cfg.persona?.maxTokens ?? 3000,
              }) : null
              identity = hostUsageIdentity(options, { platform: runtimeInput.platform, sessionId: sessionKey,
                delegated: !qqSession && delegationOfAgent(agent) !== false,
                personaText: persona?.status === 'ready' ? persona.text : undefined, qq: trustedQq })
            }
          } catch { logger.warn?.('[psyche][usage] HOST_USAGE_ATTRIBUTION_UNAVAILABLE') }
        }
        const observe = () => identity ? observeHostUsage(actual, options, identity, () => runtime.db === db ? db : null,
          () => logger.warn?.('[psyche][usage] HOST_USAGE_WRITE_FAILED'), () => enteredHost, usageWriter, begin => { beginUsage = begin }) : actual
        if (managedPersona) {
          const inputSignal = sessionKey === null ? null : personaTurns.inputSignal(sessionKey, requestMessages)
          if (!sessionKey || !inputSignal || identity?.category !== 'pet' || options.tools?.length) {
            throw new PsycheError(CODE.finalCheck, '独立人格对话的授权、人格或工具限制校验失败')
          }
          const signal = options.signal ? AbortSignal.any([options.signal, inputSignal]) : inputSignal
          const { model, provider, maxTokens, system, purpose } = options
          const beforeDispatch = () => {
            if (!liveBinding() || options.messages !== requestMessages || options.sessionId !== sessionKey ||
                options.tools?.length || options.model !== model || options.provider !== provider ||
                options.maxTokens !== maxTokens || options.system !== system || options.purpose !== purpose ||
                personaTurns.inputSignal(sessionKey, requestMessages) !== inputSignal) {
              rejectRequest('persona-binding-expired', '独立人格对话已变更，请重新发送')
            }
            recheckMemory()
          }
          yield* budgetManagedModelStream(observe(), options, signal, activityBudget, () => {
            if (runtime.db !== db || !ecosystemReady() || runtime.core?.writesFrozen !== false) {
              throw new PsycheError(CODE.finalCheck, '独立人格对话已失效')
            }
          }, beforeDispatch)
          return
        }
        yield* observe()
      })()
    }
    // cordis 运行时支持 { prepend: true }（E5.5-A 已实测），但类型声明只写了两个参数。
    const on = ctx.on as unknown as (
      name: string,
      listener: (...args: unknown[]) => unknown,
      options?: { prepend?: boolean },
    ) => (() => void) | undefined
    const off = on('llm/stream', listener, { prepend: true })
    return () => {
      off?.()
    }
  }, 'dsh-psyche.final-check()')

  ctx.effect(() => {
    const offDisposed = ctx.on('session/disposed', (session: unknown) => {
      const id = (session as { id?: unknown } | null)?.id
      if (typeof id === 'string') {
        const live = digestAgents?.get?.(id)?.session
        if (!live || live === session) {
          conversationRecallRequests.delete(id)
          recallMetaBySession.delete(id)
          recallTurnSeen.delete(id)
        }
      }
      if (session && typeof session === 'object') {
        desktopPolicy.endSession(session)
        contextMonitor.release(session)
        captureHost.release(session)
      }
      turnExpression.drop(session)
      activityForeground.release(session)
    })
    let modelObserved = false
    const offModel = ctx.on('agent/assistant-stream', (payload: unknown) => {
      const frame = (payload as { frame?: unknown } | undefined)?.frame
      if (modelObserved || !frame || typeof frame !== 'object' || sessionIdOf(payload) === null || !runtimeCurrent()) return
      hostDoctor.observe('model')
      modelObserved = true
    })
    const off = ctx.on('session/event', (session: unknown, event: unknown) => {
      const seq = (event as { seq?: unknown } | null)?.seq
      if (session && typeof session === 'object' && typeof seq === 'number' && Number.isSafeInteger(seq) &&
          seq > (compactionHeads.get(session) ?? 0)) compactionHeads.set(session, seq)
      const previousTurn = activityForeground.turnId(session)
      activityForeground.observe(session, event)
      if (activityForeground.turnId(session) !== previousTurn) turnExpression.drop(session)
      const eventType = (event as SessionEventLike)?.type
      const emittingId = (session as SessionLike)?.id
      const liveSession = emittingId ? digestAgents?.get?.(emittingId)?.session : undefined
      const currentSource = !liveSession || liveSession === session
      if (currentSource && runtimeCurrent() && (eventType === 'turn/start' || eventType === 'tool/result' || eventType === 'turn/end' ||
          eventType === 'compaction/start' || eventType === 'compaction/end')) {
        contextMonitor.event(session, event)
      }
      const turn = ((event as SessionEventLike)?.data as { turn?: number } | undefined)?.turn
      const late = eventType === 'turn/end' ? (previousTurn === null || activityForeground.turnId(session) === previousTurn) :
        typeof turn === 'number' && activityForeground.turnId(session, turn) === null
      if (currentSource && (eventType === 'tool/result' || eventType === 'compaction/start' ||
          eventType === 'compaction/end' || (!late && (eventType === 'tool/call' || eventType === 'turn/end')))) {
        // A late receipt can reconcile its original call, never snapshot the new turn.
        saveDesktopProgress(session, event as SessionEventLike, undefined, eventType === 'tool/result' && late)
      }
      if (eventType === 'turn/start' || eventType === 'turn/end') seaTurn = null
      // D-2 owns group Source/outputs. Never duplicate the batch projection via desktop Capture/Ghost.
      if(typeof (session as SessionLike)?.id==='string'&&(session as SessionLike).id!.startsWith('qq-group-'))return
      captureHost.handle(session as SessionLike, event as SessionEventLike)
      ghostHost?.handle(session as SessionLike, event as SessionEventLike)
      const fact = event as SessionEventLike
      const sessionId = (session as SessionLike).id
      if (runtimeCurrent() && typeof sessionId === 'string' && sessionId.length > 0) {
        const identity = runtimeInputs.read(sessionId)
        const registeredSession = digestAgents?.get?.(sessionId)?.session
        if (!identity && session && typeof session === 'object' && registeredSession === session &&
            (fact.type === 'turn/start' || fact.type === 'turn/end')) {
          // On startup the host can start the turn while its trusted channel binding is still resolving.
          // Only assign a persisted desktop receipt here. Prompt access still requires the completed binding.
          compactionContinuity.observe(sessionId, session, event, () => null, activityForeground.turnId(session))
        }
        const compactionTurn = fact.type === 'compaction/end' ? (fact.data as { turn?: unknown } | undefined)?.turn : undefined
        if (identity?.platform === 'desktop' && (!registeredSession || registeredSession === session) &&
            compactionContinuity.observe(sessionId, identity, event, () => {
          const db = runtime.db
          if (!db) return null
          const binding = readActiveProjectBinding(db, sessionId, 'main', 'desktop')
          if (!binding) return null
          const grant = projectMemory.prepare(sessionId, sessionProjectBranch(db, binding))
          if (!grant || grant.bindingId !== binding.bindingId || grant.generation !== binding.generation) return null
          const brief = buildProjectBrief({ db, sessionId, projectId: grant.projectId,
            branchKey: grant.branchKey, allowSameSessionManualEvidence: true, isCurrentPersonalAccess: () => runtimeCurrent() &&
              runtimeInputs.read(sessionId) === identity && projectMemory.current(grant) })
          return brief.text && brief.checkpointId && brief.revision !== null
            ? { projectId: grant.projectId, bindingId: grant.bindingId, generation: grant.generation,
              checkpointId: brief.checkpointId, revision: brief.revision }
            : null
        }, activityForeground.turnId(session, typeof compactionTurn === 'number' ? compactionTurn : undefined))) {
          contextMonitor.verified(session, event)
          hostDoctor.observe('compaction')
        }
      }
      // 每轮开始时补一次历史：Ghost 只补上一轮 user，Recovery Scanner 按 Cursor 顺序补缺口。
      if (fact.type === 'turn/start' && typeof sessionId === 'string' && sessionId.length > 0) {
        scheduleRecoveryScan(sessionId)
      }
    })
    return () => {
      // 卸载顺序：先停止接收，再排空队列；数据库由宿主在更外层关闭，这里只负责把手上的活干完。
      captureHost.stop()
      void captureHost.drain().catch(() => undefined)
      ghostHost?.stop()
      void ghostHost?.drain().catch(() => undefined)
      recoveryScanner?.stop()
      compactionContinuity.clear()
      activityForeground.stop()
      try {
        offDisposed()
        offModel()
        off()
      } catch {
        // 宿主已经在拆了
      }
    }
  }, 'dsh-psyche.capture()')

  // ── 系统提示段落（§10 的 P1 缩水版：只给写入门槛，不做七段注入）──
  // 开关是「偏好」而不是配置：面板里的 switch 一拨就重新挂/摘，不用重启。
  // 优先级：prefs.promptSection 为 null 表示「没表过态」→ 退回配置里的 prompt.section；
  // 只有 false 才是用户主动关。这个 ?? 与 !== false 的组合别改，写反会让「关掉」自己变回开。
  const promptEnabled = (): boolean => runtime.prefs.promptSection ?? cfg.prompt?.section !== false
  // promptApi：宿主有没有 systemPrompt 服务；promptDispose：当前是否已挂（拿它当状态标记）。
  let promptApi: Context['systemPrompt'] | null = null
  let promptDispose: (() => void) | null = null
  const syncPromptSection = (): void => {
    if (!promptApi) return
    const want = promptEnabled()
    // 只在状态真的变化时动作：同名 section 重复注册会抛，所以 promptDispose 兼作「已挂」判断。
    if (want && !promptDispose) {
      promptDispose =
        promptApi.section({
          name: 'psyche-memory',
          order: cfg.prompt?.order ?? 60,
          // text 用回调而不是字符串：每轮装配都取一次，将来换动态内容不用改挂载逻辑。
          text: () => PROMPT_SECTION,
          interpolate: false,
        }) ?? null
      return
    }
    // 先清本地标记再 dispose：dispose 若重入 syncPromptSection，不会再拿到已释放的句柄。
    if (!want && promptDispose) {
      const dispose = promptDispose
      promptDispose = null
      try {
        dispose()
      } catch {
        // 宿主已经在拆了
      }
    }
  }
  // ── P3-A B3-2：Mood 语气 Context（动态、同步、只读）──
  // 与 psyche-memory Section 分开：Section 是固定纪律段，Context 是每轮组装的动态快照。
  // mood.enabled 是 Mood 功能总开关：关闭时 B2 不写、B3 不注册；库里的状态保留，重开后按时间衰减。
  let toneDispose: (() => void) | null = null
  const readMoodValues = (): Record<string, number> | null => {
    const db = runtime.db
    if (db === null) return null
    return loadMood(db).values
  }
  const onMoodToneError = (error: unknown): void => {
    logger.warn?.(
      `[psyche] mood 语气读取失败，已降级为平稳：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const syncMoodToneContext = (): void => {
    if (!promptApi) return
    const want = cfg.mood?.enabled !== false
    if (want && !toneDispose) {
      // 同步只读：每次 assembly 取当前有效值；不 await runtime.ready、不建库、不写库。
      const registration = registerMoodToneContext({
        api: promptApi,
        enabled: true,
        readValues: readMoodValues,
        onError: onMoodToneError,
      })
      toneDispose = registration?.dispose ?? null
      return
    }
    if (!want && toneDispose) {
      const dispose = toneDispose
      toneDispose = null
      try {
        dispose()
      } catch {
        // 宿主已经在拆了
      }
    }
  }
  // ── P3-B-3：关系 Context（只读、同步、失败空串）──
  // 与记忆块、语气块并列的独立 Context；每轮从 assembly.agent 重新解析可信 Contact，
  // 不按 Agent 缓存。relationship.enabled 是总开关：关闭时注销注册。
  let relationshipDispose: (() => void) | null = null
  const onRelationshipError = (error: unknown): void => {
    logger.warn?.(
      `[psyche] 关系背景读取失败，本轮不注入：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const resolveQqRelationship = (agent: { id?: string; session?: { id?: string } }) => {
    const access = resolveMemoryAccess({ agent })
    if (access?.kind !== 'qq' || access.scope.surface !== 'private' || !access.scope.contactId || !access.isCurrent()) return null
    return { contactId: access.scope.contactId, platform: 'qq' }
  }
  const syncRelationshipContext = (): void => {
    if (!promptApi) return
    const want = cfg.relationship?.enabled !== false
    if (want && !relationshipDispose) {
      const registration = registerRelationshipContext({
        api: promptApi,
        enabled: () => true,
        resolve: resolveQqRelationship,
        readBrief: (contactId, at) => {
          const core = runtime.core
          if (core === null) throw new Error('core 尚未就绪')
          return core.readRelationshipBrief(contactId, { now: at })
        },
        onError: onRelationshipError,
      })
      relationshipDispose = registration?.dispose ?? null
      return
    }
    if (!want && relationshipDispose) {
      const dispose = relationshipDispose
      relationshipDispose = null
      try {
        dispose()
      } catch {
        // 宿主已经在拆了
      }
    }
  }
  // ── P5-1b：人格原文 Context（只读、按 Agent 可信绑定、失败空串）──
  // 只对存在 Psyche 可信绑定的 Agent 注入；其他 Agent/Profile 返回空串。
  // dataDir 用读取时值，避免服务先于 ready 注册时拿到空路径。
  let personaDispose: (() => void) | null = null
  const onPersonaError = (error: unknown): void => {
    diagnostics.report('人格加载', 'projection-failed', '跳过人格注入', error)
  }
  // P7-1：Section、waterfall、Context、Composer 共用这一份判定与快照。
  const personaGate = createPersonaAgentGate((agent) => runtimeInputs.readForAgent(agent))
  /** 第 29 轮：宿主记在 agent.meta 上的委派信息（origin / delegationDepth）。 */
  const agentMetaOf = (agent: unknown): unknown => (agent as { meta?: unknown } | null | undefined)?.meta
  /**
   * 关系信号要记到谁头上。
   *
   * 信号需有当前可信会话。个人桌面无 Contact 时可用桌面 Owner，QQ 只接收本轮私聊绑定。
   */
  const resolveAffectContact = (agent: unknown): string | null => {
    const access = resolveMemoryAccess({ agent })
    if (!access?.isCurrent() || (access.kind === 'qq' && access.scope.surface !== 'private')) return null
    // 归属判定抽在 planAffectContact 里（可测）：委派、非用户消息、有绑定但没
    // contactId 三种都直接跳过，都不查库。这里只负责「桌面主人是谁」那一步 I/O。
    const bound = channelBindingOf(agent)
    const plan = planAffectContact({
      delegated: delegationOfAgent(agent),
      hasBinding: access.kind === 'qq' || access.scope.platform !== 'desktop' || bound?.contactId != null,
      boundContactId: bound?.contactId ?? null,
      messageKind: 'user',
    })
    if (plan.kind === 'skip') return null
    if (plan.kind === 'bound') return plan.contactId
    const db = runtime.db as { get?: <T>(sql: string, params?: unknown[]) => T | undefined } | null
    if (db === null) return null
    try {
      const row = db.get?.<{ contact_id: string }>(
        `SELECT contact_id FROM contacts WHERE platform = 'desktop' ORDER BY created_at LIMIT 1`,
      )
      return typeof row?.contact_id === 'string' && row.contact_id.length > 0 ? row.contact_id : null
    } catch {
      return null
    }
  }
  /**
   * 第 29 轮：QQ 侧的可信身份来自 RuntimeInput 绑定（Adapter 声明、Core 解析），
   * 不从会话标识里猜。桌面会话本来就没有 Adapter 绑定，`readForAgent` 返回 null，
   * 由 `resolveSessionChannel` 退回形状判定。
   */
  const channelBindingOf = (agent: unknown): ChannelBinding | null => {
    const bound = runtimeInputs.readForAgent((agent ?? null) as never)
    if (bound === null) return null
    let stableUserId: string | null = null
    const db = runtime.db as { get?: <T>(sql: string, params?: unknown[]) => T | undefined } | null
    if (db !== null && bound.contactId !== null) {
      try {
        const row = db.get?.<{ stable_user_id: string }>(
          'SELECT stable_user_id FROM contacts WHERE contact_id = ?',
          [bound.contactId],
        )
        stableUserId = row?.stable_user_id ?? null
      } catch {
        stableUserId = null
      }
    }
    return {
      platform: bound.platform,
      contactId: bound.contactId,
      groupId: bound.groupId ?? null,
      stableUserId,
    }
  }
  const personaDominance = createPersonaDominance({
    enabled: () => cfg.persona?.enabled !== false,
    dominance: () => cfg.persona?.dominance === true,
    resolveAgent: personaGate,
    read: () =>
      readPersona({
        dataDir: runtime.dataDir,
        maxChars: cfg.persona?.maxChars ?? 6000,
        maxTokens: cfg.persona?.maxTokens ?? 3000,
      }),
    onError: onPersonaError,
  })
  // P7-2：人格/表达与 Composer 共用同一份表达文案；预算按实际拼接长度扣减。
  const dominanceExpressionText = (
    assembly?: { agent?: { id?: string; session?: { id?: string } } },
  ): string =>
    cfg.persona?.expression === false
      ? ''
      : expressionTextFor(moodBehaviorStateFor(assembly?.agent)?.band)
  let personaAssembleOff: (() => void) | null = null
  const syncPersonaContext = (): void => {
    if (!promptApi) return
    const want = cfg.persona?.enabled !== false
    if (want && !personaDispose) {
      const registration = registerPersonaContext({
        api: promptApi,
        onProjection: diagnostics.persona,
        dataDir: () => runtime.dataDir,
        enabled: true,
        maxChars: cfg.persona?.maxChars ?? 6000,
        maxTokens: cfg.persona?.maxTokens ?? 3000,
        resolveAgent: personaGate,
        suppress: (assembly) => personaDominance(assembly as never) !== null,
        onError: onPersonaError,
      })
      personaDispose = registration?.dispose ?? null
      return
    }
    if (!want && personaDispose) {
      const dispose = personaDispose
      personaDispose = null
      try {
        dispose()
      } catch {
        // 宿主已经在拆了
      }
    }
  }
  // 用 inject 而不是硬依赖：宿主没提供 systemPrompt 服务时插件照常启动，只是不注入纪律。
  ctx.inject(['systemPrompt'], (sctx) => {
    promptApi = sctx.systemPrompt
    // effect 里挂、cleanup 里摘：宿主重载该服务时会整体重放这次挂载，
    // 所以 promptApi 必须跟着置空，否则下一次会往已销毁的 service 上挂。
    sctx.effect(() => {
      // P7-2：dominance 不注册 Section，全部在 waterfall 的 next() 之后一次性完成，
      // 失败时一个段都不加、宿主原文也不改，避免半接管。
      if (promptApi && cfg.persona?.dominance === true && cfg.persona?.enabled !== false) {
        const onAssemble = ctx.on as unknown as (
          event: string,
          listener: (
            assembly: never,
            context: never,
            next: () => Promise<never>,
          ) => Promise<never>,
          options: { prepend: boolean },
        ) => () => void
        personaAssembleOff = onAssemble(
          'system-prompt/assemble',
          async (_assembly, context, next) => {
            const assembled = await next()
            try {
              const projection = personaDominance(context as never)
              if (!projection || !projection.text) return assembled
              const agent = (context as { agent?: { id?: string; session?: { id?: string } } } | undefined)?.agent
              const expression = dominanceExpressionText(agent ? { agent } : undefined)
              const current = (assembled as { sections?: Array<{ name: string; text: string }> }).sections
              const injected = injectDominanceSections(current, projection.text, expression)
              if (!injected) return assembled
              return { ...(assembled as object), sections: injected } as never
            } catch {
              // 任一步失败都原样放行，不能让整轮系统提示装配断掉或半接管。
              return assembled
            }
          },
          { prepend: true },
        )
      }
      // P5-2b：启动模式在 apply 时读一次，两模式互斥。
      // 统一模式只注册 psyche-projections；legacy 模式完全沿用 P5-1 的四件套。
      const registerLegacy = (): void => {
        syncPromptSection()
        syncMoodToneContext()
        syncRelationshipContext()
        syncPersonaContext()
      }
      let projection: ProjectionController | null = null
      // Q5 渠道判定：回答「谁在问」时要知道 Owner 是谁（`ownerUin` 已提到外层，
      // 因为 pre-step 的日常召回也要用它）。
      if (promptApi && cfg.projection?.enabled !== false) {
        const assemblyAccess = (assembly?: ProjectionAssembly) => assembly?.snapshot
          ? assembly.snapshot.memory : resolveMemoryAccess({ agent: assembly?.agent })
        const readProjectProjection = (
          db: Db, agent: ProjectionAssembly['agent'], access: MemoryAccess, turnId: string | null,
        ): ProjectionProject | null => {
          const sessionId = agent?.session?.id
          if (!sessionId || !access.isCurrent()) return null
          const platform = briefPlatformFor(resolveSessionChannel(sessionId, ownerUin(), channelBindingOf(agent)))
          const identity = runtimeInputs.readForAgent(agent)
          if (platform === null || identity?.platform !== 'desktop') return null
          const binding = readActiveProjectBinding(db, sessionId, 'main', platform)
          if (!binding) return null
          if (!transportAdmission(llmApi)) return { text: '', checkpointId: null, revision: null, binding }
          const brief = buildProjectBrief({ db, sessionId, platform, projectId: binding.projectId,
            branchKey: sessionProjectBranch(db, binding), allowSameSessionManualEvidence: true,
            isCurrentPersonalAccess: access.isCurrent })
          if (!brief.text || !brief.checkpointId || brief.revision === null) {
            return { text: '', checkpointId: null, revision: null, binding }
          }
          const checkpoint: ContinuityPoint = { ...binding, checkpointId: brief.checkpointId, revision: brief.revision }
          const first = compactionContinuity.initialHint(identity, turnId, checkpoint)
          const wake = compactionContinuity.projectWake(sessionId, checkpoint, turnId)
          return { text: [wake?.text || first, brief.text].filter(Boolean).join('\n'), wakeStamp: wake?.stamp,
            checkpointId: brief.checkpointId, revision: brief.revision, binding }
        }
        const readGrowth = (db: Db, binding: object, usePreferences: boolean, current?: () => boolean) => {
          const text = readPersistedGrowthLine(db, PHASE_LABELS)
          if (!current) return { text, confirmedCount: null }
          const read = () => {
            // Owner-selected style directions use fixed labels only. Free text
            // from confirmed memories needs the same gate as structured recall.
            const changes = transportAdmission(llmApi) ? readConfirmedGrowthChanges(db, { limit: 3, requirePersonalEvidence: true })
              .map(row => ({ ...row, statement: formatConfirmedGrowthLine(row) })) : []
            if (!usePreferences) return changes
            try { return [...changes, ...expressions.select(db)] }
            catch (error) {
              diagnostics.report('上下文组装', 'expression-preferences-failed', '跳过长期表达偏好', error)
              return changes
            }
          }
          try {
            const confirmed = read()
            if (!confirmed.length) return { text, confirmedCount: 0 }
            const section = continuitySection(confirmed.map(row => row.statement).join('\n'))
            growthGrants.set(binding, { section, requiresAdmission: !!transportAdmission(llmApi), current: () => {
              if (!current()) return false
              const latest = read()
              return latest.length === confirmed.length && latest.every((row, index) =>
                row.candidateId === confirmed[index]?.candidateId && row.decidedAt === confirmed[index]?.decidedAt &&
                row.statement === confirmed[index]?.statement)
            } })
            return { confirmedCount: confirmed.length, text: [text, section].filter(Boolean).join('\n') }
          } catch (error) {
            diagnostics.report('上下文组装', 'growth-read-failed', '跳过已确认成长', error)
            return { text, confirmedCount: null }
          }
        }
        const relationshipProvider = createRelationshipContextProvider({
          enabled: () => cfg.relationship?.enabled !== false,
          resolve: resolveQqRelationship,
          readBrief: (contactId, at) => {
            const core = runtime.core
            if (core === null) throw new Error('core 尚未就绪')
            return core.readRelationshipBrief(contactId, { now: at })
          },
          onError: onRelationshipError,
        })
        // UI-5（第 223 轮③）：投影每轮记下剩余预算，词条注入据此收口；只在本进程内有效。
        slangBudgetStore = new SlangProjectionBudgetStore()
        projection = new ProjectionController({
          api: promptApi,
          slangBudget: slangBudgetStore,
          onError: (error) => {
            diagnostics.report('上下文组装', 'projection-failed', '跳过本次投影', error)
          },
          snapshot: (assembly) => {
            const agent = assembly?.agent
            const identity = runtimeInputs.readForAgent(agent)
            const persona = runtime.personaInit?.identityHash
            const memory = resolveMemoryAccess({ agent })
            const db = runtime.db
            if (!identity || !persona || !db || (memory && !memory.isCurrent())) return null
            const at = Date.now()
            const now = new Date(at)
            const turnId = activityForeground.turnId(agent?.session)
            const sessionId = agent?.session?.id
            const latestRecall = sessionId ? recallMetaBySession.get(sessionId) : undefined
            const recall = memory && turnId && latestRecall?.turnId === turnId
              ? { sourceIds: [...latestRecall.sourceIds], sessionRef: latestRecall.sessionRef, skipped: latestRecall.skipped } : null
            const ownDesktop = memory?.kind === 'personal' && identity.platform === 'desktop' &&
              identity.sessionId === sessionId && delegationOfAgent(agent) === false
            return captureProjectionSnapshot(db, () => {
              const canReadPersona = cfg.persona?.enabled !== false && personaGate(agent)
              const dominance = canReadPersona ? personaDominance(assembly as never) : null
              const dominant = dominance?.text
              const expression = dominant ? dominanceExpressionText(assembly) : ''
              const chars = dominant ? dominant.length + (expression ? expression.length + 1 : 0) : 0
              const budget = { maxChars: Math.max(0, PROJECTION_MAX_CHARS - chars),
                maxTokens: Math.max(0, PROJECTION_MAX_TOKENS - Math.ceil(chars * 1.2)) }
              const personaProjection = canReadPersona && !dominance
                ? readPersona({ dataDir: runtime.dataDir, maxChars: cfg.persona?.maxChars ?? 6000,
                  maxTokens: cfg.persona?.maxTokens ?? 3000 }) : null
              const personaConsistent = !canReadPersona || (dominance ?? personaProjection)?.hash === persona
              const personaText = personaProjection?.status === 'ready' ? personaProjection.text ?? '' : ''
              const mood = cfg.mood?.enabled === false ? null : loadMood(db, { now: now.toISOString() }).values
              const affect = cfg.mood?.enabled === false ? null : readContactAffectSync(db, memory?.scope.contactId, now)
              let project = ownDesktop ? readProjectProjection(db, agent, memory, turnId) : null
              let wakeCard = ''
              let wake: ContinuityGrant | null = null
              if (ownDesktop && sessionId &&
                  briefPlatformFor(resolveSessionChannel(sessionId, ownerUin(), channelBindingOf(agent))) === 'desktop') {
                if (project?.checkpointId) compactionContinuity.desktopHint(identity, turnId)
                else wake = compactionContinuity.desktopWake(sessionId, identity, turnId)
              }
              const section = project?.text ? continuitySection(project.text, project.wakeStamp) : wake?.section
              if (section && sessionId && memory && turnId) {
                const original = project
                continuityGrants.set(identity, { section, requiresAdmission: !!project?.text, current: () => {
                  if (!runtimeCurrent() || runtime.db !== db || runtimeInputs.read(sessionId) !== identity ||
                      activityForeground.turnId(agent?.session) !== turnId || !memory.isCurrent() ||
                      delegationOfAgent(agent) !== false || runtime.personaInit?.identityHash !== persona) return false
                  if (wake && (!wake.current() ||
                      briefPlatformFor(resolveSessionChannel(sessionId, ownerUin(), channelBindingOf(agent))) !== 'desktop')) return false
                  const latest = readProjectProjection(db, agent, memory, turnId)
                  return latest?.binding.bindingId === original?.binding.bindingId &&
                    latest?.binding.generation === original?.binding.generation && latest?.checkpointId === original?.checkpointId &&
                    latest?.revision === original?.revision && latest?.wakeStamp === original?.wakeStamp && latest?.text === original?.text
                } })
                if (project?.text) project = { ...project, text: section }
                else wakeCard = section
              } else {
                continuityGrants.delete(identity)
                if (project?.text) project = { ...project, text: '' }
              }
              growthGrants.delete(identity)
              const turnStyle = ownDesktop && canReadPersona && cfg.persona?.expression !== false && agent?.session
                ? turnExpression.read(agent.session, turnId) : ''
              const growth = memory?.kind === 'personal' ? readGrowth(db, identity, canReadPersona && !turnStyle,
                ownDesktop && sessionId && turnId ? () => runtimeCurrent() && runtime.db === db &&
                  runtimeInputs.read(sessionId) === identity && runtime.personaInit?.identityHash === persona &&
                  activityForeground.turnId(agent?.session) === turnId && delegationOfAgent(agent) === false &&
                  memory.isCurrent() : undefined) : null
              intentionGrants.delete(identity)
              let intention: ContinuityGrant | null = null
              if (transportAdmission(llmApi) && cfg.projection?.intention && canReadPersona &&
                  memory?.kind === 'personal' && sessionId && turnId) {
                const planAccess: ProjectPlanAccess | null = project?.checkpointId
                  ? { ...project.binding, sessionId, isCurrent: memory.isCurrent } : null
                try {
                  intention = intentionGrant(db, planAccess, () => runtimeCurrent() && runtime.db === db &&
                    runtimeInputs.readForAgent(agent) === identity && runtime.personaInit?.identityHash === persona &&
                    activityForeground.turnId(agent?.session) === turnId && personaGate(agent) && memory.isCurrent())
                  if (intention) intentionGrants.set(identity, intention)
                } catch (error) {
                  diagnostics.report('上下文组装', 'intention-read-failed', '跳过本次意愿', error)
                }
              }
              const capabilities = ownDesktop ? ecosystem.list().filter(item => item.status === 'active')
                .flatMap(item => item.capabilities.filter(offer => offer.available).map(({ kind, apiVersion, operations }) =>
                  ({ kind, apiVersion, operations: [...operations] }))) : null
              const webActivity = ownDesktop ? readWebActivity(db, 'main', at, cfg.activity?.webReadsPer24Hours) : null
              const activity = webActivity ? { active: webActivity.active, used: webActivity.used, limit: webActivity.limit,
                scheduled: activitySchedule.pendingState ?? durableWebSchedule.pendingState } : null
              return { at, turnId, personaRevision: persona, personaText, memory, recall, project, wakeCard, growth,
                intention: intention?.section ?? null, mood, affect, turnStyle,
                capabilities, activity, budget,
                isCurrent: () => {
                  if (!personaConsistent || !runtimeCurrent() || runtime.db !== db || runtime.personaInit?.identityHash !== persona ||
                      runtimeInputs.readForAgent(agent) !== identity || turnId !== activityForeground.turnId(agent?.session) ||
                      memory?.isCurrent() === false || (intention && !intention.current())) return false
                  if (!project || !sessionId) return true
                  const active = readActiveProjectBinding(db, sessionId, 'main', 'desktop')
                  return active?.bindingId === project.binding.bindingId && active.generation === project.binding.generation
                },
              }
            })
          },
          // Q5-E：只读组装回执。采样点在 ProjectionController 里——
          // 只有那里同时知道「这块有没有被保留」和「最终占了多少字符」。
          receipts: assemblyReceipts,
          receiptMeta: (assembly) => {
            const sessionId = assembly?.agent?.session?.id ?? null
            // 委派信号改从会话 header 读（第 36 轮）：宿主把深度持久化在
            // `SessionHeader.delegationDepth`，`origin` 作否定信号兜底。
            const delegatedFlag = delegationOfAgent(assembly?.agent)
            const header = (assembly?.agent?.session as { header?: { delegationDepth?: unknown; origin?: unknown } } | undefined)?.header
            const delegated = delegatedFlag === true
            const delegatedBy: 'session.header.depth' | 'session.header.origin' | 'none' =
              typeof header?.delegationDepth === 'number' && header.delegationDepth > 0
                ? 'session.header.depth'
                : header?.origin === 'subagent'
                  ? 'session.header.origin'
                  : 'none'
            let channel: 'desktop' | 'owner-private' | 'other' | 'unknown' = 'unknown'
            if (sessionId !== null && sessionId.length > 0) {
              try {
                channel = resolveSessionChannel(sessionId, ownerUin(), channelBindingOf(assembly?.agent)).kind
              } catch {
                channel = 'unknown'
              }
            }
            return {
              channel,
              delegated,
              delegatedBy,
              turnId: activityForeground.turnId(assembly?.agent?.session),
              recallSkipped: 'not-called',
            }
          },
          sources: {
            // P5-R：隐私/Scope 纪律是必需层，不随普通 prompt.section 偏好关闭。
            discipline: () => PROMPT_SECTION,
            persona: (assembly) => assembly?.snapshot?.personaText ?? '',
            growth: (assembly) => assembly?.snapshot?.growth?.text ?? '',
            mood: (assembly) => {
              if (cfg.mood?.enabled === false) return ''
              const values = assembly?.snapshot ? assembly.snapshot.mood : readMoodValues()
              if (values === null) return ''
              const state = moodBehaviorStateFor(assembly?.agent)
              if (state === null) return renderMoodProjection('balanced', projectMoodTone(values).tone)
              // P5-R-4x：只从 Host 可信绑定取 contactId；读不到 Affect 就按 0，
              // 不回退上一轮、不跨 Contact，也不改变 Scope/Disclosure。
              const access = assemblyAccess(assembly)
              const affect = assembly?.snapshot ? assembly.snapshot.affect : readContactAffectSync(
                runtime.db,
                access?.isCurrent() ? access.scope.contactId : null,
              )
              const behavior = computeMoodBehavior(
                { mood: values, affect, turn: moodTurnClock.get(assembly?.agent) },
                state,
              )
              const tone = projectMoodTone(values).tone
              return renderMoodProjection(behavior.band, tone === '平稳' ? '' : tone)
            },
            relationship: (assembly) => relationshipProvider.text(assembly ?? {}),
            wakeCard: (assembly) => assembly?.snapshot?.wakeCard ?? '',
            projectBrief: (assembly) => assembly?.snapshot?.project?.text ?? '',
            // Q5-F：日常原话召回**已从这里撤下**，改在 `agent/pre-step` 注入。
            // 原因：这条路上拿不到本轮用户问题（`ProjectionAssembly` 只有会话 id，
            // `SessionSurface` 只给事件序号），只能退化成「取最近一轮」，真机上把
            // 「别人问过同一句话 + 答不知道」顶进了提示。Composer 与 pre-step
            // 必须同一批切换，否则一轮会注入两次。
            intention: (assembly) => assembly?.snapshot?.intention ?? '',
          },
        })
        if (!projection.start()) {
          projection = null
          registerLegacy()
        }
      } else {
        registerLegacy()
      }
      return () => {
        projection?.dispose()
        moodBehaviorStates.clear()
        moodTurnClock.clear()
        const dispose = promptDispose
        const tone = toneDispose
        const relationship = relationshipDispose
        const persona = personaDispose
        const assembleOff = personaAssembleOff
        promptDispose = null
        toneDispose = null
        relationshipDispose = null
        personaDispose = null
        personaAssembleOff = null
        promptApi = null
        try {
          dispose?.()
        } catch {
          // 同上
        }
        try {
          tone?.()
        } catch {
          // 同上
        }
        try {
          relationship?.()
        } catch {
          // 同上
        }
        try {
          persona?.()
        } catch {
          // 同上
        }
        try {
          assembleOff?.()
        } catch {
          // 同上
        }
      }
    }, 'dsh-psyche.prompt()')
  })

  // ── 服务接口（§13.2）───────────────────────────────────────
  // 注册成 ctx.psyche：通道插件、面板、桌面端都靠它调能力。
  // 服务对象只持有 runtime 引用，boot 失败时每个方法都会抛（不会静默返回空）。
  ctx.plugin(createServiceClass(runtime))

  // ── 面板路由（读数据 + 写视图偏好；插件行为配置仍走宿主设置页）────
  // 六条路由都挂在这个 inject 里：宿主没有 webServer（纯 CLI）时整块跳过，不报错。
  ctx.inject(['webServer'], (sctx) => {
    // 统一 JSON 响应：面板只按 JSON 解析，所以 header 在这里一次性兜住。
    // setHeader / end 用可选调用是因为不同宿主版本给的响应对象形状略有差异（测试里是 mock）。
    // no-store：面板会反复轮询，缓存住会让人以为「改完没生效」。
    const send = (response: HttpResponse, statusCode: number, body: unknown): void => {
      response.statusCode = statusCode
      response.setHeader?.('content-type', 'application/json; charset=utf-8')
      response.setHeader?.('cache-control', 'no-store')
      response.end?.(JSON.stringify(body))
    }
    // 成功路径就是 200 + JSON，单独抽出避免每个 handler 都重复写 200。
    const sendJson = (response: HttpResponse, body: unknown): void => send(response, 200, body)
    // 500 统一出口：浏览器只拿到稳定 code + 普通说明；完整异常写服务端日志。
    // 不把 error.stack / detail / 绝对路径放进响应体（P4-A-5 安全整改）。
    const sendServerError = (response: HttpResponse, label: string, error: unknown): void => {
      logger.error?.(`[psyche] ${label}：${errorText(error)}`)
      send(response, 500, httpErrorBody(error))
    }
    // QQ-UI-0a：管理写入口的统一授权闸门（GPT 第 107/108 轮 A3）。
    // 校验顺序：方法 → Content-Type → Host(回环) → Origin(精确) → capability token。
    // 拒收时只回稳定 code，不回令牌、不回具体匹配到哪一位。
    let adminOriginDiagnosticLogged = new Set<string>()
    const guardAdmin = (
      request: unknown,
      response: HttpResponse,
      options: { method?: string; requireToken?: boolean; requireSessionHeader?: boolean } = {},
    ): boolean => {
      const decision = checkAdminRequest(
        request as Parameters<typeof checkAdminRequest>[0],
        {
          token: qqAdminToken.token,
          method: options.method ?? 'POST',
          requireToken: options.requireToken,
          requireSessionHeader: options.requireSessionHeader,
        },
      )
      if (decision.ok) {
        // 成功路径的分动作诊断（评审第 3/4 轮）：握手与写请求各记一条，进程内各一次。
        // 只记 Origin / Sec-Fetch-Site 的档位，不记头值、不记令牌。
        // 宿主 browser.fetch 到底带不带这两个头，看这两条日志。
        const kind = options.requireSessionHeader === true ? 'handshake' : 'write'
        if (!adminOriginDiagnosticLogged.has(kind)) {
          adminOriginDiagnosticLogged.add(kind)
          const classes = classifyAdminRequestOrigin(request as Parameters<typeof classifyAdminRequestOrigin>[0])
          const line = `[psyche][qq] 管理请求放行(${kind})：origin=${classes.origin} sec-fetch-site=${classes.fetchSite}`
          // 同时进 QQ 管理页的 ring buffer（人就在那一页点「启动」，看得到）与宿主日志。
          qqLogs.push('info', line, new Date())
          logger.debug?.(line)
        }
        return true
      }
      // 拒绝时记一条只含头名的 warn：客户端（宿主 browser.fetch）实际带了哪些头，
      // 只有这一条能看出来；头值一律不记，令牌也不会进日志。
      const rawRequest = request as { method?: string; url?: string }
      logger.warn?.(
        `[psyche][qq] 管理请求被拒：${rawRequest.method ?? 'GET'} ${rawRequest.url?.split('?')[0] ?? ''} code=${decision.code} headers=[${adminRequestHeaderNames(request as Parameters<typeof adminRequestHeaderNames>[0])}]`,
      )
      send(response, 403, { ok: false, error: { code: `E_ADMIN_${decision.code}`, message: decision.message } })
      return false
    }
    // 读请求体：优先用宿主已经解析好的 request.body（少数中间件会代劳），
    // 否则自己收流。只在「是对象」时接受——数组/字符串/null 都按空对象处理，
    // 让 handler 的键判断逻辑成为唯一的形状校验点。
    const readJsonBody = (request: HttpRequest): Promise<Record<string, unknown>> =>
      new Promise((resolveBody, rejectBody) => {
        if (request.body && typeof request.body === 'object') {
          resolveBody(request.body as Record<string, unknown>)
          return
        }
        // 没有 stream 接口（或测试桩）时不要挂死：直接当空体，交给上层报「没有可写的键」。
        if (typeof request.on !== 'function') {
          resolveBody({})
          return
        }
        const chunks: string[] = []
        request.on('data', (chunk) => {
          chunks.push(typeof chunk === 'string' ? chunk : String(chunk ?? ''))
        })
        request.on('end', () => {
          const text = chunks.join('').trim()
          // 空体是合法输入（例如「一键恢复默认」将来可能不带 payload），返回 {} 而不是报错。
          if (!text) {
            resolveBody({})
            return
          }
          try {
            const parsed: unknown = JSON.parse(text)
            resolveBody(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {})
          } catch (error) {
            // 语法错误要 reject 出去：handler 会回 400，别静默吞成 {} 让前端以为写成功了。
            rejectBody(error instanceof Error ? error : new Error('请求体不是合法 JSON'))
          }
        })
        // 连接中断不 reject：上层只需要「没有可用字段」这个结果，错误刷屏没意义。
        request.on('error', () => resolveBody({}))
      })

    // 披露授权的宿主入口（E5.5-E1）：签发 / 撤销 / 只读审计。
    // 这是 Owner 路由，不是模型工具——tools.ts 里没有也不应有 grantDisclosure。
    const grantRoutes = buildGrantRoutes({
      ready,
      core: () => runtime.core,
      unavailable: () =>
        runtime.bootError ? `记忆引擎没起来：${runtime.bootError instanceof Error ? runtime.bootError.message : String(runtime.bootError)}` : '记忆引擎还没准备好',
      logger,
      send,
      sendJson,
      readJsonBody,
    })

    // C2-C：本轮「记忆上下文」的只读回执（turnTail 标签展开用）。
    // 已组装和已发送分开，当前宿主能力不能推断历史请求的发送结果。
    const injectionRoutes = buildInjectionRoutes({
      ready, deliveries,
      hostLocalRecallOnly: () => !transportAdmission(llmApi),
      db: () => runtime.db,
      unavailable: () => '记忆引擎还没准备好',
      channelAccess: session => {
        const agent = digestAgents?.get?.(session) as Parameters<typeof runtimeInputs.readForAgent>[0]
        if (!agent || agent.session?.id !== session) return null
        const access = resolveMemoryAccess({ agent })
        return access?.kind === 'qq' && access.accountId === qqAccountOfSession(session)
          ? { access, dataDir: runtime.dataDir } : null
      },
      onReadError: error => diagnostics.report('记忆回执', 'receipt-read-failed', '暂时无法展示', error),
      logger,
      send,
      sendJson,
    })

    // 「记住这条」按钮（P2 remember-button）：只收 sessionId + assistantMessageId。
    // 身份从 RuntimeInput 取、正文从会话事件取，客户端不能指定 Contact/正文/kind/披露。
    const rememberRoutes = registerRememberRoutes({
      ready,
      deps: async () => {
        const instance = runtime.core
        if (instance === null) return null
        const persistence = ctx.get?.('sessionPersistence') as RememberPersistence | undefined
        return {
          core: async () => instance as never,
          runtimeInputs: { read: (sessionId: string) => runtimeInputs.read(sessionId) ?? null },
          persistence: persistence ?? null,
        }
      },
      unavailable: () =>
        runtime.bootError
          ? `记忆引擎没起来：${runtime.bootError instanceof Error ? runtime.bootError.message : String(runtime.bootError)}`
          : null,
      logger,
      send,
      sendJson,
      readJsonBody,
    })

    // G1-A 手动交接（预览 / 保存 / 读取）。模型调用为零：预览只读库、保存只写 v32 七张表。
    const projectHandoffRoutes = registerProjectHandoffRoutes({
      ready,
      db: () => runtime.db,
      continuationAccess,
      continuationPeers: async sessionId => {
        const workspaces = (await readWorkspaceViews())?.filter(w => w.sessionIds.includes(sessionId))
        return workspaces?.length === 1 ? workspaces[0].sessionIds : []
      },
      desktopIdentity: (sessionId) => {
        const binding = runtimeInputs.read(sessionId)
        return runtimeCurrent() && binding?.platform === 'desktop' && !binding.groupId ? binding : null
      },
      unavailable: () =>
        runtime.bootError
          ? `记忆引擎没起来：${runtime.bootError instanceof Error ? runtime.bootError.message : String(runtime.bootError)}`
          : null,
      logger,
      send,
      sendJson,
      readJsonBody,
    })

    const inspectDesktop = (id: unknown, change?: Parameters<typeof sessionInventory>[2]) => sessionInventory(id, {
      agent: key => digestAgents?.get?.(key) as { session?: { id?: string } } | undefined,
      session: key => (ctx.get?.('sessions') as { get(key: string): unknown } | undefined)?.get(key),
      desktopBinding: agent => desktopBinding(agent, id),
      pressure: session => contextMonitor.forSession(session),
      tools: ctx.tools,
      policy: desktopGuard ? desktopPolicy : undefined,
    }, change)
    const routes: readonly HttpRoute[] = [
      {
        kind: 'exact', path: '/api/psyche/desktop-policy',
        handler(request, response) {
          if (!guardAdmin(request, response)) return
          response.setHeader?.('Cache-Control', 'no-store')
          const { sessionId, revision, watchOnly, compareRegion, blockObservation, stopRevision } = (request.body ?? {}) as Record<string, unknown>
          const current = () => desktopGuard && runtimeCurrent() && authenticatedOwner(request)?.isCurrent() === true
          if (!current() || typeof revision !== 'string' || typeof watchOnly !== 'boolean') {
            send(response, 400, { ok: false })
            return
          }
          if ((stopRevision !== undefined && (typeof stopRevision !== 'string' || !stopRevision ||
              compareRegion !== undefined || blockObservation !== undefined)) ||
              (compareRegion !== undefined && typeof compareRegion !== 'boolean') ||
              (blockObservation !== undefined && typeof blockObservation !== 'boolean')) {
            send(response, 400, { ok: false })
            return
          }
          const session = inspectDesktop(sessionId, { revision, watchOnly, current, compareRegion, blockObservation, stopRevision,
            ownerSignal: ownerHttp.signal() })
          if (!session) {
            send(response, 409, { ok: false })
            return
          }
          sendJson(response, { ok: true, session, desktopGuard })
        },
      },
      hostDoctorRoute({
        guard: guardAdmin,
        desktopGuard: () => desktopGuard,
        session: inspectDesktop,
        status: () => ({
          build: startupBuild,
          startedAt: runtime.startedAt,
          databaseSchema: runtime.db?.userVersion() ?? null,
          contextPressure: contextMonitor.latest,
          hostRuntime,
          memoryTransport: transportAdmission(llmApi)
            ? { mode: 'per-attempt', protocol: 'dsh.transport-admission/2' }
            : { mode: 'local-only', protocol: null },
          observation: observationInventory(ctx.tools, () => ctx.get?.('computerUse')),
          ...hostDoctor.status({
            ready: ecosystemReady(), guardInstalled: qqToolGuardAvailable,
            guardAvailable: typeof (ctx.tools as { guard?: unknown } | undefined)?.guard === 'function',
            connectedPeers: ecosystem.list().some(item => item.status === 'active' && item.peerFingerprint !== null),
            groupProofBound: groupProof !== null,
          }),
        }),
      }),
      ecosystemRoute({
        runtime: ecosystem, guard: guardAdmin, current: runtimeCurrent, ipc: ecosystemIpc, owner: ecosystemOwner, persona: personaTurns,
        voiceUpload, voiceProfiles, localVideo,
        diary: { database: () => ecosystemReady() ? runtime.db : null, canWrite: () => runtime.core?.writesFrozen === false },
        ledgerCore: () => ecosystemReady() ? runtime.core : null,
        webLearningCore: () => ecosystemReady() ? runtime.core : null,
        memoryHistoryCore: () => ecosystemReady() ? runtime.core : null,
        expressions,
        memoryPriorityDb: () => ecosystemReady() && runtime.core?.writesFrozen === false ? runtime.db : null,
        participantIntakeCore: () => ecosystemReady() ? runtime.core : null,
        projectIntakeCore: () => ecosystemReady() ? runtime.core : null,
        localVideoCore: () => ecosystemReady() ? runtime.core : null,
        importPage: async (id, instanceId, url, current) => importEcosystemWebPage({
          runtime: ecosystem, core: await core(), id, instanceId, url, current,
        }),
        activityStatus: async () => ({ ...webActivityStatus(await core(), activityForeground, cfg.activity?.webReadsPer24Hours),
          requestId: activityExecution.requestId,
          availability: webActivityAvailability(ecosystem, ecosystemReady() && runtime.core?.writesFrozen === false,
            cfg.activity?.webReadsPer24Hours) }),
        activityBudgetStatus: () => ecosystemReady() && runtime.db ? readActivityBudget(runtime.db, readActivityBudgetLimits(runtime.db)) : null,
        activityTrace: async (body) => webActivityTrace(await core(), activityForeground, body, cfg.activity?.webReadsPer24Hours),
        activityReflectionDb: () => ecosystemReady() ? runtime.db : null,
        activityFeedbackDb: () => ecosystemReady() && runtime.core?.writesFrozen === false ? runtime.db : null,
        activitySchedule,
        durableWebSchedule,
        webScheduleResumeEnabled,
        scheduleActivity: async (id, instanceId, body, owner, current) => {
          const preparedCore = await core()
          if (!ecosystemReady() || !current()) throw new Error('ECOSYSTEM_ACTIVITY_UNAVAILABLE')
          const input = webActivityInput(body)
          if (typeof body.repeatCount === 'number' && body.repeatCount > 1 && input.overridePolicyId !== undefined) {
            throw new Error('ECOSYSTEM_ACTIVITY_SERIES_OVERRIDE')
          }
          const plan = prepareDeferredWebActivity(preparedCore, ecosystem, id, instanceId, input, cfg.activity?.webReadsPer24Hours)
          activitySchedule.recheckIntention()
          durableWebSchedule.recheckIntention()
          if (durableWebSchedule.hasPending) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
          if (body.persistAfterRestart === true) {
            if (activitySchedule.pendingState) throw new Error('ECOSYSTEM_ACTIVITY_BUSY')
            if (input.overridePolicyId !== undefined) throw new Error('ECOSYSTEM_ACTIVITY_SERIES_OVERRIDE')
            const provider = currentWebActivityProvider(ecosystem)
            if (!provider || provider.id !== id || provider.instanceId !== instanceId) throw new Error('ECOSYSTEM_ACTIVITY_RESUME_UNAVAILABLE')
            return durableWebSchedule.schedule(owner.id, plan, provider, body.delayMinutes, body.repeatCount, body.repeatHours)
          }
          return activitySchedule.schedule(owner.signal, body.delayMinutes, {
            blocked: webScheduleBlocked,
            intentionCurrent: () => runtime.core === preparedCore && !!readPersonalIntention(preparedCore.db, {
              now: Date.now(), personaId: 'main', target: { intentionId: plan.intentionId, revision: plan.intentionRevision },
            }),
            run: (stop, occurrence) => activityExecution.run(undefined, signal => runWebActivity({
              ...input, core: preparedCore, runtime: ecosystem, foreground: activityForeground,
              current: () => ecosystemReady() && runtime.core === preparedCore && !owner.signal.aborted,
              stop: AbortSignal.any([signal, stop, owner.signal]), id, instanceId, executionMode: 'scheduled', occurrence,
              limit: cfg.activity?.webReadsPer24Hours,
            })),
          }, body.repeatCount, body.repeatHours)
        },
        runActivity: (id, instanceId, body, current, ownerSignal) => activityExecution.run(body.requestId, async (signal) =>
          runWebActivity({ ...webActivityInput(body), runtime: ecosystem, core: await core(), foreground: activityForeground,
            current: () => ecosystemReady() && current(), stop: ownerSignal ? AbortSignal.any([signal, ownerSignal]) : signal,
            id, instanceId, limit: cfg.activity?.webReadsPer24Hours })),
        cancelActivity: (requestId) => activityExecution.cancel(requestId),
        importSubtitles: async (id, instanceId, url, subtitles, current) => importEcosystemSubtitles({
          runtime: ecosystem, core: await core(), id, instanceId, url, subtitles, current,
        }),
      }),
      ...grantRoutes,
      ...injectionRoutes,
      ...rememberRoutes,
      ...projectHandoffRoutes,
      {
        // 面板图表用的 ECharts 离线包：直接从插件包内 assets 读，不依赖 CDN 与网络。
        // 返回 JS 而不是 JSON，所以不走 send()；文件缺失时 404，面板退回纯数字卡片。
        kind: 'exact',
        path: '/api/psyche/assets/echarts.js',
        handler: async (_request, response) => {
          const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'echarts.min.js')
          if (!existsSync(file)) {
            response.statusCode = 404
            response.setHeader?.('content-type', 'text/plain; charset=utf-8')
            response.end?.('echarts.min.js not found')
            return
          }
          response.statusCode = 200
          response.setHeader?.('content-type', 'application/javascript; charset=utf-8')
          response.setHeader?.('x-content-type-options', 'nosniff')
          response.setHeader?.('cache-control', 'public, max-age=86400')
          response.end?.(readFileSync(file, 'utf8'))
        },
      },
      {
        // 只读组装回执：这一轮到底往提示里放了什么。纯内存读，不碰库、不 await ready，
        // 所以宿主刚起、库没好时也能打开——诊断层最需要它的时候正好是那种时候。
        // 与 QQ 控制中心的同名出口共用视图；第 141 轮裁定：迁移不得丢掉授权，
        // 所以它走和 QQ 管理入口同一道 capability token 闸门（GET 也要令牌）。
        kind: 'exact',
        path: '/api/psyche/assemblies',
        handler: async (request, response) => {
          if (!guardAdmin(request, response, { method: 'GET' })) return
          let params = new URLSearchParams()
          try {
            const url = new URL(request.url ?? '/', 'http://127.0.0.1')
            params = url.searchParams
          } catch {
            params = new URLSearchParams()
          }
          const query = parseAssemblyInspectQuery((name) => params.get(name))
          if (query.error !== null) {
            send(response, 400, { ok: false, error: query.error })
            return
          }
          try {
            response.setHeader?.('Cache-Control', 'no-store')
            if (params.has('snapshot')) {
              if (!authenticatedOwner(request)?.isCurrent()) {
                send(response, 403, { ok: false, code: 'E_OWNER_RESULT_EXPIRED' })
                return
              }
              const snapshot = assemblyReceipts.snapshotForExport(params.get('snapshot')!, params.get('at') ?? '')
              if (!snapshot) send(response, 404, { ok: false, code: 'E_SNAPSHOT_UNAVAILABLE' })
              else sendJson(response, snapshot)
              return
            }
            sendJson(response, buildAssemblyInspectBody(assemblyReceipts, query))
          } catch (error) {
            logger.warn?.(`[psyche] 读组装回执失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 只读情绪面板：当前有效值 + 真实写入快照。只提供 GET，没有任何写入口。
        // 库没准备好时给 503（明确错误状态），而不是伪造一份中性数据。
        kind: 'exact',
        path: '/api/psyche/mood',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
            send(response, 405, { ok: false, error: '只接受 GET' })
            return
          }
          await ready
          if (!runtime.db) {
            send(response, 503, { ok: false, error: '数据库还没准备好' })
            return
          }
          let limit: unknown
          try {
            const url = new URL(request.url ?? '/', 'http://127.0.0.1')
            limit = url.searchParams.get('limit')
          } catch {
            limit = undefined
          }
          try {
            // Owner 面板数据：不落浏览器/中间缓存。
            response.setHeader?.('Cache-Control', 'no-store')
            sendJson(response, buildMoodPanel(runtime.db, { limit }))
          } catch (error) {
            logger.warn?.(`[psyche] 读情绪面板失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // P4-A-3 只读 QQ 管理页：连接/账号/授权/计数/活动/日志。只提供 GET。
        // 桥没启用也返回 200 的 disabled 空态，让前端能稳定渲染「未启用」而不是报错。
        kind: 'exact',
        path: '/api/psyche/qq',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
            send(response, 405, { ok: false, error: '只接受 GET' })
            return
          }
          await ready
          try {
            const blockedReason = qqBlocked()
            const snapshot = qqBridge?.adminSnapshot() ?? null
            const participant = ecosystem.list().find(item => item.component === QQ_PARTICIPANT_ID &&
              item.builtIn === builtInQq && item.peerFingerprint === null)
            response.setHeader?.('Cache-Control', 'no-store')
            sendJson(
              response,
              {
                ...buildQqAdminPayload({
                  enabled: qqBridge !== null && !blockedReason,
                  blockedReason,
                  configuredProvider: providerSwitch?.view().saved?.provider ?? 'invalid',
                  // 桥接没建起来时要能分清「没开」和「开不起来」。
                  startError: qqStartError,
                  failedEpoch: bridgeFailedEpoch,
                  snapshot,
                  logs: qqLogs.snapshot(blockedReason ? undefined : snapshot?.accountView),
                }),
                channel: {
                  source: builtInQq ? 'builtin' : 'plugin',
                  status: participant?.status ?? 'missing',
                  version: participant?.version ?? null,
                  available: qqLease() !== null,
                },
                providerSwitch: providerSwitch?.view() ?? null,
                // 第 12 轮评审：QQ 页要有一块只读「待投递提醒」，让「已延后」看得见。
                // 只读视图现读现算，展示用的预计时间优先取队列行的 retry_at。
                pendingReminders: buildPendingReminders({
                  db: runtime.db as never,
                  personaId: 'main',
                  limit: 8,
                }),
              },
            )
          } catch (error) {
            logger.warn?.(`[psyche] 读 QQ 管理页失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 工作区卡（第一批 · 五态）：宿主没有 `workspace/list`，所以这里用
        // `workspace/follow` 的 baseline 现读一次再判状态；读不到就如实标「未核实」。
        // GET 只读；POST 只做一件事——改显示名（目录与配置来源只读）。
        kind: 'exact',
        path: '/api/psyche/qq/workspace',
        handler: async (request, response) => {
          await ready
          const method = (request.method ?? 'GET').toUpperCase()
          response.setHeader?.('Cache-Control', 'no-store')
          // GPT 第 1 轮第 5 条：写动作不能只靠前端隐藏入口 + 输入校验。
          // QQ-UI-0a 纠正：宿主**没有**给 `/api/psyche/*` 施加调用者鉴权（实测无凭证 GET 返 200，
          // 见 docs/audit/v2972-qq-ui-0-host-auth-probe.md），所以这里只剩来源校验这一层。
          // 它挡的是跨站页面，不挡本机同用户进程——这是本机插件形态的固有边界。
          if (
            method === 'POST'
            && !sameOriginWrite(
              request as unknown as {
                headers?: Record<string, string | string[] | undefined>
                protocol?: string
                socket?: { encrypted?: boolean }
              },
            )
          ) {
            send(response, 403, { ok: false, error: '改工作区名只接受本机同源请求' })
            return
          }
          if (method === 'GET') {
            try {
              sendJson(response, await qqWorkspaceCard())
            } catch (error) {
              logger.warn?.(`[psyche][qq] 读工作区卡失败：${errorText(error)}`)
              send(response, 500, { ok: false, error: '读工作区状态失败' })
            }
            return
          }
          if (method !== 'POST') {
            send(response, 405, { ok: false, error: '只接受 GET / POST' })
            return
          }
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(request as unknown as HttpRequest)
          } catch {
            send(response, 400, { ok: false, error: '请求体不是合法 JSON' })
            return
          }
          const raw = body.title
          if (typeof raw !== 'string') {
            send(response, 400, { ok: false, error: '缺少 title' })
            return
          }
          const title = raw.trim()
          if (title === '' || title.length > 40 || /[\r\n]/.test(title)) {
            send(response, 400, { ok: false, error: '标题留空、超过 40 字或含换行都不行' })
            return
          }
          try {
            sendJson(response, await renameQqWorkspace(title, () => {
              if (!authenticatedOwner(request)?.isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
            }))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger.warn?.(`[psyche][qq] 改工作区名失败：${message}`)
            const status = message.startsWith('宿主里还没有') ? 409 : 500
            send(response, status, { ok: false, error: message })
          }
        },
      },
      ...createQqAdminRoutes<HttpRequest, HttpResponse>({
        owner: (request, response, method) => {
          if (!guardAdmin(request, response, { method })) return null
          const owner = authenticatedOwner(request)
          if (!owner?.isCurrent()) {
            send(response, 403, { ok: false, error: { code: 'E_OWNER_PROOF_REQUIRED', message: '请验证本机 Owner' } })
            return null
          }
          return owner
        },
        readBody: readJsonBody,
        send,
        noStore: response => response.setHeader?.('Cache-Control', 'no-store'),
        service: async () => { await ready; return ensureQqAdmin() },
        providerSwitch,
        switchProvider: switchQq,
        pauseProvider: async () => {
          qqConnection.pause()
          try { providerSwitch?.pause() } finally { await reconcileQq() }
        },
        issueSlangHandle: target => qqObjects.issue(qqCurrentAccount(), target),
        resolveSlangHandle: handle => qqObjects.resolve(handle),
        diagnostics: async service => {
          const bridge = qqBridge
          const accountView = bridge?.adminSnapshot().accountView ?? null
          const workspace = await qqWorkspaceCard().catch(() => null)
          const snapshot = qqBridge?.adminSnapshot() ?? null
          if (!runtimeCurrent() || bridge !== qqBridge || accountView !== (snapshot?.accountView ?? null)) {
            return { ok: false, error: { code: 'E_QQ_DIAGNOSTIC_CHANGED', message: '账号已变化，请重新读取诊断。' } }
          }
          const status = service.replyWindowStatus().body as unknown as {
            status?: string
            items?: Array<{ key: string; inWindow: boolean; source: string }>
          }
          const policies = parseQqContactPolicies(config.qq?.contacts)
          const hourly =
            policies.kind === 'ok'
              ? [...policies.entries.values()]
                  .map((entry) => entry.maxPerHour)
                  .filter((value): value is number => typeof value === 'number')
              : []
          const pending = buildPendingReminders({ db: runtime.db as never, personaId: 'main', limit: 50 })
          // DG-05：额度只报「磁盘配置」是不够的——配置没应用成功、或桥根本没连上时，
          // 磁盘上的上限都没有在运行时生效。trusted 与原因取自同一份 runtime 事实。
          const runtimeTrust = qqBridge === null
            ? { trusted: false, reason: '桥接未连接，无法确认额度是否生效' }
            : qqApplyFailedReason !== null
              ? { trusted: false, reason: `上次应用失败：${qqApplyFailedReason}` }
              : qqBridge.configTrust()
          return {
            ok: true,
            accountView,
            sections: collectQqDiagnosticSummary({
              bridge: () => snapshot,
              policy: () =>
                typeof status.status === 'string'
                  ? {
                      status: status.status,
                      items: (status.items ?? []).map((item) => ({
                        key: item.key,
                        inWindow: item.inWindow,
                        source: item.source,
                      })),
                    }
                  : null,
              quota: () => ({
                maxPerHour: hourly.length > 0 ? Math.min(...hourly) : null,
                suppressed: snapshot?.counts?.contactSuppressed ?? null,
                trusted: runtimeTrust.trusted,
                trustReason: runtimeTrust.trusted ? undefined : runtimeTrust.reason ?? '运行时配置不可信',
              }),
              workspace: () =>
                workspace === null
                  ? null
                  : {
                      state: workspace.state,
                      label: workspace.label,
                      expectedTitle: workspace.expectedTitle,
                      readAt: workspace.readAt,
                    },
              capture: () => qqCaptureStats,
              // DG-07：workerWired 只表示「生产摘要调用器已接通」（llm + agents 都有）；
              // 有没有真的写出摘要看 session_digests 的落库事实，两者分开报告。
              // `groupGaps` 是只读计数：旧形态群来源没有账号、群来源没有轮次身份。
              // 它们永远进不了候选，但「进不了」不等于「隔离生效」，所以要看得见。
              digest: () => ({
                ...(qqLastDigestPlan.read(qqBridge, (bindingId, sessionRef) =>
                  runtimeCurrent() && authorizeDigestBinding(runtime.db, bindingId, sessionRef)) ?? {}),
                workerWired: digestWorkerWired,
                groupGaps: (() => {
                  try {
                    return digestGroupGapCounts(runtime.db as never)
                  } catch {
                    return null
                  }
                })(),
              }),
              reminder: () => ({ pending: pending.items?.length ?? 0 }),
              // 第 122/8 轮：把 pendingRegrant 纳入「访问权限」诊断（不新增模块）。
              // 只给数量——诊断页不该变成第二份联系人列表。
              permission: () => {
                const view = service.blockedView().body as Record<string, any>
                if (view.available === false || view.corrupt === true) return null
                const blockedGroup = view.blocked ?? {}
                const revokedGroup = view.revoked ?? {}
                const count = (value: unknown): number => (Array.isArray(value) ? value.length : 0)
                return {
                  blocked: count(blockedGroup.private) + count(blockedGroup.groups),
                  revoked: count(revokedGroup.private) + count(revokedGroup.groups),
                  pendingRegrant: Array.isArray(view.pendingRegrant) ? view.pendingRegrant.length : 0,
                  // BL-07-C：撤权后待人工复查的会话数（宿主无删除/归档 API，只能记账）。
                  cleanup: readSessionCleanup(snowlumaStateDir()).length,
                }
              },
            }),
          }
        },
      }),

      {
        // P4-B-5-1 只读诊断分页：过滤/字段白名单在 qq-diagnostics 内完成，不接触消息正文。
        kind: 'exact',
        path: '/api/psyche/qq/diagnostics',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
            send(response, 405, { ok: false, error: '只接受 GET' })
            return
          }
          let params: URLSearchParams
          try {
            params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams
          } catch {
            send(response, 400, { ok: false, error: { code: 'E_DIAGNOSTICS_FILTER', message: '请求地址无法解析' } })
            return
          }
          const parsed = parseQqDiagnosticFilter(params)
          if (!parsed.ok) {
            send(response, 400, { ok: false, error: { code: 'E_DIAGNOSTICS_FILTER', message: parsed.message } })
            return
          }
          await ready
          response.setHeader?.('Cache-Control', 'no-store')
          const page = qqBridge === null
            ? { generatedAt: new Date().toISOString(), items: [], nextBefore: null, matched: 0, accountView: null }
            : qqBridge.diagnosticPage(parsed.filter)
          sendJson(response, { ok: true, ...page })
        },
      },
      {
        // P4-B-5-2：导出默认且当前固定关闭。Host 无可信管理员身份时，直接请求也不返回任何数据。
        kind: 'exact',
        path: '/api/psyche/qq/diagnostics/export',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
            send(response, 405, { ok: false, error: '只接受 GET' })
            return
          }
          await ready
          response.setHeader?.('Cache-Control', 'no-store')
          if (!canExportDiagnostics()) {
            send(response, 403, {
              ok: false,
              error: {
                code: 'EXPORT_AUTH_UNAVAILABLE',
                message: '导出需要宿主可信鉴权，当前未启用',
              },
            })
            return
          }
          // 可信鉴权接入后再实现；此分支目前不可达，避免无意中把数据导出。
          send(response, 403, { ok: false, error: { code: 'EXPORT_AUTH_UNAVAILABLE', message: '导出未启用' } })
        },
      },
      {
        // 意识海场景：这个必须要真库，所以单独判 db 给 503，让前端区分「没起来」和「构建崩了」。
        kind: 'exact',
        path: '/api/psyche/sea',
        handler: async (request, response) => {
          if (!guardAdmin(request, response, { method: 'GET' })) return
          await ready
          response.setHeader?.('Cache-Control', 'no-store')
          if (!runtime.prefs.sea) {
            send(response, 403, { ok: false, error: { code: 'E_SEA_DISABLED', message: '意识海未启用' } })
            return
          }
          const db = runtime.db
          if (!db) {
            send(response, 503, { ok: false, error: '数据库还没准备好' })
            return
          }
          let layout: 3 | 4
          let window: ReturnType<typeof resolveSeaWindow>
          let section: typeof SEA_STATE_SECTIONS[number] | undefined
          try {
            const url = new URL(request.url ?? '/', 'http://localhost')
            layout = seaLayout(url.searchParams)
            window = resolveSeaWindow(url.searchParams)
            if (url.searchParams.has('state')) {
              section = SEA_STATE_SECTIONS.find((name) => name === url.searchParams.get('state'))
              if (!section) throw new Error('未知的当前状态栏目')
            }
          } catch (error) {
            send(response, 400, { ok: false, error: error instanceof Error ? error.message : '时间参数无效' })
            return
          }
          try {
            const identity = runtime.personaInit
            const persona = identity?.state === 'locked' && identity.hashMatches && identity.claim === null
              ? identity.identityHash : null
            const body = section ? await readSeaState(db, runtime.core, section)
              : layout === 4 ? buildSeaSceneV4(db, window, persona) : buildSeaScene(db, window)
            if (persona && 'layout' in body && body.layout === 4 && seaTurn) {
              try {
                const binding = seaTurn()
                if (binding) {
                  const stages = seaRecallStages(db, binding, body.nodes)
                  for (const node of body.nodes) {
                    const stage = stages.get(node.id)
                    if (stage) node.recallStage = stage
                  }
                }
              } catch (error) {
                diagnostics.report('记忆回执', 'sea-read-failed', '跳过本轮高亮', error)
              }
            }
            if (!guardAdmin(request, response, { method: 'GET' })) return
            if (!runtime.prefs.sea) send(response, 403, { ok: false, error: { code: 'E_SEA_DISABLED', message: '意识海未启用' } })
            else if (runtime.db !== db) send(response, 409, { ok: false, error: '数据实例已更换，请重新打开意识海' })
            else sendJson(response, body)
          } catch (error) {
            // 场景构建是渲染逻辑，失败不该让整个宿主崩：日志留痕 + 把原文回给前端。
            logger.warn?.(`[psyche] 意识海场景构建失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 意识海下钻：点一颗星之后取「凭什么记得」——head、全部版本、证据、触发事件。
        // 只读；id 走 query（`/api/psyche/node?id=art_xxx`），不新增任何写入口。
        kind: 'exact',
        path: '/api/psyche/node',
        handler: async (request, response) => {
          if (!guardAdmin(request, response, { method: 'GET' })) return
          await ready
          if (!guardAdmin(request, response, { method: 'GET' })) return
          if (!runtime.prefs.sea) {
            send(response, 403, { ok: false, error: { code: 'E_SEA_DISABLED', message: '意识海未启用' } })
            return
          }
          if (!runtime.db) {
            send(response, 503, { ok: false, error: '数据库还没准备好' })
            return
          }
          let id = ''
          let requestedInstance: string | null = null
          let evidencePage = 1
          let linkPage = 1
          let historyPage = 1
          let expectedRevision: number | null = null
          try {
            const url = new URL(request.url ?? '/', 'http://localhost')
            for (const key of ['evidencePage', 'linkPage', 'historyPage', 'headRevision']) {
              const values = url.searchParams.getAll(key)
              if (!values.length) continue
              if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0]!) || !Number.isSafeInteger(Number(values[0]))) {
                send(response, 400, { ok: false, error: '详情页码或版本无效' })
                return
              }
              if (key === 'evidencePage') evidencePage = Number(values[0])
              else if (key === 'historyPage') historyPage = Number(values[0])
              else if (key === 'linkPage') linkPage = Number(values[0])
              else expectedRevision = Number(values[0])
            }
            id = url.searchParams.get('id') ?? ''
            requestedInstance = url.searchParams.get('instance')
          } catch {
            id = ''
          }
          if (!id || id.length > 180) {
            send(response, 400, { ok: false, error: '缺少 id' })
            return
          }
          try {
            const instanceKey = dataInstanceKey(runtime.db)
            if (requestedInstance !== null && requestedInstance !== instanceKey) {
              send(response, 409, { ok: false, error: '数据实例已更换，请重新打开意识海' })
              return
            }
            const detail = buildNodeDetail(runtime.db, id, evidencePage, linkPage, historyPage)
            if (detail && expectedRevision !== null && (detail.kind !== 'artifact' || detail.head.revision !== expectedRevision)) {
              send(response, 409, { ok: false, error: '记忆已经更新，请重新打开深潜' })
              return
            }
            if (!detail) {
              send(response, 404, { ok: false, error: '没有这条记忆' })
              return
            }
            // Owner 面板数据：不落浏览器/中间缓存。响应本身已经按披露白名单裁剪。
            response.setHeader?.('Cache-Control', 'no-store')
            sendJson(response, { ...detail, instanceKey })
          } catch (error) {
            logger.warn?.(`[psyche] 记忆下钻失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 面板开关的唯一写入口：只认白名单里的键，写完立刻生效。
        // 注意先判方法再读体：GET 命中这条会给 405，避免被「顺手访问」触发写盘。
        kind: 'exact',
        path: '/api/psyche/prefs',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
            send(response, 405, { ok: false, error: '只接受 POST' })
            return
          }
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(request)
          } catch {
            send(response, 400, { ok: false, error: '请求体不是合法 JSON' })
            return
          }
          // 只挑白名单键：未知键静默忽略而不是 400——前端先加字段、后端后升级时不该直接坏掉。
          const patch: { sea?: boolean; promptSection?: boolean | null } = {}
          if (typeof body.sea === 'boolean') patch.sea = body.sea
          // promptSection 三种合法值：true 开、false 关、null 表示「清掉偏好、回退配置」。
          if (body.promptSection === null || typeof body.promptSection === 'boolean') {
            patch.promptSection = body.promptSection as boolean | null
          }
          if (patch.sea === undefined && patch.promptSection === undefined) {
            send(response, 400, { ok: false, error: '没有可写的偏好键（sea / promptSection）' })
            return
          }
          // boot 可能还没跑到建目录那一步（dataDir 还是空串）：这里兜底解析一次并回填，
          // 否则 writePrefs 会往当前工作目录里写文件。
          const dataDir = runtime.dataDir || (await resolveDataDir(cfg.dataDir))
          if (!authenticatedOwner(request)?.isCurrent()) {
            send(response, 403, { ok: false, code: 'E_OWNER_RESULT_EXPIRED', error: 'Owner 会话已失效' })
            return
          }
          runtime.dataDir ||= dataDir
          try {
            // 写盘成功才覆盖内存里的 prefs：writePrefs 抛了的话旧值保持有效，面板不会与磁盘不一致。
            runtime.prefs = writePrefs(dataDir, patch)
            syncPromptSection()
            logger.debug?.(`[psyche] 面板偏好已更新：${JSON.stringify(runtime.prefs)}`)
            sendJson(response, { ok: true, prefs: runtime.prefs })
          } catch (error) {
            logger.warn?.(`[psyche] 写偏好失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 令牌与花费（只读）：?hours=N 只看最近 N 小时
        kind: 'exact',
        path: '/api/psyche/usage',
        handler: async (request, response) => {
          // 从已签名查询串读取区间及归属筛选。
          const url = new URL(request.url ?? '/', 'http://127.0.0.1')
          const hours = Number(url.searchParams.get('hours') ?? '0')
          try {
            // 夹到 [0, 720]：非法/负数一律归 0（= 全部），上限一个月，防止把聚合器拖死。
            sendJson(response, await usage(Number.isFinite(hours) ? Math.max(0, Math.min(720, hours)) : 0, url.searchParams))
          } catch (error) {
            logger.warn?.(`[psyche] 用量统计失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 迁移包列表（只读）：逐个校验 sha256，页面上直接给「能不能用」。
        kind: 'exact',
        path: '/api/psyche/archives',
        handler: async (_request, response) => {
          await ready
          try {
            sendJson(response, { ...archives(), schemaVersion: runtime.db?.userVersion() ?? null, pluginVersion: pluginVersion() })
          } catch (error) {
            logger.warn?.(`[psyche] 读迁移包失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
      {
        // 提案审批：模型只能提，人只能在这里批。life 只记决定，growth 会真的推进阶段。
        kind: 'exact',
        path: '/api/psyche/proposals/decide',
        handler: async (request, response) => {
          if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
            send(response, 405, { ok: false, error: '只接受 POST' })
            return
          }
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(request)
          } catch {
            send(response, 400, { ok: false, error: '请求体不是合法 JSON' })
            return
          }
          // 三个参数都显式校验：accept 必须是真布尔，避免 "false" 字符串被当成批准
          const proposalId = typeof body.proposalId === 'string' ? body.proposalId.trim() : ''
          if (!proposalId) {
            send(response, 400, { ok: false, error: 'proposalId 必填' })
            return
          }
          if (typeof body.accept !== 'boolean') {
            send(response, 400, { ok: false, error: 'accept 必须是 true 或 false' })
            return
          }
          const db = runtime.db
          if (!db) {
            send(response, 503, { ok: false, error: '数据库还没准备好' })
            return
          }
          // 恢复任务排上队之后数据根马上要被整体替换，这时的决定写进去也会被覆盖，
          // 所以直接拒绝而不是让它静默成功（解冻入口在 cancelRestore）。
          if (runtime.core?.writesFrozen) {
            send(response, 409, {
              ok: false,
              code: 'E_RESTORE_PENDING',
              error: '有一次恢复已经排上队，数据马上要整体替换：请先应用或取消它，再来决定提案',
            })
            return
          }
          try {
            const owner = authenticatedOwner(request)
            if (!owner?.isCurrent()) {
              send(response, 403, { ok: false, code: 'E_OWNER_PROOF_REQUIRED', error: '请验证本机 Owner' })
              return
            }
            const result = decideProposal(db, {
              proposalId,
              accept: body.accept,
              actor: owner.id,
            })
            runtime.log.info('proposal', `提案 ${proposalId} → ${result.status}：${result.note}`)
            sendJson(response, result)
          } catch (error) {
            logger.warn?.(`[psyche] 提案审批失败：${errorText(error)}`)
            send(response, 400, toErrorPayload(error))
          }
        },
      },
      {
        // 调试与运维：GET 读现状，POST 执行动作（每个动作都会记一条日志）
        kind: 'exact',
        path: '/api/psyche/ops',
        handler: async (request, response) => {
          const method = (request.method ?? 'GET').toUpperCase()
          if (method === 'GET') {
            sendJson(response, ops())
            return
          }
          if (method !== 'POST') {
            send(response, 405, { ok: false, error: '只接受 GET / POST' })
            return
          }
          let body: Record<string, unknown>
          try {
            body = await readJsonBody(request)
          } catch {
            send(response, 400, { ok: false, error: '请求体不是合法 JSON' })
            return
          }
          // action 非法就落 default 的 400；不做前缀/模糊匹配，避免 'backup-now' 之类误触发真实动作。
          const action = typeof body.action === 'string' ? body.action : ''
          await ready
          try {
            const owner = authenticatedOwner(request)
            if (!owner?.isCurrent()) {
              send(response, 403, { ok: false, code: 'E_OWNER_PROOF_REQUIRED', error: '请验证本机 Owner' })
              return
            }
            switch (action) {
              case 'erase-status':
              case 'erase-proof': {
                const db = runtime.db
                if (!db) {
                  send(response, 503, { ok: false, error: '数据库还没准备好' })
                  return
                }
                const sourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : ''
                if (!sourceId || sourceId.length > 256) {
                  send(response, 400, { ok: false, error: '请输入有效的来源 ID' })
                  return
                }
                const result = db.transaction(() => {
                  if (!db.get('SELECT 1 FROM external_sources WHERE source_id=?', [sourceId])) return null
                  return inspectErase(db, sourceId)
                }, { deferred: true })
                if (!result) {
                  send(response, 404, { ok: false, error: '没有找到此外部来源' })
                  return
                }
                // A custom replacement can contain private text. Only export the standard placeholder.
                const receipt = result.receipt?.proof.placeholder === '[erased]' ? result.receipt : undefined
                runtime.log.info('ops', action === 'erase-proof' ? '复核擦除证明' : '查询擦除状态')
                sendJson(response, {
                  ok: true, status: result.status, exportable: !!receipt, completedAt: result.receipt?.at,
                  receipt: action === 'erase-proof' ? receipt : undefined,
                })
                return
              }
              case 'backup': {
                // 备份走 SQLite 的在线备份接口，读不锁写；要 db 与 dataDir 都有，缺一个就 503。
                if (!runtime.db || !runtime.dataDir) {
                  send(response, 503, { ok: false, error: '数据库还没准备好' })
                  return
                }
                const result = backupDatabase(runtime.db, runtime.dataDir)
                runtime.log.info('backup', `备份完成：${result.file}（${Math.round(result.bytes / 1024)} KB，${result.durationMs} ms）`)
                // 回包带上最新的 ops()：前端不用再追一发 GET 才能刷新运维面板。
                sendJson(response, { ok: true, action, backup: result, ops: ops() })
                return
              }
              case 'revoke-growth-source': {
                const sourceId = typeof body.sourceId === 'string' ? body.sourceId.trim() : ''
                if (!sourceId || sourceId.length > 256 || body.confirm !== sourceId) {
                  send(response, 400, { ok: false, error: '请核对并确认来源 ID' })
                  return
                }
                const db = runtime.db
                if (!db || runtime.core?.writesFrozen !== false) {
                  send(response, 503, { ok: false, error: '当前记忆库暂停写入' })
                  return
                }
                const found = db.transaction(() => {
                  if (!owner.isCurrent() || runtime.db !== db || runtime.core?.writesFrozen !== false) {
                    throw new Error('E_OWNER_RESULT_EXPIRED')
                  }
                  return revokeGrowthSource(db, sourceId, owner.id)
                }, { important: true })
                if (!found) send(response, 404, { ok: false, error: '未找到该来源' })
                else sendJson(response, { ok: true, action })
                return
              }
              case 'sync-growth': {
                // 阶段推进只发生在写路径：这里手动触发 syncGrowth（内部幂等，连点不会重复记里程碑）。
                const runtimeCore = await core()
                if (!owner.isCurrent()) {
                  send(response, 403, { ok: false, code: 'E_OWNER_RESULT_EXPIRED', error: 'Owner 会话已失效' })
                  return
                }
                const synced = await runtimeCore.syncGrowth()
                runtime.log.info('growth', `手动评估闸门：推进 ${synced.advanced.length} 个阶段`)
                sendJson(response, { ok: true, action, advanced: synced.advanced, ops: ops() })
                return
              }
              case 'archive': {
                // 迁移包：库快照 + 人格原文 + 配置 + 偏好 + 素材，打成一个 tar.gz。
                // 这条比 backup 重（要读全库快照再 gzip），所以按钮上写清楚是「导出迁移包」。
                try {
                  const result = await makeArchive(owner)
                  sendJson(response, { ok: true, action, archive: { file: result.file, bytes: result.bytes, files: result.manifest.files.length }, ops: ops() })
                } catch (error) {
                  sendServerError(response, '导出迁移包失败', error)
                }
                return
              }
              case 'purge-logs': {
                // 只清内存里的引擎日志环，不动数据库里的 operations 表（那是审计记录）。
                runtime.log.clear()
                diagnostics.reset()
                runtime.log.info('ops', '引擎日志已清空')
                sendJson(response, { ok: true, action, ops: ops() })
                return
              }
              default:
                // 错误文案里直接列出可用动作，省得前端维护一份镜像枚举。
                send(response, 400, {
                  ok: false,
                  error: '不认识的动作（backup / sync-growth / purge-logs）',
                })
            }
          } catch (error) {
            logger.warn?.(`[psyche] 运维动作 ${action || '(空)'} 失败：${errorText(error)}`)
            send(response, 500, httpErrorBody(error))
          }
        },
      },
    ]
    // 每条路由单独一个 effect：这样宿主重载 webServer 或单条卸载时能逐条回收，
    // 合并成一个 effect 会出现「一条失败整组丢失」。
    for (const route of routes) {
      sctx.effect(() => {
        const currentRoute: HttpRoute = {
          ...route,
          handler: (request, response) => runtimeCurrent()
            ? route.handler(request, response)
            : send(response, 503, { ok: false, error: '业务暂不可用' }),
        }
        const dispose = ownerHttp.register(currentRoute)
        return () => {
          try {
            dispose?.()
          } catch {
            // 宿主已卸载：这里再抛会把卸载流程打断，所以吞掉。
          }
        }
      }, `dsh-psyche.route(${route.path})`)
    }
  })

  // ── 卸载 ──────────────────────────────────────────────────
  // 关库放在卸载 effect 里：插件被停用/宿主退出时释放连接与 WAL。
  // close 失败只告警不抛：进程正在退出，抛出去也没人能处理。
  ctx.effect(() => async () => {
    const retiringDigest = digestWorker
    const retiringNativeTool = stopNativePageReader?.()
    const retiringWebSchedule = durableWebSchedule.dispose()
    const retiringIpc = ecosystemIpc.dispose()
    const retiringEcosystem = ecosystem.dispose()
    const retiringCapabilities = Promise.allSettled([retiringIpc, retiringEcosystem, retiringNativeTool, personaTurns.dispose(),
      activitySchedule.dispose(), retiringWebSchedule, voiceUpload.dispose(), voiceProfiles.dispose(), localVideo.dispose()])
    retiringDigest?.stop()
    digestAbort.abort()
    digestWorker = null
    try {
      providerSwitch?.cancel()
      await qqLifecycle.dispose()
      hostChannels.dispose()
      await qqManager?.stop()
      qqManager=null
    } catch {logger.warn?.('[psyche][group] GROUP_STOP_FAILED')}
    try {
      await ready
      await retiringDigest?.inFlight()
      const capabilityResults = await retiringCapabilities
      if (capabilityResults.some(result => result.status === 'rejected')) logger.warn?.('[psyche] 能力资源退出未完成')
      usageWriter?.close()
      runtime.db?.close()
      runtime.db = null
      runtime.core = null
      logger.debug?.('[psyche] 数据库连接已关闭')
    } catch (error) {
      logger.warn?.(`[psyche] 关闭数据库失败：${errorText(error)}`)
    }
  }, 'dsh-psyche.lifecycle()')
  return panel
}

export default { name, inject, Config, apply }

