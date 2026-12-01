import { useCallback, useEffect, useRef, useState } from 'react'
import type { KnowledgeApi, Snapshot } from '../../../preload/personal'
import { useApi } from './api'
import { i18n, t } from '../../../shared/i18n'

export function errorText(error: unknown): string {
  return t(
    error instanceof Error
      ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
      : String(error)
  )
}
export function useSnapshot(): {
  data: Snapshot | null
  refresh: () => Promise<void>
  error: string
} {
  const api = useApi()
  const [data, setData] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  // A late, older snapshot must not overwrite a newer one.
  const seq = useRef(0)
  // One fetch in flight per api; changes during it queue a single rerun, so a burst costs two fetches.
  const pending = useRef<{ api: KnowledgeApi; again: boolean; promise: Promise<void> } | null>(null)
  const refresh = useCallback((): Promise<void> => {
    const current = pending.current
    if (current?.api === api) {
      current.again = true
      return current.promise
    }
    const run = { api, again: false, promise: Promise.resolve() }
    run.promise = (async () => {
      try {
        do {
          run.again = false
          const my = ++seq.current
          try {
            const next = await api.snapshot()
            if (my === seq.current) {
              setData(next)
              setError('')
            }
          } catch (e) {
            if (my === seq.current) setError(errorText(e))
          }
        } while (run.again)
      } finally {
        if (pending.current === run) pending.current = null
      }
    })()
    pending.current = run
    return run.promise
  }, [api])
  useEffect(() => {
    const my = ++seq.current
    void api
      .snapshot()
      .then((next) => {
        if (my === seq.current) setData(next)
      })
      .catch((e) => {
        if (my === seq.current) setError(errorText(e))
      })
    return api.onChanged(() => void refresh())
  }, [api, refresh])
  return { data, refresh, error }
}
export function dateLabel(value: string): string {
  return new Date(value).toLocaleString(i18n.language === 'en' ? 'en-US' : 'ko-KR', {
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}
export const statuses = {
  saved: '저장됨',
  running: '답변 중',
  completed: '답변 완료',
  failed: '요청 실패',
  cancelled: '취소됨'
}
