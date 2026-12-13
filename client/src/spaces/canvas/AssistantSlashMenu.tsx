import React from 'react'
import { useT } from '../../i18n/context'
import type { AssistantSlashCommand } from './assistantSlashCommands'

export interface AssistantSlashMenuProps {
  commands: readonly AssistantSlashCommand[]
  activeIndex: number
  onSelect(command: AssistantSlashCommand): void
}

export function AssistantSlashMenu({ commands, activeIndex, onSelect }: AssistantSlashMenuProps) {
  const t = useT()
  if (commands.length === 0) return null

  return (
    <div className="codex-slash-menu" role="listbox" aria-label={t('Slash commands')}>
      {commands.map((command, index) => {
        const selected = index === activeIndex
        return (
          <button
            key={command.id}
            type="button"
            role="option"
            aria-selected={selected}
            className={`codex-slash-item${selected ? ' is-active' : ''}`}
            onMouseDown={(event) => {
              event.preventDefault()
              onSelect(command)
            }}
          >
            <code className="codex-slash-cmd">{command.command}</code>
            <span className="codex-slash-meta">
              <span className="codex-slash-label">{t(command.label)}</span>
              <span className="codex-slash-desc">{t(command.description)}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
