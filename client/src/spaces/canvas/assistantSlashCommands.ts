export type AssistantSlashActionId =
  | 'plan'
  | 'work'
  | 'new'
  | 'compact'
  | 'memory'
  | 'attach'
  | 'expand'
  | 'profile'
  | 'macro'
  | 'compare'
  | 'qa'
  | 'recipe'
  | 'clear'

export interface AssistantSlashCommand {
  id: AssistantSlashActionId
  command: `/${AssistantSlashActionId}`
  label: string
  description: string
  shortcut?: string
}

export const ASSISTANT_SLASH_COMMANDS: readonly AssistantSlashCommand[] = [
  { id: 'plan', command: '/plan', label: 'Plan mode', description: 'Inspect sources and build a read-only plan before acting' },
  { id: 'work', command: '/work', label: 'Work mode', description: 'Apply edits, packages, and studio actions directly' },
  { id: 'new', command: '/new', label: 'New chat', description: 'Start a fresh assistant conversation' },
  { id: 'compact', command: '/compact', label: 'Compact memory', description: 'Summarize older turns to free context room' },
  { id: 'memory', command: '/memory', label: 'Board memory', description: 'Toggle automatic board memory for this project' },
  { id: 'attach', command: '/attach', label: 'Attach selection', description: 'Use selected canvas cards in this turn' },
  { id: 'expand', command: '/expand', label: 'Workbench view', description: 'Expand or collapse the two-column assistant workbench' },
  { id: 'profile', command: '/profile', label: 'Switch profile', description: 'Cycle through saved studio assistant profiles' },
  { id: 'macro', command: '/macro', label: 'Insert macro', description: 'Pick a saved canvas or assistant workflow macro' },
  { id: 'compare', command: '/compare', label: 'Compare selected', description: 'Open side-by-side comparison for selected cards' },
  { id: 'qa', command: '/qa', label: 'Brief QA review', description: 'Inspect selected visual results against the brief' },
  { id: 'recipe', command: '/recipe', label: 'Studio recipes', description: 'Apply a studio recipe or save the current draft' },
  { id: 'clear', command: '/clear', label: 'Clear composer', description: 'Reset the message draft in the composer' },
]

export interface SlashTriggerState {
  active: boolean
  query: string
}

export function parseSlashCommandTrigger(text: string): SlashTriggerState {
  const match = /^\s*\/([^\s]*)$/u.exec(text)
  if (!match) return { active: false, query: '' }
  return { active: true, query: match[1] ?? '' }
}

export function filterSlashCommands(query: string): AssistantSlashCommand[] {
  const normalized = query.trim().toLowerCase().replace(/^\//u, '')
  if (!normalized) return [...ASSISTANT_SLASH_COMMANDS]
  const starts: AssistantSlashCommand[] = []
  const contains: AssistantSlashCommand[] = []
  for (const item of ASSISTANT_SLASH_COMMANDS) {
    const idLower = item.id.toLowerCase()
    const hay = `${item.command} ${item.label} ${item.description}`.toLowerCase()
    if (idLower.startsWith(normalized)) starts.push(item)
    else if (hay.includes(normalized)) contains.push(item)
  }
  return [...starts, ...contains]
}

export function matchExactSlashCommand(text: string): AssistantSlashCommand | null {
  const trimmed = text.trim().toLowerCase()
  if (!trimmed.startsWith('/')) return null
  return ASSISTANT_SLASH_COMMANDS.find((item) => item.command === trimmed) ?? null
}
