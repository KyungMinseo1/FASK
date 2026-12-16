import test from 'node:test'
import assert from 'node:assert/strict'
import { PROMPTS } from '../src/main/prompts'
import {
  VIZ_KEY,
  applyVizChange,
  findVizBlocks,
  hasViz,
  stripViz,
  validVizChange,
  validVizState,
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
  type SceneView,
  type VizSpec
} from '../src/renderer/src/personal/viz/spec'
import {
  barsGeometry,
  drawnCount,
  expandShapes,
  plotGeometry
} from '../src/renderer/src/personal/viz/geometry'
import { layoutDiagram } from '../src/renderer/src/personal/viz/layout'
import { reconcile, stamp, type LocalVizState } from '../src/renderer/src/personal/viz/state'
import { inspectViz, observables, runCheck } from '../src/renderer/src/personal/viz/inspect'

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

test('controls may use x, i, r, c, e and pi unless a view uses that name as its own variable', () => {
  const natural = parse({
    v: 1,
    title: 't',
    controls: [slider('c', 0, 10, 3), slider('e', 0, 10, 2), slider('r', 0, 10, 4)],
    derived: { y: 'c+e*r' },
    views: [text('@{y} @{pi > 3}')]
  })
  assert.equal(computeEnv(natural, defaultValues(natural)).y, 11)
  const views = (control: string, view: object) =>
    parse({ v: 1, title: 't', controls: [slider(control)], views: [view, text('@{' + control + '}')] }).views[0]
  const clash = views('r', { type: 'heatmap', rows: ['A'], cols: ['B'], value: 'r+c' })
  assert.equal(clash.type, 'invalid')
  assert.match(clash.type === 'invalid' ? clash.error : '', /행 번호 이름과 겹칩니다: r/)
  assert.equal(views('x', { type: 'plot', x: [-5, 5], y: [-5, 5], functions: [{ expr: 'x' }] }).type, 'invalid')
  assert.equal(views('x', { type: 'plot', x: [-5, 5], y: [-5, 5], points: [{ x: 'x', y: '0' }] }).type, 'plot')
  assert.equal(views('i', { type: 'cells', frames: [[1, 2]] }).type, 'cells')
  assert.equal(views('i', { type: 'cells', frames: [[1, 2]], on: 'i==0' }).type, 'invalid')
  assert.match(failure({ v: 1, title: 't', controls: [slider('sin')], views: [text()] }), /예약된 이름: sin/)
})

test('string concatenation cannot grow past a cap or throw while computing derived values', () => {
  const doubling = (from: string) => Array(100).fill(from).join('+')
  const spec = parse({
    v: 1,
    title: 't',
    derived: { d1: `'${'x'.repeat(296)}'`, d2: doubling('d1'), d3: doubling('d2'), d4: doubling('d3'), d5: doubling('d4') },
    views: [text('@{d5}')]
  })
  const env = computeEnv(spec, defaultValues(spec))
  assert.ok(typeof env.d5 === 'string' && env.d5.length <= 1000, String(String(env.d5).length))
})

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
  assert.equal(checked, 38)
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

test('scene, heatmap, timer and diagram layouts follow their limits', () => {
  const heat = (extra: object) =>
    parse({ v: 1, title: 't', controls: [slider('a')], views: [{ type: 'heatmap', rows: ['A'], cols: ['x'], ...extra }] })
  assert.equal(heat({ data: [[1]], value: 'r+c' }).views[0].type, 'invalid')
  assert.equal(heat({ value: 'r+c' }).views[0].type, 'heatmap')

  const scene = parse({
    v: 1,
    title: 't',
    controls: [slider('n', 0, 8, 3), slider('px', 0, 400, 100)],
    views: [
      { type: 'scene', w: 400, h: 200, shapes: [{ shape: 'rect', x: '20+k*50', y: 80, w: 40, h: 40, repeat: 'n' }] },
      { type: 'scene', w: 400, h: 200, shapes: [{ shape: 'circle', x: 'px', y: 50, r: 10, repeat: 'n', drag: true }] }
    ]
  })
  const env = computeEnv(scene, defaultValues(scene))
  assert.equal(expandShapes(scene.views[0] as SceneView, env).shapes.length, 3)
  assert.equal(scene.views[1].type, 'invalid')

  assert.match(
    failure({ v: 1, title: 't', controls: [{ id: 't', type: 'timer', label: 't', max: 0 }], views: [text('x')] }),
    /controls\[0\]\.max/
  )

  const big = parse({
    v: 1,
    title: 't',
    controls: [slider('a')],
    views: [
      {
        type: 'heatmap',
        rows: Array.from({ length: 16 }, (_, i) => `r${i}`),
        cols: Array.from({ length: 16 }, (_, i) => `c${i}`),
        value: Array(50).fill('r*a').join('+')
      }
    ]
  })
  assert.ok(big.cost >= 50_944, String(big.cost))

  const diagram = (layout: string, nodes: object[]) =>
    parse({ v: 1, title: 't', views: [{ type: 'diagram', layout, nodes, edges: [] }] }).views[0]
  const cycle = layoutDiagram(
    diagram('cycle', ['a', 'b', 'c', 'd'].map((id) => ({ id, label: id }))) as DiagramView
  )
  const boxes = [...cycle.nodes.values()]
  const cx = boxes.reduce((s, b) => s + b.x, 0) / boxes.length
  const cy = boxes.reduce((s, b) => s + b.y, 0) / boxes.length
  const radii = boxes.map((b) => Math.hypot(b.x - cx, b.y - cy))
  for (const r of radii) assert.ok(Math.abs(r - radii[0]) < 1e-6, String(radii))
  const grid = layoutDiagram(
    diagram('grid', [
      { id: 'a', label: 'A', at: [0, 0] },
      { id: 'b', label: 'B', at: [1, 0] }
    ]) as DiagramView
  )
  assert.ok(grid.nodes.get('b')!.x > grid.nodes.get('a')!.x)
  assert.equal(
    diagram('grid', [
      { id: 'a', label: 'A', at: [0, 0] },
      { id: 'b', label: 'B', at: [0, 0] }
    ]).type,
    'invalid'
  )
})

test('applyVizChange merges monotonically and applies each reset once', () => {
  let s = applyVizChange(
    { gen: 0, done: [0], predicted: 1, values: { a: 1 }, valuesAt: 100 },
    { state: { gen: 0, done: [2], predicted: 0, values: { a: 5 }, valuesAt: 200 } }
  )
  assert.deepEqual(s, { gen: 0, values: { a: 5 }, valuesAt: 200, done: [0, 2], predicted: 1 })
  s = applyVizChange(s, { state: { gen: 0, values: { a: 1 }, valuesAt: 100 } })
  assert.deepEqual(s.values, { a: 5 })
  let r = applyVizChange({ gen: 0, done: [0, 1] }, { reset: { from: 0 } })
  assert.deepEqual(r, { gen: 1 })
  assert.deepEqual(applyVizChange(r, { state: { gen: 0, done: [0, 1] } }), { gen: 1 })
  assert.deepEqual(applyVizChange(r, { reset: { from: 0 } }), { gen: 1 })
  r = applyVizChange(applyVizChange({ gen: 1 }, { reset: { from: 1 } }), { reset: { from: 1 } })
  assert.deepEqual(r, { gen: 2 })
  assert.deepEqual(applyVizChange(undefined, { reset: { from: 0 } }), { gen: 1 })
  assert.deepEqual(applyVizChange({ gen: 3 }, { state: { gen: 5, done: [1] } }), { gen: 5, done: [1] })
})

test('reconcile adopts newer values, unions tasks and yields to a newer generation', () => {
  const spec = parse({
    v: 1,
    title: 't',
    controls: [slider('a')],
    views: [text()],
    guide: [
      { task: 'x', when: 'a>8', explain: 'y' },
      { task: 'x', when: 'a>9', explain: 'y' }
    ]
  })
  const local: LocalVizState = { gen: 0, done: [1], values: { a: 9 }, valuesAt: 300, knownAt: 0 }
  const merged = reconcile(spec, local, { gen: 0, done: [0], values: { a: 3 }, valuesAt: 200 })
  assert.deepEqual(merged.done, [0, 1])
  assert.equal(merged.values.a, 9)
  assert.equal(merged.knownAt, 200)
  const reset = reconcile(spec, local, { gen: 1 })
  assert.deepEqual([reset.gen, reset.values.a, reset.done], [1, 2, []])
  const ahead = { ...local, gen: 1 }
  assert.equal(reconcile(spec, ahead, { gen: 0 }), ahead)
  const skewed = { ...local, knownAt: Date.now() + 60000 }
  assert.ok(stamp(skewed) > skewed.knownAt)
})

test('viz state and change validation rejects malformed saves', () => {
  assert.ok(validVizState({ gen: 0, values: { a: 1, b: true, c: 'x' }, valuesAt: 5, done: [0, 5], predicted: -1 }))
  assert.ok(validVizChange({ state: { gen: 2 } }))
  assert.ok(validVizChange({ reset: { from: 0 } }))
  for (const bad of [
    { values: { a: 1 }, valuesAt: 1 },
    { gen: 0, resets: ['r'] },
    { gen: 0, values: { a: 1 } },
    { gen: 0, values: Object.fromEntries('abcdefghi'.split('').map((k) => [k, 1])), valuesAt: 1 },
    { gen: 0, values: { a: NaN }, valuesAt: 1 },
    { gen: 0, done: [1, 1] },
    { gen: 0, done: [6] },
    { gen: 0, predicted: 4 }
  ])
    assert.equal(validVizState(bad), false, JSON.stringify(bad))
  for (const bad of [
    { state: { gen: 0 }, reset: { from: 0 } },
    { reset: { from: -1 } },
    { reset: { from: 1, x: 1 } },
    { reset: 'r1' }
  ])
    assert.equal(validVizChange(bad), false, JSON.stringify(bad))
})

test('inspectViz finds dead, empty and broken settings, and keeps the trace bounded', () => {
  const live = inspectViz(parse({ v: 1, title: 't', controls: [slider('a', 0, 10, 2)], views: [text()] }), 12000)
  assert.ok(live.renderable && live.responsive)
  const traceText = JSON.stringify(live.trace)
  assert.ok(traceText.includes('값 0') && traceText.includes('값 30'), traceText)

  const unused = inspectViz(
    parse({ v: 1, title: 't', controls: [slider('a'), slider('b')], views: [text()] }),
    12000
  )
  assert.deepEqual([unused.deadControls, unused.internalOnly], [['b'], []])
  const internal = inspectViz(
    parse({ v: 1, title: 't', controls: [slider('a'), slider('b')], derived: { u: 'b*2' }, views: [text()] }),
    12000
  )
  assert.deepEqual([internal.deadControls, internal.internalOnly], [['b'], ['b']])
  const highlight = inspectViz(
    parse({
      v: 1,
      title: 't',
      controls: [{ id: 's', type: 'steps', label: '단계', count: 2 }],
      views: [{ type: 'table', columns: ['단계'], rows: [{ cells: ['하나'], on: 's==0' }, { cells: ['둘'], on: 's==1' }] }]
    }),
    12000
  )
  assert.deepEqual(highlight.deadControls, [])
  const highlighted = highlight.trace.map((t) => (t.views[0] as { on: number[] }).on)
  assert.deepEqual([highlighted[0], highlighted.at(-1)], [[0], [1]])

  const plot = (extra: object) => ({ type: 'plot', x: [-5, 5], y: [-5, 5], ...extra })
  assert.equal(inspectViz(parse({ v: 1, title: 't', views: [plot({ functions: [{ expr: '1/0' }] })] }), 12000).renderable, false)
  assert.equal(inspectViz(parse({ v: 1, title: 't', views: [plot({ points: [{ x: '100', y: '0' }] })] }), 12000).renderable, false)
  const alternatives = parse({
    v: 1,
    title: 't',
    controls: [{ id: 'mode', type: 'choice', label: 'm', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], value: 'a' }],
    views: [text('A @{mode}'), { ...text('B'), show: "mode=='b'" }]
  })
  assert.equal(inspectViz(alternatives, 12000).renderable, true)
  assert.equal(inspectViz(parse({ v: 1, title: 't', views: [{ ...text('A'), show: 'false' }] }), 12000).renderable, false)

  const combo = inspectViz(
    parse({
      v: 1,
      title: 't',
      controls: [slider('a', 0, 10, 0, 5), slider('b', 0, 10, 5, 5)],
      views: [{ type: 'plot', x: [-1, 11], y: [-20, 20], points: [{ x: 'a', y: '10/(a-b+(a==0||b==5?100:0))' }] }]
    }),
    12000
  )
  assert.equal(combo.emptySettings, 1)
  assert.equal(combo.renderable, true)

  const big = parse({
    v: 1,
    title: 't',
    controls: ['a', 'b', 'c2', 'd', 'f', 'g', 'h', 'j'].map((id) => slider(id)),
    views: [
      { type: 'plot', x: [-5, 5], y: [-50, 50], functions: [{ expr: 'a*x+b' }, { expr: 'c2*x^2' }, { expr: 'd*x' }, { expr: 'f' }] },
      { type: 'bars', items: ['a', 'b', 'c2', 'd', 'f', 'g', 'h', 'j'].map((id) => ({ label: id, value: id })) },
      { type: 'table', columns: ['k', 'v'], rows: ['g', 'h', 'j'].map((id) => ({ cells: [id, `@{${id}}`] })) },
      text('@{a+b+c2+d+f+g+h+j}')
    ]
  })
  for (const limit of [12000, 6000]) assert.ok(JSON.stringify(inspectViz(big, limit).trace).length <= limit, String(limit))
})

test('observables and programmatic checks read what the learner sees', () => {
  const pendulum = parse({
    v: 1,
    title: 't',
    controls: [{ id: 'len', type: 'slider', label: '길이 L', unit: 'm', min: 0.5, max: 2, step: 0.5, value: 1 }],
    views: [
      { type: 'text', text: '주기: @{2*pi*sqrt(len/9.81)}' },
      { type: 'bars', items: [{ label: '용량', value: 'len*2' }] }
    ]
  })
  const seen = observables(pendulum, computeEnv(pendulum, defaultValues(pendulum)))
  assert.ok(Math.abs(seen.find((o) => o.label === '주기')!.value - 2.006) < 0.01, JSON.stringify(seen))
  assert.ok(seen.some((o) => o.label === '용량'))
  const monotone = { kind: 'monotone', control: '길이|L\\b', output: '주기', direction: 'up' } as const
  assert.equal(runCheck(pendulum, monotone), 'pass')
  assert.equal(runCheck(pendulum, { ...monotone, direction: 'down' }), 'fail')
  assert.equal(runCheck(pendulum, { ...monotone, control: '질량' }), 'unmapped')
  assert.equal(
    runCheck(pendulum, { kind: 'value', control: '길이|L\\b', at: 1, output: '주기', expect: 2.006, tol: 0.05 }),
    'pass'
  )
  const formula = parse({
    v: 1,
    title: 't',
    controls: [{ id: 'l', type: 'slider', label: '진자의 길이', min: 0.5, max: 2, step: 0.5, value: 1 }],
    views: [{ type: 'text', text: '현재 주기: $T=2\\pi\\sqrt{L/g}=@{2*pi*sqrt(l/9.81)}$초' }]
  })
  const read = observables(formula, computeEnv(formula, defaultValues(formula)))
  assert.ok(Math.abs(read.find((o) => /T\b/.test(o.label))!.value - 2.01) < 0.01, JSON.stringify(read))
  assert.equal(runCheck(formula, { kind: 'monotone', control: '길이', output: '주기|T\\b', direction: 'up' }), 'pass')

  const sorting = (last: number[]) =>
    parse({
      v: 1,
      title: 't',
      controls: [{ id: 's', type: 'steps', label: '단계', count: 3 }],
      views: [{ type: 'cells', frames: [[3, 1, 2], [1, 3, 2], last], frame: 's' }]
    })
  assert.equal(runCheck(sorting([1, 2, 3]), { kind: 'final-sorted' }), 'pass')
  assert.equal(runCheck(sorting([2, 1, 3]), { kind: 'final-sorted' }), 'fail')
  assert.equal(runCheck(sorting([2, 1, 3, 7, 5]), { kind: 'final-partitioned' }), 'pass')
  assert.equal(runCheck(sorting([3, 1, 2]), { kind: 'final-partitioned' }), 'fail')

  const handshake = (labels: string[]) =>
    parse({ v: 1, title: 't', controls: [{ id: 's', type: 'steps', label: '단계', count: 3, labels }], views: [text('@{s}')] })
  const order = { kind: 'order', terms: ['^SYN$|SYN(?![-/ ]?ACK)', 'SYN[-/ ]?ACK', '^ACK|[^N-]ACK'] } as const
  assert.equal(runCheck(handshake(['SYN', 'SYN-ACK', 'ACK']), { ...order, terms: [...order.terms] }), 'pass')
  assert.equal(runCheck(handshake(['SYN', 'ACK', 'SYN-ACK']), { ...order, terms: [...order.terms] }), 'fail')
})
