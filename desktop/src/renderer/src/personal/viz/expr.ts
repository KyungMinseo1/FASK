// Expression language of fask-viz specs: compiled once into closures (no eval; the CSP forbids it).
// Imported by the Node benchmark too, so it must not import React.

export type VizValue = number | boolean | string
export type Env = Record<string, VizValue>
export interface Compiled {
  (env: Env): VizValue
  /** AST node count, for the cost budget. */
  nodes: number
}
export class VizExprError extends Error {}

export const MAX_EXPR_CHARS = 300
export const MAX_EXPR_NODES = 200
/** Longest string `+` can build; repeated doubling across derived values would otherwise exhaust memory. */
export const MAX_STRING_CHARS = 1000

export const num = (v: VizValue): number =>
  typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : Number(v)

export const truthy = (v: VizValue): boolean =>
  typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 && !Number.isNaN(v) : v !== ''

export function formatValue(v: VizValue): string {
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'string') return v
  if (!Number.isFinite(v)) return '—'
  if (Number.isInteger(v)) return String(v)
  const r = Math.round(v * 100) / 100
  return r === 0 ? '0' : String(r)
}

type Fn = (args: number[]) => number
const FUNCTIONS: Record<string, { min: number; max: number; fn: Fn }> = {
  sin: { min: 1, max: 1, fn: (a) => Math.sin(a[0]) },
  cos: { min: 1, max: 1, fn: (a) => Math.cos(a[0]) },
  tan: { min: 1, max: 1, fn: (a) => Math.tan(a[0]) },
  asin: { min: 1, max: 1, fn: (a) => Math.asin(a[0]) },
  acos: { min: 1, max: 1, fn: (a) => Math.acos(a[0]) },
  atan: { min: 1, max: 1, fn: (a) => Math.atan(a[0]) },
  atan2: { min: 2, max: 2, fn: (a) => Math.atan2(a[0], a[1]) },
  sqrt: { min: 1, max: 1, fn: (a) => Math.sqrt(a[0]) },
  abs: { min: 1, max: 1, fn: (a) => Math.abs(a[0]) },
  exp: { min: 1, max: 1, fn: (a) => Math.exp(a[0]) },
  ln: { min: 1, max: 1, fn: (a) => Math.log(a[0]) },
  log: { min: 1, max: 1, fn: (a) => Math.log10(a[0]) },
  log2: { min: 1, max: 1, fn: (a) => Math.log2(a[0]) },
  floor: { min: 1, max: 1, fn: (a) => Math.floor(a[0]) },
  ceil: { min: 1, max: 1, fn: (a) => Math.ceil(a[0]) },
  sign: { min: 1, max: 1, fn: (a) => Math.sign(a[0]) },
  round: {
    min: 1,
    max: 2,
    fn: (a) => {
      if (a.length === 1) return Math.round(a[0])
      const f = 10 ** Math.round(a[1])
      return Math.round(a[0] * f) / f
    }
  },
  min: { min: 1, max: Infinity, fn: (a) => Math.min(...a) },
  max: { min: 1, max: Infinity, fn: (a) => Math.max(...a) },
  clamp: { min: 3, max: 3, fn: (a) => Math.min(Math.max(a[0], a[1]), a[2]) },
  pow: { min: 2, max: 2, fn: (a) => a[0] ** a[1] }
}
const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E }

/** Names a control, derived value or local variable may not take. A name may shadow a constant (`e`, `pi`). */
export const RESERVED_NAMES: ReadonlySet<string> = new Set([...Object.keys(FUNCTIONS), 'true', 'false'])

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: string }

const OPS = ['==', '!=', '<=', '>=', '&&', '||', '?', ':', '+', '-', '*', '/', '%', '^', '!', '<', '>', '(', ')', ',']
const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/

function tokenize(source: string): Token[] {
  const fail = (): never => {
    throw new VizExprError(`식 오류: ${source}`)
  }
  const tokens: Token[] = []
  let i = 0
  while (i < source.length) {
    const c = source[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    const rest = source.slice(i)
    let m = NUMBER.exec(rest)
    if (m) {
      tokens.push({ kind: 'num', value: Number(m[0]) })
      i += m[0].length
      continue
    }
    m = IDENT.exec(rest)
    if (m) {
      tokens.push({ kind: 'id', value: m[0] })
      i += m[0].length
      continue
    }
    if (c === "'") {
      const end = source.indexOf("'", i + 1)
      if (end === -1) fail()
      tokens.push({ kind: 'str', value: source.slice(i + 1, end) })
      i = end + 1
      continue
    }
    const op = OPS.find((o) => rest.startsWith(o))
    if (!op) fail()
    tokens.push({ kind: 'op', value: op! })
    i += op!.length
  }
  return tokens
}

type Node = ((env: Env) => VizValue) & { n: number }
const node = (fn: (env: Env) => VizValue, n: number): Node => Object.assign(fn, { n })

/** Compiles `source` once; names outside `allowed` are rejected. */
export function compileExpr(source: string, allowed: ReadonlySet<string>): Compiled {
  if (typeof source !== 'string') throw new VizExprError(`식 오류: ${String(source)}`)
  if (source.length > MAX_EXPR_CHARS) throw new VizExprError(`식이 너무 깁니다: ${source.slice(0, 40)}…`)
  const tokens = tokenize(source)
  let pos = 0
  const fail = (): never => {
    throw new VizExprError(`식 오류: ${source}`)
  }
  const peek = (value: string): boolean => {
    const t = tokens[pos]
    return !!t && t.kind === 'op' && t.value === value
  }
  const expect = (value: string): void => {
    if (!peek(value)) fail()
    pos++
  }

  const ternary = (): Node => {
    const cond = or()
    if (!peek('?')) return cond
    pos++
    const a = ternary()
    expect(':')
    const b = ternary()
    return node((env) => (truthy(cond(env)) ? a(env) : b(env)), cond.n + a.n + b.n + 1)
  }
  const or = (): Node => {
    let left = and()
    while (peek('||')) {
      pos++
      const l = left
      const r = and()
      left = node((env) => truthy(l(env)) || truthy(r(env)), l.n + r.n + 1)
    }
    return left
  }
  const and = (): Node => {
    let left = equality()
    while (peek('&&')) {
      pos++
      const l = left
      const r = equality()
      left = node((env) => truthy(l(env)) && truthy(r(env)), l.n + r.n + 1)
    }
    return left
  }
  const equality = (): Node => {
    let left = comparison()
    while (peek('==') || peek('!=')) {
      const op = String(tokens[pos++].value)
      const l = left
      const r = comparison()
      left =
        op === '=='
          ? node((env) => l(env) === r(env), l.n + r.n + 1)
          : node((env) => l(env) !== r(env), l.n + r.n + 1)
    }
    return left
  }
  const comparison = (): Node => {
    let left = additive()
    while (peek('<') || peek('<=') || peek('>') || peek('>=')) {
      const op = String(tokens[pos++].value)
      const l = left
      const r = additive()
      const n = l.n + r.n + 1
      left =
        op === '<'
          ? node((env) => num(l(env)) < num(r(env)), n)
          : op === '<='
            ? node((env) => num(l(env)) <= num(r(env)), n)
            : op === '>'
              ? node((env) => num(l(env)) > num(r(env)), n)
              : node((env) => num(l(env)) >= num(r(env)), n)
    }
    return left
  }
  const additive = (): Node => {
    let left = multiplicative()
    while (peek('+') || peek('-')) {
      const op = String(tokens[pos++].value)
      const l = left
      const r = multiplicative()
      const n = l.n + r.n + 1
      left =
        op === '+'
          ? node((env) => {
              const a = l(env)
              const b = r(env)
              return typeof a === 'string' || typeof b === 'string'
                ? (formatValue(a) + formatValue(b)).slice(0, MAX_STRING_CHARS)
                : num(a) + num(b)
            }, n)
          : node((env) => num(l(env)) - num(r(env)), n)
    }
    return left
  }
  const multiplicative = (): Node => {
    let left = unary()
    while (peek('*') || peek('/') || peek('%')) {
      const op = String(tokens[pos++].value)
      const l = left
      const r = unary()
      const n = l.n + r.n + 1
      left =
        op === '*'
          ? node((env) => num(l(env)) * num(r(env)), n)
          : op === '/'
            ? node((env) => num(l(env)) / num(r(env)), n)
            : node((env) => num(l(env)) % num(r(env)), n)
    }
    return left
  }
  const unary = (): Node => {
    if (peek('-')) {
      pos++
      const a = unary()
      return node((env) => -num(a(env)), a.n + 1)
    }
    if (peek('!')) {
      pos++
      const a = unary()
      return node((env) => !truthy(a(env)), a.n + 1)
    }
    return power()
  }
  const power = (): Node => {
    const base = primary()
    if (!peek('^')) return base
    pos++
    const exp = unary()
    return node((env) => num(base(env)) ** num(exp(env)), base.n + exp.n + 1)
  }
  const primary = (): Node => {
    const t = tokens[pos++]
    if (!t) return fail()
    if (t.kind === 'num') {
      const v = t.value
      return node(() => v, 1)
    }
    if (t.kind === 'str') {
      const v = t.value
      return node(() => v, 1)
    }
    if (t.kind === 'op') {
      if (t.value !== '(') return fail()
      const inner = ternary()
      expect(')')
      return inner
    }
    const name = t.value
    if (peek('(')) {
      const spec = FUNCTIONS[name]
      if (!spec) throw new VizExprError(`알 수 없는 이름: ${name}`)
      pos++
      const args: Node[] = []
      if (!peek(')')) {
        args.push(ternary())
        while (peek(',')) {
          pos++
          args.push(ternary())
        }
      }
      expect(')')
      if (args.length < spec.min || args.length > spec.max)
        throw new VizExprError(`${name}의 인자 개수가 맞지 않습니다`)
      const fn = spec.fn
      const n = args.reduce((s, a) => s + a.n, 1)
      if (args.length === 1) {
        const a = args[0]
        return node((env) => fn([num(a(env))]), n)
      }
      return node((env) => fn(args.map((a) => num(a(env)))), n)
    }
    if (name === 'true') return node(() => true, 1)
    if (name === 'false') return node(() => false, 1)
    if (FUNCTIONS[name]) throw new VizExprError(`알 수 없는 이름: ${name}`)
    if (allowed.has(name)) return node((env) => (Object.hasOwn(env, name) ? env[name] : NaN), 1)
    if (Object.hasOwn(CONSTANTS, name)) {
      const v = CONSTANTS[name]
      return node(() => v, 1)
    }
    throw new VizExprError(`알 수 없는 이름: ${name}`)
  }

  const root = ternary()
  if (pos !== tokens.length) fail()
  if (root.n > MAX_EXPR_NODES) throw new VizExprError(`식이 너무 복잡합니다: ${source.slice(0, 40)}…`)
  const compiled = ((env: Env) => root(env)) as Compiled
  compiled.nodes = root.n
  return compiled
}

export type NumberFn = ((env: Env) => number) & { nodes: number }

/** A numeric literal is a constant (1 node); a string is compiled and coerced with num(). */
export function compileNumber(value: number | string, allowed: ReadonlySet<string>): NumberFn {
  if (typeof value === 'number') return Object.assign(() => value, { nodes: 1 })
  const fn = compileExpr(value, allowed)
  return Object.assign((env: Env) => num(fn(env)), { nodes: fn.nodes })
}

export interface CompiledTemplate {
  /** Text and math pieces (between a matched $…$ or $$…$$), in order. */
  segments: { math: boolean; render: (env: Env) => string }[]
  /** The string as written ($ kept, \$ as $), for SVG labels. */
  plain: (env: Env) => string
  /** Sum of nodes of every @{…} expression. */
  nodes: number
}

type Atom =
  | { kind: 'text'; s: string }
  | { kind: 'esc' }
  | { kind: 'dollar'; n: 1 | 2 }
  | { kind: 'expr'; fn: Compiled }

const LATEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  $: '\\$',
  '&': '\\&',
  '#': '\\#',
  '^': '\\^{}',
  _: '\\_',
  '%': '\\%',
  '~': '\\~{}'
}
const latexText = (s: string): string =>
  `\\text{${s.replace(/[\\{}$&#^_%~]/g, (c) => LATEX_ESCAPES[c])}}`

function mathValue(v: VizValue): string {
  return typeof v === 'number' && Number.isFinite(v) ? formatValue(v) : latexText(formatValue(v))
}

/** Only `@{expr}` is replaced with a value; every other `{`, `}` and `$` is literal text. */
export function compileTemplate(source: string, allowed: ReadonlySet<string>): CompiledTemplate {
  if (typeof source !== 'string') throw new VizExprError(`식 오류: ${String(source)}`)
  const atoms: Atom[] = []
  let text = ''
  const flush = (): void => {
    if (text) atoms.push({ kind: 'text', s: text })
    text = ''
  }
  for (let i = 0; i < source.length; ) {
    if (source.startsWith('@{', i)) {
      const end = source.indexOf('}', i + 2)
      if (end === -1) throw new VizExprError('닫히지 않은 @{')
      const inner = source.slice(i + 2, end)
      if (!inner.trim()) throw new VizExprError('빈 @{}')
      flush()
      atoms.push({ kind: 'expr', fn: compileExpr(inner, allowed) })
      i = end + 1
    } else if (source.startsWith('\\$', i)) {
      flush()
      atoms.push({ kind: 'esc' })
      i += 2
    } else if (source[i] === '$') {
      flush()
      const n = source[i + 1] === '$' ? 2 : 1
      atoms.push({ kind: 'dollar', n })
      i += n
    } else {
      text += source[i++]
    }
  }
  flush()

  // Pair each opening $ / $$ with the next one of the same kind; an unmatched one is text.
  const pieces: { math: boolean; atoms: Atom[] }[] = []
  let current: Atom[] = []
  const push = (math: boolean, list: Atom[]): void => {
    if (list.length) pieces.push({ math, atoms: list })
  }
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i]
    if (a.kind === 'dollar') {
      const close = atoms.findIndex((b, j) => j > i && b.kind === 'dollar' && b.n === a.n)
      if (close !== -1) {
        push(false, current)
        current = []
        push(true, atoms.slice(i + 1, close))
        i = close
        continue
      }
    }
    current.push(a)
  }
  push(false, current)

  const nodes = atoms.reduce((s, a) => s + (a.kind === 'expr' ? a.fn.nodes : 0), 0)
  const renderer = (list: Atom[], math: boolean): ((env: Env) => string) => {
    const part = (a: Atom, env: Env): string =>
      a.kind === 'text'
        ? a.s
        : a.kind === 'esc'
          ? math
            ? '\\$'
            : '$'
          : a.kind === 'dollar'
            ? '$'.repeat(a.n)
            : math
              ? mathValue(a.fn(env))
              : formatValue(a.fn(env))
    if (!list.some((a) => a.kind === 'expr')) {
      const fixed = list.map((a) => part(a, {})).join('')
      return () => fixed
    }
    return (env) => {
      let out = ''
      for (const a of list) out += part(a, env)
      return out
    }
  }
  return {
    segments: pieces.map((p) => ({ math: p.math, render: renderer(p.atoms, p.math) })),
    plain: renderer(atoms, false),
    nodes
  }
}
