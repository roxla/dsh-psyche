import { expressionDirections, expressionRequest, stableExpression } from 'dsh-psyche-core'
import { turnStyleSection } from './continuity-surface.js'
import { extractRecallQuery, sourceKindOf } from './pre-step-recall.js'

const directions = {
  concise: '简短回答，保留关键条件和风险。',
  detail: '展开必要步骤和依据，避免略过关键条件。',
  listen: '先回应具体感受，没被问到时不列方案，不虚构亲身经历。',
  ...expressionDirections,
  explain: '先解释判断依据和不确定性，不因追问就改变结论。',
} as const
type Direction = keyof typeof directions
type Feedback = { kind: 'fact' | 'skill' | 'none' } |
  { kind: 'turn' | 'preference'; directions: Direction[] }

function requestsHelp(clause: string): boolean {
  const part = clause.trim().replace(/^(?:但是|但|不过)?(?:请你|请|你)?/u, '')
  if (/^(?:先)?(?:不用|不要|别)(?:急着)?(?:告诉我|教我|帮我|给我|说|讲)/u.test(part)) return false
  // In an explicit vent, a complaint about repeated events is often rhetorical.
  const question = part.replace(/怎么(?:又|总是|老是|老|还在|还是|这么|那么)/gu, '')
  return /怎么|如何|给我步骤|帮我修|有办法/u.test(question) ||
    /^(?:能不能|能|可以|可不可以)?(?:给我|帮我想)(?:个|一些|点)?(?:建议|方案|解决方案|办法)(?:吧|好吗|吗|么|呢)?$/u.test(part)
}

// Only a direct request may select a fixed instruction. No user text is copied into the projection.
export function classifyFeedback(raw: string): Feedback {
  const text = raw.trim()
  if (!text || text.length > 400 || /[“”「」『』"‘’`<>\r\n]|(?:转述|引用|举例|翻译|原文|举个例子|网页里|假设|如果)/u.test(text)) return { kind: 'none' }
  if (/^(?:我说的是|更正一下|纠正一下|不是.{1,50}[，, ]*而是)/u.test(text)) return { kind: 'fact' }
  if (/^(?:这个|这条|这项|刚才的)?(?:技能|工具|skill)(?:的|有|没|不|应|需|用|执|在|跑|调|改|出|太|很|[，, ])/iu.test(text)) return { kind: 'skill' }
  const stable = stableExpression(text)
  if (stable) return { kind: 'preference', directions: [stable] }
  if (/还是[^，,。！？!?；;]*[？?]/u.test(text)) return { kind: 'none' }
  const selected = new Set<Direction>()
  let revised = false
  let retained: Direction[] = []
  const clauses = text.split(/[，,。！？!?；;]/u)
  for (const clause of clauses) {
    let part = clause.trim().replace(/^(?:以后|今后|往后|从现在起|平时|这次|这一轮|本轮|今天|现在)?(?:请你|请|麻烦你|你)?/u, '')
    if (selected.size && /^(?:客户|对方|他|她|别人|同事)(?:要求|说|问)(?:了)?$/u.test(part)) break
    if (selected.size && /^(?:(?:前面|刚才|之前)的要求取消|取消(?:前面|刚才|之前)的要求|按原来的方式回答)(?:吧|了)?$/u.test(part)) {
      selected.clear()
      retained = []
      revised = true
      continue
    }
    if (selected.size && /^(?:不用|不要|别)(?:再)?(?:简单(?:说|讲|回答)|简短(?:说|回答)|只说一句话|详细(?:说|讲|回答|解释))(?:了)?$/u.test(part)) {
      selected.delete(part.includes('详细') ? 'detail' : 'concise')
      revised = true
      continue
    }
    if (selected.size && /^(?:算了|不对|改成|改为|还是|改口)/u.test(part)) {
      retained = [...selected].filter(key => key !== 'concise' && key !== 'detail')
      if (retained.length === selected.size) retained = []
      selected.clear()
      revised = true
      part = part.replace(/^(?:算了|不对|改成|改为|改口)?(?:还是)?(?:请你|请|你)?/u, '')
      if (!part) continue
    } else if (revised && !selected.size) {
      part = part.replace(/^(?:还是|改成|改为)(?:请你|请|你)?/u, '')
    }
    const expression = expressionRequest(part)
    if (expression) selected.add(expression)
    else if (/^(?:就|只要|只用|尽量)?(?:一句话(?:就好|回答|说完)?|简单(?:点|说|回答|讲)|简短(?:点|回答|说)?|说短点|说重点|别展开)(?:吧|就好|就行|些|一点)?$/u.test(part)) selected.add('concise')
    else if (/^(?:详细(?:点|讲|说|解释|回答)|展开(?:讲|说)?|一步一步(?:说|来|讲))(?:吧|一点|些)?$/u.test(part)) selected.add('detail')
    else if (/^(?:我)?(?:也)?(?:只是想|只想|就是想|想)?(?:吐槽|抱怨|发发牢骚)(?:一下|而已|几句)?$|^(?:先)?(?:不用|别|不要)(?:急着)?给(?:我)?(?:建议|方案|解决方案)$/u.test(part)) selected.add('listen')
    else if (/^(?:(?:别|不要|不用)(?:老是|总是|每句(?:话)?都|每次都|一直)|少)(?:叫我|喊我|叫|喊|重复称呼)(?:[\p{L}]{0,8})$/u.test(part)) selected.add('address')
    else if (/^(?:为什么|凭什么)(?:这样|这么|如此)(?:判断|认为|说|想)(?:的|呢)?$/u.test(part)) selected.add('explain')
    else if (part && selected.size === 0) break
    if (selected.has('concise') || selected.has('detail')) {
      for (const direction of retained) selected.add(direction)
    }
    if (part) retained = []
  }
  if (selected.has('concise') && selected.has('detail')) return { kind: 'none' }
  if (selected.has('listen') && clauses.some(requestsHelp)) selected.delete('listen')
  if (!selected.size) return { kind: 'none' }
  return { kind: 'turn', directions: [...selected].slice(0, 2) }
}

export class TurnExpression {
  readonly #turns = new WeakMap<object, { turn: string; hints: Direction[]; signal?: AbortSignal }>()

  observe(session: object, turn: string, messages: unknown[] | undefined, signal?: AbortSignal): void {
    if (signal?.aborted || !messages?.some(message => sourceKindOf(message) === 'user')) return
    this.#turns.delete(session)
    const input = extractRecallQuery({ messages, delegated: false, receiverVerified: true })
    if (!input.query) return
    const feedback = classifyFeedback(input.query)
    if ('directions' in feedback) this.#turns.set(session, { turn, hints: feedback.directions, signal })
  }

  read(session: object, turn: string | null): string {
    const state = this.#turns.get(session)
    if (!state || state.signal?.aborted || state.turn !== turn) return ''
    return turnStyleSection('本轮表达：' + state.hints.map(key => directions[key]).join(''))
  }

  drop(session: unknown): void {
    if (session && typeof session === 'object') this.#turns.delete(session)
  }
}
