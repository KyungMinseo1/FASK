// One component per view type. Each draws only what geometry.ts computes; colors come from theme
// variables. Data elements carry `viz-data` (axes and grids do not) for the render inspection.
import { memo, useId, useMemo, useRef } from 'react'
import { useT } from '../../../../shared/i18n/react'
import { formatValue, type Env } from './expr'
import {
  PLOT,
  barsGeometry,
  cellsGeometry,
  diagramState,
  expandShapes,
  heatmapGeometry,
  plotGeometry,
  plotScale,
  tableRows,
  timelineState,
  viewVisible,
  type ExpandedShape
} from './geometry'
import { layoutDiagram, smoothPath } from './layout'
import { useSvgDrag } from './drag'
import { TemplateText } from './math'
import type {
  BarsView,
  CellsView,
  DiagramView,
  HeatmapView,
  ParsedView,
  PlotView,
  SceneTone,
  SceneView,
  TableView,
  TextView,
  TimelineView,
  ViewType
} from './spec'
import { vizErrorText } from './errors'

/** Moves a slider to a dragged value (clamped and snapped by the caller). */
export type DragSet = (id: string, value: number) => void
interface ViewProps<V> {
  view: V
  env: Env
  onDrag: DragSet
}
type ViewComponent = (props: ViewProps<never>) => React.JSX.Element | null

const SERIES = ['var(--primary)', 'var(--tag)', 'var(--ink-muted)', 'var(--ink)']

/** A document-unique id usable inside `url(#…)` without escaping. */
function useSvgId(): string {
  return `viz${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
}

function Arrowhead({ id }: { id: string }): React.JSX.Element {
  return (
    <marker id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path className="viz-arrow" d="M0 0L10 5L0 10z" />
    </marker>
  )
}

function DragPoint({
  svg,
  x,
  y,
  onMove
}: {
  svg: React.RefObject<SVGSVGElement | null>
  x: number
  y: number
  onMove: (pt: { x: number; y: number }) => void
}): React.JSX.Element {
  const handlers = useSvgDrag(svg, onMove)
  return (
    <g className="viz-drag" {...handlers}>
      <circle cx={x} cy={y} r={22} fill="transparent" />
      <circle className="viz-data viz-point" cx={x} cy={y} r={7} />
    </g>
  )
}

function PlotViewComponent({ view, env, onDrag }: ViewProps<PlotView>): React.JSX.Element {
  const svg = useRef<SVGSVGElement>(null)
  const id = useSvgId()
  const geometry = useMemo(() => plotGeometry(view, env), [view, env])
  const scale = useMemo(() => plotScale(view), [view])
  const ticks = (lo: number, hi: number): number[] =>
    [0, 1, 2, 3, 4].map((k) => lo + ((hi - lo) * k) / 4)
  const left = PLOT.left
  const right = PLOT.w - PLOT.right
  const top = PLOT.top
  const bottom = PLOT.h - PLOT.bottom
  return (
    <svg ref={svg} className="viz-svg viz-plot" viewBox={`0 0 ${PLOT.w} ${PLOT.h}`}>
      <defs>
        <clipPath id={`${id}clip`}>
          <rect x={left} y={top} width={right - left} height={bottom - top} />
        </clipPath>
        <Arrowhead id={`${id}arrow`} />
      </defs>
      <g className="viz-axis">
        {ticks(...view.x).map((v) => (
          <g key={`x${v}`}>
            <line x1={scale.sx(v)} x2={scale.sx(v)} y1={top} y2={bottom} className="viz-grid" />
            <text x={scale.sx(v)} y={bottom + 16} textAnchor="middle">
              {formatValue(v)}
            </text>
          </g>
        ))}
        {ticks(...view.y).map((v) => (
          <g key={`y${v}`}>
            <line x1={left} x2={right} y1={scale.sy(v)} y2={scale.sy(v)} className="viz-grid" />
            <text x={left - 6} y={scale.sy(v) + 4} textAnchor="end">
              {formatValue(v)}
            </text>
          </g>
        ))}
        {view.x[0] < 0 && view.x[1] > 0 && (
          <line x1={scale.sx(0)} x2={scale.sx(0)} y1={top} y2={bottom} className="viz-zero" />
        )}
        {view.y[0] < 0 && view.y[1] > 0 && (
          <line x1={left} x2={right} y1={scale.sy(0)} y2={scale.sy(0)} className="viz-zero" />
        )}
        {view.xLabel && (
          <text x={right} y={bottom - 6} textAnchor="end" className="viz-axis-label">
            {view.xLabel}
          </text>
        )}
        {view.yLabel && (
          <text x={left + 6} y={top + 14} className="viz-axis-label">
            {view.yLabel}
          </text>
        )}
      </g>
      <g clipPath={`url(#${id}clip)`}>
        {geometry.paths.map(
          (p) =>
            p.d && (
              <path
                key={p.series}
                className="viz-data viz-line"
                d={p.d}
                stroke={SERIES[p.series % SERIES.length]}
                strokeWidth={p.width}
                strokeDasharray={p.dash ? '6 5' : undefined}
              />
            )
        )}
        {geometry.segments.map((s, i) => (
          <line
            key={i}
            className="viz-data viz-line"
            x1={s.x1}
            y1={s.y1}
            x2={s.x2}
            y2={s.y2}
            stroke="var(--ink)"
            strokeWidth={s.width}
            strokeDasharray={s.dash ? '6 5' : undefined}
            markerEnd={s.arrow ? `url(#${id}arrow)` : undefined}
          />
        ))}
        {geometry.points.map((p, i) =>
          p.drag ? (
            <DragPoint
              key={i}
              svg={svg}
              x={p.x}
              y={p.y}
              onMove={(pt) => {
                if (p.drag?.x) onDrag(p.drag.x, scale.ix(pt.x))
                if (p.drag?.y) onDrag(p.drag.y, scale.iy(pt.y))
              }}
            />
          ) : (
            <circle key={i} className="viz-data viz-point" cx={p.x} cy={p.y} r={5} />
          )
        )}
      </g>
      <g className="viz-labels">
        {geometry.segments.map(
          (s, i) =>
            s.label && (
              <text key={i} x={(s.x1 + s.x2) / 2} y={(s.y1 + s.y2) / 2 - 6} textAnchor="middle">
                {s.label}
              </text>
            )
        )}
        {geometry.points.map(
          (p, i) =>
            p.label && (
              <text key={i} x={p.x + 10} y={p.y - 10}>
                {p.label}
              </text>
            )
        )}
      </g>
      {view.functions.some((f) => f.label) && (
        <g className="viz-legend">
          {view.functions.map(
            (f, i) =>
              f.label && (
                <text key={i} x={right - 4} y={top + 16 + i * 16} textAnchor="end" fill={SERIES[i % SERIES.length]}>
                  {f.label}
                </text>
              )
          )}
        </g>
      )}
    </svg>
  )
}

function DiagramViewComponent({ view, env }: ViewProps<DiagramView>): React.JSX.Element {
  const id = useSvgId()
  const layout = useMemo(() => layoutDiagram(view), [view])
  const state = useMemo(() => diagramState(view, env), [view, env])
  return (
    <svg
      className="viz-svg viz-diagram"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      style={{ maxWidth: layout.width }}
    >
      <defs>
        <Arrowhead id={`${id}arrow`} />
      </defs>
      {state.edges.map((e) => {
        if (!e.visible) return null
        const geo = layout.edges[e.index]
        return (
          <g key={e.index} className={`viz-edge${e.on ? ' on' : ''}`}>
            <path
              d={geo.d}
              className={geo.back || view.edges[e.index].dash ? 'dash' : undefined}
              markerEnd={`url(#${id}arrow)`}
            />
            {e.label && (
              <text x={geo.labelAt.x} y={geo.labelAt.y + 4} textAnchor="middle">
                {e.label}
              </text>
            )}
          </g>
        )
      })}
      {state.nodes.map((n) => {
        if (!n.visible) return null
        const box = layout.nodes.get(n.id)!
        return (
          <g key={n.id} className={`viz-node${n.on ? ' on' : ''}`}>
            <rect
              className="viz-data"
              x={box.x - box.w / 2}
              y={box.y - box.h / 2}
              width={box.w}
              height={box.h}
              rx={8}
            />
            <text x={box.x} y={box.y + 4.5} textAnchor="middle">
              {n.label}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

function CellsViewComponent({ view, env }: ViewProps<CellsView>): React.JSX.Element {
  const g = useMemo(() => cellsGeometry(view, env), [view, env])
  return (
    <div className="viz-cells">
      {g.cells.map((c, i) => {
        const pointers = g.pointers.filter((p) => p.at === i)
        return (
          <div key={i} className="viz-cell-col">
            {view.pointers.length > 0 && (
              <span className="viz-pointer">
                {pointers.length > 0 && (
                  <>
                    {pointers.map((p) => p.label).join(', ')}
                    <i aria-hidden />
                  </>
                )}
              </span>
            )}
            <span className={`viz-data viz-cell${c.on ? ' on' : ''}`}>{c.text}</span>
            <span className="viz-cell-index">{i}</span>
          </div>
        )
      })}
    </div>
  )
}

function BarsViewComponent({ view, env }: ViewProps<BarsView>): React.JSX.Element {
  const g = useMemo(() => barsGeometry(view, env), [view, env])
  const span = g.max - g.min
  const zero = (-g.min / span) * 100
  return (
    <div className="viz-bars">
      {g.items.map((it, i) => (
        <div key={i} className={`viz-bar-row${it.on ? ' on' : ''}`}>
          <span className="viz-bar-label">{it.label}</span>
          <span className="viz-bar-track">
            <span className="viz-bar-zero" style={{ left: `${zero}%` }} />
            {it.value !== null && (
              <span
                className="viz-data viz-bar"
                style={{
                  left: `${zero}%`,
                  width: '100%',
                  transformOrigin: 'left',
                  transform: `scaleX(${it.value / span})`
                }}
              />
            )}
          </span>
          <span className="viz-bar-value">
            {it.value === null ? '—' : formatValue(it.value)}
            {it.value !== null && view.unit ? ` ${view.unit}` : ''}
          </span>
        </div>
      ))}
    </div>
  )
}

function TableViewComponent({ view, env }: ViewProps<TableView>): React.JSX.Element {
  const rows = useMemo(() => tableRows(view, env), [view, env])
  return (
    <div className="markdown-table">
      <table>
        <thead>
          <tr>
            {view.columns.map((c, i) => (
              <th key={i}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.index} className={r.on ? 'on' : undefined}>
              {view.rows[r.index].cells.map((c, j) => (
                <td key={j}>
                  <TemplateText template={c} env={env} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function TextViewComponent({ view, env }: ViewProps<TextView>): React.JSX.Element {
  return (
    <p className={`viz-text${view.tone === 'key' ? ' key' : ''}`}>
      <TemplateText template={view.text} env={env} />
    </p>
  )
}

function TimelineViewComponent({ view, env }: ViewProps<TimelineView>): React.JSX.Element {
  const events = useMemo(() => timelineState(view, env), [view, env])
  return (
    <ol className="viz-timeline">
      {events.map((e, i) => (
        <li key={i} className={e.on ? 'on' : undefined}>
          <span className="viz-time">{e.time}</span>
          <div>
            <span className="viz-event-label">
              <TemplateText template={view.events[i].label} env={env} />
            </span>
            {view.events[i].detail && (
              <span className="viz-event-detail">
                <TemplateText template={view.events[i].detail!} env={env} />
              </span>
            )}
          </div>
        </li>
      ))}
    </ol>
  )
}

function HeatmapViewComponent({ view, env }: ViewProps<HeatmapView>): React.JSX.Element {
  const g = useMemo(() => heatmapGeometry(view, env), [view, env])
  const labelW = Math.max(24, Math.max(...view.rows.map((r) => [...r].length)) * 7 + 12)
  const headerH = 22
  const cellW = Math.min(Math.max((480 - labelW) / view.cols.length, 24), 56)
  const cellH = 28
  const width = labelW + cellW * view.cols.length
  const height = headerH + cellH * view.rows.length
  return (
    <svg className="viz-svg viz-heatmap" viewBox={`0 0 ${width} ${height}`} style={{ maxWidth: width * 1.25 }}>
      {view.cols.map((c, i) => (
        <text key={`c${i}`} x={labelW + (i + 0.5) * cellW} y={headerH - 7} textAnchor="middle">
          {c}
        </text>
      ))}
      {view.rows.map((r, i) => (
        <text key={`r${i}`} x={labelW - 6} y={headerH + (i + 0.5) * cellH + 4} textAnchor="end">
          {r}
        </text>
      ))}
      {g.cells.map((x) => {
        const cx = labelW + x.c * cellW
        const cy = headerH + x.r * cellH
        return (
          <g key={`${x.r}:${x.c}`}>
            <rect
              className={`viz-data viz-heat${x.on ? ' on' : ''}`}
              x={cx + 1}
              y={cy + 1}
              width={cellW - 2}
              height={cellH - 2}
              rx={3}
              style={{
                fill:
                  x.value === null
                    ? 'var(--surface-1)'
                    : `color-mix(in srgb, var(--primary) ${Math.round(8 + 80 * x.t)}%, var(--surface-1))`
              }}
            />
            {(view.labels || x.value === null) && (
              <text
                className="viz-heat-label"
                x={cx + cellW / 2}
                y={cy + cellH / 2 + 4}
                textAnchor="middle"
                style={{ fill: x.value !== null && x.t > 0.5 ? 'var(--on-primary)' : 'var(--ink)' }}
              >
                {x.value === null ? '—' : formatValue(x.value)}
              </text>
            )}
          </g>
        )
      })}
    </svg>
  )
}

const TONE: Record<SceneTone, string> = {
  ink: 'var(--ink)',
  muted: 'var(--ink-muted)',
  primary: 'var(--primary)',
  tag: 'var(--tag)'
}

function SceneShapeElement({
  s,
  svg,
  arrow,
  onDrag
}: {
  s: ExpandedShape
  svg: React.RefObject<SVGSVGElement | null>
  arrow: string
  onDrag: DragSet
}): React.JSX.Element {
  const color = s.on ? 'var(--primary)' : TONE[s.tone]
  const stroke = {
    stroke: color,
    strokeWidth: s.on ? s.width + 1 : s.width,
    strokeDasharray: s.dash ? '6 5' : undefined,
    opacity: s.opacity
  }
  const fill = (on: boolean): string => (on ? `color-mix(in srgb, ${color} 12%, transparent)` : 'none')
  const className = `viz-data viz-shape${s.on ? ' on' : ''}`
  const drag = s.shape === 'rect' || s.shape === 'circle' ? s.drag : undefined
  const handlers = useSvgDrag(svg, (pt) => {
    if (drag?.x) onDrag(drag.x, pt.x)
    if (drag?.y) onDrag(drag.y, pt.y)
  })
  const dragProps = drag ? { ...handlers, className: `${className} viz-drag` } : { className }
  switch (s.shape) {
    case 'rect':
      return (
        <g>
          <rect {...dragProps} x={s.x} y={s.y} width={s.w} height={s.h} rx={3} style={{ ...stroke, fill: fill(s.fill) }} />
          {s.label && (
            <text className="viz-shape-label" x={s.x + s.w / 2} y={s.y + s.h / 2 + 4} textAnchor="middle">
              {s.label}
            </text>
          )}
        </g>
      )
    case 'circle':
      return (
        <g>
          <circle {...dragProps} cx={s.x} cy={s.y} r={s.r} style={{ ...stroke, fill: fill(s.fill) }} />
          {s.label && (
            <text className="viz-shape-label" x={s.x} y={s.y + 4} textAnchor="middle">
              {s.label}
            </text>
          )}
        </g>
      )
    case 'line':
      return (
        <line
          className={className}
          x1={s.x1}
          y1={s.y1}
          x2={s.x2}
          y2={s.y2}
          style={stroke}
          markerEnd={s.arrow ? `url(#${arrow})` : undefined}
        />
      )
    case 'poly':
      return (
        <path
          className={className}
          d={`M${s.points.map((p) => `${p.x} ${p.y}`).join('L')}${s.closed ? 'Z' : ''}`}
          style={{ ...stroke, fill: fill(s.fill) }}
        />
      )
    case 'curve':
      return (
        <path
          className={className}
          d={smoothPath(s.points, s.closed)}
          style={{ ...stroke, fill: fill(s.fill) }}
          markerEnd={s.arrow ? `url(#${arrow})` : undefined}
        />
      )
    case 'text':
      return (
        <text className={className} x={s.x} y={s.y} style={{ fill: color, fontSize: s.size, opacity: s.opacity }}>
          {s.text}
        </text>
      )
  }
}

function SceneViewComponent({ view, env, onDrag }: ViewProps<SceneView>): React.JSX.Element {
  const t = useT()
  const svg = useRef<SVGSVGElement>(null)
  const id = useSvgId()
  const { shapes, truncated } = useMemo(() => expandShapes(view, env), [view, env])
  return (
    <>
      <svg ref={svg} className="viz-svg viz-scene" viewBox={`0 0 ${view.w} ${view.h}`} style={{ maxWidth: view.w * 1.5 }}>
        <defs>
          <Arrowhead id={`${id}arrow`} />
        </defs>
        {shapes.map((s) => (
          <SceneShapeElement key={s.key} s={s} svg={svg} arrow={`${id}arrow`} onDrag={onDrag} />
        ))}
      </svg>
      {truncated && <p className="viz-truncated">{t('일부만 표시')}</p>}
    </>
  )
}

function Unsupported({ view }: ViewProps<{ name?: string }>): React.JSX.Element {
  const t = useT()
  return (
    <div className="viz-view-error">
      {t('이 버전에서 지원하지 않는 보기입니다 ({{name}})', { name: view.name ?? '' })}
    </div>
  )
}

export const VIEW_COMPONENTS = {
  plot: PlotViewComponent,
  diagram: DiagramViewComponent,
  cells: CellsViewComponent,
  bars: BarsViewComponent,
  timeline: TimelineViewComponent,
  table: TableViewComponent,
  text: TextViewComponent,
  heatmap: HeatmapViewComponent,
  scene: SceneViewComponent
} satisfies Record<ViewType, ViewComponent>

/** One view in its frame; hidden while its `show` is false. */
export const VizView = memo(function VizView({
  view,
  env,
  onDrag
}: ViewProps<ParsedView>): React.JSX.Element | null {
  const t = useT()
  if (!viewVisible(view, env)) return null
  const body =
    view.type === 'invalid' ? (
      <div className="viz-view-error">
        {t('이 보기를 표시하지 못했습니다: {{error}}', { error: vizErrorText(t, view.error) })}
      </div>
    ) : view.type === 'unsupported' ? (
      <Unsupported view={view} env={env} onDrag={onDrag} />
    ) : (
      (() => {
        const Component = VIEW_COMPONENTS[view.type] as (props: ViewProps<ParsedView>) => React.JSX.Element
        return <Component view={view} env={env} onDrag={onDrag} />
      })()
    )
  return (
    <div className="viz-view" data-type={view.type === 'unsupported' ? view.name : view.type}>
      {view.title && <h5 className="viz-view-title">{view.title}</h5>}
      {body}
    </div>
  )
})
