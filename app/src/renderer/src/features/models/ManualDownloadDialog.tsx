import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, ExternalLink, FolderInput, FolderOpen, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import type { ModelInfo } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { api, type ManualEntry } from '@/lib/api'
import { formatSize } from '@/lib/format'

/**
 * 手动下载：给出仓库页面与目标文件夹，用户自行下载放入后点“校验”；
 * 也可以把已有的模型文件夹直接“导入”（只登记路径，不复制）。
 */
export function ManualDownloadDialog(props: { model: ModelInfo | null; onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const { model, onClose } = props
  const bridge = window.audioer
  const [entries, setEntries] = useState<ManualEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async (id: string): Promise<void> => {
    try {
      setEntries(await api.manualInfo(id))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    setEntries(null)
    setError(null)
    if (model) void load(model.id)
  }, [model])

  const verify = async (): Promise<void> => {
    if (!model) return
    setBusy(true)
    setError(null)
    try {
      await api.verifyModel(model.id)
      toast.success(t('manual.done', { name: model.name }))
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await load(model.id)
    } finally {
      setBusy(false)
    }
  }

  const importFrom = async (entry: ManualEntry): Promise<void> => {
    if (!model || !bridge) return
    const dir = await bridge.openDirectory(t('manual.chooseFolder', { name: entry.name }))
    if (!dir) return
    setError(null)
    try {
      const info = await api.importModel(model.id, entry.id, dir)
      toast.success(t('manual.imported', { name: entry.name }))
      if (info.status === 'installed') onClose()
      else await load(model.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Dialog open={!!model} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="gap-4 sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('manual.title', { name: model?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t(model?.kind === 'llm' ? 'manual.stepsLlm' : 'manual.stepsAsr')}</DialogDescription>
        </DialogHeader>

        {!entries && !error && (
          <div className="text-muted-foreground flex justify-center py-6">
            <Loader2 className="size-5 animate-spin" />
          </div>
        )}

        <div className="grid gap-3">
          {entries?.map((e) => (
            <div key={e.id} className="bg-muted/40 grid gap-2.5 rounded-lg border p-3">
              <div className="flex items-center gap-2">
                <span className="font-medium">{e.name}</span>
                <span className="text-muted-foreground text-xs">{formatSize(e.sizeMB)}</span>
                {e.installed && (
                  <span className="text-success ml-auto flex items-center gap-1 text-xs">
                    <Check className="size-3.5" />
                    {t('models.installed')}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                <a href={e.pageUrl} target="_blank" rel="noreferrer" className="text-primary flex items-center gap-1 hover:underline">
                  <ExternalLink className="size-3" />
                  Hugging Face · {e.repo}
                </a>
                <a href={e.mirrorUrl} target="_blank" rel="noreferrer" className="text-primary flex items-center gap-1 hover:underline">
                  <ExternalLink className="size-3" />
                  {t('manual.mirror')}
                </a>
                {e.modelscopeUrl && (
                  <a href={e.modelscopeUrl} target="_blank" rel="noreferrer" className="text-primary flex items-center gap-1 hover:underline">
                    <ExternalLink className="size-3" />
                    {t('manual.modelscope')}
                  </a>
                )}
              </div>
              <div className="grid gap-1 text-xs">
                <span className="text-muted-foreground">{e.linkedPath ? t('manual.linkedTo') : t('manual.targetDir')}</span>
                <div className="flex items-center gap-2">
                  <code className="bg-background min-w-0 flex-1 truncate rounded border px-2 py-1 font-mono" title={e.linkedPath ?? e.dir}>
                    {e.linkedPath ?? e.dir}
                  </code>
                  {bridge && (
                    <Button variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={() => void bridge.openDir(e.linkedPath ?? e.dir)}>
                      <FolderOpen className="size-3.5" />
                      {t('backend.openFolder')}
                    </Button>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1 text-xs">
                <span className="text-muted-foreground mr-1">{t('manual.required')}</span>
                {e.requiredFiles.map((f) => (
                  <code key={f} className="bg-background rounded border px-1.5 py-0.5 font-mono text-[11px]">
                    {f}
                  </code>
                ))}
              </div>
              {bridge && !e.installed && (
                <div>
                  <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs" onClick={() => void importFrom(e)}>
                    <FolderInput className="size-3.5" />
                    {t('manual.import')}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>

        {error && (
          <p className="text-destructive flex items-start gap-1.5 text-xs break-all">
            <AlertCircle className="mt-px size-3.5 shrink-0" />
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button onClick={() => void verify()} disabled={busy || !entries}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            {t('manual.verify')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
