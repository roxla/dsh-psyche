// 组装回执出口的接线断言（第 141 轮 AS-01/AS-04/AS-05）。
//
// 为什么用源码断言而不是起 HTTP：这一层要证明的是「接了哪道闸、没接什么副作用」，
// 而不是响应体形状（那在 test/assembly-inspect.ts 里）。宿主没有调用者鉴权，
// 所以「这个路由有没有走令牌闸门」只能从接线处看——把它钉死在源码上，
// 以后有人为了图方便删掉 guardAdmin 会立刻红。
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const read = (path: string): string => readFileSync(join(repo, path), 'utf8')

/** 截取 [start, end) 之间的源码片段；找不到标记直接抛，避免静默通过。 */
const sliceBetween = (source: string, start: string, end: string): string => {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `找不到起点：${start}`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `找不到终点：${end}`)
  return source.slice(from, to)
}

let passed = 0
const ok = (name: string, fn: () => void): void => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const indexSource = read('src/index.ts')

// ── AS-01：新旧出口都过可信授权 ─────────────────────────────
const route = sliceBetween(indexSource, "path: '/api/psyche/assemblies'", "path: '/api/psyche/mood'")

ok('新出口走管理令牌闸门，且只接受 GET（AS-01）', () => {
  assert.ok(route.includes('guardAdmin(request, response, { method: \'GET\' })'), '缺少 guardAdmin GET 闸门')
  assert.ok(!route.includes("只接受 GET'"), '手写 405 分支应已被闸门取代')
  assert.ok(!route.includes('x-control-token'), '新出口不该再依赖控制中心令牌')
})

ok('新出口在闸门之后才解析参数、才读回执（AS-01）', () => {
  const guardAt = route.indexOf('guardAdmin(')
  const parseAt = route.indexOf('parseAssemblyInspectQuery(')
  const readAt = route.indexOf('buildAssemblyInspectBody(')
  assert.ok(guardAt >= 0 && parseAt > guardAt, '参数解析必须晚于授权')
  assert.ok(readAt > guardAt, '读回执必须晚于授权')
})

ok('旧出口已随控制中心退役，只剩原生出口（QQ-UI-6b）', () => {
  assert.ok(!existsSync(join(repo, 'src/lib/qq-control-center.ts')), '控制中心退役后不该还在仓库里')
  assert.ok(!indexSource.includes('/api/diagnostics/assemblies'), '旧出口的路由串不该残留')
  assert.ok(!indexSource.includes('x-control-token'), '不该再有任何控制中心令牌校验')
})

ok('新出口仍复用同一个视图：披露口径唯一（第 142 轮 → 6b 退役后）', () => {
  const inspect = read('src/lib/assembly-inspect.ts')
  assert.ok(inspect.includes('assemblyReceiptView'), '新出口没复用统一视图')
  assert.ok(route.includes('buildAssemblyInspectBody('), '路由没走统一出口函数')
  assert.ok(!route.includes('store.recent('), '路由不该自己直接读 store')
})

// ── AS-05：读取不产生副作用 ─────────────────────────────────
ok('新出口不 await ready、不碰数据库、不写任何东西（AS-05）', () => {
  for (const forbidden of ['await ready', 'runtime.db', '.prepare(', 'INSERT ', 'UPDATE ', 'recordAssembly', 'db.']) {
    assert.ok(!route.includes(forbidden), `出口里出现了副作用痕迹：${forbidden}`)
  }
  assert.ok(route.includes('buildAssemblyInspectBody('), '出口应当只做视图组装')
})

// ── AS-04：卡片按需加载、不轮询 ─────────────────────────────
const ops = read('src/client/tabs/ops.ts')
const effect = sliceBetween(ops, 'React.useEffect(() => {', '}, [assemblyOpen')

ok('卡片未展开时直接返回，不发请求（AS-04）', () => {
  assert.ok(effect.includes('if (!assemblyOpen) return'), '缺少「未展开不请求」的短路')
  assert.ok(effect.includes("'/api/psyche/assemblies?limit=20'"), '请求路径变了')
  assert.ok(effect.includes('x-psyche-admin'), '取数没带管理令牌')
  assert.ok(effect.includes('ensureAssemblyToken()'), '取数前应先握手拿令牌')
})

ok('取数只依赖展开状态与手动刷新，不跟页面轮询走（AS-04）', () => {
  assert.ok(ops.includes('}, [assemblyOpen, assemblyTick])'), 'effect 依赖里出现了别的触发源')
  assert.ok(!effect.includes('props.stamp'), '诊断卡不该跟着页面轮询重新请求')
})

// ── 页面入口：QQ 诊断页保留明确指引 ─────────────────────────
ok('QQ 诊断页给出「运维 → 提示词装配」的入口指引（第 141 轮裁定）', () => {
  const qq = read('src/client/tabs/qq.ts')
  assert.ok(qq.includes('提示词装配'), '诊断页没有指向运维页的说明')
  assert.ok(qq.includes("props.onNavigate?.('ops')"), '诊断页缺少跳到运维页的按钮')
  assert.ok(read('src/client/shell.ts').includes('h(QqAdminTab, { stamp, onNavigate: navigate })'), 'shell 没把 navigate 传给 QQ 页')
})

console.log(`[assembly-inspect-route] ${passed} 通过 / 0 失败`)
