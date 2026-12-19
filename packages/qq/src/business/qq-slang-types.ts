export type SlangStatus = 'candidate' | 'confirmed' | 'rejected' | 'archived'
export type SlangSource = 'manual' | 'ai_extract' | 'ai_research'

export interface SlangEntry {
  entryId: string
  accountId: string
  objectKey: string
  term: string
  normalizedTerm: string
  aliases: string[]
  meaning: string | null
  usage: string | null
  example: string | null
  risk: string | null
  source: SlangSource
  status: SlangStatus
  enabled: boolean
  count: number
  createdAt: string
  updatedAt: string
  lastSeenAt: string
  confirmedAt: string | null
  confirmedBy: string | null
  archivedAt: string | null
}

export interface SlangPromptLine {
  entryId: string
  term: string
  meaning: string | null
  usage: string | null
}

export interface SlangPromptBlock {
  lines: SlangPromptLine[]
  /** 符合条件但没放进 prompt 的条数——只统计**当前对象**。 */
  omitted: number
  /** 整段（含标题与「另有 N 条未注入」）的字符数。 */
  chars: number
  text: string
}

type TermFields = { term?: string; meaning?: string | null; usage?: string | null;
  example?: string | null; aliases?: string[] }

export interface QqSlangManagementPort {
  list(accountId: string, objectKey: string): SlangEntry[]
  get(accountId: string, objectKey: string, entryId: string): SlangEntry | null
  create(input: TermFields & { accountId: string; objectKey: string; term: string; source?: SlangSource }): SlangEntry
  update(accountId: string, objectKey: string, entryId: string, patch: TermFields): SlangEntry | null
  confirm(accountId: string, objectKey: string, entryId: string, by: string): SlangEntry | null
  reject(accountId: string, objectKey: string, entryId: string): SlangEntry | null
  archive(accountId: string, objectKey: string, entryId: string): SlangEntry | null
  setEnabled(accountId: string, objectKey: string, entryId: string, enabled: boolean): SlangEntry | null
  attachEvidenceVerdict(accountId: string, objectKey: string, entryId: string, sourceId: string, eventId: string):
    { ok: true } | { ok: false; reason: 'entry' | 'audience' | 'disclosure' }
  selectForPrompt(accountId: string, objectKey: string): SlangPromptBlock
}
