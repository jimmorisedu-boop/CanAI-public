import fs from 'node:fs/promises'
import path from 'node:path'

export const CANAI_FOLDER_DIR = 'CanAI'
export const CANAI_SENTINEL_NAME = '.canai-project-folder.json'
export const CANAI_MANIFEST_NAME = '.canai-project-files.json'
export const CANAI_SENTINEL_REL = `${CANAI_FOLDER_DIR}/${CANAI_SENTINEL_NAME}`
export const CANAI_MANIFEST_REL = `${CANAI_FOLDER_DIR}/${CANAI_MANIFEST_NAME}`
export const CANAI_MATERIALS_REL_DIR = `${CANAI_FOLDER_DIR}/Materials`
export const CANAI_EXTERNAL_REL_DIR = `${CANAI_FOLDER_DIR}/External`
export const CANAI_BOARD_REL = `${CANAI_FOLDER_DIR}/Board/board.json`
export const CANAI_CONVERSATIONS_REL_DIR = `${CANAI_FOLDER_DIR}/Conversations`
export const CANAI_MEMORY_PROJECT_REL = `${CANAI_FOLDER_DIR}/Memory/project-memory.md`
export const CANAI_MEMORY_PERSONAL_REL = `${CANAI_FOLDER_DIR}/Memory/assistant-notes.md`
export const CANAI_REFERENCES_REL_DIR = `${CANAI_FOLDER_DIR}/References`
export const CANAI_RESULTS_REL_DIR = `${CANAI_FOLDER_DIR}/Results`
export const CANAI_DOCUMENTS_REL_DIR = `${CANAI_FOLDER_DIR}/Documents`

const METADATA_REL_PATHS = new Set([
  CANAI_SENTINEL_NAME,
  CANAI_MANIFEST_NAME,
  CANAI_SENTINEL_REL.toLowerCase(),
  CANAI_MANIFEST_REL.toLowerCase(),
])

const MANAGED_SUBPATH_RE = /^(?:CanAI\/(?:Board|Conversations|Memory|Materials)|(?:Board|Conversations|Memory))\//iu

const normalizeRel = (relativePath: string) =>
  relativePath.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/\/+$/u, '')

const normalizeAbs = (value: string, platform: NodeJS.Platform) => {
  const resolved = path.resolve(value)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isCanaiRootEntry(name: string): boolean {
  return name.toLowerCase() === 'canai'
}

export function isCanaiMetadataRel(relativePath: string): boolean {
  return METADATA_REL_PATHS.has(normalizeRel(relativePath).toLowerCase())
}

export function isCanaiManagedPath(relativePath: string): boolean {
  return MANAGED_SUBPATH_RE.test(normalizeRel(relativePath))
}

export function expectedOwnExportPaths(id: string): string[] {
  if (id.startsWith('conversation:')) {
    const conversationId = id.slice('conversation:'.length)
    return /^[A-Za-z0-9_-]+$/u.test(conversationId)
      ? [`${CANAI_CONVERSATIONS_REL_DIR}/${conversationId}.md`, `Conversations/${conversationId}.md`]
      : []
  }
  if (id === 'personal-memory') return [CANAI_MEMORY_PERSONAL_REL, 'Memory/assistant-notes.md']
  if (id === 'project-memory') return [CANAI_MEMORY_PROJECT_REL, 'Memory/project-memory.md']
  if (id === 'board') return [CANAI_BOARD_REL, 'Board/board.json']
  return []
}

/**
 * Resolve `<root>/CanAI`, refusing symlinks or junctions at every step.
 * When `create` is false and `CanAI` does not exist yet, returns `null`.
 */
export async function assertSafeCanaiDir(
  root: string,
  create: boolean,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const dir = path.join(root, CANAI_FOLDER_DIR)
  const checkExisting = async () => {
    const real = await fs.realpath(dir)
    if (normalizeAbs(real, platform) !== normalizeAbs(dir, platform)) {
      throw new Error('CanAI directory must not use symbolic links or junctions')
    }
  }
  const before = await fs.lstat(dir).catch(error =>
    (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? null : Promise.reject(error),
  )
  if (!before) {
    if (!create) return null
    await fs.mkdir(dir, { recursive: true })
    const after = await fs.lstat(dir)
    if (!after.isDirectory() || after.isSymbolicLink()) {
      throw new Error('CanAI directory must not use symbolic links or junctions')
    }
    await checkExisting()
    return dir
  }
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error('CanAI directory must not use symbolic links or junctions')
  }
  await checkExisting()
  return dir
}
