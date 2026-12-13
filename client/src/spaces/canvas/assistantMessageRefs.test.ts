import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approvedPlanExecutionText,
  isApprovedPlanReplyAction,
  planRequiresGenerationTarget,
  planExecutionContextForAssistantMessage,
  refsForAssistantMessage,
} from './assistantAsk.js'
import type { PromptChatMessage } from './promptChatTypes.js'

// ⚠️ Кнопка «В строку» живёт в сообщении ПОМОЩНИКА, а вложения замораживаются
// в сообщение ПОЛЬЗОВАТЕЛЯ (см. askAssistant). Пока карточка промпта брала
// вложения у себя, она получала пустой список — и «В строку» молча не
// переносила ни одного референса. Человек видел либо своё старое выделение
// (в другом порядке — отсюда «поменялись местами»), либо ничего, если
// выделение уже снял (жалоба 27.08.2026).

const attach = (shapeId: string) => ({
  shapeId, kind: 'image' as const, label: shapeId, src: `/media/${shapeId}.png`,
})

const user = (id: string, shapeIds: string[]): PromptChatMessage => ({
  id, role: 'user', text: 'вопрос', createdAt: 1, attachments: shapeIds.map(attach),
})

const assistant = (id: string, requestMessageId?: string): PromptChatMessage => ({
  id, role: 'assistant', text: '', createdAt: 2, reply: 'ответ', requestMessageId,
})

test('референсы берутся у вопроса, на который отвечают', () => {
  const messages = [user('q1', ['a', 'b']), assistant('a1', 'q1')]
  const refs = refsForAssistantMessage(messages, messages[1]!)
  assert.deepEqual(refs.map((r) => r.shapeId), ['a', 'b'], 'до починки здесь был пустой список')
})

test('порядок вложений вопроса сохраняется', () => {
  const messages = [user('q1', ['второй', 'первый']), assistant('a1', 'q1')]
  assert.deepEqual(
    refsForAssistantMessage(messages, messages[1]!).map((r) => r.shapeId),
    ['второй', 'первый'],
    'нумерация @1/@2 в промпте считана с этого порядка — менять его нельзя',
  )
})

test('берётся ИМЕННО свой вопрос, а не последний в ленте', () => {
  const messages = [
    user('q1', ['ранний']), assistant('a1', 'q1'),
    user('q2', ['поздний']), assistant('a2', 'q2'),
  ]
  assert.deepEqual(refsForAssistantMessage(messages, messages[1]!).map((r) => r.shapeId), ['ранний'])
  assert.deepEqual(refsForAssistantMessage(messages, messages[3]!).map((r) => r.shapeId), ['поздний'])
})

// Старые истории писались без связи ответа с вопросом — там берём ближайший
// вопрос выше, иначе кнопка перестала бы работать на всём, что уже накоплено.
test('без requestMessageId берётся ближайший вопрос выше', () => {
  const messages = [
    user('q1', ['ранний']), assistant('a1'),
    user('q2', ['поздний']), assistant('a2'),
  ]
  assert.deepEqual(refsForAssistantMessage(messages, messages[3]!).map((r) => r.shapeId), ['поздний'])
})

test('служебное вложение ответа не заменяет все референсы вопроса после поштучного добавления', () => {
  const withLastRef: PromptChatMessage = {
    ...assistant('a1', 'q1'),
    attachments: [attach('второй')],
  }
  const messages = [user('q1', ['первый', 'второй']), withLastRef]
  assert.deepEqual(
    refsForAssistantMessage(messages, withLastRef).map((r) => r.shapeId),
    ['первый', 'второй'],
  )
})

test('собственные вложения ответа остаются запасным путём для истории без вопроса', () => {
  const own: PromptChatMessage = { ...assistant('a1', 'missing'), attachments: [attach('свой')] }
  assert.deepEqual(refsForAssistantMessage([own], own).map((r) => r.shapeId), ['свой'])
})

test('явно связанный вопрос без вложений не подменяется вложениями другого вопроса', () => {
  const first: PromptChatMessage = { ...user('q-empty', []), text: 'video plan without refs' }
  const later: PromptChatMessage = { ...user('q-later', ['later']) }
  const answer: PromptChatMessage = { ...assistant('a-empty', first.id), assistantMode: 'plan' }
  assert.deepEqual(refsForAssistantMessage([first, later, answer], answer), [])
})

test('вопроса без вложений и пустой ленты хватает, чтобы не упасть', () => {
  assert.deepEqual(refsForAssistantMessage([], assistant('a1', 'q1')), [])
  const messages = [user('q1', []), assistant('a1', 'q1')]
  assert.deepEqual(refsForAssistantMessage(messages, messages[1]!), [])
})

test('утверждённый медиаплан восстанавливает target и порядок вложений из сохранённого вопроса', () => {
  const target = { kind: 'video' as const, modelId: 'video-model', params: { duration: 5, sound: false } }
  const request: PromptChatMessage = {
    ...user('q-video', ['first', 'last']),
    text: 'Plan a video from these frames',
    generationTarget: target,
  }
  const answer: PromptChatMessage = { ...assistant('a-video', request.id), assistantMode: 'plan' }
  const context = planExecutionContextForAssistantMessage([request, answer], answer)
  assert.equal(context?.originalText, request.text)
  assert.equal(context?.approvedText, 'ответ')
  assert.deepEqual(context?.refs.map((ref) => ref.shapeId), ['first', 'last'])
  assert.deepEqual(context?.generationTarget, target)
  const outgoing = approvedPlanExecutionText(context!, 'Execute the approved plan above.')
  assert.ok(outgoing)
  assert.match(outgoing, /Plan a video from these frames/u)
  assert.match(outgoing, /\[Approved plan\]\nответ/u)
  assert.match(outgoing, /\[Requested action\]\nExecute the approved plan above\./u)
})

test('старый план без media target не подменяется текущими настройками', () => {
  const request = user('q-old', ['first', 'last'])
  const answer: PromptChatMessage = { ...assistant('a-old', request.id), assistantMode: 'plan' }
  const context = planExecutionContextForAssistantMessage([request, answer], answer)
  assert.equal(context?.generationTarget, undefined)
  assert.deepEqual(context?.refs.map((ref) => ref.shapeId), ['first', 'last'])
})

test('text-only plan does not retain an incidental image target', () => {
  const request: PromptChatMessage = {
    ...user('q-text-plan', []),
    text: 'Составь список дел на завтра',
    generationTarget: { kind: 'image', modelId: 'gpt-image-2', params: {} },
  }
  const answer: PromptChatMessage = { ...assistant('a-text-plan', request.id), assistantMode: 'plan' }
  const context = planExecutionContextForAssistantMessage([request, answer], answer)
  assert.equal(context?.generationTarget, undefined)
})

test('alternative reply actions are not treated as plan approval', () => {
  assert.equal(isApprovedPlanReplyAction({ kind: 'reply', title: 'Run this plan', text: 'Execute the approved plan above.', mode: 'send' }), true)
  assert.equal(isApprovedPlanReplyAction({ kind: 'reply', title: 'Выполнить план', text: 'Выполнить согласованный план.', mode: 'send' }), true)
  assert.equal(isApprovedPlanReplyAction({ kind: 'reply', title: 'Show alternatives', text: 'Suggest two alternatives.', mode: 'send' }), false)
})

test('Cyrillic media wording still requires a saved target', () => {
  const context = { originalText: 'Составь план ролика', approvedText: 'Сценарий', refs: [] }
  const textOnly = { originalText: 'Составь список дел', approvedText: 'Список', refs: [] }
  // The target gate is exercised by the execution surfaces; this unit test
  // keeps the detector from regressing to ASCII-only \b boundaries.
  assert.equal(planRequiresGenerationTarget(context), true)
  assert.equal(planRequiresGenerationTarget(textOnly), false)
})

test('an oversized approved plan is rejected instead of silently truncated', () => {
  const context = { originalText: 'request', approvedText: 'x'.repeat(11_990), refs: [] }
  assert.equal(approvedPlanExecutionText(context, 'Execute the approved plan above.'), null)
})
