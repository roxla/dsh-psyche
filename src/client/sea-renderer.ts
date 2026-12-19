interface SeaCamera {
  x: number
  z: number
  yaw: number
  tilt: number
  zoom: number
}

interface SeaHit {
  id: string
  x: number
  y: number
  depth: number
  radius: number
  cluster?: boolean
}

const SEA_OVERVIEW: SeaCamera = { x: 0, z: 0, yaw: -.19, tilt: .69, zoom: 1 }
const SEA_INK = {
  memory: '#9ac9e5', event: '#71a3c3', beacon: '#8de5db', lighthouse: '#e8cf94',
  history: '#8295b0', disputed: '#ef9b9b', new: '#54d6ab', updated: '#f7c67e',
}

function seaProject(camera: SeaCamera, width: number, height: number) {
  const unit = Math.min(width / 1570, height / 790) * camera.zoom
  const cos = Math.cos(camera.yaw)
  const sin = Math.sin(camera.yaw)
  return (x: number, y: number, z: number) => {
    const dx = x - camera.x
    const dz = z - camera.z
    const depth = -dx * sin + dz * cos
    const k = unit * Math.max(.55, Math.min(1.65, 1650 / (1650 - depth * .46)))
    return { x: width / 2 + (dx * cos + dz * sin) * k, y: height * .51 + (depth * camera.tilt - y) * k, depth }
  }
}

/** Invert seaProject on the cluster plane, including the perspective limits. */
function seaPlanePoint(camera: SeaCamera, width: number, height: number, x: number, y: number) {
  const unit = Math.min(width / 1570, height / 790) * camera.zoom
  const scaledDepth = (y - height * .51) / (unit * camera.tilt)
  const perspective = Math.max(.55, Math.min(1.65, 1 + scaledDepth * .46 / 1650))
  const depth = scaledDepth / perspective
  const horizontal = (x - width / 2) / (unit * perspective)
  const cos = Math.cos(camera.yaw)
  const sin = Math.sin(camera.yaw)
  return { x: camera.x + horizontal * cos - depth * sin, z: camera.z + horizontal * sin + depth * cos }
}

function seaPath(ctx: CanvasRenderingContext2D, points: { x: number; y: number }[], close = false): void {
  ctx.beginPath()
  points.forEach((point, index) => index === 0 ? ctx.moveTo(point.x, point.y) : ctx.lineTo(point.x, point.y))
  if (close) ctx.closePath()
}

function seaGlow(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
  const glow = ctx.createRadialGradient(x, y, 0, x, y, radius)
  glow.addColorStop(0, color)
  glow.addColorStop(1, '#0c557000')
  ctx.fillStyle = glow
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
}

// Each view owns only the fixed palette. Text and scene pixels never enter these tiles.
class SeaGlows {
  private readonly tiles = new Map<string, HTMLCanvasElement | null>()

  draw(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string): void {
    let tile = this.tiles.get(color)
    if (tile === undefined && this.tiles.size < 10) {
      try {
        const canvas = ctx.canvas.ownerDocument.createElement('canvas')
        const size = color === '#a6f5ff' ? 32 : 192
        canvas.width = canvas.height = size
        const layer = canvas.getContext('2d')
        if (layer) {
          seaGlow(layer, size / 2, size / 2, size / 2, color)
          tile = canvas
        }
      } catch { /* Fall back to painting on the main canvas. */ }
      this.tiles.set(color, tile ?? null)
    }
    if (tile) ctx.drawImage(tile, x - radius, y - radius, radius * 2, radius * 2)
    else seaGlow(ctx, x, y, radius, color)
  }

  dispose(): void {
    for (const tile of this.tiles.values()) {
      if (tile) tile.width = tile.height = 0
    }
    this.tiles.clear()
  }
}

function seaCore(ctx: CanvasRenderingContext2D, x: number, y: number, glows: SeaGlows): void {
  glows.draw(ctx, x, y, 61, '#64eee79c')
  ctx.lineWidth = 1.25
  for (const angle of [-.56, .52, 1.55]) {
    ctx.beginPath()
    ctx.ellipse(x, y, 23, 11, angle, 0, Math.PI * 2)
    ctx.strokeStyle = '#98f6edbc'
    ctx.stroke()
  }
  ctx.beginPath()
  ctx.arc(x, y, 6, 0, Math.PI * 2)
  ctx.fillStyle = '#d7ffff'
  ctx.fill()
}

function seaHistory(node: SeaNodeView): boolean {
  return ['withdrawn', 'retracted', 'superseded', 'deprecated'].includes(node.state)
}

interface SeaCurrent {
  first: { x: number; y: number }
  last: { x: number; y: number }
  edge: SeaEdgeView
  count: number
  selected: boolean
  local: boolean
}

function seaClusterScale(cluster: SeaClusterView): number {
  const count = cluster.memories + cluster.events
  return Math.sqrt(.75 + .9 * count / (count + 12))
}

function seaCurrents(
  edges: SeaEdgeView[], points: ReadonlyMap<string, { node: SeaNodeView; x: number; y: number }>,
  centers: ReadonlyMap<string, { x: number; y: number }>, nearby: boolean,
  filters: ReadonlySet<string>, matches: ReadonlySet<string> | null, focus: string | null, picked: string | null,
): SeaCurrent[] {
  const groups = new Map<string, SeaCurrent>()
  const detail: SeaCurrent[] = []
  const highlighted: SeaCurrent[] = []
  for (const edge of edges) {
    if (!filters.has(edge.kind) || (matches && !matches.has(edge.a) && !matches.has(edge.b))) continue
    const first = points.get(edge.a)
    const last = points.get(edge.b)
    if (!first || !last) continue
    const from = first.node.cluster
    const to = last.node.cluster
    if (focus && from !== focus && to !== focus) continue
    if (nearby || picked) {
      const selected = edge.a === picked || edge.b === picked
      const target = selected ? highlighted : detail
      if (target.length < 440) target.push({ first, last, edge, selected, count: 1, local: false })
      if ((!picked && detail.length === 440) || highlighted.length === 440) break
      continue
    }
    // Topic links have no direction. Structural edges keep their original order and relation.
    const topic = edge.kind === 'topic'
    const a = topic && from > to ? to : from
    const b = topic && from > to ? from : to
    const key = JSON.stringify([a, b, edge.kind, topic ? '' : edge.label])
    const group = groups.get(key)
    if (group) {
      group.count++
      continue
    }
    const source = centers.get(a)
    const target = centers.get(b)
    if (source && target) groups.set(key, { first: source, last: target, edge, count: 1, selected: false, local: a === b })
  }
  if (nearby || picked) {
    return highlighted.concat(detail).slice(0, 440)
  }
  return [...groups.values()].sort((a, b) =>
    Number(a.edge.kind === 'topic') - Number(b.edge.kind === 'topic') ||
    b.count - a.count || b.edge.score - a.edge.score).slice(0, 100)
}

interface SeaFlowPoint {
  x: number
  y: number
  midX: number
  midY: number
  endX: number
  endY: number
  ink: string
}

interface SeaEffects {
  particles: boolean
  links: boolean
  mood: boolean
  camera: boolean
}

function seaAtmosphere(ctx: CanvasRenderingContext2D, width: number, height: number, time: number,
  core: { x: number; y: number } | null, flows: SeaFlowPoint[], effects: SeaEffects, rate: number, tone: number, glows: SeaGlows): void {
  const economy = rate <= 15
  const high = rate > 30
  if (effects.mood && tone) {
    ctx.globalAlpha = Math.abs(tone) * .35
    glows.draw(ctx, width * .55, height * .17, width * .64, tone > 0 ? '#ffe5a7' : '#7089fa')
    ctx.globalAlpha = 1
  }
  if (effects.particles) {
    if (core) {
      const breath = .5 + .5 * Math.sin(time * .0012)
      ctx.globalAlpha = .25 + breath * .22
      glows.draw(ctx, core.x, core.y, 28 + breath * 18, '#aafff3')
      if (high) {
        ctx.globalAlpha = .09 + breath * .05
        glows.draw(ctx, core.x, core.y, 96 + breath * 30, '#6ce6fb')
      }
    }
    ctx.fillStyle = '#adfcfc'
    const particles = high ? 72 : economy ? 14 : 42
    for (let i = 0; i < particles; i++) {
      const phase = time * (.000022 + (i % 5) * .000003) + i * .618
      const x = ((i * .732 + time * .000009) % 1) * width
      const y = height * (.5 + .45 * Math.sin(phase * 3.4))
      ctx.globalAlpha = .11 + .08 * Math.cos(i + time * .001)
      if (i >= 42) {
        const depth = (i % 7) / 6
        const drift = width * .018 * Math.sin(phase * 6 + depth)
        ctx.globalAlpha *= .55
        glows.draw(ctx, x + drift, y, 2 + 6 * depth, '#a6f5ff')
      } else {
        ctx.fillRect(x, y, 3 + i % 5, 1)
      }
    }
    ctx.globalAlpha = 1
  }
  if (effects.links) {
    const limit = Math.min(high ? 36 : economy ? 6 : 24, flows.length)
    for (let i = 0; i < limit; i++) {
      const flow = flows[i]!
      const t = (time * .00022 + i * .381) % 1
      const u = 1 - t
      const x = u * u * flow.x + 2 * u * t * flow.midX + t * t * flow.endX
      const y = u * u * flow.y + 2 * u * t * flow.midY + t * t * flow.endY
      ctx.fillStyle = flow.ink
      ctx.globalAlpha = .65 * Math.sin(t * Math.PI)
      ctx.beginPath()
      ctx.arc(x, y, 2, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.globalAlpha = 1
  }
}

function paintSea(
  ctx: CanvasRenderingContext2D, width: number, height: number, camera: SeaCamera,
  scene: SeaSceneView | null, focus: string | null, picked: string | null, diving: boolean,
  matches: ReadonlySet<string> | null, filters: ReadonlySet<string>, diff: (node: SeaNodeView) => string | null,
  flows: SeaFlowPoint[], glows: SeaGlows,
): SeaHit[] {
  const water = ctx.createLinearGradient(0, 0, width * .22, height)
  water.addColorStop(0, diving ? '#0a1b2c' : '#153b50')
  water.addColorStop(.44, diving ? '#0b2338' : '#0d263b')
  water.addColorStop(1, '#06121f')
  ctx.fillStyle = water
  ctx.fillRect(0, 0, width, height)
  const surface = ctx.createRadialGradient(width * .45, height * .20, 0, width * .45, height * .20, width * .66)
  surface.addColorStop(0, diving ? '#25677a23' : '#548f9c34')
  surface.addColorStop(1, '#0a233300')
  ctx.fillStyle = surface
  ctx.fillRect(0, 0, width, height)

  const project = seaProject(camera, width, height)
  // Broad scattering bands stay independent of the number of visible memories.
  for (let i = 0; i < 8; i++) {
    const x = width * (.14 + i * .095)
    const band = ctx.createLinearGradient(x, 0, x, height * .8)
    band.addColorStop(0, '#8fe8f30d')
    band.addColorStop(1, '#5ca3d200')
    ctx.fillStyle = band
    seaPath(ctx, [{ x, y: 0 }, { x: x + width * .05, y: 0 },
      { x: x * 1.8 - width * .16, y: height }, { x: x * 1.8 - width * .38, y: height }], true)
    ctx.fill()
  }
  if (!scene) return []

  const hits: SeaHit[] = []
  const nearby = camera.zoom >= 1.75 || focus !== null || diving
  const clusterShapes = scene.clusters.map((cluster) => ({ cluster, center: project(cluster.x, 0, cluster.z) }))
    .sort((a, b) => a.center.depth - b.center.depth)
  const labelBoxes: { x: number; y: number; w: number }[] = []
  const writeLabel = (label: string, x: number, y: number, priority: boolean): void => {
    if (x < 14 || x > width - 14 || y < 16 || y > height - 16) return
    const w = Math.min(ctx.measureText(label).width + 14, 220)
    const left = Math.max(5, Math.min(width - w - 5, x - w / 2))
    if (!priority && labelBoxes.some((box) => Math.abs(box.y - y) < 23 && box.x < left + w && left < box.x + box.w)) return
    labelBoxes.push({ x: left, y, w })
    ctx.fillStyle = '#081927e8'
    ctx.fillRect(left, y - 16, w, 23)
    ctx.fillStyle = '#dcecf7'
    ctx.textAlign = 'center'
    ctx.fillText(label, left + w / 2, y, w - 12)
  }

  for (const { cluster, center } of clusterShapes) {
    if (center.x < -240 || center.x > width + 240 || center.y < -200 || center.y > height + 200) continue
    const muted = focus !== null && focus !== cluster.key
    ctx.globalAlpha = muted ? .23 : diving ? .54 : 1
    const scale = seaClusterScale(cluster)
    const radius = Math.min(190, Math.max(34, Math.min(width / 1570, height / 790) * camera.zoom * 143)) * scale
    ctx.save()
    ctx.translate(center.x, center.y)
    ctx.rotate(.32 * Math.sin(cluster.x / 90))
    ctx.scale(1, .52 + camera.tilt * .28)
    glows.draw(ctx, 0, 0, radius, cluster.memories ? '#39c4c767' : '#708bd466')
    glows.draw(ctx, radius * .26, -radius * .22, radius * .72, '#579df34a')
    glows.draw(ctx, -radius * .29, radius * .21, radius * .52, '#93ffda3d')
    ctx.restore()
    hits.push({ ...center, id: cluster.key, radius: 22, cluster: true })
    ctx.globalAlpha = 1
  }

  const clusterHits = hits.length
  const points = scene.nodes.filter((node) => filters.has(node.kind === 'event' ? 'event' : 'memory'))
    .map((node) => ({ node, ...project(node.x, node.y - (1 - node.recency) * 12, node.z) }))
    .filter((point) => point.x >= -30 && point.y >= -30 && point.x <= width + 30 && point.y <= height + 30)
    .sort((a, b) => a.depth - b.depth)
  const byId = new Map(points.map((point) => [point.node.id, point]))
  const centers = new Map(clusterShapes.map(({ cluster, center }) => [cluster.key, center]))
  const currents = seaCurrents(scene.edges, byId, centers, nearby, filters, matches, focus, picked)
  for (const { first, last, edge, count, selected, local } of currents) {
    const conflict = edge.label === 'contradicts' || edge.label === 'tensionWith'
    const directional = edge.kind === 'trigger' || edge.kind === 'lineage' || edge.kind === 'caused'
    const ink = conflict ? SEA_INK.disputed : directional ? '#65c8d4' : edge.kind === 'topic' ? '#bdd3e9' : '#a59cd8'
    const dx = last.x - first.x
    const dy = last.y - first.y
    const length = Math.max(1, Math.hypot(dx, dy))
    const bend = Math.min(38, 8 + length * .12) + (conflict ? 10 : 0)
    const midX = (first.x + last.x) / 2 + dy / length * bend
    const midY = (first.y + last.y) / 2 - dx / length * bend
    ctx.globalAlpha = selected ? .94 : edge.kind === 'topic' ? .22 : picked ? .21 : .34 + edge.score * .22
    ctx.strokeStyle = ink
    ctx.lineWidth = selected ? 2 : edge.kind === 'topic' ? 1 : 1 + Math.min(3, Math.log2(count) * .65)
    ctx.setLineDash(conflict ? [5, 3] : directional ? [] : [2, 5])
    ctx.beginPath()
    if (local) {
      const radius = 12 + (conflict ? 8 : directional ? 4 : 0)
      ctx.arc(first.x, first.y, radius, .35, Math.PI * 1.9)
    } else {
      ctx.moveTo(first.x, first.y)
      ctx.quadraticCurveTo(midX, midY, last.x, last.y)
    }
    ctx.stroke()
    ctx.setLineDash([])
    if (directional && !local) {
      if (flows.length < 24) flows.push({ x: first.x, y: first.y, midX, midY, endX: last.x, endY: last.y, ink })
      const angle = Math.atan2(last.y - midY, last.x - midX)
      const x = last.x - Math.cos(angle) * 6
      const y = last.y - Math.sin(angle) * 6
      const size = selected ? 7 : 5
      seaPath(ctx, [
        { x: x - Math.cos(angle - .53) * size, y: y - Math.sin(angle - .53) * size },
        { x, y },
        { x: x - Math.cos(angle + .53) * size, y: y - Math.sin(angle + .53) * size },
      ])
      ctx.stroke()
    }
  }

  const core = project(0, 0, 0)
  if (scene.core === 'locked' && !diving) seaCore(ctx, core.x, core.y, glows)
  const occupied = new Set<string>()
  const labeled: typeof points = []
  for (const p of points) {
    const { node, x, y } = p
    const selected = node.id === picked
    const muted = (focus && focus !== node.cluster) || (matches && !matches.has(node.id))
    const change = diff(node)
    const historic = seaHistory(node)
    const prominent = selected || !!node.recallStage || node.disputed || !!change || node.marker === 'lighthouse' || node.marker === 'beacon'
    const cell = Math.floor(x / 9) + ':' + Math.floor(y / 9)
    if (!nearby && !prominent && !matches && occupied.has(cell)) continue
    occupied.add(cell)
    const ink = node.disputed ? SEA_INK.disputed : historic ? SEA_INK.history : SEA_INK[node.marker]
    const size = selected ? 6 : prominent ? 4.5 : nearby ? 3 : 2
    ctx.globalAlpha = selected ? 1 : muted ? .20 : Math.max(.60, node.recency)
    ctx.fillStyle = ink
    ctx.strokeStyle = ink
    ctx.lineWidth = 1.4
    if (selected && diving) {
      const above = project(node.x, 0, node.z)
      ctx.setLineDash([4, 5])
      seaPath(ctx, [above, p])
      ctx.stroke()
      ctx.setLineDash([])
      ctx.beginPath()
      ctx.ellipse(above.x, above.y, 11, 4, 0, 0, Math.PI * 2)
      ctx.stroke()
    }
    if (node.disputed) {
      seaPath(ctx, [{ x, y: y - size }, { x: x + size, y: y + size }, { x: x - size, y: y + size }], true)
      ctx.stroke()
    } else if (node.marker === 'lighthouse') {
      ctx.beginPath()
      ctx.arc(x, y, size + 3, 0, Math.PI * 2)
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(x, y, size - 1, 0, Math.PI * 2)
      ctx.fill()
    } else if (node.marker === 'event' || node.marker === 'beacon') {
      seaPath(ctx, [{ x, y: y - size }, { x: x + size, y }, { x, y: y + size }, { x: x - size, y }], true)
      if (node.marker === 'beacon') ctx.fill()
      else ctx.stroke()
    } else {
      ctx.beginPath()
      ctx.arc(x, y, size, 0, Math.PI * 2)
      if (historic || node.weight === 0) {
        if (!historic) ctx.setLineDash([2, 2])
        ctx.stroke()
        ctx.setLineDash([])
        if (historic) {
          seaPath(ctx, [{ x: x - size, y: y + size }, { x: x + size, y: y - size }])
          ctx.stroke()
        }
      }
      else ctx.fill()
    }
    ctx.globalAlpha = muted && !selected ? .25 : 1
    if (node.recallStage) {
      ctx.strokeStyle = '#a8eaff'
      ctx.lineWidth = 1.5
      ctx.strokeRect(x - 10, y - 10, 20, 20)
    }
    if (selected || change) {
      ctx.strokeStyle = change === 'new' || change === 'updated' ? SEA_INK[change] : '#ecf7ff'
      ctx.setLineDash(change === 'updated' ? [3, 3] : [])
      ctx.beginPath()
      ctx.arc(x, y, selected ? 12 : 8, 0, Math.PI * 2)
      ctx.stroke()
      ctx.setLineDash([])
    }
    if (!muted && (selected || nearby && prominent)) labeled.push(p)
    hits.push({ x, y, id: node.id, depth: p.depth, radius: selected ? 17 : node.marker === 'lighthouse' ? 17 : 11 })
  }
  ctx.globalAlpha = 1
  ctx.font = '600 12px system-ui, sans-serif'
  if (!nearby && scene.core === 'locked') writeLabel('人格核心', core.x, core.y + 40, true)
  for (const p of labeled.sort((a, b) => Number(b.node.id === picked) - Number(a.node.id === picked)).slice(0, 22)) {
    writeLabel(p.node.label.slice(0, 20), p.x, p.y + 27, p.node.id === picked)
  }
  for (const { cluster, center } of clusterShapes) {
    if (labelBoxes.length >= 40) break
    if (focus && focus !== cluster.key) continue
    writeLabel(cluster.name + ' · ' + (cluster.memories + cluster.events), center.x, center.y - 24, false)
  }
  ctx.textAlign = 'left'
  ctx.fillStyle = '#a8c5d4'
  ctx.font = '11px system-ui, sans-serif'
  ctx.fillText('已绘制 ' + (hits.length - clusterHits) + ' 个光点', 17, height - 17)
  return hits
}

const SEA_CSS = `
  .lb-sea-root { container-type:inline-size; min-height:100%; height:100%; display:flex; flex-direction:column;
    color:var(--lb-text); background:var(--lb-bg); overflow:auto; }
  .lb-sea-toolbar, .lb-sea-drawer-buttons { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 12px; }
  .lb-sea-toolbar { background:var(--lb-panel); border-bottom:1px solid var(--lb-line); }
  .lb-sea-toolbar > input { flex:1 1 130px; min-width:0; max-width:320px; }
  .lb-sea-views,.lb-sea-tools,.lb-sea-tide-row,.lb-sea-boxhead { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
  .lb-sea-tools { margin-left:auto; }
  .lb-sea-root button[aria-pressed=true] { border-color:var(--lb-accent); background:var(--lb-accent-soft); color:var(--lb-text); }
  .lb-sea-drawer-buttons { display:none; }
  .lb-sea-layout { display:grid; grid-template-columns:minmax(158px,198px) minmax(0,1fr) minmax(210px,282px);
    flex:1 0 430px; min-height:430px; overflow:hidden; }
  .lb-sea-side { min-height:0; overflow:auto; padding:12px; background:var(--lb-panel); font-size:13px; }
  .lb-sea-directory { border-right:1px solid var(--lb-line); }
  .lb-sea-right { border-left:1px solid var(--lb-line); }
  .lb-sea-side details { padding:3px 0 9px; border-bottom:1px solid var(--lb-line); margin-bottom:8px; }
  .lb-sea-side summary { cursor:pointer; font-weight:600; }
  .lb-sea-side ul { list-style:none; padding:0; margin:6px 0; }
  .lb-sea-side li { margin:3px 0; overflow-wrap:anywhere; }
  .lb-sea-side h2,.lb-sea-tide h2 { font-size:15px; margin:0 auto 0 0; }
  .lb-sea-side h3 { font-size:13px; margin:0; }
  .lb-sea-side p { margin:4px 0; overflow-wrap:anywhere; }
  .lb-sea-hud-section { padding:8px 0; border-bottom:1px solid var(--lb-line); }
  .lb-sea-hud-section small { color:var(--lb-muted); font-weight:normal; }
  .lb-sea-detail { margin-bottom:16px; overflow-wrap:anywhere; }
  .lb-sea-evidence li { margin:8px 0; line-height:1.55; }
  .lb-sea-evidence .lb-sea-boxhead { justify-content:space-between; }
  .lb-sea-evidence button { white-space:nowrap; }
  .lb-sea-detail > h3 { margin-top:10px; }
  .lb-sea-detail details.lb-sea-hud-section > summary { cursor:pointer; padding:5px 0; }
  .lb-sea-detail details.lb-sea-hud-section > ul { padding:0; list-style:none; overflow-wrap:anywhere; }
  .lb-sea-detail details.lb-sea-hud-section > ul > li + li { margin-top:10px; }
  .lb-sea-detail .lb-sea-statement { white-space:pre-wrap; padding:8px 0; }
  .lb-sea-mood { margin:5px 0 0; font-variant-numeric:tabular-nums; }
  .lb-sea-mood > div { display:flex; justify-content:space-between; gap:4px; }
  .lb-sea-mood dd { margin:0; }
  .lb-sea-side .lb-sea-link,.lb-sea-entry { width:100%; box-sizing:border-box; text-align:left; color:var(--lb-text);
    font:inherit; background:transparent; border:1px solid transparent; border-radius:5px; padding:5px 7px; cursor:pointer;
    overflow-wrap:anywhere; }
  .lb-sea-side .lb-sea-link:hover,.lb-sea-entry:hover,.lb-sea-entry[aria-selected=true],
  .lb-sea-entry[data-active=true] { border-color:var(--lb-line-strong); background:var(--lb-accent-soft); }
  .lb-sea-entry span,.lb-sea-entry small { display:block; }
  .lb-sea-entry small { color:var(--lb-muted); }
  .lb-sea-side .lb-sea-subject { min-width:0; max-width:100%; height:auto; overflow-wrap:anywhere; white-space:normal; }
  .lb-sea-list-filters { display:flex; flex-wrap:wrap; gap:4px; margin-top:6px; }
  .lb-sea-list-filters select { min-width:0; max-width:100%; color:var(--lb-text); background:var(--lb-panel); border:1px solid var(--lb-line); border-radius:4px; padding:3px; font:inherit; }
  .lb-sea-check { display:flex; align-items:center; gap:5px; }
  .lb-sea-water { position:relative; min-width:0; min-height:0; background:#0d263b; isolation:isolate; }
  .lb-sea-water canvas { position:absolute; inset:0; display:block; width:100%; height:100%; touch-action:none; cursor:grab; }
  .lb-sea-water .lb-sea-atmosphere { pointer-events:none; }
  .lb-sea-quality { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .lb-sea-quality select { border:1px solid var(--lb-line); background:var(--lb-panel); color:var(--lb-text); padding:5px; border-radius:6px; font:inherit; }
  .lb-sea-water canvas:active { cursor:grabbing; }
  .lb-sea-water canvas:focus-visible { outline:2px solid #ade6ea; outline-offset:-3px; }
  .lb-sea-caption { position:absolute; top:12px; left:12px; pointer-events:none; max-width:calc(100% - 24px);
    display:grid; padding:8px 11px; gap:1px; color:#dcecf7; background:#091b2de8; border:1px solid #38687a; border-radius:5px; font-size:12px; }
  .lb-sea-caption strong { font-size:14px; }
  .lb-sea-caption span:empty { display:none; }
  .lb-sea-message { position:absolute; top:47%; left:50%; transform:translate(-50%, -50%); width:max-content;
    max-width:calc(100% - 32px); padding:12px 15px; background:#091b2d; color:#dcecf7; border:1px solid #38687a; border-radius:6px; }
  .lb-sea-message button { margin-left:8px; }
  .lb-sea-tide { padding:9px 12px; background:var(--lb-panel); border-top:1px solid var(--lb-line); }
  .lb-sea-tide-row { margin-top:5px; }
  .lb-sea-tide-row label { display:inline-flex; flex-wrap:wrap; gap:6px; align-items:center; font-size:12px; }
  .lb-sea-tide-row input[type=range] { accent-color:var(--lb-accent); min-width:92px; max-width:160px; }
  @container (max-width:1000px) {
    .lb-sea-layout { grid-template-columns:minmax(144px,175px) minmax(0,1fr) minmax(177px,222px); }
  }
  @container (max-width:740px) {
    .lb-sea-drawer-buttons { display:flex; }
    .lb-sea-layout { display:flex; flex-direction:column; overflow:visible; flex:1 0 auto; }
    .lb-sea-water { order:-1; min-height:clamp(330px,55vh,530px); }
    .lb-sea-side { display:none; max-height:330px; border:0; border-top:1px solid var(--lb-line); }
    .lb-sea-side[data-open=true] { display:block; }
  }
`
