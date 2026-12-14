import { contextBridge, ipcRenderer } from 'electron'
import type { CaptureRegionSaved, CaptureSetupRequired, ComposerFilesState, PersonalApi, StreamEvent } from './personal'

let pendingCaptureSetup: CaptureSetupRequired | null = null
const captureSetupSubscribers = new Set<(issue: CaptureSetupRequired) => void>()
const deliverCaptureSetup = (): void => {
  if (!pendingCaptureSetup || captureSetupSubscribers.size === 0) return
  const issue = pendingCaptureSetup
  pendingCaptureSetup = null
  for (const subscriber of captureSetupSubscribers) subscriber(issue)
}

const fask: PersonalApi = {
  activateProject: (id) => ipcRenderer.invoke('personal:active-project', id),
  rename: (kind, id, name) => ipcRenderer.invoke('personal:rename', kind, id, name),
  remove: (kind, id) => ipcRenderer.invoke('personal:remove', kind, id),
  clearRecent: (id) => ipcRenderer.invoke('personal:clear-recent', id),
  continueQuestion: (id, questionId) => ipcRenderer.invoke('personal:continue-question', id, questionId),
  editOverlayRegion: () => ipcRenderer.invoke('personal:edit-overlay-region'),
  overlayRegions: (drawing, regions, panelOpen) =>
    ipcRenderer.invoke('personal:overlay-regions', drawing, regions, panelOpen),
  shortcutInfo: () => ipcRenderer.invoke('personal:shortcut-info'),
  onTogglePanel: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('personal:toggle-panel', listener)
    return () => {
      ipcRenderer.removeListener('personal:toggle-panel', listener)
    }
  },
  onOutsideClick: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('personal:outside-click', listener)
    return () => {
      ipcRenderer.removeListener('personal:outside-click', listener)
    }
  },
  snapshot: () => ipcRenderer.invoke('personal:snapshot'),
  create: (kind, name, parent) => ipcRenderer.invoke('personal:create', kind, name, parent),
  profileUpdate: (patch) => ipcRenderer.invoke('personal:profile-update', patch),
  usage: () => ipcRenderer.invoke('personal:usage'),
  lockState: () => ipcRenderer.invoke('personal:lock-state'),
  unlock: (pin) => ipcRenderer.invoke('personal:unlock', pin),
  lock: () => ipcRenderer.invoke('personal:lock'),
  setPin: (current, next) => ipcRenderer.invoke('personal:pin-set', current, next),
  removePin: (current) => ipcRenderer.invoke('personal:pin-remove', current),
  resetPin: () => ipcRenderer.invoke('personal:pin-reset'),
  profileMergeInfo: () => ipcRenderer.invoke('personal:profile-merge-info'),
  profileMerge: () => ipcRenderer.invoke('personal:profile-merge'),
  peerGrantShare: (id, workspaceIds) => ipcRenderer.invoke('personal:peer-grant-share', id, workspaceIds),
  peerShareNotice: () => ipcRenderer.invoke('personal:peer-share-notice'),
  ackPeerShareNotice: () => ipcRenderer.invoke('personal:peer-share-notice-ack'),
  pendingPurges: () => ipcRenderer.invoke('personal:purge-pending'),
  ackPurge: (id) => ipcRenderer.invoke('personal:purge-ack', id),
  updateState: () => ipcRenderer.invoke('personal:update-state'),
  installUpdate: () => ipcRenderer.invoke('personal:update-install'),
  saveSettings: (settings, key, jevKey) => ipcRenderer.invoke('personal:save-settings', settings, key, jevKey),
  jevTest: (provider, key) => ipcRenderer.invoke('personal:jev-test', provider, key),
  models: (endpoint, key) => ipcRenderer.invoke('personal:models', endpoint, key),
  routePreview: (text, hasImage) => ipcRenderer.invoke('personal:route-preview', text, hasImage),
  updateQuestion: (id, patch) => ipcRenderer.invoke('personal:update-question', id, patch),
  moveQuestion: (id, projectId) => ipcRenderer.invoke('personal:move-question', id, projectId),
  editConcept: (id, name, parent) => ipcRenderer.invoke('personal:edit-concept', id, name, parent),
  editConceptInfo: (id, info) => ipcRenderer.invoke('personal:edit-concept-info', id, info),
  mergeConcept: (source, target) => ipcRenderer.invoke('personal:merge-concept', source, target),
  setRelation: (id, action) => ipcRenderer.invoke('personal:set-relation', id, action),
  focusQuestion: (id) => ipcRenderer.invoke('personal:focus-question', id),
  tidyPlan: (workspaceId) => ipcRenderer.invoke('personal:tidy-plan', workspaceId),
  tidyStart: (workspaceId) => ipcRenderer.invoke('personal:tidy-start', workspaceId),
  tidyStatus: (workspaceId) => ipcRenderer.invoke('personal:tidy-status', workspaceId),
  tidyClear: (workspaceId, jobId) => ipcRenderer.invoke('personal:tidy-clear', workspaceId, jobId),
  tidyManagerRequest: (workspaceId) => ipcRenderer.invoke('personal:tidy-manager-request', workspaceId),
  tidyApply: (workspaceId, proposalId, accepted, dismissed) =>
    ipcRenderer.invoke('personal:tidy-apply', workspaceId, proposalId, accepted, dismissed),
  ask: (input) => ipcRenderer.invoke('personal:ask', input),
  cancel: (id) => ipcRenderer.invoke('personal:cancel', id),
  turnState: (questionId, turnId) =>
    ipcRenderer.invoke('personal:turn-state', questionId, turnId),
  refine: (raw, image) => ipcRenderer.invoke('personal:refine', raw, image),
  attachment: (id) => ipcRenderer.invoke('personal:attachment', id),
  clearAttachment: (id, turnId) => ipcRenderer.invoke('personal:clear-attachment', id, turnId),
  saveVizState: (questionId, turnId, key, change) =>
    ipcRenderer.invoke('personal:save-viz-state', questionId, turnId, key, change),
  export: (id, options) => ipcRenderer.invoke('personal:export', id, options),
  backup: () => ipcRenderer.invoke('personal:backup'),
  restore: () => ipcRenderer.invoke('personal:restore'),
  displays: () => ipcRenderer.invoke('personal:displays'),
  openCaptureEditor: (id) => ipcRenderer.invoke('personal:open-editor', id),
  capturePreview: () => ipcRenderer.invoke('personal:preview'),
  saveRegion: (region) => ipcRenderer.invoke('personal:save-region', region),
  closeCaptureEditor: () => ipcRenderer.invoke('personal:close-editor'),
  onCaptureRegionSaved: (cb) => {
    const listener = (_: Electron.IpcRendererEvent, event: CaptureRegionSaved): void => cb(event)
    ipcRenderer.on('personal:capture-region-saved', listener)
    return () => {
      ipcRenderer.removeListener('personal:capture-region-saved', listener)
    }
  },
  onCaptureSetupRequired: (cb) => {
    let active = true
    const pull = (): void => {
      void ipcRenderer.invoke('personal:take-capture-setup').then((issue: CaptureSetupRequired | null) => {
        if (issue) {
          pendingCaptureSetup = issue
          deliverCaptureSetup()
        }
      }).catch((error) => {
        if (active) console.error(error)
      })
    }
    ipcRenderer.on('personal:capture-setup-required', pull)
    captureSetupSubscribers.add(cb)
    deliverCaptureSetup()
    pull()
    return () => {
      active = false
      captureSetupSubscribers.delete(cb)
      ipcRenderer.removeListener('personal:capture-setup-required', pull)
    }
  },
  openOverlay: (id, questionId) => ipcRenderer.invoke('personal:open-overlay', id, questionId),
  showDashboard: () => ipcRenderer.invoke('personal:dashboard'),
  composerFiles: (profileId, projectId) => ipcRenderer.invoke('personal:composer-files', profileId, projectId),
  setComposerFiles: (profileId, projectId, files, expect) =>
    ipcRenderer.invoke('personal:set-composer-files', profileId, projectId, files, expect),
  captureQuestion: (strokes) => ipcRenderer.invoke('personal:capture', strokes),
  peerCodeBegin: () => ipcRenderer.invoke('personal:peer-code-begin'),
  peerCodeStatus: () => ipcRenderer.invoke('personal:peer-code-status'),
  peerCodeCancel: () => ipcRenderer.invoke('personal:peer-code-cancel'),
  peerGrants: () => ipcRenderer.invoke('personal:peer-grants'),
  peerGrantRevoke: (id) => ipcRenderer.invoke('personal:peer-grant-revoke', id),
  peerGrantManager: (id, decision) => ipcRenderer.invoke('personal:peer-grant-manager', id, decision),
  peerPair: (target, code) => ipcRenderer.invoke('personal:peer-pair', target, code),
  peerLinks: () => ipcRenderer.invoke('personal:peer-links'),
  peerUnlink: (id) => ipcRenderer.invoke('personal:peer-unlink', id),
  hubStatus: () => ipcRenderer.invoke('personal:hub-status'),
  setHub: (enabled) => ipcRenderer.invoke('personal:hub-enable', enabled),
  setHubAddresses: (addresses) => ipcRenderer.invoke('personal:hub-addresses', addresses),
  setHubRelay: (enabled, url) => ipcRenderer.invoke('personal:hub-relay', enabled, url),
  resetHubPairing: () => ipcRenderer.invoke('personal:hub-reset'),
  setUiLanguage: (lang) => ipcRenderer.invoke('personal:ui-language', lang),
  habits: () => ipcRenderer.invoke('personal:habits'),
  decideHabit: (id, decision) => ipcRenderer.invoke('personal:habit-decide', id, decision),
  saveHabit: (input) => ipcRenderer.invoke('personal:habit-save', input),
  removeHabit: (id) => ipcRenderer.invoke('personal:habit-remove', id),
  exportHabits: () => ipcRenderer.invoke('personal:habit-export'),
  importHabits: (text) => ipcRenderer.invoke('personal:habit-import', text),
  onStream: (cb) => {
    const listener = (_: Electron.IpcRendererEvent, event: StreamEvent): void => cb(event)
    ipcRenderer.on('personal:stream', listener)
    return () => {
      ipcRenderer.removeListener('personal:stream', listener)
    }
  },
  onComposerFiles: (cb) => {
    const listener = (
      _: Electron.IpcRendererEvent,
      profileId: string,
      projectId: string,
      state: ComposerFilesState
    ): void => cb(profileId, projectId, state)
    ipcRenderer.on('personal:composer-files-changed', listener)
    return () => {
      ipcRenderer.removeListener('personal:composer-files-changed', listener)
    }
  },
  onChanged: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('personal:changed', listener)
    return () => {
      ipcRenderer.removeListener('personal:changed', listener)
    }
  },
  onEscape: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('personal:escape', listener)
    return () => {
      ipcRenderer.removeListener('personal:escape', listener)
    }
  }
}
contextBridge.exposeInMainWorld('fask', fask)
