import { useEffect, useSyncExternalStore } from 'react'
import { useSettings } from '@/store/settings'
import { setWindowTheme } from '@/lib/platform'

const media = window.matchMedia('(prefers-color-scheme: dark)')
const subscribe = (cb: () => void): (() => void) => {
  media.addEventListener('change', cb)
  return () => media.removeEventListener('change', cb)
}

export function useResolvedTheme(): 'light' | 'dark' {
  const pref = useSettings((s) => s.theme)
  const systemDark = useSyncExternalStore(subscribe, () => media.matches)
  return pref === 'system' ? (systemDark ? 'dark' : 'light') : pref
}

/** Applies the theme class to <html> and syncs the native title bar buttons. */
export function useApplyTheme(): void {
  const theme = useResolvedTheme()
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    document.documentElement.style.colorScheme = theme
    setWindowTheme(theme)
  }, [theme])
}
