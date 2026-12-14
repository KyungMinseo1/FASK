import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze()

/** Cuts at the start of every top-level mdast node; joining always yields the original. */
export function splitBlocks(text: string): string[] {
  const children = parser.parse(text).children
  if (children.length === 0) return [text]
  // Reference links and footnotes resolve across blocks; split rendering would break them.
  if (children.some((n) => n.type === 'definition' || n.type === 'footnoteDefinition'))
    return [text]
  const starts = children.map((n) => n.position?.start.offset ?? 0)
  starts[0] = 0
  return starts.map((start, i) => text.slice(start, starts[i + 1] ?? text.length))
}
