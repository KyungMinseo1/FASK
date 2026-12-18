import test from 'node:test'
import assert from 'node:assert/strict'
import type { PdfCarry, PdfRef } from '../src/preload/personal'
import { readAttachment } from '../src/renderer/src/personal/attachments'
import { MAX_BINARY_CHARS, MAX_PDF_BYTES, PDF_PREFIX, pdfDataChars, planPdf, validPdf } from '../src/shared/pdf'
import { noFiles, sameFiles } from '../src/shared/composer-files'

const sig = '%PDF-1.4\n%sig'
const sigData = PDF_PREFIX + Buffer.from(sig).toString('base64')

test('readAttachment takes the PDF path for .pdf names and application/pdf MIME', async () => {
  assert.deepEqual(await readAttachment(new File([sig], 'paper.pdf', { type: 'application/pdf' })), {
    pdf: { name: 'paper.pdf', data: sigData }
  })
  assert.deepEqual(await readAttachment(new File([sig], 'Paper.PDF', { type: '' })), {
    pdf: { name: 'Paper.PDF', data: sigData }
  })
  for (const [body, name, type] of [
    ['hello', 'fake.pdf', 'application/pdf'],
    [sig, 'paper.txt', 'application/pdf'],
    [sig, 'paper.pdf', 'text/plain'],
    [sig, 'paper.pdf', 'image/png'], // never routed to createImageBitmap
    [sig, 'paper.png', 'application/pdf']
  ])
    await assert.rejects(readAttachment(new File([body], name, { type })), /PDF 파일 형식/)
  await assert.rejects(
    readAttachment(new File([new Uint8Array(MAX_PDF_BYTES + 1)], 'big.pdf', { type: 'application/pdf' })),
    /15MB/
  )
})

test('validPdf enforces prefix, signature, base64, name and size', () => {
  assert.equal(validPdf({ name: 'a.pdf', data: sigData }), true)
  assert.equal(validPdf({ name: 'a.txt', data: sigData }), false)
  assert.equal(validPdf({ name: 'x'.repeat(252) + '.pdf', data: sigData }), false)
  assert.equal(
    validPdf({ name: 'a.pdf', data: sigData.replace('application/pdf', 'application/octet-stream') }),
    false
  )
  assert.equal(validPdf({ name: 'a.pdf', data: PDF_PREFIX + Buffer.from('hello').toString('base64') }), false)
  assert.equal(validPdf({ name: 'a.pdf', data: sigData + '!' }), false)
  assert.equal(
    validPdf({
      name: 'a.pdf',
      data: PDF_PREFIX + 'JVBERi0x' + 'A'.repeat(Math.ceil((MAX_PDF_BYTES + 1) / 3) * 4 - 8)
    }),
    false
  )
  assert.equal(pdfDataChars(MAX_PDF_BYTES), 20_971_548)
})

test('planPdf: current wins, else newest earlier PDF of any status, omitted over the cap', () => {
  const ref = (name: string, size = 10): PdfRef => ({ name, id: `${'a'.repeat(64)}.pdf`, size })
  const A = { pdf: ref('A.pdf') },
    B = { pdf: ref('B.pdf', MAX_PDF_BYTES) },
    none = {}
  const off = { carryPdf: false }
  const on = { carryPdf: true }
  const omittedOnly = { pdfCarry: { name: 'B.pdf', sent: false, reason: 'invalid' } as PdfCarry } // an outcome, not a setting
  assert.deepEqual(planPdf(true, [A, B], 0), { kind: 'new' })
  assert.deepEqual(planPdf(false, [A, B, none], 0), { kind: 'carry', ref: B.pdf })
  assert.deepEqual(planPdf(false, [none], 0), { kind: 'none' })
  assert.deepEqual(planPdf(false, [B], MAX_BINARY_CHARS - 20_971_548), { kind: 'carry', ref: B.pdf })
  assert.deepEqual(planPdf(false, [B], MAX_BINARY_CHARS - 20_971_548 + 1), { kind: 'omit', ref: B.pdf })
  assert.deepEqual(planPdf(false, [B], 0, false), { kind: 'off', ref: B.pdf })
  assert.deepEqual(planPdf(false, [B, off, none], 0), { kind: 'off', ref: B.pdf }) // stays off
  assert.deepEqual(planPdf(false, [B, off, on], 0), { kind: 'carry', ref: B.pdf })
  assert.deepEqual(planPdf(false, [B, off], 0, true), { kind: 'carry', ref: B.pdf })
  assert.deepEqual(planPdf(false, [B, off, A], 0), { kind: 'carry', ref: A.pdf }) // a newer PDF resets
  assert.deepEqual(planPdf(false, [B, off, omittedOnly], 0), { kind: 'off', ref: B.pdf }) // an outcome never changes the setting
  assert.deepEqual(planPdf(false, [B, omittedOnly], 0), { kind: 'carry', ref: B.pdf })
})

test('composer file equality and emptiness include the PDF', () => {
  const pdf = { name: 'a.pdf', data: sigData }
  assert.equal(noFiles({ image: '', pdf, documents: [] }), false)
  assert.equal(sameFiles({ image: '', pdf, documents: [] }, { image: '', pdf: null, documents: [] }), false)
  assert.equal(sameFiles({ image: '', pdf, documents: [] }, { image: '', pdf: { ...pdf }, documents: [] }), true)
})
