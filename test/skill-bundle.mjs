import assert from 'node:assert/strict'
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { compare,snapshot } from '../packages/skill-manager/dist/bundle.js'
const root = mkdtempSync(join(tmpdir(),'skill-compare-'))
const cli = (...args) => spawnSync(process.execPath,['packages/skill-manager/dist/cli.js',...args],{encoding:'utf8'})
try {
  const base = join(root,'base'), next = join(root,'next')
  const marker = join(root,'NEVER')
  mkdirSync(join(base,'scripts'),{recursive:true})
  writeFileSync(join(base,'SKILL.md'),'---\nname: demo\ndescription: demo\n---\nSECRET_BODY')
  writeFileSync(join(base,'scripts','run.cjs'),"require('fs').writeFileSync("+JSON.stringify(marker)+",'executed')")
  writeFileSync(join(base,'图.bin'),Buffer.from([0,1,2,255]))
  cpSync(base,next,{recursive:true})
  const prev = snapshot(base).manifest
  assert.equal(snapshot(next).manifest.sha256,prev.sha256)
  const listed = cli('preview',base)
  assert.equal(listed.status,0,listed.stderr)
  assert.deepEqual(JSON.parse(listed.stdout),prev)
  assert.ok(!listed.stdout.includes('SECRET_BODY') && !listed.stdout.includes('NEVER'))
  writeFileSync(join(next,'图.bin'),Buffer.from([0,1,2,254]))
  assert.throws(()=>snapshot(next,prev.sha256),/digest-mismatch/)
  const resource = snapshot(next).manifest
  assert.deepEqual(compare(prev,resource).map(row=>row.path),['图.bin'])
  writeFileSync(join(next,'scripts','run.cjs'),'changed')
  assert.throws(()=>snapshot(next,resource.sha256),/digest-mismatch/)
  writeFileSync(join(next,'.hidden'),'new')
  unlinkSync(join(next,'图.bin'))
  const diff = cli('compare',base,next)
  assert.equal(diff.status,0,diff.stderr)
  assert.deepEqual(JSON.parse(diff.stdout).changes.map(row=>row.change),['added','modified','removed'])
  assert.equal(existsSync(marker),false)
  assert.deepEqual(readdirSync(root).sort(),['base','next'])
  const linked = join(next,'linked')
  linkSync(join(base,'SKILL.md'),linked)
  assert.throws(()=>snapshot(next),/not-regular/)
  unlinkSync(linked)
  symlinkSync(base,linked,process.platform==='win32'?'junction':'dir')
  assert.throws(()=>snapshot(next),/link-or-alias/)
  assert.throws(()=>snapshot(linked),/link-or-alias/)
  unlinkSync(linked)
  writeFileSync(join(next,'large'),Buffer.alloc(8*1024*1024))
  assert.throws(()=>snapshot(next),/too-large/)
  assert.equal(cli('preview',next).status,1)
  const absent = cli('preview',join(root,'PRIVATE_DIRECTORY'))
  assert.equal(absent.status,1)
  assert.ok(!absent.stderr.includes('PRIVATE_DIRECTORY'))
  unlinkSync(join(next,'large'))
  unlinkSync(join(next,'SKILL.md'))
  assert.throws(()=>snapshot(next),/missing-definition/)
  console.log('skill bundle CLI, binary/script changes, no execution, links, limits and failure redaction passed')
} finally { rmSync(root,{recursive:true,force:true}) }
