import type { ReasoningEffort } from '../preload/personal'
import { t } from '../shared/i18n'

export function normalizeEndpoint(value: string): string {
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error('올바른 로컬 API endpoint를 입력해 주세요.')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('endpoint에는 http(s) 주소와 경로만 입력해 주세요.')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('현재 버전은 localhost, 127.0.0.1, ::1 로컬 endpoint를 지원합니다.')
  let path = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|responses|models)$/, '')
  path = path.replace(/(?:\/v1)+$/, '/v1')
  if (!path) path = '/v1'
  url.pathname = path
  return url.toString().replace(/\/$/, '')
}
export type WireMessage = {
  role: 'user' | 'assistant' | 'system'
  content:
    | string
    | { type: string; text?: string; image_url?: { url: string }; file?: { filename: string; file_data: string } }[]
}
export const PDF_UNSUPPORTED =
  '선택한 모델 또는 API가 PDF 입력을 지원하지 않습니다. PDF를 지원하는 모델을 선택해 주세요.'
export const PDF_TOO_LARGE = 'API가 PDF 크기 한도를 넘었다고 응답했습니다. 더 작은 PDF로 다시 시도해 주세요.'
export const PDF_CONTEXT =
  'PDF 내용이 모델의 컨텍스트 한도를 넘었습니다. 페이지 수를 줄인 PDF나 더 긴 컨텍스트를 지원하는 모델을 사용해 주세요.'
export const PDF_CORRUPT =
  'API가 PDF를 읽지 못했습니다. 파일이 손상되었거나 암호로 보호되어 있지 않은지 확인해 주세요.'
export const PDF_FAILED =
  'API가 PDF가 포함된 요청을 처리하지 못했습니다. 모델의 PDF 지원 여부와 파일을 확인해 주세요.'
export const PDF_ERRORS = [PDF_UNSUPPORTED, PDF_TOO_LARGE, PDF_CONTEXT, PDF_CORRUPT, PDF_FAILED] as const

const CONTEXT_CODES = ['context_length_exceeded', 'context_window_exceeded']
const TOO_LARGE_CODES = ['file_too_large', 'request_too_large', 'payload_too_large', 'request_entity_too_large']
const CORRUPT_CODES = ['invalid_pdf', 'corrupted_file', 'file_corrupted', 'unreadable_file', 'password_protected']
const UNSUPPORTED_CODES = ['unsupported_file_type', 'unsupported_content_type', 'unsupported_media_type', 'unsupported_file']

/**
 * The user-facing message for a provider error on a request carrying a PDF; null when the error is
 * about something else (an unrelated parameter or another content part). Order: explicit code,
 * error parameter, HTTP status, message pattern, generic PDF failure. `partType` names the type of
 * request part `messages[m].content[p]`.
 */
export function pdfError(
  status: number | null,
  body: string,
  partType: (message: number, part: number) => string | undefined = () => undefined
): string | null {
  let codes: string[] = []
  let param = ''
  let detail = body
  try {
    const obj: unknown = JSON.parse(body)
    if (obj && typeof obj === 'object') {
      const o = obj as Record<string, unknown>
      const e = o.error ?? o
      if (typeof e === 'string') detail = e
      else if (e && typeof e === 'object') {
        const err = e as Record<string, unknown>
        codes = [err.code, err.type].filter((s): s is string => typeof s === 'string').map((s) => s.toLowerCase())
        param = typeof err.param === 'string' ? err.param : ''
        detail = [err.message, o.message, o.detail].filter((s): s is string => typeof s === 'string').join(' ')
      }
    }
  } catch {
    /* Not JSON: the body itself is the detail. */
  }
  if (codes.some((c) => CONTEXT_CODES.includes(c))) return PDF_CONTEXT
  if (codes.some((c) => TOO_LARGE_CODES.includes(c))) return PDF_TOO_LARGE
  if (codes.some((c) => CORRUPT_CODES.includes(c))) return PDF_CORRUPT
  if (codes.some((c) => UNSUPPORTED_CODES.includes(c))) return PDF_UNSUPPORTED
  let mentionsPdf = false
  if (param) {
    if (!/messages|content|file/i.test(param)) return null
    const at = /messages\[(\d+)\]\.content\[(\d+)\]/.exec(param)
    const type = at ? partType(Number(at[1]), Number(at[2])) : undefined
    if (type !== undefined && type !== 'file') return null
    if (/content\[\d+\]\.type$/.test(param)) return PDF_UNSUPPORTED
    if (/file_data|\.file(\.|$)/.test(param)) mentionsPdf = true
  }
  if (status === 413) return PDF_TOO_LARGE
  if (status === 415) return PDF_UNSUPPORTED
  mentionsPdf ||= /\bpdf\b|\bfile\b|document/i.test(detail)
  if (/context[ _-]?length|context window|maximum context|too many tokens|token limit|prompt is too long/i.test(detail))
    return PDF_CONTEXT
  if (mentionsPdf && /too large|size limit|exceeds? (the )?(maximum|max|allowed) (file )?size|\b\d+\s?mb\b/i.test(detail))
    return PDF_TOO_LARGE
  if (
    mentionsPdf &&
    /corrupt|damaged|encrypted|password|not a valid pdf|invalid pdf|(could not|unable to|failed to) (parse|read|process|decode|extract) (the )?(pdf|file|document)/i.test(
      detail
    )
  )
    return PDF_CORRUPT
  if (
    mentionsPdf &&
    /not support|unsupported|does not (accept|allow)|supported values|invalid value|unknown (variant|type)|not (allowed|permitted)/i.test(
      detail
    )
  )
    return PDF_UNSUPPORTED
  return PDF_FAILED
}

/** At most `max` bytes of a response body, then the rest is cancelled; '' when there is none or reading fails. */
async function readLimited(res: Response, max: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < max) {
      const { value, done } = await reader.read()
      if (done) break
      chunks.push(value.subarray(0, max - size))
      size += Math.min(value.length, max - size)
    }
    await reader.cancel()
  } catch {
    return ''
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}
export async function localModels(endpoint: string, key: string): Promise<string[]> {
  const res = await fetch(`${normalizeEndpoint(endpoint)}/models`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(15000),
    redirect: 'error'
  })
  if (!res.ok) throw statusError(res.status)
  const body = (await res.json()) as {
    data?: { id?: string }[]
    models?: { id?: string; slug?: string }[]
  }
  const ids = (body.data ?? body.models ?? [])
    .map((m) => m.id ?? ('slug' in m ? m.slug : ''))
    .filter((id): id is string => typeof id === 'string' && !!id)
  return [...new Set(ids)].sort()
}
function statusError(status: number): Error {
  const hint =
    status === 401 || status === 403
      ? '로컬 접속 키를 확인해 주세요.'
      : status === 404
        ? 'endpoint 또는 모델을 확인해 주세요.'
        : status === 429
          ? '한도에 도달했습니다. 프록시에서 상태를 확인해 주세요.'
          : 'OpenAI compatible API의 실행 상태와 모델 연결을 확인해 주세요.'
  return new Error(t('로컬 API 오류 ({{status}}). {{hint}}', { status, hint: t(hint) }))
}
/** Endpoints that answered HTTP 400 to `stream_options`; asked without it for the rest of the session. */
const noUsageOption = new Set<string>()
export async function streamChat(
  endpoint: string,
  key: string,
  model: string,
  messages: WireMessage[],
  signal: AbortSignal,
  options: { reasoningEffort?: ReasoningEffort },
  delta: (text: string, actualModel?: string) => void
): Promise<{ usage: { input: number; output: number } | null }> {
  if (!model.trim()) throw new Error('설정에서 사용할 모델을 선택해 주세요.')
  const base = normalizeEndpoint(endpoint)
  const send = async (withUsage: boolean): Promise<Response> => {
    try {
      return await fetch(`${base}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {})
        },
        body: JSON.stringify({
          model,
          messages,
          stream: true,
          ...(withUsage ? { stream_options: { include_usage: true } } : {}),
          ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {})
        })
      })
    } catch (e) {
      if (signal.aborted) throw new Error('요청을 취소했습니다.')
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        throw new Error('응답 시간이 초과되었습니다. 다시 시도해 주세요.')
      throw new Error(
        '로컬 API에 연결할 수 없습니다. OpenAI compatible API 실행과 endpoint를 확인해 주세요.'
      )
    }
  }
  const hasFile = messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'file'))
  const partType = (m: number, p: number): string | undefined => {
    const content = messages[m]?.content
    return Array.isArray(content) ? content[p]?.type : undefined
  }
  let retried = false
  let res = await send(!noUsageOption.has(base))
  if (res.status === 400 && !noUsageOption.has(base)) {
    noUsageOption.add(base)
    retried = true
    await res.body?.cancel()
    res = await send(false)
  }
  if (!res.ok) {
    if (hasFile && [400, 413, 415, 422].includes(res.status)) {
      // The provider body is read (bounded) only to classify it; it is never logged.
      const message = pdfError(res.status, await readLimited(res, 4096), partType)
      if (message) {
        // The 400 was about the PDF, not stream_options; keep asking with usage next time.
        if (retried) noUsageOption.delete(base)
        throw new Error(message)
      }
    }
    throw statusError(res.status)
  }
  if (!res.body) throw new Error('응답 스트림이 없습니다.')
  const reader = res.body.getReader(),
    decoder = new TextDecoder()
  let buffer = '',
    completed = false,
    received = false
  let usage: { input: number; output: number } | null = null
  const event = (block: string): void => {
    const data = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
    if (!data) return
    if (data.trim() === '[DONE]') {
      completed = true
      return
    }
    let item: {
      error?: unknown
      model?: string
      choices?: { delta?: { content?: string }; finish_reason?: string | null }[]
      usage?: { prompt_tokens?: number; completion_tokens?: number } | null
    }
    try {
      item = JSON.parse(data)
    } catch {
      throw new Error('프록시의 스트림 형식을 읽을 수 없습니다.')
    }
    if (item.error) {
      const message =
        hasFile && !received ? pdfError(null, JSON.stringify({ error: item.error }), partType) : null
      throw new Error(
        message ?? '프록시가 추론 오류를 반환했습니다. OpenAI compatible API에서 연결 상태를 확인해 주세요.'
      )
    }
    if (item.usage && typeof item.usage === 'object')
      usage = {
        input: Number(item.usage.prompt_tokens) || 0,
        output: Number(item.usage.completion_tokens) || 0
      }
    const choice = item.choices?.[0]
    if (typeof choice?.delta?.content === 'string') {
      received = true
      delta(choice.delta.content, item.model)
    }
    if (choice?.finish_reason) {
      if (choice.finish_reason === 'length')
        throw new Error('모델의 출력 한도에 도달했습니다. 부분 답변을 저장했습니다.')
      if (!['stop', 'tool_calls'].includes(choice.finish_reason))
        throw new Error('모델이 답변을 완료하지 못했습니다.')
      completed = true
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer = (buffer + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n')
      let end: number
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        event(buffer.slice(0, end))
        buffer = buffer.slice(end + 2)
      }
      if (done) {
        if (buffer.trim()) event(buffer)
        break
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (!completed) throw new Error('완료 신호 없이 연결이 끊겼습니다. 부분 답변을 저장했습니다.')
  return { usage }
}
