import { parentPort, workerData } from 'node:worker_threads'
import { migrate, openDatabase } from '../packages/core/dist/adapter.js'
import { QqReplyOutboxStore } from '../packages/core/dist/qq-reply-outbox.js'
import { QqQuotaLedger } from '../dist/lib/qq-quota.js'
import { resolveOwnerRuling } from '../dist/lib/qq-owner-ruling.js'

const { file, replyId, verdict, sab } = workerData
const barrier = new Int32Array(sab)

const handle = await openDatabase({ file, driverPreference: 'auto', logger: { warn() {}, error() {}, info() {}, debug() {} } })
migrate(handle.db, { warn() {}, error() {}, info() {}, debug() {} })
const store = new QqReplyOutboxStore({ db: handle.db, ownerId: 'owner-race-worker' })
const ledger = new QqQuotaLedger({ db: handle.db, timeZone: 'Asia/Shanghai', executorId: 'ruling-worker' })

const result = resolveOwnerRuling({
  db: handle.db,
  store,
  ledger,
  replyId,
  verdict,
  by: 'owner-race-worker',
  entryBarrier: () => {
    Atomics.add(barrier, 0, 1)
    Atomics.notify(barrier, 0)
    while (Atomics.load(barrier, 0) < 2) {
      Atomics.wait(barrier, 0, Atomics.load(barrier, 0), 100)
    }
  },
})

handle.db.close?.()
parentPort.postMessage(result)


