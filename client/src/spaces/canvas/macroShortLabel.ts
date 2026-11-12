const MAX = 5
const ASSISTANT_MAX = 18

// Квадрат 44×44 вмещает пять кириллических букв Onest 11px без случайного
// сжатия. Номера, пробелы и знаки в слот не попадают; полное имя остаётся в title.
export function macroShortLabel(name: string): string {
  const trimmed = name.trim()
  if (/^(?:сценарий|цепочка)/i.test(trimmed)) {
    return "Chain"
  }
  const firstWord = trimmed.match(/\p{L}+/u)?.[0] ?? "Macro"
  return Array.from(firstWord).slice(0, MAX).join('')
}

/**
 * Профили помощников в окне чата читаются по смыслу («Папка кастинга»,
 * «Сценарий»), а не по пяти буквам первого слова: иначе два профиля
 * «Папка 1» и «Папка 2» превращались в одинаковые квадраты «Папка».
 */
export function assistantPresetLabel(name: string): string {
  const trimmed = name.replace(/\s+/g, ' ').trim()
  if (!trimmed) return "Assistant"
  const chars = Array.from(trimmed)
  return chars.length > ASSISTANT_MAX ? `${chars.slice(0, ASSISTANT_MAX - 1).join('').trimEnd()}…` : trimmed
}
