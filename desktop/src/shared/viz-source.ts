/** Fenced ```fask-viz blocks inside answer Markdown: finding, stripping and keying them. */
import type { VizChange, VizState } from '../preload/personal'

export const VIZ_LANG = 'fask-viz'

export interface VizBlockSpan {
  /** Offset of the opening fence line. */
  start: number
  /** Offset right after the closing fence (its line break excluded), or the text end when unclosed. */
  end: number
  /** Body lines, with up to the opening fence's indent removed from each. */
  body: string
  closed: boolean
}

const OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/
const CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/** Line-based fence tracker. A ```fask-viz inside another fence (e.g. four backticks) is not a block. */
export function findVizBlocks(text: string): VizBlockSpan[] {
  const blocks: VizBlockSpan[] = []
  let fence: { char: string; len: number; indent: number; start: number; viz: boolean } | null =
    null
  let body: string[] = []
  let pos = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const lineEnd = nl === -1 ? text.length : nl
    const line = text.slice(pos, lineEnd).replace(/\r$/, '')
    if (!fence) {
      const m = OPEN.exec(line)
      if (m && !(m[2][0] === '`' && m[3].includes('`'))) {
        fence = {
          char: m[2][0],
          len: m[2].length,
          indent: m[1].length,
          start: pos,
          viz: m[2][0] === '`' && m[3].trim().split(/\s+/)[0] === VIZ_LANG
        }
        body = []
      }
    } else {
      const m = CLOSE.exec(line)
      if (m && m[1][0] === fence.char && m[1].length >= fence.len) {
        if (fence.viz)
          blocks.push({ start: fence.start, end: lineEnd, body: body.join('\n'), closed: true })
        fence = null
      } else {
        const strip = Math.min(fence.indent, /^ */.exec(line)![0].length)
        body.push(line.slice(strip))
      }
    }
    if (nl === -1) break
    pos = nl + 1
  }
  if (fence?.viz)
    blocks.push({ start: fence.start, end: text.length, body: body.join('\n'), closed: false })
  return blocks
}

/** The block's title when its JSON parses and has one, else ''. */
export function vizTitle(body: string): string {
  try {
    const value: unknown = JSON.parse(body)
    if (!value || typeof value !== 'object' || !('title' in value)) return ''
    return typeof value.title === 'string' ? value.title.slice(0, 80) : ''
  } catch {
    return ''
  }
}

export function hasViz(text: string): boolean {
  return text.includes(VIZ_LANG) && findVizBlocks(text).length > 0
}

/** Removes every block, or replaces each with `mark(title)`; then folds 3+ blank lines into 2. */
export function stripViz(text: string, mark?: (title: string) => string): string {
  if (!text.includes(VIZ_LANG)) return text
  const blocks = findVizBlocks(text)
  if (blocks.length === 0) return text
  let out = ''
  let last = 0
  for (const b of blocks) {
    out += text.slice(last, b.start) + (mark ? mark(vizTitle(b.body)) : '')
    last = b.end
  }
  return (out + text.slice(last)).replace(/\n(?:[ \t]*\n){3,}/g, '\n\n\n')
}

/** cyrb53 (seed 0): a fast 53-bit string hash. */
function cyrb53(str: string): number {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

/** Learner-state key of a block: cyrb53 of the trimmed body as 14 hex digits. */
export function vizKey(body: string): string {
  return cyrb53(body.trim()).toString(16).padStart(14, '0')
}
export const VIZ_KEY = /^[0-9a-f]{14}$/

/** Keys of the closed blocks, in order. */
export function vizKeys(text: string): string[] {
  if (!text.includes(VIZ_LANG)) return []
  return findVizBlocks(text)
    .filter((b) => b.closed)
    .map((b) => vizKey(b.body))
}

export const VIZ_ID = /^[a-z][a-zA-Z0-9_]{0,23}$/

const MAX_GEN = 1_000_000
const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
const isInt = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi
const STATE_KEYS: Record<string, true> = { gen: true, values: true, valuesAt: true, done: true, predicted: true }

export function validVizState(v: unknown): v is VizState {
  if (!isPlain(v) || !Object.keys(v).every((k) => Object.hasOwn(STATE_KEYS, k))) return false
  if (!isInt(v.gen, 0, MAX_GEN)) return false
  if ((v.values === undefined) !== (v.valuesAt === undefined)) return false
  if (v.valuesAt !== undefined && !isInt(v.valuesAt, 1, 8.64e15)) return false
  if (v.values !== undefined) {
    if (!isPlain(v.values)) return false
    const entries = Object.entries(v.values)
    if (entries.length > 8) return false
    for (const [key, value] of entries) {
      if (!VIZ_ID.test(key)) return false
      const ok =
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean' ||
        (typeof value === 'string' && value.length <= 40)
      if (!ok) return false
    }
  }
  if (v.done !== undefined) {
    if (!Array.isArray(v.done) || v.done.length > 6) return false
    if (!v.done.every((d) => isInt(d, 0, 5)) || new Set(v.done).size !== v.done.length) return false
  }
  return v.predicted === undefined || isInt(v.predicted, -1, 3)
}

export function validVizChange(v: unknown): v is VizChange {
  if (!isPlain(v)) return false
  const keys = Object.keys(v)
  if (keys.length !== 1) return false
  if (keys[0] === 'state') return validVizState(v.state)
  if (keys[0] !== 'reset' || !isPlain(v.reset)) return false
  const reset = v.reset
  return Object.keys(reset).length === 1 && isInt(reset.from, 0, MAX_GEN)
}

/** Drops empty `done` and undefined fields. */
function normalize(s: VizState): VizState {
  return {
    gen: s.gen,
    ...(s.values !== undefined ? { values: s.values, valuesAt: s.valuesAt } : {}),
    ...(s.done?.length ? { done: [...s.done].sort((a, b) => a - b) } : {}),
    ...(s.predicted !== undefined ? { predicted: s.predicted } : {})
  }
}

/** Server-side apply. Monotone in every field, so a replayed or reordered save never undoes newer state. */
export function applyVizChange(prev: VizState | undefined, change: VizChange): VizState {
  if ('reset' in change) {
    const gen = prev?.gen ?? 0
    // Only the first reset from a generation applies; a resend or a concurrent reset finds it moved on.
    return gen === change.reset.from ? { gen: gen + 1 } : (prev ?? { gen: 0 })
  }
  const next = change.state
  if (!prev || next.gen > prev.gen) return normalize(next)
  if (next.gen < prev.gen) return prev
  const newer = (next.valuesAt ?? -1) > (prev.valuesAt ?? -1)
  return normalize({
    gen: prev.gen,
    values: newer ? next.values : prev.values,
    valuesAt: newer ? next.valuesAt : prev.valuesAt,
    done: [...new Set([...(prev.done ?? []), ...(next.done ?? [])])],
    predicted: prev.predicted ?? next.predicted
  })
}
