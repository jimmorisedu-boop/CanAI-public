import { useEffect, useState } from 'react'

export type AppTheme = 'light' | 'dark'

export function useAppTheme(): [AppTheme, (next: AppTheme) => void] {
  const [theme, setTheme] = useState<AppTheme>(() => {
    try {
      const saved = localStorage.getItem('canai-theme')
      if (saved === 'light' || saved === 'dark') return saved
    } catch {
      // Storage unavailable (private mode / sandboxed iframe).
    }
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  })

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem('canai-theme', theme)
    } catch {
      // Ignore storage write errors.
    }
  }, [theme])

  return [theme, setTheme]
}
