import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config.js'

let cachedToken: string | null = null

function tokenFilePath(): string {
  return path.join(path.dirname(config.settingsFile), 'mcp-token')
}

function tokenDigest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function isValidToken(value: string): boolean {
  return value.length >= 24 && value.length <= 256 && /^[A-Za-z0-9_-]+$/u.test(value)
}

export async function ensureMcpAuthToken(filePath = tokenFilePath()): Promise<string> {
  try {
    const existing = (await fs.readFile(filePath, 'utf8')).trim()
    if (isValidToken(existing)) {
      cachedToken = existing
      return existing
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  const token = randomBytes(32).toString('base64url')
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.writeFile(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmp, filePath)
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {})
  }
  cachedToken = token
  return token
}

export function getCachedMcpAuthToken(): string | null {
  return cachedToken
}

export function verifyMcpBearerHeader(header: string | undefined, expected: string): boolean {
  if (typeof header !== 'string' || !expected) return false
  const match = /^Bearer\s+(.+)$/iu.exec(header.trim())
  if (!match) return false
  const provided = match[1].trim()
  if (!provided || provided.length > 256) return false
  return timingSafeEqual(tokenDigest(provided), tokenDigest(expected))
}
