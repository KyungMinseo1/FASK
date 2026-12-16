// What each view draws, computed from a spec and an env. Views draw only these results, and the
// benchmark's render inspection counts drawn elements with the same functions. No React here.
import {
  formatValue,
  truthy,
  type Compiled,
  type CompiledTemplate,
  type Env,
  type VizValue
} from './expr'
import {
  PLOT_SAMPLES,
  type BarsView,
  type CellsView,
  type DiagramView,
  type HeatmapView,
  type ParsedView,
  type PlotView,
  type SceneShape,
  type SceneTone,
  type SceneView,
  type TableView,
  type TimelineView
} from './spec'

/** Plot viewBox and the drawing area inside it. */
export const PLOT = { w: 480, h: 300, left: 44, right: 12, top: 12, bottom: 30 }
export const CELL_CHARS = 12

/** Evaluates one item; an exception skips it (reported through `onError`). */
function attempt<T>(fn: () => T, fallback: T, onError?: () => void): T {
  try {
    return fn()
  } catch {
    onError?.()
    return fallback
  }
}
const test = (fn: Compiled | undefined, env: Env, fallback: boolean, onError?: () => void): boolean =>
  fn ? attempt(() => truthy(fn(env)), false, onError) : fallback

const round2 = (v: number): number => Math.round(v * 100) / 100

export interface PlotGeometry {
  paths: {
    d: string
    series: number
    width: number
    dash: boolean
    label?: string
    /** Some sample falls inside the plot area. */
    inFrame: boolean
  }[]
  points: {
    x: number
    y: number
    label: string
    drag?: { x?: string; y?: string }
    inFrame: boolean
  }[]
  segments: {
    x1: number
    y1: number
    x2: number
    y2: number
    label: string
    arrow: boolean
    width: number
    dash: boolean
    inFrame: boolean
  }[]
}

export function plotScale(view: PlotView): {
  sx: (x: number) => number
  sy: (y: number) => number
  ix: (px: number) => number
  iy: (py: number) => number
} {
  const [x0, x1] = view.x
  const [y0, y1] = view.y
  const w = PLOT.w - PLOT.left - PLOT.right
  const h = PLOT.h - PLOT.top - PLOT.bottom
  return {
    sx: (x) => PLOT.left + ((x - x0) / (x1 - x0)) * w,
    sy: (y) => PLOT.top + ((y1 - y) / (y1 - y0)) * h,
    ix: (px) => x0 + ((px - PLOT.left) / w) * (x1 - x0),
    iy: (py) => y1 - ((py - PLOT.top) / h) * (y1 - y0)
  }
}

/** Whether the segment between two viewBox points overlaps the whole viewBox. */
function segmentInBox(x1: number, y1: number, x2: number, y2: number): boolean {
  return (
    Math.max(x1, x2) >= 0 && Math.min(x1, x2) <= PLOT.w && Math.max(y1, y2) >= 0 && Math.min(y1, y2) <= PLOT.h
  )
}

export function plotGeometry(view: PlotView, env: Env, onError?: () => void): PlotGeometry {
  const { sx, sy } = plotScale(view)
  const [x0, x1] = view.x
  const [y0, y1] = view.y
  const local: Env = { ...env }
  const paths = view.functions.map((f, series) => {
    let d = ''
    let open = false
    let inFrame = false
    let prev: number | null = null
    for (let k = 0; k < PLOT_SAMPLES; k++) {
      const x = x0 + ((x1 - x0) * k) / (PLOT_SAMPLES - 1)
      local.x = x
      const y = attempt(() => Number(f.expr(local)), NaN, onError)
      if (!Number.isFinite(y) || Math.abs(y) > 1e6) {
        open = false
        prev = null
        continue
      }
      // An asymptote jumps from beyond one edge to beyond the other: break the line there.
      if (prev !== null && ((prev > y1 && y < y0) || (prev < y0 && y > y1))) open = false
      if (y >= y0 && y <= y1) inFrame = true
      d += `${open ? 'L' : 'M'}${round2(sx(x))} ${round2(sy(y))}`
      open = true
      prev = y
    }
    return { d, series, width: f.width, dash: f.dash, label: f.label, inFrame }
  })
  const points: PlotGeometry['points'] = []
  for (const p of view.points) {
    const x = attempt(() => p.x(env), NaN, onError)
    const y = attempt(() => p.y(env), NaN, onError)
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const px = sx(x)
    const py = sy(y)
    points.push({
      x: px,
      y: py,
      label: p.label ? attempt(() => p.label!.plain(env), '—', onError) : '',
      drag: p.drag,
      inFrame: px >= 0 && px <= PLOT.w && py >= 0 && py <= PLOT.h
    })
  }
  const segments: PlotGeometry['segments'] = []
  for (const s of view.segments) {
    const c = [s.from[0], s.from[1], s.to[0], s.to[1]].map((fn) => attempt(() => fn(env), NaN, onError))
    if (!c.every(Number.isFinite)) continue
    const [a, b, cx, cy] = [sx(c[0]), sy(c[1]), sx(c[2]), sy(c[3])]
    segments.push({
      x1: a,
      y1: b,
      x2: cx,
      y2: cy,
      label: s.label ? attempt(() => s.label!.plain(env), '—', onError) : '',
      arrow: s.arrow,
      width: s.width,
      dash: s.dash,
      inFrame: segmentInBox(a, b, cx, cy)
    })
  }
  return { paths, points, segments }
}

const cellText = (v: VizValue): string => {
  const s = formatValue(v)
  return s.length > CELL_CHARS ? `${s.slice(0, CELL_CHARS - 1)}…` : s
}

export function cellsGeometry(
  view: CellsView,
  env: Env,
  onError?: () => void
): { frame: number; cells: { text: string; on: boolean }[]; pointers: { label: string; at: number }[] } {
  const raw = view.frame ? attempt(() => view.frame!(env), 0, onError) : 0
  const frame = Number.isFinite(raw)
    ? Math.min(Math.max(Math.floor(raw), 0), view.frames.length - 1)
    : 0
  const local: Env = { ...env }
  const cells = view.frames[frame].map((c, i) => {
    local.i = i
    return {
      text: typeof c === 'number' ? cellText(c) : cellText(attempt(() => c.plain(env), '—', onError)),
      on: test(view.on, local, false, onError)
    }
  })
  const pointers: { label: string; at: number }[] = []
  for (const p of view.pointers) {
    const at = Math.floor(attempt(() => p.at(env), NaN, onError))
    if (Number.isFinite(at) && at >= 0 && at < cells.length) pointers.push({ label: p.label, at })
  }
  return { frame, cells, pointers }
}

export function barsGeometry(
  view: BarsView,
  env: Env,
  onError?: () => void
): { min: number; max: number; items: { label: string; value: number | null; on: boolean }[] } {
  const items = view.items.map((it) => {
    const v = attempt(() => it.value(env), NaN, onError)
    return {
      label: attempt(() => it.label.plain(env), '—', onError),
      value: Number.isFinite(v) ? v : null,
      on: test(it.on, env, false, onError)
    }
  })
  const values = items.flatMap((it) => (it.value === null ? [] : [it.value]))
  const cap = view.max ? attempt(() => view.max!(env), NaN, onError) : NaN
  const min = Math.min(0, ...values)
  let max = Math.max(0, ...values, Number.isFinite(cap) ? cap : 0)
  if (max - min === 0) max = min + 1
  return { min, max, items }
}

export function diagramState(
  view: DiagramView,
  env: Env,
  onError?: () => void
): {
  nodes: { id: string; label: string; visible: boolean; on: boolean }[]
  edges: { index: number; label: string; visible: boolean; on: boolean }[]
} {
  const visible = new Map<string, boolean>()
  const nodes = view.nodes.map((n) => {
    const shown = test(n.show, env, true, onError)
    visible.set(n.id, shown)
    return {
      id: n.id,
      label: attempt(() => n.label.plain(env), '—', onError),
      visible: shown,
      on: test(n.on, env, false, onError)
    }
  })
  const edges = view.edges.map((e, index) => ({
    index,
    label: e.label ? attempt(() => e.label!.plain(env), '—', onError) : '',
    visible: !!visible.get(e.from) && !!visible.get(e.to) && test(e.show, env, true, onError),
    on: test(e.on, env, false, onError)
  }))
  return { nodes, edges }
}

/** Rows whose `show` holds, with their cells as plain text; `index` points into `view.rows`. */
export function tableRows(
  view: TableView,
  env: Env,
  onError?: () => void
): { index: number; cells: string[]; on: boolean }[] {
  const rows: { index: number; cells: string[]; on: boolean }[] = []
  view.rows.forEach((r, index) => {
    if (!test(r.show, env, true, onError)) return
    rows.push({
      index,
      cells: r.cells.map((c) => attempt(() => c.plain(env), '—', onError)),
      on: test(r.on, env, false, onError)
    })
  })
  return rows
}

export function timelineState(
  view: TimelineView,
  env: Env,
  onError?: () => void
): { time: string; label: string; detail: string; on: boolean }[] {
  return view.events.map((e) => ({
    time: e.time,
    label: attempt(() => e.label.plain(env), '—', onError),
    detail: e.detail ? attempt(() => e.detail!.plain(env), '—', onError) : '',
    on: test(e.on, env, false, onError)
  }))
}

export interface HeatmapGeometry {
  min: number
  max: number
  cells: { r: number; c: number; value: number | null; /** 0–1 within [min, max]. */ t: number; on: boolean }[]
}

export function heatmapGeometry(view: HeatmapView, env: Env, onError?: () => void): HeatmapGeometry {
  const local: Env = { ...env }
  const cells: HeatmapGeometry['cells'] = []
  for (let r = 0; r < view.rows.length; r++)
    for (let c = 0; c < view.cols.length; c++) {
      local.r = r
      local.c = c
      const fn = view.data ? view.data[r][c] : view.value!
      const v = attempt(() => fn(view.data ? env : local), NaN, onError)
      cells.push({ r, c, value: Number.isFinite(v) ? v : null, t: 0, on: test(view.on, local, false, onError) })
    }
  const values = cells.flatMap((x) => (x.value === null ? [] : [x.value]))
  const bound = (fn: HeatmapView['min'], fallback: number): number => {
    const v = fn ? attempt(() => fn(env), NaN, onError) : NaN
    return Number.isFinite(v) ? v : fallback
  }
  const min = bound(view.min, values.length ? Math.min(...values) : 0)
  const max = bound(view.max, values.length ? Math.max(...values) : 1)
  for (const x of cells)
    if (x.value !== null)
      x.t = max === min ? 0.5 : Math.min(Math.max((x.value - min) / (max - min), 0), 1)
  return { min, max, cells }
}

export const MAX_SCENE_SHAPES = 200
const MAX_REPEAT = 40

interface ExpandedBase {
  /** Shape index and repetition, stable for React keys. */
  key: string
  /** Index into `view.shapes`. */
  index: number
  tone: SceneTone
  width: number
  dash: boolean
  opacity: number
  on: boolean
  /** Bounding box in scene units. */
  box: { x0: number; y0: number; x1: number; y1: number }
}
export type ExpandedShape = ExpandedBase &
  (
    | { shape: 'rect'; x: number; y: number; w: number; h: number; label: string; fill: boolean; drag?: { x?: string; y?: string } }
    | { shape: 'circle'; x: number; y: number; r: number; label: string; fill: boolean; drag?: { x?: string; y?: string } }
    | { shape: 'line'; x1: number; y1: number; x2: number; y2: number; arrow: boolean }
    | { shape: 'poly'; points: { x: number; y: number }[]; closed: boolean; fill: boolean }
    | { shape: 'curve'; points: { x: number; y: number }[]; closed: boolean; arrow: boolean; fill: boolean }
    | { shape: 'text'; x: number; y: number; text: string; size: number }
  )
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type ResolvedShape = DistributiveOmit<ExpandedShape, keyof ExpandedBase>

const boxOf = (xs: number[], ys: number[]): ExpandedBase['box'] => ({
  x0: Math.min(...xs),
  y0: Math.min(...ys),
  x1: Math.max(...xs),
  y1: Math.max(...ys)
})

/** One repetition of a shape with numbers resolved; null when a coordinate is not finite. */
function resolveShape(
  s: SceneShape,
  env: Env,
  onError?: () => void
): { shape: ResolvedShape; box: ExpandedBase['box'] } | null {
  const v = (fn: (env: Env) => number): number => attempt(() => fn(env), NaN, onError)
  const label = (t: CompiledTemplate | undefined): string =>
    t ? attempt(() => t.plain(env), '—', onError) : ''
  switch (s.shape) {
    case 'rect': {
      let [x, y, w, h] = [v(s.x), v(s.y), v(s.w), v(s.h)]
      if (![x, y, w, h].every(Number.isFinite)) return null
      if (w < 0) [x, w] = [x + w, -w]
      if (h < 0) [y, h] = [y + h, -h]
      return {
        shape: { shape: 'rect', x, y, w, h, label: label(s.label), fill: s.fill, drag: s.drag },
        box: { x0: x, y0: y, x1: x + w, y1: y + h }
      }
    }
    case 'circle': {
      const [x, y, r0] = [v(s.x), v(s.y), v(s.r)]
      if (![x, y, r0].every(Number.isFinite)) return null
      const r = Math.abs(r0)
      return {
        shape: { shape: 'circle', x, y, r, label: label(s.label), fill: s.fill, drag: s.drag },
        box: { x0: x - r, y0: y - r, x1: x + r, y1: y + r }
      }
    }
    case 'line': {
      const [x1, y1, x2, y2] = [v(s.x1), v(s.y1), v(s.x2), v(s.y2)]
      if (![x1, y1, x2, y2].every(Number.isFinite)) return null
      return { shape: { shape: 'line', x1, y1, x2, y2, arrow: s.arrow }, box: boxOf([x1, x2], [y1, y2]) }
    }
    case 'poly':
    case 'curve': {
      const points = s.points.map(([px, py]) => ({ x: v(px), y: v(py) }))
      if (!points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) return null
      const box = boxOf(points.map((p) => p.x), points.map((p) => p.y))
      return s.shape === 'poly'
        ? { shape: { shape: 'poly', points, closed: s.closed, fill: s.fill }, box }
        : { shape: { shape: 'curve', points, closed: s.closed, arrow: s.arrow, fill: s.fill }, box }
    }
    case 'text': {
      const [x, y] = [v(s.x), v(s.y)]
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null
      const text = label(s.text)
      return {
        shape: { shape: 'text', x, y, text, size: s.size },
        box: { x0: x, y0: y - s.size, x1: x + [...text].length * s.size * 0.6, y1: y }
      }
    }
  }
}

/** Scene shapes with repeats unrolled (at most MAX_SCENE_SHAPES) and numbers resolved. */
export function expandShapes(
  view: SceneView,
  env: Env,
  onError?: () => void
): { shapes: ExpandedShape[]; truncated: boolean } {
  const shapes: ExpandedShape[] = []
  for (const [index, s] of view.shapes.entries()) {
    const raw = s.repeat ? attempt(() => s.repeat!(env), 0, onError) : 1
    const count = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 0), MAX_REPEAT) : 0
    const local: Env = s.repeat ? { ...env } : env
    for (let k = 0; k < count; k++) {
      if (shapes.length === MAX_SCENE_SHAPES) return { shapes, truncated: true }
      if (s.repeat) local[s.as] = k
      if (!test(s.show, local, true, onError)) continue
      const resolved = resolveShape(s, local, onError)
      if (!resolved) continue
      const o = s.opacity ? attempt(() => s.opacity!(local), NaN, onError) : 1
      shapes.push({
        ...resolved.shape,
        key: `${index}:${k}`,
        index,
        tone: s.tone,
        width: s.width,
        dash: s.dash,
        opacity: Number.isFinite(o) ? Math.min(Math.max(o, 0), 1) : 1,
        on: test(s.on, local, false, onError),
        box: resolved.box
      } as ExpandedShape)
    }
  }
  return { shapes, truncated: false }
}

export function viewVisible(view: ParsedView, env: Env, onError?: () => void): boolean {
  return view.type === 'invalid' || view.type === 'unsupported'
    ? true
    : test(view.show, env, true, onError)
}

/** Number of drawn elements inside the view frame; 0 means the view would render empty. */
export function drawnCount(view: ParsedView, env: Env, onError?: () => void): number {
  if (!viewVisible(view, env, onError)) return 0
  switch (view.type) {
    case 'plot': {
      const g = plotGeometry(view, env, onError)
      return (
        g.paths.filter((p) => p.d && p.inFrame).length +
        g.points.filter((p) => p.inFrame).length +
        g.segments.filter((s) => s.inFrame).length
      )
    }
    case 'cells':
      return cellsGeometry(view, env, onError).cells.length
    case 'bars':
      return barsGeometry(view, env, onError).items.filter((it) => it.value !== null).length
    case 'diagram':
      return diagramState(view, env, onError).nodes.filter((n) => n.visible).length
    case 'table':
      return tableRows(view, env, onError).length
    case 'text':
      return attempt(() => view.text.plain(env), '', onError).trim() ? 1 : 0
    case 'timeline':
      return view.events.length
    case 'heatmap':
      return heatmapGeometry(view, env, onError).cells.filter((x) => x.value !== null).length
    case 'scene':
      return expandShapes(view, env, onError).shapes.filter(
        ({ box }) => box.x1 >= 0 && box.x0 <= view.w && box.y1 >= 0 && box.y0 <= view.h
      ).length
    default:
      return 0
  }
}
