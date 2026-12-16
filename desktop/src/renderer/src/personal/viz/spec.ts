// fask-viz spec v1: validation and one-time compilation of every expression and template.
// Imported by the Node benchmark too, so it must not import React.
//
// Version policy: adding a view, a field or a control type does not raise `v`; an older app shows
// what it knows (unknown views render as unsupported, unknown controls with a `value` become fixed
// values). `v` is raised only when an existing field changes meaning.
import { VIZ_ID } from '../../../../shared/viz-source'
import {
  RESERVED_NAMES,
  VizExprError,
  compileExpr,
  compileNumber,
  compileTemplate,
  type Compiled,
  type CompiledTemplate,
  type Env,
  type NumberFn,
  type VizValue
} from './expr'

export const VIZ_COST_LIMIT = 250_000
export const MAX_SOURCE_CHARS = 20_000
/** Samples per plot function. */
export const PLOT_SAMPLES = 240

interface ControlBase {
  id: string
  label: string
}
export interface SliderControl extends ControlBase {
  type: 'slider'
  min: number
  max: number
  step: number
  value: number
  unit?: string
}
export interface ToggleControl extends ControlBase {
  type: 'toggle'
  value: boolean
}
export interface ChoiceControl extends ControlBase {
  type: 'choice'
  options: { value: string | number; label: string }[]
  value: string | number
}
export interface StepsControl extends ControlBase {
  type: 'steps'
  count: number
  labels?: string[]
}
/** A control of a type this version does not know, fixed at its `value`. */
export interface HiddenControl extends ControlBase {
  type: 'hidden'
  value: VizValue
}
/** Plays time: the value is seconds since start, times `speed`. */
export interface TimerControl extends ControlBase {
  type: 'timer'
  max: number
  speed: number
  loop: boolean
}
export type VizControl =
  | SliderControl
  | ToggleControl
  | ChoiceControl
  | StepsControl
  | TimerControl
  | HiddenControl

interface ViewBase {
  title?: string
  show?: Compiled
}
export interface PlotView extends ViewBase {
  type: 'plot'
  x: [number, number]
  y: [number, number]
  xLabel?: string
  yLabel?: string
  functions: { expr: Compiled; label?: string; width: number; dash: boolean }[]
  points: {
    x: NumberFn
    y: NumberFn
    label?: CompiledTemplate
    drag?: { x?: string; y?: string }
  }[]
  segments: {
    from: [NumberFn, NumberFn]
    to: [NumberFn, NumberFn]
    label?: CompiledTemplate
    arrow: boolean
    width: number
    dash: boolean
  }[]
}
export interface DiagramNode {
  id: string
  label: CompiledTemplate
  /** Label as written, for sizing the node once per spec. */
  text: string
  show?: Compiled
  on?: Compiled
  at?: [number, number]
}
export interface DiagramEdge {
  from: string
  to: string
  label?: CompiledTemplate
  text: string
  show?: Compiled
  on?: Compiled
  dash: boolean
}
export interface DiagramView extends ViewBase {
  type: 'diagram'
  layout: 'flow' | 'cycle' | 'grid'
  direction: 'LR' | 'TB'
  nodes: DiagramNode[]
  edges: DiagramEdge[]
}
export type Cell = number | CompiledTemplate
export interface CellsView extends ViewBase {
  type: 'cells'
  frames: Cell[][]
  frame?: NumberFn
  on?: Compiled
  pointers: { label: string; at: NumberFn }[]
}
export interface BarsView extends ViewBase {
  type: 'bars'
  items: { label: CompiledTemplate; value: NumberFn; on?: Compiled }[]
  max?: NumberFn
  unit?: string
}
export interface TableView extends ViewBase {
  type: 'table'
  columns: string[]
  rows: { cells: CompiledTemplate[]; on?: Compiled; show?: Compiled }[]
}
export interface TextView extends ViewBase {
  type: 'text'
  text: CompiledTemplate
  tone: 'note' | 'key'
}
export interface InvalidView {
  type: 'invalid'
  title?: string
  error: string
}
export interface UnsupportedView {
  type: 'unsupported'
  title?: string
  name: string
}
export type ViewType =
  | 'plot'
  | 'diagram'
  | 'cells'
  | 'bars'
  | 'timeline'
  | 'table'
  | 'text'
  | 'heatmap'
  | 'scene'
export interface TimelineView extends ViewBase {
  type: 'timeline'
  events: { time: string; label: CompiledTemplate; detail?: CompiledTemplate; on?: Compiled }[]
}
export interface HeatmapView extends ViewBase {
  type: 'heatmap'
  rows: string[]
  cols: string[]
  /** Fixed cells (numbers or expressions), or one expression of `r` and `c`. */
  data?: NumberFn[][]
  value?: NumberFn
  min?: NumberFn
  max?: NumberFn
  labels: boolean
  on?: Compiled
}
export type SceneTone = 'ink' | 'muted' | 'primary' | 'tag'
type Point = [NumberFn, NumberFn]
interface ShapeBase {
  show?: Compiled
  on?: Compiled
  tone: SceneTone
  width: number
  dash: boolean
  opacity?: NumberFn
  /** Repeat count; the shape sees `as` = 0..n-1. */
  repeat?: NumberFn
  as: string
}
export type SceneShape = ShapeBase &
  (
    | {
        shape: 'rect'
        x: NumberFn
        y: NumberFn
        w: NumberFn
        h: NumberFn
        label?: CompiledTemplate
        fill: boolean
        drag?: { x?: string; y?: string }
      }
    | {
        shape: 'circle'
        x: NumberFn
        y: NumberFn
        r: NumberFn
        label?: CompiledTemplate
        fill: boolean
        drag?: { x?: string; y?: string }
      }
    | { shape: 'line'; x1: NumberFn; y1: NumberFn; x2: NumberFn; y2: NumberFn; arrow: boolean }
    | { shape: 'poly'; points: Point[]; closed: boolean; fill: boolean }
    | { shape: 'curve'; points: Point[]; closed: boolean; arrow: boolean; fill: boolean }
    | { shape: 'text'; x: NumberFn; y: NumberFn; text: CompiledTemplate; size: number }
  )
export interface SceneView extends ViewBase {
  type: 'scene'
  w: number
  h: number
  shapes: SceneShape[]
}
export type DrawnView =
  | PlotView
  | DiagramView
  | CellsView
  | BarsView
  | TimelineView
  | TableView
  | TextView
  | HeatmapView
  | SceneView
export type ParsedView = DrawnView | InvalidView | UnsupportedView

export interface GuideItem {
  task: CompiledTemplate
  when: Compiled
  explain: CompiledTemplate
}

export interface PredictItem {
  question: CompiledTemplate
  options: CompiledTemplate[]
  answer: number
  explain: CompiledTemplate
}

export interface VizSpec {
  v: number
  title: string
  controls: VizControl[]
  derived: { name: string; fn: Compiled }[]
  views: ParsedView[]
  guide: GuideItem[]
  /** Asked before the views show, when the result defies intuition. */
  predict?: PredictItem
  /** Items skipped while parsing (bad guide entries, unknown controls). */
  warnings: string[]
  /** Estimated AST nodes evaluated per render. */
  cost: number
}

class SpecError extends Error {}
function fail(path: string, message: string): never {
  throw new SpecError(`${path}: ${message}`)
}

type Raw = Record<string, unknown>
const isObject = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

function object(raw: unknown, path: string): Raw {
  return isObject(raw) ? raw : fail(path, '객체가 아닙니다')
}
function text(raw: unknown, path: string, min = 0, max = Infinity): string {
  if (typeof raw !== 'string') return fail(path, '문자열이 아닙니다')
  if (raw.length < min || raw.length > max) fail(path, `길이는 ${min}–${max}자여야 합니다`)
  return raw
}
function optionalText(raw: unknown, path: string, max = 80): string | undefined {
  return raw === undefined ? undefined : text(raw, path, 0, max)
}
function finite(raw: unknown, path: string): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fail(path, '숫자가 아닙니다')
}
function integer(raw: unknown, path: string, lo: number, hi: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < lo || raw > hi)
    fail(path, `${lo}–${hi} 사이 정수여야 합니다`)
  return raw as number
}
function list(raw: unknown, path: string, lo: number, hi: number): unknown[] {
  if (!Array.isArray(raw)) return fail(path, '배열이 아닙니다')
  if (raw.length < lo || raw.length > hi) fail(path, `${lo}–${hi}개여야 합니다`)
  return raw
}
function optionalList(raw: unknown, path: string, hi: number): unknown[] {
  return raw === undefined ? [] : list(raw, path, 0, hi)
}
function flag(raw: unknown, path: string): boolean {
  if (raw === undefined) return false
  return typeof raw === 'boolean' ? raw : fail(path, '참/거짓 값이 아닙니다')
}
function range(raw: unknown, path: string): [number, number] {
  const [a, b] = list(raw, path, 2, 2)
  const lo = finite(a, `${path}[0]`)
  const hi = finite(b, `${path}[1]`)
  if (lo >= hi) fail(path, '최솟값이 최댓값보다 작아야 합니다')
  return [lo, hi]
}
function width(raw: unknown, path: string): number {
  if (raw === undefined) return 2
  const w = finite(raw, path)
  if (w < 1 || w > 6) fail(path, '1–6 사이여야 합니다')
  return w
}

/** Wraps expression errors with the field path. */
function guard<T>(path: string, build: () => T): T {
  try {
    return build()
  } catch (e) {
    if (e instanceof VizExprError) return fail(path, e.message)
    throw e
  }
}

export interface ParseCtx {
  /** Control ids and derived names. */
  names: ReadonlySet<string>
  /** Slider ids: the axes a drag may move. */
  sliders: ReadonlySet<string>
  /** Names plus a view's locals, cached per local set; fails where a local would hide a control or derived name. */
  scope: (path: string, ...locals: string[]) => ReadonlySet<string>
}

function expr(raw: unknown, path: string, allowed: ReadonlySet<string>): Compiled {
  if (typeof raw === 'boolean' || typeof raw === 'number') {
    const v = raw
    return Object.assign(() => v, { nodes: 1 })
  }
  return guard(path, () => compileExpr(text(raw, path), allowed))
}
function optionalExpr(
  raw: unknown,
  path: string,
  allowed: ReadonlySet<string>
): Compiled | undefined {
  return raw === undefined ? undefined : expr(raw, path, allowed)
}
function numberExpr(raw: unknown, path: string, allowed: ReadonlySet<string>): NumberFn {
  if (typeof raw !== 'number' && typeof raw !== 'string') return fail(path, '숫자나 식이 아닙니다')
  if (typeof raw === 'number' && !Number.isFinite(raw)) fail(path, '숫자가 아닙니다')
  return guard(path, () => compileNumber(raw, allowed))
}
function template(raw: unknown, path: string, allowed: ReadonlySet<string>): CompiledTemplate {
  const source = typeof raw === 'number' ? String(raw) : text(raw, path)
  return guard(path, () => compileTemplate(source, allowed))
}
function optionalTemplate(
  raw: unknown,
  path: string,
  allowed: ReadonlySet<string>
): CompiledTemplate | undefined {
  return raw === undefined ? undefined : template(raw, path, allowed)
}

const nodesOf = (...items: ({ nodes: number } | undefined)[]): number =>
  items.reduce((s, x) => s + (x?.nodes ?? 0), 0)

const LOCAL_MEANING: Record<string, string> = { x: '가로축 값', i: '칸 번호', r: '행 번호', c: '열 번호' }

function parsePlot(raw: Raw, path: string, ctx: ParseCtx): PlotView {
  const withX = raw.functions === undefined ? ctx.names : ctx.scope(`${path}.functions`, 'x')
  const functions = optionalList(raw.functions, `${path}.functions`, 4).map((f, i) => {
    const p = `${path}.functions[${i}]`
    const o = object(f, p)
    return {
      expr: expr(o.expr, `${p}.expr`, withX),
      label: optionalText(o.label, `${p}.label`),
      width: width(o.width, `${p}.width`),
      dash: flag(o.dash, `${p}.dash`)
    }
  })
  const points = optionalList(raw.points, `${path}.points`, 12).map((pt, i) => {
    const p = `${path}.points[${i}]`
    const o = object(pt, p)
    const point: PlotView['points'][number] = {
      x: numberExpr(o.x, `${p}.x`, ctx.names),
      y: numberExpr(o.y, `${p}.y`, ctx.names),
      label: optionalTemplate(o.label, `${p}.label`, ctx.names)
    }
    if (flag(o.drag, `${p}.drag`)) {
      const axis = (v: unknown): string | undefined =>
        typeof v === 'string' && ctx.sliders.has(v) ? v : undefined
      const drag = { x: axis(o.x), y: axis(o.y) }
      if (!drag.x && !drag.y) fail(`${p}.drag`, 'drag는 x나 y가 slider id일 때만 쓸 수 있습니다')
      point.drag = drag
    }
    return point
  })
  const pair = (v: unknown, p: string): [NumberFn, NumberFn] => {
    const [a, b] = list(v, p, 2, 2)
    return [numberExpr(a, `${p}[0]`, ctx.names), numberExpr(b, `${p}[1]`, ctx.names)]
  }
  const segments = optionalList(raw.segments, `${path}.segments`, 12).map((s, i) => {
    const p = `${path}.segments[${i}]`
    const o = object(s, p)
    return {
      from: pair(o.from, `${p}.from`),
      to: pair(o.to, `${p}.to`),
      label: optionalTemplate(o.label, `${p}.label`, ctx.names),
      arrow: flag(o.arrow, `${p}.arrow`),
      width: width(o.width, `${p}.width`),
      dash: flag(o.dash, `${p}.dash`)
    }
  })
  if (functions.length + points.length + segments.length === 0)
    fail(path, '함수·점·선분 중 하나는 있어야 합니다')
  return {
    type: 'plot',
    x: range(raw.x, `${path}.x`),
    y: range(raw.y, `${path}.y`),
    xLabel: optionalText(raw.xLabel, `${path}.xLabel`),
    yLabel: optionalText(raw.yLabel, `${path}.yLabel`),
    functions,
    points,
    segments
  }
}

function parseDiagram(raw: Raw, path: string, ctx: ParseCtx): DiagramView {
  const layout = raw.layout ?? 'flow'
  if (layout !== 'flow' && layout !== 'cycle' && layout !== 'grid')
    fail(`${path}.layout`, 'flow, cycle, grid 중 하나여야 합니다')
  const direction = raw.direction ?? 'LR'
  if (direction !== 'LR' && direction !== 'TB')
    fail(`${path}.direction`, 'LR이나 TB여야 합니다')
  const cells = new Set<string>()
  const ids = new Set<string>()
  const nodes = list(raw.nodes, `${path}.nodes`, 1, 40).map((n, i): DiagramNode => {
    const p = `${path}.nodes[${i}]`
    const o = object(n, p)
    const id = text(o.id, `${p}.id`, 1, 40)
    if (ids.has(id)) fail(`${p}.id`, `중복된 id: ${id}`)
    ids.add(id)
    const label = typeof o.label === 'number' ? String(o.label) : text(o.label, `${p}.label`)
    let at: [number, number] | undefined
    if (layout === 'grid') {
      const [col, row] = list(o.at, `${p}.at`, 2, 2)
      at = [integer(col, `${p}.at[0]`, 0, 9), integer(row, `${p}.at[1]`, 0, 9)]
      if (cells.has(String(at))) fail(`${p}.at`, `다른 노드와 같은 칸입니다: ${String(at)}`)
      cells.add(String(at))
    }
    return {
      id,
      label: template(label, `${p}.label`, ctx.names),
      text: label,
      show: optionalExpr(o.show, `${p}.show`, ctx.names),
      on: optionalExpr(o.on, `${p}.on`, ctx.names),
      at
    }
  })
  const edges = optionalList(raw.edges, `${path}.edges`, 80).map((e, i): DiagramEdge => {
    const p = `${path}.edges[${i}]`
    const o = object(e, p)
    const from = text(o.from, `${p}.from`)
    const to = text(o.to, `${p}.to`)
    if (!ids.has(from)) fail(`${p}.from`, `없는 노드: ${from}`)
    if (!ids.has(to)) fail(`${p}.to`, `없는 노드: ${to}`)
    const label = optionalText(o.label, `${p}.label`, 200)
    return {
      from,
      to,
      label: optionalTemplate(label, `${p}.label`, ctx.names),
      text: label ?? '',
      show: optionalExpr(o.show, `${p}.show`, ctx.names),
      on: optionalExpr(o.on, `${p}.on`, ctx.names),
      dash: flag(o.dash, `${p}.dash`)
    }
  })
  return { type: 'diagram', layout, direction, nodes, edges }
}

function parseCells(raw: Raw, path: string, ctx: ParseCtx): CellsView {
  const frames = list(raw.frames, `${path}.frames`, 1, 60).map((f, i) =>
    list(f, `${path}.frames[${i}]`, 0, 64).map((c, j): Cell => {
      const p = `${path}.frames[${i}][${j}]`
      if (typeof c === 'number') return Number.isFinite(c) ? c : fail(p, '숫자가 아닙니다')
      return template(c, p, ctx.names)
    })
  )
  return {
    type: 'cells',
    frames,
    frame: raw.frame === undefined ? undefined : numberExpr(raw.frame, `${path}.frame`, ctx.names),
    on: raw.on === undefined ? undefined : expr(raw.on, `${path}.on`, ctx.scope(`${path}.on`, 'i')),
    pointers: optionalList(raw.pointers, `${path}.pointers`, 4).map((pt, i) => {
      const p = `${path}.pointers[${i}]`
      const o = object(pt, p)
      return { label: text(o.label, `${p}.label`, 0, 12), at: numberExpr(o.at, `${p}.at`, ctx.names) }
    })
  }
}

function parseBars(raw: Raw, path: string, ctx: ParseCtx): BarsView {
  return {
    type: 'bars',
    items: list(raw.items, `${path}.items`, 1, 24).map((it, i) => {
      const p = `${path}.items[${i}]`
      const o = object(it, p)
      return {
        label: template(o.label, `${p}.label`, ctx.names),
        value: numberExpr(o.value, `${p}.value`, ctx.names),
        on: optionalExpr(o.on, `${p}.on`, ctx.names)
      }
    }),
    max: raw.max === undefined ? undefined : numberExpr(raw.max, `${path}.max`, ctx.names),
    unit: optionalText(raw.unit, `${path}.unit`, 20)
  }
}

function parseTable(raw: Raw, path: string, ctx: ParseCtx): TableView {
  const columns = list(raw.columns, `${path}.columns`, 1, 8).map((c, i) =>
    text(c, `${path}.columns[${i}]`, 0, 80)
  )
  return {
    type: 'table',
    columns,
    rows: list(raw.rows, `${path}.rows`, 1, 12).map((r, i) => {
      const p = `${path}.rows[${i}]`
      const o = object(r, p)
      return {
        cells: list(o.cells, `${p}.cells`, columns.length, columns.length).map((c, j) =>
          template(c, `${p}.cells[${j}]`, ctx.names)
        ),
        on: optionalExpr(o.on, `${p}.on`, ctx.names),
        show: optionalExpr(o.show, `${p}.show`, ctx.names)
      }
    })
  }
}

function parseText(raw: Raw, path: string, ctx: ParseCtx): TextView {
  const tone = raw.tone ?? 'note'
  if (tone !== 'note' && tone !== 'key') fail(`${path}.tone`, 'note나 key여야 합니다')
  return { type: 'text', text: template(raw.text, `${path}.text`, ctx.names), tone }
}

function parseTimeline(raw: Raw, path: string, ctx: ParseCtx): TimelineView {
  return {
    type: 'timeline',
    events: list(raw.events, `${path}.events`, 1, 30).map((e, i) => {
      const p = `${path}.events[${i}]`
      const o = object(e, p)
      const time = typeof o.time === 'number' ? String(o.time) : text(o.time, `${p}.time`, 0, 40)
      return {
        time,
        label: template(o.label, `${p}.label`, ctx.names),
        detail: optionalTemplate(o.detail, `${p}.detail`, ctx.names),
        on: optionalExpr(o.on, `${p}.on`, ctx.names)
      }
    })
  }
}

function parseHeatmap(raw: Raw, path: string, ctx: ParseCtx): HeatmapView {
  const rows = list(raw.rows, `${path}.rows`, 1, 16).map((r, i) => text(r, `${path}.rows[${i}]`, 0, 24))
  const cols = list(raw.cols, `${path}.cols`, 1, 16).map((c, i) => text(c, `${path}.cols[${i}]`, 0, 24))
  if ((raw.data === undefined) === (raw.value === undefined))
    fail(path, 'data와 value 중 정확히 하나만 있어야 합니다')
  const rc = ctx.scope(path, 'r', 'c')
  const data =
    raw.data === undefined
      ? undefined
      : list(raw.data, `${path}.data`, rows.length, rows.length).map((row, i) =>
          list(row, `${path}.data[${i}]`, cols.length, cols.length).map((v, j) =>
            numberExpr(v, `${path}.data[${i}][${j}]`, ctx.names)
          )
        )
  return {
    type: 'heatmap',
    rows,
    cols,
    data,
    value: raw.value === undefined ? undefined : numberExpr(raw.value, `${path}.value`, rc),
    min: raw.min === undefined ? undefined : numberExpr(raw.min, `${path}.min`, ctx.names),
    max: raw.max === undefined ? undefined : numberExpr(raw.max, `${path}.max`, ctx.names),
    labels: raw.labels === undefined ? true : flag(raw.labels, `${path}.labels`),
    on: optionalExpr(raw.on, `${path}.on`, rc)
  }
}

const TONES: readonly SceneTone[] = ['ink', 'muted', 'primary', 'tag']
const SHAPES = ['rect', 'circle', 'line', 'poly', 'curve', 'text'] as const

function parseShape(raw: unknown, path: string, ctx: ParseCtx): SceneShape {
  const o = object(raw, path)
  const kind = o.shape
  if (!SHAPES.includes(kind as (typeof SHAPES)[number]))
    fail(`${path}.shape`, `알 수 없는 도형: ${String(kind)}`)
  const as = o.as === undefined ? 'k' : text(o.as, `${path}.as`)
  if (!VIZ_ID.test(as) || RESERVED_NAMES.has(as)) fail(`${path}.as`, `쓸 수 없는 이름: ${as}`)
  const repeat = o.repeat === undefined ? undefined : numberExpr(o.repeat, `${path}.repeat`, ctx.names)
  const names = repeat ? ctx.scope(`${path}.as`, as) : ctx.names
  const tone = o.tone ?? 'ink'
  if (!TONES.includes(tone as SceneTone)) fail(`${path}.tone`, 'ink, muted, primary, tag 중 하나여야 합니다')
  const base: ShapeBase = {
    show: optionalExpr(o.show, `${path}.show`, names),
    on: optionalExpr(o.on, `${path}.on`, names),
    tone: tone as SceneTone,
    width: width(o.width, `${path}.width`),
    dash: flag(o.dash, `${path}.dash`),
    opacity: o.opacity === undefined ? undefined : numberExpr(o.opacity, `${path}.opacity`, names),
    repeat,
    as
  }
  const n = (key: string): NumberFn => numberExpr(o[key], `${path}.${key}`, names)
  const points = (): Point[] =>
    list(o.points, `${path}.points`, 2, 24).map((pt, i) => {
      const [x, y] = list(pt, `${path}.points[${i}]`, 2, 2)
      return [numberExpr(x, `${path}.points[${i}][0]`, names), numberExpr(y, `${path}.points[${i}][1]`, names)]
    })
  const drag = (): { x?: string; y?: string } | undefined => {
    if (!flag(o.drag, `${path}.drag`)) return undefined
    if (repeat) fail(`${path}.drag`, 'repeat 도형은 끌 수 없습니다')
    const axis = (v: unknown): string | undefined =>
      typeof v === 'string' && ctx.sliders.has(v) ? v : undefined
    const d = { x: axis(o.x), y: axis(o.y) }
    if (!d.x && !d.y) fail(`${path}.drag`, 'drag는 x나 y가 slider id일 때만 쓸 수 있습니다')
    return d
  }
  switch (kind as (typeof SHAPES)[number]) {
    case 'rect':
      return {
        ...base,
        shape: 'rect',
        x: n('x'),
        y: n('y'),
        w: n('w'),
        h: n('h'),
        label: optionalTemplate(o.label, `${path}.label`, names),
        fill: flag(o.fill, `${path}.fill`),
        drag: drag()
      }
    case 'circle':
      return {
        ...base,
        shape: 'circle',
        x: n('x'),
        y: n('y'),
        r: n('r'),
        label: optionalTemplate(o.label, `${path}.label`, names),
        fill: flag(o.fill, `${path}.fill`),
        drag: drag()
      }
    case 'line':
      return { ...base, shape: 'line', x1: n('x1'), y1: n('y1'), x2: n('x2'), y2: n('y2'), arrow: flag(o.arrow, `${path}.arrow`) }
    case 'poly':
      return { ...base, shape: 'poly', points: points(), closed: flag(o.closed, `${path}.closed`), fill: flag(o.fill, `${path}.fill`) }
    case 'curve':
      return {
        ...base,
        shape: 'curve',
        points: points(),
        closed: flag(o.closed, `${path}.closed`),
        arrow: flag(o.arrow, `${path}.arrow`),
        fill: flag(o.fill, `${path}.fill`)
      }
    case 'text': {
      let size = 13
      if (o.size !== undefined) {
        size = finite(o.size, `${path}.size`)
        if (size < 10 || size > 28) fail(`${path}.size`, '10–28 사이여야 합니다')
      }
      return { ...base, shape: 'text', x: n('x'), y: n('y'), text: template(o.text, `${path}.text`, names), size }
    }
  }
}

function parseScene(raw: Raw, path: string, ctx: ParseCtx): SceneView {
  const w = finite(raw.w, `${path}.w`)
  const h = finite(raw.h, `${path}.h`)
  if (w < 100 || w > 800) fail(`${path}.w`, '100–800 사이여야 합니다')
  if (h < 60 || h > 600) fail(`${path}.h`, '60–600 사이여야 합니다')
  return {
    type: 'scene',
    w,
    h,
    shapes: list(raw.shapes, `${path}.shapes`, 1, 40).map((s, i) => parseShape(s, `${path}.shapes[${i}]`, ctx))
  }
}

type ViewParser = (raw: Raw, path: string, ctx: ParseCtx) => ParsedView
export const VIEW_PARSERS = {
  plot: parsePlot,
  diagram: parseDiagram,
  cells: parseCells,
  bars: parseBars,
  timeline: parseTimeline,
  table: parseTable,
  text: parseText,
  heatmap: parseHeatmap,
  scene: parseScene
} satisfies Record<ViewType, ViewParser>

function parseView(raw: unknown, path: string, ctx: ParseCtx): ParsedView {
  const title = isObject(raw) && typeof raw.title === 'string' ? raw.title.slice(0, 80) : undefined
  try {
    const o = object(raw, path)
    const type = text(o.type, `${path}.type`)
    if (!Object.hasOwn(VIEW_PARSERS, type)) return { type: 'unsupported', title, name: type }
    const view = VIEW_PARSERS[type as ViewType](o, path, ctx)
    view.title = title
    view.show = optionalExpr(o.show, `${path}.show`, ctx.names)
    return view
  } catch (e) {
    if (e instanceof SpecError) return { type: 'invalid', title, error: e.message }
    throw e
  }
}

/** Nodes of every expression and template of one scene shape (one repetition). */
function shapeNodes(s: SceneShape): number {
  const base = nodesOf(s.show, s.on, s.opacity)
  switch (s.shape) {
    case 'rect':
      return base + nodesOf(s.x, s.y, s.w, s.h, s.label)
    case 'circle':
      return base + nodesOf(s.x, s.y, s.r, s.label)
    case 'line':
      return base + nodesOf(s.x1, s.y1, s.x2, s.y2)
    case 'poly':
    case 'curve':
      return base + nodesOf(...s.points.flat())
    case 'text':
      return base + nodesOf(s.x, s.y, s.text)
  }
}

/** Estimated nodes evaluated in one render of `view`. */
function viewCost(view: ParsedView): number {
  if (view.type === 'invalid' || view.type === 'unsupported') return 0
  let cost = nodesOf(view.show)
  switch (view.type) {
    case 'plot':
      for (const f of view.functions) cost += f.expr.nodes * PLOT_SAMPLES
      for (const p of view.points) cost += nodesOf(p.x, p.y, p.label)
      for (const s of view.segments) cost += nodesOf(...s.from, ...s.to, s.label)
      break
    case 'cells': {
      const longest = Math.max(...view.frames.map((f) => f.length))
      cost += nodesOf(view.on) * longest + nodesOf(view.frame)
      for (const p of view.pointers) cost += p.at.nodes
      cost += Math.max(
        ...view.frames.map((f) => f.reduce<number>((s, c) => s + (typeof c === 'number' ? 0 : c.nodes), 0))
      )
      break
    }
    case 'bars':
      for (const it of view.items) cost += nodesOf(it.label, it.value, it.on)
      cost += nodesOf(view.max)
      break
    case 'table':
      for (const r of view.rows) cost += nodesOf(r.on, r.show, ...r.cells)
      break
    case 'text':
      cost += view.text.nodes
      break
    case 'diagram':
      for (const n of view.nodes) cost += nodesOf(n.label, n.show, n.on)
      for (const e of view.edges) cost += nodesOf(e.label, e.show, e.on)
      break
    case 'timeline':
      for (const e of view.events) cost += nodesOf(e.label, e.detail, e.on)
      break
    case 'heatmap': {
      const cells = view.rows.length * view.cols.length
      cost += view.value ? view.value.nodes * cells : 0
      for (const row of view.data ?? []) cost += nodesOf(...row)
      cost += nodesOf(view.on) * cells + nodesOf(view.min, view.max)
      break
    }
    case 'scene':
      for (const s of view.shapes) cost += shapeNodes(s) * (s.repeat ? 40 : 1) + nodesOf(s.repeat)
      break
  }
  return cost
}

function parseControl(raw: unknown, path: string, warnings: string[]): VizControl {
  const o = object(raw, path)
  const id = text(o.id, `${path}.id`)
  if (!VIZ_ID.test(id)) fail(`${path}.id`, `쓸 수 없는 id: ${id}`)
  const label = typeof o.label === 'string' ? o.label.slice(0, 80) : id
  switch (o.type) {
    case 'slider': {
      const min = finite(o.min, `${path}.min`)
      const max = finite(o.max, `${path}.max`)
      const step = finite(o.step, `${path}.step`)
      if (min >= max) fail(path, 'min이 max보다 작아야 합니다')
      if (step <= 0) fail(`${path}.step`, '0보다 커야 합니다')
      if ((max - min) / step > 10000) fail(`${path}.step`, '단계가 너무 많습니다')
      const value = Math.min(Math.max(finite(o.value, `${path}.value`), min), max)
      return { type: 'slider', id, label, min, max, step, value, unit: optionalText(o.unit, `${path}.unit`, 20) }
    }
    case 'toggle':
      if (typeof o.value !== 'boolean') fail(`${path}.value`, '참/거짓 값이 아닙니다')
      return { type: 'toggle', id, label, value: o.value as boolean }
    case 'choice': {
      const options = list(o.options, `${path}.options`, 2, 6).map((opt, i) => {
        const p = `${path}.options[${i}]`
        const v = object(opt, p)
        if (typeof v.value !== 'string' && typeof v.value !== 'number')
          fail(`${p}.value`, '문자열이나 숫자가 아닙니다')
        return { value: v.value as string | number, label: text(v.label, `${p}.label`, 0, 80) }
      })
      const value = options.some((x) => x.value === o.value)
        ? (o.value as string | number)
        : options[0].value
      return { type: 'choice', id, label, options, value }
    }
    case 'steps': {
      const count = integer(o.count, `${path}.count`, 2, 60)
      let labels: string[] | undefined
      if (o.labels !== undefined) {
        const raw = list(o.labels, `${path}.labels`, 0, 60)
        if (raw.length !== count) fail(`${path}.labels`, `${count}개여야 합니다`)
        labels = raw.map((l, i) => text(l, `${path}.labels[${i}]`, 0, 80))
      }
      return { type: 'steps', id, label, count, labels }
    }
    case 'timer': {
      const max = finite(o.max, `${path}.max`)
      if (max < 0.5 || max > 600) fail(`${path}.max`, '0.5–600 사이여야 합니다')
      let speed = 1
      if (o.speed !== undefined) {
        speed = finite(o.speed, `${path}.speed`)
        if (speed < 0.1 || speed > 10) fail(`${path}.speed`, '0.1–10 사이여야 합니다')
      }
      const loop = o.loop === undefined ? true : flag(o.loop, `${path}.loop`)
      return { type: 'timer', id, label, max, speed, loop }
    }
    default: {
      const value = o.value
      if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string')
        return fail(`${path}.type`, `알 수 없는 컨트롤: ${String(o.type)}`)
      if (typeof value === 'number' && !Number.isFinite(value)) fail(`${path}.value`, '숫자가 아닙니다')
      warnings.push(`${path}: 알 수 없는 컨트롤이라 값 ${String(value)}로 고정했습니다 (${String(o.type)})`)
      return { type: 'hidden', id, label, value }
    }
  }
}

function parseRoot(source: string): VizSpec {
  if (source.length > MAX_SOURCE_CHARS) fail('source', '시각화가 너무 깁니다')
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    throw new SpecError('JSON 형식이 잘못되었습니다')
  }
  const root = object(raw, 'root')
  if (typeof root.v !== 'number' || !Number.isInteger(root.v) || root.v < 1)
    fail('v', '1 이상 정수여야 합니다')
  const v = root.v as number
  if (v >= 2) throw new SpecError(`이 FASK 버전에서 열 수 없는 시각화입니다 (v${v})`)
  const title = text(root.title, 'title', 1, 80)
  const warnings: string[] = []

  const names = new Set<string>()
  const claim = (name: string, path: string): void => {
    if (!VIZ_ID.test(name)) fail(path, `쓸 수 없는 이름: ${name}`)
    if (RESERVED_NAMES.has(name)) fail(path, `예약된 이름: ${name}`)
    if (names.has(name)) fail(path, `중복된 이름: ${name}`)
    names.add(name)
  }
  const controls = optionalList(root.controls, 'controls', 8).map((c, i) => {
    const control = parseControl(c, `controls[${i}]`, warnings)
    claim(control.id, `controls[${i}].id`)
    return control
  })
  if (root.derived !== undefined && !isObject(root.derived)) fail('derived', '객체가 아닙니다')
  const derivedEntries = Object.entries((root.derived as Raw | undefined) ?? {})
  if (derivedEntries.length > 12) fail('derived', '0–12개여야 합니다')
  const derived = derivedEntries.map(([name, source]) => {
    const path = `derived.${name}`
    const fn = expr(source, path, new Set(names))
    claim(name, path)
    return { name, fn }
  })

  const scopes = new Map<string, ReadonlySet<string>>()
  const ctx: ParseCtx = {
    names,
    sliders: new Set(controls.filter((c) => c.type === 'slider').map((c) => c.id)),
    scope: (path, ...locals) => {
      const taken = locals.find((l) => names.has(l))
      if (taken !== undefined)
        fail(path, `이 보기에서 ${LOCAL_MEANING[taken] ?? '반복 번호'} 이름과 겹칩니다: ${taken}`)
      const key = locals.join(',')
      let set = scopes.get(key)
      if (!set) scopes.set(key, (set = new Set([...names, ...locals])))
      return set
    }
  }
  const views = list(root.views, 'views', 1, 4).map((view, i) => parseView(view, `views[${i}]`, ctx))

  const guide: GuideItem[] = []
  optionalList(root.guide, 'guide', Infinity).forEach((g, i) => {
    const path = `guide[${i}]`
    if (guide.length === 6) {
      warnings.push(`${path}: 과제는 6개까지입니다`)
      return
    }
    try {
      const o = object(g, path)
      guide.push({
        task: template(o.task, `${path}.task`, names),
        when: expr(o.when, `${path}.when`, names),
        explain: template(o.explain, `${path}.explain`, names)
      })
    } catch (e) {
      if (!(e instanceof SpecError)) throw e
      warnings.push(e.message)
    }
  })

  let predict: PredictItem | undefined
  if (root.predict !== undefined) {
    try {
      const o = object(root.predict, 'predict')
      const options = list(o.options, 'predict.options', 2, 4).map((x, i) =>
        template(x, `predict.options[${i}]`, names)
      )
      predict = {
        question: template(o.question, 'predict.question', names),
        options,
        answer: integer(o.answer, 'predict.answer', 0, options.length - 1),
        explain: template(o.explain, 'predict.explain', names)
      }
    } catch (e) {
      if (!(e instanceof SpecError)) throw e
      warnings.push(e.message)
    }
  }

  const cost =
    derived.reduce((s, d) => s + d.fn.nodes, 0) +
    guide.reduce((s, g) => s + g.when.nodes + g.task.nodes + g.explain.nodes, 0) +
    nodesOf(predict?.question, predict?.explain, ...(predict?.options ?? [])) +
    views.reduce((s, view) => s + viewCost(view), 0)
  if (cost > VIZ_COST_LIMIT) throw new SpecError(`시각화가 너무 복잡합니다 (계산량 ${cost})`)
  return { v, title, controls, derived, views, guide, predict, warnings, cost }
}

export function parseViz(
  source: string
): { ok: true; spec: VizSpec } | { ok: false; error: string } {
  try {
    return { ok: true, spec: parseRoot(source) }
  } catch (e) {
    if (e instanceof SpecError) return { ok: false, error: e.message }
    throw e
  }
}

/** A control's starting value: steps and timers start at 0. */
export function controlDefault(c: VizControl): VizValue {
  return c.type === 'steps' || c.type === 'timer' ? 0 : c.value
}

export function defaultValues(spec: VizSpec): Record<string, VizValue> {
  const values: Record<string, VizValue> = {}
  for (const c of spec.controls) values[c.id] = controlDefault(c)
  return values
}

/** Control values plus derived values in declaration order. Never throws (x/0 is Infinity). */
export function computeEnv(spec: VizSpec, values: Record<string, VizValue>): Env {
  const env: Env = {}
  for (const c of spec.controls) env[c.id] = Object.hasOwn(values, c.id) ? values[c.id] : controlDefault(c)
  for (const d of spec.derived) env[d.name] = d.fn(env)
  return env
}
