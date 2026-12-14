// Parser messages are Korean; fixed ones (or their tail after a field path) are i18n keys.
type Translate = (key: string, options?: Record<string, unknown>) => string

const FIXED = [
  'JSON 형식이 잘못되었습니다',
  '이 배치는 아직 지원하지 않습니다',
  'drag는 x나 y가 slider id일 때만 쓸 수 있습니다'
]

export function vizErrorText(t: Translate, error: string): string {
  let m = /^이 FASK 버전에서 열 수 없는 시각화입니다 \(v(\d+)\)$/.exec(error)
  if (m) return t('이 FASK 버전에서 열 수 없는 시각화입니다 (v{{n}})', { n: m[1] })
  m = /^시각화가 너무 복잡합니다 \(계산량 (\d+)\)$/.exec(error)
  if (m) return t('시각화가 너무 복잡합니다 (계산량 {{cost}})', { cost: m[1] })
  if (FIXED.includes(error)) return t(error)
  m = /^(.*?): (.*)$/.exec(error)
  if (m && FIXED.includes(m[2])) return `${m[1]}: ${t(m[2])}`
  return error
}
