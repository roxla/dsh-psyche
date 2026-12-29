import { createHash, randomUUID } from 'node:crypto'
import { derivedSourceVisible, looksSensitive, readCheckpoint, type CheckpointView, type Db } from 'dsh-psyche-core'
import type { CloseoutReport } from '../tools/dev-closeout.js'
import { looksSecret } from './capture-host.js'
import { checkpointEvidenceVisible } from './checkpoint-evidence.js'
import { buildProjectBrief, lastProjectExit, readActiveProjectBinding, sessionProjectBranch } from './project-brief.js'
import { redactSecrets } from './secret-redact.js'

export interface ContinuationAccess {
  sessionId: string
  ownerId: string
  personaHash: string
  stableUserId: string
  contactId: string | null
  now: number
  projectCurrent: (branch: string) => boolean
  latestUserSource?: string | null
  /** Current host workspace only. Never filled from the request body. */
  peers?: { ids: readonly string[]; access: (id: string) => ContinuationAccess | null }
}

type ChatPointer = { sourceId: string; earlier?: string[] }
type Pointer = ChatPointer | { checkpointId: string; revision: number; bindingId: string; generation: string }
type Point = { pointer: Pointer; origin: string; task?: string; created: number; content: string }
const lifetime = 30 * 86400000
const pointPageSize = 8

// Use the saved operation as a stable anchor. Inserts cannot shift later pages.
// Never send SQLite row numbers or unfiltered point metadata to the client.
function* pointHistory(db: Db, prefix: string, manual: boolean, before?: number) {
  // A retired latest point suppresses older suggestions. Only manual browsing
  // may skip it before applying the page limit.
  const skipCancelled = manual ? `AND NOT EXISTS (SELECT 1 FROM operations c
    WHERE c.op_id='cancel:' || p.op_id AND c.tool='continuation-cancel' AND c.persona_id='main'
    AND c.status='ok' AND c.source='desktop')` : ''
  for (;;) {
    const batch: { position: number; id: string; result: string }[] = db.all(`SELECT rowid AS position, op_id AS id, result
      FROM operations p WHERE op_id GLOB ? AND tool='continuation-save' AND status='ok' ${skipCancelled}
      AND source='desktop' AND persona_id='main' ${before === undefined ? '' : 'AND rowid < ?'}
      ORDER BY rowid DESC LIMIT 32`, before === undefined ? [prefix + '*'] : [prefix + '*', before])
    yield* batch
    if (batch.length < 32) return
    before = batch[batch.length - 1].position
  }
}
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
function requireVisible(condition: unknown): asserts condition {
  if (!condition) throw new Error('E_CONTINUATION_UNAVAILABLE')
}

function safeText(value: string) {
  requireVisible(value.trim() && value.length <= 1600 && !looksSensitive(value) && !looksSecret(value) &&
    redactSecrets(value) === value && !/口令|密码|令牌|凭据|私钥|密钥|password|authorization|bearer|\btoken\b|private key|[a-z\d+/_=-]{40,}/i.test(value))
  return value
}

function projectLabel(value: string, fallback: string) {
  if (!/^[\p{L}\p{N}._ -]{1,80}(?:\/[\p{L}\p{N}._-]+)*$/u.test(value) || value.length > 100 || value.includes('..')) return fallback
  try { return safeText(value) } catch { return fallback }
}

// Read only the digest that produced the authorized head. The CLI report may
// contain local paths, commit messages and logs. Never pass it through to the UI.
function projectSnapshot(db: Db, view: CheckpointView) {
  const revision = view.revision
  requireVisible(revision?.originDigestId)
  const row = db.get<{ name: string; algorithm: string; payload: string; body: string | null }>(`
    SELECT p.canonical_name AS name, j.algorithm_version AS algorithm, j.payload_hash AS payload,
      CASE WHEN j.algorithm_version IN ('dev-closeout-v1','dev-closeout-v2') AND length(d.body_json)<=65536
        THEN d.body_json END AS body
    FROM session_digests d JOIN digest_jobs j USING(job_id)
      JOIN project_session_bindings b USING(binding_id) JOIN projects p USING(project_id,persona_id)
    WHERE d.digest_id=? AND p.persona_id='main' AND p.project_id=? AND p.status='active'
      AND j.status='succeeded'`, [revision.originDigestId, view.projectId])
  requireVisible(row)
  const base = { name: projectLabel(row.name, '当前项目'), branch: view.branchKey ? projectLabel(view.branchKey, '已绑定分支') : '',
    revision: revision.revision }
  if (!row.algorithm.startsWith('dev-closeout-')) return base
  requireVisible(row.body && createHash('sha256').update(row.body).digest('hex') === row.payload)
  let report: CloseoutReport
  try { report = JSON.parse(row.body) } catch { throw new Error('E_CONTINUATION_UNAVAILABLE') }
  requireVisible(report?.kind === 'dev-closeout' && report.schemaVersion === 1 &&
    report.branchKey === view.branchKey && report.commit === revision.repoRef &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.commit) &&
    revision.generator === 'dev-closeout/' + report.commit.slice(0, 7) &&
    typeof report.gitBranch === 'string' && typeof report.dirty === 'boolean' && Array.isArray(report.evidence))
  const test = report.test
  requireVisible(test === null || (test && [test.suites, test.passed, test.failed].every(n => Number.isSafeInteger(n) && n >= 0)))
  const evidence = report.evidence.slice(0, 4).map(item => {
    requireVisible(typeof item?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256))
    return item.sha256.slice(0, 12)
  })
  return { ...base, closeout: {
    commit: report.commit.slice(0, 8), branch: projectLabel(report.gitBranch, '已记录分支'), dirty: report.dirty,
    suites: test?.suites ?? null, passed: test?.passed ?? null, failed: test?.failed ?? null,
    evidenceCount: report.evidence.length, evidence,
  } }
}

// Keep only references in the operation ledger. Resolve the original content
// independently at draft, preview and claim, under the receiving session's scope.
function resolve(db: Db, access: ContinuationAccess, saved?: Pointer) {
  const binding = readActiveProjectBinding(db, access.sessionId, 'main', 'desktop')
  if (binding) {
    const branch = sessionProjectBranch(db, binding)
    requireVisible(access.projectCurrent(branch))
    const view = readCheckpoint(db, { projectId: binding.projectId, branchKey: branch })
    requireVisible(view?.revision && checkpointEvidenceVisible(db, view))
    const pointer = saved ?? { checkpointId: view.checkpointId, revision: view.headRevision,
      bindingId: binding.bindingId, generation: binding.generation }
    requireVisible('checkpointId' in pointer && pointer.checkpointId === view.checkpointId &&
      pointer.revision === view.headRevision)
    const origin = db.get<{ session: string }>(`SELECT session_ref AS session FROM project_session_bindings
      WHERE binding_id=? AND grant_generation=? AND project_id=? AND persona_id='main'
      AND platform='desktop' AND unbound_at IS NULL`, [pointer.bindingId, pointer.generation, binding.projectId])
    requireVisible(origin && sessionProjectBranch(db, { bindingId: pointer.bindingId, projectId: binding.projectId }) === branch)
    const brief = buildProjectBrief({ db, sessionId: access.sessionId, projectId: binding.projectId, branchKey: branch,
      isCurrentPersonalAccess: () => access.projectCurrent(branch), softLimit: 1500 })
    requireVisible(brief.text && !brief.dropped.length && !brief.hiddenReferences)
    const project = projectSnapshot(db, view)
    // Keep v1 point identities stable. Render closeouts from typed fields so a
    // commit subject can never become the next task in the receiving session.
    const lines = brief.text.split('\n').slice(1).filter(Boolean)
    const original = [branch, ...lines].filter(Boolean).join('\n')
    const text = 'closeout' in project
      ? ['已记录提交 ' + project.closeout.commit, ...view.revision.nextSteps.map(step => '下一步　' + step)].join('\n')
      : lines.join('\n')
    return { pointer, session: origin.session, text: safeText(text), content: hash(original), project }
  }
  requireVisible(!saved || 'sourceId' in saved)
  return resolveChat(db, access, saved)
}

const topicBreak = /换(?:个|一个)?话题|另一个问题|重新开始|从头开始|撤回|作废|忘掉|不用再|不要延续|不再继续|刚才说错|改口|当我没说/u
const requirement = /只读|禁止|不得|不要|不能|只允许|必须|仅限|目标是|请(?:先|只|确保|保留)|[?？]\s*$/u

function resolveChat(db: Db, access: ContinuationAccess, saved?: ChatPointer) {
  const visible = derivedSourceVisible('s.source_id', { surface: 'personal' }, undefined, { purpose: 'handoff' })
  function read(id: string) {
    const source = db.get<{ text: string; session: string; truncated: number | null; host: number }>(`
      SELECT text, session_ref AS session, json_extract(metadata, '$.dsh.textTruncated') AS truncated,
        json_type(metadata, '$.dsh') = 'object' AS host FROM sources s
      WHERE source_id=? AND origin='user' AND platform IN ('dsh-session','dsh','desktop') AND channel='desktop'
        AND kind='message' AND sender_contact_id IS ? AND room_id IS NULL AND json_array_length(quoted_source_refs)=0
        AND length(text)<=1600 AND NOT EXISTS (SELECT 1 FROM external_sources x WHERE x.source_id=s.source_id)
        AND (${visible.sql})`, [id, access.contactId, ...visible.params])
    requireVisible(source?.session && !source.session.startsWith('qq-'))
    // Before the capture flag, DSH marked clipped user messages with an
    // ellipsis. A natural ellipsis has an explicit false flag on new records.
    const uncertain = source.host && source.truncated === null && source.text.length >= 100 && source.text.endsWith('…')
    if (source.truncated || uncertain) throw new Error('E_CONTINUATION_INCOMPLETE')
    safeText(source.text)
    return source
  }

  // Reopening a checkpoint must resolve its exact dependency set, even after
  // newer messages arrive. Never substitute a different source on revocation.
  const ids = saved ? [saved.sourceId, ...(saved.earlier ?? [])] :
    db.all<{ id: string }>(`SELECT source_id AS id FROM sources WHERE session_ref=? AND persona_id='main'
      AND origin='user' ORDER BY rowid DESC LIMIT 5`, [access.sessionId]).map(row => row.id)
  const [sourceId, ...prior] = ids
  requireVisible(sourceId && (!saved || prior.length <= 2))
  const latest = read(sourceId)
  requireVisible(saved || latest.session === access.sessionId)
  if (!saved && access.latestUserSource !== undefined) requireVisible(access.latestUserSource === sourceId)
  const earlier: string[] = []
  let text = latest.text
  if (!topicBreak.test(text)) {
    for (const id of prior) {
      let item
      try { item = read(id) }
      catch (error) {
        if (saved || !(error instanceof Error &&
            (error.message === 'E_CONTINUATION_UNAVAILABLE' || error.message === 'E_CONTINUATION_INCOMPLETE'))) throw error
        break
      }
      requireVisible(item.session === latest.session)
      if (topicBreak.test(item.text)) break
      if (!requirement.test(item.text) || item.text === latest.text) continue
      const combined = text + (earlier.length ? '\n' : '\n\n此前的要求或问题\n') + item.text
      if (combined.length > 1600) break
      text = combined
      earlier.push(id)
      if (earlier.length === 2) break
    }
  }
  requireVisible(!saved || earlier.length === prior.length)
  const pointer: ChatPointer = earlier.length ? { sourceId, earlier } : { sourceId }
  return { pointer, session: latest.session, text: safeText(text), content: hash(text), project: undefined }
}

function record(db: Db, id: string, tool: string, result: object, now: number) {
  const at = new Date(now).toISOString()
  db.run(`INSERT INTO operations(op_id,persona_id,tool,args_hash,status,result,source,created_at,finished_at)
    VALUES(?,'main',?,?,'ok',?,'desktop',?,?)`, [id, tool, hash(result), JSON.stringify(result), at, at])
}

function keys(db: Db, access: ContinuationAccess) {
  const { sessionId, ownerId, personaHash, stableUserId, contactId } = access
  requireVisible(ownerId && personaHash && stableUserId && sessionId && !sessionId.startsWith('qq-'))
  const epoch = db.get(`SELECT op_id FROM operations WHERE op_id GLOB 'resume-reset:*' AND tool='continuation-reset'
    AND source='system:restore' ORDER BY rowid DESC LIMIT 1`)?.op_id ?? ''
  const scope = hash([epoch, ownerId, personaHash, stableUserId, contactId])
  const target = hash([scope, sessionId])
  const binding = readActiveProjectBinding(db, sessionId, 'main', 'desktop')
  const branch = binding && sessionProjectBranch(db, binding)
  const task = hash([target, binding, branch])
  // A formerly bound session is still project history under derivedSourceVisible.
  // Its previous personal opt-in must not collect tool receipts after unbinding.
  const canSave = branch !== null ? access.projectCurrent(branch) : !lastProjectExit(db, sessionId, 'desktop')
  return { scope, target, task, project: !!binding, canSave }
}

// A pause stops new work. An already registered tool can report its terminal
// status until the original grant expires. Cancellation ends the entire grant.
type TrackingGrant = { mode: 'save' | 'ask' | 'paused'; at: number; epoch?: string; settling?: boolean }
type ActiveGrant = TrackingGrant & { revision: string }
function tracking(db: Db, task: string, now: number, before?: number): ActiveGrant | null {
  const pattern = 'ctx-mode:' + task + ':*'
  const row = db.get<{ result: string; revision: string }>(`SELECT result, op_id AS revision FROM operations WHERE op_id GLOB ?
    AND source='desktop' AND status='ok' AND tool='continuation-policy'
    ${before === undefined ? '' : 'AND rowid < ?'} ORDER BY rowid DESC LIMIT 1`,
    before === undefined ? [pattern] : [pattern, before])
  if (!row) return null
  const { mode, at, epoch, settling } = JSON.parse(row.result)
  if (!Number.isSafeInteger(at) || now < at || now - at >= lifetime) return null
  if (epoch !== undefined && (typeof epoch !== 'string' || !epoch)) return null
  if (mode !== 'save' && mode !== 'ask' && !(mode === 'paused' && settling === true)) return null
  // Active grants and calls written before receipt epochs share the absent value.
  return { mode, at, epoch, revision: row.revision }
}

function policy(db: Db, task: string, now: number) {
  return tracking(db, task, now)?.mode ?? 'paused'
}

function changePolicy(db: Db, task: string, mode: unknown, now: number, cancel = false) {
  requireVisible(mode === 'paused' || mode === 'save' || mode === 'ask')
  const previous = tracking(db, task, now)
  if (!cancel && (previous?.mode ?? 'paused') === mode) return
  let grant: TrackingGrant
  if (cancel) grant = { mode: 'paused', at: now }
  else if (mode === 'paused' && previous) grant = { at: previous.at, epoch: previous.epoch, mode, settling: true }
  else grant = { mode, at: now, epoch: previous ? previous.epoch : randomUUID() }
  record(db, 'ctx-mode:' + task + ':' + randomUUID(), 'continuation-policy', grant, now)
}

type ProgressEvent = {
  type?: string
  seq?: number
  data?: unknown
  surfaceOp?: unknown
  sourceEventSeqs?: unknown
}

function validSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// A result pruner can emit another tool/result for the same call. Only an
// append that points directly to the original call is execution evidence.
function toolReceipt(db: Db, task: string, event: ProgressEvent, now: number, grant: ActiveGrant) {
  const { epoch } = grant
  const data = event.data as { turn?: number; step?: number; callId?: string; error?: unknown
    message?: { role?: string; toolCallId?: string; source?: { kind?: string; callId?: string }; isError?: boolean } }
  const result = event.type === 'tool/result'
  const message = data?.message
  const id = result ? message?.toolCallId : data?.callId
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || !validSequence(data.turn) ||
      !validSequence(data.step) || !validSequence(event.seq)) return
  const sources = event.sourceEventSeqs
  let callSeq = event.seq
  if (result) {
    if (event.surfaceOp !== 'append' || !Array.isArray(sources) || sources.length !== 1 ||
        !validSequence(sources[0]) || sources[0] >= event.seq || message?.role !== 'tool' ||
        message.source?.kind !== 'tool' || message.source.callId !== id) return
    callSeq = sources[0]
  }
  const base = 'ctx-call:' + task + ':' + hash([data.turn, data.step, id])
  const original = (key: string) => db.get<{ result: string; position: number }>(`SELECT result, rowid AS position FROM operations
    WHERE op_id=? AND tool='continuation-call' AND source='desktop' AND status='ok' AND persona_id='main'`, [key])
  // Older installations used the provider ID alone within a step.
  const legacy = original(base)
  const call = legacy && JSON.parse(legacy.result).seq === callSeq ? base : base + ':' + callSeq
  const row = call === base ? legacy : original(call)
  if (!result) {
    if (row) return
    record(db, call, 'continuation-call', { seq: callSeq, epoch }, now)
    return true
  }
  if (!row) return
  const issued = JSON.parse(row.result)
  if (issued.seq !== callSeq || issued.epoch !== epoch ||
      db.get('SELECT 1 FROM operations WHERE op_id=?', ['done:' + call])) return
  // Recover the issuing policy from the append-only ledger, including calls
  // issued before this check existed. A pause/resume preserves the settlement
  // epoch but cannot renew the original deadline or grant snapshot authority.
  const issuer = tracking(db, task, now, row.position)
  if (!issuer || issuer.mode === 'paused' || issuer.epoch !== epoch) return
  const returned = data.error == null && message?.isError === false
  record(db, 'done:' + call, 'continuation-receipt', { returned, callSeq, resultSeq: event.seq }, now)
  return issuer.revision === grant.revision
}

const receiptPageSize = 8
function toolPage(db: Db, task: string, page: number, returnedOnly = false) {
  // Count the whole task, including unresolved calls preceding a long run
  // of completed work. Legacy receipts lack proof and require confirmation.
  requireVisible(/^[a-f0-9]{64}$/.test(task))
  const rows = db.all<{ pending: number; returned: number; unknown: number; seq: number | null;
    state: 'pending' | 'unknown' | 'returned' | null; resultSeq: number | null }>(`
    WITH calls AS (
      SELECT c.rowid AS position, json_extract(c.result,'$.seq') AS seq,
        json_extract(r.result,'$.resultSeq') AS resultSeq,
        CASE WHEN r.op_id IS NULL THEN 'pending'
          WHEN json_type(c.result,'$.seq') = 'integer' AND json_extract(c.result,'$.seq') >= 0
            AND json_type(r.result,'$.callSeq') = 'integer'
            AND json_extract(r.result,'$.callSeq') = json_extract(c.result,'$.seq')
            AND json_type(r.result,'$.resultSeq') = 'integer'
            AND json_extract(r.result,'$.resultSeq') <= 9007199254740991
            AND json_extract(r.result,'$.resultSeq') > json_extract(c.result,'$.seq')
            AND json_type(r.result,'$.returned') = 'true' THEN 'returned'
          ELSE 'unknown' END AS state
      FROM operations c LEFT JOIN operations r ON r.op_id='done:'||c.op_id
        AND r.tool='continuation-receipt' AND r.source='desktop' AND r.status='ok' AND r.persona_id='main'
      WHERE c.op_id GLOB ? AND c.tool='continuation-call'
        AND c.source='desktop' AND c.status='ok' AND c.persona_id='main'
    ), counts AS (
      SELECT COUNT(*) FILTER (WHERE state='pending') AS pending,
        COUNT(*) FILTER (WHERE state='returned') AS returned,
        COUNT(*) FILTER (WHERE state='unknown') AS unknown FROM calls
    )
    SELECT counts.*, selected.seq, selected.state, selected.resultSeq FROM counts LEFT JOIN (
      SELECT position, seq, state, CASE WHEN state='returned' THEN resultSeq END AS resultSeq
      FROM calls WHERE (state='returned') = ?
      ORDER BY position DESC LIMIT ? OFFSET ?
    ) selected ON 1 ORDER BY selected.position DESC`,
    ['ctx-call:' + task + ':*', returnedOnly ? 1 : 0, receiptPageSize, page * receiptPageSize])
  const { pending, returned, unknown } = rows[0]!
  const entries = rows.flatMap(({ seq, state, resultSeq }) => state ? [{
    seq: validSequence(seq) ? seq : null, state, ...(state === 'returned' ? { resultSeq } : {}),
  }] : [])
  return { counts: { pending, returned, unknown }, entries }
}

function toolSummary(db: Db, task: string) {
  const { counts: { pending, returned, unknown }, entries } = toolPage(db, task, 0)
  const events = entries.map(row => row.seq).filter(validSequence)
  return { pending, returned, unknown, events, limited: pending + unknown > events.length }
}

// Calls and terminal receipts are append-only. A new call increases the total;
// a late receipt moves exactly one pending call to returned or unknown.
function receiptPage(db: Db, task: string, pointId: string, body: Record<string, unknown>) {
  const page = body.page === undefined ? 0 : body.page
  requireVisible(validSequence(page) && Number.isSafeInteger(page * receiptPageSize))
  requireVisible((page === 0 && body.revision === undefined) ||
    (typeof body.revision === 'string' && /^[a-f0-9]{64}$/.test(body.revision)))
  requireVisible(body.filter === undefined || body.filter === 'returned')
  const returnedOnly = body.filter === 'returned'
  const { counts, entries } = toolPage(db, task, page, returnedOnly)
  const revision = hash([pointId, task, counts, returnedOnly])
  const changed = body.revision !== undefined && body.revision !== revision
  const current = changed ? 0 : page
  const total = returnedOnly ? counts.returned : counts.pending + counts.unknown
  requireVisible(current === 0 || current * receiptPageSize < total)
  return { counts, revision, changed, page: current, more: (current + 1) * receiptPageSize < total,
    ...(returnedOnly ? { filter: 'returned' } : {}),
    entries: changed && page ? toolPage(db, task, 0, returnedOnly).entries : entries }
}

// Only the desktop task that opted into progress tracking can persist a refusal.
// No prompt, session id, provider or tool payload goes into this journal.
export function overflowJournal(db: Db, access: ContinuationAccess) {
  const { task, canSave } = keys(db, access)
  const grant = canSave && tracking(db, task, access.now)
  if (!grant || grant.mode === 'paused') return
  // Existing refusals survive a pause, but a stream that started before
  // the policy changed cannot add a refusal or clear a newer one.
  const prefix = 'ctx-overflow:' + hash([task, grant.epoch ?? 'legacy']) + ':'
  const scope = hash([task, grant.revision])
  const tail = () => db.get<{ n: number }>(`SELECT coalesce(max(rowid),0) n FROM operations
    WHERE op_id GLOB ? AND tool='ctx-progress' AND source='desktop' AND status='ok'`, [prefix + '*'])!.n
  const after = tail()
  const failures = db.all<{ position: number; args_hash: string }>(`SELECT rowid AS position, args_hash FROM operations WHERE op_id GLOB ?
    AND tool='ctx-overflow' AND source='desktop' AND status='ok' AND rowid>? AND created_at>? AND created_at<=?`,
    [prefix + '*', after, new Date(access.now - lifetime).toISOString(), new Date(access.now).toISOString()])
  // A stream may acknowledge only the refusals visible when it started.
  // Distinct failures can accumulate concurrently until actual progress.
  const lastFailure = failures.reduce((last, row) => Math.max(last, row.position), after)
  return {
    scope, after, lastFailure, failures: new Set(failures.map(row => row.args_hash)),
    append(expected: number, key?: string, observedFailure = lastFailure) {
      return db.transaction(() => {
        const current = keys(db, access)
        const active = tracking(db, task, access.now)
        if (!current.canSave || current.task !== task || !active || active.mode === 'paused' ||
            active.revision !== grant.revision || tail() !== expected) return
        if (key === undefined) {
          if (!failures.length || db.get(`SELECT 1 FROM operations WHERE op_id GLOB ?
            AND tool='ctx-overflow' AND source='desktop' AND status='ok' AND rowid>? LIMIT 1`,
            [prefix + '*', observedFailure])) return
        } else {
          if (!/^[a-f0-9]{64}$/.test(key)) return
          // A concurrent writer may already have recorded this exact refusal.
          // Both monitors then follow the same durable progress boundary.
          if (db.get(`SELECT 1 FROM operations WHERE op_id GLOB ?
            AND tool='ctx-overflow' AND source='desktop' AND status='ok' AND rowid>? AND args_hash=? AND created_at>? LIMIT 1`,
            [prefix + '*', expected, key, new Date(access.now - lifetime).toISOString()])) return true
        }
        const at = new Date(access.now).toISOString()
        db.run(`INSERT INTO operations(op_id,persona_id,tool,args_hash,status,source,created_at,finished_at)
          VALUES(?,'main',?,?,'ok','desktop',?,?)`,
          [prefix + randomUUID(), key ? 'ctx-overflow' : 'ctx-progress', key ?? scope, at, at])
        return true
      }, { important: true })
    },
  }
}

export function observeContinuation(db: Db, access: ContinuationAccess, event: ProgressEvent, expectedRevision?: string, receiptOnly = false) {
  const { task, project, canSave } = keys(db, access)
  if (!canSave) return
  const grant = tracking(db, task, access.now)
  if (!grant || (grant.mode === 'paused' && event.type !== 'tool/result')) return
  // The policy record is unique to this task and changes on every pause or
  // renewal. A delayed user capture must not borrow the new permission.
  if (expectedRevision !== undefined && expectedRevision !== grant.revision) return
  if (event.type === 'tool/call' || event.type === 'tool/result') {
    const save = db.transaction(() => {
      const current = keys(db, access)
      const live = tracking(db, task, access.now)
      if (!current.canSave || task !== current.task || !live || live.epoch !== grant.epoch) return false
      const currentRevision = live.revision === grant.revision && live.mode !== 'paused'
      if (!currentRevision && event.type !== 'tool/result') return false
      const maySnapshot = toolReceipt(db, task, event, access.now, live)
      return maySnapshot && currentRevision
    }, { important: true })
    if (!save || receiptOnly) return
  }
  if (!['pressure','compaction/start','compaction/end','turn/end','tool/call','tool/result'].includes(event.type ?? '')) return
  // Tool receipts have their own durable identity and must not wait on chat capture.
  if (!project && access.latestUserSource === null) return { pendingRevision: grant.revision }
  return transact(db, access, { action: 'snapshot' }, grant.revision)
}

export function desktopContinuation(db: Db, access: ContinuationAccess, body: Record<string, unknown>) {
  return transact(db, access, body)
}

function transact(db: Db, access: ContinuationAccess, body: Record<string, unknown>, autoRevision?: string) {
  const { sessionId, now } = access
  const { action, id } = body
  const readonly = action === 'suggest' || action === 'status' || action === 'draft' || action === 'list' ||
    action === 'preview' || action === 'receipts' || action === 'origin' || action === 'receiver'
  return db.transaction(() => {
    const { scope, target, task, canSave } = keys(db, access)
    const settings = () => canSave ? { mode: policy(db, task, now) } : { mode: 'paused', canSave: false }
    if (action === 'status') return settings()
    if (action === 'policy') {
      requireVisible(canSave || body.mode === 'paused')
      changePolicy(db, task, body.mode, now)
      return settings()
    }
    if (action === 'snapshot') {
      const grant = tracking(db, task, now)
      requireVisible(canSave && grant && grant.mode !== 'paused' && grant.revision === autoRevision)
    }
    // A retired project window cannot become a personal reader on unbind.
    // Keep cancellation available without ever returning the old content.
    if (!canSave && action !== 'cancel') {
      if (action === 'list') return { items: [], ...settings() }
      if (action === 'suggest') return { suggestion: null }
      requireVisible(false)
    }
    const prefix = 'continue:' + scope + ':'
    const read = (key: string, tool: string) => db.get<{ result: string }>(
      "SELECT result FROM operations WHERE op_id=? AND tool=? AND persona_id='main' AND status='ok' AND source='desktop'", [key, tool])
    const currentOrigin = (point: Point) => {
      const resolved = resolve(db, access, point.pointer)
      requireVisible(point.origin === hash([scope, resolved.session]) && point.content === resolved.content)
      return resolved
    }
    const currentProgress = (point: Point) => {
      const resolved = currentOrigin(point)
      return { text: resolved.text, project: resolved.project }
    }
    const inspect = (key: string, row = read(key, 'continuation-save')) => {
      requireVisible(row)
      const point: Point = JSON.parse(row.result)
      requireVisible(point.created <= now && now - point.created < lifetime)
      const destination = read('claim:' + key, 'continuation-claim')
      const claimed = destination && JSON.parse(destination.result).target
      requireVisible(!read('cancel:' + key, 'continuation-cancel') && (!claimed || claimed === target || point.origin === target))
      return { point, claimed }
    }
    if (action === 'draft' || action === 'save' || action === 'snapshot') {
      const resolved = resolve(db, access)
      const { content } = resolved
      // Only retirement of this exact point can open a new claim. A clock
      // boundary or a cancellation in another conversation cannot duplicate it.
      const original = prefix + hash([target, resolved.pointer, content])
      let key = original
      // Preserve every pre-existing id, including the last one produced by
      // the legacy loop. Never treat its final iteration as a usable draft.
      const retired = (id: string) => {
        const prior = read(id, 'continuation-save')
        return !!prior && (now - JSON.parse(prior.result).created >= lifetime ||
          !!read('cancel:' + id, 'continuation-cancel'))
      }
      let generation = 0
      while (generation < 32 && retired(key)) {
        key = prefix + hash([key, generation++])
      }
      if (generation === 32 && retired(key)) {
        // New generations are contiguous, append-only and addressable by
        // number. Search for the last saved one, then check its retirement.
        // Looking up existence (not expiry) also fences clock rollback.
        const at = (n: number) => prefix + hash(['renew', original, n])
        let lo = 0, hi = 1
        while (read(at(hi), 'continuation-save')) {
          lo = hi
          hi *= 2
          requireVisible(Number.isSafeInteger(hi))
        }
        while (hi - lo > 1) {
          const mid = lo + Math.floor((hi - lo) / 2)
          if (read(at(mid), 'continuation-save')) lo = mid
          else hi = mid
        }
        key = lo > 0 && !retired(at(lo)) ? at(lo) : at(hi)
      }
      if (action === 'draft') return { id: key, text: resolved.text, project: resolved.project }
      requireVisible(action === 'snapshot' || key === id)
      if (!read(key, 'continuation-save')) {
        record(db, key, 'continuation-save', { pointer: resolved.pointer, origin: target, task, created: now, content }, now)
      }
      inspect(key)
      return { id: key }
    }
    if (action === 'list' || action === 'suggest') {
      let before: number | undefined
      if (body.cursor !== undefined) {
        const cursor = body.cursor
        requireVisible(action === 'list' && typeof cursor === 'string' && cursor.startsWith(prefix) &&
          cursor.length === prefix.length + 64)
        currentProgress(inspect(cursor).point)
        before = db.get<{ position: number }>('SELECT rowid AS position FROM operations WHERE op_id=?', [cursor])?.position
        requireVisible(Number.isSafeInteger(before))
      }
      const items: { id: string; local: boolean; project: boolean; claimed: boolean; created: number }[] = []
      const seen = new Set<string>()
      for (const row of pointHistory(db, prefix, action === 'list', before)) {
        try {
          if (action === 'suggest') {
            // A retired or invalid latest point must not prompt with an older
            // version of the same task. Manual history is still available.
            const candidate: Point = JSON.parse(row.result)
            if (!candidate.task || seen.has(candidate.task) || candidate.origin === target) continue
            seen.add(candidate.task)
            if (policy(db, candidate.task, now) !== 'ask') continue
          }
          const { point, claimed } = inspect(row.id, row)
          const local = point.origin === target
          const project = 'checkpointId' in point.pointer
          if (action === 'suggest' && claimed) continue
          currentProgress(point)
          if (action === 'suggest') return { suggestion: row.id }
          if (items.length === pointPageSize) return { items, nextCursor: items[items.length - 1].id, ...settings() }
          items.push({ id: row.id, local, project, claimed: !!claimed, created: point.created })
        } catch { /* Expired, cancelled or assigned elsewhere. */ }
      }
      if (action === 'suggest') return { suggestion: null }
      return { items, ...settings() }
    }
    requireVisible(typeof id === 'string' && id.startsWith(prefix) && id.length === prefix.length + 64)
    const { point, claimed } = inspect(id)
    if (action === 'cancel') {
      requireVisible(point.origin === target || claimed === target)
      if (point.task) changePolicy(db, point.task, 'paused', now, true)
      record(db, 'cancel:' + id, 'continuation-cancel', {}, now)
      return { cancelled: true }
    }
    if (action === 'receiver') {
      // The claim stores only a hash. A source may find its existing receiver
      // without keeping a persistent navigation token or creating another claim.
      requireVisible(point.origin === target && claimed && claimed !== target && access.peers)
      requireVisible(currentOrigin(point).session === sessionId)
      const receiver = access.peers.ids.find(key => typeof key === 'string' && key.length > 0 &&
        key.length <= 200 && !key.startsWith('qq-') && hash([scope, key]) === claimed)
      requireVisible(receiver)
      const peer = access.peers.access(receiver)
      requireVisible(peer && peer.sessionId === receiver)
      const active = keys(db, peer)
      requireVisible(active.canSave && active.target === claimed && active.scope === scope)
      const progress = resolve(db, peer, point.pointer)
      requireVisible(progress.session === sessionId && progress.content === point.content)
      return { receiverSession: receiver }
    }
    if (action === 'origin') {
      // Only the actual receiver can navigate back. Resolve the referenced
      // source again, even if a preview succeeded a moment ago.
      requireVisible(claimed === target && point.origin !== target)
      return { originSession: currentOrigin(point).session }
    }
    requireVisible(action === 'preview' || action === 'claim' || action === 'receipts')
    const progress = currentProgress(point)
    if (action === 'receipts') {
      requireVisible(point.task)
      return receiptPage(db, point.task, id, body)
    }
    if (action === 'claim') {
      requireVisible(point.origin !== target)
      if (!claimed) record(db, 'claim:' + id, 'continuation-claim', { target }, now)
    }
    return { id, ...progress, replayed: !!claimed, effects: point.task ? toolSummary(db, point.task) : null }
  }, { important: !readonly, deferred: readonly })
}
