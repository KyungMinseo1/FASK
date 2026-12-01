export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** Alpha-blends 4-byte `ink` pixels (size inkRect.width×inkRect.height) onto `background` (row width `backgroundWidth`) at inkRect.x/y, in place; alpha channel untouched. */
export function compositeInk(background: Uint8Array, backgroundWidth: number, ink: Uint8Array, inkRect: PixelRect): void {
  for (let y = 0; y < inkRect.height; y++)
    for (let x = 0; x < inkRect.width; x++) {
      const f = (y * inkRect.width + x) * 4
      const alpha = ink[f + 3] / 255
      if (!alpha) continue
      const b = ((y + inkRect.y) * backgroundWidth + x + inkRect.x) * 4
      for (let c = 0; c < 3; c++) background[b + c] = Math.round(ink[f + c] * alpha + background[b + c] * (1 - alpha))
    }
}
