import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { projectDatabaseAt } from '../../../test/fixtures/project-schema.mjs'
import { Core, SCHEMA_VERSION, bindSession, ensureProject, migrate, quarantineSource, saveCheckpoint, unbindSession } from 'dsh-psyche-core'
import { EcosystemIpc } from '../../../dist/lib/ecosystem-ipc.js'
import { createCoreMemoryParticipant } from '../../../dist/lib/ecosystem-memory.js'
import { createProjectMemoryAccess } from '../../../dist/lib/ecosystem-project.js'
import { EcosystemRuntime } from '../../../dist/lib/ecosystem-runtime.js'
import { EcosystemOwner } from '../../../dist/lib/ecosystem-owner.js'
import { ecosystemRoute } from '../../../dist/lib/ecosystem-http.js'
import { OwnerHttpAuthority } from '../../../dist/lib/owner-http.js'
import { AdminTokenHolder, checkAdminRequest } from '../../../dist/lib/qq-admin-auth.js'
import { sendJson } from '../../../dist/lib/bootstrap-http.js'
import { createOwnerHttpClient } from '../../../tools/lib/owner-http-client.mjs'

const temporary = mkdtempSync(join(tmpdir(), 'psyche-mcp-'))
const db = projectDatabaseAt(join(temporary, 'project.sqlite'), 55)
const core = new Core({ db, config: {}, dataDir: temporary })
const access = createProjectMemoryAccess(() => db, () => !core.writesFrozen)
const runtime = new EcosystemRuntime({ ready: () => true, permits: () => true, projectMemory: access })
const ipc = new EcosystemIpc(runtime, () => true)
const client = new Client({ name: 'psyche-mcp-development', version: '1.0.0' }, { capabilities: {} })
const second = new Client({ name: 'psyche-mcp-second-tool', version: '1.0.0' }, { capabilities: {} })
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const keyFile = join(temporary, 'mcp.pem')
const pairingFile = join(temporary, 'pairing.json')

async function project(projectId, sessionRef, bindingId, goal, branchKey = '') {
  ensureProject(db, { projectId, canonicalName: `Project ${projectId}` })
  bindSession(db, { bindingId, projectId, platform: 'desktop', sessionRef, grantGeneration: bindingId })
  const { sourceId } = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef,
    origin: 'user', kind: 'message', text: goal })
  saveCheckpoint(db, { projectId, branchKey, bindingId, mode: 'manual', requestId: `request-${bindingId}`,
    fromSeq: 1, toSeq: 1, algorithmVersion: 'manual-v1', digest: { bodyJson: JSON.stringify({ goal }) },
    revision: { currentGoal: goal, decisions: ['Review the actual implementation'], generator: 'manual' },
    references: [{ itemKey: 'goal', sourceId }] })
  return sourceId
}

const call = (name, args = {}) => client.callTool({ name, arguments: args })
const published = () => runtime.list().find(entry => entry.component === 'roxla.psyche-project-mcp')

async function connectMcp(target, keyPath, pairingPath) {
  const created = spawnSync(process.execPath, [cli, 'keygen', keyPath], { encoding: 'utf8', windowsHide: true })
  assert.equal(created.status, 0, created.stderr)
  const identity = JSON.parse(created.stdout)
  const pairing = await ipc.pair(identity.component, identity.publicKey)
  writeFileSync(pairingPath, JSON.stringify(pairing))
  await target.connect(new StdioClientTransport({ command: process.execPath,
    args: [cli, 'connect', keyPath, pairingPath], stderr: 'pipe' }))
  return runtime.list().find(entry => entry.peerFingerprint === pairing.fingerprint)
}

try {
  ensureProject(db, { projectId: 'project-legacy', canonicalName: 'Existing v55 project' })
  assert.equal(db.userVersion(), 55)
  const [migration] = migrate(db)
  assert.equal(migration.version, 56)
  const snapshot = new DatabaseSync(migration.backupFile, { readOnly: true })
  try {
    assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 55)
    assert.equal(snapshot.prepare("SELECT canonical_name FROM projects WHERE project_id='project-legacy'").get().canonical_name, 'Existing v55 project')
    assert.equal(snapshot.prepare("SELECT name FROM sqlite_master WHERE name='project_checkpoint_submissions'").get(), undefined)
  } finally { snapshot.close() }
  assert.equal(db.tableCount(), 101)
  assert.equal(db.userVersion(), SCHEMA_VERSION)
  assert.deepEqual(migrate(db), [])
  const memory = runtime.register(createCoreMemoryParticipant(() => db, access), true)
  await runtime.authorize(memory.registrationId, 1)
  const sharedSource = await project('project-a', 'desktop-a', 'binding-a', 'Shared deployment checklist', 'release')
  await project('project-a', 'desktop-a-internal', 'binding-a-internal', 'Private-sibling deployment checklist', 'internal')
  await project('project-b', 'desktop-b', 'binding-b', 'Unshared project notes')
  const registration = await connectMcp(client, keyFile, pairingFile)
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), [
    'psyche_project_index', 'psyche_project_brief', 'psyche_project_checkpoint', 'psyche_project_search',
    'psyche_project_versions', 'psyche_project_decisions',
    'psyche_project_submit_checkpoint',
  ])
  assert.equal((await call('psyche_project_brief')).isError, true)
  assert.equal(registration.status, 'discovered')
  await runtime.authorize(registration.id, registration.revision)
  const active = published()
  assert.equal((await call('psyche_project_index')).isError, true)
  assert.throws(() => runtime.setProjectShare(active.id, active.instanceId, active.revision, 'desktop-a', 'missing'), /PROJECT_UNAVAILABLE/u)
  runtime.setProjectShare(active.id, active.instanceId, active.revision, 'desktop-a', 'release')
  const { content: index } = await call('psyche_project_index')
  assert.deepEqual(JSON.parse(index[0].text).projects.map(value => [value.projectId, value.branchKey]), [['project-a', 'release']])
  const { content: brief } = await call('psyche_project_brief')
  assert.match(brief[0].text, /Shared deployment checklist/u)
  assert.doesNotMatch(brief[0].text, /Unshared project notes/u)
  const { content: result } = await call('psyche_project_checkpoint')
  const checkpoint = JSON.parse(result[0].text)
  assert.equal(checkpoint.projectId, 'project-a')
  assert.equal(checkpoint.revision, 1)
  assert.equal((await call('psyche_project_brief', { projectId: 'project-b' })).isError, true)
  assert.equal((await call('psyche_project_search', { query: 'deployment' })).isError, true)
  runtime.setProjectShare(active.id, active.instanceId, published().revision, 'desktop-a', 'release', true)
  const evidence = await call('psyche_project_search', { query: 'DEPLOYMENT' })
  assert.equal(evidence.isError, undefined)
  assert.deepEqual(JSON.parse(evidence.content[0].text).matches, [{ sourceId: sharedSource, excerpt: 'Shared deployment checklist' }])
  assert.deepEqual(JSON.parse((await call('psyche_project_search', { query: 'Private-sibling' })).content[0].text).matches, [])
  assert.equal((await call('psyche_project_search', { query: 'deployment', branchKey: 'internal' })).isError, true)
  assert.equal((await call('psyche_project_versions')).isError, true)
  assert.equal((await call('psyche_project_checkpoint', { revision: 1 })).isError, true)
  assert.equal((await call('psyche_project_submit_checkpoint', { requestId: 'mcp-draft-001', expectedRevision: 1,
    draft: { goal: 'Valid draft', nextStep: 'Review first' } })).isError, true)
  const updatedSource = await core.capture({ platform: 'desktop', channel: 'desktop', sessionRef: 'desktop-a', origin: 'user',
    kind: 'message', text: 'Revised public deployment steps' })
  saveCheckpoint(db, { projectId: 'project-a', branchKey: 'release', bindingId: 'binding-a', mode: 'manual', requestId: 'second-a',
    fromSeq: 2, toSeq: 2, algorithmVersion: 'manual-v1', digest: { bodyJson: '{}', sourceIds: [updatedSource.sourceId] },
    revision: { currentGoal: 'Revised public deployment steps', decisions: ['Keep the verified release sequence'], generator: 'manual' },
    references: [{ itemKey: 'goal', sourceId: updatedSource.sourceId }], expectedRevision: 1 })
  runtime.setProjectShare(active.id, active.instanceId, published().revision, 'desktop-a', 'release', false, true)
  const versions = JSON.parse((await call('psyche_project_versions')).content[0].text)
  assert.deepEqual(versions.versions.map(value => value.revision), [2, 1])
  assert.deepEqual(JSON.parse((await call('psyche_project_versions', { beforeRevision: 2 })).content[0].text).versions.map(value => value.revision), [1])
  const historical = await call('psyche_project_brief', { revision: 1 })
  assert.match(historical.content[0].text, /Shared deployment checklist/u)
  assert.doesNotMatch(historical.content[0].text, /Revised public deployment/u)
  assert.match((await call('psyche_project_brief', { revision: 2 })).content[0].text, /Revised public deployment/u)
  assert.equal((await call('psyche_project_brief', { revision: 3 })).isError, true)
  assert.equal((await call('psyche_project_versions', { branchKey: 'internal' })).isError, true)
  const decisions = JSON.parse((await call('psyche_project_decisions')).content[0].text).decisions
  assert.deepEqual(decisions.map(value => [value.statement, value.revision]), [
    ['Keep the verified release sequence', 2], ['Review the actual implementation', 1],
  ])
  assert.equal((await call('psyche_project_search', { query: 'deployment', revision: 1 })).isError, true)
  runtime.setProjectShare(active.id, active.instanceId, published().revision, 'desktop-a', 'release', true, true)
  assert.deepEqual(JSON.parse((await call('psyche_project_search', { query: 'checklist', revision: 1 })).content[0].text).matches,
    [{ sourceId: sharedSource, excerpt: 'Shared deployment checklist' }])
  const other = await connectMcp(second, join(temporary, 'other.pem'), join(temporary, 'other.json'))
  assert.notEqual(other.id, active.id)
  await runtime.authorize(other.id, other.revision)
  const otherActive = runtime.list().find(entry => entry.id === other.id)
  runtime.setProjectShare(other.id, otherActive.instanceId, otherActive.revision, 'desktop-b', '')
  const otherView = await second.callTool({ name: 'psyche_project_brief' })
  assert.match(otherView.content[0].text, /Unshared project notes/u)
  assert.doesNotMatch(otherView.content[0].text, /Shared deployment checklist/u)
  assert.equal((await second.callTool({ name: 'psyche_project_search', arguments: { query: 'notes' } })).isError, true)
  assert.equal(unbindSession(db, { bindingId: 'binding-a' }), true)
  bindSession(db, { bindingId: 'binding-a2', projectId: 'project-a', platform: 'desktop', sessionRef: 'desktop-a', grantGeneration: 'binding-a2' })
  assert.equal((await call('psyche_project_brief')).isError, true)
  runtime.setProjectShare(active.id, active.instanceId, published().revision, 'desktop-a', 'release')
  assert.equal((await call('psyche_project_brief')).isError, undefined)
  assert.equal((await call('psyche_project_search', { query: 'deployment' })).isError, true)
  runtime.setProjectShare(active.id, active.instanceId, published().revision, 'desktop-a', 'release', true, true)
  quarantineSource(db, { sourceId: sharedSource, reason: 'scope-withdrawn' })
  assert.equal((await call('psyche_project_search', { query: 'deployment', revision: 1 })).isError, true)
  assert.equal((await call('psyche_project_brief', { revision: 1 })).isError, true)
  assert.deepEqual(JSON.parse((await call('psyche_project_versions')).content[0].text).versions.map(value => value.revision), [2])
  assert.deepEqual(JSON.parse((await call('psyche_project_decisions')).content[0].text).decisions.map(value => value.revision), [2])

  const keys = generateKeyPairSync('ed25519')
  const owner = new EcosystemOwner(keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'))
  const holder = new AdminTokenHolder()
  const authority = new OwnerHttpAuthority(owner, holder)
  const route = ecosystemRoute({ runtime, current: () => true, owner, projectIntakeCore: () => core, guard(request, response) {
    if (checkAdminRequest(request, { token: holder.token }).ok) return true
    sendJson(response, 403, { ok: false })
    return false
  } })
  authority.register(route)
  const gateway = authority.gateway()
  const dispatch = async (url, method, body, headers = {}) => {
    const response = { statusCode: 0, content: null, end(value) { this.content = JSON.parse(value) } }
    await gateway.handler({ url, method, body, headers: { host: '127.0.0.1', ...headers } }, response)
    return { status: response.statusCode, body: response.content }
  }
  const manager = createOwnerHttpClient(keys.privateKey, dispatch)
  const token = await manager.session()
  const manage = body => manager.call(route.path, { method: 'POST', body, token })
  const grant = { action: 'share-project', id: active.id, instanceId: active.instanceId, revision: published().revision,
    sessionRef: 'desktop-a', branchKey: 'release', allowEvidence: true, allowHistory: true, allowSubmission: true }
  assert.equal((await manage(grant)).status, 200)
  const submission = { requestId: 'mcp-draft-001', expectedRevision: 2, draft: { goal: 'Reviewed external deployment checklist',
    nextStep: 'Verify production at the next maintenance window', decision: 'Use the signed release' } }
  const submit = input => call('psyche_project_submit_checkpoint', input)
  const staged = await submit(submission)
  assert.equal(staged.isError, undefined, staged.content[0].text)
  const receipt = JSON.parse(staged.content[0].text)
  assert.equal(receipt.state, 'pending')
  assert.deepEqual(JSON.parse((await submit(submission)).content[0].text), receipt)
  assert.equal((await submit({ ...submission, draft: { ...submission.draft, nextStep: 'Replace after submit' } })).isError, true)
  assert.equal(db.get("SELECT count(*) AS n FROM sources WHERE platform='project-mcp'").n, 0)
  assert.equal(JSON.parse((await call('psyche_project_checkpoint')).content[0].text).revision, 2)
  assert.equal((await dispatch(route.path, 'POST', { action: 'project-submissions' })).status, 403)
  const listed = (await manage({ action: 'project-submissions' })).body.submissions
  assert.equal(listed.length, 1)
  assert.equal(listed[0].branchKey, 'release')
  assert.equal(listed[0].draft.goal, submission.draft.goal)
  const approve = { action: 'decide-project-submission', submissionId: receipt.submissionId, draftHash: listed[0].draftHash, decision: 'approve' }
  assert.equal((await manage({ ...approve, draftHash: 'a'.repeat(64) })).status, 409)
  db.exec(`CREATE TEMP TRIGGER reject_intake_fixture BEFORE UPDATE ON project_checkpoint_submissions WHEN NEW.state='approved'
    BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;`)
  assert.equal((await manage(approve)).status, 400)
  assert.equal(db.get("SELECT count(*) AS n FROM sources WHERE platform='project-mcp'").n, 0)
  assert.equal(JSON.parse((await call('psyche_project_checkpoint')).content[0].text).revision, 2)
  db.exec('DROP TRIGGER reject_intake_fixture')
  const accepted = await manage(approve)
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body))
  assert.equal(accepted.body.result.revision, 3)
  assert.equal((await manage(approve)).body.result.revision, 3)
  assert.equal(JSON.parse((await submit(submission)).content[0].text).state, 'approved')
  assert.equal(db.get('SELECT draft FROM project_checkpoint_submissions WHERE submission_id=?', [receipt.submissionId]).draft, null)
  const approvedSource = db.get("SELECT source_id AS id FROM sources WHERE platform='project-mcp'").id
  assert.equal((await core.fetch([approvedSource], 2000, { surface: 'personal' })).items[0].type, 'missing')
  assert.match((await call('psyche_project_brief')).content[0].text, /Reviewed external deployment checklist/u)
  assert.equal(JSON.parse((await call('psyche_project_search', { query: 'Reviewed external', revision: 3 })).content[0].text).matches[0].sourceId, approvedSource)
  assert.doesNotMatch((await second.callTool({ name: 'psyche_project_brief' })).content[0].text, /Reviewed external/u)
  assert.equal((await submit({ ...submission, requestId: 'mcp-stale-head-001' })).isError, true)
  const later = JSON.parse((await submit({ ...submission, requestId: 'mcp-draft-002', expectedRevision: 3 })).content[0].text)
  const pending = (await manage({ action: 'project-submissions' })).body.submissions[0]
  quarantineSource(db, { sourceId: approvedSource, reason: 'scope-withdrawn' })
  assert.equal((await call('psyche_project_brief', { revision: 3 })).isError, true)
  runtime.setProjectShare(active.id, active.instanceId, published().revision, null, '')
  assert.equal((await manage({ ...approve, submissionId: later.submissionId, draftHash: pending.draftHash })).body.error,
    'ECOSYSTEM_PROJECT_SUBMISSION_UNAVAILABLE')
  assert.equal((await manage({ ...approve, submissionId: later.submissionId, draftHash: pending.draftHash, decision: 'reject' })).body.result.state, 'rejected')
  assert.equal(db.get("SELECT count(*) AS n FROM sources WHERE platform='project-mcp'").n, 1)

  assert.equal((await call('psyche_project_brief')).isError, true)
  await runtime.revoke(active.id, published().revision)
  assert.equal((await call('psyche_project_checkpoint')).isError, true)
  console.log('MCP/IPC project development PASS: history, branch grants, signed intake, scoped publication, rejection and revocation')
} finally {
  await Promise.allSettled([client.close(), second.close()])
  await ipc.dispose()
  await runtime.dispose()
  db.close()
  rmSync(temporary, { recursive: true, force: true })
}
