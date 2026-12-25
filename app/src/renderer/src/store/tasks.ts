import { create } from 'zustand'
import type { Segment, Task } from '@shared/types'
import { api } from '@/lib/api'

const HISTORY_LIMIT = 200
/** 保存字幕时表示“再试也不会成功”的状态码 */
const REJECTED = [400, 404, 409, 422]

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
  /**
   * 载入后端的任务列表（按添加顺序）。since 为开始拉取前 beginTaskSync 的返回值：拉取期间经事件更新或删除的
   * 任务以事件为准（列表可能是“完成”之前的状态），其余以列表为准（重连后才能发现断线期间已删除的任务）
   */
  load: (tasks: Task[], since: number) => void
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
/** 每个任务最近一次修改后的字幕，成功写入后端后移除：非空说明还有修改没有保存（等待中、保存中或失败） */
const unsaved = new Map<string, Segment[]>()
/** 正在进行的保存。同一任务同时只有一个：后端整体替换字幕，先发的请求后到会把新内容覆盖掉 */
const saving = new Map<string, { segments: Segment[]; done: Promise<void> }>()

function scheduleSave(taskId: string, segments: Segment[]): void {
  clearTimeout(saveTimers.get(taskId))
  unsaved.set(taskId, segments)
  saveTimers.set(
    taskId,
    setTimeout(() => void flushSave(taskId), 600)
  )
}

/**
 * 立即保存还没保存的修改，返回时调用那一刻的修改已写入后端，否则抛错。翻译、重命名会让后端推送整个任务
 * （含字幕），先保存可避免刚做的修改被推送回来的旧内容覆盖，也避免翻译开始后保存被拒绝。
 */
export async function flushSave(taskId: string): Promise<void> {
  clearTimeout(saveTimers.get(taskId))
  saveTimers.delete(taskId)
  const segments = unsaved.get(taskId)
  if (!segments) return
  const running = saving.get(taskId)
  if (running?.segments === segments) return running.done
  if (running) {
    // 保存期间又有修改：等它结束（成败都会被新内容取代）再发最新的一份
    await running.done.catch(() => {})
    return flushSave(taskId)
  }
  const done = saveNow(taskId, segments).finally(() => saving.delete(taskId))
  saving.set(taskId, { segments, done })
  return done
}

async function saveNow(taskId: string, segments: Segment[]): Promise<void> {
  // 保存期间又有修改时 unsaved 里是更新的内容，由它自己的保存负责，这里不能动
  const isLatest = (): boolean => unsaved.get(taskId) === segments
  try {
    await api.saveSegments(taskId, segments)
    if (isLatest()) unsaved.delete(taskId)
  } catch (err) {
    // 后端明确拒绝（任务已删除、正在翻译、内容无效），重试没有意义。其余情况（后端退出、磁盘错误、
    // 后端重启后令牌失效）留着，在下次修改、后端重新连接或关闭应用前再保存
    const status = (err as { request?: { status?: number } }).request?.status
    if (isLatest() && status !== undefined && REJECTED.includes(status)) unsaved.delete(taskId)
    throw err
  }
}

/** 保存所有任务的修改（后端重新连接后、关闭应用前）；返回是否已全部保存。后端没有响应时最多等 timeoutMs */
export async function flushPendingSaves(timeoutMs = 3000): Promise<boolean> {
  if (!unsaved.size) return true
  const saves = [...unsaved.keys()].map((id) => flushSave(id))
  await Promise.race([Promise.allSettled(saves), new Promise((r) => setTimeout(r, timeoutMs))])
  return !unsaved.size
}

/** 丢弃等待中的保存（任务即将删除时） */
export function discardPendingSave(taskId: string): void {
  clearTimeout(saveTimers.get(taskId))
  saveTimers.delete(taskId)
  unsaved.delete(taskId)
}

/** 用户选择放弃所有没能保存的修改 */
export function discardAllPendingSaves(): void {
  for (const id of [...unsaved.keys()]) discardPendingSave(id)
}

/** 每个任务最近一次经事件更新或删除的序号，用来判断它与任务列表哪个更新（见 load） */
const eventSeq = new Map<string, number>()
let lastSeq = 0
const noteEvent = (id: string): void => void eventSeq.set(id, ++lastSeq)

/** 开始拉取任务列表前调用，把返回值传给 load */
export const beginTaskSync = (): number => lastSeq

export const useTasks = create<TasksState>()((set, get) => ({
  tasks: {},
  order: [],
  selectedId: null,
  history: {},

  upsert: (incoming) => {
    noteEvent(incoming.id)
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
    })
  },

  load: (tasks, since) =>
    set((s) => {
      const newer = (id: string): boolean => (eventSeq.get(id) ?? 0) > since
      const merged: Record<string, Task> = {}
      for (const t of tasks) {
        const task = newer(t.id) ? s.tasks[t.id] : t // 拉取期间被删除的为 undefined
        if (!task) continue
        // 还没保存成功的字幕修改继续显示本地内容
        const edited = isEditable(task) ? unsaved.get(task.id) : undefined
        merged[task.id] = edited ? { ...task, segments: edited, restored: undefined } : task
      }
      const listed = tasks.map((t) => t.id).filter((id) => merged[id])
      const added = s.order.filter((id) => newer(id) && !merged[id]) // 拉取期间新添加的，列表里还没有
      for (const id of added) merged[id] = s.tasks[id]
      const order = [...added, ...listed.reverse()]
      return {
        tasks: merged,
        order,
        history: Object.fromEntries(Object.entries(s.history).filter(([id]) => merged[id])),
        selectedId: s.selectedId && merged[s.selectedId] ? s.selectedId : (order[0] ?? null)
      }
    }),

  patch: (id, partial) =>
    set((s) => (s.tasks[id] ? { tasks: { ...s.tasks, [id]: { ...s.tasks[id], ...partial } } } : s)),

  remove: (id) => {
    noteEvent(id)
    set((s) => {
      const { [id]: _removed, ...tasks } = s.tasks
      const { [id]: _h, ...history } = s.history
      const order = s.order.filter((x) => x !== id)
      const idx = s.order.indexOf(id)
      const selectedId = s.selectedId === id ? (order[Math.min(idx, order.length - 1)] ?? null) : s.selectedId
      return { tasks, order, history, selectedId }
    })
  },

  select: (id) => set({ selectedId: id }),

  reset: () => set({ tasks: {}, order: [], selectedId: null, history: {} }),

  editSegments: (taskId, updater) => {
    const task = get().tasks[taskId]
    if (!task || !isEditable(task)) return
    const next = updater(task.segments)
    if (next === task.segments) return
    const h = get().history[taskId] ?? { past: [], future: [] }
    set((s) => ({
      // 在恢复的字幕上继续编辑：不再提示上次重新转写的结果（后端保存时同样清除，但不推送，以免覆盖正在进行的编辑）
      tasks: { ...s.tasks, [taskId]: { ...task, segments: next, restored: undefined } },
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
