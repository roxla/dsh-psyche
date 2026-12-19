/** QQ account display mask used by the control panel and Provider diagnostics. */
export function maskQqId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (text === '') return null
  if (text.length <= 5) return '*'.repeat(text.length)
  return `${text.slice(0, 3)}****${text.slice(-2)}`
}
