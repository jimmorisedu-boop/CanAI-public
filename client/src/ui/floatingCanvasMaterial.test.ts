// @ts-expect-error Тест запускается через tsx с Node-типами.
import assert from 'node:assert/strict'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import test from 'node:test'
// @ts-expect-error Тест запускается через tsx с Node-типами.
import { readFileSync } from 'node:fs'

/**
 * Маленькие панели над холстом используют одну непрозрачную поверхность.
 * Это сохраняет читаемость поверх любого медиа без размытия, теней и
 * окрашивания содержимым холста. Прежняя регрессия с исчезавшими прозрачными
 * плитками не должна вернуться при дальнейшей полировке.
 */
const block = (css: string, selector: string): string => {
  const start = css.indexOf(`\n${selector} {`)
  assert.ok(start >= 0, `в стилях нет правила ${selector}`)
  const end = css.indexOf('}', start)
  return css.slice(start, end)
}

const canvasUi = readFileSync(new URL('../styles/canvas-ui.css', import.meta.url), 'utf8')
const archive = readFileSync(new URL('../styles/archive.css', import.meta.url), 'utf8')

const zoomBar = block(canvasUi, '.zoom-bar')
const backdrop = zoomBar.match(/backdrop-filter:\s*([^;]+);/)?.[1]

test('плитки холста берут материал зум-бара, а не свой', () => {
  assert.equal(backdrop, 'none', 'непрозрачному материалу не нужно размытие')
  assert.match(zoomBar, /background:\s*var\(--surface-solid\)/)

  for (const selector of ['.asset-slot', '.archive-tile']) {
    const rule = block(archive, selector)
    assert.match(rule, /background:\s*var\(--surface-solid\)/, `${selector}: тот же непрозрачный фон`)
    assert.ok(rule.includes(`backdrop-filter: ${backdrop}`), `${selector}: тот же материал`)
    assert.match(rule, /border:\s*1px solid var\(--border\)/, `${selector}: рамка остаётся`)
    assert.match(rule, /box-shadow:\s*none/, `${selector}: без внешней тени`)
  }
})

test('пустая плитка отличается пунктиром, а не исчезновением', () => {
  for (const selector of ['.asset-slot.empty', '.archive-tile.empty']) {
    const rule = block(archive, selector)
    assert.match(rule, /border-style:\s*dashed/, `${selector}: пунктир остаётся признаком пустоты`)
    assert.doesNotMatch(rule, /background:\s*transparent/, `${selector}: заливку не снимаем`)
  }
})
