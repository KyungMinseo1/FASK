/** Fenced ```fask-viz blocks inside answer Markdown: finding, stripping and keying them. */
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
