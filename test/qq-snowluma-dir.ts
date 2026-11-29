/**
 * QQ-UI-2d 配套：SnowLuma 安装目录的持久化位置统一（第 116/8 轮第②条）。
 *
 * 这条锁证明的不是「读函数共用」，而是「写进去再读回来是同一个值」：
 * 旧入口（控制中心）与新入口（宿主路由）都走这同一对函数，所以重启后不会各读各的。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SNOWLUMA_DIR_FILE, readSnowlumaDirFile, writeSnowlumaDirFile } from '../dist/lib/qq-snowluma-dir.js'

let passed = 0
let failed = 0

function ok(label: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1
    console.log(`  ok ${label}`)
  } else {
    failed += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'lb-snowluma-dir-'))
try {
  ok('文件还没有时读回空串', readSnowlumaDirFile(dir) === '')

  writeSnowlumaDirFile(dir, 'D:\\SnowLuma')
  ok('写入后文件存在', existsSync(join(dir, SNOWLUMA_DIR_FILE)))
  ok('写入后读回同一路径', readSnowlumaDirFile(dir) === 'D:\\SnowLuma', readSnowlumaDirFile(dir))

  // 旧入口曾把值写成带换行的形式；读侧必须归一，否则「同一个目录」会被比成两个。
  writeFileSync(join(dir, SNOWLUMA_DIR_FILE), '  D:\\Another\\  \r\n', 'utf8')
  ok('两侧空白与行尾被归一', readSnowlumaDirFile(dir) === 'D:\\Another\\', readSnowlumaDirFile(dir))

  writeFileSync(join(dir, SNOWLUMA_DIR_FILE), '   \r\n', 'utf8')
  ok('只有空白的文件读回空串（不是空白串）', readSnowlumaDirFile(dir) === '')

  // 目录不存在时必须安静回空串，不能抛：读发生在启动路径上。
  ok('目录不存在时回空串', readSnowlumaDirFile(join(dir, 'missing')) === '')

  rmSync(join(dir, SNOWLUMA_DIR_FILE))
  writeSnowlumaDirFile(dir, 'E:\\Snow')
  ok('覆盖写后只留最新值', readSnowlumaDirFile(dir) === 'E:\\Snow', readSnowlumaDirFile(dir))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n[qq-snowluma-dir] ${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exit(1)
