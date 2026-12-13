import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ASSISTANT_SLASH_COMMANDS,
  filterSlashCommands,
  matchExactSlashCommand,
  parseSlashCommandTrigger,
} from './assistantSlashCommands.js'

test('slash commands cover studio actions without coding or git workflows', () => {
  const ids = ASSISTANT_SLASH_COMMANDS.map((item) => item.id)
  assert.deepEqual(ids, [
    'plan', 'work', 'new', 'compact', 'memory', 'attach', 'expand',
    'profile', 'macro', 'compare', 'qa', 'recipe', 'clear',
  ])
  for (const item of ASSISTANT_SLASH_COMMANDS) {
    assert.doesNotMatch(`${item.command} ${item.label} ${item.description}`, /\b(?:git|commit|push|branch|pull request|terminal|compile)\b/i)
  }
})

test('parseSlashCommandTrigger detects only leading single-token slash input', () => {
  assert.deepEqual(parseSlashCommandTrigger('/'), { active: true, query: '' })
  assert.deepEqual(parseSlashCommandTrigger('/pl'), { active: true, query: 'pl' })
  assert.deepEqual(parseSlashCommandTrigger('  /comp'), { active: true, query: 'comp' })
  assert.equal(parseSlashCommandTrigger('/plan two words').active, false)
  assert.equal(parseSlashCommandTrigger('make /plan later').active, false)
})

test('filterSlashCommands prioritizes prefix matches and matchExactSlashCommand resolves bare command', () => {
  const filtered = filterSlashCommands('pl')
  assert.equal(filtered[0]?.id, 'plan')
  assert.equal(matchExactSlashCommand(' /expand ')?.id, 'expand')
  assert.equal(matchExactSlashCommand('/unknown'), null)
})
