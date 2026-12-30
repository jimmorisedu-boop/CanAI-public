import { useState } from 'react'
import { useT } from '../i18n/context.js'
import { TabletDialog } from './TabletDialog'

export function RenameDialog({
  name,
  onClose,
  onSave,
}: {
  name: string
  onClose(): void
  onSave(next: string): Promise<void>
}) {
  const t = useT()
  const [value, setValue] = useState(name)
  const trimmed = value.trim()
  return (
    <TabletDialog
      title={t('Board name')}
      onClose={onClose}
      actions={
        <>
          <button type="button" className="ui-btn quiet" onClick={onClose}>{t('Cancel')}</button>
          <button
            type="button"
            className="ui-btn primary"
            disabled={!trimmed || trimmed === name}
            onClick={() => void onSave(trimmed)}
          >
            {t('Save')}
          </button>
        </>
      }
    >
      <input
        className="ui-field tablet-input-line"
        value={value}
        aria-label={t('Board name')}
        autoFocus
        onChange={(event) => setValue(event.target.value)}
      />
    </TabletDialog>
  )
}
