import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkspaceDialog } from './ProjectWorkspace'
import { WorkspaceStore } from './store'
import type { MaterialInput, WorkspaceTransport } from './types'
import { PROJECT_MEMORY_SEED } from '../../../../packages/project-memory/contract'

function fixture(projectId = 'local:folder-test') {
  const transport: WorkspaceTransport = {
    load: async () => ({ version: 1, projectId, headSeq: 0, materials: [] }),
    create: async () => { throw new Error('Unexpected material creation') },
    update: async () => { throw new Error('Unexpected material update') },
  }
  const store = new WorkspaceStore(projectId, transport)
  store.applyManifest({ version: 1, projectId, headSeq: 0, materials: [] })
  return { projectId, store }
}

function render(deviceFolder: boolean, initialDraft?: MaterialInput, projectId?: string) {
  return renderToStaticMarkup(<WorkspaceDialog {...fixture(projectId)} canEdit deviceFolder={deviceFolder} initialDraft={initialDraft} onClose={() => {}} />)
}

test('desktop folder entry is focused on the folder instead of opening the materials editor', () => {
  const html = render(true)
  assert.match(html, /<h2[^>]*>Project folder<\/h2>/)
  assert.match(html, />Project materials<\/button>/)
  assert.doesNotMatch(html, /Search project materials|Document title|Document text|Import text files|New note/)
})

test('network boards use the same compact folder entry with an explicit personal-copy scope', () => {
  const html = render(true, undefined, 'cloud:folder-test')
  assert.match(html, /<h2[^>]*>Project folder<\/h2>/)
  assert.match(html, /Your private folder on this computer/)
  assert.doesNotMatch(html, /Document text|Import text files/)
})

test('devices without local folder access still open materials directly', () => {
  const html = render(false)
  assert.match(html, /<h2[^>]*>Project materials<\/h2>/)
  assert.match(html, /Search project materials/)
  assert.match(html, /Import text files/)
})

test('saving an Assistant excerpt opens its material draft directly', () => {
  const html = render(true, { title: 'Project decisions', kind: 'memory', format: 'markdown', text: 'Approved: warm lighting.' })
  assert.match(html, /<h2[^>]*>Project materials<\/h2>/)
  assert.match(html, /Approved: warm lighting\./)
  assert.match(html, /value="Project decisions"/)
})

test('managed project memory opens in a readable view and manual notes remain editable text', () => {
  const html = render(true, { title: 'Project memory', kind: 'memory', format: 'markdown', text: PROJECT_MEMORY_SEED })
  assert.match(html, /Confirmed project decisions will appear here/)
  assert.match(html, /Edit source text/)
  assert.doesNotMatch(html, /CANAI_PROJECT_MEMORY|aria-label="Document text"/)
  const manual = render(true, { title: 'My memory', kind: 'memory', format: 'markdown', text: 'Keep this manual note exactly.' })
  assert.match(manual, /aria-label="Document text"/)
  assert.match(manual, /Keep this manual note exactly\./)
})
