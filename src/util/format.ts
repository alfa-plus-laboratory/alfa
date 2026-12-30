/** Numbers, durations and long text, short enough for one line of a screen or a report. */

export function firstLine(text: string, max = 100): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? ""
  return truncate(line.trim(), max)
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…"
}

export function compact(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** A model's window, the way its maker writes it: 32768 is 32k and 200000 is 200k */
export function windowSize(tokens: number): string {
  const step = tokens % 1000 !== 0 && tokens % 1024 === 0 ? 1024 : 1000, thousands = tokens / step
  if (thousands >= step) return `${Number((thousands / step).toFixed(1))}M`
  return step === 1024 ? `${thousands}k` : compact(tokens)
}

export function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  return `${minutes}m${Math.round((ms % 60_000) / 1000)}s`
}
