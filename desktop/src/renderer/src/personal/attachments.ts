import type { PdfAttachment, TextAttachment } from '../../../preload/personal'
import { t } from '../../../shared/i18n'
import { PDF_PREFIX } from '../../../shared/pdf'

export const attachmentAccept =
  'image/png,image/jpeg,image/webp,image/gif,application/pdf,.pdf,.txt,.md,.json,.csv,.tsv,.js,.ts,.tsx,.jsx,.py,.c,.cpp,.h,.html,.css,.yaml,.yml,.log,.sql,.rs,.go,.java,.sh,.toml,.xml'
export async function readAttachment(
  file: File
): Promise<{ image?: string; document?: TextAttachment; pdf?: PdfAttachment }> {
  if (file.size > 15 * 1024 * 1024)
    throw new Error(t('{{name}}: 첨부는 파일당 15MB까지 지원합니다.', { name: file.name }))
  const pdfName = /\.pdf$/i.test(file.name)
  if (pdfName || file.type === 'application/pdf') {
    const notPdf = (): Error => new Error(t('{{name}}: PDF 파일 형식이 아닙니다.', { name: file.name }))
    if (!pdfName || (file.type !== 'application/pdf' && file.type !== '')) throw notPdf()
    const bytes = new Uint8Array(await file.arrayBuffer())
    // `%PDF-`
    if (![0x25, 0x50, 0x44, 0x46, 0x2d].every((b, i) => bytes[i] === b)) throw notPdf()
    const parts: string[] = []
    // A multiple of 3 bytes per chunk, so the Base64 pieces concatenate without padding.
    for (let i = 0; i < bytes.length; i += 0xc000)
      parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 0xc000))))
    return { pdf: { name: file.name, data: PDF_PREFIX + parts.join('') } }
  }
  if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    const bitmap = await createImageBitmap(file)
    try {
      if (bitmap.width * bitmap.height > 25_000_000)
        throw new Error(t('이미지 해상도가 너무 큽니다. 영역을 잘라 첨부해 주세요.'))
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(t('이미지를 읽을 수 없습니다.'))
      ctx.drawImage(bitmap, 0, 0)
      return { image: canvas.toDataURL('image/png') }
    } finally {
      bitmap.close()
    }
  }
  if (
    !/\.(txt|md|json|csv|tsv|js|ts|tsx|jsx|py|c|cpp|h|html|css|yaml|yml|log|sql|rs|go|java|sh|toml|xml)$/i.test(
      file.name
    )
  )
    throw new Error(
      t('{{name}}: 이미지, PDF 또는 TXT·Markdown·코드 파일을 첨부해 주세요.', { name: file.name })
    )
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  if (text.includes('\0')) throw new Error(t('텍스트 파일만 첨부할 수 있습니다.'))
  if (text.length > 50000)
    throw new Error(t('{{name}}: 텍스트는 파일당 50,000자까지 지원합니다.', { name: file.name }))
  return { document: { name: file.name, text } }
}
