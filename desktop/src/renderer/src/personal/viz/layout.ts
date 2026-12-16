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

/** Where the ray from a box's center toward `to` leaves the box. */
function exit(box: Box, to: { x: number; y: number }): { x: number; y: number } {
  const dx = to.x - box.x
  const dy = to.y - box.y
  if (dx === 0 && dy === 0) return { x: box.x, y: box.y }
  const s = Math.min(
    dx === 0 ? Infinity : box.w / 2 / Math.abs(dx),
    dy === 0 ? Infinity : box.h / 2 / Math.abs(dy)
  )
  return { x: box.x + dx * s, y: box.y + dy * s }
}

const MARGIN = 12

/** Declaration order clockwise from 12 o'clock; edges bow away from the center. */
function cycleLayout(view: DiagramView): DiagramLayout {
  const widths = view.nodes.map((n) => nodeWidth(n.text))
  const n = view.nodes.length
  const radius = Math.max(80, (widths.reduce((s, w) => s + w, 0) + n * 24) / (2 * Math.PI))
  const maxW = Math.max(...widths)
  const pad = radius * 0.25 + MARGIN
  const cx = radius + maxW / 2 + pad
  const cy = radius + NODE_HEIGHT / 2 + pad
  const nodes = new Map<string, Box>()
  view.nodes.forEach((node, i) => {
    const a = -Math.PI / 2 + (2 * Math.PI * i) / n
    nodes.set(node.id, { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a), w: widths[i], h: NODE_HEIGHT })
  })
  const edges = view.edges.map((e) => {
    const a = nodes.get(e.from)!
    const b = nodes.get(e.to)!
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    const away = Math.hypot(mid.x - cx, mid.y - cy) || 1
    const ctrl = {
      x: mid.x + ((mid.x - cx) / away) * radius * 0.25,
      y: mid.y + ((mid.y - cy) / away) * radius * 0.25
    }
    const p0 = exit(a, ctrl)
    const p2 = exit(b, ctrl)
    return {
      d: `M${r2(p0.x)} ${r2(p0.y)}Q${r2(ctrl.x)} ${r2(ctrl.y)} ${r2(p2.x)} ${r2(p2.y)}`,
      labelAt: { x: 0.25 * p0.x + 0.5 * ctrl.x + 0.25 * p2.x, y: 0.25 * p0.y + 0.5 * ctrl.y + 0.25 * p2.y },
      back: false
    }
  })
  return { nodes, edges, width: 2 * cx, height: 2 * cy }
}

const ROW_HEIGHT = 64

/** Nodes centered in `at` cells; edges join the facing sides. */
function gridLayout(view: DiagramView): DiagramLayout {
  const cellW = Math.max(...view.nodes.map((n) => nodeWidth(n.text))) + 32
  const nodes = new Map<string, Box>()
  let cols = 1
  let rows = 1
  for (const n of view.nodes) {
    const [col, row] = n.at ?? [0, 0]
    cols = Math.max(cols, col + 1)
    rows = Math.max(rows, row + 1)
    nodes.set(n.id, {
      x: MARGIN + (col + 0.5) * cellW,
      y: MARGIN + (row + 0.5) * ROW_HEIGHT,
      w: nodeWidth(n.text),
      h: NODE_HEIGHT
    })
  }
  const edges = view.edges.map((e) => {
    const a = nodes.get(e.from)!
    const b = nodes.get(e.to)!
    const horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)
    const sx = horizontal ? Math.sign(b.x - a.x) || 1 : 0
    const sy = horizontal ? 0 : Math.sign(b.y - a.y) || 1
    const p0 = { x: a.x + (sx * a.w) / 2, y: a.y + (sy * a.h) / 2 }
    const p3 = { x: b.x - (sx * b.w) / 2, y: b.y - (sy * b.h) / 2 }
    const k = horizontal ? (p3.x - p0.x) / 2 : (p3.y - p0.y) / 2
    const c1 = horizontal ? { x: p0.x + k, y: p0.y } : { x: p0.x, y: p0.y + k }
    const c2 = horizontal ? { x: p3.x - k, y: p3.y } : { x: p3.x, y: p3.y - k }
    return {
      d: `M${r2(p0.x)} ${r2(p0.y)}C${r2(c1.x)} ${r2(c1.y)} ${r2(c2.x)} ${r2(c2.y)} ${r2(p3.x)} ${r2(p3.y)}`,
      labelAt: { x: (p0.x + p3.x) / 2, y: (p0.y + p3.y) / 2 },
      back: false
    }
  })
  return { nodes, edges, width: cols * cellW + 2 * MARGIN, height: rows * ROW_HEIGHT + 2 * MARGIN }
}

export function layoutDiagram(view: DiagramView): DiagramLayout {
  return view.layout === 'cycle'
    ? cycleLayout(view)
    : view.layout === 'grid'
      ? gridLayout(view)
      : flowLayout(view)
}
