import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PdfCarry, PdfRef, Project, Question, Turn } from '../src/preload/personal'
import { readAttachment } from '../src/renderer/src/personal/attachments'
import {
  MAX_BINARY_CHARS,
  MAX_PDF_BYTES,
  PDF_PREFIX,
  pdfDataBytes,
  pdfDataChars,
  planPdf,
  validPdf
} from '../src/shared/pdf'
import { noFiles, sameFiles } from '../src/shared/composer-files'
import { questionSearchText } from '../src/shared/questions'
import { PersonalStore } from '../src/main/personal-store'
import { validateBackup, writeBackupFile } from '../src/main/personal-backup'

const sig = '%PDF-1.4\n%sig'
const sigData = PDF_PREFIX + Buffer.from(sig).toString('base64')

function turn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn',
    createdAt: new Date().toISOString(),
    raw: '질문',
    refined: '',
    sent: '질문',
    answer: '',
    model: '',
    actualModel: '',
    status: 'completed',
    complexity: 'simple',
    routingReason: '',
    attachment: null,
    documents: [],
    error: '',
    revision: 0,
    ...overrides
  }
}
function question(id: string, projectId: string, turns: Turn[]): Question {
  return {
    id,
    projectId,
    createdAt: turns[0].createdAt,
    turns,
    conceptIds: [],
    conceptTurns: {},
    extractedTurns: 0,
    suggestions: [],
    memo: '',
    important: false
  }
}
function withStore(fn: (store: PersonalStore, dir: string, project: Project) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'fask-pdf-'))
  const store = new PersonalStore(dir)
  try {
    fn(store, dir, store.list<Project>('project')[0])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('savePdf is content-addressed; loadPdf re-verifies size, name, hash and signature', () => {
  withStore((store) => {
    const id = store.savePdf(sigData)
    assert.equal(store.savePdf(sigData), id)
    assert.match(id, /^[a-f0-9]{64}\.pdf$/)
    assert.throws(() => store.savePdf(PDF_PREFIX + 'aGVsbG8='), /PDF 첨부/)
    assert.throws(() => store.pdfPath('../x.pdf'), /잘못된 PDF/)
    const ref: PdfRef = { name: 'a.pdf', id, size: pdfDataBytes(sigData)! }
    assert.deepEqual(store.loadPdf(ref), { state: 'ok', data: sigData })
    assert.deepEqual(store.loadPdf({ ...ref, size: ref.size + 1 }), { state: 'invalid' })
    assert.deepEqual(store.loadPdf({ ...ref, name: 'a.txt' }), { state: 'invalid' })
    // Valid signature and the same length, different hash.
    writeFileSync(store.pdfPath(id), '%PDF-1.4\n%sag')
    assert.deepEqual(store.loadPdf(ref), { state: 'invalid' })
    writeFileSync(store.pdfPath(id), 'x'.repeat(sig.length))
    assert.deepEqual(store.loadPdf(ref), { state: 'invalid' })
    rmSync(store.pdfPath(id))
    assert.deepEqual(store.loadPdf(ref), { state: 'missing' })
  })
})

test('a PDF blob lives while a question refers to it and counts toward storage', () => {
  withStore((store, _dir, project) => {
    const before = store.snapshot().storageBytes
    const id = store.savePdf(sigData)
    const ref: PdfRef = { name: 'a.pdf', id, size: pdfDataBytes(sigData)! }
    assert.equal(store.snapshot().storageBytes, before)
    for (const qid of ['one', 'two'])
      store.put('question', store.active, question(qid, project.id, [turn({ id: `t-${qid}`, pdf: ref })]))
    assert.equal(store.snapshot().storageBytes, before + sig.length)
    store.remove('question', 'one')
    assert.equal(store.loadPdf(ref).state, 'ok')
    store.remove('question', 'two')
    assert.equal(store.loadPdf(ref).state, 'missing')
  })
})

test('question search text includes the PDF name, not its data', () => {
  const text = questionSearchText(
    question('q', 'p', [turn({ pdf: { name: 'paper.pdf', id: `${'a'.repeat(64)}.pdf`, size: 1 } })])
  )
  assert.match(text, /paper\.pdf/)
})

test('backups carry PDFs as v5 and reject damaged or mismatched PDFs', () => {
  withStore((store, dir, project) => {
    const id = store.savePdf(sigData)
    const size = pdfDataBytes(sigData)!
    store.put(
      'question',
      store.active,
      question('q', project.id, [turn({ id: 't', pdf: { name: 'a.pdf', id, size } })])
    )
    const snapshot = store.snapshot()
    const base = (): Record<string, unknown> & { snapshot: typeof snapshot } => ({
      version: 4,
      owner: store.active,
      snapshot: structuredClone(snapshot),
      images: {},
      pdfs: { [id]: sigData },
      habits: []
    })
    const ok = validateBackup(base())
    assert.equal(ok.version, 5)
    assert.deepEqual(ok.pdfs, { [id]: sigData })
    const withTurn = (patch: Partial<Turn>): Record<string, unknown> => {
      const b = base()
      Object.assign(b.snapshot.questions.find((q) => q.id === 'q')!.turns[0], patch)
      return b
    }
    assert.throws(() => validateBackup(withTurn({ pdf: { name: 'a.pdf', id, size: size + 1 } })), /백업/)
    assert.throws(() => validateBackup({ ...base(), pdfs: {} }), /백업/)
    assert.throws(() => validateBackup({ ...base(), pdfs: { [id]: PDF_PREFIX + 'aGVsbG8=' } }), /백업/)
    assert.throws(
      () => validateBackup(withTurn({ pdfCarry: { name: 'a.pdf', sent: false, reason: 'other' } as never })),
      /백업/
    )
    assert.throws(() => validateBackup(withTurn({ carryPdf: 'no' as never })), /백업/)
    const swap = PDF_PREFIX + Buffer.from('%PDF-1.4\n%swap').toString('base64')
    assert.throws(
      () =>
        validateBackup({
          ...withTurn({ pdf: { name: 'a.pdf', id, size: pdfDataBytes(swap)! } }),
          pdfs: { [id]: swap }
        }),
      /백업/
    )
    const plain = structuredClone(snapshot)
    plain.questions = []
    const v3 = validateBackup({ version: 3, snapshot: plain, images: {} })
    assert.equal(v3.version, 4)
    assert.deepEqual(v3.pdfs, {})
    assert.equal(validateBackup({ ...base(), version: 5 }).owner, store.active)

    const path = join(dir, 'b.json')
    writeBackupFile(path, store)
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    assert.equal(parsed.version, 5)
    assert.equal(parsed.pdfs[id], sigData)
    validateBackup(parsed)
    const blocked = join(dir, 'blocked.json')
    writeFileSync(store.pdfPath(id), '%PDF-1.4\n%swap')
    assert.throws(() => writeBackupFile(blocked, store), /백업하지 못했습니다: a\.pdf/)
    assert.equal(existsSync(blocked), false)
    assert.equal(existsSync(`${blocked}.tmp`), false)
  })
})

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
