// Learner state of one visualization block on this device, and its exchange with storage. No React here.
import type { VizState } from '../../../../preload/personal'
import type { VizValue } from './expr'
import { defaultValues, type SliderControl, type VizControl, type VizSpec } from './spec'

export interface LocalVizState {
  values: Record<string, VizValue>
  done: number[]
  predicted?: number
  /** Reset generation this state belongs to (issued by the server). */
  gen: number
  /** When values last changed here or in an adopted save; undefined = untouched since gen began. */
  valuesAt?: number
  /** Largest valuesAt seen from storage; a local change is stamped above it. */
  knownAt: number
}

export function initialState(spec: VizSpec): LocalVizState {
  return { values: defaultValues(spec), done: [], gen: 0, knownAt: 0 }
}

/** Clamps to the slider range and snaps to its step. */
export function snapSlider(c: SliderControl, v: number): number {
  const clamped = Math.min(Math.max(v, c.min), c.max)
  const stepped = c.min + Math.round((clamped - c.min) / c.step) * c.step
  // Strip binary noise such as 0.30000000000000004.
  return Math.min(Math.max(Number(stepped.toPrecision(12)), c.min), c.max)
}

/** A stored value made valid for `c`, or undefined when it does not fit (timers always restart). */
function cleanValue(c: VizControl, v: unknown): VizValue | undefined {
  switch (c.type) {
    case 'slider':
      return typeof v === 'number' && Number.isFinite(v) ? snapSlider(c, v) : undefined
    case 'toggle':
      return typeof v === 'boolean' ? v : undefined
    case 'choice':
      return c.options.find((o) => o.value === v)?.value
    case 'steps':
      return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < c.count ? v : undefined
    default:
      return undefined
  }
}

function cleanValues(spec: VizSpec, stored: VizState['values']): Record<string, VizValue> {
  const out: Record<string, VizValue> = {}
  if (!stored) return out
  for (const c of spec.controls) {
    if (!Object.hasOwn(stored, c.id)) continue
    const v = cleanValue(c, stored[c.id])
    if (v !== undefined) out[c.id] = v
  }
  return out
}

const cleanDone = (spec: VizSpec, done: number[] | undefined): number[] =>
  (done ?? []).filter((i) => i < spec.guide.length)

function cleanPredicted(spec: VizSpec, p: number | undefined): number | undefined {
  return spec.predict && p !== undefined && p >= -1 && p < spec.predict.options.length ? p : undefined
}

/** Stored state → local, keeping only values valid for this spec (timer values reset to 0). */
export function fromStored(spec: VizSpec, stored: VizState): LocalVizState {
  const predicted = cleanPredicted(spec, stored.predicted)
  return {
    values: { ...defaultValues(spec), ...cleanValues(spec, stored.values) },
    done: cleanDone(spec, stored.done).sort((a, b) => a - b),
    ...(predicted !== undefined ? { predicted } : {}),
    gen: stored.gen,
    ...(stored.valuesAt !== undefined ? { valuesAt: stored.valuesAt } : {}),
    knownAt: stored.valuesAt ?? 0
  }
}

/** Applies a stored state (save reply or snapshot); returns `local` itself when nothing changes. */
export function reconcile(spec: VizSpec, local: LocalVizState, stored: VizState): LocalVizState {
  if (stored.gen < local.gen) return local
  // Another device reset the block: its generation wins, unsaved local changes are dropped.
  if (stored.gen > local.gen) return fromStored(spec, stored)
  const done = [...new Set([...local.done, ...cleanDone(spec, stored.done)])].sort((a, b) => a - b)
  const predicted = cleanPredicted(spec, stored.predicted) ?? local.predicted
  const newer = (stored.valuesAt ?? -1) > (local.valuesAt ?? -1)
  const knownAt = Math.max(local.knownAt, stored.valuesAt ?? 0)
  const values = newer ? { ...local.values, ...cleanValues(spec, stored.values) } : local.values
  const sameValues =
    values === local.values || Object.keys(values).every((k) => values[k] === local.values[k])
  if (
    done.length === local.done.length &&
    predicted === local.predicted &&
    sameValues &&
    (!newer || stored.valuesAt === local.valuesAt) &&
    knownAt === local.knownAt
  )
    return local
  return {
    values: sameValues ? local.values : values,
    done,
    ...(predicted !== undefined ? { predicted } : {}),
    gen: local.gen,
    ...((newer ? stored.valuesAt : local.valuesAt) !== undefined
      ? { valuesAt: newer ? stored.valuesAt : local.valuesAt }
      : {}),
    knownAt
  }
}

/** Local → wire state: gen; values (without timer ids) + valuesAt only when valuesAt is set; done if non-empty; predicted if set. */
export function toStored(spec: VizSpec, local: LocalVizState): VizState {
  const values: Record<string, number | boolean | string> = {}
  for (const c of spec.controls) {
    if (c.type === 'timer' || c.type === 'hidden' || !Object.hasOwn(local.values, c.id)) continue
    const v = local.values[c.id]
    // The server keeps strings up to 40 characters; a longer choice value stays local.
    if (typeof v !== 'string' || v.length <= 40) values[c.id] = v
  }
  return {
    gen: local.gen,
    ...(local.valuesAt !== undefined ? { values, valuesAt: local.valuesAt } : {}),
    ...(local.done.length ? { done: local.done } : {}),
    ...(local.predicted !== undefined ? { predicted: local.predicted } : {})
  }
}

/** Timestamp for a local values change, above anything seen so far (clock skew between devices). */
export function stamp(local: LocalVizState): number {
  return Math.max(Date.now(), local.knownAt + 1, (local.valuesAt ?? 0) + 1)
}
