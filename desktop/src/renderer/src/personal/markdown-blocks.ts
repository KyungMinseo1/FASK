import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze()

/** Cuts at the line start of every top-level mdast node; joining always yields the original. */
export function splitBlocks(text: string): string[] {
  const children = parser.parse(text).children
  if (children.length === 0) return [text]
  // Reference links and footnotes resolve across blocks; split rendering would break them.
  if (children.some((n) => n.type === 'definition' || n.type === 'footnoteDefinition'))
    return [text]
  // A node's offset skips its 1–3 space indent; cut at the line start so an indented fence keeps
  // the indent its body is measured against.
  const starts = children.map((n) => text.lastIndexOf('\n', (n.position?.start.offset ?? 0) - 1) + 1)
  starts[0] = 0
  return starts.map((start, i) => text.slice(start, starts[i + 1] ?? text.length))
}
