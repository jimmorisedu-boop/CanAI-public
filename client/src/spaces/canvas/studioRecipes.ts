import type { AssistantEffort, AssistantMode } from './promptChatTypes'

export interface StudioRecipe {
  id: string
  name: string
  description: string
  assistantMode: AssistantMode
  effort: AssistantEffort
  prompt: string
  builtIn?: boolean
}

export const BUILTIN_STUDIO_RECIPES: readonly StudioRecipe[] = [
  {
    id: 'product-pack',
    name: 'Product card series',
    description: 'Prepare 4 angles and clean marketplace copy from attached references',
    assistantMode: 'act',
    effort: 'medium',
    prompt: 'Create a cohesive 4-card product showcase using @1 as the main subject: key packshot, macro detail, lifestyle scene, and comparison callout.',
    builtIn: true,
  },
  {
    id: 'video-storyboard',
    name: '15s video storyboard',
    description: 'Plan shots, transitions, and voiceover without spending yet',
    assistantMode: 'plan',
    effort: 'high',
    prompt: 'Design a 15-second vertical video storyboard broken into 3-second beats with camera framing, motion notes, and compatible studio models.',
    builtIn: true,
  },
  {
    id: 'style-audit',
    name: 'Style reference audit',
    description: 'Analyze composition, palette, and lighting before generating',
    assistantMode: 'plan',
    effort: 'medium',
    prompt: 'Analyze the attached references and describe exact palette, lens feel, lighting setup, and reusable prompt constraints.',
    builtIn: true,
  },
  {
    id: 'visual-qa',
    name: 'Brief QA review',
    description: 'Compare selected generations against the project brief and list fixes',
    assistantMode: 'act',
    effort: 'medium',
    prompt: 'Review the attached results against our board brief: highlight the strongest candidate, list flaws, and propose exact targeted fixes.',
    builtIn: true,
  },
]

const CUSTOM_RECIPES_KEY = 'canai:studio-recipes'
let customMemory: StudioRecipe[] = []

export function loadCustomStudioRecipes(): StudioRecipe[] {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(CUSTOM_RECIPES_KEY)
      if (!raw) return customMemory
      const rows = JSON.parse(raw)
      if (Array.isArray(rows)) {
        customMemory = rows.filter((row): row is StudioRecipe => Boolean(
          row && typeof row === 'object'
          && typeof row.id === 'string'
          && typeof row.name === 'string'
          && typeof row.prompt === 'string'
          && (row.assistantMode === 'act' || row.assistantMode === 'plan')
          && (row.effort === 'low' || row.effort === 'medium' || row.effort === 'high'),
        )).map((row) => ({ ...row, builtIn: false }))
      }
    }
  } catch {
    // Keep memory fallback
  }
  return [...customMemory]
}

export function allStudioRecipes(): StudioRecipe[] {
  return [...BUILTIN_STUDIO_RECIPES, ...loadCustomStudioRecipes()]
}

export function saveCustomStudioRecipe(input: {
  name: string
  prompt: string
  assistantMode: AssistantMode
  effort: AssistantEffort
}): StudioRecipe[] {
  const cleanName = input.name.trim().slice(0, 80)
  const cleanPrompt = input.prompt.trim().slice(0, 4000)
  if (!cleanName || !cleanPrompt) return loadCustomStudioRecipes()
  const next: StudioRecipe[] = [
    {
      id: `custom-${Date.now().toString(36)}`,
      name: cleanName,
      description: cleanPrompt.slice(0, 96),
      assistantMode: input.assistantMode,
      effort: input.effort,
      prompt: cleanPrompt,
      builtIn: false,
    },
    ...loadCustomStudioRecipes().filter((item) => item.name.toLowerCase() !== cleanName.toLowerCase()),
  ].slice(0, 16)
  customMemory = next
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUSTOM_RECIPES_KEY, JSON.stringify(next))
    }
  } catch {
    // Ignore storage error
  }
  return next
}

export function deleteCustomStudioRecipe(id: string): StudioRecipe[] {
  const next = loadCustomStudioRecipes().filter((item) => item.id !== id)
  customMemory = next
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CUSTOM_RECIPES_KEY, JSON.stringify(next))
    }
  } catch {
    // Ignore storage error
  }
  return next
}
