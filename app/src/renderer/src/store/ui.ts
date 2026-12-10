import { create } from 'zustand'
import type { PickedFile } from '@/lib/platform'

export type View = 'live' | 'transcribe' | 'models' | 'settings'

export interface PendingFile extends PickedFile {
  duration?: number
}

interface FindState {
  open: boolean
  query: string
  replacement: string
  caseSensitive: boolean
  /** Index into the current match list */
  current: number
}

/** 由任务菜单 / 编辑器打开的对话框；统一在 TaskDialogs 中渲染，避免与下拉菜单的焦点处理冲突 */
export type TaskDialog =
  | { kind: 'rename' | 'retranscribe' | 'translate' | 'delete'; taskId: string }
  | { kind: 'clear'; scope: 'finished' | 'all' }

export type EditingField = 'text' | 'translation'

/** 模型页的分组：语音识别 / 翻译大模型 */
export type ModelsTab = 'asr' | 'llm'

interface UiState {
  view: View
  /** Files waiting in the "new transcription" dialog */
  pending: PendingFile[]
  find: FindState
  /** Segment currently being edited in the transcript */
  editingId: string | null
  /** 正在编辑原文还是译文 */
  editingField: EditingField
  taskDialog: TaskDialog | null
  /** User scrolled the transcript away during playback; auto-follow is paused until they jump back */
  followSuspended: boolean
  modelsTab: ModelsTab
  setView: (view: View) => void
  /** 打开模型页的指定分组（如设置页“前往下载翻译模型”） */
  openModels: (tab: ModelsTab) => void
  setModelsTab: (tab: ModelsTab) => void
  setPending: (files: PendingFile[]) => void
  setFind: (patch: Partial<FindState>) => void
  setEditingId: (id: string | null, field?: EditingField) => void
  openTaskDialog: (dialog: TaskDialog) => void
  closeTaskDialog: () => void
  setFollowSuspended: (v: boolean) => void
}

export const useUi = create<UiState>()((set) => ({
  view: 'live',
  pending: [],
  find: { open: false, query: '', replacement: '', caseSensitive: false, current: 0 },
  editingId: null,
  editingField: 'text',
  taskDialog: null,
  followSuspended: false,
  modelsTab: 'asr',
  setView: (view) => set({ view }),
  openModels: (modelsTab) => set({ view: 'models', modelsTab }),
  setModelsTab: (modelsTab) => set({ modelsTab }),
  setPending: (pending) => set({ pending }),
  setFind: (patch) => set((s) => ({ find: { ...s.find, ...patch } })),
  setEditingId: (editingId, editingField = 'text') => set({ editingId, editingField }),
  openTaskDialog: (taskDialog) => set({ taskDialog }),
  closeTaskDialog: () => set({ taskDialog: null }),
  setFollowSuspended: (followSuspended) => set({ followSuspended })
}))
