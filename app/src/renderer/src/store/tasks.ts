import { create } from 'zustand'
import type { Segment, Task } from '@shared/types'
import { api } from '@/lib/api'

const HISTORY_LIMIT = 200

interface History {
  past: Segment[][]
  future: Segment[][]
}

interface TasksState {
  tasks: Record<string, Task>
  /** Newest first */
  order: string[]
  selectedId: string | null
  history: Record<string, History>
  upsert: (task: Task) => void
  /** 本地临时修改（如点击取消后立即显示“正在取消…”），随后由后端推送的任务覆盖 */
  patch: (id: string, partial: Partial<Task>) => void
  remove: (id: string) => void
  /** 切换后端时清空 */
  reset: () => void
  select: (id: string | null) => void
  /** Apply an edit to a finished task's segments; recorded for undo and saved to the backend. */
  editSegments: (taskId: string, updater: (segments: Segment[]) => Segment[]) => void
  undo: (taskId: string) => void
  redo: (taskId: string) => void
}

const saveTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** 防抖期间尚未发出的保存 */
const pendingSaves = new Map<string, Segment[]>()

function scheduleSave(taskId: string, segments: Segment[]): void {
  clearTimeout(saveTimers.get(taskId))
  pendingSaves.set(taskId, segments)
  saveTimers.set(
    taskId,
    setTimeout(() => void flushSave(taskId), 600)
  )
}

/**
 * 立即发出等待中的保存。翻译、重命名会让后端推送整个任务（含字幕），
 * 先保存可避免刚做的修改被推送回来的旧内容覆盖，也避免翻译开始后保存被拒绝。
 */
export async function flushSave(taskId: string): Promise<void> {
  clearTimeout(saveTimers.get(taskId))
  saveTimers.delete(taskId)
  const segments = pendingSaves.get(taskId)
  if (!segments) return
  pendingSaves.delete(taskId)
  await api.saveSegments(taskId, segments)
}

/** 丢弃等待中的保存（任务即将删除时） */
export function discardPendingSave(taskId: string): void {
  clearTimeout(saveTimers.get(taskId))
  saveTimers.delete(taskId)
  pendingSaves.delete(taskId)
}

export const useTasks = create<TasksState>()((set, get) => ({
  tasks: {},
  order: [],
  selectedId: null,
  history: {},

  upsert: (incoming) =>
    set((s) => {
      const exists = !!s.tasks[incoming.id]
      let task = incoming
      // 点击取消后、后端推送“正在取消”之前，可能先到一条旧的进度推送：保留本地的取消标记，避免按钮闪回
      const prev = s.tasks[incoming.id]
      if (prev?.cancelRequested && !incoming.cancelRequested && (isActive(incoming) || incoming.status === 'queued')) {
        task = { ...incoming, cancelRequested: true }
      }
      // 重新转写、开始翻译都会整体替换字幕，旧的撤销记录不再适用（撤销会把译文 / 新结果冲掉）
      let history = s.history
      if (history[task.id] && !isEditable(task)) {
        const { [task.id]: _dropped, ...rest } = history
        history = rest
      }
      return {
        tasks: { ...s.tasks, [task.id]: task },
        order: exists ? s.order : [task.id, ...s.order],
        selectedId: s.selectedId ?? task.id,
        history
      }
    }),

  patch: (id, partial) =>
    set((s) => (s.tasks[id] ? { tasks: { ...s.tasks, [id]: { ...s.tasks[id], ...partial } } } : s)),

  remove: (id) =>
    set((s) => {
      const { [id]: _removed, ...tasks } = s.tasks
      const { [id]: _h, ...history } = s.history
      const order = s.order.filter((x) => x !== id)
      const idx = s.order.indexOf(id)
      const selectedId = s.selectedId === id ? (order[Math.min(idx, order.length - 1)] ?? null) : s.selectedId
      return { tasks, order, history, selectedId }
    }),

  select: (id) => set({ selectedId: id }),

  reset: () => set({ tasks: {}, order: [], selectedId: null, history: {} }),

  editSegments: (taskId, updater) => {
    const task = get().tasks[taskId]
    if (!task || !isEditable(task)) return
    const next = updater(task.segments)
    if (next === task.segments) return
    const h = get().history[taskId] ?? { past: [], future: [] }
    set((s) => ({
      tasks: { ...s.tasks, [taskId]: { ...task, segments: next } },
      history: { ...s.history, [taskId]: { past: [...h.past, task.segments].slice(-HISTORY_LIMIT), future: [] } }
    }))
    scheduleSave(taskId, next)
  },

  undo: (taskId) => {
    const task = get().tasks[taskId]
    const h = get().history[taskId]
    if (!task || !isEditable(task) || !h?.past.length) return
    const prev = h.past[h.past.length - 1]
    set((s) => ({
      tasks: { ...s.tasks, [taskId]: { ...task, segments: prev } },
      history: { ...s.history, [taskId]: { past: h.past.slice(0, -1), future: [task.segments, ...h.future] } }
    }))
    scheduleSave(taskId, prev)
  },

  redo: (taskId) => {
    const task = get().tasks[taskId]
    const h = get().history[taskId]
    if (!task || !isEditable(task) || !h?.future.length) return
    const [next, ...future] = h.future
    set((s) => ({
      tasks: { ...s.tasks, [taskId]: { ...task, segments: next } },
      history: { ...s.history, [taskId]: { past: [...h.past, task.segments], future } }
    }))
    scheduleSave(taskId, next)
  }
}))

export const isActive = (t: Task): boolean => ['preparing', 'transcribing', 'aligning'].includes(t.status)

export const isTranslating = (t: Task): boolean => t.translation?.status === 'running'

/** 字幕可编辑：转写完成且不在翻译中（翻译会逐句写入译文，期间后端拒绝保存） */
export const isEditable = (t: Task): boolean => t.status === 'done' && !isTranslating(t)

/** 任务里有译文（整份翻译或实时会话导入时带来的） */
export const hasTranslations = (t: Task): boolean => !!t.translation || t.segments.some((s) => s.translation)
