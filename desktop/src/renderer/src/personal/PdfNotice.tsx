import type { PdfCarry } from '../../../preload/personal'
import { useT } from '../../../shared/i18n/react'

const OMITTED: Record<Exclude<Exclude<PdfCarry, { sent: true }>['reason'], 'off'>, string> = {
  size: '화면 캡처와 PDF의 합산 용량이 전송 한도를 초과했습니다. 이전 대화 내용을 바탕으로 답변합니다.',
  missing: '저장된 PDF 파일을 찾을 수 없습니다. 이전 대화 내용을 바탕으로 답변합니다.',
  invalid:
    '저장된 PDF 파일이 손상되었거나 바뀌어 보내지 않았습니다. 이전 대화 내용을 바탕으로 답변합니다.',
  route:
    '질문한 PC가 PDF 없이 모델을 골라 PDF를 보내지 않았습니다. 이전 대화 내용을 바탕으로 답변합니다.'
}

/** What happened to the conversation's earlier PDF in one turn's request. */
export default function PdfNotice({ carry }: { carry: PdfCarry }): React.JSX.Element {
  const tr = useT()
  const { name } = carry
  if (carry.sent)
    return <p className="notice">{tr('이전 질문의 PDF {{name}}를 함께 보냈습니다.', { name })}</p>
  if (carry.reason === 'off')
    return (
      <p className="notice">
        {tr('이전 PDF {{name}}를 다시 보내지 않았습니다. (재첨부 꺼짐)', { name })}
      </p>
    )
  return (
    <p className="notice">
      {tr('이전 PDF {{name}}가 이번 요청에서 제외되었습니다.', { name })}{' '}
      {tr(OMITTED[carry.reason])}
    </p>
  )
}
