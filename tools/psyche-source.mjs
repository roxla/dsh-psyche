#!/usr/bin/env node
// P5-6：外界来源登记/隔离 CLI（本机、无 HTTP 写口）。
//
// 用法：
//   node tools/psyche-source.mjs list     --data-dir <dir> [--kind web|file|group] [--include-deleted]
//   node tools/psyche-source.mjs delete   --data-dir <dir> --source <src_…> --owner <SID/UID> [--reason …] [--yes]
//   node tools/psyche-source.mjs purge    --data-dir <dir> --owner <SID/UID> [--yes]
//   node tools/psyche-source.mjs record   --data-dir <dir> --source <src_…> --kind … --provenance … --scope personal|contact|room [--ref …] --disclosure … --owner <SID/UID> [--content-file …] [--retention-days N] [--yes]
//
// 安全边界：
// - import-web 显式获取公共网页。record 继续只登记已经存在的来源。
// - 本地访问依赖 OS 文件权限。--owner 仅与运行进程的 Windows SID / POSIX UID 比对。
// - list 只读。写命令在参数验证与确认之后才开库。erase 沿用 --confirm <来源 ID> 二次确认。
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, linkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  claimErase,
  Core,
  andExternalSourceActive,
  completeErase,
  eraseProofDigest,
  eraseSourceContent,
  eraseStatusOf,
  failErase,
  inspectErase,
  listExternalSources,
  openAuditDatabase,
  openDatabase,
  purgeExpiredExternalSources,
  recordExternalSource,
  requestExternalSourceDeletion,
} from 'dsh-psyche-core'
import { createPublicPageReader, normalizeSubtitles } from 'dsh-psyche-web'

function argOf(argv, name) {
  const index = argv.indexOf(`--${name}`)
  const value = index < 0 ? undefined : argv[index + 1]
  return value === undefined || value.startsWith('--') ? null : value
}
function hasFlag(argv, name) {
  return argv.includes(`--${name}`)
}
function currentOsIdentity() {
  if (process.platform === 'win32') {
    const out = execFileSync('whoami', ['/user'], { encoding: 'utf8' })
    const match = /(S-1-5-[\d-]+)/.exec(out)
    if (!match) throw new Error('E_OWNER_UNVERIFIED')
    return match[1]
  }
  const uid = process.getuid?.()
  if (typeof uid !== 'number') throw new Error('E_OWNER_UNVERIFIED')
  return String(uid)
}
function fail(message) {
  console.error(`[psyche-source] ${message}`)
  process.exitCode = 2
}
function requireOwner(argv) {
  const owner = argOf(argv, 'owner')
  if (!owner) {
    fail('需要 --owner <SID/UID>')
    return null
  }
  const actual = currentOsIdentity()
  if (owner !== actual) {
    fail('Owner 参数与当前进程的操作系统身份不一致')
    return null
  }
  return `os:${actual}`
}

function checkpoint(db) {
  let last = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    if (!last || Number(last.busy) === 0) return last
  }
  return last
}

function exportProof(db, dataDir, sourceId, wal = null) {
  db.transaction(() => {
    const { receipt } = inspectErase(db, sourceId)
    if (!receipt) throw new Error('E_ERASE_INVALID_PROOF')
    const dir = join(dataDir, 'exports')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `erase-proof-${receipt.eraseEventId}.json`)
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
    const document = { ...receipt, wal, backupNote: '主库已擦除，备份可能仍含原文' }
    try {
      writeFileSync(tmp, JSON.stringify(document, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      try {
        linkSync(tmp, file)
        console.log(`proof exported: ${file}`)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        const saved = JSON.parse(readFileSync(file, 'utf8'))
        if (saved.sourceId !== sourceId || saved.eraseEventId !== receipt.eraseEventId ||
            saved.at !== receipt.at || saved.proofDigest !== receipt.proofDigest ||
            eraseProofDigest(saved.proof) !== receipt.proofDigest) throw new Error('E_EXPORT_PROOF_CONFLICT')
        console.log(`proof verified: ${file}`)
      }
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp)
    }
  })
}

function readBoundedText(path, label) {
  const file = openSync(path, 'r')
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error(`需要不超过 512 KiB 的${label}文件`)
    const buffer = Buffer.alloc(512 * 1024 + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(file, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length === buffer.length) throw new Error(`${label}文件超过限制`)
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
  } finally { closeSync(file) }
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  const dataDir = argOf(argv, 'data-dir')
  if (!dataDir) {
    fail('需要 --data-dir <DSH_DATA_DIR>')
    return
  }
  const commands = ['list', 'record', 'import-web', 'remember-web', 'import-subtitles', 'remember-subtitles', 'delete', 'purge', 'erase']
  if (!commands.includes(command)) {
    fail(`命令必须是 ${commands.join(' / ')}`)
    return
  }

  const file = join(dataDir, 'memory.sqlite3')
  let connection
  const requireExistingDatabase = () => {
    if (!existsSync(file)) throw new Error('请指定已有心灵数据库的目录')
  }
  const open = async () => {
    requireExistingDatabase()
    const { db } = await openDatabase({ file })
    connection = db
    return db
  }
  try {
    if (command === 'list') {
      requireExistingDatabase()
      const read = openAuditDatabase(file)
      let rows
      try {
        if (!read.queryOnly) throw new Error('无法验证数据库连接为只读')
        rows = listExternalSources(read.db, {
          kind: argOf(argv, 'kind') ?? undefined,
          includeDeleted: hasFlag(argv, 'include-deleted'),
        }).map(row => ({ ...row, eraseStatus: row.deletion_action ? eraseStatusOf(read.db, row.source_id) : null }))
      } finally {
        read.close()
      }
      if (rows.length === 0) {
        console.log('没有外界来源登记。')
        return
      }
      for (const row of rows) {
        console.log(`${row.source_id}  ${row.kind}  scope=${row.scope}${row.scope_ref ? `:${row.scope_ref}` : ''}  disclosure=${row.disclosure}  created=${new Date(row.created_at).toISOString()}`)
        if (row.eraseStatus) console.log(`  erase: ${row.eraseStatus}`)
        console.log(`  provenance: ${row.provenance}`)
        console.log(`  sha256: ${row.content_sha256}  risk: ${row.risk_flags}  deletion: ${row.deletion_action ?? '—'}`)
      }
      return
    }

    const by = requireOwner(argv)
    if (!by) return
    const yes = hasFlag(argv, 'yes')

    if (command === 'import-web') {
      const url = argOf(argv, 'url')
      if (!url?.trim()) { fail('需要 --url <公共网页地址>'); return }
      if (!yes) { console.log('预览：提供 --yes 后才读取网页并登记来源。'); return }
      requireExistingDatabase()
      const reader = createPublicPageReader()
      try {
        const page = await reader.read(url)
        const db = await open()
        const core = new Core({ db, dataDir })
        const result = await core.importWebSource({ ...page, createdBy: by })
        console.log(JSON.stringify({ ...result, title: page.title, url: page.url, lines: page.text.split('\n').length }))
      } finally { await reader.close() }
      return
    }

    if (command === 'import-subtitles') {
      const url = argOf(argv, 'url')
      const subtitle = argOf(argv, 'subtitle-file')
      if (!url?.trim() || !subtitle?.trim()) { fail('需要 --url <视频来源地址> --subtitle-file <本地 SRT 或 WebVTT>'); return }
      const videoUrl = new URL(url)
      if (!['http:', 'https:'].includes(videoUrl.protocol) || videoUrl.username || videoUrl.password || videoUrl.hash || videoUrl.href.length > 2048) {
        fail('视频来源地址必须是无凭据、无片段的 HTTP(S) 地址')
        return
      }
      if (!yes) { console.log('预览：提供 --yes 后才读取字幕并登记来源。'); return }
      requireExistingDatabase()
      const extracted = normalizeSubtitles(readBoundedText(subtitle, '字幕'))
      const db = await open()
      const core = new Core({ db, dataDir })
      const result = await core.importVideoSubtitles({ ...extracted, url: videoUrl.href, createdBy: by,
        title: (argOf(argv, 'title') ?? '').slice(0, 300), fetchedAt: new Date().toISOString() })
      console.log(JSON.stringify({ ...result, cueCount: extracted.cueCount, contentLevel: 'subtitles' }))
      return
    }

    if (command === 'remember-web' || command === 'remember-subtitles') {
      const sourceId = argOf(argv, 'source')
      const statement = argOf(argv, 'statement')
      if (!sourceId?.trim() || !statement?.trim()) { fail('需要 --source <来源 ID> --statement <经你确认的事实>'); return }
      if (!yes) { console.log('预览：提供 --yes 后以指定来源为证据提交一条记忆。'); return }
      const db = await open()
      const core = new Core({ db, dataDir })
      const kind = command === 'remember-web' ? 'web' : 'video'
      const result = await core.remember({ kind: 'fact', statement, sourceIds: [sourceId], disclosure: 'public' }, () => {
        if (!db.get(`SELECT 1 FROM external_sources e JOIN sources s ON s.source_id = e.source_id
          WHERE e.source_id = ? AND e.kind = ? AND s.kind = ? AND e.created_by = ? AND e.scope = 'personal'
            AND e.disclosure = 'public' AND ${andExternalSourceActive('e')}`, [sourceId, kind === 'web' ? 'web' : 'file', kind, by])) {
          throw new Error('来源不可用')
        }
      })
      console.log(JSON.stringify(result))
      return
    }

    if (command === 'record') {
      const sourceId = argOf(argv, 'source')
      const kind = argOf(argv, 'kind')
      const provenance = argOf(argv, 'provenance')
      const scope = argOf(argv, 'scope')
      const disclosure = argOf(argv, 'disclosure')
      if (!sourceId?.trim() || !kind || !provenance?.trim() || !scope || !disclosure?.trim()) {
        fail('需要 --source --kind --provenance --scope --disclosure')
        return
      }
      const scopeRef = argOf(argv, 'ref')?.trim() || null
      if (!['web', 'file', 'group'].includes(kind) || !['personal', 'contact', 'room'].includes(scope)) {
        fail('来源类型或 Scope 无效')
        return
      }
      if ((kind === 'group' && scope !== 'room') || (scope === 'personal') !== (scopeRef === null)) {
        fail('群来源要求 Room Scope，联系人或 Room Scope 需要 --ref')
        return
      }
      const contentFile = argOf(argv, 'content-file')
      const retention = argOf(argv, 'retention-days')
      const retentionDays = retention === null ? undefined : Number(retention)
      if ((hasFlag(argv, 'content-file') && !contentFile?.trim()) ||
          (hasFlag(argv, 'retention-days') && (!retention?.trim() || !Number.isFinite(retentionDays)))) {
        fail('内容文件或保留天数无效')
        return
      }
      if (!yes) {
        console.log(`预览：record source=${sourceId} kind=${kind} scope=${scope}（缺 --yes，不写库）`)
        return
      }
      requireExistingDatabase()
      const content = contentFile ? readFileSync(contentFile, 'utf8') : (argOf(argv, 'content') ?? '')
      const db = await open()
      const input = {
        sourceId,
        kind,
        provenance,
        content,
        scope,
        scopeRef,
        disclosure,
        createdBy: by,
        retentionDays,
      }
      const result = recordExternalSource(db, input)
      console.log(`record ${result.created ? 'created' : 'idempotent'}：${JSON.stringify(result.row)}`)
      return
    }

    if (command === 'purge') {
      if (!yes) {
        console.log('预览：提供 --yes 后才开库检查并下线已过期的来源。')
        return
      }
      const db = await open()
      const result = purgeExpiredExternalSources(db, { by })
      console.log(`purge 完成：${JSON.stringify(result)}`)
      return
    }

    if (command === 'erase') {
      const sourceId = argOf(argv, 'source')
      if (!sourceId?.trim() || argOf(argv, 'confirm') !== sourceId) {
        fail('需要 --source <src_…> --confirm <同一个 src_…>（二次确认）')
        return
      }
      const originalFile = argOf(argv, 'verify-original-file')
      if (hasFlag(argv, 'verify-original-file') && !originalFile) {
        fail('需要 --verify-original-file <UTF-8 原始文本路径>')
        return
      }
      const verificationText = originalFile ? readBoundedText(originalFile, '核验原文') : undefined
      const db = await open()
      let step = 'precheck'
      let attempt
      try {
        const initial = eraseStatusOf(db, sourceId)
        if (initial === 'erased') {
          if (hasFlag(argv, 'export-proof')) exportProof(db, dataDir, sourceId)
          console.log('已擦除，幂等返回。')
          return
        }
        if (initial === 'not_logically_deleted') {
          fail('必须先逻辑删除（delete），再做物理擦除。')
          return
        }
        if (initial === 'needs_verification') console.log('历史证明待核验，将按当前证据重新清理和验证。')
        const claim = claimErase(db, { sourceId, by })
        if (!claim) {
          const status = eraseStatusOf(db, sourceId)
          if (status === 'erased' && hasFlag(argv, 'export-proof')) exportProof(db, dataDir, sourceId)
          console.log(status === 'erased' ? '已擦除，幂等返回。' : '擦除处理中，请稍后查询状态。')
          return
        }
        attempt = claim.eraseEventId
        step = 'secure_delete'
        db.exec('PRAGMA main.secure_delete=ON')
        const pragma = db.prepare('PRAGMA main.secure_delete').get()
        if (Number(pragma.secure_delete) !== 1) throw new Error('E_SECURE_DELETE_UNAVAILABLE')
        step = 'erase'
        const proof = eraseSourceContent(db, { sourceId, by, attempt, verificationText })
        step = 'checkpoint1'
        const cp1 = checkpoint(db)
        step = 'vacuum'
        db.exec('VACUUM')
        step = 'checkpoint2'
        const cp2 = checkpoint(db)
        step = 'verify'
        if (Number(cp1.busy) !== 0 || Number(cp2.busy) !== 0) throw new Error('E_WAL_BUSY')
        const digest = eraseProofDigest(proof)
        const event = completeErase(db, { sourceId, by, attempt, proofDigest: digest })
        attempt = undefined
        if (hasFlag(argv, 'export-proof')) exportProof(db, dataDir, sourceId, { beforeVacuum: cp1, afterVacuum: cp2 })
        console.log(`erase 完成：event=${event.eraseEventId} digest=${digest}`)
      } catch (error) {
        try {
          if (attempt !== undefined) failErase(db, { sourceId, by, attempt, stage: step, errorCode: error instanceof Error ? error.message : String(error) })
        } catch { /* 事件写入失败时保留原错误 */ }
        throw error
      }
      return
    }

    const sourceId = argOf(argv, 'source')
    if (!sourceId?.trim()) {
      fail('需要 --source <src_…>')
      return
    }
    if (!yes) {
      console.log(`预览：delete source=${sourceId}（缺 --yes，不写库）`)
      return
    }
    const db = await open()
    const result = requestExternalSourceDeletion(db, { sourceId, by, reason: argOf(argv, 'reason') ?? undefined })
    console.log(`delete 完成：${JSON.stringify(result)}`)
  } finally {
    connection?.close()
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
