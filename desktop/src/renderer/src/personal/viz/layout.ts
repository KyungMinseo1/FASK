// Diagram placement, computed once per spec; nodes hidden by `show` keep their place.
import { Graph, layout } from '@dagrejs/dagre'
import type { DiagramView } from './spec'

export interface Box {
  x: number
  y: number
  w: number
  h: number
}
export interface DiagramLayout {
  /** Node centers and sizes. */
  nodes: Map<string, Box>
  /** In the order of `view.edges`. */
  edges: { d: string; labelAt: { x: number; y: number }; back: boolean }[]
  width: number
  height: number
}

export const NODE_HEIGHT = 32
export const nodeWidth = (label: string): number =>
  Math.min(Math.max([...label].length * 8 + 24, 72), 200)

const r2 = (v: number): number => Math.round(v * 100) / 100

/** Catmull-Rom spline through the points as cubic Béziers. */
export function smoothPath(points: { x: number; y: number }[], closed: boolean): string {
  const n = points.length
  if (n === 0) return ''
  if (n === 1) return `M${r2(points[0].x)} ${r2(points[0].y)}`
  if (n === 2 && !closed)
    return `M${r2(points[0].x)} ${r2(points[0].y)}L${r2(points[1].x)} ${r2(points[1].y)}`
  const at = (i: number): { x: number; y: number } =>
    closed ? points[((i % n) + n) % n] : points[Math.min(Math.max(i, 0), n - 1)]
  let d = `M${r2(points[0].x)} ${r2(points[0].y)}`
  const last = closed ? n : n - 1
  for (let i = 0; i < last; i++) {
    const p0 = at(i - 1)
    const p1 = at(i)
    const p2 = at(i + 1)
    const p3 = at(i + 2)
    const c1x = p1.x + (p2.x - p0.x) / 6
    const c1y = p1.y + (p2.y - p0.y) / 6
    const c2x = p2.x - (p3.x - p1.x) / 6
    const c2y = p2.y - (p3.y - p1.y) / 6
    d += `C${r2(c1x)} ${r2(c1y)} ${r2(c2x)} ${r2(c2y)} ${r2(p2.x)} ${r2(p2.y)}`
  }
  return closed ? `${d}Z` : d
}

function flowLayout(view: DiagramView): DiagramLayout {
  const g = new Graph({ multigraph: true })
  g.setGraph({
    rankdir: view.direction,
    nodesep: 16,
    ranksep: 48,
    edgesep: 12,
    marginx: 8,
    marginy: 8
  })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of view.nodes) g.setNode(n.id, { width: nodeWidth(n.text), height: NODE_HEIGHT })
  view.edges.forEach((e, i) => {
    g.setEdge(
      e.from,
      e.to,
      e.text
        ? { width: [...e.text].length * 7 + 8, height: 16, labelpos: 'c' }
        : { width: 0, height: 0 },
      String(i)
    )
  })
  layout(g)
  const nodes = new Map<string, Box>()
  for (const n of view.nodes) {
    const v = g.node(n.id)
    nodes.set(n.id, { x: v.x ?? 0, y: v.y ?? 0, w: v.width, h: v.height })
  }
  const edges = view.edges.map((e, i) => {
    const label = g.edge({ v: e.from, w: e.to, name: String(i) })
    const points = label?.points ?? []
    const a = nodes.get(e.from)!
    const b = nodes.get(e.to)!
    const back = view.direction === 'LR' ? b.x < a.x : b.y < a.y
    const mid = points[Math.floor(points.length / 2)] ?? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    return {
      d: smoothPath(points, false),
      labelAt: { x: label?.x ?? mid.x, y: label?.y ?? mid.y },
      back
    }
  })
  const graph = g.graph()
  return { nodes, edges, width: graph.width ?? 0, height: graph.height ?? 0 }
}

export function layoutDiagram(view: DiagramView): DiagramLayout {
  return flowLayout(view)
}
