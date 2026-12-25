import { useEffect } from 'react'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ErrorDetailsDialog } from '@/components/ErrorDetailsDialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Toaster } from '@/components/ui/sonner'
import { api } from '@/lib/api'
import { commitActiveEdit, prepareToLeave } from '@/lib/leave'
import { registerMediaFormats } from '@shared/media'
import { useApplyTheme } from '@/hooks/use-theme'
import { useAddFiles } from '@/hooks/use-add-files'
import { useOverlaySync } from '@/hooks/use-overlay-sync'
import { initBackend, useBackend } from '@/store/backend'
import { useLive } from '@/store/live'
import { useLlm } from '@/store/llm'
import { forgetMissingModels, forgetModel, useModels } from '@/store/models'
import { beginTaskSync, flushPendingSaves, useTasks } from '@/store/tasks'
import { useUi } from '@/store/ui'
import { useUpdate } from '@/store/update'
import { TitleBar } from '@/features/layout/TitleBar'
import { DropOverlay } from '@/features/layout/DropOverlay'
import { UnsavedDialog } from '@/features/layout/UnsavedDialog'
import { TaskSidebar } from '@/features/queue/TaskSidebar'
import { NewTaskDialog } from '@/features/queue/NewTaskDialog'
import { TaskDialogs } from '@/features/queue/TaskDialogs'
import { LaunchScreen } from '@/features/launch/LaunchScreen'
import { EditorView } from '@/features/editor/EditorView'
import { LiveView } from '@/features/live/LiveView'
import { ModelsView } from '@/features/models/ModelsView'
import { OverlayApp } from '@/features/overlay/OverlayApp'
import { SettingsView } from '@/features/settings/SettingsView'
import { SetupScreen } from '@/features/setup/SetupScreen'
import { UpdateDialog, useUpdateNotices } from '@/features/update/UpdateDialog'

function useBackendSync(): void {
  // 后端实现切换（如托管后端启动完成）时重新订阅并刷新列表
  const apiVersion = useBackend((s) => s.apiVersion)
  useEffect(() => initBackend(), [])
  useEffect(() => {
    commitActiveEdit('[data-segment-editor]') // 后端中断时可能正在编辑字幕：先提交，重新连接后补存
    useTasks.getState().reset()
    const unsubscribe = api.subscribe((e) => {
      if (e.type === 'task') useTasks.getState().upsert(e.task)
      else if (e.type === 'task-removed') useTasks.getState().remove(e.id)
      else if (e.type === 'model') useModels.getState().upsert(e.model)
      else if (e.type === 'model-removed') forgetModel(e.id)
      else if (e.type === 'llm') useLlm.getState().set(e.state)
    })
    const refresh = (): void => {
      // 只有真实后端的列表是完整的：离线与演示时没有用户自己添加的模型，不能据此重置设置
      const complete = api.mode === 'http'
      void api.listModels().then((m) => {
        useModels.getState().setAll(m)
        if (complete) forgetMissingModels()
      })
      // 内置推理服务状态；未连接后端时为 null（界面显示为不可用）
      api.getLlmState().then(
        (s) => useLlm.getState().set(s),
        () => useLlm.getState().set(null)
      )
      // 后端中断期间没能保存的字幕修改先补上，再读取任务，否则界面会显示修改前的内容
      const taskSync = beginTaskSync()
      void flushPendingSaves()
        .then(() => api.listTasks())
        .then((tasks) => useTasks.getState().load(tasks, taskSync))
      // 后端挂载的格式处理器可能声明了额外的格式：合并后文件选择与拖放随之放行（旧版后端没有该接口时忽略）
      api.listMediaFormats().then(registerMediaFormats, () => {})
    }
    refresh()
    // 事件流重连不代表后端重启：不切换 api / 令牌，只用同一套列表刷新补回断线期间漏掉的任务与模型状态
    const unsubscribeReconnected = api.onReconnected?.(() => refresh())
    return () => {
      unsubscribe()
      unsubscribeReconnected?.()
    }
  }, [apiVersion])
}

function useGlobalShortcuts(browse: () => Promise<void>): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        void browse()
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'r') {
        // Start / stop live transcription from anywhere in the app
        e.preventDefault()
        const live = useLive.getState()
        if (live.status === 'running') void live.stop()
        else if (live.status === 'idle') {
          useUi.getState().setView('live')
          void live.start()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [browse])
}

function MainApp(): React.JSX.Element {
  useApplyTheme()
  useBackendSync()
  useOverlaySync()
  const { browse } = useAddFiles()
  useGlobalShortcuts(browse)
  // 应用更新：同步主进程的检查 / 下载状态，提示上次自动更新的结果（启动页期间也提示）
  useEffect(() => useUpdate.getState().init(), [])
  useUpdateNotices()
  useEffect(() => window.audioer?.onBeforeClose(() => prepareToLeave('close')), [])
  const view = useUi((s) => s.view)
  // 打包版首次运行（或运行环境需要重装）时显示安装向导，代替其它页面
  const backendState = useBackend((s) => s.state)
  const needsSetup = backendState?.status === 'setup' || backendState?.status === 'installing'
  // 桌面版（非演示模式）启动时先显示启动页，等后端就绪再进入主界面；浏览器调试与演示模式不需要
  const launched = useBackend((s) => s.launched)
  const managedDesktop = !!window.audioer && !window.audioer.demo
  const showLaunch = managedDesktop && !launched && !needsSetup

  if (showLaunch) {
    return (
      <TooltipProvider delayDuration={400}>
        <LaunchScreen state={backendState} />
        <UnsavedDialog />
        <ErrorDetailsDialog />
        <Toaster position="bottom-right" />
      </TooltipProvider>
    )
  }

  return (
    <TooltipProvider delayDuration={400}>
      <div className="flex h-full flex-col">
        <TitleBar />
        {/* 任一页面出错只影响页面区域，标题栏与导航仍可用 */}
        <ErrorBoundary name="main" key={view}>
        <main className="flex min-h-0 flex-1">
          {needsSetup && backendState && <SetupScreen state={backendState} />}
          {!needsSetup && view === 'live' && <LiveView />}
          {!needsSetup && view === 'transcribe' && (
            <>
              <TaskSidebar />
              <EditorView />
            </>
          )}
          {!needsSetup && view === 'models' && <ModelsView />}
          {!needsSetup && view === 'settings' && <SettingsView />}
        </main>
        </ErrorBoundary>
      </div>
      <DropOverlay />
      <NewTaskDialog />
      <TaskDialogs />
      {/* 检查到新版本时弹出（启动页期间不弹出，进入主界面后再提示） */}
      <UpdateDialog />
      <UnsavedDialog />
      <ErrorDetailsDialog />
      {/* 转写页底部是播放控制栏：提示框上移到它上方，不遮住右下角的缩放与跟随按钮 */}
      <Toaster position="bottom-right" offset={view === 'transcribe' && !needsSetup ? { bottom: 64 } : undefined} />
    </TooltipProvider>
  )
}

export default function App(): React.JSX.Element {
  // The floating subtitle window loads the same bundle at #/overlay
  return window.location.hash === '#/overlay' ? <OverlayApp /> : <MainApp />
}
