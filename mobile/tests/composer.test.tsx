// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AskInput, KnowledgeApi, Question, StreamEvent, TurnState } from '@desktop/preload/personal'
import { ApiContext } from '@desktop/renderer/src/personal/api'
import Composer from '@desktop/renderer/src/personal/Composer'
import { clearMemoryDrafts } from '@desktop/renderer/src/personal/composer-draft'

// Mirrors personal.ts: requestId replays return the same turn only for identical content.
const hashOf = (i: AskInput): string =>
  JSON.stringify([i.projectId, i.questionId ?? '', i.raw, i.refined ?? '', i.model, i.image ?? '', i.documents ?? [], !!i.saveOnly])

function fakeHub() {
  const runs = new Map<string, { hash: string; questionId: string; turnId: string }>()
  const states = new Map<string, TurnState>()
  const streams = new Set<(e: StreamEvent) => void>()
  const asks: AskInput[] = []
  let next = 0
  const hub = {
    asks,
    runs,
    states,
    /** Per-call behaviour: 'ok' replies; 'lost' records then fails; 'reject:msg' fails before recording. */
    plan: [] as string[],
    turnStateFails: false,
    beforeReply: undefined as undefined | ((r: { questionId: string; turnId: string; requestId: string }) => void),
    emit: (e: StreamEvent) => streams.forEach((cb) => cb(e)),
    api: {
      ask: async (input: AskInput) => {
        asks.push(structuredClone(input))
        const mode = hub.plan.shift() ?? 'ok'
        if (mode.startsWith('reject:')) throw new Error(mode.slice(7))
        let run = runs.get(input.requestId)
        if (run && run.hash !== hashOf(input)) throw new Error('같은 요청 ID로 다른 내용을 보낼 수 없습니다.')
        if (!run) {
          next++
          run = { hash: hashOf(input), questionId: input.questionId ?? `q${next}`, turnId: `t${next}` }
          runs.set(input.requestId, run)
          states.set(run.turnId, { answer: '', revision: 0, status: input.saveOnly ? 'saved' : 'running', error: '', actualModel: '' })
        }
        hub.beforeReply?.({ ...run, requestId: input.requestId })
        if (mode === 'lost') throw new Error('PC의 FASK에 연결할 수 없습니다.')
        return { questionId: run.questionId, turnId: run.turnId }
      },
      turnState: async (_q: string, turnId: string) => {
        if (hub.turnStateFails) throw new Error('PC의 FASK에 연결할 수 없습니다.')
        const s = states.get(turnId)
        if (!s) throw new Error('대화 항목을 찾을 수 없습니다.')
        return { ...s }
      },
      onStream: (cb: (e: StreamEvent) => void) => {
        streams.add(cb)
        return () => void streams.delete(cb)
      },
      onChanged: () => () => {},
      cancel: async () => {},
      refine: async (raw: string) => raw
    } as unknown as KnowledgeApi
  }
  return hub
}

const settings = { model: 'm', models: ['m'], routing: 'manual', refine: false, fastModel: '', deepModel: '' } as never

function mount(hub: ReturnType<typeof fakeHub>, props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  const view = (p: typeof props) => (
    <ApiContext.Provider value={hub.api}>
      <Composer projectId="p" profileId="u" settings={settings} draft="none" {...p} />
    </ApiContext.Provider>
  )
  const r = render(view(props))
  return { ...r, update: (p: typeof props) => r.rerender(view({ ...props, ...p })) }
}
const type = (text: string) => fireEvent.change(screen.getByLabelText('질문'), { target: { value: text } })
const send = async () => {
  await act(async () => fireEvent.click(screen.getByText('질문하기')))
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
const complete = async (hub: ReturnType<typeof fakeHub>, turnId: string, answer: string) => {
  hub.states.set(turnId, { answer, revision: 2, status: 'completed', error: '', actualModel: 'm' })
  const run = [...hub.runs.entries()].find(([, r]) => r.turnId === turnId)!
  await act(async () => hub.emit({ requestId: run[0], questionId: run[1].questionId, turnId, revision: 2, done: true }))
  await flush()
}

afterEach(cleanup)

describe('Composer submission', () => {
  it('turns capture off when recovery clears ink; a re-checked capture is not marked annotated', async () => {
    const hub = fakeHub()
    const onCapture = vi.fn(async () => 'data:image/png;base64,recovered-region')
    const view = mount(hub, { onCapture, hasInk: true })
    view.update({ hasInk: false })
    const toggle = screen.getByLabelText('화면 캡처 포함') as HTMLInputElement
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(toggle.checked).toBe(true)
    await send()
    expect(onCapture).toHaveBeenCalledTimes(1)
    expect(hub.asks[0].image).toBe('data:image/png;base64,recovered-region')
    expect(!!hub.asks[0].annotated).toBe(false)
  })

  it('keeps a stream-adopted turn and its answer when the HTTP reply fails afterwards', async () => {
    const hub = fakeHub()
    hub.plan = ['lost']
    hub.beforeReply = (r) =>
      hub.emit({ requestId: r.requestId, questionId: r.questionId, turnId: r.turnId, revision: 1, delta: '부분 답변' })
    const onCompleted = vi.fn()
    mount(hub, { onCompleted })
    type('질문')
    await send()
    await flush()
    expect(screen.getByText('부분 답변')).toBeTruthy()
    // turnState proved acceptance: no "unknown result" lock remains.
    expect(screen.queryByText('같은 요청 다시 확인')).toBeNull()
    await complete(hub, 't1', '최종 답변')
    expect(screen.getByText('최종 답변')).toBeTruthy()
    expect(onCompleted).toHaveBeenCalledWith('q1', { turnId: 't1', status: 'completed' })
    expect(hub.runs.size).toBe(1)
  })

  it('replays the identical frozen payload after a lost reply and gets the same turn', async () => {
    const hub = fakeHub()
    hub.plan = ['lost', 'ok']
    let captures = 0
    const onCapture = async () => `data:image/jpeg;base64,${++captures}`
    mount(hub, { onCapture, hasInk: true })
    type('원문')
    await send()
    expect(screen.getByText('같은 요청 다시 확인')).toBeTruthy()
    // Locked while unresolved: the draft cannot change the frozen request.
    expect((screen.getByLabelText('질문') as HTMLTextAreaElement).disabled).toBe(true)
    await act(async () => fireEvent.click(screen.getByText('같은 요청 다시 확인')))
    await flush()
    expect(hub.asks).toHaveLength(2)
    expect(hub.asks[1]).toEqual(hub.asks[0])
    expect(captures).toBe(1)
    expect(hub.runs.size).toBe(1)
    expect(screen.queryByText('같은 요청 다시 확인')).toBeNull()
  })

  it('keeps an originally omitted questionId omitted on replay even after the stream named one', async () => {
    const hub = fakeHub()
    hub.plan = ['lost', 'ok']
    hub.turnStateFails = true
    hub.beforeReply = (r) =>
      hub.emit({ requestId: r.requestId, questionId: r.questionId, turnId: r.turnId, revision: 1, delta: '조각' })
    const onTurnIdentified = vi.fn()
    mount(hub, { onTurnIdentified })
    type('새 질문')
    await send()
    await flush()
    expect(screen.getByText('같은 요청 다시 확인')).toBeTruthy()
    hub.turnStateFails = false
    await act(async () => fireEvent.click(screen.getByText('같은 요청 다시 확인')))
    await flush()
    expect(hub.asks[1].questionId).toBeUndefined()
    expect(hub.asks[1]).toEqual(hub.asks[0])
    expect(onTurnIdentified).toHaveBeenCalledTimes(1)
    expect(onTurnIdentified).toHaveBeenCalledWith({ questionId: 'q1', turnId: 't1' })
  })

  it('treats a pre-acceptance validation error as final and keeps the draft editable', async () => {
    const hub = fakeHub()
    hub.plan = ['reject:연결된 PC를 최신 버전으로 업데이트해 주세요.']
    mount(hub)
    type('초안')
    await send()
    expect(screen.queryByText('같은 요청 다시 확인')).toBeNull()
    const box = screen.getByLabelText('질문') as HTMLTextAreaElement
    expect(box.disabled).toBe(false)
    expect(box.value).toBe('초안')
  })

  it('does not misreport an accepted ask when a consumer callback throws', async () => {
    const hub = fakeHub()
    mount(hub, {
      onSaved: () => {
        throw new Error('consumer bug')
      }
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    type('질문')
    await send()
    await flush()
    expect(screen.queryByText('같은 요청 다시 확인')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(hub.asks).toHaveLength(1)
  })
})

describe('Composer model choice', () => {
  const models = { model: 'a', models: ['a', 'b', 'c'], routing: 'manual', refine: false, fastModel: '', deepModel: '' }
  const lastKey = 'fask:last-model:u'
  const conversation = (model: string) =>
    ({
      id: 'q0',
      projectId: 'p',
      createdAt: '',
      turns: [
        {
          id: 't0', createdAt: '', raw: '앞 질문', refined: '', sent: '앞 질문', answer: '앞 답변', model,
          actualModel: model, status: 'completed', complexity: 'simple', routingReason: '', attachment: null,
          documents: [], error: '', revision: 1
        }
      ],
      conceptIds: [],
      suggestions: [],
      memo: '',
      important: false
    }) as never
  const select = () => document.querySelector('.answer-model select') as HTMLSelectElement | null
  const label = () => document.querySelector('.live-answer-label')?.textContent
  beforeEach(() => localStorage.clear())

  it("continues a conversation with that conversation's model, not the last pick elsewhere", async () => {
    localStorage.setItem(lastKey, 'b')
    const hub = fakeHub()
    mount(hub, { settings: models as never, questionId: 'q0', recentQuestion: conversation('c') })
    expect(select()?.value).toBe('c')
    type('이어서')
    await send()
    expect(hub.asks[0].model).toBe('c')
    expect(label()).toBe('답변 작성 중c')
  })

  it('starts a new question from the last pick and remembers a new pick on send', async () => {
    localStorage.setItem(lastKey, 'b')
    const hub = fakeHub()
    mount(hub, { settings: models as never })
    expect(select()?.value).toBe('b')
    fireEvent.change(select()!, { target: { value: 'c' } })
    expect(localStorage.getItem(lastKey)).toBe('b')
    type('새 질문')
    await send()
    expect(hub.asks[0].model).toBe('c')
    expect(localStorage.getItem(lastKey)).toBe('c')
    cleanup()
    mount(fakeHub(), { settings: models as never })
    expect(select()?.value).toBe('c')
  })

  it('skips remembered and conversation models that are no longer configured', async () => {
    localStorage.setItem(lastKey, 'removed-pick')
    const hub = fakeHub()
    mount(hub, { settings: models as never, questionId: 'q0', recentQuestion: conversation('removed-model') })
    expect(select()?.value).toBe('a')
    type('질문')
    await send()
    expect(hub.asks[0].model).toBe('a')
  })

  it('keeps any remembered model when the configured list is empty', () => {
    localStorage.setItem(lastKey, 'typed-model')
    mount(fakeHub(), { settings: { ...models, models: [] } as never })
    expect(select()?.value).toBe('typed-model')
  })

  it('auto shows the routed model without a picker and sends it unpinned', async () => {
    localStorage.setItem(lastKey, 'a')
    const hub = fakeHub()
    mount(hub, { settings: { ...models, routing: 'auto', fastModel: 'b', deepModel: 'c' } as never })
    type('이 설계를 분석해 줘')
    expect(select()).toBeNull()
    expect(document.querySelector('.model-line b')?.textContent).toBe('c')
    await send()
    expect(hub.asks[0].model).toBe('c')
    expect(hub.asks[0].pinModel).toBeUndefined()
    // The phone cannot know whether its PC re-judges with Jev on send, so no model is claimed yet.
    expect(label()).toBe('답변 작성 중')
    expect(localStorage.getItem(lastKey)).toBe('a')
  })

  it('직접 선택 pins a picked model for one question, then returns to auto', async () => {
    localStorage.setItem(lastKey, 'a')
    const hub = fakeHub()
    mount(hub, { settings: { ...models, routing: 'auto', fastModel: 'b', deepModel: 'c' } as never })
    fireEvent.click(screen.getByText('직접 선택'))
    expect(select()?.value).toBe('a')
    fireEvent.change(select()!, { target: { value: 'b' } })
    type('이 설계를 분석해 줘')
    await send()
    expect(hub.asks[0]).toMatchObject({ model: 'b', pinModel: true })
    expect(label()).toBe('답변 작성 중b')
    expect(localStorage.getItem(lastKey)).toBe('b')
    await complete(hub, 't1', '답변')
    expect(select()).toBeNull()
    expect(screen.getByText('직접 선택')).toBeTruthy()
  })

  it('previews with Jev after the configured pause, and never when Jev judges only on send', async () => {
    vi.useFakeTimers()
    try {
      const hub = fakeHub()
      const routePreview = vi.fn(async () => ({ complexity: 'complex' as const, reason: '', source: 'jev' as const }))
      Object.assign(hub.api, { routePreview })
      const jev = { ...models, routing: 'auto', fastModel: 'b', deepModel: 'c', hasJevKey: true, jevRouting: true }
      const { update } = mount(hub, { settings: { ...jev, jevPreviewSec: 2 } as never })
      type('짧은 질문')
      await act(async () => vi.advanceTimersByTime(1500))
      expect(routePreview).not.toHaveBeenCalled()
      await act(async () => vi.advanceTimersByTime(500))
      expect(routePreview).toHaveBeenCalledTimes(1)
      expect(document.querySelector('.model-line b')?.textContent).toBe('c')
      update({ settings: { ...jev, jevPreviewSec: 0 } as never })
      type('다른 질문')
      await act(async () => vi.advanceTimersByTime(5000))
      expect(routePreview).toHaveBeenCalledTimes(1)
      expect(screen.getByText('간단한 설명 · 보낼 때 확정')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Composer reasoning effort', () => {
  beforeEach(() => localStorage.clear())
  const effort = () => document.querySelector('.effort-select select') as HTMLSelectElement

  it('sends no effort by default, then sends and remembers a picked one', async () => {
    const hub = fakeHub()
    mount(hub)
    expect(effort().value).toBe('')
    type('기본')
    await send()
    expect('reasoningEffort' in hub.asks[0]).toBe(false)
    cleanup()
    const next = fakeHub()
    mount(next)
    fireEvent.change(effort(), { target: { value: 'high' } })
    type('깊게')
    await send()
    expect(next.asks[0].reasoningEffort).toBe('high')
    cleanup()
    mount(fakeHub())
    expect(effort().value).toBe('high')
  })
})

describe('Composer draft', () => {
  afterEach(clearMemoryDrafts)
  const fileInput = (index = 0) => screen.getAllByLabelText('파일 및 이미지 선택')[index]
  const attachText = async (index = 0) => {
    fireEvent.change(fileInput(index), {
      target: { files: [new File(['본문'], 'a.txt', { type: 'text/plain' })] }
    })
    await flush()
  }
  const question = (index = 0) => screen.getAllByLabelText('질문')[index] as HTMLTextAreaElement
  const mountTwo = (hub: ReturnType<typeof fakeHub>) =>
    render(
      <ApiContext.Provider value={hub.api}>
        <Composer projectId="p" profileId="u" settings={settings} draft="memory" />
        <Composer projectId="p" profileId="u" settings={settings} draft="memory" />
      </ApiContext.Provider>
    )
  const finish = async (hub: ReturnType<typeof fakeHub>, state: TurnState) => {
    hub.states.set('t1', state)
    const run = [...hub.runs.entries()].find(([, r]) => r.turnId === 't1')!
    await act(async () => hub.emit({ requestId: run[0], questionId: run[1].questionId, turnId: 't1', revision: 2, done: true }))
    await flush()
  }

  it('keeps the text and files across a remount', async () => {
    mount(fakeHub(), { draft: 'memory' })
    type('남길 질문')
    await attachText()
    expect(screen.getByText('a.txt')).toBeTruthy()
    cleanup()
    mount(fakeHub(), { draft: 'memory' })
    expect(question().value).toBe('남길 질문')
    expect(screen.getByText('a.txt')).toBeTruthy()
  })

  it('does not bring back a sent draft on reopening', async () => {
    const hub = fakeHub()
    mount(hub, { draft: 'memory' })
    type('보낸 질문')
    await attachText()
    await send()
    await flush()
    expect(hub.asks[0].documents?.[0].name).toBe('a.txt')
    cleanup()
    mount(fakeHub(), { draft: 'memory' })
    expect(question().value).toBe('')
    expect(screen.queryByText('a.txt')).toBeNull()
  })

  it('puts the draft back when the sent turn fails', async () => {
    const hub = fakeHub()
    mount(hub, { draft: 'memory' })
    type('실패할 질문')
    await send()
    await flush()
    await finish(hub, { answer: '', revision: 1, status: 'failed', error: '실패', actualModel: '' })
    cleanup()
    mount(fakeHub(), { draft: 'memory' })
    expect(question().value).toBe('실패할 질문')
  })

  it('keeps two composers of one draft in step, and a send clears the other one', async () => {
    const hub = fakeHub()
    mountTwo(hub)
    fireEvent.change(question(0), { target: { value: '함께 쓰는 질문' } })
    expect(question(1).value).toBe('함께 쓰는 질문')
    await attachText(0)
    expect(screen.getAllByText('a.txt')).toHaveLength(2)
    await act(async () => fireEvent.click(screen.getAllByText('질문하기')[0]))
    await flush()
    // The sender keeps showing what it sent until its turn finishes.
    expect(question(1).value).toBe('')
    expect(screen.getAllByText('a.txt')).toHaveLength(1)
    await complete(hub, 't1', '답')
    expect(question(0).value).toBe('')
  })

  it('shows the sender a draft written elsewhere once its send ends', async () => {
    const hub = fakeHub()
    mountTwo(hub)
    fireEvent.change(question(0), { target: { value: 'A질문' } })
    await act(async () => fireEvent.click(screen.getAllByText('질문하기')[0]))
    await flush()
    fireEvent.change(question(1), { target: { value: 'B초안' } })
    expect(question(0).value).toBe('A질문')
    await complete(hub, 't1', '답')
    expect(question(0).value).toBe('B초안')
    expect(question(1).value).toBe('B초안')
  })

  it('lands on the newest draft when the send ends together with an outside change', async () => {
    const hub = fakeHub()
    mountTwo(hub)
    fireEvent.change(question(0), { target: { value: 'A질문' } })
    await act(async () => fireEvent.click(screen.getAllByText('질문하기')[0]))
    await flush()
    await act(async () => {
      hub.states.set('t1', { answer: '답', revision: 2, status: 'completed', error: '', actualModel: 'm' })
      const run = [...hub.runs.entries()].find(([, r]) => r.turnId === 't1')!
      hub.emit({ requestId: run[0], questionId: run[1].questionId, turnId: 't1', revision: 2, done: true })
      fireEvent.change(question(1), { target: { value: '겹친 초안' } })
    })
    await flush()
    expect(question(0).value).toBe('겹친 초안')
    expect(question(1).value).toBe('겹친 초안')
    fireEvent.change(question(1), { target: { value: '그다음 초안' } })
    await flush()
    expect(question(0).value).toBe('그다음 초안')
  })

  it('does not overwrite a draft written elsewhere when the send fails', async () => {
    const hub = fakeHub()
    mountTwo(hub)
    fireEvent.change(question(0), { target: { value: 'A질문' } })
    await act(async () => fireEvent.click(screen.getAllByText('질문하기')[0]))
    await flush()
    fireEvent.change(question(1), { target: { value: 'B초안' } })
    await finish(hub, { answer: '', revision: 1, status: 'failed', error: '실패', actualModel: '' })
    expect(question(0).value).toBe('B초안')
    expect(question(1).value).toBe('B초안')
    expect(screen.getByText('실패')).toBeTruthy()
  })

  it('sends an attached PDF on its own and allows one PDF per selection', async () => {
    const hub = fakeHub()
    mount(hub, { draft: 'memory' })
    fireEvent.change(fileInput(), {
      target: { files: [new File(['%PDF-1.4\n%m'], 'paper.pdf', { type: 'application/pdf' })] }
    })
    await flush()
    expect(screen.getByText('paper.pdf')).toBeTruthy()
    await send()
    await flush()
    expect(hub.asks[0].pdf?.name).toBe('paper.pdf')
    expect(hub.asks[0].pdf?.data.startsWith('data:application/pdf;base64,JVBERi0')).toBe(true)
    cleanup()
    mount(fakeHub(), { draft: 'memory' })
    fireEvent.change(fileInput(), {
      target: {
        files: [
          new File(['%PDF-1.4\n%a'], 'a.pdf', { type: 'application/pdf' }),
          new File(['%PDF-1.4\n%b'], 'b.pdf', { type: 'application/pdf' })
        ]
      }
    })
    await flush()
    expect(screen.getByText('PDF는 한 번에 하나만 첨부해 주세요.')).toBeTruthy()
  })

  it('previews the carried PDF and sends carryPdf only when the user turns it off', async () => {
    const recentQuestion = {
      id: 'q1',
      projectId: 'p',
      turns: [
        {
          id: 't0',
          raw: '요약',
          sent: '요약',
          answer: '답',
          model: 'm',
          status: 'completed',
          revision: 1,
          documents: [],
          pdf: { name: 'a.pdf', id: `${'a'.repeat(64)}.pdf`, size: 10 }
        }
      ]
    } as unknown as Question
    const hub = fakeHub()
    mount(hub, { questionId: 'q1', recentQuestion })
    expect(screen.getByText('이전 PDF a.pdf 함께 보냄')).toBeTruthy()
    fireEvent.click(screen.getByText('재첨부 끄기'))
    expect(screen.getByText('이전 PDF a.pdf 보내지 않음')).toBeTruthy()
    type('후속')
    await send()
    await flush()
    expect(hub.asks[0].carryPdf).toBe(false)
    cleanup()
    const other = fakeHub()
    mount(other, { questionId: 'q1', recentQuestion })
    type('후속')
    await send()
    await flush()
    expect('carryPdf' in other.asks[0]).toBe(false)
    cleanup()
    // The visualize follow-up honors the chip's choice too.
    const visual = fakeHub()
    mount(visual, { questionId: 'q1', recentQuestion })
    fireEvent.click(screen.getByText('재첨부 끄기'))
    await act(async () => fireEvent.click(screen.getByText('시각화로 보기')))
    await flush()
    expect(visual.asks[0].carryPdf).toBe(false)
    cleanup()
    // A screen that shows a finished conversation passes it without a live turn to restore.
    mount(fakeHub(), { questionId: 'q1', conversation: recentQuestion })
    expect(screen.getByText('이전 PDF a.pdf 함께 보냄')).toBeTruthy()
  })
})
