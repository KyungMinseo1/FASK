import type {
  Habit,
  Concept,
  ConceptLevel,
  PdfRef,
  Project,
  Question,
  RelationType,
  Snapshot,
  TextAttachment
} from '../preload/personal'
import { createHash } from 'node:crypto'
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { validCard } from '../shared/avatar'
import { t as tr } from '../shared/i18n'
import { PDF_PREFIX, pdfDataBytes, validPdf } from '../shared/pdf'
import { mergeLegacyQuestions, questionImages, type LegacyQuestion } from '../shared/questions'
import { VIZ_KEY, validVizState } from '../shared/viz-source'
import { normalizeName } from './knowledge-search'
import { backupHabits } from './habits'
import type { PersonalStore } from './personal-store'

export type BackupData = Pick<Snapshot, 'workspaces' | 'projects' | 'concepts' | 'relations' | 'questions'>

export interface Backup {
  version: 4 | 5
  /** Profile id of the PC that made the backup; null for v1~3. */
  owner: string | null
  snapshot: BackupData
  images: Record<string, string>
  /** PDF id → data URL. */
  pdfs: Record<string, string>
  habits: Habit[]
}

/** Writes a backup with images and PDFs streamed one at a time; v5 only when it holds a PDF, so older FASK refuses it instead of dropping the PDFs. Output equals JSON.stringify of the whole backup. */
export function writeBackupFile(path: string, store: PersonalStore): void {
  const questions = store.list<Question>('question').sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const refs = new Map<string, PdfRef>()
  for (const q of questions) for (const t of q.turns) if (t.pdf && !refs.has(t.pdf.id)) refs.set(t.pdf.id, t.pdf)
  const broken = [...refs.values()].filter((ref) => store.loadPdf(ref).state !== 'ok').map((ref) => ref.name)
  if (broken.length)
    throw new Error(tr('손상되었거나 없는 PDF가 있어 백업하지 못했습니다: {{names}}', { names: broken.join(', ') }))
  const head = JSON.stringify({
    version: refs.size ? 5 : 4,
    owner: store.active,
    snapshot: {
      workspaces: store.list('workspace'),
      projects: store.list('project'),
      concepts: store.list('concept'),
      relations: store.list('relation'),
      questions
    }
  })
  const tmp = `${path}.tmp`
  const fd = openSync(tmp, 'w')
  let done = false
  try {
    // writeFileSync on an fd loops until every byte is written; a bare writeSync may stop short.
    writeFileSync(fd, `${head.slice(0, -1)},"images":{`)
    let first = true
    for (const id of new Set(questions.flatMap(questionImages))) {
      writeFileSync(fd, `${first ? '' : ','}${JSON.stringify(id)}:${JSON.stringify(store.image(id))}`)
      first = false
    }
    writeFileSync(fd, '},"pdfs":{')
    first = true
    for (const ref of refs.values()) {
      // Loaded again one at a time, so only one PDF is held in memory.
      const loaded = store.loadPdf(ref)
      if (loaded.state !== 'ok')
        throw new Error(tr('손상되었거나 없는 PDF가 있어 백업하지 못했습니다: {{names}}', { names: ref.name }))
      writeFileSync(fd, `${first ? '' : ','}${JSON.stringify(ref.id)}:${JSON.stringify(loaded.data)}`)
      first = false
    }
    // Superseded habits too, so `replaces` chains survive a restore.
    writeFileSync(fd, `},"habits":${JSON.stringify(store.list<Habit>('habit'))}}`)
    closeSync(fd)
    renameSync(tmp, path)
    done = true
  } finally {
    if (!done) {
      try {
        closeSync(fd)
      } catch {
        /* Already closed before a failed rename. */
      }
      rmSync(tmp, { force: true })
    }
  }
}
const STATUSES = ['saved', 'running', 'completed', 'failed', 'cancelled']
const COMPLEXITIES = ['simple', 'complex', 'unknown']
export const CONCEPT_LEVELS: readonly ConceptLevel[] = ['topic', 'concept', 'detail']
/** The only level a concept's parent may have; topics have no parent. */
export const PARENT_LEVEL: Record<ConceptLevel, ConceptLevel | null> = {
  topic: null,
  concept: 'topic',
  detail: 'concept'
}
/** The only level a concept's children may have; details have no children. */
export const CHILD_LEVEL: Record<ConceptLevel, ConceptLevel | null> = {
  topic: 'concept',
  concept: 'detail',
  detail: null
}
/**
 * Maps the legacy 'domain' level to 'topic', then restores the 3-level invariant (a parent is
 * exactly one level up). Each tree is walked from its root, roots in input order, so a parent's
 * level is final before its children are checked. A child at the wrong level takes the level
 * below its parent when every one of its own children would still be exactly one level below it
 * (always true for a leaf); otherwise, or under a detail, it is detached and becomes a root.
 * Concepts with a missing parent or on a cycle are detached too. Mutates `concepts` in place and
 * returns the ones that changed.
 */
export function repairHierarchy(concepts: Concept[]): Concept[] {
  const changed = new Set<Concept>()
  for (const c of concepts)
    // Schema 3 and older backups had a fourth level, 'domain', above topic.
    if ((c.level as string) === 'domain') {
      c.level = 'topic'
      changed.add(c)
    }
  const byId = new Map(concepts.map((c) => [c.id, c]))
  const children = new Map<string, Concept[]>()
  for (const c of concepts)
    if (c.parentId && byId.has(c.parentId)) {
      const siblings = children.get(c.parentId)
      if (siblings) siblings.push(c)
      else children.set(c.parentId, [c])
    }
  const visited = new Set<string>()
  const walk = (root: Concept): void => {
    visited.add(root.id)
    const queue = [root]
    for (let i = 0; i < queue.length; i++) {
      const parent = queue[i]
      for (const child of children.get(parent.id) ?? []) {
        if (visited.has(child.id) || child.parentId !== parent.id) continue
        visited.add(child.id)
        const need = CHILD_LEVEL[parent.level]
        if (child.level !== need) {
          const grand = need ? CHILD_LEVEL[need] : null
          if (need && (children.get(child.id) ?? []).every((k) => k.level === grand))
            child.level = need
          else child.parentId = null
          changed.add(child)
        }
        queue.push(child)
      }
    }
  }
  const detach = (c: Concept): void => {
    c.parentId = null
    changed.add(c)
  }
  for (const c of concepts)
    if (!c.parentId || !byId.has(c.parentId)) {
      if (c.parentId) detach(c)
      walk(c)
    }
  for (const c of concepts)
    if (!visited.has(c.id)) {
      detach(c)
      walk(c)
    }
  return [...changed]
}
export const RELATION_TYPES: readonly RelationType[] = [
  'prerequisite',
  'part',
  'uses',
  'contrast',
  'example'
]

/** A concept as stored before schema 3 / backup v3: owned by a project, without aliases or level. */
export interface LegacyConcept {
  id: string
  projectId: string
  name: string
  parentId: string | null
  manual?: boolean
}

/**
 * Moves project concepts into their project's workspace. Exact-name duplicates within a workspace
 * merge into the first one; question links follow the merge. Existing questions count as already
 * extracted, so upgrading never triggers extraction of old data.
 */
export function upgradeConcepts(
  projects: Pick<Project, 'id' | 'workspaceId'>[],
  legacy: LegacyConcept[],
  questions: Question[]
): { concepts: Concept[]; questions: Question[] } {
  const workspaceOf = new Map(projects.map((p) => [p.id, p.workspaceId]))
  const byName = new Map<string, Concept>()
  const target = new Map<string, string>()
  const concepts: Concept[] = []
  for (const c of legacy) {
    const workspaceId = workspaceOf.get(c.projectId)
    if (!workspaceId) continue
    const key = `${workspaceId}\u0000${normalizeName(c.name)}`
    const keeper = byName.get(key)
    if (keeper) {
      target.set(c.id, keeper.id)
      keeper.manual ||= c.manual === true
      keeper.parentId ??= c.parentId
      continue
    }
    const next: Concept = {
      id: c.id,
      workspaceId,
      name: c.name,
      parentId: c.parentId ?? null,
      manual: c.manual === true,
      aliases: [],
      definition: '',
      level: 'concept'
    }
    byName.set(key, next)
    target.set(c.id, c.id)
    concepts.push(next)
  }
  const byId = new Map(concepts.map((c) => [c.id, c]))
  for (const c of concepts) {
    const parent = c.parentId ? target.get(c.parentId) : undefined
    c.parentId =
      parent && parent !== c.id && byId.get(parent)?.workspaceId === c.workspaceId ? parent : null
  }
  // Merging can join two trees into a cycle; the concept that closes it loses its parent.
  for (const c of concepts) {
    const seen = new Set([c.id])
    let next = c.parentId
    while (next) {
      if (next === c.id) {
        c.parentId = null
        break
      }
      if (seen.has(next)) break
      seen.add(next)
      next = byId.get(next)?.parentId ?? null
    }
  }
  return {
    concepts,
    questions: questions.map((q) => {
      const workspaceId = workspaceOf.get(q.projectId)
      const conceptIds = [
        ...new Set(
          q.conceptIds
            .map((id) => target.get(id))
            .filter((id): id is string => !!id && byId.get(id)?.workspaceId === workspaceId)
        )
      ]
      // Legacy links are re-keyed above: their roles/sources (and a tidy stay mark) are not kept.
      const next: Question = { ...q, conceptIds, conceptTurns: {}, extractedTurns: q.turns.length }
      delete next.conceptRoles
      delete next.conceptSources
      delete next.tidyStay
      return next
    })
  }
}

/**
 * Validates a v1~v5 backup and returns v4, or v5 when it holds PDFs (v1 conversations merge into one
 * question). Settings in older backups are ignored. Concept levels and parents are repaired to the
 * 3-level hierarchy (see repairHierarchy).
 */
export function validateBackup(input: unknown): Backup {
  const fail = (): never => {
    throw new Error('백업 형식이나 프로젝트 참조가 잘못되었습니다.')
  }
  if (!input || typeof input !== 'object') fail()
  const value = input as {
    version: unknown
    owner?: unknown
    snapshot: BackupData
    images: Record<string, string>
    pdfs?: Record<string, string>
    habits?: unknown
  }
  if (
    (value.version !== 1 &&
      value.version !== 2 &&
      value.version !== 3 &&
      value.version !== 4 &&
      value.version !== 5) ||
    !value.snapshot ||
    typeof value.snapshot !== 'object' ||
    !value.images ||
    typeof value.images !== 'object' ||
    (value.pdfs !== undefined && (!value.pdfs || typeof value.pdfs !== 'object' || Array.isArray(value.pdfs)))
  )
    fail()
  const pdfs = value.pdfs ?? {}
  const owner = (value.version as number) >= 4 ? value.owner : null
  if (owner !== null && typeof owner !== 'string') fail()
  const { snapshot: s } = value
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => typeof x === 'string')
  const badDocuments = (documents: unknown): boolean =>
    !Array.isArray(documents) ||
    documents.length > 5 ||
    documents.some(
      (d: TextAttachment) =>
        !d ||
        typeof d.name !== 'string' ||
        typeof d.text !== 'string' ||
        d.name.length > 255 ||
        d.text.length > 50000
    )
  const badImage = (attachment: unknown): boolean =>
    attachment !== null &&
    (typeof attachment !== 'string' ||
      typeof value.images[attachment] !== 'string' ||
      !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(value.images[attachment]))
  // Each distinct PDF is hashed once.
  const pdfHashOk = new Map<string, boolean>()
  const badPdf = (pdf: unknown): boolean => {
    if (pdf === undefined) return false
    if (!pdf || typeof pdf !== 'object') return true
    const { name, id, size } = pdf as Record<string, unknown>
    if (typeof name !== 'string' || typeof id !== 'string') return true
    const data = pdfs[id]
    if (typeof data !== 'string' || !validPdf({ name, data }) || size !== pdfDataBytes(data)) return true
    let ok = pdfHashOk.get(id)
    if (ok === undefined) {
      const hash = createHash('sha256').update(Buffer.from(data.slice(PDF_PREFIX.length), 'base64')).digest('hex')
      ok = `${hash}.pdf` === id
      pdfHashOk.set(id, ok)
    }
    return !ok
  }
  const CARRY_REASONS = ['size', 'missing', 'invalid', 'route', 'off']
  const badCarry = (carry: unknown): boolean => {
    if (carry === undefined) return false
    if (!carry || typeof carry !== 'object') return true
    const c = carry as Record<string, unknown>
    if (typeof c.name !== 'string' || c.name.length > 255) return true
    return c.sent === true ? false : c.sent !== false || !CARRY_REASONS.includes(c.reason as string)
  }
  // conceptRoles/conceptSources: optional plain object keyed by linked concept ids.
  const badLinkMap = (map: unknown, conceptIds: string[], values: readonly string[]): boolean =>
    map !== undefined &&
    (!map ||
      typeof map !== 'object' ||
      Array.isArray(map) ||
      Object.entries(map).some(([id, v]) => !conceptIds.includes(id) || !values.includes(v as string)))
  if (value.version === 1) {
    if (!Array.isArray(s.questions)) fail()
    const legacy = s.questions as unknown as LegacyQuestion[]
    for (const q of legacy) {
      if (!q || typeof q !== 'object') fail()
      if (q.documents !== undefined && badDocuments(q.documents)) fail()
      for (const key of [
        'id',
        'projectId',
        'conversationId',
        'createdAt',
        'raw',
        'refined',
        'sent',
        'answer',
        'model',
        'actualModel',
        'memo',
        'error',
        'routingReason'
      ] as const)
        if (typeof q[key] !== 'string') fail()
      if (
        !Number.isFinite(Date.parse(q.createdAt)) ||
        typeof q.important !== 'boolean' ||
        !STATUSES.includes(q.status) ||
        !COMPLEXITIES.includes(q.complexity) ||
        badImage(q.attachment) ||
        !strings(q.conceptIds) ||
        !strings(q.suggestions)
      )
        fail()
    }
    s.questions = mergeLegacyQuestions(legacy)
  }
  for (const array of [s.workspaces, s.projects, s.concepts, s.questions])
    if (!Array.isArray(array)) fail()
  const ids = new Set<string>()
  for (const item of [...s.workspaces, ...s.projects, ...s.concepts, ...s.questions]) {
    if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)) fail()
    ids.add(item.id)
  }
  for (const w of s.workspaces)
    if (typeof w.name !== 'string' || (w.tidyCandidates !== undefined && !strings(w.tidyCandidates))) fail()
  for (const p of s.projects)
    if (typeof p.name !== 'string' || !s.workspaces.some((w) => w.id === p.workspaceId)) fail()
  const projectWorkspace = new Map(s.projects.map((p) => [p.id, p.workspaceId]))
  for (const q of s.questions)
    if (!q || !projectWorkspace.has(q.projectId) || !strings(q.conceptIds) || !Array.isArray(q.turns))
      fail()
  if ((value.version as number) < 3) {
    // v1/v2 concepts belong to a project; checked as such, then moved into the workspace.
    const legacy = s.concepts as unknown as LegacyConcept[]
    const byLegacy = new Map(legacy.map((c) => [c.id, c]))
    for (const c of legacy) {
      if (typeof c.name !== 'string' || !projectWorkspace.has(c.projectId)) fail()
      const seen = new Set([c.id])
      let next = c.parentId
      while (next) {
        const parent = byLegacy.get(next)
        if (!parent) return fail()
        if (parent.projectId !== c.projectId || seen.has(next)) fail()
        seen.add(next)
        next = parent.parentId
      }
    }
    for (const q of s.questions)
      for (const id of q.conceptIds) if (byLegacy.get(id)?.projectId !== q.projectId) fail()
    const upgraded = upgradeConcepts(s.projects, legacy, s.questions)
    s.concepts = upgraded.concepts
    s.questions = upgraded.questions
    s.relations = []
  }
  if (!Array.isArray(s.relations)) fail()
  const byConcept = new Map(s.concepts.map((c) => [c.id, c]))
  for (const c of s.concepts) {
    if (
      typeof c.name !== 'string' ||
      !s.workspaces.some((w) => w.id === c.workspaceId) ||
      typeof c.manual !== 'boolean' ||
      !strings(c.aliases) ||
      typeof c.definition !== 'string' ||
      (!CONCEPT_LEVELS.includes(c.level) && (c.level as string) !== 'domain') ||
      (c.tidiedCount !== undefined && (!Number.isInteger(c.tidiedCount) || c.tidiedCount < 0)) ||
      (c.tidyReviewed !== undefined && typeof c.tidyReviewed !== 'string') ||
      (c.tidyPairs !== undefined && !strings(c.tidyPairs)) ||
      (c.tidyKept !== undefined && typeof c.tidyKept !== 'string') ||
      (c.tidyNamed !== undefined && typeof c.tidyNamed !== 'string')
    )
      fail()
    const seen = new Set([c.id])
    let next = c.parentId
    while (next) {
      const parent = byConcept.get(next)
      if (!parent) return fail()
      if (parent.workspaceId !== c.workspaceId || seen.has(next)) fail()
      seen.add(next)
      next = parent.parentId
    }
  }
  repairHierarchy(s.concepts)
  const byQuestion = new Map<string, Question>()
  for (const q of s.questions) {
    byQuestion.set(q.id, q)
    if (
      q.title !== undefined &&
      (typeof q.title !== 'string' || !q.title.trim() || q.title.length > 200)
    )
      fail()
    if (
      !strings(q.suggestions) ||
      typeof q.memo !== 'string' ||
      typeof q.important !== 'boolean' ||
      typeof q.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(q.createdAt)) ||
      !q.turns.length ||
      !Number.isInteger(q.extractedTurns) ||
      q.extractedTurns < 0 ||
      q.extractedTurns > q.turns.length ||
      (q.deferredTurns !== undefined &&
        !(
          Array.isArray(q.deferredTurns) &&
          q.deferredTurns.every((d) => d && typeof d.turnId === 'string' && typeof d.peer === 'string')
        )) ||
      (q.habitTurns !== undefined &&
        (!Number.isInteger(q.habitTurns) || q.habitTurns < 0 || q.habitTurns > q.turns.length)) ||
      !q.conceptTurns ||
      typeof q.conceptTurns !== 'object' ||
      Array.isArray(q.conceptTurns) ||
      badLinkMap(q.conceptRoles, q.conceptIds, ['focus', 'support']) ||
      badLinkMap(q.conceptSources, q.conceptIds, ['user', 'model']) ||
      (q.tidyStay !== undefined && typeof q.tidyStay !== 'string')
    )
      fail()
    const workspaceId = projectWorkspace.get(q.projectId)
    for (const id of q.conceptIds) if (byConcept.get(id)?.workspaceId !== workspaceId) fail()
    const turnIds = new Set<string>()
    for (const t of q.turns) {
      if (!t || typeof t.id !== 'string' || turnIds.has(t.id)) fail()
      turnIds.add(t.id)
      for (const key of [
        'createdAt',
        'raw',
        'refined',
        'sent',
        'answer',
        'model',
        'actualModel',
        'error',
        'routingReason'
      ] as const)
        if (typeof t[key] !== 'string') fail()
      if (
        !Number.isInteger(t.revision) ||
        t.revision < 0 ||
        !STATUSES.includes(t.status) ||
        !COMPLEXITIES.includes(t.complexity) ||
        badDocuments(t.documents) ||
        badImage(t.attachment) ||
        badPdf(t.pdf) ||
        badCarry(t.pdfCarry) ||
        (t.carryPdf !== undefined && typeof t.carryPdf !== 'boolean')
      )
        fail()
      if (
        t.author !== undefined &&
        !(
          validCard(t.author) &&
          typeof t.author.profileId === 'string' &&
          typeof t.author.device === 'string' &&
          (t.author.mobile === undefined || typeof t.author.mobile === 'boolean') &&
          (t.author.peer === undefined || typeof t.author.peer === 'string')
        )
      )
        fail()
      if (
        t.references !== undefined &&
        (!Array.isArray(t.references) ||
          t.references.some(
            (r) =>
              !r ||
              (r.kind !== 'concept' && r.kind !== 'question') ||
              typeof r.id !== 'string' ||
              typeof r.name !== 'string'
          ))
      )
        fail()
      if (
        t.vizState !== undefined &&
        (!t.vizState ||
          typeof t.vizState !== 'object' ||
          Array.isArray(t.vizState) ||
          !Object.entries(t.vizState).every(([key, state]) => VIZ_KEY.test(key) && validVizState(state)))
      )
        fail()
    }
    for (const [id, turns] of Object.entries(q.conceptTurns))
      if (!q.conceptIds.includes(id) || !strings(turns) || turns.some((t) => !turnIds.has(t)))
        fail()
  }
  const relationIds = new Set<string>()
  for (const r of s.relations) {
    if (!r || typeof r.id !== 'string' || !r.id || ids.has(r.id) || relationIds.has(r.id)) fail()
    relationIds.add(r.id)
    const from = byConcept.get(r.from)
    const to = byConcept.get(r.to)
    const source = r.questionId === null ? undefined : byQuestion.get(r.questionId)
    if (
      !from ||
      !to ||
      r.from === r.to ||
      from.workspaceId !== r.workspaceId ||
      to.workspaceId !== r.workspaceId ||
      !RELATION_TYPES.includes(r.type) ||
      (r.questionId !== null && !source) ||
      !strings(r.turnIds) ||
      r.turnIds.some((t) => !source?.turns.some((turn) => turn.id === t)) ||
      typeof r.confidence !== 'number' ||
      !(r.confidence >= 0 && r.confidence <= 1) ||
      typeof r.approved !== 'boolean' ||
      typeof r.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(r.createdAt)) ||
      (r.invalidatedAt !== null &&
        (typeof r.invalidatedAt !== 'string' || !Number.isFinite(Date.parse(r.invalidatedAt)))) ||
      (r.evidence !== undefined && typeof r.evidence !== 'string') ||
      (r.tidyKept !== undefined && typeof r.tidyKept !== 'boolean')
    )
      fail()
  }
  // Every version is v3-shaped by now; v1/v2 backups have no habits.
  const habits =
    backupHabits(value.habits, new Set(s.projects.map((p) => p.id)), s.questions, owner as string | null) ?? fail()
  // Deferred extraction belongs to the source PC's links; restored copies get new ids.
  const questions = s.questions.map((q) => {
    const copy = { ...q }
    delete copy.deferredTurns
    return copy
  })
  return {
    version: Object.keys(pdfs).length ? 5 : 4,
    owner: owner as string | null,
    snapshot: { workspaces: s.workspaces, projects: s.projects, concepts: s.concepts, relations: s.relations, questions },
    images: value.images,
    pdfs,
    habits
  }
}
