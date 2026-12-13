import assert from 'node:assert/strict'
import test from 'node:test'
import { AgentHostAdmission } from './host-admission.js'
import { AgentHostError } from './host-shared.js'

test('AgentHostAdmission enforces maxParallelTasks > 1, transfer, and release', () => {
  const admission = new AgentHostAdmission()
  const key = 'pkg:demo'

  admission.reservePackage(key, 'req-1', 2)
  admission.reservePackage(key, 'req-1', 2)
  admission.reservePackage(key, 'req-2', 2)

  assert.throws(
    () => admission.reservePackage(key, 'req-3', 2),
    (err: unknown) => err instanceof AgentHostError && err.code === 'PACKAGE_BUSY',
  )

  admission.transferPackage(key, 'req-1', 'task-1', 2)
  assert.throws(
    () => admission.reservePackage(key, 'req-3', 2),
    (err: unknown) => err instanceof AgentHostError && err.code === 'PACKAGE_BUSY',
  )

  admission.release('task-1')
  admission.reservePackage(key, 'req-3', 2)
})
