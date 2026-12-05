import { useRef } from 'react'
import { RESIZE_DIRS, resizeRect, type PanelRect, type ResizeDir } from './panelResize'

/**
 * Invisible strips along a floating panel's four edges and corners; dragging one resizes the panel
 * while the opposite side stays put. Render as direct children of the panel element.
 */
export default function PanelResizeEdges({
  min,
  onResize,
  onInteraction
}: {
  min: { width: number; height: number }
  onResize: (rect: PanelRect) => void
  /** True while an edge is dragged, so the overlay keeps the pointer outside hit regions. */
  onInteraction: (active: boolean) => void
}): React.JSX.Element {
  const drag = useRef<{ dir: ResizeDir; x: number; y: number; rect: PanelRect } | null>(null)
  const end = (): void => {
    drag.current = null
    onInteraction(false)
  }
  return (
    <>
      {RESIZE_DIRS.map((dir) => (
        <div
          key={dir}
          className={`panel-edge ${dir}`}
          aria-hidden="true"
          onPointerDown={(e) => {
            e.preventDefault()
            e.stopPropagation()
            e.currentTarget.setPointerCapture(e.pointerId)
            const r = e.currentTarget.parentElement!.getBoundingClientRect()
            drag.current = {
              dir,
              x: e.clientX,
              y: e.clientY,
              rect: { x: r.left, y: r.top, width: r.width, height: r.height }
            }
            onInteraction(true)
          }}
          onPointerMove={(e) => {
            const d = drag.current
            if (!d) return
            onResize(
              resizeRect(d.rect, d.dir, e.clientX - d.x, e.clientY - d.y, min, {
                width: innerWidth,
                height: innerHeight
              })
            )
          }}
          onPointerUp={end}
          onPointerCancel={end}
        />
      ))}
    </>
  )
}
