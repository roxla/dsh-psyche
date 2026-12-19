#!/usr/bin/env node
// P5-5：记忆整理 CLI（本机、无 HTTP 写口）。
//
// 用法：
//   node tools/psyche-memory.mjs similar    --data-dir <DSH_DATA_DIR>
//   node tools/psyche-memory.mjs similar    --data-dir <dir> --owner <SID/UID> --qq-account <账号> (--contact <QQ号> | --group <群号>)
//   node tools/psyche-memory.mjs duplicates --data-dir <DSH_DATA_DIR>
//   node tools/psyche-memory.mjs stale      --data-dir <dir> [--days 180]
//   node tools/psyche-memory.mjs archived   --data-dir <dir>
//   node tools/psyche-memory.mjs merge      --data-dir <dir> --canonical <art_…> --duplicate <art_…> --owner <SID/UID> [--yes]
//   node tools/psyche-memory.mjs unmerge    --data-dir <dir> --canonical <art_…> --duplicate <art_…> --owner <SID/UID> [--yes]
//   node tools/psyche-memory.mjs archive    --data-dir <dir> --artifact <art_…> --owner <SID/UID> [--yes]
//   node tools/psyche-memory.mjs restore    --data-dir <dir> --artifact <art_…> --owner <SID/UID> [--yes]
//
// 安全边界：
// - Owner 身份取操作系统账户（Windows: whoami /user 的 SID；POSIX: process.getuid()），
//   与 --owner 不一致直接拒绝；用户名只用于展示，不作为授权凭据。
// - 未给 --yes 时只预览，不写库。
// - 写操作只追加 memory_merge_events / memory_archive_events，不删除任何历史。
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  archiveArtifact,
  reviewSimilarMemories,
  findDuplicateClusters,
  findStaleCandidates,
  listArchived,
  mergeArtifacts,
  openAuditDatabase,
  openDatabase,
  restoreArtifact,
  unmergeArtifacts,
} from 'dsh-psyche-core'

function argOf(argv, name) {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : null
}

function hasFlag(argv, name) {
  return argv.includes(`--${name}`)
}

/** 当前进程的操作系统身份；无法确定时抛错（宁可拒绝）。 */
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
  console.error(`[psyche-memory] ${message}`)
  process.exitCode = 2
}

function requireOwner(owner) {
  if (!owner) {
    fail('需要 --owner <SID/UID>')
    return null
  }
  const actual = currentOsIdentity()
  if (owner !== actual) {
    fail(`Owner 身份不一致：配置 ${owner}，当前进程 ${actual}`)
    return null
  }
  return `os:${actual}`
}

function reviewScope(db, account, contact, group) {
  // A concurrent write may revoke access or change the evidence after selection.
  const version = () => db.get('PRAGMA data_version').data_version
  const initial = version()
  const isCurrent = () => initial === version()
  if (account === undefined) return { surface: 'personal', platform: 'desktop', isCurrent }

  const surface = group === undefined ? 'private' : 'group'
  const target = contact ?? group
  const sessionRef = `qq-${surface}-${account}-${target}`
  const binding = surface === 'private'
    ? "JOIN contacts t ON t.contact_id=s.sender_contact_id AND t.stable_user_id=? AND s.room_id IS NULL"
    : "JOIN rooms t ON t.room_id=s.room_id AND t.external_room_id=? AND t.active=1 AND t.channel='group'"
  const rows = db.all(`SELECT DISTINCT s.${surface === 'private' ? 'sender_contact_id' : 'room_id'} AS id
    FROM sources s ${binding}
    WHERE t.platform='qq' AND t.persona_id='main' AND s.platform='qq' AND s.persona_id='main'
      AND s.channel=? AND s.session_ref=? AND s.origin='user'
      AND json_extract(CASE WHEN json_valid(s.metadata) THEN s.metadata END, '$.qqAccountId')=?
      AND NOT EXISTS (SELECT 1 FROM quarantined_sources q WHERE q.source_id=s.source_id)
    LIMIT 2`, [target, surface, sessionRef, account])
  if (rows.length !== 1) throw new Error('无法确认此账号与对象的采集归属')
  const subject = surface === 'private' ? { contactId: rows[0].id } : { roomId: rows[0].id }
  return { surface, platform: 'qq', qqAccountId: account, sessionRef, ...subject, isCurrent }
}

function showSimilar(argv) {
  const { values } = parseArgs({ args: argv.slice(1), options: {
    'data-dir': { type: 'string' }, owner: { type: 'string' }, 'qq-account': { type: 'string' },
    contact: { type: 'string' }, group: { type: 'string' },
  } })
  const { 'qq-account': account, contact, group, 'data-dir': dataDir } = values
  if (!dataDir) return fail('需要 --data-dir <DSH_DATA_DIR>')
  if (account !== undefined || contact !== undefined || group !== undefined) {
    if ((contact === undefined) === (group === undefined) ||
        ![account, contact ?? group].every(id => /^[1-9][0-9]{0,19}$/.test(id))) {
      return fail('请指定 --qq-account 和唯一的 --contact 或 --group')
    }
    if (!requireOwner(values.owner)) return
  }

  const read = openAuditDatabase(join(dataDir, 'memory.sqlite3'))
  try {
    const scope = reviewScope(read.db, account, contact, group)
    const pairs = reviewSimilarMemories(read.db, scope)
    if (!scope.isCurrent()) return fail('复核期间数据库发生变化，请重新查询')
    if (!pairs.length) console.log(account ? '该对象近期没有待核对的相似项。' : '近期个人记忆中没有待核对的相似项。')
    for (const pair of pairs) {
      console.log(pair.identical ? '相同表述，合并前请核对来源。' : '相似表述，请先核对事实和修订记录。')
      for (const item of [pair.left, pair.right]) console.log(JSON.stringify(item))
    }
  } finally {
    read.close()
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (command === 'similar') return showSimilar(argv)
  const dataDir = argOf(argv, 'data-dir')
  if (!dataDir) {
    fail('需要 --data-dir <DSH_DATA_DIR>')
    return
  }
  const commands = ['similar', 'duplicates', 'stale', 'archived', 'merge', 'unmerge', 'archive', 'restore']
  if (!commands.includes(command)) {
    fail(`命令必须是 ${commands.join(' / ')}`)
    return
  }

  const file = join(dataDir, 'memory.sqlite3')
  const opened = await openDatabase({ file })
  const db = opened.db
  try {
    if (command === 'duplicates') {
      const clusters = findDuplicateClusters(db)
      if (clusters.length === 0) {
        console.log('没有发现确定性重复簇。')
        return
      }
      for (const cluster of clusters) {
        console.log(`重复簇（${cluster.kind}）：${cluster.statement}`)
        console.log(`  建议 canonical：${cluster.canonicalId}`)
        for (const id of cluster.duplicates) console.log(`  duplicate：${id}`)
      }
      return
    }

    if (command === 'stale') {
      const days = Number(argOf(argv, 'days') ?? 180)
      const rows = findStaleCandidates(db, { days: Number.isFinite(days) ? days : 180 })
      if (rows.length === 0) {
        console.log('没有符合淡忘候选条件的记忆。')
        return
      }
      for (const row of rows) {
        console.log(`${row.artifactId}（${row.kind}，更新 ${row.updatedAt}，salience ${row.salience}，独立证据 ${row.independentEvidenceCount}）`)
        console.log(`  ${row.statement}`)
      }
      console.log('以上只是候选；归档需要 Owner 显式执行 archive。')
      return
    }

    if (command === 'archived') {
      const rows = listArchived(db)
      if (rows.length === 0) console.log('没有已归档记忆。')
      for (const id of rows) console.log(id)
      return
    }

    const decidedBy = requireOwner(argOf(argv, 'owner'))
    if (!decidedBy) return
    const yes = hasFlag(argv, 'yes')
    const now = new Date()

    if (command === 'merge' || command === 'unmerge') {
      const canonicalId = argOf(argv, 'canonical')
      const duplicateId = argOf(argv, 'duplicate')
      if (!canonicalId || !duplicateId) {
        fail('需要 --canonical <art_…> 和 --duplicate <art_…>')
        return
      }
      if (!yes) {
        console.log(`预览：${command} canonical=${canonicalId} duplicate=${duplicateId}（缺 --yes，不写库）`)
        return
      }
      const runner = command === 'merge' ? mergeArtifacts : unmergeArtifacts
      const result = runner(db, canonicalId, duplicateId, { by: decidedBy, now })
      console.log(`${command} 完成：${JSON.stringify(result)}`)
      return
    }

    const artifactId = argOf(argv, 'artifact')
    if (!artifactId) {
      fail('需要 --artifact <art_…>')
      return
    }
    if (!yes) {
      console.log(`预览：${command} artifact=${artifactId}（缺 --yes，不写库）`)
      return
    }
    const runner = command === 'archive' ? archiveArtifact : restoreArtifact
    const result = runner(db, artifactId, { by: decidedBy, now })
    console.log(`${command} 完成：${JSON.stringify(result)}`)
  } finally {
    db.close?.()
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
