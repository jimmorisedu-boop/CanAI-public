import { useEffect, useRef, useState } from 'react'
import { useT } from '../../i18n/context'
import { systemErrorMessage } from '../../ui/systemMessage'
import type { PersonalMemory, PersonalMemoryTransport } from './personalMemoryTransport'

export function PersonalMemoryPanel({ transport }: { transport: PersonalMemoryTransport }) {
  const t = useT()
  const [memory, setMemory] = useState<PersonalMemory | null>(null)
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState('')
  const [removed, setRemoved] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    const ticket = ++generation.current
    setMemory(null); setNotice(''); setSaving(false)
    void transport.load().then(value => { if (generation.current === ticket) setMemory(value) })
      .catch(error => { if (generation.current === ticket) setNotice(systemErrorMessage(error, t('Could not load personal memory'))) })
    return () => { generation.current++ }
  }, [transport, t])
  async function update(patch: Parameters<PersonalMemoryTransport['update']>[0]) {
    if (!memory || saving) return
    const previous = memory
    const ticket = ++generation.current
    setSaving(true); setNotice('')
    setMemory({ ...memory, ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }), entries: memory.entries.map(entry => entry.id === patch.entryId ? { ...entry, state: patch.state ?? entry.state } : entry) })
    try {
      const value = await transport.update(patch)
      if (generation.current === ticket) setMemory(value)
    } catch (error) {
      if (generation.current === ticket) { setMemory(previous); setNotice(systemErrorMessage(error, t('Could not update personal memory'))) }
    } finally { if (generation.current === ticket) setSaving(false) }
  }
  const entries = [...(memory?.entries ?? [])].reverse().filter(entry => (entry.state === 'hidden') === removed
    && (!query.trim() || `${entry.title}\n${entry.text}`.toLocaleLowerCase().includes(query.toLocaleLowerCase().trim())))
  return <section className="workspace-personal-memory" aria-label={t('Personal memory')}>
    <header><h3>{t('Personal memory')} <span>{t('Only you')}</span></h3>
      <p>{t('Private excerpts from completed chats help the Assistant remember context. They are separate from shared project memory.')}</p>
    </header>
    {memory && <label className="workspace-memory-toggle"><input type="checkbox" checked={memory.enabled} disabled={saving} onChange={event => { void update({ enabled: event.target.checked }) }} />{t('Use and remember chats')}</label>}
    <p className="workspace-memory-hint">{t('With Board memory on, completed conversations are remembered automatically. When this switch is off, personal notes are neither saved nor included in new requests.')}</p>
    {(notice || memory?.notice) && <p className="workspace-conflict" role="alert">{notice || t(memory!.notice!)}</p>}
    <div className="workspace-memory-tools">
      <input aria-label={t('Search personal memory')} placeholder={t('Search personal memory')} value={query} onChange={event => setQuery(event.target.value)} />
      <label><input type="checkbox" checked={removed} onChange={event => setRemoved(event.target.checked)} />{t('Show removed notes')}</label>
      <button type="button" className="ui-btn quiet" disabled={saving} onClick={() => {
        const ticket = ++generation.current
        void transport.load().then(value => { if (ticket === generation.current) { setMemory(value); setNotice('') } }).catch(error => { if (ticket === generation.current) setNotice(systemErrorMessage(error, t('Could not load personal memory'))) })
      }}>{t('Refresh')}</button>
    </div>
    {!memory && !notice && <p role="status">{t('Loading…')}</p>}
    {memory && entries.length === 0 && <p className="workspace-empty">{t('No remembered conversations yet.')}</p>}
    <ul className="workspace-memory-entries">{entries.slice(0, 200).map(entry => <li key={entry.id}>
      <details><summary>{entry.title} <time>{new Date(entry.createdAt).toLocaleDateString()}</time></summary><pre>{entry.text}</pre></details>
      <button type="button" className="ui-btn quiet" disabled={saving} onClick={() => { void update({ entryId: entry.id, state: removed ? 'active' : 'hidden' }) }}>{removed ? t('Restore') : t('Remove from memory')}</button>
    </li>)}</ul>
    {entries.length > 200 && <p className="workspace-memory-hint">{t('Search to narrow the list.')}</p>}
  </section>
}
