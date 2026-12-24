import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertCircle, Check, KeyRound, Loader2, ShieldAlert, Zap } from 'lucide-react'
import { toast } from 'sonner'
import type { TargetLanguage } from '@shared/realtime'
import type { ModelInfo } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { isElectron } from '@/lib/platform'
import { isLocalService, remoteSecretKey, serviceDestination } from '@/lib/remote-asr'
import { saveRemoteKey } from '@/lib/remote-key'
import { useModels } from '@/store/models'
import { LanguagePicker } from './LanguagePicker'

interface Form {
  baseUrl: string
  model: string
  name: string
  languages: TargetLanguage[]
  /** 未手动设置时按地址决定：本机 / 内网服务开启，其余关闭（通常按请求计费） */
  livePartials?: boolean
}

const EMPTY: Form = { baseUrl: '', model: '', name: '', languages: ['zh', 'en', 'ja'] }

/**
 * 接入外部语音识别服务（OpenAI 兼容接口）。editing 为已添加的服务：地址与模型不可改（API Key 按它们保存，
 * 换地址等于另一个服务），只能修改名称、语言、中间结果与 API Key。
 */
export function RemoteServiceDialog(props: { open: boolean; editing: ModelInfo | null; onClose: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const { open, onClose } = props
  // 关闭动画期间仍显示原来的内容，所以只在打开时更新
  const [editing, setEditing] = useState<ModelInfo | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)
  const [key, setKey] = useState('')
  const [hasKey, setHasKey] = useState(false)
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)
  // 测试期间关闭对话框或修改内容时，丢弃迟到的结果
  const request = useRef(0)

  useEffect(() => {
    request.current++
    setKey('')
    setHasKey(false)
    setBusy(null)
    setResult(null)
    if (!open) return
    const m = props.editing
    setEditing(m)
    setForm(m?.remote ? { ...m.remote, name: m.name, languages: m.languages } : EMPTY)
    if (m) void window.audioer?.secrets.has(remoteSecretKey(m.id)).then(setHasKey)
  }, [open, props.editing])

  const edit = (patch: Partial<Form>): void => {
    setForm((f) => ({ ...f, ...patch }))
    if (patch.baseUrl !== undefined || patch.model !== undefined) invalidate()
  }
  /** 地址、模型或 Key 变了：之前的测试结果不再适用 */
  const invalidate = (): void => {
    request.current++
    setResult(null)
    setBusy(null)
  }

  const livePartials = form.livePartials ?? isLocalService(form.baseUrl)
  const destination = serviceDestination(form.baseUrl)
  const complete = !!form.baseUrl.trim() && !!form.model.trim()

  const test = async (): Promise<void> => {
    const id = ++request.current
    setBusy('test')
    setResult(null)
    try {
      const { timestamps } = await api.testRemoteService({ baseUrl: form.baseUrl, model: form.model, apiKey: key.trim() || undefined })
      if (id === request.current) setResult({ ok: true, message: t(timestamps ? 'remoteAsr.ok' : 'remoteAsr.okNoTimestamps') })
    } catch (err) {
      if (id === request.current) setResult({ ok: false, message: err instanceof Error ? err.message : String(err) })
    } finally {
      if (id === request.current) setBusy(null)
    }
  }

  const save = async (): Promise<void> => {
    const id = ++request.current
    setBusy('save')
    setResult(null)
    try {
      const model = await api.addRemoteService({ ...form, livePartials })
      useModels.getState().upsert(model)
      if (key.trim()) await saveRemoteKey(model.id, key.trim())
      toast.success(t(editing ? 'remoteAsr.saved' : 'addModel.added', { name: model.name }))
      if (id === request.current) onClose()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (id !== request.current) return void toast.error(message) // 对话框已关闭
      setResult({ ok: false, message })
      setBusy(null)
    }
  }

  const clearKey = async (): Promise<void> => {
    if (!editing) return
    try {
      await saveRemoteKey(editing.id, null)
      setHasKey(false)
      invalidate()
      toast.success(t('translation.apiKeyCleared'))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="gap-4 sm:max-w-xl" data-testid="remote-service-dialog">
        <DialogHeader>
          <DialogTitle>{t(editing ? 'remoteAsr.editTitle' : 'remoteAsr.title')}</DialogTitle>
          <DialogDescription>{t('remoteAsr.description')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <Label htmlFor="remote-url">{t('remoteAsr.url')}</Label>
          <Input
            id="remote-url"
            value={form.baseUrl}
            disabled={!!editing || busy === 'save'}
            placeholder="http://127.0.0.1:8000/v1"
            className="font-mono text-sm"
            spellCheck={false}
            onChange={(e) => edit({ baseUrl: e.target.value })}
          />
          {editing && <p className="text-muted-foreground text-xs">{t('remoteAsr.locked')}</p>}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="remote-model">{t('remoteAsr.model')}</Label>
            <Input
              id="remote-model"
              value={form.model}
              disabled={!!editing || busy === 'save'}
              placeholder={t('remoteAsr.modelPlaceholder')}
              className="font-mono text-sm"
              spellCheck={false}
              onChange={(e) => edit({ model: e.target.value })}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="remote-name">{t('addModel.name')}</Label>
            <Input
              id="remote-name"
              value={form.name}
              maxLength={100}
              placeholder={form.model.trim() || t('remoteAsr.namePlaceholder')}
              onChange={(e) => edit({ name: e.target.value })}
            />
          </div>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="remote-key">{t('translation.apiKey')}</Label>
          {isElectron ? (
            <div className="flex gap-2">
              <div className="relative flex-1">
                <KeyRound className="text-muted-foreground absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
                <Input
                  id="remote-key"
                  type="password"
                  value={key}
                  autoComplete="off"
                  placeholder={t(hasKey ? 'remoteAsr.keySaved' : 'remoteAsr.keyOptional')}
                  className="pl-8 font-mono text-sm"
                  onChange={(e) => {
                    setKey(e.target.value)
                    invalidate()
                  }}
                />
              </div>
              {hasKey && (
                <Button variant="ghost" className="text-muted-foreground" onClick={() => void clearKey()}>
                  {t('translation.clear')}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground text-xs">{t('translation.desktopOnly')}</p>
          )}
        </div>

        <LanguagePicker value={form.languages} onChange={(languages) => edit({ languages })} />

        <label className="flex items-start gap-3">
          <Switch className="mt-0.5" checked={livePartials} onCheckedChange={(v) => edit({ livePartials: v })} />
          <span className="grid gap-0.5 text-sm">
            {t('remoteAsr.partials')}
            <span className="text-muted-foreground text-xs">{t('remoteAsr.partialsHint')}</span>
          </span>
        </label>

        {destination && (
          <p className="text-muted-foreground flex items-start gap-1.5 text-xs" data-testid="remote-privacy">
            <ShieldAlert className="mt-px size-3.5 shrink-0" />
            {t(destination.insecure ? 'remoteAsr.privacyInsecure' : 'remoteAsr.privacy', { host: destination.host })}
          </p>
        )}

        {result && (
          <p
            className={result.ok ? 'text-success flex items-start gap-1.5 text-xs' : 'text-destructive flex items-start gap-1.5 text-xs break-all'}
            role={result.ok ? 'status' : 'alert'}
          >
            {result.ok ? <Check className="mt-px size-3.5 shrink-0" /> : <AlertCircle className="mt-px size-3.5 shrink-0" />}
            {result.message}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" className="sm:mr-auto" disabled={!complete || !!busy} onClick={() => void test()}>
            {busy === 'test' ? <Loader2 className="size-4 animate-spin" /> : <Zap className="size-4" />}
            {t('remoteAsr.test')}
          </Button>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => void save()} disabled={!complete || !form.languages.length || busy === 'save'}>
            {busy === 'save' && <Loader2 className="size-4 animate-spin" />}
            {t(editing ? 'translation.save' : 'addModel.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
