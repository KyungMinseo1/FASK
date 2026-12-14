// What each view draws, computed from a spec and an env. Views draw only these results, and the
// benchmark's render inspection counts drawn elements with the same functions. No React here.
import { formatValue, truthy, type Compiled, type Env, type VizValue } from './expr'
import {
  PLOT_SAMPLES,
  type BarsView,
  type CellsView,
  type DiagramView,
  type ParsedView,
  type PlotView,
  type TableView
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

/** Rows whose `show` holds, with their cells as plain text. */
export function tableRows(
  view: TableView,
  env: Env,
  onError?: () => void
): { cells: string[]; on: boolean }[] {
  return view.rows
    .filter((r) => test(r.show, env, true, onError))
    .map((r) => ({
      cells: r.cells.map((c) => attempt(() => c.plain(env), '—', onError)),
      on: test(r.on, env, false, onError)
    }))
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
    default:
      return 0
  }
}
