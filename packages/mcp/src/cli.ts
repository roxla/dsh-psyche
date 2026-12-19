#!/usr/bin/env node
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { COMPONENT, ProjectPeer, readPairing, VERSION, type ProjectRequest, type SubmissionRequest } from './peer.js'

const INPUT_SCHEMA = { type: 'object', properties: {}, additionalProperties: false } as const
const REVISION = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const
const SELECT_REVISION = { type: 'object', properties: { revision: REVISION }, additionalProperties: false } as const
const VERSION_LIST = { type: 'object', properties: { beforeRevision: REVISION }, additionalProperties: false } as const
const SEARCH_SCHEMA = { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 120 }, revision: REVISION },
  required: ['query'], additionalProperties: false } as const
const DRAFT_ENTRY = { type: 'string', maxLength: 320 } as const
const DRAFT_FIELDS = { goal: DRAFT_ENTRY, completed: DRAFT_ENTRY, blocker: DRAFT_ENTRY, nextStep: DRAFT_ENTRY, decision: DRAFT_ENTRY }
const SUBMIT_NAME = 'psyche_project_submit_checkpoint'
const SUBMIT_SCHEMA = { type: 'object', properties: { requestId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{12,80}$' },
  expectedRevision: REVISION, draft: { type: 'object', properties: DRAFT_FIELDS, required: ['goal'], additionalProperties: false } },
  required: ['requestId', 'expectedRevision', 'draft'], additionalProperties: false } as const
const submitTool = { name: SUBMIT_NAME, inputSchema: SUBMIT_SCHEMA,
  description: 'Submit a draft for Owner review of the currently shared project branch. Requires a separate submission grant. The current checkpoint changes only after approval.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
const TOOLS = [
  { name: 'psyche_project_index', inputSchema: INPUT_SCHEMA, description: 'List the project branch shared with this MCP process.' },
  { name: 'psyche_project_brief', inputSchema: SELECT_REVISION, description: 'Read or export an authorized project brief as Markdown.' },
  { name: 'psyche_project_checkpoint', inputSchema: SELECT_REVISION, description: 'Read an authorized checkpoint and summary. Older revisions require a history grant.' },
  { name: 'psyche_project_search', inputSchema: SEARCH_SCHEMA, description: 'Search referenced excerpts. Requires an evidence grant, and a history grant for a selected revision.' },
  { name: 'psyche_project_versions', inputSchema: VERSION_LIST, description: 'List accessible revisions of this branch. Requires a history grant.' },
  { name: 'psyche_project_decisions', inputSchema: SELECT_REVISION, description: 'Read decisions from recent accessible revisions or a selected revision. Requires a history grant.' },
].map(tool => ({ ...tool,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false } }))

function toolInput(name: string, args: Record<string, unknown>): ProjectRequest | null {
  const tool = TOOLS.find(item => item.name === name)
  if (!tool || Object.keys(args).some(key => !Object.hasOwn(tool.inputSchema.properties, key))) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
  const { revision, beforeRevision, query } = args
  for (const value of [revision, beforeRevision]) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)) {
      throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    }
  }
  const selected = typeof revision === 'number' ? { revision } : {}
  if (name === 'psyche_project_versions') return { history: true, ...(typeof beforeRevision === 'number' ? { before: beforeRevision } : {}) }
  if (name === 'psyche_project_decisions') return { decisions: true, ...selected }
  if (name === 'psyche_project_search') {
    if (typeof query !== 'string' || !query.trim() || query.length > 120 || /[\u0000-\u001f\u007f]/u.test(query)) {
      throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
    }
    return { query: query.trim(), ...selected }
  }
  return typeof revision === 'number' ? { revision } : null
}

function submissionInput(args: Record<string, unknown>): SubmissionRequest {
  const { requestId, expectedRevision, draft } = args
  if (Object.keys(args).some(key => !Object.hasOwn(SUBMIT_SCHEMA.properties, key)) ||
      typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{12,80}$/u.test(requestId) ||
      typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
      !draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
  const entries = Object.entries(draft)
  if (entries.some(([key, value]) => !Object.hasOwn(DRAFT_FIELDS, key) || typeof value !== 'string' || value.length > 320 ||
      /[\u0000-\u001f\u007f]/u.test(value))) throw new Error('ECOSYSTEM_PROJECT_SUBMISSION_INVALID')
  return { requestId, expectedRevision, draft: Object.fromEntries(entries) }
}

function textFile(path: string): string {
  const info = statSync(path)
  if (!info.isFile() || info.size > 4096) throw new Error('PSYCHE_MCP_INVALID_FILE')
  return readFileSync(path, 'utf8').replace(/^\uFEFF/u, '')
}

async function run(keyFile: string, pairingFile: string): Promise<void> {
  const key = createPrivateKey(textFile(keyFile))
  const peer = new ProjectPeer(key, readPairing(JSON.parse(textFile(pairingFile))))
  const server = new Server({ name: COMPONENT, version: VERSION }, { capabilities: { tools: {} } })
  server.onclose = () => peer.close()
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS, submitTool] }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params
    try {
      if (name === SUBMIT_NAME) {
        const receipt = await peer.submit(extra.signal, submissionInput(args ?? {}))
        return { content: [{ type: 'text' as const, text: JSON.stringify(receipt) }] }
      }
      const requested = toolInput(name, args ?? {})
      const { projectId, branchKey, name: projectName, checkpointId, revision, brief, matches, versions, decisions, nextBefore } =
        await peer.read(extra.signal, requested)
      if (name === 'psyche_project_brief') return { content: [{ type: 'text' as const, text: brief }] }
      const value = name === 'psyche_project_index' ? { projects: [{ projectId, branchKey, name: projectName }] }
        : name === 'psyche_project_search' && matches ? { projectId, branchKey, checkpointId, revision, matches }
          : name === 'psyche_project_versions' && versions ? { projectId, branchKey, checkpointId, versions, nextBefore }
            : name === 'psyche_project_decisions' && decisions ? { projectId, branchKey, checkpointId, decisions }
              : name === 'psyche_project_checkpoint' ? { projectId, branchKey, checkpointId, revision, brief } : null
      if (value === null) throw new Error('ECOSYSTEM_PROJECT_UNAVAILABLE')
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }
    } catch (error) {
      const reason = error instanceof Error && /^ECOSYSTEM_[A-Z_]+$/u.test(error.message) ? error.message : 'ECOSYSTEM_PROJECT_UNAVAILABLE'
      return { isError: true, content: [{ type: 'text' as const, text: `项目上下文暂不可用（${reason}）。` }] }
    }
  })
  try {
    await peer.registered()
    await server.connect(new StdioServerTransport())
    process.stdin.once('end', () => { peer.close(); void server.close().catch(() => {}) })
  } catch (error) {
    peer.close()
    throw error
  }
}

const [mode, keyFile, pairingFile] = process.argv.slice(2)
try {
  if (mode === 'keygen' && keyFile) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    writeFileSync(keyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 })
    process.stdout.write(`${JSON.stringify({ component: COMPONENT,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') })}\n`)
  } else if (mode === 'connect' && keyFile && pairingFile) await run(keyFile, pairingFile)
  else throw new Error('Usage: psyche-mcp keygen KEY_FILE | connect KEY_FILE PAIRING_JSON')
} catch (error) {
  const reason = error instanceof Error && /^PSYCHE_MCP_[A-Z_]+$/u.test(error.message) ? error.message
    : '无法启动 Psyche MCP。用法：psyche-mcp keygen KEY_FILE 或 connect KEY_FILE PAIRING_JSON'
  process.stderr.write(`${reason}\n`)
  process.exitCode = 1
}
