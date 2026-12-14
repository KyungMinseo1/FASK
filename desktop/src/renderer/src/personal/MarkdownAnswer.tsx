import { memo, useMemo, useRef } from 'react'
import CopyButton from './CopyButton'
import { Icon } from './ToolbarIcons'
import ReactMarkdown, { type ExtraProps, type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import 'katex/contrib/copy-tex'
import { useT } from '../../../shared/i18n/react'
import { previewSource } from './preview-source'
import { splitBlocks } from './markdown-blocks'
import { stripViz } from '../../../shared/viz-source'
import { VizBlock, VizHost, VizStreaming, type VizTurn } from './viz/VizBlock'

/** Models often emit \(..\) / \[..\]; remark-math only knows $..$ / $$..$$. Skip code spans/blocks. */
export function normalizeMath(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`)
            .replace(/\\\(([\s\S]+?)\\\)/g, (_, m) => `$${m.trim()}$`)
    )
    .join('')
}

type HastNode = {
  type: string
  tagName?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

/** rehype-katex turns `$$` blocks into `span.katex-display`; wrap each in a figure so it gets a copy button. */
function rehypeMathBlock(): (tree: HastNode) => void {
  const wrap = (node: HastNode): void => {
    node.children?.forEach((child, i, siblings) => {
      const className = child.properties?.className
      if (
        child.type === 'element' &&
        child.tagName === 'span' &&
        Array.isArray(className) &&
        className.includes('katex-display')
      ) {
        siblings[i] = {
          type: 'element',
          tagName: 'figure',
          properties: { className: ['markdown-math'] },
          children: [child]
        }
      } else wrap(child)
    })
  }
  return wrap
}

const KATEX: NonNullable<Options['rehypePlugins']>[number] = [
  rehypeKatex,
  { throwOnError: false, strict: 'ignore' }
]
const PREVIEW_REHYPE: Options['rehypePlugins'] = [KATEX]
export const FULL_REHYPE: Options['rehypePlugins'] = [KATEX, rehypeMathBlock]
export const REMARK: Options['remarkPlugins'] = [remarkGfm, remarkMath]

function CodeBlock({ children }: { children?: React.ReactNode }): React.JSX.Element {
  const t = useT()
  const ref = useRef<HTMLPreElement>(null)
  return (
    <div className="markdown-code">
      <CopyButton text={() => ref.current?.textContent ?? ''} label={t('코드 복사')} />
      <pre ref={ref}>{children}</pre>
    </div>
  )
}

/** A ```fask-viz fence becomes an interactive block; any other fence stays code. */
function Pre({ node, children }: React.ComponentProps<'pre'> & ExtraProps): React.JSX.Element {
  const code = node?.children[0]
  const className = code?.type === 'element' ? code.properties.className : undefined
  if (code?.type === 'element' && Array.isArray(className) && className.includes('language-fask-viz'))
    return <VizBlock source={code.children.map((c) => (c.type === 'text' ? c.value : '')).join('')} />
  return <CodeBlock>{children}</CodeBlock>
}

function MathBlock({ children }: { children?: React.ReactNode }): React.JSX.Element {
  const t = useT()
  const ref = useRef<HTMLElement>(null)
  return (
    <figure className="markdown-math" ref={ref}>
      <CopyButton
        text={() =>
          ref.current
            ?.querySelector('annotation[encoding="application/x-tex"]')
            ?.textContent?.trim() ?? ''
        }
        label={t('LaTeX 복사')}
      />
      {children}
    </figure>
  )
}

function ImageLabel({ alt }: { alt?: string }): React.JSX.Element {
  const t = useT()
  return (
    <span className="markdown-image-label">
      {t('[이미지: {{alt}}]', { alt: alt || t('외부 이미지') })}
    </span>
  )
}

function Table({ children }: { children?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="markdown-table">
      <table>{children}</table>
    </div>
  )
}

function Link({ href, children }: { href?: string; children?: React.ReactNode }): React.JSX.Element {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  )
}

function PreviewLink({ children }: { children?: React.ReactNode }): React.JSX.Element {
  return <span>{children}</span>
}

function PreviewTask({ checked }: { checked?: boolean }): React.JSX.Element {
  const t = useT()
  return (
    <span className="markdown-task" aria-label={checked ? t('완료') : t('미완료')}>
      <Icon name={checked ? 'boxChecked' : 'box'} size={14} />
    </span>
  )
}

export const FULL_COMPONENTS: Options['components'] = {
  a: Link,
  img: ImageLabel,
  table: Table,
  pre: Pre,
  figure: MathBlock
}
const PREVIEW_COMPONENTS: Options['components'] = {
  a: PreviewLink,
  img: ImageLabel,
  table: Table,
  input: PreviewTask
}

/** One top-level Markdown block; finished blocks keep their source, so they never re-render. */
const MarkdownBlock = memo(function MarkdownBlock({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK}
      rehypePlugins={FULL_REHYPE}
      skipHtml
      components={FULL_COMPONENTS}
    >
      {source}
    </ReactMarkdown>
  )
})

/** Render model output as text/Markdown, never executable HTML or remote image requests. */
function MarkdownAnswer({
  children,
  preview = false,
  streaming = false,
  turn
}: {
  children: string
  preview?: boolean
  /** The answer is still arriving: unfinished visualizations show as pending. */
  streaming?: boolean
  /** The stored turn this answer belongs to, for visualization state. */
  turn?: VizTurn
}): React.JSX.Element {
  const t = useT()
  const blocks = useMemo(
    () => (preview ? [] : splitBlocks(normalizeMath(children))),
    [children, preview]
  )
  const questionId = turn?.questionId
  const turnId = turn?.turnId
  const vizState = turn?.vizState
  const host = useMemo(
    () => (questionId && turnId ? { questionId, turnId, vizState } : undefined),
    [questionId, turnId, vizState]
  )
  if (preview)
    return (
      <div className="markdown-answer markdown-answer-preview">
        <ReactMarkdown
          remarkPlugins={REMARK}
          rehypePlugins={PREVIEW_REHYPE}
          skipHtml
          components={PREVIEW_COMPONENTS}
        >
          {normalizeMath(
            previewSource(
              stripViz(children, (title) =>
                t('[시각화: {{title}}]', { title: title || t('제목 없음') })
              )
            )
          )}
        </ReactMarkdown>
      </div>
    )
  return (
    <VizStreaming.Provider value={streaming}>
      <VizHost.Provider value={host}>
        <div className="markdown-answer">
          {blocks.map((block, i) => (
            <MarkdownBlock key={i} source={block} />
          ))}
        </div>
      </VizHost.Provider>
    </VizStreaming.Provider>
  )
}

export default memo(MarkdownAnswer)
