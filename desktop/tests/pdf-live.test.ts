// Real provider PDF checks through the OpenAI-compatible proxy:
//   FASK_LIVE_ENDPOINT=http://localhost:8317/v1 FASK_LIVE_PDF_MODEL=<model> npm run test:pdf-live
// Settings come from the shell environment only; without FASK_LIVE_ENDPOINT and FASK_LIVE_PDF_MODEL
// every test is skipped. Optional:
// - FASK_LIVE_KEY: the proxy's local access key.
// - FASK_LIVE_NOPDF_MODEL: a model without PDF input; its request must fail with a PDF message.
// - FASK_LIVE_PAPER + FASK_LIVE_PAPER_QA: a real paper (PDF, ≤15 MiB) and a JSON file of 3–5
//   `{ "question", "expect", "kind" }` items. `expect` is a case-insensitive regex source; `kind` is
//   "number" | "table" | "method" | "figure", with at least one "number" (a reported result) and one
//   "table" (a specific cell). Every question must have one unambiguous answer stated in the paper.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { carryNote, turnText, userContent } from '../src/main/answer-files'
import { PDF_ERRORS, streamChat, type WireMessage } from '../src/main/local-api'
import { PDF_PREFIX, pdfDataBytes, planPdf, validPdf } from '../src/shared/pdf'
import type { PdfAttachment } from '../src/preload/personal'
import { samplePdf, samplePng } from './pdf-fixture.cjs'

const endpoint = process.env.FASK_LIVE_ENDPOINT ?? ''
const model = process.env.FASK_LIVE_PDF_MODEL ?? ''
const key = process.env.FASK_LIVE_KEY ?? ''
const noPdfModel = process.env.FASK_LIVE_NOPDF_MODEL ?? ''
const paperPath = process.env.FASK_LIVE_PAPER ?? ''
const qaPath = process.env.FASK_LIVE_PAPER_QA ?? ''
const skip = endpoint && model ? false : 'FASK_LIVE_ENDPOINT and FASK_LIVE_PDF_MODEL not set'

const fixture: PdfAttachment = {
  name: 'fixture.pdf',
  data: PDF_PREFIX + samplePdf().toString('base64')
}
const png = `data:image/png;base64,${samplePng().toString('base64')}`

async function ask(withModel: string, messages: WireMessage[]): Promise<string> {
  let answer = ''
  await streamChat(endpoint, key, withModel, messages, AbortSignal.timeout(170000), {}, (delta) => {
    answer += delta
  })
  console.log(`${withModel}: ${answer.slice(0, 300)}`)
  return answer
}

test('live: fixture table, equation and figure', { skip }, async () => {
  const answer = await ask(model, [
    {
      role: 'user',
      content: userContent(
        'Answer in three numbered lines: (1) the highest score in Table 1, (2) the constant term in Equation (1), (3) the color of the tallest bar in Figure 1.',
        undefined,
        fixture
      )
    }
  ])
  assert.match(answer, /93\.7/)
  assert.match(answer, /\b42\b/)
  assert.match(answer, /blue|파란|파랑/i)
})

test('live: PDF plus image', { skip }, async () => {
  const answer = await ask(model, [
    {
      role: 'user',
      content: userContent(
        'What is the main color of the attached image, and which model has the highest score in Table 1 of the PDF?',
        png,
        fixture
      )
    }
  ])
  assert.match(answer, /green|초록|녹색/i)
  assert.match(answer, /Beta/)
})

test('live: follow-up without attaching carries the PDF', { skip }, async () => {
  const sent = 'Summarize the PDF in one sentence.'
  const first = await ask(model, [{ role: 'user', content: userContent(sent, undefined, fixture) }])
  const size = pdfDataBytes(fixture.data) as number
  const turns = [
    { sent, documents: [], pdf: { name: 'fixture.pdf', id: `${'x'.repeat(64)}.pdf`, size } }
  ]
  assert.equal(planPdf(false, turns, 0).kind, 'carry')
  const answer = await ask(model, [
    { role: 'user', content: turnText(turns[0], 'en') },
    { role: 'assistant', content: first },
    {
      role: 'user',
      content: userContent(
        turnText({ sent: 'What is the constant term in Equation (1)?', documents: [] }, 'en') +
          carryNote({ name: 'fixture.pdf', sent: true }, 'en'),
        undefined,
        fixture
      )
    }
  ])
  assert.match(answer, /\b42\b/)
})

test(
  'live: real paper',
  { skip: skip || (paperPath ? false : 'FASK_LIVE_PAPER not set') },
  async () => {
    assert.ok(qaPath, 'FASK_LIVE_PAPER_QA is required with FASK_LIVE_PAPER')
    const paper: PdfAttachment = {
      name: paperPath.split(/[\\/]/).pop() || 'paper.pdf',
      data: PDF_PREFIX + readFileSync(paperPath).toString('base64')
    }
    assert.ok(validPdf(paper), 'FASK_LIVE_PAPER must be a .pdf file of at most 15 MiB')
    const qa = JSON.parse(readFileSync(qaPath, 'utf8')) as {
      question: string
      expect: string
      kind: string
    }[]
    assert.ok(Array.isArray(qa) && qa.length >= 3 && qa.length <= 5, 'the QA file needs 3–5 items')
    for (const item of qa) {
      assert.equal(typeof item.question, 'string')
      assert.ok(
        ['number', 'table', 'method', 'figure'].includes(item.kind),
        `unknown kind ${item.kind}`
      )
      new RegExp(item.expect, 'i')
    }
    const kinds = new Set(qa.map((item) => item.kind))
    assert.ok(
      kinds.has('number') && kinds.has('table'),
      'the QA file needs a "number" and a "table" item'
    )
    const failed: string[] = []
    for (const item of qa) {
      const answer = await ask(model, [
        {
          role: 'user',
          content: userContent(
            `${item.question}\nAnswer briefly from the PDF only.`,
            undefined,
            paper
          )
        }
      ])
      if (!new RegExp(item.expect, 'i').test(answer)) failed.push(item.question)
    }
    console.log(
      `paper QA: ${qa.length - failed.length}/${qa.length}${failed.length ? `; failed: ${failed.join(' | ')}` : ''}`
    )
    let summary = ''
    await streamChat(
      endpoint,
      key,
      model,
      [
        {
          role: 'user',
          content: userContent('이 논문의 핵심 기여를 3가지로 요약해 줘.', undefined, paper)
        }
      ],
      AbortSignal.timeout(170000),
      {},
      (delta) => {
        summary += delta
      }
    )
    console.log(`paper summary (read it):\n${summary}`)
    assert.ok(summary.trim())
    assert.deepEqual(failed, [])
  }
)

test(
  'live: model without PDF input reports a PDF error',
  { skip: skip || (noPdfModel ? false : 'FASK_LIVE_NOPDF_MODEL not set') },
  async () => {
    let answer: string
    try {
      answer = await ask(noPdfModel, [
        {
          role: 'user',
          content: userContent(
            'What is the highest score in Table 1 of the PDF?',
            undefined,
            fixture
          )
        }
      ])
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      console.log(`${noPdfModel} rejected: ${message}`)
      assert.ok(
        (PDF_ERRORS as readonly string[]).includes(message),
        `not a PDF message: ${message}`
      )
      return
    }
    assert.fail(
      `model answered (${answer.slice(0, 80)}); it accepted or ignored the PDF — choose a model without PDF input`
    )
  }
)
