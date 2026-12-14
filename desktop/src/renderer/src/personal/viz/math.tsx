import { Fragment } from 'react'
import katex from 'katex'
import type { CompiledTemplate, Env } from './expr'

// KaTeX output per LaTeX string; values change in steps, so a small cache absorbs most renders.
const CACHE = new Map<string, string>()
const CACHE_MAX = 200

function renderMath(tex: string): string {
  let html = CACHE.get(tex)
  if (html === undefined) {
    // trust stays false: \href, \url and friends render as text.
    html = katex.renderToString(tex, { throwOnError: false, strict: 'ignore', output: 'html' })
    CACHE.set(tex, html)
    if (CACHE.size > CACHE_MAX) CACHE.delete(CACHE.keys().next().value!)
  }
  return html
}

/** A template as text with its $…$ pieces typeset. For HTML areas only; SVG labels use `plain`. */
export function TemplateText({
  template,
  env
}: {
  template: CompiledTemplate
  env: Env
}): React.JSX.Element {
  return (
    <>
      {template.segments.map((s, i) =>
        s.math ? (
          <span key={i} className="viz-math" dangerouslySetInnerHTML={{ __html: renderMath(s.render(env)) }} />
        ) : (
          <Fragment key={i}>{s.render(env)}</Fragment>
        )
      )}
    </>
  )
}
