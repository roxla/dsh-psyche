/**
 * R3 并发验收用的最小 worker：
 * 父进程把「同一个库文件 + 同一个时间点 + 要做的事」传进来，
 * 子线程自己开一条独立数据库连接，收到 go 之后立刻执行，再把结果回传。
 *
 * 只用于本地测试，不进生产运行时。
 */
import { parentPort, workerData } from 'node:worker_threads'

import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { claimDigestJob, completeDigestJob } from '../packages/core/dist/session-digest.js'
import { saveCheckpoint } from '../packages/core/dist/project-handoff-store.js'

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

type Payload = {
  file: string
  nowIso: string
  action: 'claim' | 'complete' | 'handoff'
  jobId?: string
  attempts?: number
  projectId?: string
  bindingId?: string
  fromSeq?: number
  toSeq?: number
  algorithmVersion?: string
}

const data = workerData as Payload

async function main(): Promise<void> {
  const opened = await openDatabase({ file: data.file, driverPreference: 'auto', logger: quiet })
  const db = opened.db
  await migrate(db, quiet)
  const now = new Date(data.nowIso)

  parentPort?.postMessage({ ready: true })
  await new Promise<void>((resolve) => {
    parentPort?.once('message', () => resolve())
  })

  try {
    if (data.action === 'claim') {
      const claimed = claimDigestJob({ db, now })
      parentPort?.postMessage({ ok: true, jobId: claimed?.jobId ?? null, attempts: claimed?.attempts ?? null })
    } else if (data.action === 'complete') {
      const result = completeDigestJob({
        db,
        jobId: String(data.jobId ?? ''),
        attempts: Number(data.attempts ?? 0),
        now,
        bodyJson: '{"summary":"并发结算"}',
        sourceIds: [],
      })
      parentPort?.postMessage({ ok: true, status: result.status })
    } else {
      const saved = saveCheckpoint(db, {
        projectId: String(data.projectId ?? ''),
        bindingId: String(data.bindingId ?? ''),
        fromSeq: Number(data.fromSeq ?? 0),
        toSeq: Number(data.toSeq ?? 0),
        algorithmVersion: String(data.algorithmVersion ?? ''),
        attempts: Number(data.attempts ?? 0),
        now,
        digest: { bodyJson: '{"summary":"并发交接结算"}' },
        revision: {
          intent: '并发验收',
          decision: '验证两条完成入口同时进入时的唯一结算',
          knowledge: ['并发结算只能落一条'],
          repoRef: 'dsh-psyche@main@r3-worker',
          confidence: 'medium',
          generator: 'rules:v1',
        },
      })
      parentPort?.postMessage({ ok: true, saved: saved.saved })
    }
  } catch (error) {
    parentPort?.postMessage({ ok: false, error: String((error as Error)?.message ?? error) })
  } finally {
    db.close?.()
    parentPort?.close()
  }
}

void main()
