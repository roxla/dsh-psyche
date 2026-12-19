import { PSYCHE_PROTOCOLS, type PsycheParticipant, type PsycheParticipantRegistration } from 'dsh-psyche-contract'
import type { EcosystemRuntime } from './ecosystem-runtime.js'
import { ecosystemWire } from './ecosystem-manifest.js'

interface NativeTool {
  name: string
  parameters?: { type?: unknown; properties?: Record<string, { type?: unknown }>; required?: unknown }
  output?: { schema?: { type?: unknown; properties?: Record<string, unknown> } }
}
export interface NativeTools {
  executable?(name: string): NativeTool | undefined
  execute?(input: { calls: { type: 'tool-call'; id: string; name: string; arguments: string }[]; signal: AbortSignal }):
    Promise<{ results: { callId: string; result: { isError: boolean; value?: unknown } }[] }>
}

function resolvePageTool(tools: NativeTools, name: string): NativeTool | null {
  if (!tools.execute || !tools.executable) return null
  const definition = tools.executable(name)
  const input = definition?.parameters
  const output = definition?.output?.schema
  if (definition?.name !== name || input?.type !== 'object' || input.properties?.url?.type !== 'string' ||
      !Array.isArray(input.required) || input.required.length !== 1 || input.required[0] !== 'url' ||
      output?.type !== 'object' || !output.properties ||
      !['url', 'title', 'text', 'publishedAt', 'extraction'].every(key => Object.hasOwn(output.properties!, key))) {
    return null
  }
  return definition
}

function pageParticipant(name: string, tools: NativeTools, definition: NativeTool): PsycheParticipant {
  const protocol = PSYCHE_PROTOCOLS.intake
  const requireCurrent = (): void => {
    if (resolvePageTool(tools, name) !== definition) throw new Error('ECOSYSTEM_DSH_TOOL_UNAVAILABLE')
  }
  return {
    manifest: {
      $schema: 'https://github.com/T-Auto/dsh-std/raw/83eee7fdb3e3096005bb6aeded1e7b6458727d35/packages/manifest/schema/dsh-plugin-0.15.schema.json',
      manifestVersion: '0.15',
      id: 'roxla.psyche-dsh-page-tool',
      name: `DSH 网页工具 · ${name}`,
      version: '0.1.0',
      facets: { host: { entry: 'dist/lib/ecosystem-dsh-tools.js', apiVersion: 'v1alpha1' } },
      permissions: [{ name: 'capability.public', scope: 'public' }],
      contributes: { 'x-psyche.capabilities': [
        { ...protocol, id: 'roxla.psyche-dsh-page-tool.intake', name: 'intake', spec: { operations: ['read-public-page'] } },
      ] },
    },
    activate() {
      requireCurrent()
      return {
        async invoke(call) {
          requireCurrent()
          if (call.signal.aborted || call.operation !== 'read-public-page' || !call.input || typeof call.input !== 'object' ||
              !('url' in call.input) || typeof call.input.url !== 'string') throw new Error('ECOSYSTEM_INVALID_PAGE_REQUEST')
          const response = await tools.execute!({ calls: [{
            type: 'tool-call', id: call.taskId, name, arguments: JSON.stringify({ url: call.input.url }),
          }], signal: call.signal })
          requireCurrent()
          const [outcome] = response.results
          if (response.results.length !== 1 || outcome?.callId !== call.taskId || outcome.result.isError) {
            throw new Error('ECOSYSTEM_DSH_TOOL_FAILED')
          }
          return ecosystemWire(outcome.result.value, 64 * 1024)
        },
      }
    },
  }
}

/** Bind the explicitly mapped, globally executable DSH tool to a public-page participant. */
export function bindDshPageReader(options: {
  runtime: EcosystemRuntime
  tools: unknown
  toolName: string
  onChange(listener: () => void): () => void
  current(): boolean
  report(): void
}): () => Promise<void> {
  const name = options.toolName.trim()
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) || name === 'run_code' || name.toLowerCase().startsWith('psyche_')) {
    if (name) options.report()
    return async () => {}
  }
  const tools = options.tools as NativeTools
  let registered: { definition: NativeTool; registration: PsycheParticipantRegistration } | null = null
  let draining: Promise<void> | null = null
  let closed = false
  const refresh = (): void => {
    if (draining) return
    try {
      const definition = !closed && options.current() ? resolvePageTool(tools, name) : null
      if (registered?.definition === definition) return
      if (registered) {
        draining = registered.registration.dispose().catch(options.report).finally(() => {
          draining = null
          refresh()
        })
        registered = null
      } else if (definition) {
        registered = { definition, registration: options.runtime.register(pageParticipant(name, tools, definition), true) }
      } else if (!closed && options.current()) options.report()
    } catch { options.report() }
  }
  const unwatch = options.onChange(refresh)
  refresh()
  return async () => {
    closed = true
    unwatch()
    refresh()
    await draining
  }
}
