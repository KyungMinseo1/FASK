// What one turn's attachments add to the answer request: text for documents and PDF names, file parts for the model.
import type { PdfAttachment, PdfCarry, Turn } from '../preload/personal'
import type { WireMessage } from './local-api'
import { prompt, type PromptLanguage } from './prompts'

/** A turn's question plus its text files and the name of its PDF. */
export function turnText(
  t: Pick<Turn, 'sent' | 'documents' | 'pdf'>,
  lang: PromptLanguage
): string {
  return (
    t.sent +
    (t.documents.length
      ? `\n\n${prompt(lang, 'attachments', { documents: JSON.stringify(t.documents) })}`
      : '') +
    (t.pdf ? `\n\n${prompt(lang, 'attachment-pdf', { name: t.pdf.name })}` : '')
  )
}

/** Tells the model whether the conversation's earlier PDF rides along with this message. */
export function carryNote(carry: PdfCarry | undefined, lang: PromptLanguage): string {
  if (!carry) return ''
  return `\n\n${prompt(lang, carry.sent ? 'attachment-pdf-carried' : 'attachment-pdf-omitted', { name: carry.name })}`
}

/** Plain text without binaries (byte-identical to before PDFs); otherwise text, image, then file parts. */
export function userContent(
  text: string,
  image: string | undefined,
  pdf: PdfAttachment | null
): WireMessage['content'] {
  if (!image && !pdf) return text
  return [
    { type: 'text', text },
    ...(image ? [{ type: 'image_url', image_url: { url: image } }] : []),
    ...(pdf ? [{ type: 'file', file: { filename: pdf.name, file_data: pdf.data } }] : [])
  ]
}
