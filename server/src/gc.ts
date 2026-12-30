import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from './config.js'
import { mediaRootsIn } from './mediaLayout.js'
import { activeEditFileNames } from './editSessions.js'
import { allProjectFiles, withProjectsIndexLock } from './projects.js'
import { hasPendingDurableRecovery } from './durableJsonRecovery.js'
import { pruneScreenPreviews } from './shareMediaPreview.js'

// Сборка мусора: удаляем файлы из media/, на которые не ссылается ни один
// холст (project.json всех досок), ни черновик нод, ни макросы, ни сохранённая задача. Так папка
// не пухнет от старых генераций и версий из редактора.

const dataDir = path.dirname(config.projectFile)
const promptChatsDir = path.join(dataDir, 'prompt-chats')
const projectTrashDir = path.join(dataDir, 'trash')
const projectsRootDir = path.join(dataDir, 'projects')
const sessionDraftsDir = path.join(dataDir, 'session-drafts')
const agentCheckpointsDir = path.join(dataDir, 'agent-checkpoints')
const screenPreviewsDir = path.join(config.mediaDir, '..', 'screen-previews')

async function walkJsonFiles(root: string): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: string[] = []
  for (const entry of entries) {
    const absolute = path.join(root, entry.name)
    if (entry.isDirectory()) files.push(...await walkJsonFiles(absolute))
    else if (entry.isFile() && entry.name.endsWith('.json') && !entry.name.endsWith('.tmp')) files.push(absolute)
  }
  return files
}

async function projectTransferFiles(): Promise<string[]> {
  const files: string[] = []
  for (const root of [projectsRootDir, projectTrashDir]) {
    let entries
    try {
      entries = await fs.readdir(root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      files.push(
        root === projectTrashDir
          ? path.join(root, entry.name, 'project', 'transfer-data.json')
          : path.join(root, entry.name, 'transfer-data.json'),
      )
    }
  }
  return files
}

export async function allPromptChatJsonFiles(): Promise<string[]> {
  return [
    ...await walkJsonFiles(promptChatsDir),
    ...await walkJsonFiles(projectTrashDir),
  ]
}

async function collectFromFile(
  file: string,
  referenced: Set<string>,
  allowMissing: boolean,
): Promise<boolean> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (err) {
    if (allowMissing && (err as NodeJS.ErrnoException).code === 'ENOENT') return true
    return false
  }
  try {
    const document = JSON.parse(text) as unknown
    collectMediaReferences(document, referenced)
  } catch {
    return false
  }
  return true
}

/** Preserve every Unicode spelling and URL-decoded form used by a durable ref. */
function collectMediaReferences(value: unknown, referenced: Set<string>): void {
  const pending: unknown[] = [value]
  const add = (name: string): void => {
    if (!name) return
    referenced.add(name)
    referenced.add(name.normalize('NFC'))
    referenced.add(name.normalize('NFD'))
  }
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current === 'string') {
      const full = /^(?:https?:\/\/[^/]+)?\/media\/([^?#]*)(?:[?#].*)?$/iu.exec(current)
      if (full?.[1]) {
        add(full[1])
        try { add(decodeURIComponent(full[1])) } catch { /* keep the original spelling */ }
      }
      for (const match of current.matchAll(/\/media\/([A-Za-z0-9._-]+)/g)) add(match[1])
      continue
    }
    if (Array.isArray(current)) {
      for (const child of current) pending.push(child)
      continue
    }
    if (current && typeof current === 'object') {
      for (const [key, child] of Object.entries(current)) pending.push(key, child)
    }
  }
}

async function collectReferenced(): Promise<Set<string> | null> {
  const referenced = new Set<string>()
  // Читаем индекс, холсты, transfer-data и prompt-чаты под тем же замком, что
  // и перенос в корзину / восстановление, чтобы гонка ENOENT не скрыла живые ссылки.
  const lockedOk = await withProjectsIndexLock(async () => {
    const projectSources = await allProjectFiles()
    const transferSources = await projectTransferFiles()
    const chatSources = await allPromptChatJsonFiles()
    for (const file of projectSources) {
      if (!await collectFromFile(file, referenced, file.endsWith('.bak'))) return false
    }
    for (const file of transferSources) {
      if (!await collectFromFile(file, referenced, true)) return false
    }
    for (const file of chatSources) {
      if (!await collectFromFile(file, referenced, false)) return false
    }
    return true
  })
  if (!lockedOk) return null

  const optionalSources = [
    path.join(dataDir, 'workflow-draft.json'),
    path.join(dataDir, 'macros.json'),
    path.join(dataDir, 'macro-runs.json'),
    path.join(dataDir, 'edit-sessions.json'),
    config.jobsFile,
    `${config.jobsFile}.bak`,
    config.mediaImportsFile,
    config.agentTasksFile,
  ]
  for (const file of optionalSources) {
    if (!await collectFromFile(file, referenced, true)) return null
  }
  const dynamicSources = [
    ...await walkJsonFiles(sessionDraftsDir),
    ...await walkJsonFiles(agentCheckpointsDir),
  ]
  for (const file of dynamicSources) {
    if (!await collectFromFile(file, referenced, false)) return null
  }
  // активные edit-сессии (в памяти + на диске) — Photoshop может держать файл
  // часами, пока он ещё не попал на холст
  try {
    for (const name of await activeEditFileNames()) referenced.add(name)
  } catch {
    return null
  }
  return referenced
}

// minAgeMs > 0 — щадить свежие файлы (для планового GC на живом сервере:
// только что скачанный результат мог ещё не попасть ни в один project.json)
export async function gcMedia(minAgeMs = 0): Promise<{ removed: number; kept: number }> {
  // A recovered projects/jobs backup may omit media references that were only
  // present in the damaged primary. Keep every file until the operator reviews
  // the durable recovery marker, including across subsequent restarts.
  if (await hasPendingDurableRecovery(dataDir)) return { removed: 0, kept: 0 }
  const referenced = await collectReferenced()
  if (referenced === null) return { removed: 0, kept: 0 } // защита: источник битый

  // Медиа лежит по папкам (см. mediaLayout), поэтому обходим и корень, и их:
  // в корне остаются файлы, записанные до раскладки.
  const roots = await mediaRootsIn(config.mediaDir)
  let removed = 0
  let kept = 0
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const file = entry.name
      // Ссылки хранят ТОЛЬКО имя файла, поэтому и сверяем по имени: где он
      // лежит на диске, для ссылки безразлично.
      if (referenced.has(file)) {
        kept++
        continue
      }
      const full = path.join(root, file)
      if (minAgeMs > 0) {
        const stat = await fs.stat(full).catch(() => null)
        if (stat && Date.now() - stat.mtimeMs < minAgeMs) {
          kept++
          continue
        }
      }
      try {
        await fs.unlink(full)
        removed++
      } catch {
        kept++
      }
    }
  }
  await pruneScreenPreviews({ previewDir: screenPreviewsDir }).catch(() => undefined)
  return { removed, kept }
}
