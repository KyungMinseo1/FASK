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
  plotGeometry,
  plotScale,
  tableRows,
  viewVisible
} from './geometry'
import { layoutDiagram } from './layout'
import { useSvgDrag } from './drag'
import type {
  BarsView,
  CellsView,
  DiagramView,
  ParsedView,
  PlotView,
  TableView,
  TextView,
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
          {rows.map((r, i) => (
            <tr key={i} className={r.on ? 'on' : undefined}>
              {r.cells.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function TextViewComponent({ view, env }: ViewProps<TextView>): React.JSX.Element {
  return <p className={`viz-text${view.tone === 'key' ? ' key' : ''}`}>{view.text.plain(env)}</p>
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
  timeline: Unsupported,
  table: TableViewComponent,
  text: TextViewComponent,
  heatmap: Unsupported,
  scene: Unsupported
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
