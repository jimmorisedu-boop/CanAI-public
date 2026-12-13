import { useEffect, useMemo, useRef, useState } from 'react'
import { useT, type Translate } from '../../i18n/context'
import type { PromptChatMessage, ProjectContextSource } from '../../spaces/canvas/promptChatTypes'
import { workspaceFiles, workspacePersonalMemory } from './api'
import { openWorkspaceDraft } from './draftBus'
import { IconImage, IconMemory } from '../../ui/icons'
import { folderImageChecksum } from '../../spaces/canvas/assistantEntityChips'
import { previewFolderReference } from '../../spaces/canvas/folderActionClient'
import { FolderReferencePreview } from '../../spaces/canvas/FolderReferencePreview'
import { FolderSourceImageButton } from '../../spaces/canvas/FolderSourceImageButton'
import { requestPromptChatDrop } from '../../spaces/canvas/promptChatDropBus'

export function formatSourceExcerpt(text: string, t: Translate): string {
  const original = /^Verified original PPTX image\. Source ([^;\n]+); archive entry ([^;\n]+); slides ([^.\n]+)\.?$/u.exec(text.trim())
  if (original) {
    return t('Verified original PPTX image · Source: {0} · Entry: {1} · Slides: {2}', {
      0: original[1]!,
      1: original[2]!,
      2: original[3]!,
    })
  }
  const fileWithRange = /^File report: ([^\n;]+); document characters (\d+)[–-](\d+)\n([\s\S]*)$/u.exec(text)
  if (fileWithRange) {
    return `${t('File report · Model: {0} · Characters: {1}–{2}', { 0: fileWithRange[1]!, 1: fileWithRange[2]!, 2: fileWithRange[3]! })}\n${fileWithRange[4]}`
  }
  const fileSimple = /^File report: ([^\n;]+)\n([\s\S]*)$/u.exec(text)
  if (fileSimple) {
    return `${t('File report · Model: {0}', { 0: fileSimple[1]! })}\n${fileSimple[2]}`
  }
  const analysisWithRange = /^Analysis model: ([^\n;]+); document characters (\d+)[–-](\d+)\n([\s\S]*)$/u.exec(text)
  if (analysisWithRange) {
    return `${t('Analysis model: {0} · Characters: {1}–{2}', { 0: analysisWithRange[1]!, 1: analysisWithRange[2]!, 2: analysisWithRange[3]! })}\n${analysisWithRange[4]}`
  }
  const analysisSimple = /^Analysis model: ([^\n;]+)\n([\s\S]*)$/u.exec(text)
  if (analysisSimple) {
    return `${t('Analysis model: {0}', { 0: analysisSimple[1]! })}\n${analysisSimple[2]}`
  }
  if (text.trim() === 'prepared for separate analysis') {
    return t('Prepared for separate analysis')
  }
  return text
}

export function AssistantProjectSources({ projectId, message, canRemember = false, previewFolderImages = false }: {
  projectId: string; message: PromptChatMessage; canRemember?: boolean; previewFolderImages?: boolean
}) {
  const t = useT()
  const ready = message.status === 'done' && Boolean(message.reply)
  const originalCandidates = useMemo(
    () => (previewFolderImages && ready && message.originalSelection?.status === 'ambiguous'
      ? message.originalSelection.candidates
      : []),
    [previewFolderImages, ready, message.originalSelection],
  )
  const [preview, setPreview] = useState<{ source: ProjectContextSource; text: string } | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [choosingOriginal, setChoosingOriginal] = useState(() => originalCandidates.length > 0)
  const [originalPreviews, setOriginalPreviews] = useState<(string | undefined)[]>([])
  const [originalErrors, setOriginalErrors] = useState<string[]>([])
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
  const generation = useRef(0)
  useEffect(() => { generation.current++; setPreview(null); setError(''); setLoading(false); setLightboxIndex(null); return () => { generation.current++ } }, [projectId, message.id])
  useEffect(() => {
    setChoosingOriginal(originalCandidates.length > 0)
    setLightboxIndex(null)
  }, [message.id, originalCandidates.length])
  useEffect(() => {
    if (!choosingOriginal || !originalCandidates.length) {
      setOriginalPreviews([])
      setOriginalErrors([])
      return
    }
    const controller = new AbortController()
    const urls: string[] = []
    setOriginalPreviews(Array(originalCandidates.length).fill(undefined))
    setOriginalErrors(Array(originalCandidates.length).fill(''))
    void Promise.all(originalCandidates.map(async (asset, index) => {
      try {
        const blob = await previewFolderReference(projectId, {
          path: asset.path,
          kind: 'image',
          role: asset.label,
          checksum: asset.checksum,
        }, controller.signal)
        controller.signal.throwIfAborted()
        const url = URL.createObjectURL(blob)
        urls.push(url)
        if (!controller.signal.aborted) {
          setOriginalPreviews(current => {
            const next = [...current]
            next[index] = url
            return next
          })
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setOriginalErrors(current => {
            const next = [...current]
            next[index] = err instanceof Error ? err.message : t('Preview unavailable')
            return next
          })
        }
      }
    }))
    return () => {
      controller.abort()
      for (const url of urls) URL.revokeObjectURL(url)
      setOriginalPreviews([])
    }
  }, [choosingOriginal, originalCandidates, projectId, t])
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
  const imageChecksum = preview && previewFolderImages && folderImageChecksum(preview.source)
  if (!message.projectMemoryFailed && !message.contextSources?.length && !(ready && canRemember && message.contextHash) && originalCandidates.length === 0) return null
  return <div className="assistant-project-sources">
    {originalCandidates.length > 0 && <details
      open={choosingOriginal}
      onToggle={event => setChoosingOriginal(event.currentTarget.open)}>
      <summary>{t('Choose original packaging')}</summary>
      {choosingOriginal && <ul className="assistant-folder-reference-grid" aria-label={t('Original packaging')}>
        {originalCandidates.map((asset, index) => {
          const name = asset.path.split('/').at(-1) || asset.label
          const caption = [asset.sku, name, t('Slide {0}', { 0: asset.source.slideNumbers.join(', ') })].filter(Boolean).join(' · ')
          const src = originalPreviews[index]
          return <li key={asset.path}>
            <figure>
              <button
                type="button"
                className="assistant-folder-reference-image"
                title={caption}
                aria-label={`${t('Preview')} ${name}. ${caption}`}
                aria-haspopup="dialog"
                onClick={() => setLightboxIndex(index)}
              >
                {src ? <img src={src} alt={name} /> : <span><IconImage size={18} /></span>}
              </button>
              <figcaption title={caption}>{caption}</figcaption>
            </figure>
          </li>
        })}
      </ul>}
    </details>}
    {lightboxIndex !== null && originalCandidates[lightboxIndex] && <FolderReferencePreview
      references={originalCandidates.map(asset => ({
        path: asset.path,
        kind: 'image',
        role: [asset.sku, asset.label, t('Slide {0}', { 0: asset.source.slideNumbers.join(', ') })].filter(Boolean).join(' · '),
      }))}
      previews={originalPreviews}
      index={lightboxIndex}
      status={originalPreviews[lightboxIndex] ? undefined : (originalErrors[lightboxIndex] || t('Loading original preview…'))}
      onIndex={setLightboxIndex}
      onClose={() => setLightboxIndex(null)}
      onMention={() => {
        const asset = originalCandidates[lightboxIndex]
        if (!asset) return
        requestPromptChatDrop({ kind: 'text', text: t('Use the original packaging from {0}.', { 0: asset.path }), deduplicate: true })
        setLightboxIndex(null)
      }}
    />}
    {message.projectMemoryFailed && <p role="status">{t('Project memory was not updated.')}</p>}
    {Boolean(message.contextSources?.length) && (() => {
      const list = message.contextSources!
      const totals = new Map<string, number>()
      for (const s of list) totals.set(`${s.scope}:${s.materialId}`, (totals.get(`${s.scope}:${s.materialId}`) ?? 0) + 1)
      const seen = new Map<string, number>()
      return <details>
        <summary>{t('Project sources · {0}', { 0: list.length })}</summary>
        {list.map((source, index) => {
          const key = `${source.scope}:${source.materialId}`
          const partIndex = (seen.get(key) ?? 0) + 1
          seen.set(key, partIndex)
          const partSuffix = (totals.get(key) ?? 0) > 1 ? ` #${partIndex}` : ''
          return <button type="button" className="ui-btn quiet" key={`${source.materialId}:${source.start}`} disabled={loading} onClick={() => { void show(source) }}>
            {`S${index + 1} · ${source.title}${partSuffix} · `}{source.scope === 'board' ? t('On board') : source.scope === 'folder' ? t('Project folder') : t('Version {0}', { 0: source.revision })}
          </button>
        })}
      </details>
    })()}
    {preview && <section aria-label={t('Source excerpt')}>
      <strong>{preview.source.title} · {preview.source.scope === 'board' ? t('On board') : preview.source.scope === 'folder' ? t('Project folder') : t('Version {0}', { 0: preview.source.revision })}</strong>
      <pre>{formatSourceExcerpt(preview.text, t)}</pre>
      {imageChecksum && <FolderSourceImageButton key={`${preview.source.title}:${imageChecksum}`} projectId={projectId}
        path={preview.source.title} checksum={imageChecksum} label={t('Preview original image')} className="ui-btn quiet" />}
      <button type="button" className="ui-btn quiet" onClick={() => setPreview(null)}>{t('Close source')}</button>
    </section>}
    {ready && canRemember && message.contextHash && <button type="button" className="ui-btn quiet assistant-memory-save" aria-label={t('Save to project memory…')} title={t('Save to project memory…')} onClick={() => {
      const opened = openWorkspaceDraft(projectId, { title: t('Project memory'), kind: 'memory', format: 'markdown', text: message.reply! })
      if (!opened) setError(t('Open project materials to add this reply as a memory note.'))
    }}><IconMemory size={14} />{t('Save to memory')}</button>}
    {error && <p role="status">{error}</p>}
  </div>
}
