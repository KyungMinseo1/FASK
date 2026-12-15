// Automatic render inspection for the fask-viz benchmark: what a learner would see at the defaults,
// at single-control sweeps and at a few combinations. Uses the same geometry the views draw. No React.
import { formatValue, num, truthy, type Env, type VizValue } from './expr'
import {
  barsGeometry,
  cellsGeometry,
  diagramState,
  drawnCount,
  expandShapes,
  heatmapGeometry,
  plotGeometry,
  tableRows,
  timelineState,
  viewVisible
} from './geometry'
import {
  computeEnv,
  defaultValues,
  type ParsedView,
  type SliderControl,
  type VizControl,
  type VizSpec
} from './spec'
import { snapSlider } from './state'

export interface VizInspection {
  /** Per view at the default values: elements drawn inside the view frame. */
  views: { type: string; drawn: number }[]
  /** At the default values some view is shown, and every shown view draws an in-frame element. */
  renderable: boolean
  /** Settings (of all tried) where some view that `show` allows draws nothing in frame. */
  emptySettings: number
  /** Controls whose movement changes nothing the learner sees (views, guide completion). */
  deadControls: string[]
  /** Subset of deadControls that still change a derived value nobody displays. */
  internalOnly: string[]
  responsive: boolean
  /** Exceptions caught while computing geometry over all settings (single-control sweeps and combinations). */
  errors: number
  /** Compact record of what the learner would see at each setting, for the judges. */
  trace: { setting: string; views: unknown[]; guide: boolean[] }[]
}

type Movable = Exclude<VizControl, { type: 'hidden' }>
interface Setting {
  kind: 'default' | 'single' | 'combo'
  /** Control the single sweep moves. */
  control?: string
  label: string
  values: Record<string, VizValue>
}

/** Candidate values of one control for a sweep. */
function candidates(c: Movable, fallback: VizValue): VizValue[] {
  switch (c.type) {
    case 'slider':
      return [...new Set([c.min, snapSlider(c, (c.min + c.max) / 2), c.max])]
    case 'toggle':
      return [!fallback]
    case 'choice':
      return c.options.map((o) => o.value)
    case 'steps': {
      if (c.count <= 10) return Array.from({ length: c.count }, (_, i) => i)
      return [...new Set(Array.from({ length: 10 }, (_, i) => Math.round((i * (c.count - 1)) / 9)))]
    }
    case 'timer':
      return [0, c.max / 2, c.max]
  }
}

/** Deterministic PRNG for combination sampling. */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const round = (v: number): number => Math.round(v * 100) / 100
const roundJson = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) => (typeof v === 'number' ? (Number.isFinite(v) ? round(v) : null) : v))
const sameValues = (a: Record<string, VizValue>, b: Record<string, VizValue>): boolean =>
  Object.keys(a).every((k) => a[k] === b[k])

function settingsOf(spec: VizSpec): Setting[] {
  const defaults = defaultValues(spec)
  const movable = spec.controls.filter((c): c is Movable => c.type !== 'hidden')
  const pool = movable.map((c) => ({ c, values: candidates(c, defaults[c.id]) }))
  const out: Setting[] = [{ kind: 'default', label: '기본', values: defaults }]
  const seen = (values: Record<string, VizValue>): boolean => out.some((s) => sameValues(s.values, values))
  for (const { c, values } of pool)
    for (const v of values) {
      const next = { ...defaults, [c.id]: v }
      if (!seen(next))
        out.push({ kind: 'single', control: c.id, label: `${c.label}=${formatValue(v)}`, values: next })
    }
  if (pool.length >= 2) {
    const combo = (picks: VizValue[]): void => {
      const values = { ...defaults }
      pool.forEach(({ c }, i) => (values[c.id] = picks[i]))
      if (seen(values)) return
      const label = pool.map(({ c }, i) => `${c.label}=${formatValue(picks[i])}`).join(', ')
      out.push({ kind: 'combo', label: `조합: ${label}`, values })
    }
    const total = pool.reduce((n, p) => n * p.values.length, 1)
    if (total <= 16) {
      const walk = (i: number, picks: VizValue[]): void => {
        if (i === pool.length) return combo(picks)
        for (const v of pool[i].values) walk(i + 1, [...picks, v])
      }
      walk(0, [])
    } else {
      const random = mulberry32(1)
      const start = out.length
      for (let draw = 0; draw < 200 && out.length - start < 8; draw++)
        combo(pool.map((p) => p.values[Math.floor(random() * p.values.length)]))
    }
  }
  return out
}

/** What a judge needs to see of one view; null while `show` hides it. */
function summary(view: ParsedView, env: Env, onError: () => void): unknown {
  if (!viewVisible(view, env, onError)) return null
  switch (view.type) {
    case 'invalid':
      return { type: 'invalid', error: view.error }
    case 'unsupported':
      return { type: 'unsupported', name: view.name }
    case 'plot': {
      const [x0, x1] = view.x
      const local: Env = { ...env }
      const sample = (fn: (e: Env) => VizValue): (number | null)[] =>
        [0, 1, 2, 3, 4, 5].map((k) => {
          local.x = x0 + ((x1 - x0) * k) / 5
          try {
            const y = num(fn(local))
            return Number.isFinite(y) ? y : null
          } catch {
            onError()
            return null
          }
        })
      const value = (fn: (e: Env) => number): number | null => {
        try {
          const v = fn(env)
          return Number.isFinite(v) ? v : null
        } catch {
          onError()
          return null
        }
      }
      return {
        type: 'plot',
        functions: view.functions.map((f) => ({ label: f.label, y: sample(f.expr) })),
        points: view.points.map((p) => [value(p.x), value(p.y)]),
        segments: view.segments.map((s) => [...s.from, ...s.to].map(value))
      }
    }
    case 'cells': {
      const g = cellsGeometry(view, env, onError)
      return {
        type: 'cells',
        frame: g.frame,
        cells: g.cells.map((c) => c.text),
        on: g.cells.flatMap((c, i) => (c.on ? [i] : [])),
        pointers: g.pointers
      }
    }
    case 'bars': {
      const items = barsGeometry(view, env, onError).items
      return {
        type: 'bars',
        items: items.map((it) => [it.label, it.value]),
        on: items.flatMap((it, i) => (it.on ? [i] : []))
      }
    }
    case 'diagram': {
      const s = diagramState(view, env, onError)
      return {
        type: 'diagram',
        nodes: s.nodes.filter((n) => n.visible).map((n) => n.label),
        on: s.nodes.filter((n) => n.visible && n.on).map((n) => n.label),
        edgesOn: s.edges
          .filter((e) => e.visible && e.on)
          .map((e) => `${view.edges[e.index].from}→${view.edges[e.index].to}`)
      }
    }
    case 'table': {
      const rows = tableRows(view, env, onError)
      return { type: 'table', rows: rows.map((r) => r.cells), on: rows.flatMap((r, i) => (r.on ? [i] : [])) }
    }
    case 'text':
      return { type: 'text', text: view.text.plain(env) }
    case 'timeline':
      return { type: 'timeline', on: timelineState(view, env, onError).filter((e) => e.on).map((e) => e.label) }
    case 'heatmap': {
      const g = heatmapGeometry(view, env, onError)
      return {
        type: 'heatmap',
        values: view.rows.map((_, r) => g.cells.filter((c) => c.r === r).map((c) => c.value)),
        on: g.cells.filter((c) => c.on).map((c) => [c.r, c.c])
      }
    }
    case 'scene':
      return {
        type: 'scene',
        shapes: expandShapes(view, env, onError)
          .shapes.slice(0, 20)
          .map((s) => {
            const { key: _key, index: _index, box: _box, tone: _tone, width: _width, dash: _dash, ...rest } = s
            return rest
          })
      }
  }
}

/** Geometry the view draws, for comparing what the learner sees between settings. */
function signature(view: ParsedView, env: Env, onError: () => void): unknown {
  if (!viewVisible(view, env, onError)) return 'hidden'
  switch (view.type) {
    case 'plot':
      return plotGeometry(view, env, onError)
    default:
      return summary(view, env, onError)
  }
}

function shrink(trace: VizInspection['trace'], kinds: Setting['kind'][], controls: (string | undefined)[], limit: number): VizInspection['trace'] {
  const items = trace.map((t, i) => ({ t, kind: kinds[i], control: controls[i] }))
  const size = (): number => JSON.stringify(items.map((x) => x.t)).length
  while (size() > limit) {
    const combo = items.map((x) => x.kind).lastIndexOf('combo')
    if (combo !== -1) {
      items.splice(combo, 1)
      continue
    }
    // Thin single sweeps evenly: drop from the control that still has the most, at its middle.
    const counts = new Map<string, number[]>()
    items.forEach((x, i) => {
      if (x.kind === 'single') counts.set(x.control!, [...(counts.get(x.control!) ?? []), i])
    })
    if (counts.size === 0) break
    const most = [...counts.values()].reduce((a, b) => (b.length > a.length ? b : a))
    items.splice(most[Math.floor(most.length / 2)], 1)
  }
  return items.map((x) => x.t)
}

export function inspectViz(spec: VizSpec, traceChars: number): VizInspection {
  let errors = 0
  const onError = (): void => {
    errors++
  }
  const settings = settingsOf(spec)
  const results = settings.map((s) => {
    const env = computeEnv(spec, s.values)
    const guide = spec.guide.map((g) => {
      try {
        return truthy(g.when(env))
      } catch {
        onError()
        return false
      }
    })
    return {
      env,
      guide,
      seen: roundJson({ views: spec.views.map((v) => signature(v, env, onError)), guide }),
      derived: roundJson(spec.derived.map((d) => env[d.name])),
      empty: spec.views.some((v) => viewVisible(v, env, onError) && drawnCount(v, env, onError) === 0),
      trace: { setting: s.label, views: spec.views.map((v) => summary(v, env, onError)), guide }
    }
  })
  const base = results[0]
  const views = spec.views.map((v) => ({
    type: v.type === 'unsupported' ? v.name : v.type,
    drawn: drawnCount(v, base.env, onError)
  }))
  // A view hidden by `show` at the defaults (e.g. the other option's diagram) is not a defect.
  const shown = spec.views.map((v) => viewVisible(v, base.env, onError))
  const deadControls: string[] = []
  const internalOnly: string[] = []
  for (const c of spec.controls) {
    if (c.type === 'hidden') continue
    const sweep = results.filter((_, i) => settings[i].control === c.id)
    if (sweep.some((r) => r.seen !== base.seen)) continue
    deadControls.push(c.id)
    if (sweep.some((r) => r.derived !== base.derived)) internalOnly.push(c.id)
  }
  const trace = shrink(
    results.map((r) => r.trace),
    settings.map((s) => s.kind),
    settings.map((s) => s.control),
    traceChars
  )
  return {
    views,
    renderable: shown.some(Boolean) && views.every((v, i) => !shown[i] || v.drawn > 0),
    emptySettings: results.filter((r) => r.empty).length,
    deadControls,
    internalOnly,
    responsive: deadControls.length === 0,
    errors,
    trace
  }
}

const NUMBER = /-?\d+(?:\.\d+)?/
const LABELED = /([^\d\-:=]{1,20})[:=]\s*(-?\d+(?:\.\d+)?)/g

/**
 * A formula reads as its left side equal to its final value: `T=2\pi\sqrt{L/g}=2.01` → `T=2.01`.
 * Read as written, the `2` of `2\pi` would pass for the value of T.
 */
function readableMath(latex: string): string {
  const parts = latex.split('=')
  if (parts.length < 2) return latex
  const lhs = parts[0].replace(/\\[a-zA-Z]+/g, '').replace(/[{}\\^_]/g, '').trim()
  return ` ${lhs}=${parts.at(-1)!.trim()} `
}

/** Labeled numbers a learner can read at `env` (for programmatic checks). */
export function observables(spec: VizSpec, env: Env): { label: string; value: number }[] {
  const out: { label: string; value: number }[] = []
  const ignore = (): void => {}
  const labeled = (text: string): void => {
    for (const m of text.matchAll(LABELED)) out.push({ label: m[1].trim(), value: Number(m[2]) })
  }
  for (const view of spec.views) {
    if (!viewVisible(view, env, ignore)) continue
    switch (view.type) {
      case 'bars':
        for (const it of barsGeometry(view, env, ignore).items)
          if (it.value !== null) out.push({ label: it.label, value: it.value })
        break
      case 'table':
        for (const row of tableRows(view, env, ignore)) {
          const m = NUMBER.exec(row.cells.slice(1).join(' '))
          if (m) out.push({ label: row.cells[0], value: Number(m[0]) })
        }
        break
      case 'text':
        labeled(view.text.segments.map((s) => (s.math ? readableMath(s.render(env)) : s.render(env))).join(''))
        break
      case 'cells':
        for (const cell of cellsGeometry(view, env, ignore).cells) labeled(cell.text)
        break
      case 'plot':
        for (const p of view.points) {
          if (!p.label) continue
          const y = p.y(env)
          if (Number.isFinite(y)) out.push({ label: p.label.plain(env), value: y })
        }
        break
      case 'heatmap':
        for (const c of heatmapGeometry(view, env, ignore).cells)
          if (c.value !== null) out.push({ label: `${view.rows[c.r]}${view.cols[c.c]}`, value: c.value })
        break
    }
  }
  return out
}

export type VizCheck =
  | { kind: 'monotone'; control: string; output: string; direction: 'up' | 'down' }
  | { kind: 'value'; control: string; at: number; output: string; expect: number; tol: number }
  | { kind: 'final-sorted' }
  | { kind: 'final-partitioned' }
  | { kind: 'order'; terms: string[] }
export type CheckResult = 'pass' | 'fail' | 'unmapped'

/** Programmatic check of a spec against a dataset item's expectation. */
export function runCheck(spec: VizSpec, check: VizCheck): CheckResult {
  const defaults = defaultValues(spec)
  const read = (values: Record<string, VizValue>, output: RegExp): number | undefined =>
    observables(spec, computeEnv(spec, values)).find((o) => output.test(o.label))?.value
  const slider = (pattern: string): SliderControl | undefined => {
    const re = new RegExp(pattern, 'i')
    return spec.controls.find(
      (c): c is SliderControl =>
        c.type === 'slider' && [c.label, c.unit ?? '', c.id].some((s) => re.test(s))
    )
  }
  switch (check.kind) {
    case 'monotone': {
      const c = slider(check.control)
      if (!c) return 'unmapped'
      const output = new RegExp(check.output, 'i')
      const series = candidates(c, defaults[c.id]).map((v) => read({ ...defaults, [c.id]: v }, output))
      if (series.some((v) => v === undefined)) return 'unmapped'
      const ys = series as number[]
      const sign = check.direction === 'up' ? 1 : -1
      const steps = ys.slice(1).map((y, i) => sign * (y - ys[i]))
      return steps.every((d) => d >= 0) && steps.some((d) => d > 0) ? 'pass' : 'fail'
    }
    case 'value': {
      const c = slider(check.control)
      if (!c || check.at < c.min || check.at > c.max) return 'unmapped'
      const v = read({ ...defaults, [c.id]: snapSlider(c, check.at) }, new RegExp(check.output, 'i'))
      if (v === undefined) return 'unmapped'
      return Math.abs(v - check.expect) <= check.tol * Math.abs(check.expect) ? 'pass' : 'fail'
    }
    case 'final-sorted':
    case 'final-partitioned': {
      const nums = finalCells(spec, defaults)
      if (!nums) return 'unmapped'
      if (!nums.length || nums.some((n) => !Number.isFinite(n))) return 'fail'
      if (check.kind === 'final-sorted') return nums.every((n, i) => i === 0 || nums[i - 1] <= n) ? 'pass' : 'fail'
      // Some pivot has nothing larger on its left and nothing smaller on its right.
      return nums.some((p, k) => nums.every((n, i) => (i < k ? n <= p : i > k ? n >= p : true)))
        ? 'pass'
        : 'fail'
    }
    case 'order': {
      const env = computeEnv(spec, defaults)
      const lists: string[][] = []
      for (const c of spec.controls) if (c.type === 'steps' && c.labels) lists.push(c.labels)
      for (const v of spec.views) {
        if (v.type === 'timeline') lists.push(v.events.map((e) => e.label.plain(env)))
        if (v.type === 'diagram') lists.push(v.nodes.map((n) => n.label.plain(env)))
      }
      if (!lists.length) return 'unmapped'
      const terms = check.terms.map((t) => new RegExp(t, 'i'))
      const ordered = (list: string[]): boolean => {
        let at = -1
        for (const term of terms) {
          at = list.findIndex((s, i) => i > at && term.test(s))
          if (at === -1) return false
        }
        return true
      }
      return lists.some(ordered) ? 'pass' : 'fail'
    }
  }
}

/** Numbers in the first cells view's last frame (steps at their end); NaN for a non-numeric cell. */
function finalCells(spec: VizSpec, defaults: Record<string, VizValue>): number[] | undefined {
  const view = spec.views.find((v) => v.type === 'cells')
  if (!view || view.type !== 'cells') return undefined
  let cells: string[]
  if (view.frame) {
    const values = { ...defaults }
    for (const c of spec.controls) if (c.type === 'steps') values[c.id] = c.count - 1
    cells = cellsGeometry(view, computeEnv(spec, values)).cells.map((c) => c.text)
  } else {
    const env = computeEnv(spec, defaults)
    cells = view.frames.at(-1)!.map((c) => (typeof c === 'number' ? String(c) : c.plain(env)))
  }
  return cells.map((c) => (c.trim() ? Number(c) : NaN))
}
