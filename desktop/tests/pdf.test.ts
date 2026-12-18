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
import { createServer } from 'node:http'
import { once } from 'node:events'
import { carryNote, turnText, userContent } from '../src/main/answer-files'
import {
  PDF_CONTEXT,
  PDF_CORRUPT,
  PDF_FAILED,
  PDF_TOO_LARGE,
  PDF_UNSUPPORTED,
  pdfError,
  streamChat,
  type WireMessage
} from '../src/main/local-api'
import { samplePdf } from './pdf-fixture.cjs'

const sig = '%PDF-1.4\n%sig'
const sigData = PDF_PREFIX + Buffer.from(sig).toString('base64')

test('the PDF fixture is a valid, readable PDF with a correct xref', () => {
  const bytes = samplePdf()
  assert.equal(validPdf({ name: 'fixture.pdf', data: PDF_PREFIX + bytes.toString('base64') }), true)
  const text = bytes.toString('latin1')
  for (const s of ['Beta', '93.7', 'y = 3x + 42']) assert.ok(text.includes(s), s)
  assert.ok(text.endsWith('%%EOF\n'))
  const offset = Number(/startxref\n(\d+)\n/.exec(text)?.[1])
  assert.equal(text.slice(offset, offset + 4), 'xref')
  const objects = [...text.matchAll(/(\d{10}) 00000 n /g)].map((m) => Number(m[1]))
  objects.forEach((at, i) =>
    assert.equal(text.slice(at, at + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`)
  )
})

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
      store.put(
        'question',
        store.active,
        question(qid, project.id, [turn({ id: `t-${qid}`, pdf: ref })])
      )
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
    assert.throws(
      () => validateBackup(withTurn({ pdf: { name: 'a.pdf', id, size: size + 1 } })),
      /백업/
    )
    assert.throws(() => validateBackup({ ...base(), pdfs: {} }), /백업/)
    assert.throws(
      () => validateBackup({ ...base(), pdfs: { [id]: PDF_PREFIX + 'aGVsbG8=' } }),
      /백업/
    )
    assert.throws(
      () =>
        validateBackup(
          withTurn({ pdfCarry: { name: 'a.pdf', sent: false, reason: 'other' } as never })
        ),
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

test('userContent keeps text-only messages plain and orders text, image, file', () => {
  const pdf = { name: 'a.pdf', data: sigData }
  assert.equal(userContent('q', undefined, null), 'q')
  assert.deepEqual(userContent('q', 'data:image/png;base64,AAAA', pdf), [
    { type: 'text', text: 'q' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    { type: 'file', file: { filename: 'a.pdf', file_data: sigData } }
  ])
})

test('turnText names the PDF; carryNote explains a carried or omitted PDF', () => {
  const text = turnText(
    { sent: '질문', documents: [], pdf: { name: 'A.pdf', id: `${'a'.repeat(64)}.pdf`, size: 1 } },
    'ko'
  )
  assert.ok(text.endsWith('첨부 PDF: A.pdf'))
  assert.match(
    carryNote({ name: 'B.pdf', sent: false, reason: 'size' }, 'ko'),
    /포함하지 않았습니다/
  )
  assert.match(carryNote({ name: 'B.pdf', sent: true }, 'ko'), /다시 첨부했습니다/)
  assert.equal(carryNote(undefined, 'ko'), '')
})

test('pdfError: explicit code, then parameter, then status, then message, else generic', () => {
  const unsupported = JSON.stringify({
    error: {
      message: "Invalid value: 'file'. Supported values are: 'text', 'image_url'.",
      type: 'invalid_request_error',
      param: 'messages[1].content[1].type',
      code: 'invalid_value'
    }
  })
  const partOnly = JSON.stringify({
    error: { message: 'Invalid content part', param: 'messages[1].content[1].type' }
  })
  const cases: [number | null, string, string | null][] = [
    [400, unsupported, PDF_UNSUPPORTED],
    [400, partOnly, PDF_UNSUPPORTED],
    [
      400,
      JSON.stringify({
        error: {
          message: "This model's maximum context length is 128000 tokens.",
          code: 'context_length_exceeded',
          param: 'messages'
        }
      }),
      PDF_CONTEXT
    ],
    [
      400,
      JSON.stringify({ error: { code: 'context_length_exceeded', message: 'x' } }),
      PDF_CONTEXT
    ],
    [
      400,
      JSON.stringify({
        error: { type: 'request_too_large', message: 'Request exceeds the maximum size' }
      }),
      PDF_TOO_LARGE
    ],
    [400, JSON.stringify({ error: { code: 'invalid_pdf', message: 'Bad input' } }), PDF_CORRUPT],
    [413, '', PDF_TOO_LARGE],
    [400, 'File too large', PDF_TOO_LARGE],
    [
      400,
      JSON.stringify({ error: { message: 'The PDF could not be parsed; it may be corrupted.' } }),
      PDF_CORRUPT
    ],
    [
      400,
      JSON.stringify({
        error: {
          message: 'Invalid file_data: could not decode the file',
          param: 'messages[1].content[1].file.file_data'
        }
      }),
      PDF_CORRUPT
    ],
    [
      400,
      JSON.stringify({
        error: {
          message: 'We could not parse the JSON body of your request.',
          type: 'invalid_request_error'
        }
      }),
      PDF_FAILED
    ],
    [
      400,
      JSON.stringify({ error: { message: 'Malformed request', code: 'invalid_request' } }),
      PDF_FAILED
    ],
    [415, '', PDF_UNSUPPORTED],
    [
      400,
      JSON.stringify({
        error: {
          message: 'Unrecognized request argument supplied: reasoning_effort',
          param: 'reasoning_effort'
        }
      }),
      null
    ],
    [400, JSON.stringify({ error: { message: 'Something went wrong' } }), PDF_FAILED],
    [
      null,
      JSON.stringify({ error: { message: 'PDF input is not supported for this model' } }),
      PDF_UNSUPPORTED
    ]
  ]
  for (const [status, body, expected] of cases) assert.equal(pdfError(status, body), expected, body)
  assert.equal(
    pdfError(400, partOnly, (m, p) => (m === 1 && p === 1 ? 'file' : undefined)),
    PDF_UNSUPPORTED
  )
  assert.equal(
    pdfError(400, partOnly, (m, p) => (m === 1 && p === 1 ? 'image_url' : 'file')),
    null
  )
})

test('streamChat sends the file part and maps provider PDF errors', async () => {
  const pdf = { name: 'a.pdf', data: sigData }
  const posts: Record<string, unknown>[] = []
  let mode = 'normal'
  let flood: { sent: number; closed: Promise<unknown> } | null = null
  const unsupported = JSON.stringify({
    error: {
      message: "Invalid value: 'file'. Supported values are: 'text', 'image_url'.",
      param: 'messages[0].content[1].type'
    }
  })
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      posts.push(JSON.parse(body))
      if (mode === 'unsupported' || mode === 'param') {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(
          mode === 'param'
            ? JSON.stringify({
                error: {
                  message: 'Unrecognized request argument supplied: reasoning_effort',
                  param: 'reasoning_effort'
                }
              })
            : unsupported
        )
        return
      }
      if (mode === 'flood') {
        res.writeHead(400, { 'Content-Type': 'text/plain' })
        const state = { sent: 0, closed: once(res, 'close') }
        flood = state
        let open = true
        res.on('close', () => (open = false))
        const chunk = 'x'.repeat(64 * 1024)
        const pump = (): void => {
          if (!open || state.sent >= 5 * 1024 * 1024) return void res.end()
          state.sent += chunk.length
          if (res.write(chunk)) setImmediate(pump)
          else res.once('drain', pump)
        }
        pump()
        return
      }
      res.setHeader('Content-Type', 'text/event-stream')
      if (mode === 'stream-error') {
        res.end('data: {"error":{"message":"PDF input is not supported for this model"}}\n\n')
        return
      }
      res.end(
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
  const withPdf: WireMessage[] = [{ role: 'user', content: userContent('q', undefined, pdf) }]
  const run = (messages: WireMessage[]): Promise<unknown> =>
    streamChat(endpoint, '', 'm', messages, new AbortController().signal, {}, () => {})
  try {
    await run(withPdf)
    const sent = (posts.at(-1)!.messages as WireMessage[])[0].content as Exclude<
      WireMessage['content'],
      string
    >
    assert.deepEqual(sent[1], { type: 'file', file: { filename: 'a.pdf', file_data: sigData } })

    mode = 'unsupported'
    posts.length = 0
    await assert.rejects(run(withPdf), new RegExp(PDF_UNSUPPORTED.slice(0, 20)))
    assert.equal(posts.length, 2)
    assert.equal('stream_options' in posts[0], true)
    assert.equal('stream_options' in posts[1], false)
    mode = 'normal'
    await run([{ role: 'user', content: 'q' }])
    assert.equal('stream_options' in posts.at(-1)!, true)

    mode = 'param'
    await assert.rejects(run(withPdf), /로컬 API 오류 \(400\)/)

    mode = 'stream-error'
    await assert.rejects(run(withPdf), new RegExp(PDF_UNSUPPORTED.slice(0, 20)))
    await assert.rejects(run([{ role: 'user', content: 'q' }]), /추론 오류/)

    mode = 'flood'
    await assert.rejects(run(withPdf), new RegExp(PDF_FAILED.slice(0, 20)))
    const last = flood as { sent: number; closed: Promise<unknown> } | null
    assert.ok(last)
    await last.closed
    assert.ok(last.sent < 5 * 1024 * 1024, `server wrote ${last.sent} bytes`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('readAttachment takes the PDF path for .pdf names and application/pdf MIME', async () => {
  assert.deepEqual(
    await readAttachment(new File([sig], 'paper.pdf', { type: 'application/pdf' })),
    {
      pdf: { name: 'paper.pdf', data: sigData }
    }
  )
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
    readAttachment(
      new File([new Uint8Array(MAX_PDF_BYTES + 1)], 'big.pdf', { type: 'application/pdf' })
    ),
    /15MB/
  )
})

test('validPdf enforces prefix, signature, base64, name and size', () => {
  assert.equal(validPdf({ name: 'a.pdf', data: sigData }), true)
  assert.equal(validPdf({ name: 'a.txt', data: sigData }), false)
  assert.equal(validPdf({ name: 'x'.repeat(252) + '.pdf', data: sigData }), false)
  assert.equal(
    validPdf({
      name: 'a.pdf',
      data: sigData.replace('application/pdf', 'application/octet-stream')
    }),
    false
  )
  assert.equal(
    validPdf({ name: 'a.pdf', data: PDF_PREFIX + Buffer.from('hello').toString('base64') }),
    false
  )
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
  assert.deepEqual(planPdf(false, [B], MAX_BINARY_CHARS - 20_971_548), {
    kind: 'carry',
    ref: B.pdf
  })
  assert.deepEqual(planPdf(false, [B], MAX_BINARY_CHARS - 20_971_548 + 1), {
    kind: 'omit',
    ref: B.pdf
  })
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
  assert.equal(
    sameFiles({ image: '', pdf, documents: [] }, { image: '', pdf: null, documents: [] }),
    false
  )
  assert.equal(
    sameFiles({ image: '', pdf, documents: [] }, { image: '', pdf: { ...pdf }, documents: [] }),
    true
  )
})
