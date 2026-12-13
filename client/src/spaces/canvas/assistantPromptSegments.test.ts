import assert from 'node:assert/strict'
import test from 'node:test'
import { extractAssistantPromptSegments } from './assistantPromptSegments'

test('takes the exact quoted prompt and leaves adjacent assistant explanation out', () => {
  const markdown = [
    'Следующий шаг — подготовить текст.',
    '',
    'Промпт: «Вертикальный 2D-аниме-клип о ночном городе, мягкий неон и дождь.»',
    '',
    'Это подготовленный текст для генерации, а не часть промпта.',
  ].join('\n')
  const [segment] = extractAssistantPromptSegments(markdown)
  assert.ok(segment)
  assert.equal(segment.prompt, 'Вертикальный 2D-аниме-клип о ночном городе, мягкий неон и дождь.')
  assert.equal(markdown.slice(segment.start, segment.end), 'Промпт: «Вертикальный 2D-аниме-клип о ночном городе, мягкий неон и дождь.»')
})

test('supports a bold numbered label and preserves the prompt text', () => {
  const markdown = '**Промпт 1:** cinematic product portrait, 85mm lens, warm rim light'
  assert.deepEqual(extractAssistantPromptSegments(markdown).map(({ prompt, title }) => ({ prompt, title })), [
    { prompt: 'cinematic product portrait, 85mm lens, warm rim light', title: 'Промпт 1' },
  ])
})

test('drops an explicitly marked translation suffix from legacy inline prompts', () => {
  const markdown = '> **Prompt:** A portrait. *(Перевод: Портрет.)*'
  assert.deepEqual(extractAssistantPromptSegments(markdown).map(({ prompt }) => prompt), ['A portrait.'])
})

test('takes all paragraphs under a prompt heading, stopping at the next heading', () => {
  const markdown = [
    '### Промпт для изображения',
    '',
    'A vertical editorial portrait with a cobalt background.',
    '',
    'Keep the face natural and the typography sparse.',
    '',
    '### Пояснение',
    'This explanation is not part of the prompt block.',
  ].join('\n')
  assert.deepEqual(extractAssistantPromptSegments(markdown).map(({ prompt, title }) => ({ prompt, title })), [{
    prompt: 'A vertical editorial portrait with a cobalt background.\n\nKeep the face natural and the typography sparse.',
    title: 'Промпт для изображения',
  }])
})

test('extracts multiple prompt blocks in source order', () => {
  const markdown = [
    'Промпт: «first prompt»',
    '',
    '### Prompt for image',
    '',
    'second prompt paragraph one',
    '',
    'second prompt paragraph two',
    '',
    '### Notes',
    'Do not copy these notes.',
  ].join('\n')
  assert.deepEqual(extractAssistantPromptSegments(markdown).map((item) => item.prompt), [
    'first prompt',
    'second prompt paragraph one\n\nsecond prompt paragraph two',
  ])
})

test('supports prompt and labelled plaintext/markdown fences, including blank lines', () => {
  const markdown = [
    '```prompt',
    'first line',
    '',
    'third line',
    '```',
    '',
    'Промпт:',
    '```plaintext',
    'plain prompt',
    '```',
    '',
    'Prompt:',
    '',
    '```markdown',
    'markdown prompt',
    '```',
  ].join('\n')
  assert.deepEqual(extractAssistantPromptSegments(markdown).map(({ prompt }) => prompt), [
    'first line\n\nthird line',
    'plain prompt',
    'markdown prompt',
  ])
})

test('does not mine executable code, logs, ordinary reports, or prompt-looking text inside code', () => {
  const markdown = [
    'Build report: prompt generation completed.',
    'Prompt generation started at 12:04.',
    'Prompt: generation started at 12:04.',
    '',
    '```javascript',
    'const prompt = "do not extract this"',
    'Промпт: «also do not extract this»',
    '```',
    '',
    '```text',
    'unlabelled text is not a prompt marker',
    '```',
    '',
    'File: report.md',
    ': no label',
    '```markdown',
    '# README',
    'Prompt: also not a prompt',
    '```',
  ].join('\n')
  assert.deepEqual(extractAssistantPromptSegments(markdown), [])
})

test('preserves wrapped lines of an unquoted prompt and leaves the next paragraph outside', () => {
  const answer = 'Промпт: Первый кадр.\nВторой кадр.\n\nРекомендую проверить длительность.'
  const [segment] = extractAssistantPromptSegments(answer)
  assert.equal(segment.prompt, 'Первый кадр.\nВторой кадр.')
  assert.equal(answer.slice(segment.end).trim(), 'Рекомендую проверить длительность.')
})

test('is conservative for unmatched quotes and fences', () => {
  assert.deepEqual(extractAssistantPromptSegments('Промпт: «unclosed prompt\n\nExplanation follows'), [])
  assert.deepEqual(extractAssistantPromptSegments('```prompt\nunclosed prompt\nПромпт: «nested»'), [])
})

test('returns ordered non-overlapping source spans', () => {
  const markdown = [
    '**Prompt 1:** one',
    '',
    '```prompt',
    'two',
    '```',
  ].join('\n')
  const segments = extractAssistantPromptSegments(markdown)
  assert.deepEqual(segments.map(({ prompt }) => prompt), ['one', 'two'])
  assert.ok(segments[0].end <= segments[1].start)
  assert.equal(markdown.slice(segments[1].start, segments[1].end), '```prompt\ntwo\n```')
})
