// Learner state of one visualization block on this device. No React here.
import type { VizValue } from './expr'
import { defaultValues, type VizSpec } from './spec'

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
