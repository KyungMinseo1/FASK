// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgeApi, VizChange, VizState } from '@desktop/preload/personal'
import { ApiContext } from '@desktop/renderer/src/personal/api'
import MarkdownAnswer from '@desktop/renderer/src/personal/MarkdownAnswer'

const SPEC = {
  v: 1,
  title: '저장 테스트',
  controls: [{ id: 'a', type: 'slider', label: 'a', min: 0, max: 10, step: 1, value: 2 }],
  views: [{ type: 'text', text: '값 @{a*3}' }],
  guide: [{ task: 'a를 8 이상으로', when: 'a>=8', explain: '좋아요' }]
}
const ANSWER = `설명입니다.\n\n\`\`\`fask-viz\n${JSON.stringify(SPEC)}\n\`\`\`\n\n끝.`

type Save = (change: VizChange) => Promise<VizState>
function fakeApi(save: Save) {
  const calls: VizChange[] = []
  const api = {
    saveVizState: (_q: string, _t: string, _k: string, change: VizChange) => {
      calls.push(change)
      return save(change)
    }
  } as unknown as KnowledgeApi
  return { api, calls }
}
const echo: Save = async (c) => ('state' in c ? c.state : { gen: c.reset.from + 1 })

// Each test uses its own turn: the remount cache is keyed by turn and block.
let turn = 0
function mount(api: KnowledgeApi, streaming = false, turnId = `t${++turn}`) {
  const view = (s: boolean) => (
    <ApiContext.Provider value={api}>
      <MarkdownAnswer streaming={s} turn={{ questionId: 'q', turnId }}>
        {ANSWER}
      </MarkdownAnswer>
    </ApiContext.Provider>
  )
  const result = render(view(streaming))
  return { turnId, rerender: (s: boolean) => result.rerender(view(s)), unmount: result.unmount }
}
const slide = (value: number) =>
  act(async () => {
    fireEvent.change(document.querySelector('.viz input[type=range]')!, { target: { value: String(value) } })
  })
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const text = () => document.querySelector('.viz-text')?.textContent
const stateOf = (c: VizChange | undefined): VizState => {
  if (!c || !('state' in c)) throw new Error(`not a state save: ${JSON.stringify(c)}`)
  return c.state
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('visualization learning state', () => {
  it('keeps saving after a failure and retries on request', async () => {
    let failures = 1
    const { api, calls } = fakeApi((c) => (failures-- > 0 ? Promise.reject(new Error('offline')) : echo(c)))
    mount(api)
    await slide(9)
    await advance(800)
    expect(calls).toHaveLength(1)
    expect(document.querySelector('.viz-save-error')).toBeTruthy()

    await slide(8)
    await advance(800)
    expect(calls).toHaveLength(2)
    expect(stateOf(calls[1]).values?.a).toBe(8)
    expect(document.querySelector('.viz-save-error')).toBeNull()
  })

  it('retries a failed save from the error notice', async () => {
    let failures = 1
    const { api, calls } = fakeApi((c) => (failures-- > 0 ? Promise.reject(new Error('offline')) : echo(c)))
    mount(api)
    await slide(9)
    await advance(800)
    expect(calls).toHaveLength(1)
    await act(async () => fireEvent.click(screen.getByText('다시 시도')))
    await advance(0)
    expect(calls).toHaveLength(2)
    expect(document.querySelector('.viz-save-error')).toBeNull()
  })

  it('debounces rapid changes into one save', async () => {
    const { api, calls } = fakeApi(echo)
    mount(api)
    await slide(3)
    await slide(4)
    await slide(5)
    await advance(800)
    expect(calls).toHaveLength(1)
    expect(stateOf(calls[0]).values?.a).toBe(5)
  })

  it('adopts a reset made on another device', async () => {
    let saves = 0
    const { api } = fakeApi((c) => (++saves === 1 ? echo(c) : Promise.resolve({ gen: 1 })))
    mount(api)
    // Completing the task saves at once (echoed); the next save finds another device's reset.
    await slide(9)
    expect(text()).toBe('값 27')
    expect(document.querySelectorAll('.viz-guide li.done')).toHaveLength(1)
    await slide(5)
    expect(text()).toBe('값 15')
    await advance(800)
    expect(text()).toBe('값 6')
    expect(document.querySelectorAll('.viz-guide li.done')).toHaveLength(0)
  })

  it('holds changes made while streaming and saves them once the answer is stored', async () => {
    const { api, calls } = fakeApi(echo)
    const { rerender } = mount(api, true)
    await slide(9)
    await advance(800)
    expect(calls).toHaveLength(0)
    await act(async () => rerender(false))
    await advance(0)
    expect(calls).toHaveLength(1)
    expect(stateOf(calls[0]).values?.a).toBe(9)
  })

  it('moves changes made during a reset to the new generation', async () => {
    let finish: (s: VizState) => void = () => {}
    const { api, calls } = fakeApi((c) =>
      'reset' in c ? new Promise<VizState>((resolve) => (finish = resolve)) : echo(c)
    )
    mount(api)
    await act(async () => fireEvent.click(screen.getByText('처음부터')))
    expect(calls).toEqual([{ reset: { from: 0 } }])
    await slide(7)
    await advance(800)
    expect(calls).toHaveLength(1)
    await act(async () => finish({ gen: 1 }))
    await advance(0)
    expect(calls).toHaveLength(2)
    expect(stateOf(calls[1]).gen).toBe(1)
    expect(stateOf(calls[1]).values?.a).toBe(7)
  })

  it('blocks state saves until a failed reset is resent', async () => {
    let failures = 1
    const { api, calls } = fakeApi((c) =>
      'reset' in c && failures-- > 0 ? Promise.reject(new Error('offline')) : echo(c)
    )
    mount(api)
    await act(async () => fireEvent.click(screen.getByText('처음부터')))
    await advance(0)
    await slide(7)
    await advance(800)
    expect(calls).toEqual([{ reset: { from: 0 } }])
    await act(async () => fireEvent.click(screen.getByText('다시 시도')))
    await advance(0)
    expect(calls[1]).toEqual({ reset: { from: 0 } })
  })

  it('ignores a state save that returns after 처음부터 was pressed', async () => {
    let finishSave: (s: VizState) => void = () => {}
    const { api, calls } = fakeApi((c) =>
      'state' in c && calls.length === 1
        ? new Promise<VizState>((resolve) => (finishSave = () => resolve(c.state)))
        : echo(c)
    )
    mount(api)
    // Completing the task saves at once; that reply is still on its way when the user restarts.
    await slide(9)
    expect(calls).toHaveLength(1)
    await act(async () => fireEvent.click(screen.getByText('처음부터')))
    expect(text()).toBe('값 6')
    await act(async () => finishSave(stateOf(calls[0])))
    await advance(0)
    expect(calls[1]).toEqual({ reset: { from: 0 } })
    expect(text()).toBe('값 6')
    expect(document.querySelectorAll('.viz-guide li.done')).toHaveLength(0)
    expect(calls.slice(2).every((c) => !('state' in c) || c.state.values?.a !== 9)).toBe(true)
  })

  it('saves a change held back while streaming even if the block remounts', async () => {
    const { api, calls } = fakeApi(echo)
    const first = mount(api, true)
    await slide(9)
    await advance(800)
    first.unmount()
    expect(calls).toHaveLength(0)
    mount(api, false, first.turnId)
    await advance(0)
    expect(calls).toHaveLength(1)
    expect(stateOf(calls[0]).values?.a).toBe(9)
  })
})
