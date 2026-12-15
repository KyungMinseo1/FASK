import test from 'node:test'
import assert from 'node:assert/strict'
import dev from './viz-eval/dev.json'
import holdout from './viz-eval/holdout.json'
import waivers from './viz-eval/rubric-waivers.json'

interface Item {
  id: string
  domain: string
  expect: string
  question: string
  rubric?: { elements: string[]; relations: string[]; facts: string[]; interactions: string[] }
  checks?: Record<string, unknown>[]
}

const SETS: Record<string, Item[]> = { dev: dev as Item[], holdout: holdout as Item[] }
const DOMAINS = ['math', 'physics', 'algorithms', 'systems', 'biology', 'economics', 'society', 'language']
const ID = /^(dev|holdout)-(math|phys|algo|sys|bio|econ|soc|lang|none)-\d{2}$/
const MOCK_WORDS = ['오타', '약자', '번역', '수도', '끓는점', '행성', '즉위', '뜻']
/** Items whose concept the plan lists with programmatic checks. */
const WITH_CHECKS = [
  'dev-phys-01', 'dev-algo-01', 'dev-sys-01', 'dev-sys-02', 'dev-sys-04', 'dev-bio-02',
  'dev-econ-01', 'dev-econ-02', 'dev-econ-04', 'dev-soc-02',
  'holdout-phys-01', 'holdout-algo-01', 'holdout-sys-02', 'holdout-bio-01', 'holdout-econ-01', 'holdout-soc-04'
]

const regexes = (c: Record<string, unknown>): string[] => {
  switch (c.kind) {
    case 'monotone':
    case 'value':
      return [c.control as string, c.output as string]
    case 'order':
      return c.terms as string[]
    case 'final-sorted':
    case 'final-partitioned':
      return []
    default:
      throw new Error(`unknown check kind ${String(c.kind)}`)
  }
}

test('viz eval datasets have the planned shape', () => {
  const all = [...SETS.dev, ...SETS.holdout]
  const ids = new Set<string>()
  for (const [name, items] of Object.entries(SETS)) {
    assert.equal(items.length, 40, name)
    for (const d of DOMAINS) {
      const of = items.filter((x) => x.domain === d)
      assert.equal(of.filter((x) => x.expect === 'must').length, 2, `${name} ${d} must`)
      assert.equal(of.filter((x) => x.expect === 'helpful').length, 2, `${name} ${d} helpful`)
      assert.equal(of.length, 4, `${name} ${d}`)
    }
    const none = items.filter((x) => x.expect === 'none')
    assert.equal(none.length, 8, `${name} none`)
    assert.ok(none.every((x) => x.domain === 'none'))
    for (const x of items) {
      assert.match(x.id, ID)
      assert.ok(x.id.startsWith(`${name}-`), x.id)
      assert.ok(!ids.has(x.id), `duplicate ${x.id}`)
      ids.add(x.id)
      if (x.expect === 'none') {
        assert.equal(x.rubric, undefined, x.id)
        assert.equal(x.checks, undefined, x.id)
        assert.ok(MOCK_WORDS.some((w) => x.question.includes(w)), x.id)
      } else {
        assert.ok(x.rubric && x.rubric.elements.length >= 1, x.id)
        assert.ok(!MOCK_WORDS.some((w) => x.question.includes(w)), x.id)
      }
      for (const c of x.checks ?? []) for (const s of regexes(c)) new RegExp(s, 'i')
    }
  }
  const devQuestions = new Set(SETS.dev.map((x) => x.question))
  for (const x of SETS.holdout) assert.ok(!devQuestions.has(x.question), x.id)
  const withChecks = all.filter((x) => x.checks?.length).map((x) => x.id)
  assert.deepEqual(withChecks, WITH_CHECKS)
  for (const k of Object.keys(waivers)) assert.ok(ids.has(k), `waiver for unknown id ${k}`)
})
