// v29.200：管理路由授权极性 + 额度草稿的源码级回归。
//
// 为什么用源码断言而不是只跑模块测试：`guardAdmin` 只在 `src/index.ts` 里被宿主路由使用，
// 它是插件内部的闭包、不导出；qq-admin-http.ts 用的是自建 HTTP 服务里那句 `if (verdict.ok) return true`，
// 与宿主路由里怎么写无关。所以「宿主路由写成 if (denied) return 就永远不执行 / 被拒反而执行」
// 这类缺陷，只有盯调用点才拦得住。行为层的授权断言仍由 test/qq-admin-http.ts 负责。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

let passed = 0
const test = (name: string, fn: () => void): void => {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

const server = readFileSync('src/index.ts', 'utf8')
const routes = readFileSync('packages/qq/src/business/qq-admin-routes.ts', 'utf8')
const client = readFileSync('src/client/tabs/qq.ts', 'utf8')

const callSites = server
  .split('\n')
  .map((line, index) => ({ line: line.trim(), no: index + 1 }))
  .filter((entry) => entry.line.includes('guardAdmin(request, response'))

// GA-01：每一处调用点都必须是 `if (!guardAdmin(...)) return`。
// guardAdmin 返回 true 表示「放行」，所以取反才是「被拒就退」。写反了就是：放行时业务不跑、被拒反而跑。
test('GA-01 所有 guardAdmin 调用点都是 if (!guardAdmin(...)) return', () => {
  assert.ok(callSites.length > 0 && server.includes('...createQqAdminRoutes<HttpRequest, HttpResponse>'), '缺生产管理守卫接线')
  for (const site of callSites) {
    assert.ok(site.line.startsWith('if (!guardAdmin('), `第 ${site.no} 行不是取反写法：${site.line}`)
    assert.match(site.line, /return(?: null)?$/u, `第 ${site.no} 行被拒后没有立刻 return：${site.line}`)
  }
})

test('GA-02 不存在 if (guardAdmin(...)) 这种正极性写法', () => {
  const wrong = callSites.filter((site) => site.line.startsWith('if (guardAdmin('))
  assert.deepEqual(wrong.map((site) => site.no), [])
})

// GA-03：两条 black-list 路由仍然注册着，并且 blocked/clear 只收 POST。
test('GA-03 blocked 与 blocked/clear 两条路由都还在，clear 只收 POST', () => {
  assert.ok(routes.includes("route('blocked',"), '缺 blocked 路由')
  assert.match(routes, /route\('blocked\/clear', \{ POST: withService\(/u, 'blocked/clear 应当是 POST-only')
  assert.match(routes, /const owner = options\.owner\(request, response, method\)\s+if \(!owner\) return/u, '缺公共授权闸门')
})

// GA-04：对象额度草稿必须按对象重建，且用户正在改的时候不许被覆盖。
test('GA-04 对象额度草稿按 objectDrawer 重建，并有「用户正在改」的保护', () => {
  assert.ok(client.includes('objectQuotaKey'), '缺按对象记账的 ref')
  assert.ok(client.includes('objectQuotaDirty'), '缺「用户正在改」的标记')
  assert.ok(client.includes('}, [objectDrawer, quotaView])'), '缺以 objectDrawer/quotaView 为依赖的重建 effect')
  assert.ok(client.includes('if (objectDrawer === objectQuotaKey.current && objectQuotaDirty.current) return'),
    '用户在改的时候不能被服务端数据覆盖')
  const dirtyMarks = client.split('objectQuotaDirty.current = true').length - 1
  assert.equal(dirtyMarks, 2, `两个对象额度输入框都该置脏，实际 ${dirtyMarks} 处`)
})

// GA-05：默认额度只提交动过的字段——漏了这条，只改分钟就会把每日额度提交成 null（=不限）。
test('GA-05 默认额度只提交改动过的字段，未改动直接返回', () => {
  assert.ok(client.includes("if (!dirty.minute && !dirty.day && !dirty.zone) {"), '缺「一格都没改」的早退')
  assert.ok(client.includes('if (dirty.minute) {') && client.includes('if (dirty.day) {') && client.includes('if (dirty.zone) {'),
    '三个字段必须各自判脏后再写进提交体')
  assert.ok(!client.includes('maxPerMinute: minute,\n          maxPerDay: day,'), '旧的「无条件提交三项」写法还在')
  assert.ok(client.includes('applyQuotaDefaults'), '缺服务端回填（草稿不从服务端来就永远是空的）')
})

// GA-06：打开会话只回 {ok,created,sessionId}，客户端不许整张替换快照。
test('GA-06 打开会话只合并、不整张替换工作区卡', () => {
  const start = client.indexOf('const openObjectSession = async')
  assert.ok(start > 0, '找不到 openObjectSession')
  const rest = client.slice(start)
  const end = rest.indexOf('\n  const ', 10)
  const body = end > 0 ? rest.slice(0, end) : rest
  const code = body.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.ok(code.includes('setWorkspaceCard((current: any) => (current === null ? partial : { ...current, ...partial }))'),
    '缺合并式回写')
  assert.ok(!code.includes('setWorkspaceCard(view'), '打开会话里不许整张替换（open 的响应没有 objects）')
  assert.ok(code.includes('void refreshWorkspace()'), '打开后应当重读一次权威快照')
})

// GA-07：历史请求必须带序号，迟到的一律丢弃。
test('GA-07 历史请求带序号，迟到响应不得回填', () => {
  assert.ok(client.includes('historySeq'), '缺历史请求序号')
  assert.ok(client.includes('if (seq !== historySeq.current) return'), '缺迟到响应的丢弃判断')
  const closeCalls = client.split('closeObjectHistory').length - 1
  assert.ok(closeCalls >= 2, '关闭按钮必须走 closeObjectHistory（要把在飞请求作废）')
})

console.log(`\n[qq-guard-polarity] ${passed} 通过 / 0 失败`)
