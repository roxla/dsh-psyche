// 只在展开期间共享回执，不把正文持久化到浏览器。最后一处折叠时释放。
type ReceiptResult = { state: 'ready'; items: any[] } |
  { state: 'empty' | 'busy' | 'owner' | 'host' | 'expired' | 'error' }
type ReceiptReader = (result: ReceiptResult) => void
interface ReceiptTask {
  key: string
  path: string
  turn: number
  revision: number
  readers: Set<ReceiptReader>
  controller: AbortController
  result?: ReceiptResult
  timer: number
  started: boolean
}

const receiptTasks = new Map<string, ReceiptTask>()
let activeReceipts = 0

function releaseReceipt(task: ReceiptTask): void {
  if (receiptTasks.get(task.key) !== task) return
  receiptTasks.delete(task.key)
  browser.clearTimeout(task.timer)
  task.controller.abort()
  task.result = undefined
  for (const read of task.readers) read({ state: 'expired' })
  task.readers.clear()
}

function clearMemoryReceipts(except?: AbortSignal): void {
  for (const task of receiptTasks.values()) {
    if (task.controller.signal !== except) releaseReceipt(task)
  }
}

async function requestReceipt(task: ReceiptTask): Promise<ReceiptResult> {
  try {
    const response = await ownerHttpFetch(task.path, { cache: 'no-store', signal: task.controller.signal })
    if (response.status === 401) return { state: 'host' }
    if (response.status === 429) return { state: 'busy' }
    const body = await response.json().catch(() => null)
    if (response.status === 403) {
      return { state: body?.error?.code === 'E_OWNER_RESULT_EXPIRED' ? 'expired' : 'owner' }
    }
    if (!response.ok || body?.ok !== true) return { state: 'error' }
    if (body.found === false) return { state: 'empty' }
    const view = body.injection
    if (body.found !== true || view?.turn !== task.turn || !Array.isArray(view.items)) return { state: 'error' }
    const items = view.items.filter((item: any) => typeof item?.statement === 'string')
    return items.length ? { state: 'ready', items } : { state: 'empty' }
  } catch (cause: any) {
    if (cause?.message === 'HTTP 401') return { state: 'host' }
    if (cause?.message === 'E_OWNER_BUSY') return { state: 'busy' }
    if (/^E_OWNER_/u.test(cause?.message)) return { state: 'owner' }
    return { state: 'error' }
  }
}

function drainReceipts(): void {
  for (const task of receiptTasks.values()) {
    if (activeReceipts >= 4) return
    if (task.started) continue
    task.started = true
    activeReceipts++
    void requestReceipt(task).then(result => {
      if (task.controller.signal.aborted || task.revision !== ownerRevision) return
      browser.clearTimeout(task.timer)
      task.timer = browser.setTimeout(() => releaseReceipt(task), 15_000)
      if (result.state === 'ready' || result.state === 'empty') task.result = result
      else receiptTasks.delete(task.key)
      for (const read of task.readers) read(result)
      if (!task.result) {
        browser.clearTimeout(task.timer)
        task.readers.clear()
      }
    }).finally(() => {
      activeReceipts--
      drainReceipts()
    })
  }
}

function observeReceipt(session: string, turn: number, revision: number, read: ReceiptReader): () => void {
  const path = '/api/psyche/injection?session=' + encodeURIComponent(session) + '&turn=' + turn
  const key = JSON.stringify([revision, session, turn])
  let task = receiptTasks.get(key)
  if (!task) {
    if (revision !== ownerRevision || !psycheOwnerKey || receiptTasks.size >= 32) {
      read({ state: revision !== ownerRevision || !psycheOwnerKey ? 'owner' : 'busy' })
      return () => {}
    }
    const entry: ReceiptTask = { key, path, turn, revision, readers: new Set(), started: false,
      controller: new browser.AbortController(), timer: 0 }
    entry.timer = browser.setTimeout(() => releaseReceipt(entry), 20_000)
    task = entry
    receiptTasks.set(key, task)
  }
  task.readers.add(read)
  if (task.result) read(task.result)
  else drainReceipts()
  return () => {
    task.readers.delete(read)
    if (!task.readers.size) releaseReceipt(task)
  }
}
