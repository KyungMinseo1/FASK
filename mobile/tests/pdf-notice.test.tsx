// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import PdfNotice from '@desktop/renderer/src/personal/PdfNotice'

describe('PdfNotice', () => {
  afterEach(cleanup)

  it('says which earlier PDF was left out and why', () => {
    render(<PdfNotice carry={{ name: 'a.pdf', sent: false, reason: 'size' }} />)
    const text = screen.getByText(/이전 PDF a\.pdf가 이번 요청에서 제외되었습니다\./).textContent ?? ''
    expect(text).toContain(
      '화면 캡처와 PDF의 합산 용량이 전송 한도를 초과했습니다. 이전 대화 내용을 바탕으로 답변합니다.'
    )
  })

  it('confirms a carried PDF', () => {
    render(<PdfNotice carry={{ name: 'a.pdf', sent: true }} />)
    expect(screen.getByText('이전 질문의 PDF a.pdf를 함께 보냈습니다.')).toBeTruthy()
  })
})
