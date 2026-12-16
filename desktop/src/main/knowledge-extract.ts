import { randomUUID } from 'node:crypto'
import type {
  Concept,
  ConceptLevel,
  ConceptRole,
  LocalSettings,
  Project,
  Question,
  Reference,
  Relation,
  RelationType,
  RetagItem,
  TagSource,
  TidyCandidate,
  TidyChange,
  TidyJob,
  TidyPlacement,
  TidyProposal,
  TidyQuestionRef,
  TidyRef,
  TidyResult,
  Turn,
  Workspace
} from '../preload/personal'
import { stripViz } from '../shared/viz-source'
import { questionHeading } from '../shared/questions'
import { CHILD_LEVEL, PARENT_LEVEL } from './personal-backup'
import {
  conceptName,
  parseExtraction,
  parseRetag,
  parseTidy,
  type ExtractedConcept,
  type Extraction,
  type RetagJudgment,
  type TidyResponse
} from './knowledge-response'
import { normalizeName, questionText, type SearchHit } from './knowledge-search'
import { addSuggestions, mentionTurns, placementKey, type PersonalStore } from './personal-store'
import { prompt } from './prompts'
import { LOCAL, SHARE_REVOKED, type Executor } from './compute'

/** One non-streaming completion on `executor`'s resources; the executing device picks the model. */
export type Chat = (
  profile: string,
  executor: Executor,
  instruction: string,
  input: string,
  signal: AbortSignal
) => Promise<string>

/** Who asked a turn, for extraction: this PC, or the linked PC whose grant id is in the author. */
export function turnOwner(t: Turn): string {
  return t.author?.peer ? `peer:${t.author.peer}` : 'local'
}

/** First index after `start` (below `end`) whose turn has another owner than `start`'s, else `end`. */
function ownerStop(q: Question, start: number, end: number): number {
  const owner = turnOwner(q.turns[start])
  for (let i = start + 1; i < end; i++) if (turnOwner(q.turns[i]) !== owner) return i
  return end
}

/** Turns extraction reads: finished ones (running, cancelled and failed turns carry no answer to learn from). */
const extractable = (t: Turn): boolean => t.status === 'completed' || t.status === 'saved'

/** `q` with `deferred` as its extraction queue; an empty queue drops the field. */
function withDeferred(q: Question, deferred: NonNullable<Question['deferredTurns']>): Question {
  const next: Question = { ...q, deferredTurns: deferred }
  if (!deferred.length) delete next.deferredTurns
  return next
}

/** A timeout signal that `controller` (a revoked share) also aborts. */
const timed = (ms: number, controller?: AbortController): AbortSignal =>
  controller ? AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

const APPLY_CONFIDENCE = 0.7
/** Below this much new user/answer text, extraction only advances the watermark. */
const MIN_TEXT = 40
const CANDIDATES = 15
/**
 * A topic is offered to tidy once this many direct concepts were added since tidy last reviewed it
 * (`Concept.tidiedCount`, 0 when never); some are likely details of their siblings.
 */
const CROWDED_GROWTH = 5
/** Re-tag input: each turn's user text and answer opening; the second pass sends full turns. */
const RETAG_USER_CHARS = 500
const RETAG_ANSWER_CHARS = 400
const RETAG_FULL_CHARS = 12000
const LEVEL_RANK: Record<ConceptLevel, number> = { topic: 0, concept: 1, detail: 2 }

export const organizeModel = (s: LocalSettings): string => s.organizeModel || s.fastModel || s.model

const norm = normalizeName

/** User text of a turn; the placeholder sent for attachment-only turns is not a signal. */
const userText = (t: Turn): string => (t.refined || t.raw).trim()

/** A link's role; one without an entry predates roles and counts as focus. */
const roleOf = (q: Question, id: string): ConceptRole => q.conceptRoles?.[id] ?? 'focus'

const questionRef = (q: Question): TidyQuestionRef => ({ id: q.id, title: questionHeading(q) })

/** Unordered key of a concept pair. */
const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`)

/** Key of a workspace's tidy proposal and job. */
const tidyKey = (profile: string, workspaceId: string): string => `${profile}\n${workspaceId}`

/** Id prefix of the concepts a dry graph (tidy preview) creates in memory only. */
const DRY = 'new:'

/** One question link of a concept. */
interface Link {
  question: string
  role: ConceptRole
  source?: TagSource
}

/** The questions of a workspace. */
function workspaceQuestions(store: PersonalStore, profile: string, workspaceId: string): Question[] {
  const projects = new Set(
    store
      .list<Project>('project', profile)
      .filter((p) => p.workspaceId === workspaceId)
      .map((p) => p.id)
  )
  return store.list<Question>('question', profile).filter((q) => projects.has(q.projectId))
}

/** Concept id -> its question links. */
function linksOf(questions: Question[]): Map<string, Link[]> {
  const links = new Map<string, Link[]>()
  for (const q of questions)
    for (const id of q.conceptIds) {
      const list = links.get(id) ?? []
      list.push({ question: q.id, role: roleOf(q, id), source: q.conceptSources?.[id] })
      links.set(id, list)
    }
  return links
}

/** `q` linking `c` with `role` (a new link is the model's); an existing link only rises to focus. */
function linkTo(q: Question, c: Concept, role: ConceptRole, turns = true): Question {
  if (q.conceptIds.includes(c.id))
    return role === 'focus' && q.conceptSources?.[c.id] !== 'user'
      ? { ...q, conceptRoles: { ...q.conceptRoles, [c.id]: 'focus' } }
      : q
  const found = turns ? mentionTurns(q.turns, c) : []
  return {
    ...q,
    conceptIds: [...q.conceptIds, c.id],
    conceptTurns: found.length ? { ...q.conceptTurns, [c.id]: found } : q.conceptTurns,
    conceptRoles: { ...q.conceptRoles, [c.id]: role },
    conceptSources: { ...q.conceptSources, [c.id]: 'model' }
  }
}

/** `q` without its link to `id`. */
function unlink(q: Question, id: string): Question {
  const conceptTurns = { ...q.conceptTurns },
    conceptRoles = { ...q.conceptRoles },
    conceptSources = { ...q.conceptSources }
  delete conceptTurns[id]
  delete conceptRoles[id]
  delete conceptSources[id]
  return { ...q, conceptIds: q.conceptIds.filter((k) => k !== id), conceptTurns, conceptRoles, conceptSources }
}

/**
 * `q` linking a promoted candidate `c` as support (no recorded turns), without the candidate
 * names `keys` (normalized).
 */
function promoted(q: Question, c: Concept, keys: Set<string>): Question {
  return { ...linkTo(q, c, 'support', false), suggestions: q.suggestions.filter((s) => !keys.has(norm(s))) }
}

/**
 * Workspace-scoped view of the concept graph shared by extraction and tidy; writes go through the
 * store. A dry graph (tidy preview) keeps every write in memory and never touches the store.
 */
class Graph {
  readonly concepts: Concept[]
  private readonly byId: Map<string, Concept>
  private relationIds?: Set<string>
  private relationList?: Relation[]
  /** Merged- or folded-away id -> the id it went into. */
  private readonly merged = new Map<string, string>()
  private created = 0
  /** Concepts a dry graph renamed; the store still has their old names. */
  private readonly renamed = new Set<string>()
  /**
   * Validly placed concepts tidy may still move under any parent at a fitting level (a thin
   * topic's children) or one level up (a detail many questions ask about).
   */
  readonly free = new Set<string>()
  constructor(
    private readonly store: PersonalStore,
    private readonly profile: string,
    readonly workspaceId: string,
    private readonly dry = false
  ) {
    this.concepts = store.list<Concept>('concept', profile).filter((c) => c.workspaceId === workspaceId)
    this.byId = new Map(this.concepts.map((c) => [c.id, c]))
  }
  get(id: unknown): Concept | undefined {
    return typeof id === 'string' ? this.byId.get(id) : undefined
  }
  /** An id after the merges and folds done through this graph. */
  follow(id: unknown): unknown {
    let current = id
    while (typeof current === 'string' && this.merged.has(current)) current = this.merged.get(current)
    return current
  }
  /** An id or an exact name/alias. */
  resolve(ref: unknown): Concept | undefined {
    const byId = this.get(ref)
    if (byId || typeof ref !== 'string' || !ref.trim()) return byId
    if (this.dry) {
      const wanted = norm(ref)
      const made = this.concepts.find(
        (c) => (c.id.startsWith(DRY) || this.renamed.has(c.id)) && norm(c.name) === wanted
      )
      if (made) return made
    }
    const found = this.store.findConceptByName(this.profile, this.workspaceId, ref)
    return found && this.dry ? this.get(this.follow(found.id)) : found
  }
  children(c: Concept): Concept[] {
    return this.concepts.filter((k) => k.parentId === c.id)
  }
  /** `c` and everything below it. */
  subtree(c: Concept): Concept[] {
    const out = [c]
    for (let i = 0; i < out.length; i++) out.push(...this.children(out[i]))
    return out
  }
  /** A relation of this workspace by id. */
  relation(id: string): Relation | undefined {
    this.relationList ??= this.store.list<Relation>('relation', this.profile)
    return this.relationList.find((r) => r.id === id && r.workspaceId === this.workspaceId)
  }
  private track(c: Concept): Concept {
    if (this.byId.has(c.id)) this.concepts[this.concepts.findIndex((x) => x.id === c.id)] = c
    else this.concepts.push(c)
    this.byId.set(c.id, c)
    return c
  }
  private forget(id: string): void {
    const at = this.concepts.findIndex((c) => c.id === id)
    if (at >= 0) this.concepts.splice(at, 1)
    this.byId.delete(id)
  }
  private refresh(id: string): Concept {
    return this.track(this.store.record<Concept>('concept', id, this.profile))
  }
  save(c: Concept): void {
    if (this.dry) {
      this.track(c)
      return
    }
    this.store.put('concept', this.profile, c)
    this.refresh(c.id)
  }
  /** Creates, or for an existing name/alias unions aliases and fills an empty definition. */
  upsert(name: string, level: ConceptLevel, aliases: string[] = [], definition = ''): Concept {
    if (this.dry)
      return (
        this.resolve(name) ??
        this.track({
          id: `${DRY}${this.created++}`,
          workspaceId: this.workspaceId,
          name: name.trim().slice(0, 200),
          parentId: null,
          manual: false,
          aliases,
          definition,
          level
        })
      )
    return this.refresh(
      this.store.createConcept(this.profile, this.workspaceId, { name, aliases, definition, level })
    )
  }
  /** `source` may fold into `target` unless that would put it above itself. */
  mergeable(source: Concept, target: Concept): boolean {
    if (source.id === target.id) return false
    for (let c: Concept | undefined = target; c; c = c.parentId ? this.get(c.parentId) : undefined)
      if (c.id === source.id) return false
    return true
  }
  /** Merges `source` into `target` (store rules: a child moves over only when it fits the target). */
  merge(source: Concept, target: Concept): void {
    const children = this.children(source)
    if (this.dry)
      for (const c of children)
        this.track({ ...c, parentId: c.level === CHILD_LEVEL[target.level] ? target.id : null })
    else {
      this.store.mergeConcept(source.id, target.id)
      for (const c of [...children, target]) this.refresh(c.id)
    }
    this.forget(source.id)
    this.merged.set(source.id, target.id)
  }
  /** Folds a childless `source` into the broader `target` (store.foldConcept). */
  fold(source: Concept, target: Concept): void {
    if (this.dry) this.track({ ...target, aliases: [...target.aliases, source.name, ...source.aliases] })
    else {
      this.store.foldConcept(source.id, target.id)
      this.refresh(target.id)
    }
    this.forget(source.id)
    this.merged.set(source.id, target.id)
  }
  /** Takes a childless concept out of the tree; its questions keep the name as a candidate. */
  demote(c: Concept): void {
    if (!this.dry) this.store.demoteConcept(c.id)
    this.forget(c.id)
  }
  /** Renames without marking it manual; the old name stays an alias. */
  rename(c: Concept, name: string): void {
    if (this.dry) {
      const key = norm(name)
      this.track({ ...c, name, aliases: [c.name, ...c.aliases].filter((a) => norm(a) !== key) })
      this.renamed.add(c.id)
      return
    }
    this.store.renameConcept(c.id, name, this.profile)
    this.refresh(c.id)
  }
  /** Sets the parent when it is exactly one level up (which also rules out cycles). */
  reparent(c: Concept, parent: Concept): boolean {
    if (parent.level !== PARENT_LEVEL[c.level]) return false
    this.save({ ...c, parentId: parent.id })
    return true
  }
  /**
   * Puts a parentless, non-topic `child` under `ref` (an id or exact name/alias); an unknown name is
   * created one level above the child when `create`. A parent at the wrong level leaves the child
   * parentless.
   */
  attach(child: Concept, ref: string, create = true): Concept | undefined {
    const need = PARENT_LEVEL[child.level]
    if (!need || child.parentId) return undefined
    const parent = this.resolve(ref) ?? (create ? this.upsert(ref, need) : undefined)
    return parent && this.reparent(child, parent) ? parent : undefined
  }
  /** Changes the level only when the parent and every child still sit exactly one level apart. */
  setLevel(c: Concept, next: ConceptLevel): boolean {
    const parent = c.parentId ? this.byId.get(c.parentId) : undefined
    if (
      (parent && parent.level !== PARENT_LEVEL[next]) ||
      this.concepts.some((k) => k.parentId === c.id && k.level !== CHILD_LEVEL[next])
    )
      return false
    this.save({ ...c, level: next })
    return true
  }
  /** Number of concepts directly under topic `t`. */
  directConcepts(t: Concept): number {
    return this.concepts.filter((c) => c.parentId === t.id && c.level === 'concept').length
  }
  /** Tidy may move a concept without a parent or under a parent at the wrong level. */
  movable(c: Concept): boolean {
    return !c.parentId || this.byId.get(c.parentId)?.level !== PARENT_LEVEL[c.level]
  }
  /**
   * The level `c` would take under a parent at `parentLevel` whose own parent is `grand`, if tidy may
   * put it there; undefined otherwise. `c` takes the level right below the parent, which must be its
   * current level, `wanted` (the model's level fix for it), or one level down. A concept without a
   * valid parent, or a `free` one, may go under any such parent. Another validly placed one may only
   * move one level down under a sibling (same parent; an existing concept or one tidy creates
   * there), e.g. a topic's concept that is really a detail of another concept of that topic. Its own
   * children must still sit exactly one level below it, which also rules out cycles.
   */
  regroupLevel(c: Concept, parentLevel: ConceptLevel, grand: string | null, wanted?: ConceptLevel): ConceptLevel | undefined {
    const next = CHILD_LEVEL[parentLevel]
    if (!next || (next !== c.level && next !== wanted && next !== CHILD_LEVEL[c.level])) return undefined
    if (!this.movable(c) && !this.free.has(c.id) && !(next === CHILD_LEVEL[c.level] && grand === c.parentId))
      return undefined
    if (this.concepts.some((k) => k.parentId === c.id && k.level !== CHILD_LEVEL[next])) return undefined
    return next
  }
  /** Sets level and parent together when regroupLevel allows it. */
  regroup(c: Concept, parent: Concept, wanted?: ConceptLevel): boolean {
    const next = parent.id === c.id ? undefined : this.regroupLevel(c, parent.level, parent.parentId, wanted)
    if (!next) return false
    this.save({ ...c, level: next, parentId: parent.id })
    return true
  }
  /**
   * Adds a relation; true when it is new. `approved` false keeps it pending for the user. A
   * user-removed triple stays removed (store rule), and a concept and its direct parent are never
   * related: the hierarchy (broader) already says it.
   */
  relate(
    from: Concept,
    to: Concept,
    type: RelationType,
    conf: number,
    approved: boolean,
    questionId: string | null,
    turnIds: string[],
    evidence: string
  ): boolean {
    if (from.id === to.id || this.parentChild(from, to)) return false
    this.relationIds ??= new Set(this.store.list<{ id: string }>('relation', this.profile).map((r) => r.id))
    const id = this.store.addRelation(this.profile, {
      from: from.id,
      to: to.id,
      type,
      questionId,
      turnIds,
      confidence: conf,
      approved,
      evidence
    })
    if (this.relationIds.has(id)) return false
    this.relationIds.add(id)
    return true
  }
  /** One is the direct parent of the other, as the graph stands now. */
  private parentChild(a: Concept, b: Concept): boolean {
    return this.get(a.id)?.parentId === b.id || this.get(b.id)?.parentId === a.id
  }
}

/** Key of a concept's usage (links with role and source, children; a topic's whole subtree). */
function usageKey(graph: Graph, links: Map<string, Link[]>, c: Concept): string {
  const ids = c.level === 'topic' ? graph.subtree(c).map((k) => k.id) : [c.id]
  const entries = ids
    .flatMap((id) => (links.get(id) ?? []).map((l) => `${id}:${l.question}:${l.role}:${l.source ?? ''}`))
    .sort()
  const size = c.level === 'topic' ? ids.length - 1 : graph.children(c).length
  return `${entries.join(',')}|${size}`
}

const HANGUL = /[\uac00-\ud7a3]/
const LATIN = /[A-Za-z]/
/** Hangul when a name has any Hangul syllable, else Latin when it has a Latin letter. */
const scriptOf = (name: string): 'hangul' | 'latin' | undefined =>
  HANGUL.test(name) ? 'hangul' : LATIN.test(name) ? 'latin' : undefined
/** A research-title style name: a 의/을/를/에서/통한/활용한 phrase ending in 분석/연구/방법/방안. */
const TITLE_LIKE = /(의|을|를|에서|통한|활용한)\s+\S.*(분석|연구|방법|방안)$/
/** A name that reads like a sentence or a title: five or more words, or TITLE_LIKE. */
const sentenceLike = (name: string): boolean => name.trim().split(/\s+/).length >= 5 || TITLE_LIKE.test(name.trim())

/** Turns [start, end) are ready for extraction; `end` stops before a running turn. */
export function pendingRange(q: Question): { start: number; end: number } {
  const start = Math.min(q.extractedTurns, q.turns.length)
  const running = q.turns.findIndex((t, i) => i >= start && t.status === 'running')
  return { start, end: running < 0 ? q.turns.length : running }
}

/**
 * Per-question extraction scheduler. A completed turn (re)starts a debounce of
 * settings.extractDelaySec; leaving the question runs it now. `extractedTurns` is the
 * watermark: a run covers the turns present when it started, so turns added meanwhile
 * are picked up by the follow-up run.
 */
export class KnowledgeExtractor {
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; profile: string }>()
  private readonly running = new Map<string, Promise<void>>()
  private readonly again = new Map<string, string>()
  /** Open question per client (a window, the phone, a linked PC's client). */
  private readonly focused = new Map<string, string>()
  private closed = false
  /** Extractions running on a linked PC's resources, per question; abortPeer stops them. */
  private readonly peerRuns = new Map<string, { peerId: string; workspaceId: string; controller: AbortController }>()
  /** The latest tidy preview per workspace (tidyKey); tidyRetag extends it and tidyApply consumes it. */
  private readonly proposals = new Map<string, Proposal>()
  /** The tidy job per workspace (tidyKey), in memory only: a restart loses it. */
  private readonly jobs = new Map<string, TidyJob>()
  /** Tidy jobs running on a linked PC's resources, per workspace (tidyKey); abortPeer stops them. */
  private readonly peerTidies = new Map<
    string,
    { job: TidyJob; peerId: string; workspaceId: string; controller: AbortController }
  >()
  /** Id of the last job applied per workspace (tidyKey) since this extractor started. */
  private readonly lastApplied = new Map<string, string>()
  constructor(
    private readonly store: PersonalStore,
    private readonly chat: Chat,
    private readonly changed: () => void,
    /** Whether the linked PC still has the workspace shared; checked again right before its result is saved. */
    private readonly peerAllowed: (peerId: string, workspaceId: string) => boolean = () => true
  ) {}

  /** A turn of the question finished; restarts its debounce. */
  completed(profile: string, questionId: string): void {
    const settings = this.store.settings(profile)
    if (!settings.organize) return
    this.schedule(profile, questionId, Math.max(0, settings.extractDelaySec) * 1000)
  }

  /** (Re)starts the question's debounce: a local run after `ms`. */
  private schedule(profile: string, questionId: string, ms: number): void {
    if (this.closed) return
    clearTimeout(this.timers.get(questionId)?.timer)
    const timer = setTimeout(() => {
      this.timers.delete(questionId)
      void this.run(profile, questionId)
    }, ms)
    this.timers.set(questionId, { timer, profile })
  }

  /**
   * A client's open question; when that client leaves one, it is extracted now unless
   * another client still has it open. Other clients' questions keep their debounce.
   */
  focus(client: string, questionId: string | null): void {
    const previous = this.focused.get(client)
    if (questionId) this.focused.set(client, questionId)
    else this.focused.delete(client)
    if (!previous || previous === questionId || [...this.focused.values()].includes(previous)) return
    const pending = this.timers.get(previous)
    if (!pending) return
    clearTimeout(pending.timer)
    this.timers.delete(previous)
    void this.run(pending.profile, previous)
  }

  /** Startup: questions with completed turns past their watermark get a debounce. */
  scan(profiles: string[]): void {
    for (const profile of profiles) {
      if (!this.store.settings(profile).organize) continue
      for (const q of this.store.list<Question>('question', profile)) {
        const { start, end } = pendingRange(q)
        if (q.turns.slice(start, end).some((t) => t.status === 'completed')) this.completed(profile, q.id)
      }
    }
  }

  /** Runs extraction now on this PC; a call during a running one queues exactly one follow-up run. */
  run(profile: string, questionId: string): Promise<void> {
    const current = this.running.get(questionId)
    if (current) {
      this.again.set(questionId, profile)
      return current
    }
    return this.track(profile, questionId, LOCAL).job
  }

  /**
   * Runs extraction on `executor` once the question's running run (and its follow-ups) settled.
   * A failed call rejects; the watermark and queue stay for the next request.
   */
  async runFor(profile: string, questionId: string, executor: Executor): Promise<'done' | 'blocked'> {
    for (let current = this.running.get(questionId); current; current = this.running.get(questionId)) await current
    return this.track(profile, questionId, executor).result
  }

  /**
   * Hub RPC form of runFor: returns at once (a peer RPC times out before an extraction call).
   * 'blocked' when nothing is running on the question and `executor` has nothing to extract.
   */
  startFor(profile: string, questionId: string, executor: Executor): 'started' | 'blocked' {
    if (
      !this.running.has(questionId) &&
      executor.kind === 'peer' &&
      !this.peerBatch(this.store.record<Question>('question', questionId, profile), executor.peerId).turns.length
    )
      return 'blocked'
    void this.runFor(profile, questionId, executor).catch(() => {})
    return 'started'
  }

  /** Registers one extraction as the question's running run; a follow-up queued meanwhile runs locally after it. */
  private track(
    profile: string,
    questionId: string,
    executor: Executor
  ): { job: Promise<void>; result: Promise<'done' | 'blocked'> } {
    const result = this.extract(profile, questionId, executor)
    const job = result
      .then(
        () => undefined,
        () => {
          /* The watermark and queue stay; the next completed turn, request or restart retries. */
        }
      )
      .finally(() => {
        this.running.delete(questionId)
        const next = this.again.get(questionId)
        this.again.delete(questionId)
        if (next !== undefined && !this.closed) void this.run(next, questionId)
      })
    this.running.set(questionId, job)
    return { job, result }
  }

  /** Resolves when every running and queued extraction has settled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running.values())
  }

  close(): void {
    this.closed = true
    for (const { timer } of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /**
   * What a run on `peerId`'s resources extracts: its queued turns still in the question, then its
   * run of pending turns at the watermark. `front` ends that run; null when the watermark's turn
   * is not that PC's.
   */
  private peerBatch(q: Question, peerId: string): { turns: { turn: Turn; index: number }[]; front: number | null } {
    const queued = new Set((q.deferredTurns ?? []).filter((d) => d.peer === peerId).map((d) => d.turnId))
    const { start, end } = pendingRange(q)
    const front = start < end && turnOwner(q.turns[start]) === `peer:${peerId}` ? ownerStop(q, start, end) : null
    const turns = q.turns
      .map((turn, index) => ({ turn, index }))
      .filter(
        ({ turn, index }) =>
          extractable(turn) && (queued.has(turn.id) || (front !== null && index >= start && index < front))
      )
    return { turns, front }
  }

  /** `q` with the watermark at least `end` and, on a linked PC's run, the queued turns it covered removed. */
  private release(q: Question, peer: string | null, queued: ReadonlySet<string>, end: number): Question {
    const kept =
      peer === null ? q : withDeferred(q, (q.deferredTurns ?? []).filter((d) => d.peer !== peer || !queued.has(d.turnId)))
    return { ...kept, extractedTurns: Math.max(q.extractedTurns, end) }
  }

  /**
   * One concept-extraction call per run, on `executor`'s resources. Locally a run covers the turns
   * at the watermark that share one owner: this PC's are extracted (organize on); a linked PC's are
   * queued in `deferredTurns` unread, for that PC's resources. The turns after the run get a
   * follow-up run. On a linked PC's executor a run covers that PC's queued turns and its run at the
   * watermark ('blocked' when there are none); queued turns alone leave the watermark. A failed call
   * leaves the watermark and the queue for a retry.
   */
  private async extract(profile: string, questionId: string, executor: Executor = LOCAL): Promise<'done' | 'blocked'> {
    const settings = this.store.settings(profile)
    const q = this.store.record<Question>('question', questionId, profile)
    const { start, end } = pendingRange(q)
    let batch: { turn: Turn; index: number }[]
    /** Watermark after this run. */
    let stop: number
    /** This run ends at a turn a follow-up run picks up. */
    let more: boolean
    let peer: string | null = null
    let queued = new Set<string>()
    if (executor.kind === 'local') {
      if (start >= end) return 'done'
      stop = ownerStop(q, start, end)
      more = stop < end
      const owner = turnOwner(q.turns[start])
      if (owner !== 'local') {
        const peerId = owner.slice('peer:'.length)
        const deferred = [...(q.deferredTurns ?? [])]
        for (const turn of q.turns.slice(start, stop))
          if (extractable(turn) && !deferred.some((d) => d.turnId === turn.id))
            deferred.push({ turnId: turn.id, peer: peerId })
        this.store.put('question', profile, {
          ...withDeferred(q, deferred),
          extractedTurns: Math.max(q.extractedTurns, stop)
        })
        if (more) this.again.set(questionId, profile)
        this.changed()
        return 'done'
      }
      if (!settings.organize) return 'done'
      batch = q.turns
        .map((turn, index) => ({ turn, index }))
        .slice(start, stop)
        .filter(({ turn }) => extractable(turn))
    } else {
      peer = executor.peerId
      const found = this.peerBatch(q, peer)
      if (!found.turns.length) return 'blocked'
      queued = new Set((q.deferredTurns ?? []).filter((d) => d.peer === peer).map((d) => d.turnId))
      batch = found.turns
      stop = found.front ?? q.extractedTurns
      more = found.front !== null && found.front < end
    }
    const lang = settings.promptLanguage
    const signal = batch.map(({ turn }) => `${userText(turn)}\n${stripViz(turn.answer)}`).join('\n')
    if (signal.replace(/\s/g, '').length < MIN_TEXT) {
      this.store.put('question', profile, this.release(q, peer, queued, stop))
      if (more) this.again.set(questionId, profile)
      return 'done'
    }
    const workspaceId = this.store.record<Project>('project', q.projectId, profile).workspaceId
    const graph = new Graph(this.store, profile, workspaceId)
    const linked = q.conceptIds.flatMap((id) => graph.get(id) ?? [])
    const candidates = this.store.search(profile, signal.slice(0, 4000), {
      workspaceId,
      kinds: ['concept'],
      limit: CANDIDATES
    }).flatMap((hit) => (q.conceptIds.includes(hit.id) ? [] : (graph.get(hit.id) ?? [])))
    const describe = (c: Concept): Record<string, unknown> => ({
      id: c.id,
      name: c.name,
      aliases: c.aliases,
      level: c.level,
      parent: c.parentId ? (graph.get(c.parentId)?.name ?? null) : null
    })
    const input = JSON.stringify({
      title: questionHeading(q),
      turns: batch.map(({ turn, index }) => ({
        index,
        question: userText(turn),
        ...(turn.documents.length ? { files: turn.documents.map((d) => d.name) } : {}),
        answer: stripViz(turn.answer).slice(0, 6000)
      })),
      candidates: candidates.map(describe),
      linked: linked.map((c) => ({
        ...describe(c),
        role: roleOf(q, c.id),
        ...(q.conceptSources?.[c.id] === 'user' ? { user: true } : {})
      }))
    })
    const known = new Set([...candidates, ...linked].map((c) => c.id))
    const controller = peer === null ? undefined : new AbortController()
    if (peer !== null && controller) this.peerRuns.set(questionId, { peerId: peer, workspaceId, controller })
    let text: string
    try {
      text = await this.chat(profile, executor, prompt(lang, 'extract'), input, timed(120000, controller))
    } finally {
      if (controller) this.peerRuns.delete(questionId)
    }
    if (peer !== null && (controller?.signal.aborted || !this.peerAllowed(peer, workspaceId)))
      throw new Error(SHARE_REVOKED)
    const parsed = parseExtraction(text, known)
    const fresh = this.release(this.store.record<Question>('question', questionId, profile), peer, queued, stop)
    // Moved to another workspace meanwhile: this result belongs to the old graph.
    if (this.store.record<Project>('project', fresh.projectId, profile).workspaceId !== workspaceId)
      this.store.put('question', profile, fresh)
    else this.apply(graph, fresh, parsed, batch, stop, profile)
    if (more) this.again.set(questionId, profile)
    this.changed()
    return 'done'
  }

  /** Drops `peerId`'s queued turns (all, or those of questions in `workspaceIds`) without extracting them. */
  dropDeferred(profile: string, peerId: string, workspaceIds: ReadonlySet<string> | null): void {
    const workspaceOf = new Map(this.store.list<Project>('project', profile).map((p) => [p.id, p.workspaceId]))
    let dropped = false
    for (const q of this.store.list<Question>('question', profile)) {
      if (!q.deferredTurns?.some((d) => d.peer === peerId)) continue
      if (workspaceIds && !workspaceIds.has(workspaceOf.get(q.projectId) ?? '')) continue
      this.store.put('question', profile, withDeferred(q, q.deferredTurns.filter((d) => d.peer !== peerId)))
      dropped = true
    }
    if (dropped) this.changed()
  }

  /**
   * Stops `peerId`'s running extractions and tidy jobs (all, or those in `workspaceIds`): a revoked
   * share or link. A stopped tidy job fails without a proposal.
   */
  abortPeer(peerId: string, workspaceIds: ReadonlySet<string> | null): void {
    const hit = (workspaceId: string): boolean => workspaceIds === null || workspaceIds.has(workspaceId)
    for (const run of this.peerRuns.values())
      if (run.peerId === peerId && hit(run.workspaceId)) run.controller.abort(new Error(SHARE_REVOKED))
    let stopped = false
    for (const [slot, run] of this.peerTidies)
      if (run.peerId === peerId && hit(run.workspaceId)) {
        run.controller.abort(new Error(SHARE_REVOKED))
        this.revokeTidy(slot, run.job)
        stopped = true
      }
    if (stopped) this.changed()
  }

  /** Fails a tidy job whose share was revoked; its (partial) proposal is dropped, not kept for review. */
  private revokeTidy(slot: string, job: TidyJob): void {
    job.state = 'failed'
    job.proposal = null
    job.error = SHARE_REVOKED
    job.finishedAt = Date.now()
    if (this.jobs.get(slot) === job) this.proposals.delete(slot)
  }

  /**
   * Writes one extraction result. Focus concepts link (created with their parents when new);
   * support concepts link only an existing node, else stay candidate names until another question
   * of the workspace has the same candidate, which then makes a node linked to both. A linked
   * model (or unknown-source) focus the model now returns only as support becomes support; user
   * links never change. Relations need both ends linked, one of them focus, and an evidence
   * sentence found in the batch answers; a pair already related in any way gets no second one.
   */
  private apply(
    graph: Graph,
    q: Question,
    parsed: Extraction,
    batch: { turn: Turn; index: number }[],
    end: number,
    profile: string
  ): void {
    const batchTurns = new Map(batch.map(({ turn, index }) => [index, turn.id]))
    const allTurnIds = [...batchTurns.values()]
    const conceptIds = new Set(q.conceptIds)
    const conceptTurns: Record<string, string[]> = { ...q.conceptTurns }
    const roles: Record<string, ConceptRole> = { ...q.conceptRoles }
    const sources: Record<string, TagSource> = { ...q.conceptSources }
    let suggestions = [...q.suggestions]
    const parents: { concept: string; parent: string; grandparent: string | null; create: boolean }[] = []
    const turnsOf = new Map<string, string[]>()
    const focused = new Set<string>(),
      supported = new Set<string>()
    let others: Question[] | undefined
    const otherQuestions = (): Question[] =>
      (others ??= workspaceQuestions(this.store, profile, graph.workspaceId).filter((o) => o.id !== q.id))
    const holding = (keys: Set<string>): Question[] =>
      otherQuestions().filter((o) => o.suggestions.some((s) => keys.has(norm(s))))
    // Other questions holding the new node's name as a candidate link it as support.
    const promote = (c: Concept, keys: Set<string>): void => {
      for (const o of holding(keys)) {
        const fresh = promoted(this.store.record<Question>('question', o.id, profile), c, keys)
        this.store.put('question', profile, fresh)
        others = otherQuestions().map((x) => (x.id === o.id ? fresh : x))
      }
    }
    const link = (concept: Concept, item: ExtractedConcept): void => {
      const indexed = [...new Set(item.turns.flatMap((i) => batchTurns.get(i) ?? []))]
      // Without model turn indexes, only batch turns that actually mention the concept are recorded.
      const used = indexed.length ? indexed : mentionTurns(batch.map(({ turn }) => turn), concept)
      turnsOf.set(concept.id, [...new Set([...(turnsOf.get(concept.id) ?? []), ...used])])
      if (!conceptIds.has(concept.id)) {
        conceptIds.add(concept.id)
        roles[concept.id] = item.role
        sources[concept.id] = 'model'
      } else if (item.role === 'focus') roles[concept.id] = 'focus'
      ;(item.role === 'focus' ? focused : supported).add(concept.id)
      const turnIds = [...new Set([...(conceptTurns[concept.id] ?? []), ...used])]
      if (turnIds.length) conceptTurns[concept.id] = turnIds
    }
    for (const item of parsed.concepts) {
      const { name, definition } = item
      const existing = graph.get(item.existingId) ?? graph.resolve(name)
      if (item.confidence < APPLY_CONFIDENCE) {
        if (!existing || !conceptIds.has(existing.id)) suggestions = addSuggestions(suggestions, [name])
        continue
      }
      const aliases = item.aliases.filter((a) => norm(a) !== norm(name))
      let concept: Concept
      if (existing) {
        const known = new Set([norm(existing.name), ...existing.aliases.map(norm)])
        const added = [name, ...aliases].filter((a) => !known.has(norm(a)) && known.add(norm(a)))
        concept =
          added.length || (!existing.definition && definition)
            ? graph.upsert(existing.name, existing.level, added, definition)
            : existing
      } else {
        const keys = new Set([name, ...aliases].map(norm))
        // A support concept without a node stays a candidate until another question has it too.
        if (item.role === 'support' && !holding(keys).length) {
          suggestions = addSuggestions(suggestions, [name])
          continue
        }
        concept = graph.upsert(name, item.level, aliases.slice(0, 30), definition)
        promote(concept, keys)
      }
      link(concept, item)
      suggestions = suggestions.filter((s) => norm(s) !== norm(name))
      // Only focus concepts may create parents; support ones only join an existing parent.
      if (item.parent !== null)
        parents.push({ concept: concept.id, parent: item.parent, grandparent: item.grandparent, create: item.role === 'focus' })
    }
    for (const id of supported) if (!focused.has(id) && sources[id] !== 'user') roles[id] = 'support'
    for (const { concept: id, parent, grandparent, create } of parents) {
      const concept = graph.get(id)
      // Additive: an existing or user-set parent is never replaced.
      if (!concept || concept.parentId || concept.manual) continue
      const target = graph.attach(concept, parent, create)
      // The (often new) intermediate concept of a detail goes under the topic named above it.
      const above = target && graph.get(target.id)
      if (create && above && !above.parentId && !above.manual && grandparent !== null) graph.attach(above, grandparent)
    }
    const answers = norm(batch.map(({ turn }) => stripViz(turn.answer)).join('\n'))
    const related = new Set(
      this.store
        .list<Relation>('relation', profile)
        .filter((r) => !r.invalidatedAt)
        .map((r) => pairKey(r.from, r.to))
    )
    const focus = (id: string): boolean => (roles[id] ?? 'focus') === 'focus'
    for (const rel of parsed.relations) {
      const from = graph.resolve(rel.from),
        to = graph.resolve(rel.to)
      if (!from || !to || !conceptIds.has(from.id) || !conceptIds.has(to.id)) continue
      if (!focus(from.id) && !focus(to.id)) continue
      if (related.has(pairKey(from.id, to.id)) || !answers.includes(norm(rel.evidence))) continue
      const shared = (turnsOf.get(from.id) ?? []).filter((t) => (turnsOf.get(to.id) ?? []).includes(t))
      const cited = shared.length ? shared : allTurnIds
      if (graph.relate(from, to, rel.type, rel.confidence, rel.confidence >= APPLY_CONFIDENCE, q.id, cited, rel.evidence))
        related.add(pairKey(from.id, to.id))
    }
    const linkedNames = new Set(
      [...conceptIds].flatMap((id) => {
        const c = graph.get(id)
        return c ? [norm(c.name), ...c.aliases.map(norm)] : []
      })
    )
    this.store.put('question', profile, {
      ...q,
      conceptIds: [...conceptIds],
      conceptTurns,
      conceptRoles: roles,
      conceptSources: sources,
      suggestions: suggestions.filter((s) => !linkedNames.has(norm(s))),
      extractedTurns: Math.max(q.extractedTurns, end)
    })
  }

  /**
   * Local-only tidy candidates (no LLM call):
   * - placement: concepts and details without a parent, concepts under a parent at the wrong level,
   *   topics whose direct concepts grew by CROWDED_GROWTH since their last tidy, near-duplicate
   *   names. A parentless or misplaced concept a tidy already left where it is (`tidyReviewed`
   *   equals its placement) and a pair a tidy already left apart (`tidyPairs`) are skipped.
   * - usage: weak concepts (not manual, no children, no user or focus link, at most one question),
   *   thin topics (not manual, no focus link in the subtree, at most one question linked in it) and
   *   details several questions ask about; each is skipped while its usage equals the `tidyKept`
   *   a tidy recorded.
   * - candidate names in two or more questions that are not nodes, unless the workspace kept them.
   * - names in another script than most of the workspace, or sentence-like, unless `tidyNamed`.
   * - concept pairs with more than one active relation, unless every one of them was kept.
   * The input holds only the candidates and their context. Local changes (questions that fit
   * another workspace, one-link re-tags) and the re-tag queue need no tidy call.
   */
  plan(profile: string, workspaceId: string): TidyPlan {
    const language = this.store.settings(profile).promptLanguage
    const graph = new Graph(this.store, profile, workspaceId)
    const questions = workspaceQuestions(this.store, profile, workspaceId)
    const byQuestion = new Map(questions.map((q) => [q.id, q]))
    const links = linksOf(questions)
    const linksTo = (id: string): Link[] => links.get(id) ?? []
    const askedBy = (ls: Link[]): number => new Set(ls.map((l) => l.question)).size
    const usage = (c: Concept): string => usageKey(graph, links, c)
    const placement = (c: Concept): string => placementKey(c, c.parentId ? graph.get(c.parentId) : undefined)
    const orphans = graph.concepts.filter(
      (c) => !c.parentId && c.level !== 'topic' && c.tidyReviewed !== placement(c)
    )
    const misplaced = graph.concepts.filter(
      (c) => c.parentId && graph.movable(c) && c.tidyReviewed !== placement(c)
    )
    const crowded = graph.concepts.filter(
      (t) => t.level === 'topic' && graph.directConcepts(t) - (t.tidiedCount ?? 0) >= CROWDED_GROWTH
    )
    const pairs = new Map<string, [string, string]>()
    for (const c of graph.concepts)
      for (const hit of this.store.search(profile, c.name, { workspaceId, kinds: ['concept'], limit: 5 })) {
        const other = graph.get(hit.id)
        if (!other || other.id === c.id || c.tidyPairs?.includes(other.id) || other.tidyPairs?.includes(c.id))
          continue
        const a = norm(c.name),
          b = norm(other.name)
        if (!a.includes(b) && !b.includes(a)) continue
        pairs.set(pairKey(c.id, other.id), [c.id, other.id])
      }
    const weak = graph.concepts.filter((c) => {
      const ls = linksTo(c.id)
      return (
        c.level !== 'topic' &&
        !c.manual &&
        !graph.children(c).length &&
        !ls.some((l) => l.role === 'focus' || l.source === 'user') &&
        askedBy(ls) <= 1 &&
        c.tidyKept !== usage(c)
      )
    })
    const thin = graph.concepts.filter((t) => {
      if (t.level !== 'topic' || t.manual) return false
      const ls = graph.subtree(t).flatMap((c) => linksTo(c.id))
      return !ls.some((l) => l.role === 'focus') && askedBy(ls) <= 1 && t.tidyKept !== usage(t)
    })
    const promotable = graph.concepts.filter(
      (c) =>
        c.level === 'detail' &&
        askedBy(linksTo(c.id).filter((l) => l.role === 'focus')) >= 2 &&
        c.tidyKept !== usage(c)
    )
    const kept = this.store.record<Workspace>('workspace', workspaceId, profile).tidyCandidates ?? []
    const recurring = new Map<string, { name: string; questions: Question[] }>()
    for (const q of questions)
      for (const s of q.suggestions) {
        const key = norm(s)
        const entry = recurring.get(key) ?? { name: s.trim(), questions: [] }
        if (!entry.questions.includes(q)) entry.questions.push(q)
        recurring.set(key, entry)
      }
    const promotions = [...recurring].filter(
      ([key, e]) => key && e.questions.length >= 2 && !kept.includes(key) && !graph.resolve(e.name)
    )
    const scripts = graph.concepts.map((c) => scriptOf(c.name))
    const hangul = scripts.filter((s) => s === 'hangul').length,
      latin = scripts.filter((s) => s === 'latin').length
    const dominant = hangul > latin ? 'hangul' : latin > hangul ? 'latin' : undefined
    const renames = graph.concepts.filter((c) => {
      const script = scriptOf(c.name)
      return c.tidyNamed !== c.name && ((!!dominant && !!script && script !== dominant) || sentenceLike(c.name))
    })
    const byPair = new Map<string, Relation[]>()
    for (const r of this.store.list<Relation>('relation', profile))
      if (!r.invalidatedAt && graph.get(r.from) && graph.get(r.to))
        byPair.set(pairKey(r.from, r.to), [...(byPair.get(pairKey(r.from, r.to)) ?? []), r])
    const conflicts = [...byPair.values()].filter((rs) => rs.length > 1 && rs.some((r) => !r.tidyKept))

    const local = this.questionMoves(profile, workspaceId, questions)
    const queue: Question[] = []
    for (const q of questions) {
      const open = q.conceptIds.flatMap((id) =>
        q.conceptSources?.[id] !== 'user' && !q.conceptRoles?.[id] ? (graph.get(id) ?? []) : []
      )
      if (!open.length) continue
      // A single unjudged link the conversation names is its focus: no call needed.
      if (open.length === 1 && mentionTurns(q.turns, open[0]).length)
        local.push({
          kind: 'retag',
          question: questionRef(q),
          items: [{ concept: { id: open[0].id, name: open[0].name }, from: null, verdict: 'focus', target: null, suspect: false }],
          confirm: false
        })
      else queue.push(q)
    }
    queue.sort((a, b) => b.conceptIds.length - a.conceptIds.length)
    const retagTokens = queue.reduce(
      (n, q) => n + Math.ceil((prompt(language, 'retag').length + JSON.stringify(retagContext(this.store, profile, graph, q).base).length) / 3),
      0
    )

    const structural =
      orphans.length +
      misplaced.length +
      crowded.length +
      pairs.size +
      weak.length +
      thin.length +
      promotable.length +
      promotions.length +
      renames.length +
      conflicts.length
    const crowdedIds = new Set(crowded.map((t) => t.id))
    // Within a crowded topic's subtree: the topic, its children or its grandchildren (3 levels).
    const inCrowded = (c: Concept): boolean => {
      const parent = c.parentId ? graph.get(c.parentId) : undefined
      return [c.id, parent?.id, parent?.parentId].some((id) => !!id && crowdedIds.has(id))
    }
    const sent = new Set<string>([
      ...orphans.map((c) => c.id),
      ...misplaced.flatMap((c) => (c.parentId ? [c.id, c.parentId] : [c.id])),
      ...[...pairs.values()].flat(),
      ...graph.concepts.filter(inCrowded).map((c) => c.id),
      ...weak.map((c) => c.id),
      ...thin.flatMap((t) => graph.subtree(t).map((c) => c.id)),
      ...promotable.flatMap((c) => (c.parentId ? [c.id, c.parentId] : [c.id])),
      ...renames.map((c) => c.id)
    ])
    const topics = graph.concepts.filter((c) => c.level === 'topic' && !sent.has(c.id))
    // Concepts named only as context (fold targets, promotion parents) are known ids too.
    const context = new Set<string>()
    const brief = (c: Concept): { id: string; name: string } => {
      context.add(c.id)
      return { id: c.id, name: c.name }
    }
    const focusOf = new Map<string, Set<string>>()
    const weakInput = weak.map((c) => {
      const parent = c.parentId ? graph.get(c.parentId) : undefined
      const focus = linksTo(c.id).flatMap((l) => {
        const q = byQuestion.get(l.question)
        return q ? q.conceptIds.flatMap((id) => (id !== c.id && roleOf(q, id) === 'focus' ? (graph.get(id) ?? []) : [])) : []
      })
      focusOf.set(c.id, new Set(focus.map((f) => f.id)))
      return {
        id: c.id,
        parent: parent ? brief(parent) : null,
        siblings: parent ? graph.children(parent).filter((k) => k.id !== c.id).map(brief) : [],
        focus: focus.map(brief)
      }
    })
    const near = (qs: Question[]): { id: string; name: string; level: ConceptLevel }[] => {
      const ids = new Set(qs.flatMap((q) => q.conceptIds.filter((id) => roleOf(q, id) === 'focus')))
      return [...ids].flatMap((id) => {
        const c = graph.get(id)
        return c ? [{ ...brief(c), level: c.level }] : []
      })
    }
    const name = (id: string): string => graph.get(id)?.name ?? id
    const input = structural
      ? JSON.stringify({
          concepts: graph.concepts
            .filter((c) => sent.has(c.id))
            .map((c) => ({
              id: c.id,
              name: c.name,
              aliases: c.aliases,
              level: c.level,
              parentId: c.parentId,
              ...(c.definition ? { definition: c.definition.slice(0, 200) } : {})
            })),
          topics: topics.map((c) => ({ id: c.id, name: c.name })),
          orphans: orphans.map((c) => c.id),
          misplaced: misplaced.map((c) => c.id),
          crowded: crowded.map((c) => c.id),
          pairs: [...pairs.values()],
          weak: weakInput,
          thin: thin.map((t) => t.id),
          promotable: promotable.map((c) => c.id),
          candidates: promotions.map(([, e]) => ({ name: e.name, count: e.questions.length, near: near(e.questions) })),
          renames: renames.map((c) => c.id),
          language: dominant === 'latin' ? 'English' : '한국어',
          conflicts: conflicts.flat().map((r) => ({
            id: r.id,
            from: name(r.from),
            to: name(r.to),
            type: r.type,
            ...(r.evidence ? { evidence: r.evidence } : {})
          }))
        })
      : ''
    const ref = (c: Concept): TidyRef => ({ id: c.id, name: c.name })
    const byConcept = (
      kind: 'orphan' | 'misplaced' | 'crowded' | 'weak' | 'thin' | 'promotable' | 'rename',
      cs: Concept[]
    ): TidyCandidate[] => cs.map((c) => ({ kind, concept: ref(c) }))
    const asked = new Map<string, TidyQuestionRef>()
    for (const c of local) if (c.kind === 'moveQuestion' || c.kind === 'retag') asked.set(c.question.id, c.question)
    for (const q of queue) if (!asked.has(q.id)) asked.set(q.id, questionRef(q))
    const items: TidyCandidate[] = [
      ...byConcept('orphan', orphans),
      ...byConcept('misplaced', misplaced),
      ...byConcept('crowded', crowded),
      ...[...pairs.values()].flatMap(([a, b]): TidyCandidate[] => {
        const ca = graph.get(a),
          cb = graph.get(b)
        return ca && cb ? [{ kind: 'pair', a: ref(ca), b: ref(cb) }] : []
      }),
      ...byConcept('weak', weak),
      ...byConcept('thin', thin),
      ...byConcept('promotable', promotable),
      ...promotions.map(([, e]): TidyCandidate => ({ kind: 'recurring', name: e.name, questions: e.questions.length })),
      ...byConcept('rename', renames),
      ...conflicts.map(([r]): TidyCandidate => ({
        kind: 'conflict',
        a: { id: r.from, name: name(r.from) },
        b: { id: r.to, name: name(r.to) }
      })),
      ...[...asked.values()].map((question): TidyCandidate => ({ kind: 'question', question }))
    ]
    return {
      candidates: structural + local.length,
      retag: queue.length,
      estimatedTokens: (input ? Math.ceil((prompt(language, 'tidy').length + input.length) / 3) : 0) + retagTokens,
      input,
      known: [...sent, ...topics.map((c) => c.id), ...context],
      crowded: crowded.map((t) => t.id),
      placed: [...orphans, ...misplaced].map((c): [string, string] => [c.id, placement(c)]),
      pairs: [...pairs.values()],
      kept: [...weak, ...thin, ...promotable].map((c): [string, string] => [c.id, usage(c)]),
      named: renames.map((c): [string, string] => [c.id, c.name]),
      relations: conflicts.flat().map((r) => r.id),
      promotions: promotions.map(([key, e]) => ({ key, name: e.name, questions: e.questions.map(questionRef) })),
      offer: {
        weak: new Set(weak.map((c) => c.id)),
        thin: new Set(thin.map((t) => t.id)),
        focusOf,
        renames: new Set(renames.map((c) => c.id))
      },
      free: [...promotable.map((c) => c.id), ...thin.flatMap((t) => graph.children(t).map((c) => c.id))],
      local,
      queue: queue.map((q) => q.id),
      items
    }
  }

  /**
   * Unlinked, extracted questions whose text matches another local workspace better than this one:
   * BM25 over its concepts and its linked questions. Concepts alone favor the workspace with more
   * concepts; unlinked questions are left out because misfiled ones would vouch for each other.
   * Offered to move into the project of that workspace holding the matched questions and the links
   * to the matched concepts most (else its first project).
   */
  private questionMoves(profile: string, workspaceId: string, questions: Question[]): TidyChange[] {
    const others = this.store
      .list<Workspace>('workspace', profile)
      .filter((w) => w.id !== workspaceId && !w.remote)
    if (!others.length) return []
    const projects = this.store.list<Project>('project', profile)
    const all = this.store.list<Question>('question', profile)
    const linked = new Set(all.filter((o) => o.conceptIds.length).map((o) => o.id))
    const changes: TidyChange[] = []
    for (const q of questions) {
      if (q.conceptIds.length || q.tidyStay === workspaceId) continue
      if (q.extractedTurns <= 0 && !q.turns.some((t) => t.status === 'completed')) continue
      const text = questionText(q).slice(0, 2000)
      const hits = (ws: string): SearchHit[] =>
        this.store
          .search(profile, text, { workspaceId: ws, kinds: ['concept', 'question'], limit: CANDIDATES * 2 })
          .filter((h) => h.kind === 'concept' || linked.has(h.id))
      const own = hits(workspaceId)[0]?.score
      let best: { workspace: Workspace; hits: SearchHit[] } | undefined
      for (const w of others) {
        const found = hits(w.id)
        if (!found.length || (own !== undefined && found[0].score <= own)) continue
        if (!best || found[0].score > best.hits[0].score) best = { workspace: w, hits: found }
      }
      if (!best) continue
      const inside = projects.filter((p) => p.workspaceId === best.workspace.id)
      if (!inside.length) continue
      const matched = new Set(best.hits.map((h) => h.id))
      const uses = (p: Project): number =>
        all.reduce(
          (n, o) =>
            o.projectId === p.id
              ? n + (matched.has(o.id) ? 1 : 0) + o.conceptIds.filter((id) => matched.has(id)).length
              : n,
          0
        )
      const target = inside.reduce((a, b) => (uses(b) > uses(a) ? b : a))
      changes.push({
        kind: 'moveQuestion',
        question: questionRef(q),
        to: { projectId: target.id, projectName: target.name, workspaceName: best.workspace.name }
      })
    }
    return changes
  }

  /** The workspace's latest proposal, or the expired error. */
  private current(profile: string, workspaceId: string, id: string): Proposal {
    const proposal = this.proposals.get(tidyKey(profile, workspaceId))
    if (!proposal || proposal.id !== id) throw new Error('정리 제안이 만료되었습니다. 정리 제안을 다시 확인해 주세요.')
    return proposal
  }

  /** A question of the workspace, if it still exists there. */
  private questionIn(profile: string, workspaceId: string, id: string): Question | undefined {
    try {
      const q = this.store.record<Question>('question', id, profile)
      return this.store.record<Project>('project', q.projectId, profile).workspaceId === workspaceId ? q : undefined
    } catch {
      return undefined
    }
  }

  /**
   * User-triggered: one LLM call over the structural tidy candidates (none when there are only
   * local changes). The changes it asks for are worked out on an in-memory copy of the graph and
   * returned with the local ones; nothing is written until tidyApply. Questions to re-judge are
   * queued for tidyRetag. Only the latest proposal per workspace is kept, in memory: a new preview
   * of the same workspace or a restart expires the previous one.
   */
  async tidyPreview(profile: string, workspaceId: string, executor: Executor = LOCAL): Promise<TidyProposal> {
    const plan = this.plan(profile, workspaceId)
    const changes: TidyChange[] = []
    if (plan.input) {
      const settings = this.store.settings(profile)
      const controller =
        executor.kind === 'peer' ? this.peerTidies.get(tidyKey(profile, workspaceId))?.controller : undefined
      const instruction = prompt(settings.promptLanguage, 'tidy')
      const parsed = parseTidy(
        await this.chat(profile, executor, instruction, plan.input, timed(180000, controller)),
        new Set(plan.known),
        new Set(plan.relations)
      )
      const dry = new Graph(this.store, profile, workspaceId, true)
      for (const id of plan.free) dry.free.add(id)
      changes.push(
        ...propose(dry, parsed, {
          ...plan.offer,
          relations: new Set(plan.relations),
          promotions: new Map(plan.promotions.map((p) => [p.key, p]))
        })
      )
    }
    changes.push(...plan.local)
    const { crowded, placed, pairs, kept, named, relations, free, queue } = plan
    const proposal: Proposal = {
      id: randomUUID(),
      profile,
      workspaceId,
      changes,
      crowded,
      placed,
      pairs,
      kept,
      named,
      relations,
      promotions: plan.promotions.map((p): [string, string] => [p.key, p.name]),
      free,
      queue: [...queue]
    }
    this.proposals.set(tidyKey(profile, workspaceId), proposal)
    return { id: proposal.id, changes: [...changes], retag: queue.length }
  }

  /**
   * Re-judges the next queued question of the proposal: one call with its user texts and answer
   * openings, and for the links the model was unsure about one more with the full turns (still
   * unsure: left as they are). Its change, if any, is appended to the proposal.
   */
  async tidyRetag(
    profile: string,
    workspaceId: string,
    id: string,
    executor: Executor = LOCAL
  ): Promise<{ changes: TidyChange[]; remaining: number }> {
    const proposal = this.current(profile, workspaceId, id)
    const changes: TidyChange[] = []
    while (proposal.queue.length) {
      const q = this.questionIn(profile, workspaceId, proposal.queue[0])
      if (!q) {
        proposal.queue.shift()
        continue
      }
      const graph = new Graph(this.store, profile, workspaceId)
      const ctx = retagContext(this.store, profile, graph, q)
      if (!ctx.judged.size) {
        proposal.queue.shift()
        continue
      }
      const settings = this.store.settings(profile)
      const controller =
        executor.kind === 'peer' ? this.peerTidies.get(tidyKey(profile, workspaceId))?.controller : undefined
      const instruction = prompt(settings.promptLanguage, 'retag')
      const ask = async (input: unknown): Promise<RetagJudgment[]> =>
        parseRetag(
          await this.chat(profile, executor, instruction, JSON.stringify(input), timed(120000, controller)),
          ctx.judged,
          ctx.known
        )
      let judged = await ask(ctx.base)
      const unsure = judged.filter((j) => j.verdict === 'unsure').map((j) => j.id)
      if (unsure.length) {
        const again = await ask({ ...ctx.base, turns: fullTurns(q), judge: unsure })
        judged = [
          ...judged.filter((j) => j.verdict !== 'unsure'),
          ...again.filter((j) => unsure.includes(j.id) && j.verdict !== 'unsure')
        ]
      }
      // A newer preview of this workspace replaced this one (or it was applied) during the call.
      if (this.proposals.get(tidyKey(profile, workspaceId)) !== proposal)
        throw new Error('정리 제안이 만료되었습니다. 정리 제안을 다시 확인해 주세요.')
      proposal.queue.shift()
      const change = retagChange(graph, q, judged, ctx.suspects)
      if (change) changes.push(change)
      break
    }
    proposal.changes.push(...changes)
    return { changes, remaining: proposal.queue.length }
  }

  /**
   * Starts a background tidy of the workspace (tidyPreview, then tidyRetag until the queue is
   * empty) on `executor`'s resources and returns the job; a running one is returned as it is.
   * Progress and the end are announced through `changed`; the job is read with tidyStatus. Jobs
   * live in memory only.
   */
  tidyStart(profile: string, workspaceId: string, executor: Executor = LOCAL): TidyJob {
    const slot = tidyKey(profile, workspaceId)
    const current = this.jobs.get(slot)
    if (current?.state === 'running') return structuredClone(current)
    const job: TidyJob = {
      id: randomUUID(),
      state: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      progress: { done: 0, total: 0 },
      proposal: null,
      error: ''
    }
    this.jobs.set(slot, job)
    if (executor.kind === 'peer')
      this.peerTidies.set(slot, { job, peerId: executor.peerId, workspaceId, controller: new AbortController() })
    this.changed()
    void this.runTidy(profile, workspaceId, job, executor)
    return structuredClone(job)
  }

  /**
   * Runs a started job. A failed re-tag keeps the partial proposal reviewable (ready with the
   * error); a failed preview fails the job. A linked PC's job whose share was revoked fails without
   * a proposal; its results are re-checked against the share right before each is kept. Only a job
   * still current is announced.
   */
  private async runTidy(profile: string, workspaceId: string, job: TidyJob, executor: Executor): Promise<void> {
    const slot = tidyKey(profile, workspaceId)
    const peer = executor.kind === 'peer' ? this.peerTidies.get(slot) : undefined
    const announce = (): void => {
      if (this.jobs.get(slot) === job && !this.closed) this.changed()
    }
    const allowed = (): void => {
      if (peer && (peer.controller.signal.aborted || !this.peerAllowed(peer.peerId, workspaceId)))
        throw new Error(SHARE_REVOKED)
    }
    try {
      const proposal = await this.tidyPreview(profile, workspaceId, executor)
      allowed()
      job.proposal = proposal
      job.progress.total = proposal.retag
      announce()
      let remaining = proposal.retag
      while (remaining > 0) {
        const r = await this.tidyRetag(profile, workspaceId, proposal.id, executor)
        allowed()
        proposal.changes.push(...r.changes)
        remaining = r.remaining
        // A question gone from the workspace is dropped without a call: count it as done.
        job.progress.done = job.progress.total - remaining
        announce()
      }
      job.state = 'ready'
    } catch (e) {
      if (peer && (peer.controller.signal.aborted || (e instanceof Error && e.message === SHARE_REVOKED)))
        this.revokeTidy(slot, job)
      else {
        job.state = job.proposal ? 'ready' : 'failed'
        job.error = e instanceof Error ? e.message : String(e)
      }
    } finally {
      if (peer && this.peerTidies.get(slot) === peer) this.peerTidies.delete(slot)
    }
    job.finishedAt = Date.now()
    announce()
  }

  /** The workspace's tidy job, or null when there is none (never started, applied, cleared or restarted). */
  tidyStatus(profile: string, workspaceId: string): TidyJob | null {
    const job = this.jobs.get(tidyKey(profile, workspaceId))
    return job ? structuredClone(job) : null
  }

  /** Id of the last tidy job applied on the workspace since this extractor started, else null. */
  tidyLastApplied(profile: string, workspaceId: string): string | null {
    return this.lastApplied.get(tidyKey(profile, workspaceId)) ?? null
  }

  /** Removes the workspace's failed job `jobId`; any other job is left as it is. */
  tidyClear(profile: string, workspaceId: string, jobId: string): void {
    const slot = tidyKey(profile, workspaceId)
    const job = this.jobs.get(slot)
    if (job?.id !== jobId || job.state !== 'failed') return
    this.jobs.delete(slot)
    this.changed()
  }

  /**
   * Applies the accepted changes (indexes into the proposal) in order, each re-checked against the
   * graph as it is now; one that no longer fits is skipped and reported. Then the candidates the
   * proposal covered are recorded as reviewed where they are unchanged (see plan): placements,
   * pairs, crowded topics' growth, usage (`tidyKept`), names (`tidyNamed`), conflicting relations,
   * candidate names (`Workspace.tidyCandidates`) and questions offered to move (`tidyStay`).
   * `dismissed` changes are left as they are and their subjects recorded like untouched
   * candidates; a change in neither list is skipped this time: its subjects (skippedSubjects) are
   * not recorded, so the next tidy offers them again.
   */
  tidyApply(profile: string, workspaceId: string, id: string, accepted: number[], dismissed: number[]): TidyResult {
    const proposal = this.current(profile, workspaceId, id)
    const slot = tidyKey(profile, workspaceId)
    this.proposals.delete(slot)
    const job = this.jobs.get(slot)
    if (job?.proposal?.id === id) {
      this.jobs.delete(slot)
      this.lastApplied.set(slot, job.id)
    }
    const graph = new Graph(this.store, profile, workspaceId)
    for (const cid of proposal.free) graph.free.add(cid)
    const before = new Map(graph.concepts.map((c) => [c.id, `${c.parentId}|${c.level}`]))
    const result: TidyResult = {
      merged: 0,
      folded: 0,
      demoted: 0,
      renamed: 0,
      promoted: 0,
      parents: 0,
      moved: 0,
      unrelated: 0,
      retagged: 0,
      movedQuestions: 0,
      skipped: []
    }
    const take = new Set(accepted)
    const drop = new Set(dismissed)
    // Collect ancestry and name resolutions before accepted changes mutate the graph.
    const skip = skippedSubjects(
      graph,
      proposal.changes,
      proposal.changes.flatMap((_, i) => (take.has(i) || drop.has(i) ? [] : [i]))
    )
    proposal.changes.forEach((change, i) => {
      if (!take.has(i)) return
      let done: boolean
      try {
        done = this.applyChange(graph, profile, change)
      } catch {
        done = false // A store rule refused it (e.g. a merge into its own subtree).
      }
      const counter = COUNTERS[change.kind]
      if (!done) result.skipped.push(i)
      else if (counter) result[counter]++
    })
    // Accepted merges may redirect a skipped subject. Preserve both its old and current ids.
    for (const ids of [skip.concepts, skip.ancestors])
      for (const cid of ids) {
        const followed = graph.follow(cid)
        if (typeof followed === 'string') ids.add(followed)
      }
    const after = new Graph(this.store, profile, workspaceId)
    let created = 0
    for (const c of after.concepts) {
      const was = before.get(c.id)
      if (was === undefined) created++
      else if (was !== `${c.parentId}|${c.level}`) result.moved++
    }
    // A promoted candidate is a new node too, but not a parent.
    result.parents = Math.max(0, created - result.promoted)
    for (const [cid, key] of proposal.placed) {
      if (skip.concepts.has(cid)) continue
      const c = after.get(cid)
      if (c && c.tidyReviewed !== key && placementKey(c, c.parentId ? after.get(c.parentId) : undefined) === key)
        after.save({ ...c, tidyReviewed: key })
    }
    for (const [a, b] of proposal.pairs) {
      if (skip.concepts.has(a) || skip.concepts.has(b)) continue
      for (const [self, other] of [
        [a, b],
        [b, a]
      ]) {
        const c = after.get(self)
        if (c && after.get(other) && !c.tidyPairs?.includes(other))
          after.save({ ...c, tidyPairs: [...(c.tidyPairs ?? []), other] })
      }
    }
    // The reviewed topics' growth restarts from what they hold now.
    for (const tid of new Set(proposal.crowded.map((t) => graph.follow(t)))) {
      if (typeof tid === 'string' && (skip.concepts.has(tid) || skip.ancestors.has(tid))) continue
      const t = after.get(tid)
      if (t?.level === 'topic' && t.tidiedCount !== after.directConcepts(t))
        after.save({ ...t, tidiedCount: after.directConcepts(t) })
    }
    const links = linksOf(workspaceQuestions(this.store, profile, workspaceId))
    for (const [cid, key] of proposal.kept) {
      const c = after.get(cid)
      // A thin topic's review covers its subtree: a skipped change inside it keeps it open.
      if (skip.concepts.has(cid) || (c?.level === 'topic' && skip.ancestors.has(cid))) continue
      if (c && c.tidyKept !== key && usageKey(after, links, c) === key) after.save({ ...c, tidyKept: key })
    }
    for (const [cid, name] of proposal.named) {
      if (skip.concepts.has(cid)) continue
      const c = after.get(cid)
      if (c && c.name === name && c.tidyNamed !== name) after.save({ ...c, tidyNamed: name })
    }
    const reviewed = new Set(proposal.relations)
    for (const r of this.store.list<Relation>('relation', profile))
      if (reviewed.has(r.id) && !r.invalidatedAt && !r.tidyKept && !skip.pairs.has(pairKey(r.from, r.to)))
        this.store.put('relation', profile, { ...r, tidyKept: true })
    const workspace = this.store.record<Workspace>('workspace', workspaceId, profile)
    const left = proposal.promotions.filter(
      ([key, name]) => !skip.promotions.has(key) && !after.resolve(name) && !workspace.tidyCandidates?.includes(key)
    )
    if (left.length)
      this.store.put('workspace', profile, {
        ...workspace,
        tidyCandidates: [...(workspace.tidyCandidates ?? []), ...left.map(([key]) => key)]
      })
    for (const change of proposal.changes) {
      if (change.kind !== 'moveQuestion' || skip.questions.has(change.question.id)) continue
      const q = this.questionIn(profile, workspaceId, change.question.id)
      if (q && q.tidyStay !== workspaceId) this.store.put('question', profile, { ...q, tidyStay: workspaceId })
    }
    this.changed()
    return result
  }

  /**
   * Applies one accepted tidy change if the current graph still allows it; false when skipped. Every
   * concept it moves must still sit where the preview saw it, so a change whose premise another
   * (rejected or skipped) change was meant to create does not apply half-way.
   */
  private applyChange(graph: Graph, profile: string, change: TidyChange): boolean {
    const find = (r: TidyRef): Concept | undefined => (r.id ? graph.get(r.id) : graph.resolve(r.name))
    const at = (p: Omit<TidyPlacement, 'levelTo'>): Concept | undefined => {
      const c = find(p.concept)
      if (!c || c.level !== p.levelFrom) return undefined
      const parent = c.parentId ? graph.get(c.parentId) : undefined
      if (!p.from) return parent ? undefined : c
      return parent && (p.from.id ? parent.id === p.from.id : parent.name === p.from.name) ? c : undefined
    }
    switch (change.kind) {
      case 'merge': {
        const a = find(change.source),
          b = find(change.target)
        if (!a || !b || !graph.mergeable(a, b)) return false
        graph.merge(a, b)
        return true
      }
      case 'fold': {
        const a = find(change.source),
          b = find(change.target)
        if (!a || !b || graph.children(a).length || !graph.mergeable(a, b)) return false
        graph.fold(a, b)
        return true
      }
      case 'demote': {
        const c = find(change.concept)
        if (!c || graph.children(c).length) return false
        graph.demote(c)
        return true
      }
      case 'level': {
        const c = find(change.concept)
        return !!c && c.level === change.from && graph.setLevel(c, change.to)
      }
      case 'move': {
        const c = at(change),
          parent = find(change.to)
        return !!c && !!parent && CHILD_LEVEL[parent.level] === change.levelTo && graph.regroup(c, parent, change.levelTo)
      }
      case 'newParent': {
        const above = change.parent ? find(change.parent) : undefined
        // A named existing parent must still be there one level up; a new topic is created below.
        if (change.parent?.id && above?.level !== PARENT_LEVEL[change.level]) return false
        const existing = graph.resolve(change.name)
        if (existing && existing.level !== change.level) return false
        const fits = above && above.level === PARENT_LEVEL[change.level] ? above : undefined
        const grand = existing ? existing.parentId : (fits?.id ?? null)
        const children = change.children.flatMap((p) => {
          const c = at(p)
          return c && graph.regroupLevel(c, change.level, grand, p.levelTo) === p.levelTo ? [{ id: c.id, level: p.levelTo }] : []
        })
        if (!children.length) return false
        const parent = existing ?? graph.upsert(change.name, change.level)
        if (!parent.parentId && change.parent) graph.attach(parent, above?.id ?? change.parent.name)
        for (const { id, level } of children) {
          const c = graph.get(id),
            own = graph.get(parent.id)
          if (c && own) graph.regroup(c, own, level)
        }
        return true
      }
      case 'rename': {
        const c = find(change.concept)
        if (!c || c.name !== change.concept.name) return false
        graph.rename(c, change.to)
        return true
      }
      case 'promote': {
        if (graph.resolve(change.name)) return false
        const keys = new Set([norm(change.name)])
        const holders = change.questions.flatMap((r) => {
          const q = this.questionIn(profile, graph.workspaceId, r.id)
          return q && q.suggestions.some((s) => keys.has(norm(s))) ? [q] : []
        })
        if (!holders.length) return false
        const need = PARENT_LEVEL[change.level]
        let parent: Concept | undefined
        if (change.parent) {
          if (!need) return false
          parent = find(change.parent)
          // Only a new topic may be created for it; a missing concept parent skips the change.
          if (!parent && !change.parent.id && need === 'topic') parent = graph.upsert(change.parent.name, 'topic')
          if (!parent || parent.level !== need) return false
        }
        const c = graph.upsert(change.name, change.level)
        if (parent) graph.reparent(c, parent)
        for (const q of holders) this.store.put('question', profile, promoted(q, c, keys))
        return true
      }
      case 'unrelate': {
        const r = this.store.record<Relation>('relation', change.relation, profile)
        if (r.invalidatedAt) return false
        this.store.setRelation(r.id, 'remove', profile)
        return true
      }
      case 'retag': {
        const q = this.questionIn(profile, graph.workspaceId, change.question.id)
        if (!q) return false
        let next = q
        let done = 0
        for (const item of change.items) {
          const cid = item.concept.id
          if (!cid || !next.conceptIds.includes(cid) || next.conceptSources?.[cid] === 'user') continue
          if (item.verdict === 'focus' || item.verdict === 'support') {
            next = { ...next, conceptRoles: { ...next.conceptRoles, [cid]: item.verdict } }
            done++
            continue
          }
          const target = item.target?.id ? graph.get(item.target.id) : undefined
          if ((item.verdict === 'fold' || item.target?.id) && !target) continue
          next = unlink(next, cid)
          if (target) next = linkTo(next, target, item.verdict === 'fold' ? 'support' : 'focus')
          else if (item.verdict === 'replace' && item.target)
            next = { ...next, suggestions: addSuggestions(next.suggestions, [item.target.name]) }
          done++
        }
        if (!done) return false
        this.store.put('question', profile, next)
        return true
      }
      case 'moveQuestion': {
        const q = this.questionIn(profile, graph.workspaceId, change.question.id)
        if (!q || q.conceptIds.length) return false
        this.store.moveQuestion(q.id, this.store.record<Project>('project', change.to.projectId, profile).id)
        this.completed(profile, q.id)
        return true
      }
    }
  }
}

type Counter = Exclude<keyof TidyResult, 'skipped' | 'parents' | 'moved'>
/** The TidyResult counter an applied change adds to; structure moves are counted from the graph. */
const COUNTERS: Partial<Record<TidyChange['kind'], Counter>> = {
  merge: 'merged',
  fold: 'folded',
  demote: 'demoted',
  rename: 'renamed',
  promote: 'promoted',
  unrelate: 'unrelated',
  retag: 'retagged',
  moveQuestion: 'movedQuestions'
}

/** What a tidy offered beyond placement: who may be folded, demoted, renamed or promoted. */
interface Offer {
  weak: Set<string>
  thin: Set<string>
  /** Weak concept -> focus concepts of the question it supports (fold targets). */
  focusOf: Map<string, Set<string>>
  renames: Set<string>
}

/** A candidate name offered for promotion (`key` normalized) and the questions holding it. */
interface Promotion {
  key: string
  name: string
  questions: TidyQuestionRef[]
}

/** Tidy candidates and the model input built from them (see KnowledgeExtractor.plan). */
export interface TidyPlan {
  /** Structural candidates plus local changes. */
  candidates: number
  /** Questions queued for re-judging. */
  retag: number
  estimatedTokens: number
  /** The tidy call's input; '' when nothing structural needs it. */
  input: string
  /** Every concept id in the input; a response id outside it is unknown and dropped. */
  known: string[]
  /** Crowded topic ids. */
  crowded: string[]
  /** Parentless and misplaced concepts with the placement (placementKey) they were offered at. */
  placed: [string, string][]
  /** Similar-name concept pairs. */
  pairs: [string, string][]
  /** Weak, thin and promotable concepts with the usage key (usageKey) they were offered at. */
  kept: [string, string][]
  /** Rename candidates with the name they were offered at. */
  named: [string, string][]
  /** Relations of the conflicting pairs. */
  relations: string[]
  promotions: Promotion[]
  offer: Offer
  /** Validly placed concepts tidy may move (Graph.free). */
  free: string[]
  /** Changes worked out locally: question moves and one-link re-tags. */
  local: TidyChange[]
  /** Question ids to re-judge, most links first. */
  queue: string[]
  /** Every candidate above, for listing before the call. */
  items: TidyCandidate[]
}

/** A workspace's latest tidy preview, with the candidates it covered for recording the review. */
interface Proposal
  extends Pick<TidyPlan, 'crowded' | 'placed' | 'pairs' | 'kept' | 'named' | 'relations' | 'free' | 'queue'> {
  id: string
  profile: string
  workspaceId: string
  changes: TidyChange[]
  /** Offered candidate names: [normalized, as written]. */
  promotions: [string, string][]
}

/** What skipped tidy changes are about; tidyApply records none of it as reviewed. */
export interface SkippedSubjects {
  /** Concept ids, also as redirected by merges done through the graph. */
  concepts: Set<string>
  /** Parents and grandparents of `concepts`. */
  ancestors: Set<string>
  /** pairKey of the relation pairs. */
  pairs: Set<string>
  /** Normalized candidate names. */
  promotions: Set<string>
  questions: Set<string>
}

/**
 * The subjects of the skipped changes (indexes into `changes`): the records each change is about,
 * not its context (a destination parent, the parent a concept comes from, a promotion's parent).
 * A skipped new parent covers its children, and an existing concept it would attach under a
 * parent. A retag has none: its question keeps no roles, so the next plan re-queues it anyway.
 * Ids the proposal itself creates (null) are ignored.
 */
export function skippedSubjects(
  graph: Pick<Graph, 'get' | 'follow' | 'resolve'>,
  changes: TidyChange[],
  skipped: number[]
): SkippedSubjects {
  const out: SkippedSubjects = {
    concepts: new Set(),
    ancestors: new Set(),
    pairs: new Set(),
    promotions: new Set(),
    questions: new Set()
  }
  const add = (id: string | null): void => {
    if (!id) return
    out.concepts.add(id)
    const now = graph.follow(id)
    if (typeof now === 'string') out.concepts.add(now)
  }
  for (const i of skipped) {
    const change = changes[i]
    switch (change?.kind) {
      case 'merge':
      case 'fold':
        add(change.source.id)
        add(change.target.id)
        break
      case 'demote':
      case 'level':
      case 'rename':
      case 'move':
        add(change.concept.id)
        break
      case 'newParent': {
        for (const p of change.children) add(p.concept.id)
        const existing = change.parent ? graph.resolve(change.name) : undefined
        if (existing && !existing.parentId) add(existing.id)
        break
      }
      case 'promote':
        out.promotions.add(norm(change.name))
        break
      case 'unrelate': {
        const { from, to } = change
        if (!from.id || !to.id) break
        out.pairs.add(pairKey(from.id, to.id))
        const a = graph.follow(from.id),
          b = graph.follow(to.id)
        if (typeof a === 'string' && typeof b === 'string') out.pairs.add(pairKey(a, b))
        break
      }
      case 'moveQuestion':
        out.questions.add(change.question.id)
        break
    }
  }
  for (const id of out.concepts) {
    const parent = graph.get(graph.get(id)?.parentId)
    if (!parent) continue
    out.ancestors.add(parent.id)
    if (parent.parentId) out.ancestors.add(parent.parentId)
  }
  return out
}

/** Re-tag input of one question: its turns' openings, its links and nearby workspace concepts. */
function retagContext(
  store: PersonalStore,
  profile: string,
  graph: Graph,
  q: Question
): { base: Record<string, unknown>; judged: Set<string>; known: Set<string>; suspects: Set<string> } {
  const position = new Map(q.turns.map((t, i) => [t.id, i + 1]))
  const linked = q.conceptIds.flatMap((id) => graph.get(id) ?? [])
  const user = (id: string): boolean => q.conceptSources?.[id] === 'user'
  // Named nowhere in the conversation (a too-specific detail whose parent is named included).
  const suspects = new Set(linked.filter((c) => !mentionTurns(q.turns, c).length).map((c) => c.id))
  const texts = q.turns.map(userText).filter(Boolean).join('\n')
  const candidates = texts
    ? store
        .search(profile, texts.slice(0, 4000), { workspaceId: graph.workspaceId, kinds: ['concept'], limit: CANDIDATES })
        .flatMap((hit) => (q.conceptIds.includes(hit.id) ? [] : (graph.get(hit.id) ?? [])))
    : []
  const parentName = (c: Concept): string | null => (c.parentId ? (graph.get(c.parentId)?.name ?? null) : null)
  const base = {
    title: questionHeading(q),
    turns: q.turns.map((t, i) => ({
      turn: i + 1,
      question: userText(t).slice(0, RETAG_USER_CHARS),
      answer: stripViz(t.answer).slice(0, RETAG_ANSWER_CHARS)
    })),
    linked: linked.map((c) => ({
      id: c.id,
      name: c.name,
      level: c.level,
      ...(c.definition ? { definition: c.definition.slice(0, 200) } : {}),
      parent: parentName(c),
      turns: (q.conceptTurns[c.id] ?? []).flatMap((t) => position.get(t) ?? []),
      ...(q.conceptRoles?.[c.id] ? { role: q.conceptRoles[c.id] } : {}),
      user: user(c.id),
      suspect: suspects.has(c.id)
    })),
    candidates: candidates.map((c) => ({ id: c.id, name: c.name, level: c.level, parent: parentName(c) }))
  }
  return {
    base,
    judged: new Set(linked.filter((c) => !user(c.id)).map((c) => c.id)),
    known: new Set([...linked, ...candidates].map((c) => c.id)),
    suspects
  }
}

/** Every turn's user text and answer, cut to RETAG_FULL_CHARS in total. */
function fullTurns(q: Question): { turn: number; question: string; answer: string }[] {
  let left = RETAG_FULL_CHARS
  return q.turns.map((t, i) => {
    const question = userText(t).slice(0, Math.max(0, left))
    left -= question.length
    const answer = stripViz(t.answer).slice(0, Math.max(0, left))
    left -= answer.length
    return { turn: i + 1, question, answer }
  })
}

/**
 * The re-tag change of one question from the model's verdicts; user links never appear. A verdict
 * equal to the recorded role is dropped; one for a link without a role records it. A fold needs a
 * broader known concept; a replace target that is no node yet stays a name (a candidate).
 * `confirm` marks unlinking a link of unknown source.
 */
function retagChange(graph: Graph, q: Question, judged: RetagJudgment[], suspects: Set<string>): TidyChange | undefined {
  const items: RetagItem[] = []
  for (const j of judged) {
    const verdict = j.verdict
    const c = graph.get(j.id)
    if (verdict === 'unsure' || !c || !q.conceptIds.includes(c.id) || q.conceptSources?.[c.id] === 'user') continue
    const from = q.conceptRoles?.[c.id] ?? null
    if (verdict === from) continue
    let target: TidyRef | null = null
    if (verdict === 'fold') {
      const t = graph.get(j.target)
      if (!t || LEVEL_RANK[t.level] >= LEVEL_RANK[c.level]) continue
      target = { id: t.id, name: t.name }
    } else if (verdict === 'replace') {
      const t = graph.resolve(j.target)
      if (t?.id === c.id || typeof j.target !== 'string') continue
      target = t ? { id: t.id, name: t.name } : { id: null, name: j.target }
    }
    items.push({ concept: { id: c.id, name: c.name }, from, verdict, target, suspect: suspects.has(c.id) })
  }
  if (!items.length) return undefined
  const confirm = items.some(
    (i) => i.verdict !== 'focus' && i.verdict !== 'support' && !!i.concept.id && !q.conceptSources?.[i.concept.id]
  )
  return { kind: 'retag', question: questionRef(q), items, confirm }
}

type NewParent = Extract<TidyChange, { kind: 'newParent' }>

/**
 * The changes a tidy response asks for, worked out in order (merges, folds, levels, new parents,
 * moves, demotes, renames, promotions, relation removals) on a dry graph, so each is checked
 * against the graph the earlier ones leave; one that would break the 3-level tree is dropped. A
 * level fix that only fits together with a move is folded into that move. A concept put under a
 * parent this proposal creates joins that parent's change, so accepting or rejecting the new parent
 * keeps them together. A fold takes a weak concept into its parent, a sibling or a focus concept of
 * its question; a demote only a weak concept or thin topic without children; a thin topic the
 * moves leave empty is demoted (its support links become candidate names, like any demote).
 */
function propose(
  graph: Graph,
  parsed: TidyResponse,
  offer: Offer & { relations: Set<string>; promotions: Map<string, Promotion> }
): TidyChange[] {
  const changes: TidyChange[] = []
  const ref = (c: Concept): TidyRef => ({ id: c.id.startsWith(DRY) ? null : c.id, name: c.name })
  const spot = (c: Concept): Omit<TidyPlacement, 'levelTo'> => {
    const parent = c.parentId ? graph.get(c.parentId) : undefined
    return { concept: ref(c), from: parent ? ref(parent) : null, levelFrom: c.level }
  }
  // Dry id of a concept this proposal creates -> the change creating it.
  const creates = new Map<string, NewParent>()
  const create = (name: string, level: ConceptLevel): { parent: Concept; change: NewParent } => {
    const parent = graph.upsert(name, level)
    const change: NewParent = { kind: 'newParent', name: parent.name, level, parent: null, children: [] }
    changes.push(change)
    creates.set(parent.id, change)
    return { parent, change }
  }
  const place = (c: Concept, parent: Concept, wanted?: ConceptLevel): void => {
    const from = spot(c)
    if (!graph.regroup(c, parent, wanted)) return
    const item = { ...from, levelTo: graph.get(c.id)?.level ?? c.level }
    const owner = creates.get(parent.id)
    if (owner) owner.children.push(item)
    else changes.push({ kind: 'move', ...item, to: ref(parent) })
  }
  // Graph.attach, recorded: under `target` (an id or exact name), else under a new concept so named.
  const attach = (child: Concept, target: string): void => {
    const need = PARENT_LEVEL[child.level]
    if (!need || child.parentId) return
    const found = graph.resolve(target)
    if (found) {
      if (found.level === need) place(child, found)
      return
    }
    place(child, create(target, need).parent)
  }
  const at = (id: unknown): Concept | undefined => graph.get(graph.follow(id))

  for (const item of parsed.merges) {
    const a = at(item.source),
      b = at(item.target)
    // Tidy is user-approved, so it may fold manual concepts; extraction never does.
    if (!a || !b || !graph.mergeable(a, b)) continue
    changes.push({ kind: 'merge', source: ref(a), target: ref(b) })
    graph.merge(a, b)
  }
  for (const item of parsed.folds) {
    const a = at(item.source),
      b = at(item.target)
    if (!a || !b || !offer.weak.has(a.id) || graph.children(a).length || !graph.mergeable(a, b)) continue
    const near =
      b.id === a.parentId || (!!a.parentId && b.parentId === a.parentId) || !!offer.focusOf.get(a.id)?.has(b.id)
    if (!near) continue
    changes.push({ kind: 'fold', source: ref(a), target: ref(b) })
    graph.fold(a, b)
  }
  // A level fix that does not fit where the concept sits now waits for its move (one regroup).
  const wanted = new Map<string, ConceptLevel>()
  for (const { id, level: next } of parsed.levels) {
    const c = at(id)
    if (!c || next === c.level) continue
    const from = c.level
    if (graph.setLevel(c, next)) changes.push({ kind: 'level', concept: ref(c), from, to: next })
    else wanted.set(c.id, next)
  }
  for (const item of parsed.parents) {
    const existing = graph.resolve(item.name)
    const listed = item.children.flatMap((id) => {
      const c = at(id)
      return c && c.id !== existing?.id ? [c] : []
    })
    const lvl = existing?.level ?? item.level
    // Where the parent will sit: its current parent, else the one named for it if that fits.
    const named = item.parent === null ? undefined : graph.resolve(item.parent)
    const grand = existing?.parentId ?? (named?.level === PARENT_LEVEL[lvl] ? named.id : null)
    const children = listed.filter((c) => graph.regroupLevel(c, lvl, grand, wanted.get(c.id)))
    if (!children.length) continue
    let parent = existing
    if (!parent) {
      const made = create(item.name, lvl)
      parent = made.parent
      const need = PARENT_LEVEL[lvl]
      const above = named ?? (need && item.parent !== null ? graph.upsert(item.parent, need) : undefined)
      if (above && graph.reparent(parent, above)) made.change.parent = ref(above)
    } else if (!parent.parentId && item.parent !== null) attach(parent, item.parent)
    for (const child of children) {
      const fresh = graph.get(child.id),
        own = graph.get(parent.id)
      if (fresh && own) place(fresh, own, wanted.get(child.id))
    }
  }
  for (const item of parsed.assign) {
    const child = at(item.id),
      parent = at(item.parentId)
    if (child && parent) place(child, parent, wanted.get(child.id))
  }
  const demote = (c: Concept): void => {
    changes.push({ kind: 'demote', concept: ref(c) })
    graph.demote(c)
  }
  for (const id of parsed.demotes) {
    const c = at(id)
    if (c && (offer.weak.has(c.id) || offer.thin.has(c.id)) && !graph.children(c).length) demote(c)
  }
  for (const id of offer.thin) {
    const t = graph.get(id)
    if (t && !graph.children(t).length) demote(t)
  }
  for (const { id, name } of parsed.renames) {
    const c = at(id)
    if (!c || !offer.renames.has(c.id) || c.name === name) continue
    const taken = graph.resolve(name)
    if (taken && taken.id !== c.id) continue
    changes.push({ kind: 'rename', concept: ref(c), to: name })
    graph.rename(c, name)
  }
  for (const item of parsed.promotes) {
    const offered = offer.promotions.get(norm(item.name))
    if (!offered || graph.resolve(item.name)) continue
    const need = PARENT_LEVEL[item.level]
    let parent: Concept | undefined
    if (need && item.parent !== null) {
      parent = at(item.parent) ?? graph.resolve(item.parent)
      // A new topic may be named for a concept; a detail's parent must be an existing concept.
      if (!parent && need === 'topic' && conceptName(item.parent)) parent = graph.upsert(item.parent, 'topic')
      if (!parent || parent.level !== need) continue
    } else if (item.level === 'detail') continue
    const c = graph.upsert(item.name, item.level)
    if (parent) graph.reparent(c, parent)
    changes.push({ kind: 'promote', name: c.name, level: item.level, parent: parent ? ref(parent) : null, questions: offered.questions })
    offer.promotions.delete(offered.key)
  }
  for (const id of parsed.unrelate) {
    const r = offer.relations.has(id) ? graph.relation(id) : undefined
    const from = r && at(r.from),
      to = r && at(r.to)
    if (!r || r.invalidatedAt || !from || !to) continue
    changes.push({ kind: 'unrelate', relation: r.id, from: ref(from), to: ref(to), type: r.type })
  }
  return changes
}

const RECALL_RELATIVE_FLOOR = 0.5
export type RecallParams = {
  profile: string
  scope: 'project' | 'workspace'
  projectId: string
  workspaceId: string
  questionId: string
  text: string
  budgetChars: number
}
export type RecallResult = { context: unknown[]; references: Reference[] }
/**
 * The prompt item injected for one recalled record; undefined when the record is gone or is a
 * question with neither a completed turn nor a memo.
 */
export function memoryItem(
  store: PersonalStore,
  kind: 'concept' | 'question',
  id: string,
  profile: string
): { item: Record<string, unknown>; name: string } | undefined {
  try {
    if (kind === 'concept') {
      const c = store.record<Concept>('concept', id, profile)
      return {
        name: c.name,
        item: {
          concept: c.name,
          ...(c.aliases.length ? { aliases: c.aliases } : {}),
          ...(c.definition ? { definition: c.definition } : {})
        }
      }
    }
    const q = store.record<Question>('question', id, profile)
    const done = q.turns.filter((t) => t.status === 'completed')
    const last = done[done.length - 1]
    if (!last && !q.memo) return undefined
    const name = questionHeading(q)
    return {
      name,
      item: {
        pastQuestion: name,
        ...(last ? { question: last.sent.slice(0, 300), answer: stripViz(last.answer).slice(0, 900) } : {}),
        ...(q.memo ? { memo: q.memo.slice(0, 600) } : {})
      }
    }
  } catch {
    return undefined
  }
}
/**
 * Knowledge injected into an answer: BM25 hits over the project or workspace, within
 * `budgetChars`. Nothing when the text has no searchable signal.
 */
export function recallMemory(store: PersonalStore, p: RecallParams): RecallResult {
  const context: unknown[] = []
  const references: Reference[] = []
  const text = p.text.trim()
  if (text.length < 2 || p.budgetChars <= 0) return { context, references }
  const hits = store
    .search(p.profile, text.slice(0, 2000), {
      ...(p.scope === 'project' ? { projectId: p.projectId } : { workspaceId: p.workspaceId }),
      kinds: ['concept', 'question'],
      limit: 21
    })
    .filter((hit) => hit.id !== p.questionId)
  // Common words ("어떻게", "정리") match many records weakly; keep hits close to the best match.
  const floor = (hits[0]?.score ?? 0) * RECALL_RELATIVE_FLOOR
  let used = 0
  for (const hit of hits) {
    if (hit.score < floor) break
    const found = memoryItem(store, hit.kind, hit.id, p.profile)
    if (!found) continue
    const size = JSON.stringify(found.item).length
    if (used + size > p.budgetChars) continue
    used += size
    context.push(found.item)
    references.push({ kind: hit.kind, id: hit.id, name: found.name })
  }
  return { context, references }
}
