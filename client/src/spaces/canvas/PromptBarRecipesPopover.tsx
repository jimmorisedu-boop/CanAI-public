import type { RefObject } from 'react'
import { useT } from '../../i18n/context.js'
import { IconClose } from '../../ui/icons'
import type { AssistantEffort, AssistantMode } from './promptChatTypes'
import type { StudioRecipe } from './studioRecipes'

export function PromptBarRecipesPopover({
  popoverRef,
  recipes,
  prompt,
  recipeName,
  assistantMode,
  assistantEffort,
  onRecipeNameChange,
  onClose,
  onApply,
  onDelete,
  onSave,
}: {
  popoverRef: RefObject<HTMLDivElement>
  recipes: StudioRecipe[]
  prompt: string
  recipeName: string
  assistantMode: AssistantMode
  assistantEffort: AssistantEffort
  onRecipeNameChange(next: string): void
  onClose(): void
  onApply(recipe: StudioRecipe): void
  onDelete(id: string): void
  onSave(input: { name: string; prompt: string; assistantMode: AssistantMode; effort: AssistantEffort }): void
}) {
  const t = useT()
  return (
    <div ref={popoverRef} className="codex-recipe-popover" role="dialog" aria-label={t('Studio recipes')}>
      <div className="codex-recipe-head">
        <strong>{t('Studio recipes')}</strong>
        <button type="button" className="codex-queue-btn" aria-label={t('Close')} onClick={onClose}>
          <IconClose size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="codex-recipe-list">
        {recipes.map((recipe) => (
          <div key={recipe.id} className="codex-recipe-row">
            <button
              type="button"
              className="codex-recipe-apply"
              onClick={() => onApply(recipe)}
            >
              <span className="codex-recipe-title">{t(recipe.name)}</span>
              <span className="codex-recipe-desc">{t(recipe.description)}</span>
            </button>
            {!recipe.builtIn && (
              <button
                type="button"
                className="codex-recipe-del"
                aria-label={t('Delete')}
                onClick={() => onDelete(recipe.id)}
              >
                <IconClose size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </div>
      {prompt.trim() && (
        <div className="codex-recipe-save">
          <input
            type="text"
            className="codex-sidebar-search"
            value={recipeName}
            onChange={(e) => onRecipeNameChange(e.target.value)}
            placeholder={t('Recipe name…')}
            aria-label={t('Recipe name…')}
          />
          <button
            type="button"
            className="codex-queue-btn"
            onClick={() => {
              const title = recipeName.trim() || prompt.trim().slice(0, 32)
              onSave({ name: title, prompt: prompt.trim(), assistantMode, effort: assistantEffort })
            }}
          >
            {t('Save draft')}
          </button>
        </div>
      )}
    </div>
  )
}
