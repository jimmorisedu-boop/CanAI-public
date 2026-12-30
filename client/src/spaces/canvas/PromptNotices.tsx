import React from 'react'
import type { ProjectSource, ServerStatus } from '../../types'
import { InlineNotice } from '../../ui/InlineNotice'
import { LocalRecoveryNotice } from '../../ui/LocalRecoveryNotice'
import { AUTO_DISMISS_MS } from '../../ui/noticeTiming'
import { openSettings } from '../../settings/settingsBus'
import { useT } from '../../i18n/context.js'
import type { CatalogErrorReason } from './genOptions'


// Стопка сообщений под промпт-баром. Вынесена из PromptBar: это чистая
// разметка без единого решения, а занимала она восемьдесят строк посреди
// логики запуска генерации.
export function PromptNotices({
  projectSource,
  serverStatus,
  serverStatusReady = false,
  catalogEmpty,
  catalogError,
  catalogErrorReason,
  catalogLoading = false,
  onRetryCatalog,
  replacementNumber,
  onCancelReplacement,
  localError,
  onDismissLocalError,
  editorNotice,
  onDismissEditorNotice,
}: {
  projectSource: ProjectSource
  serverStatus: ServerStatus | null
  /** Status null is an initial unknown until the monitor settles. */
  serverStatusReady?: boolean
  catalogEmpty: boolean
  catalogError: boolean
  catalogErrorReason?: CatalogErrorReason | null
  catalogLoading?: boolean
  onRetryCatalog(): void
  // номер заменяемого медиа-референса; null — текстовый; undefined — замены нет
  replacementNumber: number | null | undefined
  onCancelReplacement(): void
  localError: string | null
  onDismissLocalError(): void
  editorNotice: string | null
  onDismissEditorNotice(): void
}) {
  const t = useT()
  return (
    <>
      {serverStatus?.jobsRecovery?.state === 'blocked' ? (
        <InlineNotice
          className="prompt-inline-notice"
          tone="error"
          title={t('Generation queue needs recovery')}
          detail={t('Generation is temporarily blocked to protect existing results. Keep this app folder and ask for help before retrying.')}
        />
      ) : (
        <LocalRecoveryNotice
          needsReview={serverStatus?.recoveryNeedsReview || serverStatus?.jobsRecovery?.state === 'recovered-backup'}
          className="prompt-inline-notice"
        />
      )}
      {projectSource !== 'cloud' && serverStatus && (!serverStatus.falConfigured || serverStatus.mockMode) && (
        <InlineNotice
          className="prompt-inline-notice"
          tone={serverStatus.mockMode ? 'warning' : 'error'}
          title={serverStatus.mockMode ? t('Demo mode') : t('Generation unavailable')}
          detail={serverStatus.mockMode ? t('Test results only. No AI is called and there are no charges.') : t('The fal.ai key is not configured.')}
          action={!serverStatus.mockMode ? {
            label: t('Open Settings'),
            onClick: () => openSettings(t('Add a fal.ai key to enable real generations (no restart required).'), 'generation'),
          } : undefined}
        />
      )}
      {serverStatusReady && serverStatus === null && (
        <InlineNotice
          className="prompt-inline-notice"
          tone="error"
          title={t('Server unavailable')}
          detail={t('We check the connection automatically. If the server is closed, launch CanAI with “Start CanAI.bat”.')}
        />
      )}
      {catalogEmpty && (catalogLoading || catalogError) && (
        <InlineNotice
          className="prompt-inline-notice"
          tone={catalogLoading ? 'info' : 'error'}
          title={catalogLoading
            ? t('Loading models…')
            : projectSource === 'cloud'
              ? t('Team server model catalog unavailable')
              : t('CanAI model catalog unavailable')}
          detail={catalogLoading
            ? (projectSource === 'cloud'
              ? t('Loading team server models…')
              : t('Loading CanAI models…')) + ' ' + t('Generation waits for the model list. Your prompt and references stay here.')
            : catalogErrorReason === 'auth'
              ? projectSource === 'cloud'
                ? t('Sign in to the team server to load its models.')
                : t('The CanAI server requires authorization to load models.')
              : catalogErrorReason === 'permission'
                ? projectSource === 'cloud'
                  ? t('Your team account cannot access the model catalog.')
                  : t('The CanAI server denied access to the model list.')
                : projectSource === 'cloud'
                  ? t('The team server did not return its model list. Retry models to enable generation. Your prompt and references stay here.')
                  : t('CanAI did not return its model list. Retry models to enable generation. Your prompt and references stay here.')}
          action={{
            label: catalogLoading ? t('Loading models…') : t('Retry models'),
            onClick: onRetryCatalog,
            disabled: catalogLoading,
          }}
        />
      )}

      {replacementNumber !== undefined && (
        <InlineNotice
          className="prompt-inline-notice"
          tone="info"
          title={
            replacementNumber
              ? t('Replacing reference {0}', { 0: replacementNumber })
              : t('Replacing a text reference')
          }
          detail={t('Select one object on the canvas or click an asset. Press Esc to cancel.')}
          onDismiss={onCancelReplacement}
        />
      )}

      {localError && (
        <InlineNotice
          className="prompt-inline-notice"
          tone="error"
          detail={t(localError)}
          onDismiss={onDismissLocalError}
        />
      )}

      {/* обратная связь внешнего редактора: подсказки хука и живые сессии
          (раньше этот стейт существовал, но нигде не отрисовывался — F2
          выглядел как «ничего не произошло») */}
      {editorNotice && (
        <InlineNotice
          className="prompt-inline-notice"
          tone="info"
          detail={editorNotice}
          autoDismissMs={AUTO_DISMISS_MS}
          onDismiss={onDismissEditorNotice}
        />
      )}
    </>
  )
}
