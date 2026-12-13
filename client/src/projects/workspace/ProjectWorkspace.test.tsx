import assert from 'node:assert/strict'
import fsSync from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantProjectSources } from './AssistantProjectSources'
import { WorkspaceDialog } from './ProjectWorkspace'
import { WorkspaceDocumentsPanel } from './WorkspaceDocumentsPanel'
import { workspaceFolderControlsState } from './WorkspaceFolderPanel'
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
  assert.match(html, /accept="\.txt,\.md,\.markdown,\.json,\.csv,\.yaml,\.yml/)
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

test('folder controls keep Change folder enabled during syncing and honor fileToolsReady', () => {
  assert.deepEqual(
    workspaceFolderControlsState({ supported: true, connected: true, status: 'error', fileToolsReady: true, syncing: true }, false),
    { canOpen: true, canCheck: false, canReconnect: false, canChange: true },
  )
  assert.deepEqual(
    workspaceFolderControlsState({ supported: true, connected: true, status: 'error', fileToolsReady: false, syncing: false }, false),
    { canOpen: false, canCheck: true, canReconnect: true, canChange: true },
  )
  assert.deepEqual(
    workspaceFolderControlsState({ supported: true, connected: false, status: 'unselected', syncing: false }, false),
    { canOpen: false, canCheck: false, canReconnect: false, canChange: true },
  )
  assert.deepEqual(
    workspaceFolderControlsState({ supported: true, connected: true, status: 'ready', fileToolsReady: true, syncing: false }, true),
    { canOpen: false, canCheck: false, canReconnect: false, canChange: false },
  )
})

test('folder retry waits silently instead of toggling busy mode every 500 ms', () => {
  const source = fsSync.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'WorkspaceFolderPanel.tsx'),
    'utf8',
  )
  assert.doesNotMatch(source, /setTimeout\(bind,/u)
  assert.match(source, /if \(retryAt === null \|\| !selection \|\| busy \|\| disabled\) return[\s\S]*workspaceFolder\.bind\(projectId, selected\.selectionId\)/u)
})

test('ProjectWorkspace defaults deviceFolder to false and WorkspaceDocumentsPanel omits Project folder prompt', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const workspaceSource = fsSync.readFileSync(path.join(dir, 'ProjectWorkspace.tsx'), 'utf8')
  assert.match(workspaceSource, /export function ProjectWorkspace\([\s\S]*?deviceFolder = false/u)

  const docsHtml = renderToStaticMarkup(
    <WorkspaceDocumentsPanel
      compact
      canEdit
      onOpenText={() => {}}
      transport={{
        list: async () => [],
        upload: async () => { throw new Error('unexpected') },
        retry: async () => { throw new Error('unexpected') },
        download: async () => { throw new Error('unexpected') },
      }}
    />,
  )
  assert.doesNotMatch(docsHtml, /Project folder/u)
  assert.match(docsHtml, /Text and scanned pages become searchable/u)
})

test('ProjectWorkspace and topbar workspace portal are removed from desktop and tablet surfaces', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const repoRoot = path.resolve(dir, '../../../../')
  for (const rel of [
    'client/src/spaces/canvas/CanvasSpace.tsx',
    'local-edition/overrides/client/src/spaces/canvas/CanvasSpace.tsx',
    'client/src/tablet/TabletBoard.tsx',
  ]) {
    const filePath = path.join(repoRoot, rel)
    if (rel.startsWith('local-edition/') && !fsSync.existsSync(filePath)) continue
    const source = fsSync.readFileSync(filePath, 'utf8')
    assert.doesNotMatch(source, /\bProjectWorkspace\b/u, rel)
  }
  const tabletTopbar = fsSync.readFileSync(path.join(repoRoot, 'client/src/tablet/TabletTopbar.tsx'), 'utf8')
  assert.doesNotMatch(tabletTopbar, /top-bar-workspace-portal/u)

  const sourcesHtml = renderToStaticMarkup(
    <AssistantProjectSources
      projectId="local:p1"
      message={{ id: 'm1', role: 'assistant', text: '', status: 'done', reply: 'ok', createdAt: 1, projectMemoryFailed: true }}
    />,
  )
  assert.match(sourcesHtml, /Project memory was not updated\./u)
  assert.doesNotMatch(sourcesHtml, /Project materials/iu)
})
