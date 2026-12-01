import test from 'node:test'
import assert from 'node:assert/strict'
import type { DisplayInfo } from '../src/preload/personal'
import { selectCaptureDisplay } from '../src/shared/capture'
import { compositeInk } from '../src/main/ink-composite'

const display = (id: number): DisplayInfo => ({
  id,
  label: `Monitor ${id}`,
  width: 1920,
  height: 1080
})

test('selectCaptureDisplay keeps a valid preferred monitor', () => {
  assert.equal(selectCaptureDisplay([display(1), display(2)], 2), 2)
})

test('selectCaptureDisplay keeps monitor ID zero', () => {
  assert.equal(selectCaptureDisplay([display(1), display(0)], 0), 0)
})

test('selectCaptureDisplay selects the sole monitor when the preferred ID is missing', () => {
  assert.equal(selectCaptureDisplay([display(2)], 99), 2)
  assert.equal(selectCaptureDisplay([display(2)], undefined), 2)
})

test('selectCaptureDisplay requires selection among multiple monitors when the preferred ID is missing', () => {
  assert.equal(selectCaptureDisplay([display(1), display(2)], 99), undefined)
  assert.equal(selectCaptureDisplay([display(1), display(2)], undefined), undefined)
})

test('selectCaptureDisplay returns no selection when no monitors are connected', () => {
  assert.equal(selectCaptureDisplay([], 1), undefined)
  assert.equal(selectCaptureDisplay([], undefined), undefined)
})

const pixel = (buffer: Uint8Array, width: number, x: number, y: number): number[] =>
  Array.from(buffer.subarray((y * width + x) * 4, (y * width + x) * 4 + 4))

test('compositeInk blends opaque ink at its offset and skips transparent pixels', () => {
  const bg = new Uint8Array(4 * 3 * 4)
  for (let i = 0; i < bg.length; i += 4) bg.set([10, 20, 30, 255], i)
  const ink = new Uint8Array([255, 0, 0, 255, 0, 0, 200, 0])
  compositeInk(bg, 4, ink, { x: 1, y: 2, width: 2, height: 1 })
  for (let y = 0; y < 3; y++)
    for (let x = 0; x < 4; x++)
      assert.deepEqual(pixel(bg, 4, x, y), x === 1 && y === 2 ? [255, 0, 0, 255] : [10, 20, 30, 255], `(${x},${y})`)
})

test('compositeInk alpha-blends partially transparent ink', () => {
  const bg = new Uint8Array(4 * 3 * 4)
  for (let i = 0; i < bg.length; i += 4) bg.set([10, 20, 30, 255], i)
  compositeInk(bg, 4, new Uint8Array([200, 200, 200, 128]), { x: 0, y: 0, width: 1, height: 1 })
  const a = 128 / 255
  assert.deepEqual(pixel(bg, 4, 0, 0), [
    Math.round(200 * a + 10 * (1 - a)),
    Math.round(200 * a + 20 * (1 - a)),
    Math.round(200 * a + 30 * (1 - a)),
    255
  ])
  assert.deepEqual(pixel(bg, 4, 1, 0), [10, 20, 30, 255])
})
