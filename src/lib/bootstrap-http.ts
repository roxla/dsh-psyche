import { isAbsolute, join } from 'node:path'
import type { HttpRequest, HttpResponse, HttpRoute } from '@deepseek-ai/cordis'
import type { Core, Db, InitSnapshot, PersonaInitService, RestoreApplyOutcome } from 'dsh-psyche-core'
import { cancelRestore, confirmRestore, prepareRestorePackage, restoreStatus } from './restore.js'
import { buildInitRoutes } from './init-routes.js'
import { CODE, PsycheError } from './errors.js'
import { httpErrorBody } from './http-dto.js'
import type { InitPresetRow, InitWriteAction } from './init-routes.js'
import { checkAdminRequest, type AdminTokenHolder } from './qq-admin-auth.js'
import { authenticatedOwner } from './owner-http.js'

export function sendJson(response: HttpResponse, status: number, body: unknown): void {
  response.statusCode = status
  response.setHeader?.('content-type', 'application/json; charset=utf-8')
  response.setHeader?.('cache-control', 'no-store')
  response.end?.(JSON.stringify(body))
}

export async function readManagementBody(request: HttpRequest): Promise<Record<string, unknown>> {
  if (request.body && typeof request.body === 'object' && !Array.isArray(request.body)) {
    return request.body as Record<string, unknown>
  }
  if (typeof request.on !== 'function') return {}
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on!('data', (chunk) => {
      if (size > 128 * 1024) return
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''))
      size += bytes.length
      if (size <= 128 * 1024) chunks.push(bytes)
    })
    request.on!('error', reject)
    request.on!('end', () => {
      try {
        if (size > 128 * 1024) throw new Error('请求体过大')
        const text = Buffer.concat(chunks).toString('utf8')
        const body: unknown = text ? JSON.parse(text) : {}
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('需要 JSON 对象')
        resolve(body as Record<string, unknown>)
      } catch (error) { reject(error) }
    })
  })
}

interface BootstrapHttpDeps {
  ready: Promise<unknown>
  admin: AdminTokenHolder
  read(): {
    dataDir: string; db: Db | null; core: Core | null; restore: RestoreApplyOutcome | null; restoreError: string | null
    service: PersonaInitService | null
  }
  version(): string
  schemaVersion: number
  algorithmVersion: string
  presets(): InitPresetRow[]
  guardInit(body: Record<string, unknown>, action: InitWriteAction): void
  beforeRestore(): Promise<void>
  changed(snapshot?: InitSnapshot): void
  onError(error: unknown): void
}

export function buildBootstrapRoutes(deps: BootstrapHttpDeps): HttpRoute[] {
  const guard = (request: HttpRequest, response: HttpResponse): boolean => {
    if (!authenticatedOwner(request)?.isCurrent()) {
      sendJson(response, 403, { ok: false, error: { code: 'E_OWNER_PROOF_REQUIRED', message: '请验证本机 Owner' } })
      return false
    }
    const result = checkAdminRequest(request, {
      method: 'POST', token: deps.admin.token,
    })
    if (result.ok) return true
    sendJson(response, 403, { ok: false, error: { code: `E_ADMIN_${result.code}`, message: result.message } })
    return false
  }
  const restoreMutation = (
    name: string,
    run: (body: Record<string, unknown>, runtime: ReturnType<BootstrapHttpDeps['read']>) => unknown | Promise<unknown>,
  ): HttpRoute => ({
    kind: 'exact', path: `/api/psyche/restore/${name}`,
    handler: async (request, response) => {
      if (!guard(request, response)) return
      try {
        const body = await readManagementBody(request)
        await deps.ready
        const runtime = deps.read()
        if (!runtime.dataDir) throw new PsycheError(CODE.state, '数据目录尚未就绪')
        if ((name === 'confirm' || name === 'cancel') && (typeof body.restoreId !== 'string' || !body.restoreId.trim())) {
          throw new PsycheError(CODE.validation, '请刷新恢复预览后再操作')
        }
        if (name === 'confirm') await deps.beforeRestore()
        if (!guard(request, response)) return
        const result = await run(body, deps.read())
        deps.changed()
        sendJson(response, 200, result)
      } catch (error) {
        deps.changed()
        deps.onError(error)
        sendJson(response, 400, httpErrorBody(error))
      }
    },
  })

  return [
    ...buildInitRoutes({
      ready: deps.ready, service: () => deps.read().service, unavailable: () => '人格服务尚未就绪',
      authorizeWrite: (request, response) => guard(request, response), validateWrite: deps.guardInit,
      onSnapshot: (snapshot) => deps.changed(snapshot), presets: deps.presets,
      logger: {}, send: sendJson, sendJson: (response, body) => sendJson(response, 200, body), readJsonBody: readManagementBody,
    }),
    {
      kind: 'exact', path: '/api/psyche/restore/status',
      handler: async (_request, response) => {
        await deps.ready
        const runtime = deps.read()
        if (!runtime.dataDir) { sendJson(response, 503, { ok: false, error: '数据目录尚未就绪' }); return }
        try {
          sendJson(response, 200, {
            ...restoreStatus({ dataDir: runtime.dataDir, db: runtime.db ?? undefined }),
            boot: { restore: runtime.restore, restoreError: runtime.restoreError, bootError: null },
          })
        } catch (error) { deps.onError(error); sendJson(response, 500, httpErrorBody(error)) }
      },
    },
    restoreMutation('prepare', (body, runtime) => {
      const target = typeof body.file === 'string' ? body.file.trim() : ''
      if (!target) throw new PsycheError(CODE.validation, '请选择迁移包')
      return prepareRestorePackage({
        dataDir: runtime.dataDir, file: isAbsolute(target) ? target : join(runtime.dataDir, 'exports', target),
        schemaVersion: deps.schemaVersion, personaId: 'main', db: runtime.db ?? undefined,
      })
    }),
    restoreMutation('confirm', (body, runtime) => confirmRestore({
      dataDir: runtime.dataDir, restoreId: typeof body.restoreId === 'string' ? body.restoreId : undefined,
      privacyConfirmation: typeof body.privacyConfirmation === 'string' ? body.privacyConfirmation : undefined,
      confirmation: typeof body.confirmation === 'string' ? body.confirmation : undefined,
      db: runtime.db ?? undefined, version: deps.version(), schemaVersion: runtime.db?.userVersion() ?? deps.schemaVersion,
      algorithmVersion: deps.algorithmVersion,
      freeze: (reason) => runtime.core?.freezeWrites(reason), unfreeze: () => runtime.core?.unfreezeWrites(),
    })),
    restoreMutation('cancel', (body, runtime) => cancelRestore({
      dataDir: runtime.dataDir, restoreId: body.restoreId as string, unfreeze: () => runtime.core?.unfreezeWrites(),
    })),
  ]
}
