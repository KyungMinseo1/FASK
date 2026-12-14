// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import ReactMarkdown from 'react-markdown'
import { afterEach, describe, expect, it } from 'vitest'
import type { KnowledgeApi } from '@desktop/preload/personal'
import { ApiContext } from '@desktop/renderer/src/personal/api'
import MarkdownAnswer, {
  FULL_COMPONENTS,
  FULL_REHYPE,
  REMARK,
  normalizeMath
} from '@desktop/renderer/src/personal/MarkdownAnswer'
import { splitBlocks } from '@desktop/renderer/src/personal/markdown-blocks'

const api = {} as KnowledgeApi

const FIXTURES = [
  '# 제목\n\n본문 문단입니다.\n\n## 둘째 제목\n문단',
  '세텍스 제목\n===\n\n둘째\n---\n\n끝',
  '> 인용 첫 문단\n>\n> 인용 둘째 문단\n\n바깥 문단',
  '- 항목\n  - 중첩 항목\n\n    ```js\n    const a = 1\n\n    const b = 2\n    ```\n- 다음 항목\n\n끝',
  '1. a\n\n2. b\n\n3. c\n\n문단',
  '| 가 | 나 |\n| --- | --- |\n| 1 | ~~2~~ |\n\n- [ ] 할 일\n- [x] 끝난 일',
  '$$\nx^2 + y^2\n$$\n\n문단 \\[a+b\\] 와 \\(c\\) 그리고 $d$',
  '```py\nprint(1)\n\nprint(2)\n```\n\n뒤 문단',
  '````md\n```fask-viz\n{"v":1}\n```\n````\n\n뒤',
  '문단 <b>굵게</b> <script>x</script>\n\n<div>블록 HTML</div>\n\n끝',
  '[링크](https://example.com) 와 ![그림](https://example.com/a.png)\n\n다음',
  '앞 문단\n\n```ts\nconst unfinished = 1\n',
  '앞 문단\n\n| 가 | 나 |\n| --- | --- |',
  '[참조 링크][r] 문단\n\n둘째 문단\n\n[r]: https://example.com',
  '1. 단계\n\n  ```bash\n  npm install\n    --save\n  ```\n\n끝'
]

/** Line-boundary prefixes of a fixture, including the whole text. */
function prefixes(text: string): string[] {
  const out: string[] = []
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) out.push(text.slice(0, i + 1))
  out.push(text)
  return out
}

/** Root-level whitespace text between blocks has no rendering; react-markdown emits it only when unsplit. */
function html(root: Element): string {
  const clone = root.cloneNode(true) as Element
  for (const node of [...clone.childNodes])
    if (node.nodeType === 3 && !node.textContent?.trim()) node.remove()
  return clone.innerHTML
}

function renderHtml(element: React.JSX.Element): string {
  const { container, unmount } = render(
    <ApiContext.Provider value={api}>{element}</ApiContext.Provider>
  )
  const out = html(container.querySelector('.markdown-answer')!)
  unmount()
  return out
}

afterEach(cleanup)

describe('block-split Markdown rendering', () => {
  it('matches unsplit rendering for every fixture prefix', () => {
    for (const fixture of FIXTURES)
      for (const s of prefixes(fixture)) {
        const split = renderHtml(<MarkdownAnswer>{s}</MarkdownAnswer>)
        const whole = renderHtml(
          <div className="markdown-answer">
            <ReactMarkdown
              remarkPlugins={REMARK}
              rehypePlugins={FULL_REHYPE}
              skipHtml
              components={FULL_COMPONENTS}
            >
              {normalizeMath(s)}
            </ReactMarkdown>
          </div>
        )
        expect(split, JSON.stringify(s)).toBe(whole)
      }
  })

  it('splits into top-level blocks that join back to the source', () => {
    for (const fixture of FIXTURES) expect(splitBlocks(fixture).join('')).toBe(fixture)
    expect(splitBlocks('a\n\nb\n\n- c')).toEqual(['a\n\n', 'b\n\n', '- c'])
    expect(splitBlocks(FIXTURES[13])).toEqual([FIXTURES[13]])
    expect(splitBlocks('> 하나\n>\n> 둘')).toHaveLength(1)
    expect(splitBlocks('')).toEqual([''])
  })
})
