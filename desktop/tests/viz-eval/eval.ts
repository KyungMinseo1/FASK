// fask-viz model benchmark: generation → automatic inspection (→ real render) → cross-model judging
// → metrics. Run through `npm run eval:viz -- [options]` (tests/viz-eval.cjs bundles this file).
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { answerHead, type PromptLanguage, type VisualMode } from '../../src/main/prompts'
import { streamChat } from '../../src/main/local-api'
import { findVizBlocks, stripViz } from '../../src/shared/viz-source'
import { computeEnv, defaultValues, parseViz } from '../../src/renderer/src/personal/viz/spec'
import {
  inspectViz,
  runCheck,
  type CheckResult,
  type VizCheck,
  type VizInspection
} from '../../src/renderer/src/personal/viz/inspect'
import judgePrompt from './judge.md'
import rubricPrompt from './rubric-check.md'
import devSet from './dev.json'
import holdoutSet from './holdout.json'
import waiverList from './rubric-waivers.json'

declare const DESKTOP_DIR: string
const EVAL_DIR = join(DESKTOP_DIR, 'tests', 'viz-eval')
const OUT = join(EVAL_DIR, 'out')

/** Token estimates for the pre-run forecast. */
const ESTIMATE = {
  generationInput: { auto: 1600, required: 3400 },
  generationOutput: 2000,
  judgeInputBase: 1700,
  judgeOutput: 200
}

// ---------------------------------------------------------------- dataset

type Expect = 'must' | 'helpful' | 'none'
interface Rubric {
  elements: string[]
  relations: string[]
  facts: string[]
  interactions: string[]
}
interface DataItem {
  id: string
  domain: string
  expect: Expect
  question: string
  rubric?: Rubric
  checks?: VizCheck[]
}
const SETS: Record<'dev' | 'holdout', DataItem[]> = {
  dev: devSet as DataItem[],
  holdout: holdoutSet as DataItem[]
}
const waivers = waiverList as Record<string, string>

// ---------------------------------------------------------------- options

interface Options {
  set: 'dev' | 'holdout'
  runs: number
  langs: PromptLanguage[]
  traceChars: number
  render: boolean
  maxRequests: number
  fresh: boolean
  limit: number | null
  mock: boolean
  checkRubrics: boolean
  dryRun: boolean
}
const PRESETS = {
  quick: { runs: 1, langs: ['ko'], traceChars: 6000, render: false },
  standard: { runs: 3, langs: ['ko'], traceChars: 12000, render: true },
  full: { runs: 5, langs: ['ko', 'en'], traceChars: 12000, render: true }
} as const

function usage(message: string): never {
  console.error(`${message}

사용법: npm run eval:viz -- [--set dev|holdout] [--preset quick|standard|full] [--runs N]
  [--prompt-lang ko|en|both] [--trace-chars N] [--render|--no-render] [--max-requests N]
  [--fresh] [--limit N] [--mock] [--check-rubrics] [--dry-run]
환경 변수: FASK_EVAL_MODELS(쉼표 목록), FASK_EVAL_JUDGES(서로 다른 모델 3개),
  FASK_EVAL_ENDPOINT(기본 http://127.0.0.1:8317/v1), FASK_EVAL_KEY(선택)`)
  process.exit(2)
}

function parseOptions(argv: string[]): Options {
  const flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) usage(`알 수 없는 인자: ${a}`)
    const name = a.slice(2)
    const takesValue = ['set', 'preset', 'runs', 'prompt-lang', 'trace-chars', 'max-requests', 'limit'].includes(name)
    if (takesValue) {
      if (i + 1 >= argv.length) usage(`${a}에 값이 필요합니다`)
      flags.set(name, argv[++i])
    } else if (['render', 'no-render', 'fresh', 'mock', 'check-rubrics', 'dry-run'].includes(name)) flags.set(name, true)
    else usage(`알 수 없는 인자: ${a}`)
  }
  const set = (flags.get('set') ?? 'dev') as string
  if (set !== 'dev' && set !== 'holdout') usage('--set은 dev나 holdout이어야 합니다')
  const presetName = (flags.get('preset') ?? (set === 'dev' ? 'quick' : 'standard')) as string
  if (!Object.hasOwn(PRESETS, presetName)) usage('--preset은 quick, standard, full 중 하나여야 합니다')
  const preset = PRESETS[presetName as keyof typeof PRESETS]
  const int = (name: string, lo: number, hi: number, fallback: number): number => {
    const raw = flags.get(name)
    if (raw === undefined) return fallback
    const n = Number(raw)
    if (!Number.isInteger(n) || n < lo || n > hi) usage(`--${name}은 ${lo}–${hi} 사이 정수여야 합니다`)
    return n
  }
  const lang = flags.get('prompt-lang')
  if (lang !== undefined && !['ko', 'en', 'both'].includes(lang as string)) usage('--prompt-lang은 ko, en, both 중 하나여야 합니다')
  const langs: PromptLanguage[] =
    lang === undefined ? [...preset.langs] : lang === 'both' ? ['ko', 'en'] : [lang as PromptLanguage]
  return {
    set,
    runs: int('runs', 1, 10, preset.runs),
    langs,
    traceChars: int('trace-chars', 2000, 20000, preset.traceChars),
    render: flags.has('no-render') ? false : flags.has('render') ? true : preset.render,
    maxRequests: int('max-requests', 1, 1_000_000, 1500),
    fresh: flags.has('fresh'),
    limit: flags.has('limit') ? int('limit', 1, 10_000, 0) : null,
    mock: flags.has('mock'),
    checkRubrics: flags.has('check-rubrics'),
    dryRun: flags.has('dry-run')
  }
}

// ---------------------------------------------------------------- mock server

const MOCK_BLOCK = JSON.stringify({
  v: 1,
  title: '모의 시각화',
  controls: [{ id: 'a', type: 'slider', label: 'a', min: 0, max: 10, step: 1, value: 2 }],
  views: [{ type: 'text', text: '값 @{a*3}' }],
  guide: [{ task: 'a를 8 이상으로 올려 보세요', when: 'a>=8', explain: '값이 커졌습니다' }]
})
const MOCK_SKIP = ['오타', '약자', '번역', '수도', '끓는점', '행성', '즉위', '뜻']
const JUDGE_HEAD = judgePrompt.trim().split('\n')[0]
const RUBRIC_HEAD = rubricPrompt.trim().split('\n')[0]

function mockReply(model: string, system: string, user: string): string {
  if (system.startsWith(JUDGE_HEAD)) {
    const id = String(JSON.parse(user).id ?? '')
    const n = Number(id.slice(-2))
    const partial = model === 'mock-j2' && n % 2 === 0
    return JSON.stringify({ semantic: partial ? 'partial' : 'correct', interaction: 'correct', usable: true, reason: 'm' })
  }
  if (system.startsWith(RUBRIC_HEAD)) return JSON.stringify({ ok: true, problems: [] })
  const required = system.includes('반드시 하나') || system.includes('must include exactly one')
  const block = `설명 문단입니다.\n\n\`\`\`fask-viz\n${MOCK_BLOCK}\n\`\`\`\n\n마무리 문단입니다.`
  if (required) return block
  return MOCK_SKIP.some((k) => user.includes(k)) ? '짧은 답변입니다.' : block
}

async function startMock(): Promise<{ server: Server; endpoint: string; counts: Record<string, number> }> {
  const counts: Record<string, number> = {}
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const input = JSON.parse(body) as { model: string; messages: { role: string; content: string }[] }
      counts[input.model] = (counts[input.model] ?? 0) + 1
      const system = input.messages.find((m) => m.role === 'system')?.content ?? ''
      const user = input.messages.at(-1)?.content ?? ''
      const reply = mockReply(input.model, system, user)
      res.setHeader('Content-Type', 'text/event-stream')
      res.write(`data: ${JSON.stringify({ model: input.model, choices: [{ delta: { content: reply } }] })}\n\n`)
      res.write(
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: system.length, completion_tokens: reply.length } })}\n\n`
      )
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as { port: number }).port
  return { server, endpoint: `http://127.0.0.1:${port}/v1`, counts }
}

// ---------------------------------------------------------------- calls

const sha = (s: string): string => createHash('sha256').update(s).digest('hex')
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** At most `n` concurrent calls per model. */
function limiter(n: number): (model: string, fn: () => Promise<void>) => Promise<void> {
  const active = new Map<string, number>()
  const waiting = new Map<string, (() => void)[]>()
  return async (model, fn) => {
    if ((active.get(model) ?? 0) >= n)
      await new Promise<void>((r) => waiting.set(model, [...(waiting.get(model) ?? []), r]))
    active.set(model, (active.get(model) ?? 0) + 1)
    try {
      await fn()
    } finally {
      active.set(model, active.get(model)! - 1)
      waiting.get(model)?.shift()?.()
    }
  }
}

interface CallResult {
  text: string
  usage: { input: number; output: number; estimated?: true }
  ms: number
}

async function call(
  endpoint: string,
  key: string,
  model: string,
  system: string,
  user: string
): Promise<CallResult> {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now()
    let text = ''
    try {
      const { usage } = await streamChat(
        endpoint,
        key,
        model,
        [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        AbortSignal.timeout(180_000),
        {},
        (d) => (text += d)
      )
      return {
        text,
        usage: usage ?? { input: 0, output: Math.round(text.length / 3), estimated: true },
        ms: Date.now() - started
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (attempt < 3 && /429|rate|limit|한도/i.test(message)) {
        console.warn(`  ${model}: 요청 한도, 60초 뒤 다시 시도 (${attempt + 1}/3)`)
        await pause(60_000)
        continue
      }
      throw new Error(message)
    }
  }
}

// ---------------------------------------------------------------- cache

interface GenEntry {
  key: string
  model: string
  set: string
  lang: PromptLanguage
  id: string
  mode: VisualMode
  run: number
  answer: string
  usage: CallResult['usage']
  ms: number
  error?: string
}
interface Verdict {
  semantic: 'correct' | 'partial' | 'wrong'
  interaction: 'correct' | 'wrong' | 'none'
  usable: boolean
  reason: string
}
interface JudgeEntry {
  key: string
  judge: string
  itemKey: string
  verdict: Verdict | null
  error?: string
}
interface RenderResult {
  renderOk: boolean
  renderMs: number | null
  viewErrors: number
  consoleErrors: number
  invisibleAt: string[]
  controlsTested: Record<string, number>
  frameP95: number | null
}
interface RenderEntry {
  itemKey: string
  buildHash: string
  result: RenderResult
}

function readJsonl<T extends { key?: string; itemKey?: string }>(file: string, keyOf: (e: T) => string): Map<string, T> {
  const map = new Map<string, T>()
  if (!existsSync(file)) return map
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as T
      map.set(keyOf(e), e)
    } catch {
      /* a torn last line from an interrupted run */
    }
  }
  return map
}

// ---------------------------------------------------------------- analysis

interface Item {
  key: string
  model: string
  set: string
  lang: PromptLanguage
  id: string
  domain: string
  expect: Expect
  mode: 'auto' | 'required'
  run: number
  answer: string
  error?: string
  usage: CallResult['usage']
  ms: number
  hasBlock: boolean
  jsonValid: boolean
  schemaValid: boolean
  views: number
  viewsOk: number
  warnings: number
  envFinite: boolean
  inspection?: VizInspection
  checks: { kind: string; result: CheckResult }[]
  render?: RenderResult
  usable: boolean
  judging?: {
    judges: string[]
    tiebreaker: string | null
    verdicts: (Verdict | null)[]
    tiebreak?: Verdict | null
    final: { semantic?: string; interaction?: string; usable?: boolean }
    status: Record<'semantic' | 'interaction' | 'usable', 'agree' | 'tiebreak' | 'unresolved'>
  }
}

function analyze(entry: GenEntry, data: DataItem, traceChars: number): Item {
  const block = entry.error ? undefined : findVizBlocks(entry.answer).find((b) => b.closed)
  const item: Item = {
    key: entry.key,
    model: entry.model,
    set: entry.set,
    lang: entry.lang,
    id: entry.id,
    domain: data.domain,
    expect: data.expect,
    mode: entry.mode as 'auto' | 'required',
    run: entry.run,
    answer: entry.answer,
    ...(entry.error ? { error: entry.error } : {}),
    usage: entry.usage,
    ms: entry.ms,
    hasBlock: !!block,
    jsonValid: false,
    schemaValid: false,
    views: 0,
    viewsOk: 0,
    warnings: 0,
    envFinite: false,
    checks: [],
    usable: false
  }
  if (!block) return item
  try {
    JSON.parse(block.body)
    item.jsonValid = true
  } catch {
    return item
  }
  const parsed = parseViz(block.body)
  if (!parsed.ok) return item
  const spec = parsed.spec
  item.schemaValid = true
  item.views = spec.views.length
  item.viewsOk = spec.views.filter((v) => v.type !== 'invalid' && v.type !== 'unsupported').length
  item.warnings = spec.warnings.length
  const env = computeEnv(spec, defaultValues(spec))
  item.envFinite = Object.values(env).every((v) => typeof v !== 'number' || Number.isFinite(v))
  item.inspection = inspectViz(spec, traceChars)
  item.checks = (data.checks ?? []).map((c) => ({ kind: c.kind, result: runCheck(spec, c) }))
  return item
}

function usableOf(item: Item, render: boolean): boolean {
  const i = item.inspection
  return (
    item.schemaValid &&
    item.viewsOk === item.views &&
    item.warnings === 0 &&
    item.envFinite &&
    !!i &&
    i.renderable &&
    i.emptySettings === 0 &&
    i.responsive &&
    i.errors === 0 &&
    (!render || item.render?.renderOk === true)
  )
}

function blockSource(answer: string): unknown {
  const block = findVizBlocks(answer).find((b) => b.closed)
  return block ? JSON.parse(block.body) : null
}

function validVerdict(v: unknown): v is Verdict {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    ['correct', 'partial', 'wrong'].includes(o.semantic as string) &&
    ['correct', 'wrong', 'none'].includes(o.interaction as string) &&
    typeof o.usable === 'boolean'
  )
}

function parseJsonReply(text: string): unknown {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- metrics

interface Unit {
  question: string
  n: number
  N: number
}
interface Metric {
  name: string
  n: number
  N: number
  ratio: number | null
  wilson: [number, number] | null
  bootstrap: [number, number] | null
  target: string
  verdict: '통과' | '미달' | '기록'
}

function wilson(n: number, N: number): [number, number] | null {
  if (N === 0) return null
  const z = 1.96
  const p = n / N
  const denom = 1 + (z * z) / N
  const center = (p + (z * z) / (2 * N)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / N + (z * z) / (4 * N * N))) / denom
  return [Math.max(0, center - half), Math.min(1, center + half)]
}

function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Question-level bootstrap: questions resampled with replacement 1,000 times (seed 1), 2.5/97.5 percentiles. */
function bootstrap(units: Unit[]): [number, number] | null {
  const byQuestion = new Map<string, { n: number; N: number }>()
  for (const u of units) {
    const q = byQuestion.get(u.question) ?? { n: 0, N: 0 }
    q.n += u.n
    q.N += u.N
    byQuestion.set(u.question, q)
  }
  const groups = [...byQuestion.values()]
  if (!groups.length || groups.every((g) => g.N === 0)) return null
  const random = mulberry32(1)
  const ratios: number[] = []
  for (let i = 0; i < 1000; i++) {
    let n = 0
    let N = 0
    for (let j = 0; j < groups.length; j++) {
      const g = groups[Math.floor(random() * groups.length)]
      n += g.n
      N += g.N
    }
    if (N > 0) ratios.push(n / N)
  }
  ratios.sort((a, b) => a - b)
  return [ratios[Math.floor(ratios.length * 0.025)], ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.975))]]
}

function metric(name: string, units: Unit[], target: { op: '>=' | '<='; value: number } | null): Metric {
  const n = units.reduce((s, u) => s + u.n, 0)
  const N = units.reduce((s, u) => s + u.N, 0)
  const ratio = N ? n / N : null
  const verdict: Metric['verdict'] =
    !target || ratio === null
      ? '기록'
      : (target.op === '>=' ? ratio >= target.value : ratio <= target.value)
        ? '통과'
        : '미달'
  return {
    name,
    n,
    N,
    ratio,
    wilson: wilson(n, N),
    bootstrap: bootstrap(units),
    target: target ? `${target.op === '>=' ? '≥' : '≤'} ${Math.round(target.value * 100)}%` : '기록',
    verdict
  }
}

const percentile = (values: number[], p: number): number | null => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
}
const mean = (values: number[]): number | null =>
  values.length ? values.reduce((s, v) => s + v, 0) / values.length : null

function metricsFor(items: Item[], render: boolean): Metric[] {
  const ok = items.filter((i) => !i.error)
  const unit = (list: Item[], pass: (i: Item) => boolean): Unit[] =>
    list.map((i) => ({ question: i.id, n: pass(i) ? 1 : 0, N: 1 }))
  const required = ok.filter((i) => i.mode === 'required' && i.expect !== 'none')
  const auto = (e: Expect): Item[] => ok.filter((i) => i.mode === 'auto' && i.expect === e)
  const withBlock = ok.filter((i) => i.hasBlock)
  const judged = ok.filter((i) => i.judging)
  const field = (f: 'semantic' | 'interaction' | 'usable') => (i: Item) => i.judging!.status[f]
  const checks = ok.flatMap((i) => i.checks.map((c) => ({ question: i.id, result: c.result })))
  const mapped = checks.filter((c) => c.result !== 'unmapped')
  const out: Metric[] = [
    metric('강제 포함률', unit(required, (i) => i.hasBlock), { op: '>=', value: 0.95 }),
    metric('자동 포함률(must)', unit(auto('must'), (i) => i.hasBlock), { op: '>=', value: 0.7 }),
    metric('자동 포함률(helpful)', unit(auto('helpful'), (i) => i.hasBlock), null),
    metric('자동 오탐률', unit(auto('none'), (i) => i.hasBlock), { op: '<=', value: 0.1 }),
    metric('JSON 유효율', unit(withBlock, (i) => i.jsonValid), { op: '>=', value: 0.95 }),
    metric('명세 통과율', unit(withBlock, (i) => i.schemaValid), { op: '>=', value: 0.9 }),
    metric('사용 가능률', unit(withBlock, (i) => i.usable), { op: '>=', value: 0.85 }),
    metric('화면 무반응 컨트롤 비율', unit(withBlock, (i) => (i.inspection?.deadControls.length ?? 0) > 0), null),
    metric('내부 전용 컨트롤 비율', unit(withBlock, (i) => (i.inspection?.internalOnly.length ?? 0) > 0), null),
    metric('E2E 성공률(required)', unit(required, (i) => i.usable), { op: '>=', value: 0.85 }),
    metric('E2E 성공률(auto must)', unit(auto('must'), (i) => i.usable), { op: '>=', value: 0.6 }),
    metric('자동 검증 매핑률', checks.map((c) => ({ question: c.question, n: c.result !== 'unmapped' ? 1 : 0, N: 1 })), null),
    metric('자동 검증 통과율', mapped.map((c) => ({ question: c.question, n: c.result === 'pass' ? 1 : 0, N: 1 })), {
      op: '>=',
      value: 0.8
    }),
    metric('의미: 확정 정답률', unit(judged, (i) => i.judging!.final.semantic === 'correct'), { op: '>=', value: 0.75 }),
    metric(
      '의미: 합의 정확도',
      unit(judged.filter((i) => field('semantic')(i) !== 'unresolved'), (i) => i.judging!.final.semantic === 'correct'),
      null
    ),
    metric(
      '조작: 확정 정답률',
      unit(
        judged.filter((i) => !(field('interaction')(i) !== 'unresolved' && i.judging!.final.interaction === 'none')),
        (i) => i.judging!.final.interaction === 'correct'
      ),
      { op: '>=', value: 0.75 }
    ),
    metric(
      '조작: 합의 정확도',
      unit(
        judged.filter((i) => field('interaction')(i) !== 'unresolved' && i.judging!.final.interaction !== 'none'),
        (i) => i.judging!.final.interaction === 'correct'
      ),
      null
    ),
    metric('채점자 사용 가능: 확정 비율', unit(judged, (i) => i.judging!.final.usable === true), { op: '>=', value: 0.75 })
  ]
  for (const f of ['semantic', 'interaction', 'usable'] as const) {
    out.push(metric(`1차 일치율(${f})`, unit(judged, (i) => field(f)(i) === 'agree'), { op: '>=', value: 0.8 }))
    out.push(metric(`미확정률(${f})`, unit(judged, (i) => field(f)(i) === 'unresolved'), null))
  }
  if (render) {
    // The engine's share only: a block the model got wrong already counts against the spec metrics.
    const rendered = withBlock.filter((i) => i.render && i.schemaValid && i.viewsOk === i.views)
    out.push(metric('렌더 성공률', unit(rendered, (i) => i.render!.renderOk), { op: '>=', value: 0.98 }))
  }
  return out
}

function statsFor(items: Item[], runs: number) {
  const ok = items.filter((i) => !i.error)
  const byQuestion = new Map<string, { required: number[]; auto: number[] }>()
  const stability = new Map<string, number>()
  for (const i of ok) {
    if (i.expect !== 'none') {
      const q = byQuestion.get(i.id) ?? { required: [], auto: [] }
      q[i.mode].push(i.usable ? 1 : 0)
      byQuestion.set(i.id, q)
    }
    const k = `${i.id}|${i.mode}`
    stability.set(k, (stability.get(k) ?? 0) + (i.usable ? 1 : 0))
  }
  const effects = [...byQuestion.values()].flatMap((q) =>
    q.required.length && q.auto.length ? [mean(q.required)! - mean(q.auto)!] : []
  )
  const expectOf = new Map(ok.map((i) => [i.id, i.expect]))
  const unstable: string[] = []
  const failing: string[] = []
  for (const [k, usableRuns] of stability) {
    const [id, mode] = k.split('|')
    if (usableRuns > 0 && usableRuns < runs) unstable.push(`${id} (${mode}, ${usableRuns}/${runs})`)
    if (usableRuns === 0 && expectOf.get(id) !== 'none') failing.push(`${id} (${mode})`)
  }
  const rendered = ok.filter((i) => i.render)
  return {
    modeEffect: mean(effects),
    inputTokens: { mean: mean(ok.map((i) => i.usage.input)), p95: percentile(ok.map((i) => i.usage.input), 0.95) },
    outputTokens: { mean: mean(ok.map((i) => i.usage.output)), p95: percentile(ok.map((i) => i.usage.output), 0.95) },
    usageEstimated: ok.some((i) => i.usage.estimated),
    ms: { p50: percentile(ok.map((i) => i.ms), 0.5), p95: percentile(ok.map((i) => i.ms), 0.95) },
    renderMs: {
      p50: percentile(rendered.flatMap((i) => (i.render!.renderMs === null ? [] : [i.render!.renderMs])), 0.5),
      p95: percentile(rendered.flatMap((i) => (i.render!.renderMs === null ? [] : [i.render!.renderMs])), 0.95)
    },
    frameP95: percentile(rendered.flatMap((i) => (i.render!.frameP95 === null ? [] : [i.render!.frameP95])), 0.95),
    unstable,
    failing
  }
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2))
  if (options.set === 'holdout')
    console.warn('경고: holdout은 릴리스 전 최종 평가용입니다. 이 결과를 근거로 프롬프트를 고치지 마세요.')
  let endpoint = process.env.FASK_EVAL_ENDPOINT || 'http://127.0.0.1:8317/v1'
  let key = process.env.FASK_EVAL_KEY ?? ''
  let models: string[]
  let judges: string[]
  let mock: Awaited<ReturnType<typeof startMock>> | null = null
  if (options.mock) {
    mock = await startMock()
    endpoint = mock.endpoint
    key = ''
    models = ['mock-a']
    judges = ['mock-j1', 'mock-j2', 'mock-j3']
  } else {
    models = (process.env.FASK_EVAL_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    judges = (process.env.FASK_EVAL_JUDGES ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (!models.length) usage('FASK_EVAL_MODELS가 필요합니다')
    if (judges.length !== 3 || new Set(judges).size !== 3) usage('FASK_EVAL_JUDGES는 서로 다른 모델 3개여야 합니다')
  }
  try {
    process.exitCode = options.checkRubrics
      ? await checkRubrics(options, endpoint, key, judges, mock)
      : await evaluate(options, endpoint, key, models, judges, mock)
  } finally {
    mock?.server.close()
  }
}

async function checkRubrics(
  options: Options,
  endpoint: string,
  key: string,
  judges: string[],
  mock: { counts: Record<string, number> } | null
): Promise<number> {
  const items = SETS[options.set].filter((i) => i.rubric)
  const reviewers = judges.slice(0, 2)
  console.log(`정답 기준 검증: ${items.length}문항 × ${reviewers.length} = ${items.length * reviewers.length}요청`)
  if (options.dryRun) return 0
  const run = limiter(2)
  const issues: { id: string; problems: Record<string, string[]> }[] = []
  let errors = 0
  await Promise.all(
    items.map(async (item) => {
      const problems: Record<string, string[]> = {}
      let failed = false
      await Promise.all(
        reviewers.map((judge) =>
          run(judge, async () => {
            try {
              const reply = await call(
                endpoint,
                key,
                judge,
                rubricPrompt,
                JSON.stringify({ question: item.question, rubric: item.rubric, checks: item.checks ?? [] })
              )
              const v = parseJsonReply(reply.text) as { ok?: unknown; problems?: unknown } | null
              if (!v || typeof v.ok !== 'boolean') throw new Error('형식이 잘못된 응답')
              if (!v.ok) {
                failed = true
                problems[judge] = Array.isArray(v.problems) ? v.problems.map(String) : []
              }
            } catch (e) {
              errors++
              failed = true
              problems[judge] = [`오류: ${e instanceof Error ? e.message : String(e)}`]
            }
          })
        )
      )
      // A waiver stands in for a disputed finding; an error is never waived.
      const errored = Object.values(problems).some((p) => p.some((x) => x.startsWith('오류:')))
      if (failed && (errored || !Object.hasOwn(waivers, item.id))) issues.push({ id: item.id, problems })
    })
  )
  mkdirSync(OUT, { recursive: true })
  const file = join(OUT, `rubric-issues-${options.set}.json`)
  writeFileSync(file, JSON.stringify(issues, null, 2))
  for (const i of issues) console.log(`- ${i.id}: ${JSON.stringify(i.problems)}`)
  console.log(`지적된 문항 ${issues.length}개 → ${file}`)
  if (mock) console.log(`모의 서버 요청: ${JSON.stringify(mock.counts)}`)
  if (errors) console.log('같은 명령을 다시 실행하면 오류 항목만 다시 호출합니다')
  return issues.length || errors ? 1 : 0
}

async function evaluate(
  options: Options,
  endpoint: string,
  key: string,
  models: string[],
  judgeList: string[],
  mock: { counts: Record<string, number> } | null
): Promise<number> {
  const data = SETS[options.set]
  const byId = new Map(data.map((d) => [d.id, d]))
  let conditions = data.flatMap((d) =>
    d.expect === 'none'
      ? [{ item: d, mode: 'auto' as const }]
      : [
          { item: d, mode: 'auto' as const },
          { item: d, mode: 'required' as const }
        ]
  )
  if (options.limit !== null) conditions = conditions.slice(0, options.limit)

  const cacheDir = join(OUT, mock ? 'cache-mock' : 'cache')
  mkdirSync(cacheDir, { recursive: true })
  const genFile = join(cacheDir, 'gen.jsonl')
  const judgeFile = join(cacheDir, 'judge.jsonl')
  const renderFile = join(cacheDir, 'render.jsonl')
  // --fresh forecasts and runs as if nothing were cached; the old files go once the run starts.
  const genCache = options.fresh ? new Map<string, GenEntry>() : readJsonl<GenEntry>(genFile, (e) => e.key)
  const judgeCache = options.fresh ? new Map<string, JudgeEntry>() : readJsonl<JudgeEntry>(judgeFile, (e) => e.key)
  const renderCache = options.fresh ? new Map<string, RenderEntry>() : readJsonl<RenderEntry>(renderFile, (e) => e.itemKey)
  const judgeHash = sha(judgePrompt)
  const judgeKey = (judge: string, itemKey: string, trace: unknown): string =>
    sha(JSON.stringify([judge, judgeHash, itemKey, sha(JSON.stringify(trace))]))

  // Planned generation calls.
  const tasks = models.flatMap((model) =>
    options.langs.flatMap((lang) =>
      conditions.flatMap(({ item, mode }) =>
        Array.from({ length: options.runs }, (_, run) => {
          const system = answerHead(lang, '평가', mode)
          return {
            model,
            lang,
            item,
            mode,
            run,
            system,
            key: sha(JSON.stringify([model, sha(system), item.question, run]))
          }
        })
      )
    )
  )
  const overheadTasks = models.flatMap((model) =>
    options.langs.flatMap((lang) =>
      (['off', 'auto', 'required'] as const).map((mode) => {
        const system = answerHead(lang, '평가', mode)
        return { model, lang, mode, system, key: sha(JSON.stringify([model, sha(system), '안녕하세요', 0])) }
      })
    )
  )
  const usableCache = (e: GenEntry | undefined): e is GenEntry => !!e && !e.error
  const genPending = tasks.filter((t) => !usableCache(genCache.get(t.key))).length
  const overheadPending = overheadTasks.filter((t) => !usableCache(genCache.get(t.key))).length
  // Judge calls: two per block that can appear, minus those a cached answer settles (no valid
  // block, or both verdicts cached). Disagreements are forecast at 10% of the calls left.
  let judgeUpper = 0
  for (const t of tasks) {
    if (t.item.expect === 'none') continue
    const cached = genCache.get(t.key)
    if (!usableCache(cached)) {
      judgeUpper += 2
      continue
    }
    const item = analyze(cached, t.item, options.traceChars)
    if (!item.schemaValid || !item.inspection) continue
    const panel = judgeList.filter((j) => j !== t.model).slice(0, 2)
    judgeUpper += panel.filter((j) => !judgeCache.get(judgeKey(j, item.key, item.inspection!.trace))?.verdict).length
  }
  const tiebreakEstimate = Math.ceil(judgeUpper * 0.1)
  const total = genPending + overheadPending + judgeUpper + tiebreakEstimate
  const genTokensIn = tasks.reduce((s, t) => s + (t.mode === 'required' ? ESTIMATE.generationInput.required : ESTIMATE.generationInput.auto), 0)
  console.log(
    [
      `세트 ${options.set}, 모델 ${models.join(', ')}, runs ${options.runs}, 지시문 ${options.langs.join('+')}, 조건 ${conditions.length}`,
      `예상 요청 수 ${total}건 (생성 ${genPending}, 채점 상한 ${judgeUpper}, 판정 예상 ${tiebreakEstimate}, 프롬프트 오버헤드 ${overheadPending}; 생성 캐시 적중 ${tasks.length - genPending + overheadTasks.length - overheadPending})`,
      `예상 토큰: 생성 입력 ${genTokensIn.toLocaleString()} / 출력 ${(tasks.length * ESTIMATE.generationOutput).toLocaleString()}, 채점 입력 ${(judgeUpper * (ESTIMATE.judgeInputBase + options.traceChars / 3)).toLocaleString()} / 출력 ${(judgeUpper * ESTIMATE.judgeOutput).toLocaleString()}`
    ].join('\n')
  )
  if (total > options.maxRequests) {
    console.log(`예상 요청 수 ${total}건이 상한 ${options.maxRequests}건을 넘습니다. --max-requests로 올리거나 --runs/--limit을 줄이세요.`)
    return 2
  }
  if (options.dryRun) return 0
  if (options.fresh) for (const f of [genFile, judgeFile, renderFile]) rmSync(f, { force: true })
  if (options.render && !existsSync(join(DESKTOP_DIR, 'out', 'renderer', 'index.html'))) {
    console.log('먼저 npm run build')
    return 2
  }

  const requests = { generation: 0, judge: 0, tiebreak: 0, overhead: 0, cached: 0 }
  const run = limiter(2)
  const generate = async (t: { model: string; lang: PromptLanguage; mode: VisualMode; system: string; key: string }, id: string, question: string, runIndex: number, kind: 'generation' | 'overhead'): Promise<GenEntry> => {
    const cached = genCache.get(t.key)
    if (usableCache(cached)) {
      requests.cached++
      return cached
    }
    let entry: GenEntry
    await run(t.model, async () => {
      requests[kind]++
      try {
        const r = await call(endpoint, key, t.model, t.system, question)
        entry = { key: t.key, model: t.model, set: options.set, lang: t.lang, id, mode: t.mode, run: runIndex, answer: r.text, usage: r.usage, ms: r.ms }
      } catch (e) {
        entry = { key: t.key, model: t.model, set: options.set, lang: t.lang, id, mode: t.mode, run: runIndex, answer: '', usage: { input: 0, output: 0 }, ms: 0, error: e instanceof Error ? e.message : String(e) }
      }
      appendFileSync(genFile, `${JSON.stringify(entry)}\n`)
      genCache.set(t.key, entry)
    })
    return entry!
  }

  console.log('생성 중…')
  const overhead = await Promise.all(overheadTasks.map((t) => generate(t, 'overhead', '안녕하세요', 0, 'overhead')))
  const entries = await Promise.all(tasks.map((t) => generate(t, t.item.id, t.item.question, t.run, 'generation')))
  const items = entries.map((e) => analyze(e, byId.get(e.id)!, options.traceChars))

  // Real render in Electron, cached by build and by the checking script.
  if (options.render) {
    const buildHash = sha(
      readFileSync(join(DESKTOP_DIR, 'out', 'renderer', 'index.html'), 'utf8') +
        readFileSync(join(DESKTOP_DIR, 'tests', 'viz-eval-render.cjs'), 'utf8')
    )
    const pending = items.filter((i) => i.hasBlock && renderCache.get(i.key)?.buildHash !== buildHash)
    if (pending.length) {
      console.log(`화면 검사 ${pending.length}개…`)
      const input = join(OUT, 'render-input.json')
      const output = join(OUT, 'render-result.json')
      writeFileSync(input, JSON.stringify(pending.map((i) => ({ id: i.key, answer: i.answer }))))
      rmSync(output, { force: true })
      const require = createRequire(join(DESKTOP_DIR, 'package.json'))
      require(join(DESKTOP_DIR, 'tests', 'bundle.cjs'))
      const env = { ...process.env, FASK_RENDER_IN: input, FASK_RENDER_OUT: output }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.ELECTRON_RENDERER_URL
      // Async: a blocked event loop would let the API server drop pooled connections mid-run.
      const result = await new Promise<{ error?: string; stderr: string }>((resolve) => {
        const child = spawn(require('electron') as string, [join(DESKTOP_DIR, 'tests', 'viz-eval-render.cjs')], {
          env,
          timeout: 60_000 + pending.length * 30_000
        })
        let stderr = ''
        child.stderr.on('data', (d) => (stderr += d))
        child.on('error', (e) => resolve({ error: e.message, stderr }))
        child.on('close', () => resolve({ stderr }))
      })
      if (!existsSync(output)) {
        console.log(`화면 검사가 결과를 남기지 않았습니다: ${result.error ?? ''} ${result.stderr.slice(-2000)}`)
        return 1
      }
      const rendered = JSON.parse(readFileSync(output, 'utf8')) as {
        items: Record<string, RenderResult>
        heapStart: number | null
        heapEnd: number | null
      }
      for (const [itemKey, r] of Object.entries(rendered.items)) {
        const e: RenderEntry = { itemKey, buildHash, result: r }
        appendFileSync(renderFile, `${JSON.stringify(e)}\n`)
        renderCache.set(itemKey, e)
      }
      writeFileSync(join(OUT, 'render-heap.json'), JSON.stringify({ heapStart: rendered.heapStart, heapEnd: rendered.heapEnd }))
    }
    for (const i of items) if (i.hasBlock) i.render = renderCache.get(i.key)?.result
  }
  for (const i of items) i.usable = usableOf(i, options.render)

  // Cross-model judging: two judges, a third settles disagreements; no model judges itself.
  console.log('채점 중…')
  const judgeOnce = async (
    judge: string,
    item: Item,
    input: string,
    kind: 'judge' | 'tiebreak'
  ): Promise<Verdict | null> => {
    const cacheKey = judgeKey(judge, item.key, item.inspection!.trace)
    const cached = judgeCache.get(cacheKey)
    if (cached && !cached.error) {
      requests.cached++
      return cached.verdict
    }
    let entry: JudgeEntry = { key: cacheKey, judge, itemKey: item.key, verdict: null }
    await run(judge, async () => {
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          requests[kind]++
          const r = await call(endpoint, key, judge, judgePrompt, input)
          const v = parseJsonReply(r.text)
          if (validVerdict(v)) {
            entry = { ...entry, verdict: { semantic: v.semantic, interaction: v.interaction, usable: v.usable, reason: String(v.reason ?? '') } }
            break
          }
        }
      } catch (e) {
        entry = { ...entry, error: e instanceof Error ? e.message : String(e) }
      }
      appendFileSync(judgeFile, `${JSON.stringify(entry)}\n`)
      judgeCache.set(cacheKey, entry)
    })
    if (entry.error) throw new Error(entry.error)
    return entry.verdict
  }
  let judgeErrors = 0
  await Promise.all(
    items
      .filter((i) => i.schemaValid && i.inspection)
      .map(async (item) => {
        const panel = judgeList.filter((j) => j !== item.model)
        const [first, second, third] = panel
        const data = byId.get(item.id)!
        const input = JSON.stringify({
          id: item.id,
          question: data.question,
          rubric: data.rubric ?? null,
          answer: stripViz(item.answer),
          spec: blockSource(item.answer),
          trace: item.inspection!.trace
        })
        try {
          const verdicts = await Promise.all([
            judgeOnce(first, item, input, 'judge'),
            judgeOnce(second, item, input, 'judge')
          ])
          const fields = ['semantic', 'interaction', 'usable'] as const
          const status = {} as Record<(typeof fields)[number], 'agree' | 'tiebreak' | 'unresolved'>
          const final: { semantic?: string; interaction?: string; usable?: boolean } = {}
          const split = fields.filter((f) => !verdicts[0] || !verdicts[1] || verdicts[0][f] !== verdicts[1][f])
          for (const f of fields)
            if (!split.includes(f)) {
              status[f] = 'agree'
              Object.assign(final, { [f]: verdicts[0]![f] })
            }
          let tiebreak: Verdict | null | undefined
          if (split.length && third) tiebreak = await judgeOnce(third, item, input, 'tiebreak')
          for (const f of split) {
            const options = verdicts.flatMap((v) => (v ? [v[f]] : []))
            if (tiebreak && options.includes(tiebreak[f])) {
              status[f] = 'tiebreak'
              Object.assign(final, { [f]: tiebreak[f] })
            } else status[f] = 'unresolved'
          }
          item.judging = {
            judges: [first, second],
            tiebreaker: third ?? null,
            verdicts,
            ...(tiebreak !== undefined ? { tiebreak } : {}),
            final,
            status
          }
        } catch {
          judgeErrors++
        }
      })
  )

  // Report per model and prompt language.
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const genErrors = items.filter((i) => i.error).length + overhead.filter((o) => o.error).length
  const groups = models.flatMap((model) => options.langs.map((lang) => ({ model, lang })))
  let missed = false
  const reports = groups.map(({ model, lang }) => {
    const subset = items.filter((i) => i.model === model && i.lang === lang)
    const metrics = metricsFor(subset, options.render)
    if (metrics.some((m) => m.verdict === '미달')) missed = true
    const over = (mode: VisualMode) => overhead.find((o) => o.model === model && o.lang === lang && o.mode === mode)
    const input = (mode: VisualMode): number => {
      const o = over(mode)
      if (!o || o.error) return 0
      return o.usage.estimated ? Math.round(answerHead(lang, '평가', mode).length / 3) : o.usage.input
    }
    const estimated = ['off', 'auto', 'required'].some((m) => over(m as VisualMode)?.usage.estimated)
    const stats = statsFor(subset, options.runs)
    const tiebreak = judgeList.filter((j) => j !== model)[2] ? undefined : 'none'
    console.log(`\n== ${model} · ${options.set} · 지시문 ${lang}${tiebreak ? ' · tiebreak: none' : ''} ==`)
    const pct = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(1)}%`)
    const range = (r: [number, number] | null): string => (r ? `${pct(r[0])}–${pct(r[1])}` : '—')
    for (const m of metrics)
      console.log(`${m.verdict}\t${m.name}\t${m.n}/${m.N}\t${pct(m.ratio)}\tWilson ${range(m.wilson)}\tbootstrap ${range(m.bootstrap)}\t목표 ${m.target}`)
    console.log(`모드 효과(required−auto usable): ${stats.modeEffect === null ? '—' : stats.modeEffect.toFixed(3)}`)
    console.log(`프롬프트 오버헤드: auto +${input('auto') - input('off')}, required +${input('required') - input('off')} 토큰${estimated ? ' (추정)' : ''}`)
    if (stats.unstable.length) console.log(`불안정: ${stats.unstable.join(', ')}`)
    if (stats.failing.length) console.log(`실패: ${stats.failing.join(', ')}`)
    return {
      model,
      lang,
      ...(tiebreak ? { tiebreak } : {}),
      metrics,
      stats,
      overhead: { off: input('off'), auto: input('auto'), required: input('required'), estimated }
    }
  })
  mkdirSync(OUT, { recursive: true })
  const reportFile = join(OUT, `report-${options.set}-${stamp}.json`)
  writeFileSync(
    reportFile,
    JSON.stringify(
      {
        options,
        models,
        judges: judgeList,
        requests,
        ...(mock ? { mockRequests: mock.counts } : {}),
        errors: { generation: genErrors, judge: judgeErrors },
        reports,
        items
      },
      null,
      2
    )
  )
  const disagreements = items
    .filter((i) => i.judging && Object.values(i.judging.status).some((s) => s !== 'agree'))
    .map((i) => ({
      id: i.id,
      model: i.model,
      mode: i.mode,
      run: i.run,
      question: byId.get(i.id)!.question,
      answer: i.answer,
      verdicts: i.judging!.verdicts,
      tiebreak: i.judging!.tiebreak ?? null,
      status: i.judging!.status
    }))
  writeFileSync(join(OUT, `disagreements-${options.set}-${stamp}.json`), JSON.stringify(disagreements, null, 2))
  console.log(`\n요청: ${JSON.stringify(requests)}${mock ? `\n모의 서버 요청: ${JSON.stringify(mock.counts)}` : ''}`)
  console.log(`보고서: ${reportFile}`)
  const errorCount = genErrors + judgeErrors
  if (errorCount) {
    console.log(`오류 항목 수 ${errorCount}. 같은 명령을 다시 실행하면 오류 항목만 다시 호출합니다`)
    return 1
  }
  return missed ? 1 : 0
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
