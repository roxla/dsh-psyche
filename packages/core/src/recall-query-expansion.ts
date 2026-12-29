import { bigramText, searchConstrainedFts, searchFts, type FtsHit, type FtsSearchOptions, type FtsScope } from './fts.js'
import type { Db } from './adapter.js'
import { periodicBackupHits } from './recall-period.js'
import { resolveDiaryDate } from './diary-store.js'

const MAX_VARIANTS = 6
const MAX_ALIAS_GROUPS = 32
const MAX_ALIASES_PER_GROUP = 6
const MAX_ALIAS_LENGTH = 80
const NEGATION = /不|无|未|非|没|禁止|严禁|不得|别再|别把|别提|别说|别查|别用|别找|别记|别算|并非|\b(?:no|not|never|cannot|without|except)\b/iu
const QUESTION_CONSTRAINT = /改成|更正|改口|改为|换成|纠正|记错|说错|搞错|弄错|写错|打错|算了|作废|而是|取消|撤回|仅|只|除|以前|之后|之前|至少|至多|直到|必须|限定|所有|每次|分别/u
// A later clause can qualify an earlier name without being part of that name.
const HISTORICAL_CLAUSE = /当时|最初|曾经|从前|原先|原来(?:的|叫|是|用)|旧称|旧名|曾用名|已(?:经)?(?:过期|失效|废弃|停用|更换|改名)/u
const RECORDED_PREFIX = /^(今天|昨天|前天|最近\s*\d{1,2}\s*天)\s*(?:记录|记下)(?:的\s*|\s*:\s*)(\S[\s\S]*)$/u
const RECALL_TIME_ZONE = 'Asia/Shanghai'
const DAY_MS = 86_400_000

export interface RecordedRecallRange {
  from: string
  until: string
}

/** Qualify recording time using calendar days. Keep ambiguous temporal prose intact. */
export function recordedRecallQuery(text: string, now: Date): { text: string; range?: RecordedRecallRange; exact?: boolean } {
  const normalized = text.normalize('NFKC').trim()
  const match = RECORDED_PREFIX.exec(normalized)
  if (!match) return { text }
  if (/(?:今天|昨天|前天|最近\s*\d{1,2}\s*天)\s*(?:记录|记下)/u.test(match[2])) return { text, exact: true }
  const [, date, topic] = match
  const days = date === '今天' ? 0 : date === '昨天' ? 1 : date === '前天' ? 2 : Number(date.match(/\d+/u)?.[0]) - 1
  if (days < 0 || days > 29) return { text, exact: true }
  const today = resolveDiaryDate(now, RECALL_TIME_ZONE)
  const localAnchor = Date.parse(`${today.localDate}T00:00:00.000Z`)
  const firstDate = new Date(localAnchor - days * DAY_MS).toISOString().slice(0, 10)
  const first = resolveDiaryDate(now, RECALL_TIME_ZONE, firstDate)
  const end = date === '昨天' || date === '前天' ? first.periodEnd : now.getTime() + 1
  return { text: topic, range: { from: new Date(first.periodStart).toISOString(), until: new Date(end).toISOString() } }
}

function canonical(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
}

function correctionName(value: string): string {
  const name = canonical(value).toLowerCase()
  const pairs: Record<string, string> = { '“': '”', '‘': '’', '「': '」', '『': '』', '《': '》', '"': '"' }
  return name.length > 2 && pairs[name[0]!] === name.at(-1) ? name.slice(1, -1).trim() : name
}

/** Share the same explicit correction boundary with the raw conversation lane. */
export function recallCorrection(text: string) {
  const primary = canonical(text)
  const correction = /^(?:(?:(?:我)?(?:刚才)?(?:说错|打错|写错)了|不是([^,;。!?\n]{1,80})),\s*我(?:想)?问的是|我(?:想)?问的不是([^,;。!?\n]{1,80}),\s*(?:而)?是)\s*([^,;。!?\n]{2,80})[?。]?$/u.exec(primary)
  if (!correction) return null
  const excluded = correction[1] ?? correction[2]
  const rejected = excluded ? correctionName(excluded) : undefined
  const topic = correctionName(correction[3])
  if (topic.length < 2 || (excluded && !rejected)) return null
  return { rejected, topic }
}

/** Only suppress automatic context for an explicit withdrawal in this turn. */
export function withdrawsRecall(text: string): boolean {
  const query = canonical(text)
  if (recallCorrection(query)) return false
  const clauses = query.split(/[,;:。!?]+/u).map(part => part.trim()).filter(Boolean)
  if (clauses.some(part => /^(?:请)?(?:先|以后)?(?:别再?|不要再?)(?:提|说|查|找|回忆|引用|翻出|记住)/u.test(part))) return true
  const last = clauses.at(-1) ?? ''
  if (/(?:先|以后)(?:别再?|不要再?)(?:提|说|查|找|回忆|引用)(?:了|啦|吧)*$/u.test(last)) return true
  if (/(?:^|这条|这句|刚才那条|刚才那句|这个说法|这件事|那条|那句)\s*(?:已(?:经)?)?(?:失效|过期|作废|撤回|取消|不算|当我没说)(?:了|啦|吧)*$/u.test(last)) {
    return !query.endsWith('?')
  }
  return /^(?:(?:我)?(?:刚刚|刚才)?(?:说错|打错|写错|记错)|算了)(?:了|啦|吧)*$/u.test(last) && !query.endsWith('?')
}

export interface ScopedRecallAliases {
  surface: 'personal' | 'private' | 'group'
  targetId: string
  qqAccountId?: string
  terms: readonly string[]
}

function applies(group: ScopedRecallAliases, scope?: FtsScope): boolean {
  if (!scope?.surface || group.surface !== scope.surface || typeof group.targetId !== 'string' || !group.targetId.trim()) return false
  if (group.surface === 'personal') return scope.allowPersonal !== false && !group.qqAccountId && group.targetId === scope.contactId
  if (!group.qqAccountId || !/^[1-9]\d*$/u.test(group.qqAccountId) || group.qqAccountId !== scope.qqAccountId) return false
  return group.targetId === (group.surface === 'group' ? scope.roomId : scope.contactId)
}

/** Only strip explicit follow-up requests. Never infer a topic from an unbound pronoun. */
export function adaptiveRecallQuestion(text: string) {
  const constrained = NEGATION.test(text) || QUESTION_CONSTRAINT.test(text) || HISTORICAL_CLAUSE.test(text)
  if (constrained) return { topic: text, followUp: false, constrained }
  const followUp = /^(.{3,80}?)(?:[，, ]+|的)(?:后来呢|然后呢|原因是什么|有什么后续|后续进展|相关线索|关联事项)[？?。]?$/u.exec(text)
  return { topic: followUp?.[1] ?? text, followUp: !!followUp, constrained }
}

/** Alias matching is exact for a whole question or clause, preserving its qualifiers. */
function variantsFor(text: string, aliasGroups: readonly (readonly string[])[]) {
  const variants = new Map<string, { text: string; clauses: Set<number> }>()
  const add = (value: string, clauses: ReadonlySet<number>): void => {
    if (!value) return
    const key = value.toLowerCase()
    const existing = variants.get(key)
    if (existing) {
      for (const clause of clauses) existing.clauses.add(clause)
    } else if (variants.size < MAX_VARIANTS) {
      variants.set(key, { text: value, clauses: new Set(clauses) })
    }
  }
  const primary = canonical(text)
  const parts = text.normalize('NFKC').split(/[;。!?\n]+/u).map(canonical).filter(Boolean)
  const clauses = [...new Map(parts.map(part => [part.toLowerCase(), part])).values()]
  const split = clauses.length > 1 && parts.length <= 4 && clauses.every(clause =>
    Array.from(clause).length >= 3 && !NEGATION.test(clause) && !QUESTION_CONSTRAINT.test(clause) && !HISTORICAL_CLAUSE.test(clause))
  add(primary, new Set(split ? clauses.keys() : []))
  if (split) for (const [index, clause] of clauses.entries()) add(clause, new Set([index]))

  // Shared names are ambiguous in both directions. A direct lookup is still allowed.
  const owners = new Map<string, Set<string> | null>()
  for (const group of aliasGroups) {
    if (!Array.isArray(group)) continue
    const terms = new Set<string>()
    for (const value of group.slice(0, MAX_ALIASES_PER_GROUP)) {
      if (typeof value !== 'string' || value.length > MAX_ALIAS_LENGTH) continue
      const term = canonical(value).toLowerCase()
      if (term && !NEGATION.test(term) && !QUESTION_CONSTRAINT.test(term)) terms.add(term)
    }
    if (terms.size < 2) continue
    for (const term of terms) owners.set(term, owners.has(term) ? null : terms)
  }
  // A complete self-correction can select a literal topic or one unambiguous alias.
  // Keep the rejected name out of both the search lanes and clause coverage.
  const correction = recallCorrection(primary)
  if (correction && !owners.has(primary.toLowerCase())) {
    const { rejected, topic } = correction
    const group = owners.get(topic)
    if (group === undefined && rejected !== topic && !adaptiveRecallQuestion(topic).constrained &&
        !/^(?:这个|那个|别的|其他|其它|别的事|其他事|其它事|什么|谁的)$/u.test(topic)) {
      return { variants: [{ text: topic, clauses: new Set<number>() }], clauses: [], rejected, literalTopic: topic }
    }
    if (group && rejected !== topic) {
      variants.clear()
      add(topic, new Set())
      // The user may deliberately distinguish two names from the same group.
      if (!rejected || !group.has(rejected)) {
        for (const term of group) if (owners.get(term) === group) add(term, new Set())
      }
      return { variants: [...variants.values()], clauses: [], rejected }
    }
  }
  for (const [original, variant] of [...variants]) {
    let group = owners.get(original)
    // The final 不 in a complete yes/no question is a particle. Keep every
    // other negative or limiting phrase intact, including subsequent clauses.
    const question = original.replace(/^(你?还?记得[^;。!?，,\n]{2,80})不\?$/u, '$1吗?')
    if (group === undefined && !NEGATION.test(question) && !QUESTION_CONSTRAINT.test(question)) {
      // Resolve only a complete configured name inside a direct recall question.
      // A literal configured phrase, including a collision, takes precedence.
      const bare = question.replace(/[?。]$/u, '').trim()
      group = owners.get(bare)
      if (group === undefined) {
        const topic = /^(?:你)?(?:还)?记得\s*(.{2,80}?)\s*吗$/u.exec(bare)?.[1]
          ?? /^(.{2,80}?)\s*(?:(?:指的)?是(?:什么|啥|谁)(?:来着)?|叫(?:什么|啥)来着|呢)$/u.exec(bare)?.[1]
        if (topic) group = owners.get(topic)
      }
    }
    if (!group) continue
    for (const term of group) {
      if (owners.get(term) === group) add(term, variant.clauses)
    }
  }
  return { variants: [...variants.values()], clauses: split ? clauses : [] }
}

/** Partial coverage alone does not make every neighbor relevant. */
export function matchesUncoveredClause(statement: string, missing: readonly string[]): boolean {
  const indexed = new Set(bigramText(statement).split(' ').filter(Boolean))
  return missing.some(clause => {
    const terms = new Set(bigramText(clause).split(' ').filter(Boolean))
    return terms.size >= 2 && [...terms].filter(term => indexed.has(term)).length >= Math.max(2, terms.size / 2)
  })
}

// Keep the actor, condition, polarity and complete action together. A rule
// against bypassing approval does not grant permission after approval.
const POLICY = /^([\p{Script=Han}A-Za-z0-9_-]{2,56}?)(禁止|严禁|不得|不允许|不准|不能|不可以|可以|允许|能否)([\p{Script=Han}]{2,40})$/u
const AFTER = /(?:即使|即便)?(?:在)?(?:经|获得|通过)?(审批|批准|审核|获批|授权|确认)(?:通过)?(?:之|以)?后(?:也|仍然|仍|才)?$/u
const WITHOUT = /(?:未经|未获|未通过|跳过|绕过|越过|不经)(审批|批准|审核|授权|确认)$/u
const BYPASS = /^(?:未经|未获|未通过|跳过|绕过|越过|不经)(审批|批准|审核|授权|确认)/u

function policyClause(text: string) {
  const parts = POLICY.exec(text)
  if (!parts) return
  const [, actor, verb, tail] = parts
  const after = AFTER.exec(actor)
  const before = WITHOUT.exec(actor)
  const bypass = BYPASS.exec(tail)
  if ((after && before) || (bypass && (after || before))) return
  const subject = actor.slice(0, (after ?? before)?.index ?? actor.length)
  const condition = (after ?? before ?? bypass)?.[1]
  const denied = verb.startsWith('不') || verb === '禁止' || verb === '严禁'
  if (subject.length < 2 || subject.length > 40 || (!denied && !condition)) return
  const action = tail.slice(bypass?.[0].length ?? 0)
    .replace(/^(?:就|擅自)?(?:直接)?(?:执行|进行)?(?=\p{Script=Han}{2})/u, '')
  if (action.length < 2 || action.length > 24) return
  const gate = condition === '授权' || condition === '确认' ? condition : condition ? '审批' : undefined
  return { subject, action, denied, gate, approved: !!after, question: verb === '能否' }
}

function policyHits(db: Db, query: string, options: FtsSearchOptions & { limit: number }): FtsHit[] | undefined {
  const asked = policyClause(query.replace(/吗?\?$/u, '').replace(/。$/u, ''))
  if (!asked) return
  return searchConstrainedFts(db, asked.subject + ' ' + asked.action, options, raw => {
    const statement = canonical(raw).replace(/[。!]$/u, '')
    const rule = policyClause(statement)
    if (!rule || rule.question || rule.subject !== asked.subject || rule.action !== asked.action) return false
    if (!asked.question && rule.denied !== asked.denied) return false
    return rule.approved === asked.approved && (!asked.gate || rule.gate === asked.gate)
  })
}

export function searchExpandedRecall(db: Db, text: string, options: FtsSearchOptions & { limit: number },
  aliases: readonly (readonly string[])[], automatic = false, scoped: readonly ScopedRecallAliases[] = []): { hits: FtsHit[]; coverage: ReadonlyMap<string, ReadonlySet<number>>; clauses?: readonly string[]; excludedTopic?: string; constrained?: boolean } {
  if (automatic && withdrawsRecall(text)) return { hits: [], coverage: new Map() }
  const normalized = canonical(text)
  const constrained = policyHits(db, normalized, options) ?? periodicBackupHits(db, normalized, options)
  if (constrained) return { hits: constrained, coverage: new Map(), constrained: true }
  const groups = aliases.slice(0, MAX_ALIAS_GROUPS)
  for (const group of scoped.slice(0, MAX_ALIAS_GROUPS)) {
    if (group && applies(group, options.scope)) groups.push(group.terms)
  }
  const { variants, clauses, rejected, literalTopic } = variantsFor(text, groups)
  if (automatic && variants.length === 1 && variants[0].text === canonical(text)) {
    // Preserve ordinary conversational matching, but never relax a limiting clause.
    const exactOnly = NEGATION.test(text) || QUESTION_CONSTRAINT.test(text) || HISTORICAL_CLAUSE.test(text) || /[;。!?\n].+\S/u.test(canonical(text))
    return { hits: searchFts(db, text, { ...options, exactOnly }), coverage: new Map() }
  }
  const lanes = variants.map(variant => {
    const hits = searchFts(db, variant.text, { ...options, exactOnly: true })
    return {
      clauses: variant.clauses,
      hits: rejected || literalTopic ? hits.filter(hit => {
        const statement = canonical(hit.statement).toLowerCase()
        return (!rejected || !statement.includes(rejected)) && (!literalTopic || statement.includes(literalTopic))
      }) : hits,
    }
  })
  const matches = new Map<string, FtsHit>()
  const length = Math.max(0, ...lanes.map(lane => lane.hits.length))
  for (let rank = 0; rank < length && matches.size < options.limit; rank++) {
    for (const lane of lanes) {
      const hit = lane.hits[rank]
      if (hit && !matches.has(hit.artifactId)) matches.set(hit.artifactId, hit)
      if (matches.size === options.limit) break
    }
  }
  const coverage = new Map<string, Set<number>>()
  for (const lane of lanes) {
    if (lane.clauses.size === 0) continue
    for (const hit of lane.hits) {
      if (matches.get(hit.artifactId)?.revision !== hit.revision) continue
      const covered = coverage.get(hit.artifactId) ?? new Set<number>()
      for (const clause of lane.clauses) covered.add(clause)
      coverage.set(hit.artifactId, covered)
    }
  }
  if (matches.size > 0 || rejected) return { hits: [...matches.values()], coverage, clauses, excludedTopic: rejected }

  // An affirmative Chinese yes/no question may reverse the order of two phrases.
  // Require both endpoint anchors and allow at most two missing overlapping bigrams.
  const question = /^(\p{Script=Han}{8,32})吗\??$/u.exec(canonical(text))?.[1]
  if (!question || NEGATION.test(question) || QUESTION_CONSTRAINT.test(question) || HISTORICAL_CLAUSE.test(question)) return { hits: [], coverage }
  const terms = new Set(bigramText(question).split(' '))
  const characters = Array.from(question)
  const anchors = characters.slice(0, 3).join('') + ' ' + characters.slice(-3).join('')
  const hits = searchFts(db, anchors, { ...options, exactOnly: true }).filter(hit => {
    const indexed = new Set(bigramText(hit.statement).split(' '))
    return [...terms].filter(term => !indexed.has(term)).length <= 2
  })
  return { hits, coverage }
}
