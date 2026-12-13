import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type AssistantPreset } from '../api'
import { notify } from '../spaces/canvas/notifications'
import type { ProjectSource } from '../types'
import type { AssistantSelectionInfo } from '../spaces/canvas/AssistantPresets'
import { tabletSystemMessage } from './tabletSystemMessage'
import {
  createAssistantSelectionRaceGuard,
  readLatestAssistantSelection,
  runLatestAssistantSelection,
} from './tabletAssistantSelectionRace'

export interface TabletAssistantItem extends AssistantPreset { versionId?: string | null }
export interface UseTabletAssistantSelectionOptions {
  projectSource?: ProjectSource
  onChanged?(): void
  onSelectionChanged?(selection: AssistantSelectionInfo): void
}

/** Local assistant selection shared by the tablet prompt and preset strip. */
export function useTabletAssistantSelection({ projectSource = 'local', onChanged, onSelectionChanged }: UseTabletAssistantSelectionOptions = {}) {
  const [presets, setPresets] = useState<TabletAssistantItem[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const loadGuardRef = useRef(createAssistantSelectionRaceGuard())
  const selectionGuardRef = useRef(createAssistantSelectionRaceGuard())
  const confirmedIdRef = useRef<string | null>(null)
  const load = useCallback(() => {
    const attempt = loadGuardRef.current.begin()
    setLoadState('loading')
    void readLatestAssistantSelection(projectSource, () => api.listAssistants()).then((state) => {
      if (!attempt.isCurrent()) return
      const sorted = [...state.presets].sort((a, b) => a.slot - b.slot).map((preset) => ({ ...preset, versionId: null }))
      setPresets(sorted); setActiveId(state.activeId); confirmedIdRef.current = state.activeId; setLoadState('ready')
      const active = sorted.find((preset) => preset.id === state.activeId)
      onSelectionChanged?.({ id: state.activeId, versionId: active?.versionId ?? null, name: active?.name ?? (state.activeId ? null : 'Universal'), modelId: active?.modelId ?? null })
    }).catch(() => { if (attempt.isCurrent()) setLoadState('error') })
  }, [onSelectionChanged])
  useEffect(load, [load, projectSource])
  const select = useCallback(async (nextId: string | null) => {
    if (loadState !== 'ready' || nextId === activeId) return
    const previous = activeId
    setActiveId(nextId); setBusyId(nextId ?? '__canai_universal__')
    loadGuardRef.current.begin()
    const preset = nextId ? presets.find((item) => item.id === nextId) : null
    onSelectionChanged?.({ id: nextId, versionId: preset?.versionId ?? null, name: preset?.name ?? (nextId ? null : 'Universal'), modelId: preset?.modelId ?? null })
    await runLatestAssistantSelection(
      selectionGuardRef.current,
      () => api.setActiveAssistant(nextId),
      (result) => {
        setActiveId(result.activeId)
        confirmedIdRef.current = result.activeId
        const active = presets.find((item) => item.id === result.activeId)
        onSelectionChanged?.({ id: result.activeId, versionId: active?.versionId ?? null, name: active?.name ?? (result.activeId ? null : 'Universal'), modelId: active?.modelId ?? null })
        onChanged?.()
      },
      (cause) => {
        setActiveId(confirmedIdRef.current)
        notify({ kind: 'error', message: tabletSystemMessage(cause, 'Could not switch assistant') })
      },
      () => setBusyId(null),
      projectSource,
      (result) => { confirmedIdRef.current = result.activeId },
    )
  }, [activeId, loadState, onChanged, onSelectionChanged, presets, projectSource])
  const toggle = useCallback((preset: TabletAssistantItem | null) => {
    const id = preset?.id ?? null
    return select(preset === null && activeId === null ? null : activeId === id ? null : id)
  }, [activeId, select])
  return { presets, activeId, busyId, loadState, select, toggle, reload: load }
}
