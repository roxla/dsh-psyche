import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('../dist/client/index.js', import.meta.url), 'utf8')
const { seaProject, seaPlanePoint } = runInNewContext(
  client.slice(client.indexOf('function seaProject('), client.indexOf('function seaPath(')) +
  '\n;({ seaProject, seaPlanePoint })')
for (const zoom of [.65, 1, 4, 6]) {
  const camera = { yaw: .65, tilt: .51, x: 125, z: -176, zoom }
  for (const depth of [-4000, -200, 0, 430, 2200]) {
    const screen = seaProject(camera, 390, 600)(32, 0, depth)
    const point = seaPlanePoint(camera, 390, 600, screen.x, screen.y)
    assert.ok(Math.hypot(point.x - 32, point.z - depth) < 1e-6)
  }
}

const { seaCurrents, seaClusterScale } = runInNewContext(
  client.slice(client.indexOf('function seaClusterScale('), client.indexOf('function paintSea(')) +
  '\n;({ seaCurrents, seaClusterScale })')
const points = new Map(['a1', 'a2', 'b1', 'b2'].map((id, x) => [id, { x, y: 0, node: { id, cluster: id[0] } }]))
const centers = new Map([['a', { x: 1, y: 0 }], ['b', { x: 20, y: 20 }]])
const edge = (a, b, kind = 'trigger', label = '触发') => ({ a, b, kind, label, score: 1 })
const edges = [edge('a1', 'b1'), edge('a2', 'b2'), edge('b1', 'a1'), edge('a1', 'a2'),
  edge('a1', 'b1', 'relation', 'contradicts'), edge('a2', 'b1', 'relation', 'supports'),
  edge('b1', 'a2', 'topic', '近义'), edge('a1', 'b2', 'topic', '词语'), edge('a1', 'hidden')]
const filters = new Set(['trigger', 'relation'])
const overview = () => seaCurrents(edges, points, centers, false, filters, null, null, null)
const groups = overview()
assert.equal(groups.length, 5)
assert.equal(groups[0].first, centers.get('a'))
assert.equal(groups[0].last, centers.get('b'))
assert.equal(groups[0].count, 2)
assert.equal(groups.filter(row => row.local).length, 1)
assert.equal(groups.filter(row => row.first === centers.get('b')).length, 1)
assert.equal(groups.filter(row => row.edge.kind === 'relation').length, 2)
filters.add('topic')
assert.equal(overview().at(-1).count, 2)
const detail = seaCurrents(edges, points, centers, true, filters, null, 'b', 'b2')
assert.equal(detail.length, 7)
assert.equal(detail[0].last, points.get('b2'))
assert.ok(detail.every(row => row.count === 1 && !row.local))
const match = seaCurrents(edges, points, centers, false, filters, new Set(['a2']), null, null)
assert.equal(match.reduce((total, row) => total + row.count, 0), 4)
const dense = Array.from({ length: 600 }, (_, i) => edge('a1', 'b1', 'relation', String(i)))
assert.equal(seaCurrents(dense, points, centers, false, filters, null, null, null).length, 100)
assert.equal(seaCurrents(dense, points, centers, true, filters, null, null, null).length, 440)
const scale = count => seaClusterScale({ memories: count, events: 0 })
assert.ok(scale(1) < scale(10) && scale(10) < scale(500) && scale(50_000) < 1.3)
assert.equal(scale(8), seaClusterScale({ memories: 1, events: 7 }))
console.log('SEA-POLISH currents PASS: type, direction, local flow, LOD, limits, selection, filters and area')

const { seaEdgeReasons } = runInNewContext(client.slice(client.indexOf('function seaEdgeReasons('),
  client.indexOf('function SeaDetail(')) + '\n;({ seaEdgeReasons })', { SEA_REASON: { supports: '支持' } })
const local = { layout: 4, instanceKey: 'db1', nodes: [
  { id: 'a', revision: 1, kind: 'fact', label: '核桃 花生' },
  { id: 'b', revision: 2, kind: 'fact', label: '花生 核桃' },
], edges: [{ a: 'a', b: 'b', kind: 'topic', why: { aRevision: 1, bRevision: 2, terms: ['花生', '核桃'] } },
  { a: 'b', b: 'a', kind: 'relation', label: 'supports', why: { aRevision: 2, bRevision: 1 } }] }
const { parseSeaScene, seaConnectionGroups } = runInNewContext(client.slice(client.indexOf('function parseSeaScene('),
  client.indexOf('const SEA_FILTERS')) + '\n;({ parseSeaScene, seaConnectionGroups })', { SEA_LAYOUT_ERROR: 'layout' })
const scene = { ...local, ok:true, clusters:[], stats:{}, bounds:{},
  nodes:local.nodes.map(n => ({ ...n, cluster:n.id, x:0, y:0, z:0 })),
  edges:[local.edges[0],{...local.edges[1],label:'relatedTo'}] }
const topic = local.edges[0]
const badEdges = [
  local.edges[1], // supports is an evidence role, not a structural artifact relation.
  { ...topic, why: { ...topic.why, terms:['花生','其他'] } },
  { ...topic, why: undefined },
  { ...topic, b:'missing' },
  { ...topic, why: { ...topic.why, bRevision:1 } },
  { ...topic, why: { ...topic.why, terms:['花生','花生'] } },
  { ...topic, why: { ...topic.why, terms:'花生' } },
  { ...topic, why: { ...topic.why, terms:[' ', '核桃'] } },
]
assert.deepEqual(parseSeaScene({ ...scene, edges:[...scene.edges, ...badEdges] }).edges, scene.edges)
assert.equal(parseSeaScene({...scene,nodes:scene.nodes.map(n=>({...n,cluster:'same'})),edges:[topic]}).edges.length,0)
assert.equal(parseSeaScene({ ...scene, layout:3, islands:[], edges:[badEdges[0]] }).edges.length, 1)
const groupsByLink = seaConnectionGroups(parseSeaScene({...scene,nodes:[...scene.nodes,
  {...scene.nodes[0],id:'lone'}, {...scene.nodes[0],id:'event',kind:'event',revision:null}],
  edges:[topic,...badEdges]}))
assert.deepEqual([...groupsByLink.isolated],['lone'])
assert.deepEqual([...groupsByLink.topicOnly],['a','b'])
assert.equal(seaConnectionGroups(parseSeaScene(scene)).topicOnly.size,0)
assert.equal(seaConnectionGroups(null).isolated.size,0)
const opened = { id: 'a', instanceKey: 'db1', head: { revision: 1 } }
const toggles = new Set(['memory', 'relation'])
assert.equal(seaEdgeReasons(local, opened, toggles).length, 1)
assert.match(seaEdgeReasons(local, opened, toggles)[0].reason, /支持.*对方 → 当前/u)
toggles.add('topic')
const reasons = seaEdgeReasons(local, opened, toggles)
assert.equal(reasons[0].id, 'b')
assert.match(reasons[0].reason, /花生.*核桃.*仅供浏览/u)
assert.match(reasons[0].label, /第 2 版/u)
assert.equal(seaEdgeReasons(local, { ...opened, instanceKey: 'db2' }, toggles).length, 0)
assert.equal(seaEdgeReasons(local, { ...opened, head: { revision: 2 } }, toggles).length, 0)
local.nodes[1].revision = 3
assert.equal(seaEdgeReasons(local, opened, toggles).length, 0)
local.nodes.pop()
assert.equal(seaEdgeReasons(local, opened, toggles).length, 0)
