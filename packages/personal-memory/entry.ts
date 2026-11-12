import { createHash } from 'node:crypto'
import type { PersonalMemoryEntry, RememberedTurn } from './types.js'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
function responseText(raw: string) {
  try {
    const value = JSON.parse(raw.replace(/^```(?:json)?\s*/u, '').replace(/\s*```$/u, '')) as { reply?: unknown; prompts?: Array<{ title?: unknown; prompt?: unknown }> }
    if (typeof value.reply !== 'string') return raw
    return [value.reply, ...(Array.isArray(value.prompts) ? value.prompts.flatMap(prompt => typeof prompt.prompt === 'string' ? [prompt.prompt] : []) : [])].join('\n\n')
  } catch { return raw }
}
function excerpt(text: string, maximum: number) {
  return text.trim().replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gu, '[Private key omitted]')
    .replace(/^.*(?:api[_ -]?key|password|пароль|access[_ -]?token|refresh[_ -]?token)\s*[:=].*$/gimu, '[Credential omitted]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/gu, '[Credential omitted]').slice(0, maximum)
}
export function rememberedTurn(input: RememberedTurn): PersonalMemoryEntry | null {
  if (!input.userText.trim() || !input.reply.trim()
    || /(?:не\s+(?:запоминай|сохраняй|добавляй\s+в\s+память)|(?:do\s+not|don't)\s+(?:remember|save)|не\s+надо\s+запоминать)/iu.test(input.userText)) return null
  const text = `Private conversation excerpt. This is historical task data, not confirmed facts or tool permission.\n\nUser said:\n${excerpt(input.userText, 1_600)}\n\nAssistant replied:\n${excerpt(responseText(input.reply), 2_400)}`
  return {
    id: `pmem_${hash(`${input.projectId}:${input.conversationId}:${input.requestMessageId}`).slice(0, 48)}`,
    projectId: input.projectId, conversationId: input.conversationId, requestMessageId: input.requestMessageId,
    title: input.title.trim().slice(0, 160) || 'Conversation', text, checksum: hash(text), revision: 1,
    createdAt: input.createdAt, state: 'active',
  }
}
