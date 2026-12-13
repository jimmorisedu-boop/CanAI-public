// @ts-expect-error Node test runtime
import test from 'node:test'
// @ts-expect-error Node test runtime
import assert from 'node:assert/strict'
import { assistantPromptVariants } from './assistantPromptVariants'

test('prompt variants stop at the closing quote, before following explanation', () => {
  const answer = [
    'Here is a ready prompt:',
    'Prompt: “A quiet editorial portrait in soft morning light.”',
    'The note after the quote explains the choice and is not prompt text.',
  ].join('\n')

  assert.deepEqual(assistantPromptVariants(answer).map((item) => item.prompt), [
    'A quiet editorial portrait in soft morning light.',
  ])
})

test('does not turn logs, reports, or executable code into prompt variants', () => {
  const answer = [
    'File: report.md',
    'Prompt generation completed.',
    '```javascript',
    'const prompt = "do not extract this"',
    'Промпт: «also do not extract this»',
    '```',
  ].join('\n')

  assert.deepEqual(assistantPromptVariants(answer), [])
})

test('keeps multiple explicitly marked prompts in source order', () => {
  const answer = [
    '**Prompt 1:** A cobalt product still life.',
    '',
    '### Prompt for image',
    '',
    'A vertical poster with sparse typography.',
    '',
    '### Notes',
    'Keep this explanation out of the prompt.',
  ].join('\n')

  assert.deepEqual(assistantPromptVariants(answer).map((item) => item.prompt), [
    'A cobalt product still life.',
    'A vertical poster with sparse typography.',
  ])
})
