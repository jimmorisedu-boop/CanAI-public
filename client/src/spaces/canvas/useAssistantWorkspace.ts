import { useEffect, useState } from 'react'
import { workspaceFolder, type WorkspaceFolderStatus } from '../../projects/workspace/api'
import type { ProjectSource } from '../../types'
import type { PromptChatMessage } from './promptChatTypes'

const DISABLED_STORAGE_KEY = 'canai-assistant-folder-off-v1'
const CODE_OR_TEXT_EXT = String.raw`\S+\.(?:md|txt|json|csv|ya?ml|ts|js|py|sh|ps1|html|css)`
const FILE_TASK_RE = new RegExp(
  String.raw`(?:(?:сохран|запиш|записа|перезапиш|экспорт)\p{L}*(?:\s+[\p{L}\p{N}_.,-]{1,40}){0,4}\s+(?:в|на)\s+(?:файл\p{L}*|папк\p{L}*|документ\p{L}*|диск\p{L}*|каталог\p{L}*|${CODE_OR_TEXT_EXT})`
  + String.raw`|(?:сохран|запиш|записа|перезапиш|созда|отредактиру|поправ|удал|перемест|переимен|рассортиру|организу|почист|экспорт)\p{L}*(?:\s+[\p{L}\p{N}_.,-]{1,40}){0,3}\s+(?:файл\p{L}*|папк\p{L}*|каталог\p{L}*|директори\p{L}*|скрипт\p{L}*|таблиц\p{L}*|markdown|json|csv|${CODE_OR_TEXT_EXT})`
  + String.raw`|(?:запусти|прогон|выполн)\p{L}*(?:\s+[\p{L}\p{N}_.,-]{1,40}){0,3}\s+(?:команд\p{L}*|скрипт\p{L}*|тест\p{L}*|проверк\p{L}*)`
  + String.raw`|(?:прочита|откро|покаж|провер)\p{L}*(?:\s+[\p{L}\p{N}_.,-]{1,40}){0,3}\s+(?:содержим\p{L}*\s+файла|на\s+диске|${CODE_OR_TEXT_EXT})`
  + String.raw`|\b(?:save|write|edit|update|modify|delete|remove|rename|move|organize|clean\s+up|export|create|read|open|inspect|check)\s+(?:[a-z0-9_.,-]+\s+){0,4}(?:(?:to|in|into|from)\s+(?:a\s+|the\s+)?)?(?:file|files|folder|directory|disk|script|markdown|json|csv|${CODE_OR_TEXT_EXT})\b`
  + String.raw`|\brun\s+(?:a\s+|the\s+)?(?:script|command|checks?|tests?)\b)`,
  'iu',
)

export function loadDisabledWorkspaceProjects(): ReadonlySet<string> {
  try {
    const raw = globalThis.localStorage?.getItem(DISABLED_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed)
      ? new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))
      : new Set()
  } catch {
    return new Set()
  }
}

export function saveDisabledWorkspaceProjects(projects: ReadonlySet<string>): void {
  try {
    globalThis.localStorage?.setItem(DISABLED_STORAGE_KEY, JSON.stringify([...projects]))
  } catch {
    // Ignore restricted/private-mode or SSR storage absence.
  }
}

/** Ordinary creative, brief, and media-review requests stay in fast Assistant chat;
 * explicit disk/file operations, scripts, checks, and active file-agent follow-ups route to the file agent. */
export function usesFileAgentForMessage(enabled: boolean, _source: ProjectSource, boardContext: boolean, text: string, messages: readonly PromptChatMessage[]): boolean {
  if (!enabled || !boardContext) return enabled
  if (FILE_TASK_RE.test(text)) return true
  const last = [...messages].reverse().find(message => message.role === 'assistant')
  if (last?.workspaceAgent && last.status === 'done') {
    if (/^(?:да|давай|делаем|дальше|продолжай|поехали|подтверждаю|ок|окей|yes|ok|okay|continue|go ahead|apply|run it)[.!\s]*$/iu.test(text.trim())) return true
    if (last.actions?.some(action => action.kind === 'reply' && action.text === text.trim())) return true
  }
  return false
}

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
  const [disabledFor, setDisabledFor] = useState<ReadonlySet<string>>(() => loadDisabledWorkspaceProjects())

  useEffect(() => {
    if (!open || !supported) return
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
        saveDisabledWorkspaceProjects(next)
        return next
      })
    },
  }
}
