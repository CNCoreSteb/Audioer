import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, FolderOpen, Info, Loader2, Search } from 'lucide-react'
import { toast } from 'sonner'
import type { CustomModelInfo, CustomModelOptions, CustomModelSource } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { formatSize } from '@/lib/format'
import { isElectron } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useModels } from '@/store/models'
import { LanguagePicker } from './LanguagePicker'

/**
 * 添加自己的语音识别模型：选择文件夹或填写仓库 → 后端识别格式 → 确认名称、语言等信息 → 添加。
 * 需要下载、转换时在后台进行，进度显示在模型卡片上。
 */
export function AddModelDialog(props: { open: boolean; onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const { open, onClose } = props
  const [repo, setRepo] = useState('')
  const [source, setSource] = useState<CustomModelSource | null>(null)
  const [found, setFound] = useState<CustomModelInfo | null>(null)
  const [options, setOptions] = useState<CustomModelOptions>({ name: '', languages: [], canTranslate: false })
  const [busy, setBusy] = useState<'inspect' | 'add' | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 识别期间关闭对话框或更换来源时，丢弃迟到的结果
  const request = useRef(0)

  const reset = (): void => {
    request.current++
    setSource(null)
    setFound(null)
    setBusy(null)
    setError(null)
  }

  useEffect(() => {
    if (open) return
    reset()
    setRepo('')
  }, [open])

  const inspect = async (next: CustomModelSource): Promise<void> => {
    reset()
    const id = request.current
    setSource(next)
    setBusy('inspect')
    try {
      const info = await api.inspectCustomModel(next)
      if (id !== request.current) return
      setFound(info)
      setOptions({ name: info.name, languages: info.languages, canTranslate: info.canTranslate })
    } catch (err) {
      if (id === request.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (id === request.current) setBusy(null)
    }
  }

  const chooseFolder = async (): Promise<void> => {
    const path = await window.audioer?.openDirectory(t('addModel.folderTitle'))
    if (!path) return
    setRepo('')
    await inspect({ path })
  }

  const add = async (): Promise<void> => {
    if (!source) return
    const id = request.current
    setBusy('add')
    setError(null)
    try {
      const model = await api.addCustomModel(source, options)
      useModels.getState().upsert(model)
      toast.success(t('addModel.added', { name: model.name }))
      if (id === request.current) onClose()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // 对话框已关闭（可能又打开来添加别的模型）：添加仍在后台完成，结果用提示告知，不动对话框
      if (id !== request.current) return void toast.error(message)
      setError(message)
      setBusy(null)
    }
  }

  // 添加后还要做的事：下载、转换、对齐器、运行组件
  const steps = found && [
    ...(source?.repo ? [t('addModel.stepDownload', { size: formatSize(found.sizeMB) })] : []),
    ...(found.needsComponent
      ? [t('addModel.stepComponent', { name: found.needsComponent.name, size: formatSize(found.needsComponent.sizeMB) })]
      : []),
    ...(found.format === 'whisper' ? [t('addModel.stepConvert')] : []),
    ...(found.alignerMB ? [t('addModel.stepAligner', { size: formatSize(found.alignerMB) })] : [])
  ]

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="gap-4 sm:max-w-xl" data-testid="add-model-dialog">
        <DialogHeader>
          <DialogTitle>{t('addModel.title')}</DialogTitle>
          <DialogDescription>{t('addModel.description')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="custom-model-repo">{t('addModel.repo')}</Label>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (repo.trim() && !busy) void inspect({ repo: repo.trim() })
            }}
          >
            <Input
              id="custom-model-repo"
              value={repo}
              placeholder={t('addModel.repoPlaceholder')}
              disabled={busy === 'add'}
              onChange={(e) => {
                setRepo(e.target.value)
                reset() // 来源变了，之前的识别结果不再适用
              }}
            />
            <Button type="submit" variant="outline" disabled={!repo.trim() || !!busy}>
              <Search className="size-4" />
              {t('addModel.inspect')}
            </Button>
          </form>
        </div>

        <div className="grid gap-1.5">
          <Label>{t('addModel.folder')}</Label>
          <div className="flex items-center gap-2">
            <code
              className={cn('bg-muted/50 min-w-0 flex-1 truncate rounded-md border px-3 py-2 text-xs', !source?.path && 'text-muted-foreground font-sans')}
              title={source?.path}
            >
              {source?.path ?? t('addModel.folderHint')}
            </code>
            <Button
              variant="outline"
              disabled={!isElectron || !!busy}
              title={isElectron ? undefined : t('models.importDesktopOnly')}
              onClick={() => void chooseFolder()}
            >
              <FolderOpen className="size-4" />
              {t('addModel.choose')}
            </Button>
          </div>
        </div>

        {busy === 'inspect' && (
          <p className="text-muted-foreground flex items-center gap-2 text-xs">
            <Loader2 className="size-3.5 animate-spin" />
            {t('addModel.inspecting')}
          </p>
        )}

        {found && (
          <div className="bg-muted/40 grid gap-3 rounded-lg border p-3" data-testid="add-model-result">
            <p className="text-xs font-medium">
              {t(`addModel.format.${found.format}`)} · {formatSize(found.sizeMB)}
            </p>
            <div className="grid gap-1.5">
              <Label htmlFor="custom-model-name">{t('addModel.name')}</Label>
              <Input
                id="custom-model-name"
                value={options.name}
                maxLength={100}
                placeholder={found.name}
                onChange={(e) => setOptions((o) => ({ ...o, name: e.target.value }))}
              />
            </div>
            <LanguagePicker value={options.languages} onChange={(languages) => setOptions((o) => ({ ...o, languages }))} />
            {found.engine === 'faster-whisper' && (
              <label className="flex items-start gap-3">
                <Switch
                  className="mt-0.5"
                  checked={options.canTranslate}
                  onCheckedChange={(v) => setOptions((o) => ({ ...o, canTranslate: v }))}
                />
                <span className="grid gap-0.5 text-sm">
                  {t('addModel.canTranslate')}
                  <span className="text-muted-foreground text-xs">{t('addModel.canTranslateHint')}</span>
                </span>
              </label>
            )}
            {!!steps?.length && (
              <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
                <Info className="mt-px size-3.5 shrink-0" />
                {t('addModel.steps', { steps: steps.join(t('addModel.separator')) })}
              </p>
            )}
          </div>
        )}

        {error && (
          <p className="text-destructive flex items-start gap-1.5 text-xs break-all" role="alert">
            <AlertCircle className="mt-px size-3.5 shrink-0" />
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {/* 已经开始添加：关闭对话框不会中止，添加在后台完成 */}
            {t(busy === 'add' ? 'common.close' : 'common.cancel')}
          </Button>
          <Button onClick={() => void add()} disabled={!found || !options.languages.length || !!busy}>
            {busy === 'add' && <Loader2 className="size-4 animate-spin" />}
            {t('addModel.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
