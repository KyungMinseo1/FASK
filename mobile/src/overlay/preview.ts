// Test-build overlay preview: an in-memory hub so the native panel can be exercised without a PC.
// Project IDs match OverlayPlugin.PREVIEW_PROJECTS.
import type { Question, Snapshot, StreamEvent, Turn, TurnState } from '@desktop/preload/personal'
import type { HubClient } from '../hub'
import type { Bootstrap } from './bridge'
import { t } from '@desktop/shared/i18n'
import { defaultAvatar } from '@desktop/shared/avatar'

const ANSWER = (): string =>
  t(
    '미리보기 답변입니다. 실제 연결에서는 PC의 FASK가 선택한 영역과 필기를 함께 보고 답변합니다.\n\n- 질문을 보내면 이렇게 답변이 스트리밍됩니다.\n- 이어서 질문하면 같은 대화에 기록됩니다.'
  )

export function createPreviewClient(boot: Bootstrap): HubClient {
  const data: Snapshot = {
    profile: { id: boot.profileId, name: t('미리보기'), avatar: defaultAvatar(boot.profileId) },
    device: 'demo-pc',
    workspaces: [
      { id: 'preview-w1', profileId: boot.profileId, name: t('2학기') },
      { id: 'preview-w2', profileId: boot.profileId, name: t('개인') }
    ],
    projects: [
      { id: 'preview-1', workspaceId: 'preview-w1', name: t('자료구조'), description: '' },
      { id: 'preview-2', workspaceId: 'preview-w1', name: t('운영체제'), description: '' },
      { id: 'preview-3', workspaceId: 'preview-w2', name: t('선형대수 스터디'), description: '' }
    ],
    concepts: [],
    relations: [],
    questions: [],
    settings: {
      endpoint: 'preview',
      hasKey: true,
      model: 'preview-model',
      fastModel: 'preview-model',
      deepModel: 'preview-model',
      models: ['preview-model'],
      routing: 'manual',
      refine: false,
      organize: false,
      memoryScope: 'project',
      memoryTokens: 1500,
      extractDelaySec: 120,
      organizeModel: '',
      promptLanguage: 'ko',
      retention: 'balanced',
      autoTitle: false,
      answerHabits: false,
      answerVisuals: false,
      regions: [],
      jevProvider: 'typesafe',
      hasJevKey: false,
      jevRouting: false,
      jevPreviewSec: 1,
      jevRecall: false
    },
    storageBytes: 0
  }
  const streams = new Set<(e: StreamEvent) => void>()
  const changes = new Set<() => void>()
  const changed = (): void => changes.forEach((cb) => cb())
  let seq = 0
  const id = (prefix: string): string => `${prefix}-${++seq}-${Date.now().toString(36)}`

  return {
    snapshot: async () => structuredClone(data),
    create: async (_kind, name, parentId) => {
      const conceptId = id('concept')
      data.concepts.push({
        id: conceptId,
        workspaceId: data.projects.find((p) => p.id === parentId)?.workspaceId ?? '',
        name,
        parentId: null,
        manual: true,
        aliases: [],
        definition: '',
        level: 'concept'
      })
      changed()
      return conceptId
    },
    rename: async () => {},
    remove: async () => {},
    moveQuestion: async (questionId, projectId) => {
      const q = data.questions.find((x) => x.id === questionId)
      const workspace = (pid: string): string | undefined => data.projects.find((p) => p.id === pid)?.workspaceId
      if (q && workspace(q.projectId) === workspace(projectId)) q.projectId = projectId
      else if (q) {
        Object.assign(q, { projectId, conceptIds: [], conceptTurns: {}, suggestions: [] })
        delete q.conceptRoles
        delete q.conceptSources
        delete q.tidyStay
      }
      changed()
    },
    updateQuestion: async (questionId, patch) => {
      const q = data.questions.find((x) => x.id === questionId)
      if (q) {
        Object.assign(q, patch)
        // The preview has no concepts; dropped links still lose their role/source entries.
        const keep = (map?: Record<string, string>): void => {
          for (const key of Object.keys(map ?? {})) if (!q.conceptIds.includes(key)) delete map![key]
        }
        keep(q.conceptRoles)
        keep(q.conceptSources)
      }
      changed()
    },
    editConcept: async () => {},
    mergeConcept: async () => {},
    editConceptInfo: async () => {},
    setRelation: async () => {},
    focusQuestion: async () => {},
    tidyPlan: async () => ({ candidates: 0, retag: 0, estimatedTokens: 0, items: [] }),
    tidyStart: async () => ({
      id: 'preview-tidy',
      state: 'ready',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      progress: { done: 0, total: 0 },
      proposal: { id: 'preview-tidy', changes: [], retag: 0 },
      error: ''
    }),
    tidyStatus: async () => ({ access: 'owner', job: null, lastApplied: null }),
    tidyClear: async () => {},
    tidyManagerRequest: async () => {},
    tidyApply: async () => ({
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
    }),
    ask: async (input) => {
      let q: Question | undefined = input.questionId
        ? data.questions.find((x) => x.id === input.questionId)
        : undefined
      if (!q) {
        q = {
          id: id('question'),
          projectId: input.projectId,
          createdAt: new Date().toISOString(),
          title: input.raw.slice(0, 40),
          turns: [],
          conceptIds: [],
          conceptTurns: {},
          extractedTurns: 0,
          suggestions: [],
          memo: '',
          important: false
        }
        data.questions.unshift(q)
      }
      const turn: Turn = {
        id: id('turn'),
        createdAt: new Date().toISOString(),
        raw: input.raw,
        refined: input.refined ?? '',
        sent: input.refined || input.raw,
        answer: '',
        model: input.model,
        actualModel: input.model,
        status: input.saveOnly ? 'saved' : 'running',
        complexity: 'unknown',
        routingReason: '',
        attachment: null,
        documents: input.documents ?? [],
        error: '',
        revision: 0
      }
      q.turns.push(turn)
      const questionId = q.id
      if (!input.saveOnly) {
        const chunks = ANSWER().match(/[^]{1,12}/g) ?? []
        chunks.forEach((delta, i) =>
          setTimeout(() => {
            turn.answer += delta
            turn.revision++
            const base = { requestId: input.requestId, questionId, turnId: turn.id }
            streams.forEach((cb) => cb({ ...base, revision: turn.revision, delta }))
            if (i === chunks.length - 1) {
              turn.status = 'completed'
              turn.revision++
              streams.forEach((cb) => cb({ ...base, revision: turn.revision, done: true }))
              changed()
            }
          }, 300 + i * 60)
        )
      }
      changed()
      return { questionId, turnId: turn.id }
    },
    cancel: async () => {},
    turnState: async (questionId, turnId): Promise<TurnState> => {
      const turn = data.questions.find((q) => q.id === questionId)?.turns.find((x) => x.id === turnId)
      if (!turn) throw new Error(t('질문을 찾을 수 없습니다.'))
      return {
        answer: turn.answer,
        revision: turn.revision,
        status: turn.status,
        error: turn.error,
        actualModel: turn.actualModel
      }
    },
    refine: async (raw) => t('{{text}} (미리보기에서 다듬은 질문)', { text: raw.trim() }),
    attachment: async () => null,
    clearAttachment: async () => {},
    saveVizState: async (_q, _t, _k, c) => ('state' in c ? c.state : { gen: c.reset.from + 1 }),
    exportArchive: async () => {
      throw new Error(t('데모에서는 내보낼 수 없습니다.'))
    },
    habits: async () => ({ enabled: false, habits: [], projects: [], overrideCandidates: {}, promoteAt: 3 }),
    decideHabit: async () => {},
    onStream: (cb) => {
      streams.add(cb)
      return () => streams.delete(cb)
    },
    onChanged: (cb) => {
      changes.add(cb)
      return () => changes.delete(cb)
    },
    address: () => 'preview',
    reconnect: () => {},
    close: () => {
      streams.clear()
      changes.clear()
    }
  }
}
