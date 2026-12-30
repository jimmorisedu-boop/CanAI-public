import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { notifySettingsSaved } from './settingsBus'
import { InlineNotice } from '../ui/InlineNotice'
import { useDialogFocus } from '../ui/dialogFocus'
import { askConfirm } from '../ui/confirmBus'
import { editorPathHint } from './editorPathHint'
import { FaceModelsSection } from './FaceModelsSection'
import { FalModelsSettingsSection } from './FalModelsSettingsSection'
import { MediaToolsSection } from './MediaToolsSection'
import { ExtractorLoginSection } from './ExtractorLoginSection'
import type { CookieMode } from './extractorLoginState'
import { NavigationSettingsSection } from './NavigationSettingsSection'
import { RemoteAccessSection } from './RemoteAccessSection'
import { DiagnosticsSection } from './DiagnosticsSection'
import { navigationModeStore, type NavigationMode } from './navigationMode'
import { BehaviorSettingsSection } from './BehaviorSettingsSection'
import { McpSettingsSection } from './McpSettingsSection'
import { LanguageSettingsSection } from './LanguageSettingsSection'
import { DesktopUpdateSection } from './DesktopUpdateSection'
import { useT } from '../i18n/context.js'
import type { CanAIIcon } from '../ui/icons'
import {
  IconClose,
  IconDownload,
  IconList,
  IconEdit,
  IconCoins,
  IconMcp,
  IconOpenExternal,
  IconSettings,
} from '../ui/icons'
import {
  SETTINGS_SECTIONS,
  resolveSettingsSection,
  type SettingsSectionId,
} from './settingsSections'
import {
  editorDisplayName,
  type FalConnectionState,
} from './settingsPresentation'
import { systemErrorMessage } from '../ui/systemMessage'
import type { DesktopUpdateGuardResult } from './desktopUpdateGuards'

// Иконки живут здесь, а список разделов — в settingsSections.ts: там он
// проверяется тестом, а сюда картинке и место.
//
// ⚠️ Храним КОМПОНЕНТЫ, а не готовые элементы: JSX на уровне модуля
// вычисляется при импорте, и прогон падает с «React is not defined». Тот же
// приём у NODE_META.icon в нодах.
const SECTION_ICONS: Record<SettingsSectionId, CanAIIcon> = {
  general: IconSettings,
  generation: IconCoins,
  mcp: IconMcp,
  editor: IconEdit,
  components: IconDownload,
  remote: IconOpenExternal,
  diagnostics: IconList,
}

export function shouldCloseSettingsAfterSave(removeKey: boolean): boolean {
  return !removeKey
}

export function SettingsModal({ hint, section: requestedSection, onClose }: {
  hint: string | null
  section?: SettingsSectionId
  onClose: () => void
}) {
  const t = useT()
  const dialogRef = useRef<HTMLDivElement>(null)
  const [editorPath, setEditorPath] = useState('')
  const [falKey, setFalKey] = useState('')
  const [falKeySet, setFalKeySet] = useState(false)
  const [falConnectionState, setFalConnectionState] = useState<FalConnectionState>('loading')
  const [falStatusDetail, setFalStatusDetail] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [optimiseLargeImages, setOptimiseLargeImages] = useState(false)
  const [editorStatus, setEditorStatus] = useState<string | null>(null)
  const [technicalOpen, setTechnicalOpen] = useState(false)
  const [confirmCostAboveUsd, setConfirmCostAboveUsd] = useState(1)
  const [tabletDailyGenerationLimit, setTabletDailyGenerationLimit] = useState(0)
  const [tabletApproveDailyLimit, setTabletApproveDailyLimit] = useState(0)
  const [shareLanAccess, setShareLanAccess] = useState(false)
  const [cookiesMode, setCookiesMode] = useState<CookieMode>('none')
  const [cookiesFile, setCookiesFile] = useState<string | null>(null)
  const [navigationMode, setNavigationMode] = useState<NavigationMode>(navigationModeStore.getSnapshot())
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null)
  const [platform, setPlatform] = useState<string | undefined>(undefined)
  const currentSnapshot = JSON.stringify({
    editorPath: editorPath.trim(),
    optimiseLargeImages,
    shareLanAccess,
    confirmCostAboveUsd,
    tabletDailyGenerationLimit,
    tabletApproveDailyLimit,
    cookiesMode,
    cookiesFile,
    navigationMode,
  })
  const isDirty = loaded && savedSnapshot !== null && currentSnapshot !== savedSnapshot
  const requestClose = () => {
    if (!isDirty) {
      onClose()
      return
    }
    void askConfirm({
      title: t('Discard unsaved changes?'),
      detail: t('Your changes in Settings have not been saved yet.'),
      confirmLabel: t('Discard'),
      cancelLabel: t('Stay'),
      danger: true,
    }).then((ok) => {
      if (ok) onClose()
    })
  }
  useDialogFocus(dialogRef, requestClose)
  // Подсказки путей у Windows и macOS разные, а формулировки живут отдельно —
  // чтобы их проверял тест, а не глаз в модалке.
  const pathHint = editorPathHint(platform)
  // Раздел выбирается один раз при открытии: перещёлкивать его под руками у
  // человека, который уже начал что-то править, нельзя.
  const [section, setSection] = useState<SettingsSectionId>(() => resolveSettingsSection(requestedSection))

  useEffect(() => {
    api.getSettings()
      .then((s) => {
        const nextEditorPath = s.externalEditorPath ?? ''
        const nextOptimise = s.optimiseLargeImages
        const nextConfirmCost = s.confirmCostAboveUsd
        const nextTabletDaily = s.tabletDailyGenerationLimit ?? 0
        const nextTabletApprove = s.tabletApproveDailyLimit ?? 0
        const nextShareLan = s.shareLanAccess === true
        const nextCookiesMode = s.extractorCookiesMode ?? 'none'
        const nextCookiesFile = s.extractorCookiesFile ?? null
        const nextNavMode = navigationModeStore.getSnapshot()
        setEditorPath(nextEditorPath)
        setPlatform(s.platform)
        setFalKeySet(s.falKeySet)
        setFalConnectionState(s.falKeySet ? 'connected' : 'disconnected')
        setOptimiseLargeImages(nextOptimise)
        setConfirmCostAboveUsd(nextConfirmCost)
        setTabletDailyGenerationLimit(nextTabletDaily)
        setTabletApproveDailyLimit(nextTabletApprove)
        setShareLanAccess(nextShareLan)
        setCookiesMode(nextCookiesMode)
        setCookiesFile(nextCookiesFile)
        setNavigationMode(nextNavMode)
        setSavedSnapshot(JSON.stringify({
          editorPath: nextEditorPath.trim(),
          optimiseLargeImages: nextOptimise,
          shareLanAccess: nextShareLan,
          confirmCostAboveUsd: nextConfirmCost,
          tabletDailyGenerationLimit: nextTabletDaily,
          tabletApproveDailyLimit: nextTabletApprove,
          cookiesMode: nextCookiesMode,
          cookiesFile: nextCookiesFile,
          navigationMode: nextNavMode,
        }))
        setLoaded(true)
      })
      .catch(() => setError(t('Could not load settings')))
  }, [])

  async function persistSettings(falKeyPayload: string | null | undefined, close = false, notify = true): Promise<void> {
    await api.saveSettings(editorPath.trim() || null, falKeyPayload, optimiseLargeImages, confirmCostAboveUsd, undefined, undefined, shareLanAccess, undefined, { mode: cookiesMode, file: cookiesFile }, tabletDailyGenerationLimit, tabletApproveDailyLimit)
    navigationModeStore.set(navigationMode)
    setSavedSnapshot(currentSnapshot)
    if (notify) notifySettingsSaved()
    if (close) onClose()
  }

  async function save(): Promise<void> {
    if (!loaded || saving) return
    setSaving(true)
    setError(null)
    setEditorStatus(null)
    try {
      await persistSettings(undefined, true)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not save'))
    } finally {
      setSaving(false)
    }
  }

  async function beforeRestart(): Promise<DesktopUpdateGuardResult> {
    if (!loaded) return { ok: false, message: t('Settings are still loading. Wait before updating.') }
    if (saving) return { ok: false, message: t('Settings are still saving. Try again before updating.') }
    if (falKey.trim()) return { ok: false, message: t('Save or clear the new API key before updating.') }
    setSaving(true)
    setError(null)
    try {
      await persistSettings(undefined)
      return { ok: true }
    } catch (err) {
      const message = err instanceof Error ? err.message : t('Could not save settings before updating.')
      setError(message)
      return { ok: false, message }
    } finally {
      setSaving(false)
    }
  }

  async function refreshFalConnectionState(removeKey: boolean): Promise<void> {
    if (removeKey) {
      setFalKeySet(false)
      setFalKey('')
      setFalConnectionState('disconnected')
      setFalStatusDetail(null)
      return
    }
    const check = await api.getFalBalance().catch(() => null)
    const noBillingScope = Boolean(check?.error?.toLowerCase().includes('not permitted'))
    setFalKeySet(true)
    setFalKey('')
    if (check?.balance == null && !noBillingScope) {
      setFalConnectionState('unverified')
      setFalStatusDetail(
        check?.error
          ? t('Key saved: {0}. You can keep working and check again later.', { 0: check.error })
          : t('Key saved, but fal.ai is not reachable right now. You can keep working and check again later.'),
      )
      return
    }
    setFalConnectionState('connected')
    setFalStatusDetail(null)
  }

  async function saveFalConnection(removeKey = false): Promise<void> {
    if (!loaded || saving || (!removeKey && !falKey.trim())) return
    setSaving(true)
    setError(null)
    setFalStatusDetail(null)
    try {
      const keyPayload = removeKey ? null : falKey.trim()
      await persistSettings(keyPayload, false, false)
      await refreshFalConnectionState(removeKey)
      notifySettingsSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not save key'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-backdrop" onClick={requestClose}>
      <div
        ref={dialogRef}
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="settings-header">
          <h2 id="settings-title">{t('Settings')}</h2>
          <button type="button" className="settings-close" aria-label={t('Close settings')} onClick={requestClose}>
            <IconClose aria-hidden="true" />
          </button>
        </header>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label={t('Settings sections')}>
            {SETTINGS_SECTIONS.map((entry) => {
              const Icon = SECTION_ICONS[entry.id]
              return (
                <button
                  key={entry.id}
                  type="button"
                  className={`settings-nav-item ${section === entry.id ? 'on' : ''}`}
                  aria-current={section === entry.id ? 'true' : undefined}
                  title={t(entry.summary)}
                  onClick={() => { setSection(entry.id); setError(null) }}
                >
                  <Icon size={18} />
                  <span>{t(entry.label)}</span>
                </button>
              )
            })}
          </nav>

        <div className="settings-body">
          {/* подсказка приходит от того, кто сюда отправил («нужен ключ», «укажи
              редактор») — это продолжение уже показанной плашки, и выглядеть оно
              обязано так же, а не заливкой во всю ширину */}
          {hint && <InlineNotice className="settings-hint" tone="info" title={hint} />}

          <div className="settings-primary">
            {section === 'general' && (
              <>
            <LanguageSettingsSection />
            <NavigationSettingsSection
              mode={navigationMode}
              disabled={!loaded || saving}
              onChange={setNavigationMode}
            />
            <BehaviorSettingsSection
              optimiseLargeImages={optimiseLargeImages}
              shareLanAccess={shareLanAccess}
              confirmCostAboveUsd={confirmCostAboveUsd}
              tabletDailyGenerationLimit={tabletDailyGenerationLimit}
              tabletApproveDailyLimit={tabletApproveDailyLimit}
              disabled={!loaded || saving}
              onOptimiseLargeImagesChange={setOptimiseLargeImages}
              onShareLanAccessChange={setShareLanAccess}
              onConfirmCostChange={setConfirmCostAboveUsd}
              onTabletDailyLimitChange={setTabletDailyGenerationLimit}
              onTabletApproveLimitChange={setTabletApproveDailyLimit}
            />
            <DesktopUpdateSection beforeRestart={beforeRestart} />
              </>
            )}

            {section === 'generation' && (
              <FalModelsSettingsSection
                falKey={falKey}
                falKeySet={falKeySet}
                connectionState={falConnectionState}
                statusDetail={falStatusDetail}
                disabled={!loaded || saving}
                onFalKeyChange={setFalKey}
                onSaveFalConnection={saveFalConnection}
              />
            )}

            {section === 'mcp' && <McpSettingsSection />}

            {section === 'editor' && (
              <>
          <section className="settings-section" aria-labelledby="editor-settings-title">
            <div className="settings-section-heading">
              <div>
                <h3 id="editor-settings-title">{t('External editor')}</h3>
                <p>{t('Open images in Photoshop, Krita, GIMP, or another program.')}</p>
              </div>
            </div>
            <div className="settings-editor-summary">
              <strong>{editorDisplayName(editorPath)}</strong>
              <div className="settings-editor-actions">
                {pathHint.browse && (
                  <button type="button" className="editor-close" disabled={!loaded || saving} onClick={() => {
                    setEditorStatus(null)
                    void api.browseEditor().then(({ path }) => setEditorPath(path)).catch((cause) => setEditorStatus(cause instanceof Error ? cause.message : 'Could not choose program'))
                  }}>{t(pathHint.browse)}</button>
                )}
                <button type="button" className="editor-close" disabled={!loaded || !editorPath.trim() || saving} onClick={() => {
                  setEditorStatus('Checking…')
                  void api.testEditor(editorPath).then(({ message }) => setEditorStatus(message)).catch((cause) => setEditorStatus(cause instanceof Error ? cause.message : 'Could not open program'))
                }}>{t('Check')}</button>
              </div>
            </div>
            {editorStatus && <p className="settings-note" role="status">{systemErrorMessage(editorStatus)}</p>}
            <p className="settings-note">
              {t('Select an image and press {0}. A new version appears on the canvas after saving.', { 0: 'F2' })}
            </p>
          </section>
        <details
          className="settings-technical"
          open={technicalOpen}
          onToggle={(event) => setTechnicalOpen(event.currentTarget.open)}
        >
          <summary
            aria-expanded={technicalOpen}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              setTechnicalOpen((open) => !open)
            }}
          >
            {t('Technical details')}
          </summary>
          <label className="settings-label" htmlFor="editor-path">{t('Full path to program')}</label>
          <input
            id="editor-path"
            type="text"
            value={editorPath}
            disabled={!loaded || saving}
            placeholder={pathHint.placeholder}
            onChange={(e) => { setEditorPath(e.target.value); setEditorStatus(null); setError(null) }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save()
            }}
          />
          {pathHint.note && <p className="settings-note">{t(pathHint.note)}</p>}
        </details>
              </>
            )}

            {section === 'components' && (
              <>
                <MediaToolsSection />
                <ExtractorLoginSection
                  mode={cookiesMode}
                  file={cookiesFile}
                  disabled={!loaded || saving}
                  onModeChange={setCookiesMode}
                  onFileChange={setCookiesFile}
                />
                <FaceModelsSection />
              </>
            )}

            {section === 'remote' && <RemoteAccessSection />}

            {section === 'diagnostics' && <DiagnosticsSection />}
          </div>

        {/* состояние формы, а не уведомление: строка живёт у кнопки «Сохранить»
            и плашкой быть не должна. Но провал обязан быть слышен. */}
          {error && <div className="settings-error" role="alert">{systemErrorMessage(error, 'Could not save settings')}</div>}
        </div>
        </div>

        <footer className="settings-actions">
          {!isDirty && (section === 'generation' || section === 'mcp' || section === 'remote' || section === 'diagnostics') ? (
            <button type="button" className="generate" onClick={requestClose}>{t('Done')}</button>
          ) : (
            <>
              <button type="button" className="editor-close" onClick={requestClose}>{t('Cancel')}</button>
              <button type="button" className="generate" disabled={!loaded || saving} onClick={() => void save()}>
                {!loaded ? t('Loading…') : saving ? t('Saving…') : t('Save')}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  )
}
