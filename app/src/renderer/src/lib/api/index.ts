import { MockApi } from './mock'
import type { AudioerApi } from './types'

export type { AudioerApi, ImportLiveInput, LiveSession, NewTaskInput } from './types'

// TODO: switch to HttpApi (FastAPI + WebSocket) once the Python backend exists.
export const api: AudioerApi = new MockApi()
