import type { Db } from './adapter.js'
import { bigramText } from './fts.js'

interface DiversityCandidate {
  artifact_id: string
  revision: number
  kind: string
  state: string
  statement: string
}

const NEGATION = /不|无|未|非|禁止|严禁|不得|\b(?:no|not|never|cannot|without)\b/giu
const SIMILARITY_THRESHOLD = 0.72

/** Only join current conflicting revisions already admitted to the same recall. */
function conflictGroups(db: Db, candidates: readonly DiversityCandidate[]): number[][] {
  const positions = new Map(candidates.map((item, index) => [item.artifact_id, index]))
  const ids = [...positions.keys()]
  const placeholders = ids.map(() => '?').join(',')
  const edges = db.all<{ artifact_id: string; revision: number; target_artifact_id: string; target_revision: number | null }>(
    `SELECT artifact_id, revision, target_artifact_id, target_revision FROM artifact_relations
      WHERE relation IN ('contradicts', 'tensionWith') AND artifact_id IN (${placeholders})
        AND target_artifact_id IN (${placeholders})`, [...ids, ...ids],
  )
  const joined = candidates.map((): number[] => [])
  for (const edge of edges) {
    const left = positions.get(edge.artifact_id)!
    const right = positions.get(edge.target_artifact_id)!
    if (left === right || edge.revision !== candidates[left].revision ||
        (edge.target_revision !== null && edge.target_revision !== candidates[right].revision)) continue
    joined[left].push(right)
    joined[right].push(left)
  }
  const groups: number[][] = []
  const seen = new Set<number>()
  for (const index of candidates.keys()) {
    if (seen.has(index)) continue
    const group = [index]
    seen.add(index)
    for (const member of group) {
      for (const linked of joined[member]) {
        if (seen.has(linked)) continue
        seen.add(linked)
        group.push(linked)
      }
    }
    groups.push(group.sort((a, b) => a - b))
  }
  return groups
}

export function recallFeatures(text: string) {
  const normalized = text.normalize('NFKC').toLowerCase().slice(0, 2000)
  return { tokens: new Set(bigramText(normalized).split(' ').filter(Boolean)), negation: normalized.match(NEGATION)?.join('|') ?? '' }
}

export function recallSimilarity(left: ReturnType<typeof recallFeatures>, right: ReturnType<typeof recallFeatures>): number {
  if (left.negation !== right.negation || Math.min(left.tokens.size, right.tokens.size) < 3) return 0
  let shared = 0
  for (const token of left.tokens) if (right.tokens.has(token)) shared++
  const ratio = shared / (left.tokens.size + right.tokens.size - shared)
  return ratio >= SIMILARITY_THRESHOLD ? ratio : 0
}

type RankingOmission = 'mmr-budget' | 'mmr-conflict-budget' | 'coverage-budget'

export function rerankRecall<T extends DiversityCandidate>(db: Db, admitted: readonly T[], limit: number, {
  diversify = true,
  coverage,
}: { diversify?: boolean; coverage?: ReadonlyMap<string, ReadonlySet<number>> } = {}): {
  items: T[]
  omitted: Map<string, RankingOmission>
} {
  if (admitted.length === 0) return { items: [], omitted: new Map() }
  const groups = conflictGroups(db, admitted)
  const descriptors = diversify ? admitted.map(item => recallFeatures(item.statement)) : []
  const selected = new Set<number>()
  const covered = new Set<number>()
  const clauses = admitted.map(item => coverage?.get(item.artifact_id) ?? [])
  const reserve = (group: number[]): boolean => {
    if (group.length > limit - selected.size) return false
    for (const member of group) {
      selected.add(member)
      for (const clause of clauses[member]) covered.add(clause)
    }
    return true
  }
  // Protect challenges and both sides of a grounded conflict inside the baseline window.
  for (const group of groups) {
    const first = group[0]
    if (first < limit && (group.length > 1 || admitted[first].state === 'challenged')) reserve(group)
  }

  while (selected.size < limit) {
    let best: number[] | undefined
    let score = -Infinity
    let bestGain = -1
    for (const group of groups) {
      const first = group[0]
      if (selected.has(first) || group.length > limit - selected.size) continue
      let redundancy = 0
      if (diversify && group.length === 1 && admitted[first].state !== 'challenged') {
        for (const other of selected) {
          if (admitted[first].kind === admitted[other].kind && admitted[other].state !== 'challenged') {
            redundancy = Math.max(redundancy, recallSimilarity(descriptors[first], descriptors[other]))
          }
        }
      }
      const relevance = 1 - first / admitted.length
      const candidateScore = 0.7 * relevance - 0.3 * redundancy
      const newClauses = new Set<number>()
      for (const member of group) {
        for (const clause of clauses[member]) if (!covered.has(clause)) newClauses.add(clause)
      }
      if (newClauses.size > bestGain || (newClauses.size === bestGain && candidateScore > score)) {
        best = group
        score = candidateScore
        bestGain = newClauses.size
      }
    }
    if (!best) break
    reserve(best)
  }

  const omitted = new Map<string, RankingOmission>()
  for (const group of groups) {
    if (selected.has(group[0])) continue
    const reason = group.length > 1 ? 'mmr-conflict-budget' : coverage ? 'coverage-budget' : 'mmr-budget'
    for (const index of group) omitted.set(admitted[index].artifact_id, reason)
  }
  return { items: [...selected].map(index => admitted[index]), omitted }
}
