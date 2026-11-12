/** Curated shared project facts. No filesystem, provider calls, or model authority. */
export const PROJECT_MEMORY_MARKER = '<!-- CANAI_PROJECT_MEMORY_V1 -->'
const STATE_MARKER = '\n<!-- CANAI_PROJECT_MEMORY_STATE\n'
export const PROJECT_MEMORY_SEED = `${PROJECT_MEMORY_MARKER}\n# Project memory\n\nImportant decisions, requirements and open questions from current user messages. Shared with board participants.\n${STATE_MARKER}{"version":1,"facts":[],"applied":[]}\n-->\n`
export const PROJECT_MEMORY_REQUEST = 'canai_project_memory_init_v1'
export interface MemoryFact {
  id: string; kind: 'requirement' | 'decision' | 'question'; key: string
  text: string; quote: string; author: string; at: number; source: string
}
export interface MemoryUpdate { kind: MemoryFact['kind']; key: string; text: string; quote: string; replaces?: string }
interface MemoryState { version: 1; facts: MemoryFact[]; applied: string[] }
export function projectMemoryInstruction(enabled: boolean): string {
  return `[AUTOMATIC PROJECT MEMORY: ${enabled ? 'ENABLED — SHARED WITH BOARD PARTICIPANTS' : 'DISABLED'}]`
}
const sensitive = /(?:-----BEGIN|\b(?:sk-|AIza|ghp_|github_pat_)[A-Za-z0-9_-]{12,}|(?:api[_ -]?key|password|парол\p{L}*|secret|access[_ -]?token|refresh[_ -]?token)\s*[:=]|\bBearer\s+\S+|https?:\/\/[^\s/]+:[^\s@]+@)/iu
const optOut = /(?:не\s+(?:запоминай|сохраняй|публикуй)|не\s+(?:надо|нужно)\s+(?:запоминать|сохранять)|(?:do\s+not|don't|don’t)\s+(?:remember|save|share)|off\s+the\s+record|конфиденциально|это\s+личное)/iu
const acknowledgement = /^(?:да|нет|ага|угу|ок(?:ей)?|хорошо|понятно|спасибо|yes|no|ok(?:ay)?|sure|thanks?)[.!?…\s]*$/iu
const normalize = (text: string) => text.replace(/\r\n?/gu, '\n').normalize('NFC')
/** Strict JSON only. Never extract writes from prose, tool output, or salvaged JSON. */
export function memoryUpdates(response: string, userText: string): MemoryUpdate[] {
  if (optOut.test(userText)) return []
  let value: unknown
  try { value = JSON.parse(response.trim().replace(/^```json\s*\n([\s\S]*)\n```$/u, '$1')) } catch { return [] }
  if (!value || typeof value !== 'object' || !('memoryUpdates' in value) || !Array.isArray(value.memoryUpdates)) return []
  // Quoted documents/code are task data, not a human decision to publish.
  const direct = normalize(userText).split('\n\nText references:\n')[0].replace(/```[\s\S]*?```/gu, '').split('\n').filter(line => !/^\s*>/u.test(line)).join('\n')
  const result: MemoryUpdate[] = []
  for (const row of value.memoryUpdates.slice(0, 6)) {
    if (!row || typeof row !== 'object') continue
    const { kind, key, text, quote, replaces } = row as Record<string, unknown>
    if (!['requirement', 'decision', 'question'].includes(String(kind)) || typeof key !== 'string' || !/^[a-z][a-z0-9_.-]{2,63}$/u.test(key)
      // Short facts such as "4K" and "фон синий" still have exact human evidence.
      || typeof text !== 'string' || !text.trim() || text.length > 300
      || typeof quote !== 'string' || !quote.trim() || quote.length > 600 || acknowledgement.test(quote.trim())
      || !direct.includes(normalize(quote)) || sensitive.test(text + '\n' + quote)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text + quote)) continue
    if (replaces !== undefined && !/(?:вместо|замен\p{L}*|исправ\p{L}*|теперь|передумал\p{L}*|больше не|меняем|меня[ею]м|replace|instead|change|correction|no longer)/iu.test(direct)) continue
    result.push({ kind: kind as MemoryFact['kind'], key, text: text.trim(), quote: normalize(quote),
      ...(typeof replaces === 'string' && /^fact_[a-f0-9]{24}$/u.test(replaces) ? { replaces } : {}) })
  }
  return result
}
const escape = (text: string) => text.replace(/[<>]/gu, char => char === '<' ? '&lt;' : '&gt;').replace(/\n/gu, ' ')
function render(state: MemoryState): string {
  const lines = [PROJECT_MEMORY_MARKER, '# Project memory', '', 'Important decisions, requirements and open questions from current user messages. Shared with board participants.', '']
  for (const [kind, title] of [['requirement', 'Requirements'], ['decision', 'Decisions'], ['question', 'Open questions']] as const) {
    lines.push(`## ${title}`, '')
    for (const fact of [...state.facts].reverse().filter(fact => fact.kind === kind)) {
      lines.push(`- **${escape(fact.text)}** [${fact.id}; ${fact.key}]`, `  Source (${escape(fact.author)}, ${new Date(fact.at).toISOString()}): “${escape(fact.quote)}”`, '')
    }
  }
  return lines.join('\n') + STATE_MARKER + JSON.stringify(state).replace(/</gu, '\\u003c') + '\n-->\n'
}
export function projectMemoryExcerpt(text: string): string {
  return text.startsWith(PROJECT_MEMORY_MARKER) ? text.split(STATE_MARKER)[0] : text
}
function read(text: string): MemoryState {
  if (text === PROJECT_MEMORY_SEED) return { version: 1, facts: [], applied: [] }
  const start = text.indexOf(STATE_MARKER)
  if (start < 0 || !text.endsWith('\n-->\n') || text.length > 160_000) throw new Error('Project memory was edited manually. Automatic updates are paused; keep or restore its previous version.')
  const state = JSON.parse(text.slice(start + STATE_MARKER.length, -5)) as MemoryState
  if (state.version !== 1 || !Array.isArray(state.facts) || state.facts.length > 100 || !Array.isArray(state.applied) || state.applied.length > 1_000 || render(state) !== text) throw new Error('Project memory was edited manually. Automatic updates are paused.')
  return state
}
/** Read-only presentation of intact automatic memory; manual text stays in the editor. */
export function projectMemoryFacts(text: string): MemoryFact[] | null {
  if (!text.startsWith(PROJECT_MEMORY_MARKER)) return null
  try { return read(text).facts } catch { return null }
}
export function mergeProjectMemory(text: string, updates: MemoryUpdate[], provenance: { id: (index: number) => string; author: string; at: number; source: string; allowedReplacements: ReadonlySet<string> }): string {
  const state = read(text)
  if (!updates.length || state.applied.includes(provenance.id(0))) return text
  if (state.applied.length >= 1_000) throw new Error('Project memory needs review before further automatic updates.')
  for (const [index, update] of updates.entries()) {
    const id = provenance.id(index)
    if (state.facts.some(fact => fact.id === id || (fact.key === update.key && fact.quote === update.quote))) continue
    if (update.replaces) {
      if (!provenance.allowedReplacements.has(update.replaces)) continue
      const old = state.facts.findIndex(fact => fact.id === update.replaces && fact.key === update.key)
      if (old < 0) continue // stale correction must never erase a newer decision
      state.facts.splice(old, 1)
    }
    if (state.facts.length >= 100) throw new Error('Project memory is full. Review or archive it before adding more facts.')
    const kind = !update.replaces && state.facts.some(fact => fact.key === update.key) ? 'question' : update.kind
    state.facts.push({ id, kind, key: update.key, text: update.text, quote: update.quote,
      author: provenance.author, at: provenance.at, source: provenance.source })
  }
  state.applied.push(provenance.id(0))
  return render(state)
}
