// C2-2D 群采集：只读的缺口计数。
//
// 为什么单列：账号化只对新行生效，旧形态的群来源仍躺在库里（append-only 改不了）。
// 如果只看「候选数为 0」，会把「旧数据被静默忽略」误读成「隔离生效」。
// 所以把两类缺口分开计数，只读、不写库、不改变候选判定：
//   - missingAccount：群来源的 `session_ref` 里没有登录账号（旧形态），
//     它们永远配不上按账号绑定的会话，也不该按当前账号或群号回填。
//   - missingTurnId：群来源没有轮次身份（`turn_id IS NULL`），
//     这是群摘要真正的结构阻塞，与账号归属是两件事。

import type { Db } from 'dsh-psyche-core'

export interface DigestGroupGapCounts {
  readonly missingAccount: number
  readonly missingTurnId: number
}

export function digestGroupGapCounts(db: Db): DigestGroupGapCounts {
  const one = (sql: string): number => {
    const row = db.get<{ n?: number | string | null }>(sql)
    const value = Number(row?.n ?? 0)
    return Number.isFinite(value) && value >= 0 ? value : 0
  }
  return {
    missingAccount: one(
      `SELECT COUNT(*) AS n FROM sources
        WHERE channel = 'group' AND platform = 'qq'
          AND session_ref NOT GLOB 'qq-group-[1-9]*-[1-9]*'`,
    ),
    missingTurnId: one(
      `SELECT COUNT(*) AS n FROM sources
        WHERE channel = 'group' AND platform = 'qq' AND turn_id IS NULL`,
    ),
  }
}
