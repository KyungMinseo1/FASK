import { useEffect, useRef } from 'react'

/**
 * Pointer handlers for dragging inside an SVG: the pointer is captured on press, and moves are
 * delivered at most once per animation frame, converted to the SVG's user coordinates.
 */
export function useSvgDrag(
  svgRef: React.RefObject<SVGSVGElement | null>,
  onMove: (pt: { x: number; y: number }) => void
): {
  onPointerDown: (e: React.PointerEvent<SVGElement>) => void
  onPointerMove: (e: React.PointerEvent<SVGElement>) => void
  onPointerUp: (e: React.PointerEvent<SVGElement>) => void
} {
  const latest = useRef<{ x: number; y: number } | null>(null)
  const frame = useRef(0)
  const dragging = useRef(false)
  const move = useRef(onMove)
  move.current = onMove
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const queue = (e: React.PointerEvent<SVGElement>): void => {
    latest.current = { x: e.clientX, y: e.clientY }
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      const svg = svgRef.current
      const matrix = svg?.getScreenCTM()
      if (!svg || !matrix || !latest.current) return
      const p = new DOMPoint(latest.current.x, latest.current.y).matrixTransform(matrix.inverse())
      move.current({ x: p.x, y: p.y })
    })
  }
  return {
    onPointerDown: (e) => {
      dragging.current = true
      e.currentTarget.setPointerCapture(e.pointerId)
      e.preventDefault()
      queue(e)
    },
    onPointerMove: (e) => {
      if (dragging.current) queue(e)
    },
    onPointerUp: (e) => {
      dragging.current = false
      if (e.currentTarget.hasPointerCapture(e.pointerId))
        e.currentTarget.releasePointerCapture(e.pointerId)
    }
  }
}
