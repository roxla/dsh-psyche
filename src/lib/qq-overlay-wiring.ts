/**
 * 覆盖配置的三条**生产入口**（QQ-CONFIG-RELOAD）：
 * - `load()`：启动时加载一次；
 * - `recheck()`：运行期每秒一次的热重载（桥内节流在桥侧）；
 * - `save(snapshot)`：控制中心「保存」按钮。
 *
 * 三条都只做一件事：拿到「最终生效快照」→ 交给 `applier.apply`。判定、失败关闭、
 * 水位记账全在 applier 里，所以三条入口对同一份配置的结果必然一致。
 *
 * 单独抽出来是为了可测：测试可以直接调这三个函数（它们就是生产入口被调用的
 * 那几个函数），而不是再造一个「读文件 + 应用」的替身。
 */

import { join } from 'node:path'

import type { QqSettingsOverlay, QqAccessValue, QqModelValue, QqOverlaySnapshot } from './qq-settings-overlay.js'
import { QqSettingsOverlay as OverlayCtor } from './qq-settings-overlay.js'
import type { OverlayApplier } from './qq-overlay-applier.js'

export interface OverlayWiringOptions {
  readonly applier: OverlayApplier
  /** 当前覆盖层实例；启动早期可能还没建。 */
  readonly overlay: () => QqSettingsOverlay | null
  readonly setOverlay: (overlay: QqSettingsOverlay) => void
  /** 数据目录；为空表示宿主还没解析出目录，此时读不了文件。 */
  readonly dataDir: () => string
  readonly hostAccess: () => QqAccessValue
  readonly hostModel: () => QqModelValue
  /** 文件读不出来时（语法错、结构非法）要执行的动作：生产里是标记不可信。 */
  readonly onUnreadable: (message: string, origin: 'boot' | 'recheck') => void
  readonly logger?: { warn?: (message: string) => void }
}

export interface OverlayWiring {
  load(): boolean
  recheck(): boolean
  save(snapshot: QqOverlaySnapshot): boolean
  /** 供诊断：当前是否已经能读到覆盖层实例。 */
  ready(): boolean
}

export function createOverlayWiring(options: OverlayWiringOptions): OverlayWiring {
  const ensureOverlay = (): QqSettingsOverlay | null => {
    if (options.overlay() !== null) return options.overlay()
    const dir = options.dataDir()
    if (dir === '') return null
    const created = new OverlayCtor({
      file: join(dir, 'qq-overrides.json'),
      logger: options.logger,
    })
    options.setOverlay(created)
    return options.overlay()
  }

  const readAndApply = (origin: 'boot' | 'recheck'): boolean => {
    const overlay = ensureOverlay()
    if (overlay === null) return false
    try {
      return options.applier.apply(overlay.effective(options.hostAccess(), options.hostModel()))
    } catch (error) {
      // 读文件/校验失败：交给上层标记不可信，**不清** applier 的水位
      // （第 59/8 轮第 2 条：损坏不能清空防回滚水位）。
      options.onUnreadable(error instanceof Error ? error.message : String(error), origin)
      return false
    }
  }

  return {
    load: () => readAndApply('boot'),
    recheck: () => readAndApply('recheck'),
    // 保存走的是「主人刚确认过的那份快照」，不需要再读一遍文件。
    save: (snapshot) => options.applier.apply(snapshot),
    ready: () => options.overlay() !== null,
  }
}
