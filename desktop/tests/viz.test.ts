import test from 'node:test'
import assert from 'node:assert/strict'
import { PROMPTS } from '../src/main/prompts'
import {
  VIZ_KEY,
  findVizBlocks,
  hasViz,
  stripViz,
  vizKey,
  vizKeys,
  vizTitle
} from '../src/shared/viz-source'
import {
  VizExprError,
  compileExpr,
  compileTemplate,
  formatValue
} from '../src/renderer/src/personal/viz/expr'
import {
  VIEW_PARSERS,
  computeEnv,
  defaultValues,
  parseViz,
  type BarsView,
  type DiagramView,
  type PlotView,
  type VizSpec
} from '../src/renderer/src/personal/viz/spec'
import { barsGeometry, drawnCount, plotGeometry } from '../src/renderer/src/personal/viz/geometry'
import { layoutDiagram } from '../src/renderer/src/personal/viz/layout'

const names = (...n: string[]): Set<string> => new Set(n)
const parse = (spec: object): VizSpec => {
  const r = parseViz(JSON.stringify(spec))
  assert.ok(r.ok, r.ok ? '' : r.error)
  return r.spec
}
const failure = (spec: object | string): string => {
  const r = parseViz(typeof spec === 'string' ? spec : JSON.stringify(spec))
  assert.equal(r.ok, false)
  return r.ok ? '' : r.error
}
const slider = (id: string, min = 0, max = 10, value = 2, step = 1) => ({
  id,
  type: 'slider',
  label: id,
  min,
  max,
  step,
  value
})
const text = (t = '값 @{a*3}') => ({ type: 'text', text: t })

test('viz expressions evaluate with precedence, functions and strings', () => {
  const run = (s: string, env = {}) => compileExpr(s, names('a', 'x'))(env)
  assert.equal(run('2+3*4^2'), 50)
  assert.equal(run('-2^2'), -4)
  assert.equal(run("1<2 && 'a'=='a' ? 'y' : 'n'"), 'y')
  assert.equal(run('round(3.14159, 2)'), 3.14)
  assert.equal(run('clamp(12,0,10)'), 10)
  assert.equal(run("'n=' + 3"), 'n=3')
  assert.equal(compileExpr('a*x+1', names('a', 'x')).nodes, 5)
  assert.throws(() => compileExpr('b', names('a')), (e) => e instanceof VizExprError && e.message === '알 수 없는 이름: b')
  assert.throws(() => compileExpr('constructor', names('a')), VizExprError)
  assert.throws(() => compileExpr('clamp(1,2)', names()), /clamp의 인자 개수가 맞지 않습니다/)
  assert.throws(() => compileExpr('1+'.repeat(150) + '1', names()), VizExprError)
})

test('formatValue rounds to two decimals and marks non-finite values', () => {
  assert.equal(formatValue(3), '3')
  assert.equal(formatValue(2.5), '2.5')
  assert.equal(formatValue(1 / 3), '0.33')
  assert.equal(formatValue(-0.004), '0')
  assert.equal(formatValue(Infinity), '—')
  assert.equal(formatValue(true), 'true')
})

test('templates replace only @{…} and split math pieces', () => {
  const env = { a: 1.25, mode: 'tcp' }
  const ns = names('a', 'mode')
  const segs = (s: string) =>
    compileTemplate(s, ns).segments.map((x) => ({ math: x.math, text: x.render(env) }))
  assert.equal(compileTemplate('y = @{a*2}', ns).plain(env), 'y = 2.5')
  assert.equal(compileTemplate('집합 {1, 2}', ns).plain(env), '집합 {1, 2}')
  assert.deepEqual(segs('$\\frac{1}{2}$ = @{a}'), [
    { math: true, text: '\\frac{1}{2}' },
    { math: false, text: ' = 1.25' }
  ])
  assert.deepEqual(segs('$T=@{a}$'), [{ math: true, text: 'T=1.25' }])
  assert.deepEqual(segs('$m=@{mode}$'), [{ math: true, text: 'm=\\text{tcp}' }])
  assert.deepEqual(segs('가격 \\$5'), [{ math: false, text: '가격 $5' }])
  assert.throws(() => compileTemplate('@{a', ns), VizExprError)
  assert.throws(() => compileTemplate('@{}', ns), VizExprError)
})

test('parseViz isolates failures per view and keeps the version policy', () => {
  assert.match(failure('{"v":1,'), /JSON/)
  failure({ v: 1, title: 't' })
  failure({
    v: 1,
    title: 't',
    controls: [{ id: 's', type: 'steps', label: 's', count: 3, labels: ['a'] }],
    views: [text('x')]
  })
  assert.equal(failure({ v: 2, title: 't', views: [text('x')] }), '이 FASK 버전에서 열 수 없는 시각화입니다 (v2)')

  const mixed = parse({
    v: 1,
    title: 't',
    views: [
      { type: 'diagram', nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'zz' }] },
      text('ok')
    ]
  })
  assert.equal(mixed.views[0].type, 'invalid')
  assert.equal(mixed.views[1].type, 'text')
  assert.equal(parse({ v: 1, title: 't', views: [{ type: 'hologram' }] }).views[0].type, 'unsupported')

  const knob = parse({
    v: 1,
    title: 't',
    controls: [{ id: 'q', type: 'knob', value: 3 }],
    views: [text('@{q}')]
  })
  assert.equal(knob.warnings.length, 1)
  assert.equal(computeEnv(knob, defaultValues(knob)).q, 3)

  const drag = parse({
    v: 1,
    title: 't',
    controls: [slider('a')],
    views: [{ type: 'plot', x: [0, 1], y: [0, 1], points: [{ x: 'a*2', y: '1', drag: true }] }]
  })
  assert.equal(drag.views[0].type, 'invalid')

  const guide = parse({
    v: 1,
    title: 't',
    controls: [slider('a')],
    derived: { b: '1/0' },
    views: [text()],
    guide: [{ task: 'x', when: 'zz>1', explain: 'y' }, { task: 'x', when: 'a>1', explain: 'y' }]
  })
  assert.equal(guide.guide.length, 1)
  assert.equal(guide.warnings.length, 1)
  assert.equal(computeEnv(guide, defaultValues(guide)).b, Infinity)

  const heavy = { type: 'plot', x: [-1, 1], y: [-1, 1], functions: Array.from({ length: 4 }, () => ({ expr: Array(50).fill('x*a').join('+') })) }
  const one = parse({ v: 1, title: 't', controls: [slider('a')], views: [heavy] })
  assert.ok(one.cost >= 191_040, String(one.cost))
  assert.match(failure({ v: 1, title: 't', controls: [slider('a')], views: [heavy, heavy] }), /^시각화가 너무 복잡합니다/)
})

const EXAMPLE_CONTROLS: Record<string, object> = {
  a: { id: 'a', type: 'slider', label: 'a', min: 0, max: 10, step: 0.5, value: 2 },
  p: { id: 'p', type: 'slider', label: 'p', min: -5, max: 5, step: 0.1, value: 1 },
  n: { id: 'n', type: 'slider', label: 'n', min: 0, max: 8, step: 1, value: 4 },
  px: { id: 'px', type: 'slider', label: 'px', min: 0, max: 400, step: 1, value: 100 },
  s: { id: 's', type: 'steps', label: 's', count: 3 },
  mode: {
    id: 'mode',
    type: 'choice',
    label: 'mode',
    options: [
      { value: 'tcp', label: 'TCP' },
      { value: 'udp', label: 'UDP' }
    ],
    value: 'tcp'
  },
  on: { id: 'on', type: 'toggle', label: 'on', value: false },
  t: { id: 't', type: 'timer', label: 't', max: 10 }
}

/** The first balanced {…} of a line, skipping string contents. */
function firstObject(line: string): string {
  const start = line.indexOf('{')
  let depth = 0
  let inString = false
  for (let i = start; i < line.length; i++) {
    const c = line[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return line.slice(start, i + 1)
  }
  throw new Error(`unbalanced example: ${line}`)
}

function checkExample(piece: string, where: string): void {
  let spec: Record<string, unknown>
  if (piece.startsWith('{"v":')) spec = JSON.parse(piece)
  else {
    const example = JSON.parse(piece)
    const base = { v: 1, title: 't' }
    if (['slider', 'toggle', 'choice', 'steps', 'timer'].includes(example.type))
      spec = { ...base, controls: [example], views: [{ type: 'text', text: `@{${example.id}}` }] }
    else if (Object.hasOwn(VIEW_PARSERS, example.type)) spec = { ...base, views: [example] }
    else if ('task' in example) spec = { ...base, views: [text('x')], guide: [example] }
    else if ('question' in example) spec = { ...base, views: [text('x')], predict: example }
    else throw new Error(`${where}: unclassified example ${piece}`)
  }
  for (let round = 0; round <= 8; round++) {
    const r = parseViz(JSON.stringify(spec))
    assert.ok(r.ok, `${where}: ${r.ok ? '' : r.error}`)
    const problems = [
      ...r.spec.warnings,
      ...r.spec.views.flatMap((v) =>
        v.type === 'invalid' ? [v.error] : v.type === 'unsupported' ? [`unsupported ${v.name}`] : []
      )
    ]
    if (problems.length === 0) return
    const missing = problems.join('\n').match(/알 수 없는 이름: (\w+)/)?.[1]
    assert.ok(missing && EXAMPLE_CONTROLS[missing] && round < 8, `${where}: ${problems.join('; ')}`)
    spec = {
      ...spec,
      controls: [...((spec.controls as object[]) ?? []), EXAMPLE_CONTROLS[missing!]]
    }
  }
}

test('every fask-viz example in the prompts parses cleanly', () => {
  let checked = 0
  for (const language of ['ko', 'en'] as const)
    for (const [name, body] of Object.entries(PROMPTS[language])) {
      if (!name.startsWith('visualize')) continue
      body.split('\n').forEach((line, i) => {
        if (!line.includes('{"')) return
        const piece = firstObject(line)
        if (piece.startsWith('{"v":') && piece.includes('[...]')) return
        checkExample(piece, `${language}/${name}:${i + 1}`)
        checked++
      })
    }
  assert.ok(checked >= 22, String(checked))
})

test('geometry breaks asymptotes, spans bars from zero and counts empty views', () => {
  const spec = parse({
    v: 1,
    title: 't',
    controls: [slider('a')],
    views: [
      { type: 'plot', x: [-5, 5], y: [-5, 5], functions: [{ expr: '1/x' }] },
      { type: 'bars', items: [{ label: 'n', value: -3 }, { label: 'p', value: 5 }] },
      { type: 'text', text: 'x', show: 'false' },
      { type: 'text', text: ' ' }
    ]
  })
  const env = computeEnv(spec, defaultValues(spec))
  const path = plotGeometry(spec.views[0] as PlotView, env).paths[0].d
  assert.ok((path.match(/M/g) ?? []).length >= 2, path)
  const bars = barsGeometry(spec.views[1] as BarsView, env)
  assert.equal(bars.min, -3)
  assert.equal(bars.max, 5)
  assert.equal(drawnCount(spec.views[2], env), 0)
  assert.equal(drawnCount(spec.views[3], env), 0)
  assert.ok(drawnCount(spec.views[0], env) > 0)
})

test('flow diagrams place ranks in order and mark back edges', () => {
  const diagram = (edges: [string, string][]) =>
    parse({
      v: 1,
      title: 't',
      views: [
        {
          type: 'diagram',
          nodes: ['A', 'B', 'C'].map((id) => ({ id, label: id })),
          edges: edges.map(([from, to]) => ({ from, to }))
        }
      ]
    }).views[0] as DiagramView
  const flow = layoutDiagram(diagram([['A', 'B'], ['B', 'C'], ['A', 'C']]))
  const [a, b, c] = ['A', 'B', 'C'].map((id) => flow.nodes.get(id)!)
  assert.ok(a.x < b.x && b.x < c.x)
  for (const [p, q] of [[a, b], [b, c], [a, c]])
    assert.ok(Math.abs(p.x - q.x) >= (p.w + q.w) / 2 || Math.abs(p.y - q.y) >= (p.h + q.h) / 2)
  const loop = layoutDiagram(diagram([['A', 'B'], ['B', 'A']]))
  assert.deepEqual(loop.edges.map((e) => e.back), [false, true])
})

test('fask-viz blocks are found only at fence level and keyed by body', () => {
  const block = (body: string, indent = '') =>
    `${indent}\`\`\`fask-viz\n${body.split('\n').map((l) => indent + l).join('\n')}\n${indent}\`\`\``
  const body = '{"v":1,"title":"제목"}'
  const two = `앞\n\n${block(body)}\n\n중간\n\n${block('{"v":1,"title":"둘"}')}\n\n뒤`
  assert.equal(findVizBlocks(two).length, 2)
  assert.equal(stripViz(two), '앞\n\n\n중간\n\n\n뒤')
  assert.equal(stripViz(two, (t) => `[${t}]`), '앞\n\n[제목]\n\n중간\n\n[둘]\n\n뒤')
  const unclosed = `앞\n\n\`\`\`fask-viz\n{"v":1`
  assert.equal(stripViz(unclosed), '앞\n\n')
  assert.deepEqual(vizKeys(unclosed), [])
  const js = '```js\nconst a = 1\n```'
  assert.equal(stripViz(`${js}\n\n${block(body)}`), `${js}\n\n`)
  const nested = `\`\`\`\`md\n${block(body)}\n\`\`\`\``
  assert.equal(hasViz(nested), false)
  assert.equal(stripViz(nested), nested)
  assert.equal(vizKeys(block(body, '  '))[0], vizKey(body))
  assert.equal(vizTitle('{"title":'), '')
  assert.notEqual(vizKey(body), vizKey(body.replace('제목', '제몫')))
  assert.match(vizKey(body), VIZ_KEY)
  assert.ok(hasViz(two))
})
