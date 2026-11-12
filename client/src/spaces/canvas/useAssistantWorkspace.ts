import { useEffect, useState } from 'react'
import { workspaceFolder, type WorkspaceFolderStatus } from '../../projects/workspace/api'
import type { ProjectSource } from '../../types'

/** Availability comes from both the chat capability and the device folder API. */
export function workspaceAgentAvailable(
  source: ProjectSource,
  supported: boolean,
  folder: Pick<WorkspaceFolderStatus, 'supported' | 'connected' | 'status' | 'fileToolsReady'> | null,
): boolean {
  return source === 'local' && supported && folder?.supported === true
    && folder.connected && (folder.fileToolsReady ?? folder.status === 'ready')
}

export function useAssistantWorkspace(input: {
  projectId: string
  source: ProjectSource
  supported: boolean
  open: boolean
}) {
  const { projectId, source, supported, open } = input
  const [folder, setFolder] = useState<{ projectId: string; value: WorkspaceFolderStatus } | null>(null)
  const [disabledFor, setDisabledFor] = useState<ReadonlySet<string>>(() => new Set())

  useEffect(() => {
    if (!open || source !== 'local' || !supported) return
    let active = true
    const refresh = () => {
      void workspaceFolder.status(projectId)
        .then(value => { if (active) setFolder({ projectId, value }) })
        .catch(() => { if (active) setFolder(null) })
    }
    refresh()
    const timer = window.setInterval(refresh, 5000)
    window.addEventListener('focus', refresh)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('focus', refresh) }
  }, [projectId, source, supported, open])

  const current = folder?.projectId === projectId ? folder.value : null
  const available = workspaceAgentAvailable(source, supported, current)
  return {
    available,
    enabled: available && !disabledFor.has(projectId),
    displayName: current?.displayName ?? '',
    toggle() {
      setDisabledFor(previous => {
        const next = new Set(previous)
        if (next.has(projectId)) next.delete(projectId)
        else next.add(projectId)
        return next
      })
    },
  }
}
