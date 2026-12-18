// PDF attachment rules shared by main, renderer, and mobile. No Node or DOM APIs.
import type { PdfAttachment, PdfRef, Turn } from '../preload/personal'

export const MAX_PDF_BYTES = 15 * 1024 * 1024
/** Image plus PDF data-URL characters per model request; keeps the worst-case peer compute event under its 32 MiB buffer. */
export const MAX_BINARY_CHARS = 27_000_000
export const PDF_PREFIX = 'data:application/pdf;base64,'
export const PDF_INVALID = 'PDF 첨부 형식이나 크기를 확인해 주세요. (PDF 1개, 15MB까지)'

/** Decoded byte count of a PDF data URL; null unless it is canonical Base64 starting with `%PDF-` and within MAX_PDF_BYTES. */
export function pdfDataBytes(data: string): number | null {
  if (!data.startsWith(PDF_PREFIX)) return null
  const payload = data.slice(PDF_PREFIX.length)
  if (!payload.length || payload.length % 4) return null
  // `JVBERi` + [0-3] is the Base64 of `%PDF-` at byte 0.
  if (!/^JVBERi[0-3]/.test(payload) || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const bytes = (payload.length / 4) * 3 - padding
  return bytes <= MAX_PDF_BYTES ? bytes : null
}

/** Data-URL length of a PDF of `size` bytes. */
export const pdfDataChars = (size: number): number => PDF_PREFIX.length + Math.ceil(size / 3) * 4

export function validPdf(v: unknown): v is PdfAttachment {
  if (typeof v !== 'object' || v === null) return false
  const { name, data } = v as Record<string, unknown>
  return (
    typeof name === 'string' &&
    name.length >= 1 &&
    name.length <= 255 &&
    /\.pdf$/i.test(name) &&
    typeof data === 'string' &&
    pdfDataBytes(data) !== null
  )
}

export type PdfPlan =
  | { kind: 'none' }
  | { kind: 'new' }
  | { kind: 'carry'; ref: PdfRef }
  | { kind: 'omit'; ref: PdfRef }
  | { kind: 'off'; ref: PdfRef }

/**
 * Which PDF one request carries: the current one, else the conversation's newest earlier PDF (any
 * turn status) unless the user turned re-sending off or it would push image plus PDF over the cap.
 * `earlier` runs oldest → newest; `carry` is this request's own choice, overriding the recorded one.
 */
export function planPdf(
  current: boolean,
  earlier: readonly Pick<Turn, 'pdf' | 'carryPdf'>[],
  imageChars: number,
  carry?: boolean
): PdfPlan {
  if (current) return { kind: 'new' }
  let i = earlier.length - 1
  while (i >= 0 && !earlier[i].pdf) i--
  if (i < 0) return { kind: 'none' }
  const ref = earlier[i].pdf as PdfRef
  let decider: boolean | undefined
  for (let j = earlier.length - 1; j > i && decider === undefined; j--)
    decider = earlier[j].carryPdf
  if (!(carry ?? decider ?? true)) return { kind: 'off', ref }
  if (pdfDataChars(ref.size) + imageChars > MAX_BINARY_CHARS) return { kind: 'omit', ref }
  return { kind: 'carry', ref }
}

export const pdfSent = (p: PdfPlan): boolean => p.kind === 'new' || p.kind === 'carry'
