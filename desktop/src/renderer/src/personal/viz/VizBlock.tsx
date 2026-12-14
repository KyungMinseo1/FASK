// An interactive fask-viz block: parsed once per source, state local to this component.
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useT } from '../../../../shared/i18n/react'
import { vizKey } from '../../../../shared/viz-source'
import { Icon } from '../ToolbarIcons'
import { formatValue, truthy, type VizValue } from './expr'
import { computeEnv, parseViz, type SliderControl, type VizControl, type VizSpec } from './spec'
import { initialState, type LocalVizState } from './state'
import { VizView } from './VizViews'
import { vizErrorText } from './errors'
import { TemplateText } from './math'

export interface VizTurn {
  questionId: string
  turnId: string
}
/** The answer is still streaming: a block that does not parse yet is pending, not broken. */
export const VizStreaming = createContext(false)
/** The turn whose answer holds the blocks; absent outside a stored turn. */
export const VizHost = createContext<VizTurn | undefined>(undefined)

// Survives remounts while streaming moves block boundaries; most recently used last.
const LOCAL = new Map<string, LocalVizState>()
const LOCAL_MAX = 50
function remember(key: string, state: LocalVizState): void {
  LOCAL.delete(key)
  LOCAL.set(key, state)
  if (LOCAL.size > LOCAL_MAX) LOCAL.delete(LOCAL.keys().next().value!)
}

const snap = (c: SliderControl, v: number): number => {
  const clamped = Math.min(Math.max(v, c.min), c.max)
  const stepped = c.min + Math.round((clamped - c.min) / c.step) * c.step
  // Strip binary noise such as 0.30000000000000004.
  return Math.min(Math.max(Number(stepped.toPrecision(12)), c.min), c.max)
}

function Control({
  control,
  value,
  playing,
  onChange,
  onPlay
}: {
  control: VizControl
  value: VizValue
  playing: boolean
  onChange: (id: string, value: VizValue) => void
  onPlay: (id: string | null) => void
}): React.JSX.Element | null {
  const t = useT()
  switch (control.type) {
    case 'slider':
      return (
        <label className="viz-control viz-slider" data-control-type="slider">
          <span className="viz-control-label">{control.label}</span>
          <input
            type="range"
            min={control.min}
            max={control.max}
            step={control.step}
            value={Number(value)}
            onChange={(e) => onChange(control.id, snap(control, Number(e.target.value)))}
          />
          <output className="viz-control-value">
            {formatValue(value)}
            {control.unit ? ` ${control.unit}` : ''}
          </output>
        </label>
      )
    case 'toggle':
      return (
        <label className="viz-control viz-toggle" data-control-type="toggle">
          <input
            type="checkbox"
            checked={value === true}
            onChange={(e) => onChange(control.id, e.target.checked)}
          />
          <span className="viz-control-label">{control.label}</span>
        </label>
      )
    case 'choice':
      return (
        <div className="viz-control viz-choice" data-control-type="choice">
          <span className="viz-control-label">{control.label}</span>
          <div className="segmented" role="group" aria-label={control.label}>
            {control.options.map((o) => (
              <button
                key={String(o.value)}
                type="button"
                className={o.value === value ? 'active' : undefined}
                aria-pressed={o.value === value}
                onClick={() => onChange(control.id, o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )
    case 'steps': {
      const n = Number(value)
      return (
        <div className="viz-control viz-steps" data-control-type="steps">
          <span className="viz-control-label">{control.label}</span>
          <div className="viz-steps-buttons">
            <button type="button" disabled={n <= 0} onClick={() => onChange(control.id, n - 1)}>
              {t('이전')}
            </button>
            <button
              type="button"
              disabled={n >= control.count - 1}
              onClick={() => onChange(control.id, n + 1)}
            >
              {t('다음')}
            </button>
            <button type="button" onClick={() => onPlay(playing ? null : control.id)}>
              {playing ? t('멈춤') : t('재생')}
            </button>
          </div>
          <span className="viz-steps-count">
            {n + 1}/{control.count}
          </span>
          {control.labels && <span className="viz-steps-label">{control.labels[n]}</span>}
        </div>
      )
    }
    case 'timer':
      return (
        <div className="viz-control viz-timer" data-control-type="timer">
          <span className="viz-control-label">{control.label}</span>
          <div className="viz-steps-buttons">
            <button type="button" onClick={() => onPlay(playing ? null : control.id)}>
              {playing ? t('멈춤') : t('재생')}
            </button>
            <button
              type="button"
              onClick={() => {
                onPlay(null)
                onChange(control.id, 0)
              }}
            >
              {t('처음으로')}
            </button>
          </div>
          <span className="viz-steps-count">{t('{{n}}초', { n: formatValue(Number(value)) })}</span>
        </div>
      )
    default:
      return null
  }
}

const VizWidget = memo(function VizWidget({
  spec,
  stateKey
}: {
  spec: VizSpec
  stateKey: string
}): React.JSX.Element {
  const t = useT()
  const host = useContext(VizHost)
  const cacheKey = `${host?.turnId ?? 'none'}:${stateKey}`
  const [state, setState] = useState<LocalVizState>(() => LOCAL.get(cacheKey) ?? initialState(spec))
  const stateRef = useRef(state)
  const cacheKeyRef = useRef(cacheKey)
  cacheKeyRef.current = cacheKey
  const update = useCallback((next: LocalVizState): void => {
    stateRef.current = next
    remember(cacheKeyRef.current, next)
    setState(next)
  }, [])
  const env = useMemo(() => computeEnv(spec, state.values), [spec, state.values])

  const setValue = useCallback(
    (id: string, value: VizValue): void => {
      const current = stateRef.current
      if (current.values[id] === value) return
      update({ ...current, values: { ...current.values, [id]: value } })
    },
    [update]
  )
  const sliders = useMemo(
    () => new Map(spec.controls.flatMap((c) => (c.type === 'slider' ? [[c.id, c] as const] : []))),
    [spec]
  )
  const onDrag = useCallback(
    (id: string, value: number): void => {
      const c = sliders.get(id)
      if (c && Number.isFinite(value)) setValue(id, snap(c, value))
    },
    [sliders, setValue]
  )

  // With a predict question, nothing shows (or completes) until it is answered or skipped.
  const predict = spec.predict
  const revealed = !predict || state.predicted !== undefined

  // A guide task is done once its condition has held; it stays done.
  useEffect(() => {
    if (!revealed) return
    const current = stateRef.current
    const add = spec.guide.flatMap((g, i) =>
      !current.done.includes(i) && truthy(g.when(env)) ? [i] : []
    )
    if (add.length) update({ ...current, done: [...current.done, ...add].sort((a, b) => a - b) })
  }, [spec, env, update, revealed])

  // Playback: steps advance once per second; a timer follows the clock every frame. Both stop when
  // the block scrolls out of view.
  const [playing, setPlaying] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!playing) return
    const control = spec.controls.find((c) => c.id === playing)
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) setPlaying(null)
    })
    if (root.current) observer.observe(root.current)
    let stop = (): void => {}
    if (control?.type === 'steps') {
      const timer = setInterval(() => {
        const n = Number(stateRef.current.values[playing] ?? 0)
        if (n < control.count - 1) setValue(playing, n + 1)
        if (n + 1 >= control.count - 1) setPlaying(null)
      }, 1000)
      stop = () => clearInterval(timer)
    } else if (control?.type === 'timer') {
      const current = Number(stateRef.current.values[playing] ?? 0)
      const start = !control.loop && current >= control.max ? 0 : current
      const t0 = performance.now()
      let frame = 0
      const tick = (now: number): void => {
        const t = start + ((now - t0) / 1000) * control.speed
        if (!control.loop && t >= control.max) {
          setValue(playing, control.max)
          setPlaying(null)
          return
        }
        setValue(playing, control.loop ? t % control.max : t)
        frame = requestAnimationFrame(tick)
      }
      frame = requestAnimationFrame(tick)
      stop = () => cancelAnimationFrame(frame)
    }
    return () => {
      stop()
      observer.disconnect()
    }
  }, [playing, spec, setValue])

  const choose = useCallback(
    (option: number): void => update({ ...stateRef.current, predicted: option }),
    [update]
  )

  const done = state.done.length
  return (
    <div className="viz" data-viz-key={stateKey} ref={root}>
      <div className="viz-head">
        <strong className="viz-title">{spec.title}</strong>
      </div>
      {!revealed && predict && (
        <div className="viz-predict">
          <p className="viz-predict-question">
            <TemplateText template={predict.question} env={env} />
          </p>
          <div className="viz-predict-options">
            {predict.options.map((o, i) => (
              <button key={i} type="button" onClick={() => choose(i)}>
                <TemplateText template={o} env={env} />
              </button>
            ))}
          </div>
          <button type="button" className="viz-predict-skip" onClick={() => choose(-1)}>
            {t('건너뛰고 보기')}
          </button>
        </div>
      )}
      {predict && state.predicted !== undefined && (
        <div className="viz-predict-result">
          {state.predicted >= 0 && (
            <strong className={state.predicted === predict.answer ? 'right' : 'wrong'}>
              {state.predicted === predict.answer ? t('정답') : t('오답')}
            </strong>
          )}
          <span>
            <TemplateText template={predict.explain} env={env} />
          </span>
        </div>
      )}
      {revealed && spec.controls.some((c) => c.type !== 'hidden') && (
        <div className="viz-controls">
          {spec.controls.map((c) => (
            <Control
              key={c.id}
              control={c}
              value={state.values[c.id]}
              playing={playing === c.id}
              onChange={setValue}
              onPlay={setPlaying}
            />
          ))}
        </div>
      )}
      {revealed && (
        <div className="viz-views">
          {spec.views.map((view, i) => (
            <VizView key={i} view={view} env={env} onDrag={onDrag} />
          ))}
        </div>
      )}
      {revealed && spec.guide.length > 0 && (
        <div className="viz-guide-wrap">
          <div className="viz-guide-head">
            <span>{t('해볼 것')}</span>
            <span className="viz-guide-count">
              {done}/{spec.guide.length}
            </span>
          </div>
          <ol className="viz-guide">
            {spec.guide.map((g, i) => {
              const finished = state.done.includes(i)
              return (
                <li key={i} className={finished ? 'done' : undefined}>
                  <Icon name={finished ? 'boxChecked' : 'box'} size={16} />
                  <div>
                    <span className="viz-guide-task">
                      <TemplateText template={g.task} env={env} />
                    </span>
                    {finished && (
                      <span className="viz-guide-explain">
                        <TemplateText template={g.explain} env={env} />
                      </span>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>
        </div>
      )}
      {spec.warnings.length > 0 && (
        <details className="viz-warnings">
          <summary>{t('일부 항목을 건너뛰었습니다 ({{n}})', { n: spec.warnings.length })}</summary>
          <ul>
            {spec.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
})

/** A ```fask-viz block; re-renders only when its source changes. */
export const VizBlock = memo(function VizBlock({ source }: { source: string }): React.JSX.Element {
  const t = useT()
  const streaming = useContext(VizStreaming)
  const parsed = useMemo(() => parseViz(source), [source])
  const key = useMemo(() => vizKey(source), [source])
  if (parsed.ok) return <VizWidget key={key} spec={parsed.spec} stateKey={key} />
  if (streaming) return <div className="viz viz-pending">{t('시각화를 준비하고 있습니다…')}</div>
  return (
    <div className="viz viz-error">
      <p>{t('시각화를 표시하지 못했습니다: {{error}}', { error: vizErrorText(t, parsed.error) })}</p>
      <details>
        <summary>{t('원본 보기')}</summary>
        <pre>{source}</pre>
      </details>
    </div>
  )
})
