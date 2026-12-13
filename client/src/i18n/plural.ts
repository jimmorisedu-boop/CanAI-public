import type { Locale } from './language.js'

export interface PluralForms {
  readonly en: readonly [one: string, other: string]
  readonly ru: readonly [one: string, few: string, many: string]
}

const pluralRulesCache = new Map<Locale, Intl.PluralRules>()

function getPluralRules(locale: Locale): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale)
  if (!rules) {
    rules = new Intl.PluralRules(locale)
    pluralRulesCache.set(locale, rules)
  }
  return rules
}

/**
 * Select the localized word form matching `count` via `Intl.PluralRules`.
 */
export function pluralWord(locale: Locale, count: number, forms: PluralForms): string {
  const n = Math.abs(count)
  if (locale === 'ru') {
    const category = getPluralRules('ru').select(n)
    if (category === 'one') return forms.ru[0]
    if (category === 'few') return forms.ru[1]
    return forms.ru[2]
  }
  const category = getPluralRules('en').select(n)
  return category === 'one' ? forms.en[0] : forms.en[1]
}

/**
 * Format `${count} <localized unit>` using locale-aware plural rules.
 */
export function formatCount(locale: Locale, count: number, forms: PluralForms): string {
  return `${count} ${pluralWord(locale, count, forms)}`
}

export const PLURAL_UNITS = {
  object: { en: ['object', 'objects'], ru: ['объект', 'объекта', 'объектов'] },
  node: { en: ['node', 'nodes'], ru: ['нода', 'ноды', 'нод'] },
  clip: { en: ['clip', 'clips'], ru: ['клип', 'клипа', 'клипов'] },
  error: { en: ['error', 'errors'], ru: ['ошибка', 'ошибки', 'ошибок'] },
  warning: { en: ['warning', 'warnings'], ru: ['предупреждение', 'предупреждения', 'предупреждений'] },
  entry: { en: ['entry', 'entries'], ru: ['запись', 'записи', 'записей'] },
  step: { en: ['step', 'steps'], ru: ['шаг', 'шага', 'шагов'] },
  result: { en: ['result', 'results'], ru: ['результат', 'результата', 'результатов'] },
  savedFrame: {
    en: ['saved frame', 'saved frames'],
    ru: ['сохранённый кадр', 'сохранённых кадра', 'сохранённых кадров'],
  },
  candidate: { en: ['candidate', 'candidates'], ru: ['вариант', 'варианта', 'вариантов'] },
  variant: { en: ['variant', 'variants'], ru: ['вариант', 'варианта', 'вариантов'] },
  board: { en: ['board', 'boards'], ru: ['доска', 'доски', 'досок'] },
  file: { en: ['file', 'files'], ru: ['файл', 'файла', 'файлов'] },
} as const satisfies Record<string, PluralForms>
