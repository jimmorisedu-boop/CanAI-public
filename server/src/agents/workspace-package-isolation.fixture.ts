import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { config } from '../config.js'
import { createProject } from '../projects.js'

// This child fixture is launched by workspace-package-isolation.test.ts. The static
// production imports above intentionally run before the fixture is loaded:
// that is the ordering which previously let config.ts select server/data.
test('preloaded production modules stay inside the test data root', async () => {
  const fixture = await import('./workspace-package.fixture.js')
  assert.ok(fixture.config === config)
  const project = await createProject('package isolation child', {
    version: 1,
    items: [],
    camera: { x: 0, y: 0, scale: 1 },
    archive: [],
    assets: [],
  })
  assert.ok(process.env.CANAI_ISOLATION_RESULT_FILE)
  await fs.writeFile(process.env.CANAI_ISOLATION_RESULT_FILE, JSON.stringify({
    dataDir: process.env.CANAI_DATA_DIR,
    projectFile: config.projectFile,
    projectId: project.id,
    scratchRoot: fixture.fixtureScratchRoot,
  }), { flag: 'wx' })
})
