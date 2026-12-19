/**
 * 覆盖配置的**唯一应用入口**（QQ-CONFIG-RELOAD）。
 *
 * 三处调用方——启动加载、运行期每秒一次的热重载、控制中心「保存」——都走
 * `apply(snapshot)`，判定与记账在 `qq-overlay-reload.ts` 里，且不含来源。
 *
 * 抽成独立模块是为了让测试能接**真的桥**：生产里桥是 `QqBridge`，测试里可以换成
 * 记录调用的探针桥，从而验证「热重载撤权后 transport 调用为 0」这类接线行为，
 * 而不是只用纯函数断言判定结果。
 */

import type {
  QqAccessValue,
  QqBlockedValue,
  QqModelValue,
  QqOverlaySnapshot,
  QqReplySchedules,
} from './qq-settings-overlay.js'
import type { QqQuotaDefaults, QqQuotaOverride } from './qq-settings-overlay.js'
import {
  EMPTY_OVERLAY_STATE,
  decideOverlayApply,
  rememberApplied,
} from './qq-overlay-reload.js'
import type { AppliedOverlayState } from './qq-overlay-reload.js'

/** 应用器需要桥提供的最小接口（`QqBridge` 结构性满足它）。 */
export interface OverlayBridgeLike {
  configTrust(): { trusted: boolean; reason?: string | null }
  applyAccess(access: QqAccessValue | null): void
  applyModelSelection(selection: QqModelValue | null): void
  applyReplySchedules(schedules: QqReplySchedules): void
  /**
   * 可选：每对象每小时上限（第 164/8 轮）。缺省实现 = 全部继承配置值。
   *
   * 与 `applyBlocked` 不同，这里漏调只会让「按对象的上限」退回配置里的统一值，
   * 不会放宽准入，所以允许老测试桩不实现。
   */
  applyContactLimits?(limits: Record<string, number>): void
  /**
   * 第 213 轮：分钟/每日额度（全局默认 + 按对象覆盖）。
   *
   * 与小时上限不同，这一档**不能**允许「桥没实现就跳过」：跳过等于页面显示已保存、
   * 实际发送完全绕过分钟/每日额度（第 213 轮点名的最大风险），所以有配置却缺实现时抛错。
   */
  applyQuotaLimits?(
    overrides: Record<string, QqQuotaOverride>,
    defaults: QqQuotaDefaults,
  ): void
  /**
   * 第 216 轮 C2：自然日时区。
   *
   * 与额度同理：有配置却应用不了，等于「页面显示改了、账本还按旧时区算自然日」。
   */
  applyQuotaTimeZone?(timeZone: string | null): void
  /**
   * 应用黑名单（QQ-UI-2e）。传 null 表示没有黑名单。
   *
   * 必选而不是可选：漏调这一句的后果是「页面上拉黑了、实际照收照回」，
   * 属于静默失效，不能靠可选字段默认跳过。
   */
  applyBlocked(blocked: QqBlockedValue | null): void
  /** 可选：老测试桩可能没有。有撤销记录却没实现就等于「解除了黑名单就自动放行」，不能忍。 */
  applyRevoked?(revoked: QqBlockedValue | null): void
  markConfigTrusted(): void
  markConfigUntrusted(reason: string): void
  /**
   * 可选：桥自己报告「授权代次还没落库成功」。落库失败时桥不会宣称配置可信，
   * 覆盖层应用器必须据此失败关闭，不能把配置标记成已生效。
   */
  accessEpochPersistFailed?(): boolean
  /**
   * 可选：把「名单没变但上一次变更没走完」的对象重新走一遍完整流程（换代 + 落库 + 清 pending）。
   *
   * 第 62/8 轮：上一次应用中途落库失败时，桥会把这些对象挂在 `#pendingPeers` 里暂停。
   * 配置修好后如果只是再 `applyAccess` 一遍，名单内容没变 → 不产生换代计划 →
   * pending 永远清不掉，恢复后依然发不出去。所以应用成功之后必须调它。
   */
  reapplyAccess?(): { ok: boolean; peers: string[] }
}

export interface OverlayApplierOptions {
  /** 延迟取桥：桥在插件启动后才创建，应用器要能拿到「当前那一个」。 */
  readonly bridge: () => OverlayBridgeLike | null
  readonly logger?: { warn?: (message: string) => void }
}

export interface OverlayApplier {
  /** 返回 true 表示这次「处理完毕」（应用了或有意跳过）。 */
  apply(snapshot: QqOverlaySnapshot): boolean
  /** 当前记住的水位与签名，供诊断/测试读取。 */
  state(): AppliedOverlayState
  /** 显式清空记账（仅测试用；生产里损坏**不得**清空水位）。 */
  reset(): void
}

export function createOverlayApplier(options: OverlayApplierOptions): OverlayApplier {
  let applied: AppliedOverlayState = EMPTY_OVERLAY_STATE
  const logger = options.logger

  return {
    apply(snapshot: QqOverlaySnapshot): boolean {
      const bridge = options.bridge()
      if (bridge === null) return false
      const decision = decideOverlayApply(applied, snapshot, {
        trusted: bridge.configTrust().trusted,
      })
      if (decision === 'skip-unchanged') return true
      if (decision === 'record-revision') {
        // 内容没变、只是修订号更高：不必重新应用，但水位要抬上去。
        applied = rememberApplied(applied, snapshot)
        return true
      }
      if (decision === 'stale-revision') {
        bridge.markConfigUntrusted(
          `覆盖文件修订号回退（${snapshot.revision} < ${applied.revision}），疑似旧配置回滚`,
        )
        logger?.warn?.(
          `[psyche][qq] 覆盖文件修订号回退（${snapshot.revision} < ${applied.revision}），拒绝应用并保持暂停`,
        )
        return true
      }
      if (decision === 'conflict-revision') {
        bridge.markConfigUntrusted(
          `覆盖文件修订号 ${snapshot.revision} 未变但内容变了，需要递增 revision 后重新保存`,
        )
        logger?.warn?.(
          `[psyche][qq] 覆盖文件修订号 ${snapshot.revision} 未变但内容变了，拒绝应用并保持暂停`,
        )
        return true
      }
      // apply：按最终生效值应用；三组都过完才恢复可信（第 19 轮第 3 条）。
      // 没有覆盖时显式传 null，撤销上一次覆盖——不能因为「值恰好等于宿主」就跳过。
      //
      // 记录进入时的可信状态：恢复路径（桥本来就不可信，比如上次落库失败）要允许
      // 应用后重新可信；只有「本来可信、应用过程中变不可信」才必须失败关闭。
      const wasTrusted = bridge.configTrust().trusted
      try {
        const retryingAccess = bridge.accessEpochPersistFailed?.() === true
        bridge.applyAccess(snapshot.hasAccessOverride ? snapshot.access : null)
        bridge.applyModelSelection(snapshot.hasModelOverride ? snapshot.modelSelection : null)
        bridge.applyReplySchedules(snapshot.replySchedules)
        // 黑名单与白名单同一次应用：判定的顺序在桥里写死（黑名单先判），
        // 这里只保证「最终名单」与「最终黑名单」来自同一份快照。
        // 快照缺 blocked（老测试桩/旧快照）时按「没有黑名单」处理：
        // 宁可少拦一次，也不能在应用链上抛 undefined 把整份配置卡成不可信。
        const blocked = snapshot.blocked ?? { private: [], groups: [] }
        // 探针桥可能还没实现这个方法（老测试桩）：没有黑名单可应用时就不必强求。
        if (bridge.applyBlocked === undefined) {
          if (blocked.private.length > 0 || blocked.groups.length > 0) {
            throw new Error('桥未实现 applyBlocked，黑名单无法生效')
          }
        } else {
          bridge.applyBlocked(
            blocked.private.length === 0 && blocked.groups.length === 0 ? null : blocked,
          )
        }
        // 第 120/8 轮 BL-08：撤销记录单独下发。解除黑名单不清它，重新授权才清。
        const revoked = snapshot.revoked ?? { private: [], groups: [] }
        if (bridge.applyRevoked === undefined) {
          if (revoked.private.length > 0 || revoked.groups.length > 0) {
            throw new Error('桥未实现 applyRevoked，撤销记录无法生效（会变成解除即放行）')
          }
        } else {
          bridge.applyRevoked(
            revoked.private.length === 0 && revoked.groups.length === 0 ? null : revoked,
          )
        }
        // 第 164/8 轮：每对象小时上限。桥没实现就当作「全部继承」——缺省不改变判定，
        // 所以这里不抛错（与 blocked/revoked 的语义不同：少一层限流不会放宽准入）。
        bridge.applyContactLimits?.(snapshot.contactLimits ?? {})
        // 第 213 轮：分钟/每日额度。桥没实现就不能静默跳过——那会变成「保存成功但绕过额度」。
        const quotaOverrides = snapshot.quotaLimits ?? {}
        const quotaDefaults = snapshot.quotaDefaults ?? {}
        if (bridge.applyQuotaLimits === undefined) {
          if (Object.keys(quotaOverrides).length > 0 || Object.keys(quotaDefaults).length > 0) {
            throw new Error('桥未实现 applyQuotaLimits，分钟/每日额度无法生效')
          }
        } else {
          bridge.applyQuotaLimits(quotaOverrides, quotaDefaults)
        }
        // 第 218 轮：undefined / 空串都表示「回到默认时区」，要真的把 null 送下去，
        // 否则用户清空输入后账本还在用上一份自定义时区。只有「配了值但桥没法」才失败关闭。
        const quotaTimeZone = quotaDefaults.timeZone
        const effectiveZone = typeof quotaTimeZone === 'string' && quotaTimeZone !== '' ? quotaTimeZone : null
        if (bridge.applyQuotaTimeZone !== undefined) {
          bridge.applyQuotaTimeZone(effectiveZone)
        } else if (effectiveZone !== null) {
          throw new Error('桥未实现 applyQuotaTimeZone，自然日时区无法生效')
        }
        // 第 61/8 轮第 1 条：代次没落库 = 配置没真正生效，必须失败关闭。
        if (!retryingAccess && bridge.accessEpochPersistFailed?.() === true) {
          throw new Error('授权代次落库失败，配置未生效')
        }
        if (wasTrusted && !bridge.configTrust().trusted) {
          throw new Error('覆盖配置应用后桥仍不可信')
        }
      } catch (error) {
        // 第 61/8 轮第 1 条：部分应用失败时必须自动失败关闭。否则桥仍是「可信」，
        // 但名单已改一半、时段还没改——新旧配置混合生效，比整份不生效危险得多。
        const reason = error instanceof Error ? error.message : String(error)
        bridge.markConfigUntrusted(`覆盖配置应用失败：${reason}`)
        logger?.warn?.(`[psyche][qq] 覆盖配置应用失败，已暂停收发：${reason}`)
        throw error
      }
      // 恢复必须先于「恢复可信」（第 63/8 轮第 1 条）：授权代次持久化、pending 清除、
      // 确认恢复成功——这些都做完了，才允许把桥重新标成可信并推进水位。
      // 否则就是「授权还没恢复、收发已经开放」，违反失败关闭契约。
      const recovered = bridge.reapplyAccess?.()
      if (recovered?.ok === false || bridge.accessEpochPersistFailed?.()) {
        const reason = recovered?.peers.length ? `授权恢复失败：${recovered.peers.join(',')}` : '授权代次仍未成功保存'
        bridge.markConfigUntrusted(reason)
        throw new Error(reason)
      }
      bridge.markConfigTrusted()
      applied = rememberApplied(applied, snapshot)
      return true
    },
    state(): AppliedOverlayState {
      return applied
    },
    reset(): void {
      applied = EMPTY_OVERLAY_STATE
    },
  }
}
