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

interface UiState {
  view: View
  /** Files waiting in the "new transcription" dialog */
  pending: PendingFile[]
  find: FindState
  /** Segment currently being edited in the transcript */
  editingId: string | null
  /** User scrolled the transcript away during playback; auto-follow is paused until they jump back */
  followSuspended: boolean
  setView: (view: View) => void
  setPending: (files: PendingFile[]) => void
  setFind: (patch: Partial<FindState>) => void
  setEditingId: (id: string | null) => void
  setFollowSuspended: (v: boolean) => void
}

export const useUi = create<UiState>()((set) => ({
  view: 'live',
  pending: [],
  find: { open: false, query: '', replacement: '', caseSensitive: false, current: 0 },
  editingId: null,
  followSuspended: false,
  setView: (view) => set({ view }),
  setPending: (pending) => set({ pending }),
  setFind: (patch) => set((s) => ({ find: { ...s.find, ...patch } })),
  setEditingId: (editingId) => set({ editingId }),
  setFollowSuspended: (followSuspended) => set({ followSuspended })
}))
