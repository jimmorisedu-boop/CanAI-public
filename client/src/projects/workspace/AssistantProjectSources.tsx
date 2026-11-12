import { useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n/context'
import type { PromptChatMessage, ProjectContextSource } from '../../spaces/canvas/promptChatTypes'
import { workspaceFiles, workspacePersonalMemory } from './api'
import { openWorkspaceDraft } from './draftBus'
import { IconMemory } from '../../ui/icons'

export function AssistantProjectSources({ projectId, message, canRemember = false }: {
  projectId: string; message: PromptChatMessage; canRemember?: boolean
}) {
  const t = useT()
  const [preview, setPreview] = useState<{ source: ProjectContextSource; text: string } | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  useEffect(() => { generation.current++; setPreview(null); setError(''); setLoading(false); return () => { generation.current++ } }, [projectId, message.id])
  async function show(source: ProjectContextSource) {
    const ticket = ++generation.current
    setLoading(true)
    setError('')
    try {
      if (source.scope === 'folder' || source.scope === 'board') {
        if (typeof source.excerpt !== 'string' || source.excerpt.length !== source.end - source.start) throw new Error(t('This source version is no longer available.'))
        if (ticket === generation.current) setPreview({ source, text: source.excerpt })
        return
      }
      const result = source.scope === 'personal'
        ? { versions: [await workspacePersonalMemory(projectId).entry(source.materialId)] }
        : await workspaceFiles.versions(projectId, source.materialId)
      const version = result.versions.find(item => item.revision === source.revision && item.checksum === source.checksum)
      if (!version) throw new Error(t('This source version is no longer available.'))
      if (ticket === generation.current) setPreview({ source, text: version.text.slice(source.start, source.end) })
    } catch (error) { if (ticket === generation.current) setError(error instanceof Error ? error.message : t('Could not load source')) }
    finally { if (ticket === generation.current) setLoading(false) }
  }
  const ready = message.status === 'done' && Boolean(message.reply)
  if (!message.projectMemoryFailed && !message.contextSources?.length && !(ready && canRemember && message.contextHash)) return null
  return <div className="assistant-project-sources">
    {message.projectMemoryFailed && <p role="status">{t('Project memory was not updated. Open Project materials to review its latest version.')}</p>}
    {Boolean(message.contextSources?.length) && <details>
      <summary>{t('Project sources · {0}', { 0: message.contextSources!.length })}</summary>
      {message.contextSources!.map((source, index) => <button type="button" className="ui-btn quiet" key={`${source.materialId}:${source.start}`} disabled={loading} onClick={() => { void show(source) }}>
        {`S${index + 1} · ${source.title} · `}{source.scope === 'board' ? t('On board') : source.scope === 'folder' ? t('Project folder') : t('Version {0}', { 0: source.revision })}
      </button>)}
    </details>}
    {preview && <section aria-label={t('Source excerpt')}>
      <strong>{preview.source.title} · {preview.source.scope === 'board' ? t('On board') : preview.source.scope === 'folder' ? t('Project folder') : t('Version {0}', { 0: preview.source.revision })}</strong>
      <pre>{preview.text}</pre>
      <button type="button" className="ui-btn quiet" onClick={() => setPreview(null)}>{t('Close source')}</button>
    </section>}
    {ready && canRemember && message.contextHash && <button type="button" className="ui-btn quiet assistant-memory-save" aria-label={t('Save to project memory…')} title={t('Save to project memory…')} onClick={() => {
      const opened = openWorkspaceDraft(projectId, { title: t('Project memory'), kind: 'memory', format: 'markdown', text: message.reply! })
      if (!opened) setError(t('Open project materials to add this reply as a memory note.'))
    }}><IconMemory size={14} />{t('Save to memory')}</button>}
    {error && <p role="status">{error}</p>}
  </div>
}
