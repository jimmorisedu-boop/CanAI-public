import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareFolderSources, FolderSourcesPreparing } from './folderSourcePreparation.js'

test('source polls reuse one operation, report its failure once, and refresh after completion', async () => {
  let reject!: (error: Error) => void, calls = 0
  const failure = new Promise<never>((_, fail) => { reject = fail })
  const operation = () => { calls++; return failure }
  await assert.rejects(prepareFolderSources('test-failed-upload', operation), FolderSourcesPreparing)
  reject(new Error('Upload stopped'))
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(prepareFolderSources('test-failed-upload', operation), /Upload stopped/)
  assert.equal(calls, 1, 'a failed background upload must not restart on every poll')
  assert.equal(await prepareFolderSources('test-failed-upload', async () => 'new contents'), 'new contents')
  assert.equal(await prepareFolderSources('test-failed-upload', async () => 'changed contents'), 'changed contents')
})
