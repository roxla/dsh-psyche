export * from './engine.js'
export * from './file.js'

type Span = { fromMs: number; toMs: number }

export function intervalCoverage(items: readonly Span[]) {
  if (!Array.isArray(items) || !items.every(item => item && Number.isSafeInteger(item.fromMs) &&
    Number.isSafeInteger(item.toMs) && item.fromMs >= 0 && item.toMs > item.fromMs)) {
    throw new Error('ECOSYSTEM_VIDEO_INVALID_REQUEST')
  }
  const ranges: Span[] = []
  for (const { fromMs, toMs } of items.toSorted((a, b) => a.fromMs - b.fromMs)) {
    const last = ranges.at(-1)
    if (last && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs)
    else ranges.push({ fromMs, toMs })
  }
  return { ranges, durationMs: ranges.reduce((sum, range) => sum + range.toMs - range.fromMs, 0) }
}
