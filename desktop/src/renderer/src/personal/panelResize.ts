/** Which edge or corner of a floating panel is dragged. */
export type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'
export const RESIZE_DIRS: readonly ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
export type PanelRect = { x: number; y: number; width: number; height: number }

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

/**
 * The panel rect after dragging `dir` by (dx, dy) from `start`. The opposite edge stays put; size is
 * kept at least `min` (shrunk to fit a small screen) and the moved edge stays `margin` inside the view.
 */
export function resizeRect(
  start: PanelRect,
  dir: ResizeDir,
  dx: number,
  dy: number,
  min: { width: number; height: number },
  view: { width: number; height: number },
  margin = 8
): PanelRect {
  const minW = Math.min(min.width, view.width - 2 * margin)
  const minH = Math.min(min.height, view.height - 2 * margin)
  let { x, y, width, height } = start
  if (dir.includes('e')) width = clamp(start.width + dx, minW, view.width - margin - start.x)
  else if (dir.includes('w')) {
    const right = start.x + start.width
    width = clamp(start.width - dx, minW, right - margin)
    x = right - width
  }
  if (dir.includes('s')) height = clamp(start.height + dy, minH, view.height - margin - start.y)
  else if (dir.includes('n')) {
    const bottom = start.y + start.height
    height = clamp(start.height - dy, minH, bottom - margin)
    y = bottom - height
  }
  return { x, y, width, height }
}
