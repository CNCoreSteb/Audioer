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
function scheduleSave(taskId: string, segments: Segment[]): void {
  clearTimeout(saveTimers.get(taskId))
  saveTimers.set(
    taskId,
    setTimeout(() => void api.saveSegments(taskId, segments), 600)
  )
}

export const useTasks = create<TasksState>()((set, get) => ({
  tasks: {},
  order: [],
  selectedId: null,
  history: {},

  upsert: (task) =>
    set((s) => {
      const exists = !!s.tasks[task.id]
      return {
        tasks: { ...s.tasks, [task.id]: task },
        order: exists ? s.order : [task.id, ...s.order],
        selectedId: s.selectedId ?? task.id
      }
    }),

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
    if (!task || task.status !== 'done') return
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
    if (!task || !h?.past.length) return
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
    if (!task || !h?.future.length) return
    const [next, ...future] = h.future
    set((s) => ({
      tasks: { ...s.tasks, [taskId]: { ...task, segments: next } },
      history: { ...s.history, [taskId]: { past: [...h.past, task.segments], future } }
    }))
    scheduleSave(taskId, next)
  }
}))

export const isActive = (t: Task): boolean => ['preparing', 'transcribing', 'aligning'].includes(t.status)
