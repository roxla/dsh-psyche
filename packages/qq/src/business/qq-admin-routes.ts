import type { QqBridgeTarget } from './qq-bridge.js'
import { errorText, type QqAdminResult, type QqAdminService } from './qq-admin-service.js'
import type { QqProviderSwitch } from '../provider-switch.js'

type Method = 'GET' | 'POST'
type Body = Record<string, unknown>

interface QqAdminPrincipal {
  readonly id: string
  readonly signal?: AbortSignal
  isCurrent(): boolean
}

interface AdminCall {
  readonly owner: QqAdminPrincipal
  readonly body: Body
  readonly query: URLSearchParams
}

interface RouteOptions<Request, Response> {
  owner(request: Request, response: Response, method: Method): QqAdminPrincipal | null
  readBody(request: Request): Promise<Body>
  send(response: Response, status: number, body: Body): void
  noStore(response: Response): void
  service(): Promise<QqAdminService>
  providerSwitch: QqProviderSwitch | null
  switchProvider(revision: unknown, applySaved: boolean, owner: QqAdminPrincipal): Promise<void>
  pauseProvider(): Promise<void>
  diagnostics(service: QqAdminService): Promise<Body>
  issueSlangHandle(target: QqBridgeTarget): string
  resolveSlangHandle(handle: string): { kind: 'private' | 'group'; id: string }
}

type Operation = (request: AdminCall) => QqAdminResult | Promise<QqAdminResult>

const fail = (status: number, error: string): QqAdminResult => ({ status, body: { ok: false, error } })
const expired = (): QqAdminResult => fail(403, 'E_OWNER_RESULT_EXPIRED')

function slangTarget(key: string): QqBridgeTarget | null {
  const match = /^(private|group):([1-9][0-9]{0,19})$/.exec(key)
  if (!match) return null
  return match[1] === 'private' ? { kind: 'private', userId: match[2]! } : { kind: 'group', groupId: match[2]! }
}

/** Native QQ settings routes. The caller supplies host authentication and protected service ports. */
export function createQqAdminRoutes<Request extends { method?: string; url?: string }, Response>(
  options: RouteOptions<Request, Response>,
) {
  const { send } = options
  const withService = (operate: (service: QqAdminService, call: AdminCall) => ReturnType<Operation>): Operation =>
    async (call) => {
      const service = await options.service()
      return call.owner.isCurrent() ? service.withWriteAuthority(() => call.owner.isCurrent(), () => operate(service, call)) : expired()
    }

  const route = (path: string, config: { GET?: Operation; POST?: Operation; noStore?: boolean }) => ({
    kind: 'exact' as const,
    path: `/api/psyche/qq/admin/${path}`,
    async handler(request: Request, response: Response): Promise<void> {
      const method = request.method?.toUpperCase()
      if ((method !== 'GET' && method !== 'POST') || !config[method]) { send(response, 403, fail(403, 'E_OWNER_ROUTE').body); return }
      const owner = options.owner(request, response, method)
      if (!owner) return
      try {
        let query: URLSearchParams
        try { query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams } catch {
          send(response, 400, fail(400, 'invalid-url').body)
          return
        }
        let body: Body
        try { body = method === 'POST' ? await options.readBody(request) : {} } catch {
          send(response, 400, fail(400, 'invalid-json').body)
          return
        }
        if (!owner.isCurrent()) { send(response, 403, expired().body); return }
        const result = await config[method]({ owner, body, query })
        if (!owner.isCurrent()) { send(response, 403, expired().body); return }
        if (config.noStore) options.noStore(response)
        send(response, result.status, result.body)
      } catch {
        send(response, 500, fail(500, 'internal').body)
      }
    },
  })

  return [
    route('provider', { POST: async ({ body, owner }) => {
      const selection = options.providerSwitch
      if (!selection) return fail(503, 'QQ 接入配置不可用')
      try {
        if (body.action === 'save') selection.save(body)
        else if (body.action === 'apply' || body.action === 'resume') {
          await options.switchProvider(body.revision, body.action === 'apply', owner)
        } else if (body.action === 'stop') await options.pauseProvider()
        else return fail(400, '未知接入配置操作')
        return { status: 200, body: { ok: true, providerSwitch: selection.view() } }
      } catch (error) {
        const message = errorText(error)
        const code = /^[a-zA-Z0-9_-]{1,80}$/u.test(message) ? message : 'QQ_PROVIDER_SWITCH_FAILED'
        return { status: code.includes('CONFLICT') || code.includes('BUSY') ? 409 : 400,
          body: { ok: false, error: { code, message: '接入操作未完成' }, providerSwitch: selection.view() } }
      }
    } }),
    route('access', { GET: withService(service => service.accessView()), POST: withService((service, { body }) => service.saveAccess(body)) }),
    route('access/clear', { POST: withService((service, { body }) => service.clearAccess(body)) }),
    route('access/reapply', { POST: withService(service => service.reapplyAccess()) }),
    route('access/regrant', { POST: withService((service, { body }) => service.regrantAccess(body)) }),
    route('model', { GET: withService(service => service.modelView()), POST: withService((service, { body }) => service.saveModel(body)) }),
    route('model/clear', { POST: withService((service, { body }) => service.clearModel(body)) }),
    route('model/efforts', { GET: withService((service, { query }) => service.efforts(query.get('provider') ?? '', query.get('model') ?? '')) }),
    route('workspace', {
      GET: withService(service => service.workspaceView()),
      POST: withService((service, { body, owner }) => {
        const assertOwner = () => {
          if (!owner.isCurrent()) throw new Error('E_OWNER_RESULT_EXPIRED')
        }
        if (body.action === 'dir') return service.workspaceSetDir(body)
        if (body.action === 'open') return service.workspaceOpenObject(body, assertOwner)
        return service.renameWorkspace(body, assertOwner)
      }),
    }),
    route('session-history', { GET: withService((service, { query }) => service.workspaceObjectHistory({
      handle: query.get('handle') ?? '', limit: query.get('limit') ?? '50',
    })) }),
    route('bridge', { GET: () => fail(405, 'method-not-allowed'), POST: withService((service, { body, owner }) => {
      const action = body.action
      return action === 'connect' || action === 'disconnect' || action === 'reconnect' || action === 'test'
        ? service.bridgeAction(action, () => owner.isCurrent()) : fail(400, 'invalid-action')
    }) }),
    route('snowluma', { GET: withService(service => service.snowlumaView()), POST: withService((service, { body, owner }) => {
      const action = body.action
      if (action === 'dir') return service.snowlumaSetDir(body)
      if (action === 'pick-start') return service.snowlumaPickStart()
      if (action === 'pick-poll') return service.snowlumaPickPoll(body)
      if (action === 'start' || action === 'restart' || action === 'stop' || action === 'webui' || action === 'check') {
        return service.snowlumaAction(action, body, () => owner.isCurrent())
      }
      return fail(400, 'invalid-action')
    }) }),
    route('reply-status', { GET: withService(service => service.replyWindowStatus()) }),
    route('blocked', {
      GET: withService(service => ({ status: 200, body: service.blockedView().body })),
      POST: withService((service, { body }) => service.saveBlocked(body)),
    }),
    route('blocked/clear', { POST: withService((service, { body }) => service.clearBlocked(body)) }),
    route('diagnostics', { noStore: true, GET: withService(async service => ({ status: 200, body: await options.diagnostics(service) })) }),
    route('reply-schedules', {
      GET: withService(service => service.replySchedulesView()), POST: withService((service, { body }) => service.saveReplyRule(body)),
    }),
    route('contact-limits', {
      GET: withService(service => service.contactLimitsView()), POST: withService((service, { body }) => service.saveContactLimit(body)),
    }),
    route('quota', { GET: withService(service => service.quotaView()), POST: withService((service, { body }) => service.saveQuota(body)) }),
    route('slang', {
      GET: withService((service, { query }) => {
        const object = query.get('object') ?? ''
        const target = slangTarget(object)
        if (!target) return fail(400, 'invalid-object')
        const objectHandle = options.issueSlangHandle(target)
        if (!objectHandle) return fail(409, 'slang-access-unavailable')
        const result = service.slangView({ object, q: query.get('q') ?? '' })
        return result.body.ok === true ? { ...result, body: { ...result.body, objectHandle } } : result
      }),
      POST: withService((service, { owner, body }) => {
        try {
          const held = options.resolveSlangHandle(typeof body.objectHandle === 'string' ? body.objectHandle : '')
          if (`${held.kind}:${held.id}` !== body.object) return fail(409, 'slang-access-unavailable')
        } catch { return fail(409, 'slang-access-unavailable') }
        return service.saveSlang(body, owner.id)
      }),
    }),
  ]
}
