import assert from 'node:assert/strict'
import test from 'node:test'
import {
  allStudioRecipes,
  BUILTIN_STUDIO_RECIPES,
  deleteCustomStudioRecipe,
  saveCustomStudioRecipe,
} from './studioRecipes.js'

test('studioRecipes stays creative-studio scoped and persists custom recipes', () => {
  for (const recipe of BUILTIN_STUDIO_RECIPES) {
    assert.doesNotMatch(`${recipe.name} ${recipe.description} ${recipe.prompt}`, /\b(?:git|commit|push|branch|pull request|terminal)\b/i)
  }

  const saved = saveCustomStudioRecipe({
    name: 'Editorial Lighting Check',
    prompt: 'Check rim light and shadow separation on @1.',
    assistantMode: 'plan',
    effort: 'high',
  })
  assert.ok(saved.some((row) => row.name === 'Editorial Lighting Check'))
  const all = allStudioRecipes()
  const added = all.find((row) => row.name === 'Editorial Lighting Check')
  assert.ok(added)

  deleteCustomStudioRecipe(added!.id)
  assert.equal(allStudioRecipes().some((row) => row.id === added!.id), false)
})
