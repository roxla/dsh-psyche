// Loaded only by an isolated smoke profile with a synthetic local provider.
// A second UI submission would append messages, changing the model input.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

export function installRetryProbe(ctx, file, reopened) {
  let attempted = false
  ctx.on('llm/stream', function (options, next) {
    const { provider, model, maxTokens, system, tools, purpose, sessionId, messages } = options
    if (provider !== 'smoke' || model !== 'smoke' || !sessionId || (purpose && purpose !== 'chat')) return next()
    const input = JSON.stringify(messages)
    if (!existsSync(reopened)) {
      if (input.includes('请接续本次合成约束。') && input.includes('CTX_FACT_702') &&
          !input.includes('CONTEXT CHECKPOINT COMPACTION') && !existsSync(file)) {
        const saved = { provider, model, maxTokens, system, tools, purpose, sessionId, messages }
        writeFileSync(file, JSON.stringify(saved), { flag: 'wx', mode: 0o600 })
        console.info('LB_CAPTURE_READY')
      }
      return next()
    }
    if (attempted || !input.includes('合成重启检查')) return next()
    attempted = true
    return (async function* () {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      if (saved.sessionId !== sessionId || saved.provider !== provider || saved.model !== model) {
        throw Error('probe scope changed')
      }
      console.info('LB_EXACT_ATTEMPT')
      try {
        for await (const _ of ctx.llm.stream({ ...saved, signal: AbortSignal.timeout(5000) })) {}
        throw Error('original request was not blocked')
      } catch (error) {
        if (!String(error?.message).includes('上次相同输入已超限，本次未重复发送。')) throw error
        console.info('LB_EXACT_BLOCKED')
      }
      yield* next()
    })()
  })
}
