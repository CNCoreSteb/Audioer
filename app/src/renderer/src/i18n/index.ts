import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zhCN from './zh-CN'
import en from './en'
import ja from './ja'
import { useSettings } from '@/store/settings'

void i18n.use(initReactI18next).init({
  resources: {
    'zh-CN': { translation: zhCN },
    en: { translation: en },
    ja: { translation: ja }
  },
  lng: useSettings.getState().uiLanguage,
  fallbackLng: 'zh-CN',
  interpolation: { escapeValue: false }
})

useSettings.subscribe((s, prev) => {
  if (s.uiLanguage !== prev.uiLanguage) void i18n.changeLanguage(s.uiLanguage)
})

export default i18n
