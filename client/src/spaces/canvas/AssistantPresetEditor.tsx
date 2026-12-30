import { useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, type AssistantDoc, type AssistantPreset } from '../../api'
import type { CatalogModel } from '../../types'
import { IconClose, IconLLM, IconTrash, IconUpload } from '../../ui/icons'
import { useDialogFocus } from '../../ui/dialogFocus'
import { showErrorToast } from './toastBus'
import { AssistantKnowledgeDraft } from './assistantKnowledgeDraft'
import { askConfirm } from '../../ui/confirmBus'
import { useT } from '../../i18n/context.js'


// Окно помощника: имя, инструкции (системный промпт), модель и документы.
// Нодовых скриптов здесь больше нет — решение пользователя 18.08.2026: нужно
// простое «включил — работает эта модель с этими инструкциями».
//
// Окно — тот же материал, что у «Поделиться» (.app-dialog*, см. share.css):
// липкая шапка с иконкой, заголовком и крестиком, прокручиваемое тело, ряд
// действий внизу. Своё окно я сперва собрал из .settings-modal, и оно
// выбилось из общего вида — крестик уехал под заголовок, а высота вылезла за
// экран.
//
// ⚠️ Рисуем ПОРТАЛОМ в body. У промпт-бара есть backdrop-filter, а он делает
// элемент containing block для position: fixed внутри — окно отсчитывалось от
// бара, а не от экрана, и уезжало вниз за край (жалоба 18.08.2026).

// ⚠️ Столько же знаков инструкций хранит сервер (MAX_INSTRUCTIONS_CHARS в
// server/src/assistantLimits.ts). Раньше у поля предела не было вовсе, и всё
// сверх серверного молча отрезалось при сохранении: человек видел в поле
// полный текст, а помощник работал с обрезанным. Поле считает единицами
// UTF-16, сервер — знаками; знаков не бывает больше, поэтому всё, что
// поместилось в поле, сервер сохранит целиком. Общего модуля у приложения и
// сервера нет — числа сверяет сторож в server/src/assistantsExchange.test.ts.
const INSTRUCTIONS_LIMIT = 24_000

export function AssistantPresetEditor({
  preset,
  models,
  onClose,
  onSaved,
  onDeleted,
}: {
  preset: AssistantPreset | null
  models: CatalogModel[]
  onClose(): void
  onSaved(saved: AssistantPreset): void
  onDeleted(id: string): void
}) {
  const t = useT()
  const textModels = models.filter((model) => model.kind === 'text' && (!model.lifecycle || model.lifecycle === 'active') && !model.canvasHidden)
  const [name, setName] = useState(preset?.name ?? '')
  const [instructions, setInstructions] = useState(preset?.instructions ?? '')
  const [modelId, setModelId] = useState(preset?.modelId ?? textModels[0]?.id ?? 'gemini')
  const [docs, setDocs] = useState<AssistantDoc[]>(preset?.docs ?? [])
  const [knowledge] = useState(() => new AssistantKnowledgeDraft(preset?.docs ?? []))
  const [busy, setBusy] = useState(false)
  const [id, setId] = useState<string | null>(preset?.id ?? null)
  const fileRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useDialogFocus(dialogRef, () => { if (!busy) onClose() })

  async function save(): Promise<AssistantPreset> {
    const { preset: saved } = await api.saveAssistant({ id, name, instructions, modelId })
    setId(saved.id)
    return saved
  }

  async function submit(): Promise<void> {
    if (busy) return
    setBusy(true)
    try {
      const saved = await save()
      const savedDocs = await knowledge.commit(saved.id, { add: api.addAssistantDoc, remove: api.removeAssistantDoc })
      onSaved({ ...saved, docs: savedDocs })
      onClose()
    } catch (error) {
      showErrorToast(error instanceof Error ? error.message : t('Failed to save assistant'))
    } finally {
      setDocs(knowledge.documents)
      setBusy(false)
    }
  }

  // Документ читаем ТЕКСТОМ: разбирать pdf и docx нечем, и принять такой файл
  // молча значило бы отдать модели мусор вместо знаний.
  async function attach(files: FileList | null): Promise<void> {
    if (!files || files.length === 0 || busy) return
    setBusy(true)
    try {
      // Upload only reads the local draft. Cancel must not create a profile or
      // change an existing profile's knowledge behind the editor.
      for (const file of Array.from(files)) {
        const text = await file.text()
        if (!text.trim()) {
          showErrorToast(t('"{0}" is empty or not text', { 0: file.name }))
          continue
        }
        knowledge.attach(file.name, text)
        setDocs(knowledge.documents)
      }
    } catch (error) {
      showErrorToast(error instanceof Error ? error.message : t('Failed to attach file'))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  function detach(doc: AssistantDoc): void {
    if (busy) return
    knowledge.detach(doc.id)
    setDocs(knowledge.documents)
  }

  return createPortal(
    <div className="app-dialog-backdrop" onClick={() => { if (!busy) onClose() }}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="app-dialog assistant-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="app-dialog-hero">
          <div className="app-dialog-icon"><IconLLM size={21} /></div>
          <div>
            <h2 id={titleId}>{preset ? t('Assistant') : t('New assistant')}</h2>
            <p>{t('Instructions, model, and documents. Activate the assistant from its row.')}</p>
          </div>
          <button type="button" className="app-dialog-close" disabled={busy} onClick={onClose} aria-label={t('Close')}>
            <IconClose size={16} />
          </button>
        </header>

        <label className="assistant-label" htmlFor={`${titleId}-name`}>{t('Name')}</label>
        <input
          id={`${titleId}-name`}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t('Name the assistant')}
          maxLength={80}
          autoFocus
        />

        <label className="assistant-label" htmlFor={`${titleId}-instructions`}>{t('Instructions')}</label>
        <textarea
          id={`${titleId}-instructions`}
          aria-label={t('Assistant instructions')}
          className="assistant-instructions"
          value={instructions}
          maxLength={INSTRUCTIONS_LIMIT}
          onChange={(event) => setInstructions(event.target.value)}
          placeholder={t('What does this assistant do? How should it behave? What should it avoid?')}
        />

        <label className="assistant-label" htmlFor={`${titleId}-model`}>{t('Model')}</label>
        <select
          id={`${titleId}-model`}
          value={modelId}
          onChange={(event) => setModelId(event.target.value)}
        >
          {textModels.length === 0
            ? <option value="gemini">Gemini 3.8 Flash</option>
            : textModels.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
        </select>

        <label className="assistant-label">{t('Knowledge')}</label>
        <p className="assistant-note">{t('The assistant receives text files together with its instructions.')}</p>
        {docs.length > 0 && (
          <ul className="assistant-docs">
            {docs.map((doc) => (
              <li key={doc.id}>
                <span title={doc.name}>{doc.name}</span>
                <small>{doc.chars.toLocaleString('en-US')} signs</small>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t('Remove {0}', { 0: doc.name })}
                  disabled={busy}
                  onClick={() => void detach(doc)}
                >
                  <IconTrash size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <input
          ref={fileRef}
          type="file"
          multiple
          accept=".txt,.md,.markdown,.json,.csv,.yaml,.yml,text/*"
          hidden
          onChange={(event) => void attach(event.target.files)}
        />
        <button
          type="button"
          className="editor-close assistant-upload"
          disabled={busy}
          onClick={() => fileRef.current?.click()}
        >
          <IconUpload size={16} />{t('Upload files')}
        </button>

        <div className="assistant-actions">
          <button type="button" className="generate" disabled={busy || !name.trim()} onClick={() => void submit()}>
            {busy ? t('Saving…') : t('Save')}
          </button>
          <button type="button" className="editor-close" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
          {id && (
            <button type="button"
              className="editor-close assistant-delete"
              disabled={busy}
              onClick={async () => {
                // Тот же переспрос, что в списке: помощник уносит с собой
                // инструкции и документы.
                const ok = await askConfirm({
                  title: `Delete "${name.trim() || "assistant"}"?`,
                  detail: docs.length > 0
                    ? `The instructions and ${docs.length} documents will disappear. It will not be possible to return it.`
                    : "The instructions will disappear. It will not be possible to return it.",
                  confirmLabel: "Delete",
                  cancelLabel: "Keep",
                  danger: true,
                })
                if (!ok) return
                await api.deleteAssistant(id).catch(() => {})
                onDeleted(id)
                onClose()
              }}
            >

              {t('Delete')}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}
