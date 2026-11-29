/**
 * 启动恢复：摘要积压。
 *
 * 进程可能在「摘要已提交、续排还没落库」之间退出，留下的积压不会再有人补。
 * 启动时按同一套资格判定（绑定仍活动 + 项目 active + 自动模式开）补出真正缺的那一条：
 * 幂等，不建定时器、不调用模型、不发消息。
 *
 * 抽成独立模块而不是写在 `index.ts` 里，是为了让「宿主真实启动走的这一段」可以被
 * 测试直接调用——否则只能测 `resumeDigestBacklog()`，证明不了接线。
 *
 * 「自动模式」开关属于 AM-1，本批尚未落到配置上；调用方显式传入，默认按开启处理，
 * 开关落地时只改调用点。
 */
import { resumeDigestBacklog, type DigestDb, type ResumeDigestResult } from './store.js'

export interface StartupDigestResumeInput {
  /** 已打开且已迁移完成的主库。 */
  readonly db: DigestDb
  /** 时钟，默认当前时间。 */
  readonly now?: Date
  /** 自动记忆（含自动摘要）是否开启；AM-1 之前恒为 true。 */
  readonly autoEnabled?: boolean
  /** 诊断输出；传 null 表示不记录。 */
  readonly log?: ((line: string) => void) | null
}

/**
 * 启动时恢复摘要积压。返回 `null` 表示这一步整体失败（已被吞掉并记录），
 * 启动流程不应因此中止。
 */
export function resumeDigestOnStartup(input: StartupDigestResumeInput): ResumeDigestResult | null {
  const log = input.log ?? null
  try {
    const resumed = resumeDigestBacklog({
      db: input.db,
      now: input.now ?? new Date(),
      autoEnabled: input.autoEnabled ?? true,
    })
    if (resumed.quarantined > 0 && log !== null) {
      // 冻结要显式说出来：这条绑定此后不再规划新批次，只靠「任务变少」是看不出来的。
      log(
        `[psyche] 摘要素材封存失效：冻结 ${resumed.quarantined} 条任务（该绑定暂停摘要，待人工复查）`,
      )
    }
    if (resumed.latePendingReview > 0 && log !== null) {
      // 迟到素材单独说一句：它不改封存、不冻结绑定，但那条内容暂时不会进摘要，
      // 只能靠这条日志让人知道「有一轮内容还没被消化」。
      // 第 86/8 轮：新增量与累计量分开说——「本次 0 条新增」不等于「没有待复查素材」。
      log(
        `[psyche] 迟到素材已登记待复查：本次新增 ${resumed.latePendingReviewAdded ?? resumed.latePendingReview} 条，累计 ${resumed.latePendingReviewTotal ?? resumed.latePendingReview} 条（未并入已封批次）`,
      )
    }
    if (resumed.legacyBlocked !== undefined && resumed.legacyBlocked.length > 0 && log !== null) {
      // 第 103/8 轮方案 C：升级后若库里还留着旧算法版本的在途任务，这条绑定会永久
      // provenance-unverifiable——不报错、不推进，等于无声停摆。所以启动时必须明说。
      const taskTotal = resumed.legacyBlocked.reduce((sum, item) => sum + item.taskCount, 0)
      const detail = resumed.legacyBlocked
        .map((item) => {
          const versions = [...new Set(item.tasks.map((task) => task.version))].join('/')
          return `${item.bindingId}（${versions || '未知版本'}，${item.taskCount} 条）`
        })
        .join('；')
      log(
        `[psyche] 旧版摘要任务导致自动摘要暂停，待复查：${resumed.legacyBlocked.length} 个绑定 / ${taskTotal} 条任务 —— ${detail}`,
      )
      log(
        `[psyche] 处置说明：不自动取消、不重新选材、不推进水位；请人工核对旧任务与历史水位后按升级说明处理（M-C22-10）`,
      )
    }
    if (resumed.planned > 0 && log !== null) {
      log(`[psyche] 摘要积压恢复：补出 ${resumed.planned} 条（扫描 ${resumed.scanned} 个活动绑定）`)
    }
    return resumed
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (log !== null) log(`[psyche] 摘要积压恢复失败（不影响启动）：${message}`)
    return null
  }
}
