import { useTranslation } from 'react-i18next'
import { resolveBuiltinModel } from '@/lib/models'
import { useModels } from '@/store/models'
import { useSettings } from '@/store/settings'

/** 设置中当前翻译服务的显示文字，如“内置 · Index-Translate 9B”（翻译对话框与“转写后翻译”共用） */
export function useTranslationServiceLabel(): string {
  const { t } = useTranslation()
  const translation = useSettings((s) => s.translation)
  const models = useModels((s) => s.models)
  if (translation.engine === 'builtin') {
    // 与实际使用的模型一致：选中的模型不在时退回其它已安装的翻译模型
    const model = resolveBuiltinModel(models, translation.builtin.modelId)
    return model ? t('task.serviceBuiltin', { model: model.name }) : t('task.serviceBuiltinMissing')
  }
  if (translation.engine === 'local') return t('task.serviceLocal', { model: translation.local.model })
  return translation.cloud.provider === 'deepl'
    ? t('task.serviceDeepl')
    : t('task.serviceCloud', { model: translation.cloud.model })
}
