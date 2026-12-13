import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const entrypoint = fileURLToPath(new URL('./workspace-assistant/index.mjs', import.meta.url))
const tempRoot = path.resolve(process.cwd(), '../artifacts/.tmp')

function envelope(taskId, executionId, messageId, type, payload, replyTo) {
  return { protocolVersion: '1.0', messageId, taskId, executionId, type, ...(replyTo ? { replyTo } : {}), payload }
}

function ack(taskId, executionId, message) {
  return envelope(taskId, executionId, `host-ack-${message.messageId}`, 'ack', {
    eventCursor: 1, acceptedMessageId: message.messageId,
  }, message.messageId)
}

async function runAgent(t, { responses, maxIterations = 4, onWorkspaceTool, onLlmRequest, onCheckpoint, onMessage, checksEnabled = false, requiredChecks = [], stage6 = false, stage7 = false, input: extraInput = {} }) {
  await mkdir(tempRoot, { recursive: true })
  const root = await mkdtemp(path.join(tempRoot, 'workspace-assistant-budget-'))
  const taskId = `workspace-budget-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const executionId = `execution-${taskId}`
  const child = spawn(process.execPath, [entrypoint], {
    cwd: root,
    env: {
      NODE_ENV: 'production', CANAI_AGENT_TASK_ID: taskId, CANAI_AGENT_EXECUTION_ID: executionId, CANAI_AGENT_WORKSPACE: root,
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const closed = new Promise((resolve) => child.once('close', resolve))
  t.after(async () => {
    if (child.exitCode === null) child.kill()
    await closed
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })

  const inbox = []
  const waiters = []
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  input.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    for (let index = 0; index < waiters.length; index += 1) {
      if (!waiters[index].predicate(message)) continue
      const waiter = waiters.splice(index, 1)[0]
      waiter.resolve(message)
      return
    }
    inbox.push(message)
  })
  const waitFor = (predicate) => {
    const queued = inbox.findIndex(predicate)
    if (queued >= 0) return Promise.resolve(inbox.splice(queued, 1)[0])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((entry) => entry.resolve === resolve)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error(`workspace assistant regression timed out: ${stderr}`))
      }, 5_000)
      waiters.push({ predicate, resolve: (value) => { clearTimeout(timer); resolve(value) } })
    })
  }
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  const start = envelope(taskId, executionId, 'host-start', 'task.start', {
    taskType: 'workspace-chat', instruction: 'Make the requested bounded workspace change.',
    input: { maxIterations, ...(stage6 ? { workspaceStage6: true } : {}), ...(stage7 ? { workspaceStage7: true } : {}), ...(checksEnabled ? { checksEnabled, requiredChecks, maxCheckRuns: 6 } : {}), ...extraInput }, projectRef: { source: 'local', id: 'budget-regression' }, inputs: [], workspaceId: 'workspace-budget', connections: [],
    grants: [{ id: 'grant-workspace', connectionId: 'local-fal', status: 'active', tools: ['llm.request'] }],
  })

  send(start)
  const seen = { llmCalls: 0, workspaceCalls: 0 }
  let finished = null
  while (!finished) {
    const message = await waitFor(() => true)
    onMessage?.(message)
    if (message.type === 'hello') continue
    if (message.type === 'task.checkpoint') {
      onCheckpoint?.(message)
      send(ack(taskId, executionId, message))
      continue
    }
    if (message.type === 'tool.request') {
      const { operationId, tool } = message.payload
      if (tool === 'llm.request') {
        onLlmRequest?.(message, seen.llmCalls)
        const response = responses[seen.llmCalls]
        seen.llmCalls += 1
        assert.ok(response, `unexpected LLM call ${seen.llmCalls}`)
        send(envelope(taskId, executionId, `host-result-${message.messageId}`, 'tool.result', {
          operationId, tool, receiptId: `receipt-${operationId}`, status: 'succeeded', result: { text: typeof response === 'string' ? response : JSON.stringify(response) },
        }, message.messageId))
      } else {
        seen.workspaceCalls += 1
        const result = onWorkspaceTool?.(message) ?? { path: message.payload.arguments?.path ?? '.', bytes: 1, checksum: 'a'.repeat(64) }
        send(envelope(taskId, executionId, `host-result-${message.messageId}`, 'tool.result', {
          operationId, tool, receiptId: `receipt-${operationId}`, status: 'succeeded', result,
        }, message.messageId))
      }
      continue
    }
    if (message.type === 'task.finished' || message.type === 'task.paused') {
      finished = message
      send(ack(taskId, executionId, message))
    }
  }
  await closed
  return { finished, seen }
}

test('stage7 model offsets cannot break the canvas protocol or overlap Host layout', async t => {
  let args
  const value = await runAgent(t, { stage7: true, responses: [
    { toolCalls: [{ tool: 'canvas.create_results', arguments: { workspaceId: 'invented', items: [{ slotId: 'r1', caption: 'Result', artifact: { artifactId: 'artifact-1', revision: 1, checksum: 'a'.repeat(64) }, offset: { 'x:0': 0, x: 340, y: 0 } }] } }] },
    { toolCalls: [], answer: 'Saved to canvas.' },
  ], onWorkspaceTool: message => { args = message.payload.arguments; return { workspaceId: 'workspace-budget', items: [] } } })
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.equal(args.workspaceId, 'workspace-budget'); assert.equal(args.items[0].offset, undefined)
})

test('stage7 incomplete model JSON stops after two failures without spending the remaining allowance', async t => {
  const value = await runAgent(t, { stage7: true, maxIterations: 24, responses: ['{"toolCalls":[', '{"toolCalls":['] })
  assert.equal(value.seen.llmCalls, 2); assert.equal(value.finished.payload.outcome, 'failed')
  assert.match(value.finished.payload.summary, /two incomplete JSON/u)
})

test('selected folder image refs are forwarded to the next model turn in capture order', async t => {
  const ref = { artifactId: 'agent-folder-ref-test', revision: 1, checksum: 'c'.repeat(64) }
  const seenRefs = []
  const value = await runAgent(t, {
    responses: [
      { toolCalls: [{ tool: 'workspace.capture_image', arguments: { path: 'photo.jpg' } }], answer: '' },
      { toolCalls: [], answer: 'I inspected the selected image.' },
    ],
    onLlmRequest: message => { seenRefs.push(message.payload.arguments.refs) },
    onWorkspaceTool: message => message.payload.tool === 'workspace.capture_image'
      ? { artifact: { ...ref, kind: 'image', caption: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 10, mediaSrc: '/media/agent-folder-ref-test.jpg', provenance: 'reference' }, ref, source: { path: 'photo.jpg', name: 'photo.jpg', bytes: 10, mime: 'image/jpeg' } }
      : { path: '.', entries: [] },
  })
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.deepEqual(seenRefs, [[], [ref]])
})

async function launchControlled(root, taskId, executionId, payload, { autoStart = true } = {}) {
  const child = spawn(process.execPath, [entrypoint], {
    cwd: root,
    env: {
      NODE_ENV: 'production', CANAI_AGENT_TASK_ID: taskId, CANAI_AGENT_EXECUTION_ID: executionId,
      CANAI_AGENT_WORKSPACE: root, ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const inbox = []
  const waiters = []
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  input.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    for (let index = 0; index < waiters.length; index += 1) {
      if (!waiters[index].predicate(message)) continue
      const waiter = waiters.splice(index, 1)[0]
      waiter.resolve(message)
      return
    }
    inbox.push(message)
  })
  const waitFor = (predicate) => {
    const queued = inbox.findIndex(predicate)
    if (queued >= 0) return Promise.resolve(inbox.splice(queued, 1)[0])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`controlled agent timed out: ${stderr}`)), 5_000)
      waiters.push({ predicate, resolve: (value) => { clearTimeout(timer); resolve(value) } })
    })
  }
  const send = (message) => child.stdin.write(JSON.stringify(message) + '\n')
  if (autoStart) send(envelope(taskId, executionId, 'controlled-start', 'task.start', payload))
  return { child, waitFor, send, close: () => closed }
}

test('bounded exhaustion reports confirmed writes without a fifth model call', async (t) => {
  const responses = [0, 1, 2, 3].map((index) => ({
    toolCalls: [{
      tool: index === 3 ? 'workspace.write_text' : 'workspace.list',
      arguments: index === 3 ? { path: 'output/result.txt', text: 'saved by the host' } : { path: '.' },
    }],
    answer: '',
  }))
  const value = await runAgent(t, {
    responses,
    onWorkspaceTool: (message) => message.payload.tool === 'workspace.write_text'
      ? { path: 'output/result.txt', bytes: 15, checksum: 'b'.repeat(64) }
      : { path: '.', entries: [] },
  })

  assert.equal(value.seen.llmCalls, 4)
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.match(value.finished.payload.summary, /model-step limit/u)
  assert.doesNotMatch(value.finished.payload.summary, /Workspace request completed/u)
  assert.match(value.finished.payload.output.reply, /Saved output\/result\.txt/u)
  assert.match(value.finished.payload.output.reply, /model-step limit \(4\)/u)
  assert.doesNotMatch(value.finished.payload.output.reply, /toolCalls/u)
  const write = value.finished.payload.output.workspaceOperations.at(-1)
  assert.equal(write.tool, 'workspace.write_text')
  assert.match(write.operationId, /^workspace-tool-workspace-budget-/u)
  assert.equal(write.path, 'output/result.txt')
  assert.equal(write.status, 'done')
  assert.equal(write.checksum, 'b'.repeat(64))
  assert.equal(write.bytes, 15)
})

test('bounded exhaustion fails truthfully when no write or final answer exists', async (t) => {
  const responses = [0, 1, 2, 3].map(() => ({
    toolCalls: [{ tool: 'workspace.list', arguments: { path: '.' } }],
    answer: '',
  }))
  const value = await runAgent(t, {
    responses,
    onWorkspaceTool: () => ({ path: '.', entries: [] }),
  })

  assert.equal(value.seen.llmCalls, 4)
  assert.equal(value.finished.payload.outcome, 'failed')
  assert.match(value.finished.payload.summary, /No final assistant response/u)
  assert.match(value.finished.payload.summary, /4-step model limit/u)
  assert.equal(value.finished.payload.output, undefined)
  assert.equal(value.finished.payload.error.code, 'WORKSPACE_ASSISTANT_FAILED')
})

test('stage6 pauses after more than eight model turns instead of reporting success', async (t) => {
  const responses = Array.from({ length: 9 }, () => ({ toolCalls: [{ tool: 'workspace.list', arguments: { path: '.' } }], answer: '' }))
  const value = await runAgent(t, {
    stage6: true, maxIterations: 9, responses,
    onWorkspaceTool: message => message.payload.tool === 'workspace.project_context'
      ? { path: '.', instructions: [{ path: 'AGENTS.md', text: 'Keep the task bounded.', checksum: 'a'.repeat(64) }], documents: [], entries: [], scannedEntries: 1, truncated: false, fingerprint: 'f'.repeat(64), refreshedAt: 10 }
      : { path: '.', entries: [] },
  })
  assert.equal(value.seen.llmCalls, 9)
  assert.equal(value.finished.type, 'task.paused')
})

test('stage6 emits a pure structured plan update without an extra model call', async (t) => {
  const value = await runAgent(t, {
    stage6: true, maxIterations: 2,
    responses: [{ plan: { steps: [{ id: 'inspect', title: 'Inspect source', status: 'in_progress' }] }, toolCalls: [], answer: 'Done.' }],
    onWorkspaceTool: message => message.payload.tool === 'workspace.project_context'
      ? { path: '.', instructions: [], documents: [], entries: [], scannedEntries: 0, truncated: false, fingerprint: 'f'.repeat(64), refreshedAt: 10 }
      : { plan: { steps: [{ id: 'inspect', title: 'Inspect source', status: 'in_progress' }], updatedAt: 11 } },
  })
  assert.equal(value.seen.llmCalls, 1)
  assert.equal(value.finished.type, 'task.finished')
  assert.equal(value.finished.payload.outcome, 'succeeded')
})

test('stage6 refreshes scoped context for a dot-suffixed directory operation', async t => {
  const contextPaths = []
  const value = await runAgent(t, {
    stage6: true,
    maxIterations: 2,
    responses: [
      { toolCalls: [{ tool: 'workspace.list', arguments: { path: 'docs.v1' } }], answer: '' },
      { toolCalls: [], answer: 'Done.' },
    ],
    onWorkspaceTool: message => {
      if (message.payload.tool === 'workspace.project_context') {
        contextPaths.push(message.payload.arguments.path)
        return { path: message.payload.arguments.path, instructions: [], documents: [], entries: [], fingerprint: message.payload.arguments.path, truncated: false }
      }
      return { path: message.payload.arguments.path, entries: [] }
    },
  })
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.ok(contextPaths.includes('docs.v1'), `scoped context paths: ${JSON.stringify(contextPaths)}`)
})

test('stage4 multi-file allowance runs eight bounded turns and keeps context inside the quoted ceiling', async t => {
  const responses = Array.from({ length: 7 }, () => ({ toolCalls: [{ tool: 'workspace.read_text', arguments: { path: 'brief.md' } }], note: 'x'.repeat(9000) }))
  responses.push({ toolCalls: [], answer: 'Finished the bounded review.' })
  const value = await runAgent(t, {
    maxIterations: 8, responses,
    onWorkspaceTool: () => ({ path: 'brief.md', text: 'x'.repeat(7900), checksum: 'a'.repeat(64) }),
    onLlmRequest: message => {
      const messages = message.payload.arguments.messages
      assert.ok(messages.reduce((sum, row) => sum + row.text.length, 0) <= 64000)
      assert.match(messages[0].text, /workspace.patch_text/u)
      assert.match(messages[1].text, /Make the requested bounded workspace change/u)
    },
  })
  assert.equal(value.seen.llmCalls,8)
  assert.equal(value.finished.payload.outcome,'succeeded')
})

test('stage5 refuses an unverified final answer and continues until the failed check passes', async t => {
  let runs = 0
  const call = { toolCalls: [{ tool: 'workspace.run_check', arguments: { check: 'test' } }] }
  const value = await runAgent(t, {
    checksEnabled: true, requiredChecks: ['test'], maxIterations: 8,
    responses: [call, { answer: 'Everything passed.', toolCalls: [] }, call, { answer: 'The test now passes.', toolCalls: [] }],
    onWorkspaceTool: () => ({ check: 'test', projectPath: '.', status: ++runs === 1 ? 'failed' : 'passed', exitCode: runs === 1 ? 1 : 0, finishedAt: 30, stdout: '', stderr: runs === 1 ? 'AssertionError: expected 5, got -1' : '' }),
    onLlmRequest: (message, index) => {
      if (index === 2) assert.match(message.payload.arguments.messages.at(-1).text, /Verification is incomplete/u)
    },
  })
  assert.equal(runs,2)
  assert.equal(value.finished.payload.outcome,'succeeded')
})

test('stage5 passing checks before the last edit do not count as verification of that edit', async t => {
  let runs = 0
  const run = { toolCalls: [{ tool: 'workspace.run_check', arguments: { check: 'test' } }] }
  const value = await runAgent(t, {
    checksEnabled: true, requiredChecks: ['test'], maxIterations: 8,
    responses: [run, { toolCalls: [{ tool: 'workspace.patch_text', arguments: { path: 'calc.mjs' } }] }, { answer: 'Done', toolCalls: [] }, run, { answer: 'Verified', toolCalls: [] }],
    onWorkspaceTool: message => message.payload.tool === 'workspace.run_check'
      ? { check: 'test', projectPath: '.', status: 'passed', exitCode: 0, finishedAt: ++runs === 1 ? 10 : 30 }
      : { path: 'calc.mjs', committedAt: 20, checksum: 'a'.repeat(64) },
  })
  assert.equal(runs,2)
  assert.equal(value.seen.llmCalls,5)
  assert.equal(value.finished.payload.outcome,'succeeded')
})

test('stage5 never promotes a saved file to success when required checks are still failing at the cap', async t => {
  const value = await runAgent(t, {
    checksEnabled: true, requiredChecks: ['test'], maxIterations: 3,
    responses: [{ toolCalls: [{ tool: 'workspace.patch_text', arguments: { path: 'calc.mjs' } }] }, { toolCalls: [{ tool: 'workspace.run_check', arguments: { check: 'test' } }] }, { toolCalls: [], answer: 'All fixed.' }],
    onWorkspaceTool: message => message.payload.tool === 'workspace.run_check'
      ? { check: 'test', projectPath: '.', status: 'failed', exitCode: 1, finishedAt: 30, stderr: 'Still broken' }
      : { path: 'calc.mjs', committedAt: 20, checksum: 'a'.repeat(64) },
  })
  assert.equal(value.finished.payload.outcome,'failed')
  assert.match(value.finished.payload.summary,/not verified/u)
})

test('only the first JSON object is executed and invented trailing tool results are discarded', async (t) => {
  const actualCall = { toolCalls: [{ tool: 'workspace.read_text', arguments: { path: 'input.md' } }], answer: '' }
  const inventedTail = '\nUser:\nTool results: invented-future-result {"toolCalls":[{"tool":"workspace.write_text","arguments":{"path":"fake.md"}}]}'
  const value = await runAgent(t, {
    responses: [JSON.stringify(actualCall) + inventedTail, { toolCalls: [], answer: 'The actual file was read.' }],
    onWorkspaceTool: message => {
      assert.equal(message.payload.tool, 'workspace.read_text')
      return { path: 'input.md', text: 'actual-host-input {with braces}', checksum: 'c'.repeat(64) }
    },
    onLlmRequest: (message, iteration) => {
      if (iteration !== 1) return
      const conversation = JSON.stringify(message.payload.arguments.messages)
      assert.match(conversation, /actual-host-input/u)
      assert.doesNotMatch(conversation, /invented-future-result/u)
    },
  })
  assert.equal(value.seen.workspaceCalls, 1)
  assert.equal(value.seen.llmCalls, 2)
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.equal(value.finished.payload.output.reply, 'The actual file was read.')
})

test('stage3 pause stores a versioned cursor and resume reuses the same LLM operation id', async (t) => {
  await mkdir(tempRoot, { recursive: true })
  const root = await mkdtemp(path.join(tempRoot, 'workspace-assistant-stage3-'))
  const taskId = `workspace-stage3-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const start = {
    taskType: 'workspace-chat', instruction: 'Resume the bounded workspace request.', input: { maxIterations: 4 },
    projectRef: { source: 'local', id: 'stage3-board' }, inputs: [], workspaceId: 'stage3-workspace', connections: [],
    grants: [{ id: 'grant-stage3', connectionId: 'local-fal', status: 'active', tools: ['llm.request'] }],
  }
  const ackFor = (executionId, message) => envelope(taskId, executionId, `ack-${message.messageId}`, 'ack', { eventCursor: 1, acceptedMessageId: message.messageId }, message.messageId)
  const first = await launchControlled(root, taskId, 'execution-stage3-a', start)
  t.after(async () => { if (first.child.exitCode === null) first.child.kill(); await first.close(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  let checkpoint
  let paused
  while (!paused) {
    const message = await first.waitFor(() => true)
    if (message.type === 'hello') continue
    if (message.type === 'task.checkpoint') {
      checkpoint = message.payload
      first.send(ackFor('execution-stage3-a', message))
      if (message.payload.state?.phase === 'thinking') first.send(envelope(taskId, 'execution-stage3-a', 'pause-stage3', 'task.pause', { reason: 'stage3 test' }))
      continue
    }
    if (message.type === 'task.paused') { paused = message; first.send(ackFor('execution-stage3-a', message)); continue }
    if (message.type === 'tool.request') {
      const { operationId, tool } = message.payload
      first.send(envelope(taskId, 'execution-stage3-a', `result-${message.messageId}`, 'tool.result', {
        operationId, tool, receiptId: `receipt-${operationId}`, status: 'succeeded', result: { text: JSON.stringify({ toolCalls: [], answer: 'unexpected' }) },
      }, message.messageId))
    }
  }
  await first.close()
  assert.ok(checkpoint)
  assert.equal(paused.payload.checkpointId, checkpoint.checkpointId)
  assert.equal(checkpoint.stateVersion, 1)
  assert.equal(checkpoint.state.checkpointVersion, 1)
  assert.equal(checkpoint.state.cursor.phase, 'before-llm')
  assert.equal(checkpoint.state.operationIds['llm-0'], `workspace-llm-${taskId}-0`)

  const second = await launchControlled(root, taskId, 'execution-stage3-b', start, { autoStart: false })
  t.after(async () => { if (second.child.exitCode === null) second.child.kill(); await second.close() })
  second.send(envelope(taskId, 'execution-stage3-b', 'controlled-resume', 'task.resume', {
    start, checkpoint, decisions: [], receipts: [], eventCursor: 1,
  }))
  let finished
  while (!finished) {
    const message = await second.waitFor(() => true)
    if (message.type === 'hello') continue
    if (message.type === 'task.checkpoint') { second.send(ackFor('execution-stage3-b', message)); continue }
    if (message.type === 'tool.request') {
      const { operationId, tool } = message.payload
      assert.equal(operationId, `workspace-llm-${taskId}-0`)
      second.send(envelope(taskId, 'execution-stage3-b', `result-${message.messageId}`, 'tool.result', {
        operationId, tool, receiptId: `receipt-${operationId}`, status: 'succeeded', result: { text: JSON.stringify({ toolCalls: [], answer: 'resumed' }) },
      }, message.messageId))
      continue
    }
    if (message.type === 'task.finished') { finished = message; second.send(ackFor('execution-stage3-b', message)) }
  }
  await second.close()
  assert.equal(finished.payload.outcome, 'succeeded')
  assert.equal(finished.payload.output.reply, 'resumed')
})

test('stage3 resumes a planned fourth-turn write with an exhausted grant without a fifth LLM call', async (t) => {
  await mkdir(tempRoot, { recursive: true })
  const root = await mkdtemp(path.join(tempRoot, 'workspace-assistant-stage3-budget-'))
  const taskId = `workspace-stage3-budget-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const start = {
    taskType: 'workspace-chat', instruction: 'Finish the planned write.', input: { maxIterations: 4 },
    projectRef: { source: 'local', id: 'stage3-budget-board' }, inputs: [], workspaceId: 'stage3-budget-workspace', connections: [],
    grants: [{ id: 'grant-stage3-budget', connectionId: 'local-fal', status: 'exhausted', tools: ['llm.request'] }],
  }
  const checkpoint = {
    checkpointId: `checkpoint-${taskId}`,
    stateVersion: 1,
    state: {
      checkpointVersion: 1,
      phase: 'tool',
      iteration: 3,
      cursor: { phase: 'tool', iteration: 3, toolIndex: 0 },
      operationIds: { 'llm-3': `workspace-llm-${taskId}-3`, 'tool-3-0': `workspace-tool-${taskId}-3-0` },
      messages: [{ role: 'system', text: 'system' }, { role: 'user', text: 'Finish the planned write.' }, { role: 'assistant', text: '{"toolCalls":[]}' }],
      pendingToolPlan: [{ iteration: 3, index: 0, operationId: `workspace-tool-${taskId}-3-0`, tool: 'workspace.write_text', args: { path: 'output/fourth.txt', text: 'fourth turn' } }],
      confirmedResults: [], operations: [], toolResultMessageIndex: -1,
    },
    files: [],
  }
  const session = await launchControlled(root, taskId, 'execution-stage3-budget', start, { autoStart: false })
  t.after(async () => { if (session.child.exitCode === null) session.child.kill(); await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  session.send(envelope(taskId, 'execution-stage3-budget', 'resume-budget', 'task.resume', { start, checkpoint, decisions: [], receipts: [], eventCursor: 1 }))
  let finished
  let llmCalls = 0
  let writes = 0
  while (!finished) {
    const message = await session.waitFor(() => true)
    if (message.type === 'hello') continue
    if (message.type === 'task.checkpoint') { session.send(ack(taskId, 'execution-stage3-budget', message)); continue }
    if (message.type === 'tool.request') {
      const { operationId, tool } = message.payload
      if (tool === 'llm.request') llmCalls += 1
      if (tool === 'workspace.write_text') writes += 1
      session.send(envelope(taskId, 'execution-stage3-budget', `result-${message.messageId}`, 'tool.result', {
        operationId, tool, receiptId: `receipt-${operationId}`, status: 'succeeded', result: tool === 'workspace.write_text'
          ? { path: 'output/fourth.txt', bytes: 11, checksum: 'd'.repeat(64) }
          : { text: JSON.stringify({ toolCalls: [], answer: 'unexpected fifth call' }) },
      }, message.messageId))
      continue
    }
    if (message.type === 'task.finished') { finished = message; session.send(ack(taskId, 'execution-stage3-budget', message)) }
  }
  await session.close()
  assert.equal(llmCalls, 0)
  assert.equal(writes, 1)
  assert.equal(finished.payload.outcome, 'succeeded')
  assert.match(finished.payload.output.reply, /Saved output\/fourth\.txt/u)
})

test('protocol.error wakes the waiting tool and finishes the task instead of leaking a child', async (t) => {
  await mkdir(tempRoot, { recursive: true })
  const root = await mkdtemp(path.join(tempRoot, 'workspace-assistant-protocol-error-'))
  const taskId = `workspace-protocol-error-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const executionId = 'execution-protocol-error'
  const start = {
    taskType: 'workspace-chat', instruction: 'Trigger a bounded host error.', input: { maxIterations: 2 },
    projectRef: { source: 'local', id: 'protocol-error-board' }, inputs: [], workspaceId: 'protocol-error-workspace', connections: [],
    grants: [{ id: 'grant-protocol-error', connectionId: 'local-fal', status: 'active', tools: ['llm.request'] }],
  }
  const session = await launchControlled(root, taskId, executionId, start)
  t.after(async () => { if (session.child.exitCode === null) session.child.kill(); await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  let finished
  while (!finished) {
    const message = await session.waitFor(() => true)
    if (message.type === 'hello') continue
    if (message.type === 'task.checkpoint') { session.send(ack(taskId, executionId, message)); continue }
    if (message.type === 'tool.request') {
      assert.equal(message.payload.tool, 'llm.request')
      session.send(envelope(taskId, executionId, `protocol-error-${message.messageId}`, 'protocol.error', {
        error: { code: 'OPERATION_CONFLICT', message: 'request arguments changed', retryable: false }, fatal: false,
      }))
      continue
    }
    if (message.type === 'task.finished') { finished = message; session.send(ack(taskId, executionId, message)) }
  }
  await session.close()
  assert.equal(finished.payload.outcome, 'failed')
  assert.match(finished.payload.summary, /request arguments changed/u)
})

test('stage6 survives another crash after reconciling a large in-flight response', async t => {
  await mkdir(tempRoot, { recursive: true })
  const root = await mkdtemp(path.join(tempRoot, 'workspace-assistant-replay-window-'))
  const sessions = []
  t.after(async () => {
    for (const session of sessions) if (session.child.exitCode === null) session.child.kill()
    await Promise.all(sessions.map(session => session.close()))
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 })
  })
  const taskId = `workspace-replay-window-${Date.now()}`
  const operationId = `workspace-llm-${taskId}-0`
  const originalMessages = [{ role: 'system', text: 'Keep the exact paid request.' }, { role: 'user', text: 'Save the result.' },
    ...Array.from({ length: 4 }, () => ({ role: 'user', text: '文'.repeat(15_500) }))]
  const start = { taskType: 'workspace-chat', instruction: 'Save the result.', input: { workspaceStage6: true, maxIterations: 4 },
    projectRef: { source: 'local', id: 'replay-window-board' }, inputs: [], workspaceId: 'replay-window-workspace', connections: [],
    grants: [{ id: 'grant-replay-window', connectionId: 'local-fal', status: 'active', tools: ['llm.request'] }] }
  let checkpoint = { checkpointId: 'thinking-before-restart', stateVersion: 1, files: [], state: {
    checkpointVersion: 1, phase: 'thinking', iteration: 0, cursor: { phase: 'before-llm', iteration: 0 },
    operationIds: { 'llm-0': operationId }, inFlightLlm: { operationId, iteration: 0 }, messages: originalMessages,
    context: { path: '.', fingerprint: 'stable-root' }, contextByPath: { '.': 'stable-root' }, contextInstructionKeys: [],
    pendingToolPlan: [], confirmedResults: [], operations: [], toolResultMessageIndex: -1,
  } }
  const paidReceipt = { operationId, tool: 'llm.request', receiptId: 'paid-response', status: 'succeeded', result: {
    text: JSON.stringify({ toolCalls: [{ tool: 'workspace.write_text', arguments: { path: 'result.txt', text: 'saved once' } }] }),
  } }
  const contextResult = { path: '.', fingerprint: 'stable-root', instructions: [], documents: [], entries: [], refreshedAt: 1, truncated: false }
  let writes = 0, newModelCalls = 0, oldRequestReconciliations = 0, finished
  for (const attempt of [0, 1]) {
    const executionId = `execution-replay-window-${attempt}`
    const session = await launchControlled(root, taskId, executionId, start, { autoStart: false })
    sessions.push(session)
    session.send(envelope(taskId, executionId, `resume-window-${attempt}`, 'task.resume', {
      start, checkpoint, decisions: [], receipts: attempt === 0 ? [] : [paidReceipt], eventCursor: 1,
    }))
    while (!finished) {
      const message = await session.waitFor(() => true)
      if (message.type === 'hello' || message.type === 'task.progress') continue
      if (message.type === 'task.checkpoint') {
        if (attempt === 0) {
          assert.equal(message.payload.state.phase, 'context')
          assert.deepEqual(message.payload.state.messages, originalMessages)
          assert.deepEqual(message.payload.state.inFlightLlm, { operationId, iteration: 0, refs: [] })
          assert.ok(Buffer.byteLength(JSON.stringify(message)) < 256 * 1024, 'the large request must be serialized only once')
          checkpoint = message.payload
          session.child.kill()
          await session.close()
          break
        }
        session.send(ack(taskId, executionId, message))
        continue
      }
      if (message.type === 'tool.request') {
        const { operationId: requestedId, tool, arguments: args } = message.payload
        let result
        if (tool === 'llm.request' && requestedId === operationId) {
          assert.equal(attempt, 0, 'the next restart must consume the durable paid response')
          assert.deepEqual(args.messages, originalMessages)
          oldRequestReconciliations++
          result = paidReceipt.result
        } else if (tool === 'llm.request') {
          newModelCalls++
          result = { text: JSON.stringify({ toolCalls: [], answer: 'Saved once.' }) }
        } else if (tool === 'workspace.project_context') result = contextResult
        else {
          assert.equal(tool, 'workspace.write_text')
          assert.equal(args.path, 'result.txt')
          writes++
          result = { path: 'result.txt', checksum: 'c'.repeat(64), committedAt: 1, bytes: 10 }
        }
        session.send(envelope(taskId, executionId, `result-${message.messageId}`, 'tool.result', {
          operationId: requestedId, tool, receiptId: `receipt-${requestedId}`, status: 'succeeded', result,
        }, message.messageId))
        continue
      }
      if (message.type === 'task.finished') { finished = message; session.send(ack(taskId, executionId, message)) }
    }
  }
  await sessions[1].close()
  assert.equal(oldRequestReconciliations, 1)
  assert.equal(newModelCalls, 1)
  assert.equal(writes, 1)
  assert.equal(finished.payload.outcome, 'succeeded')
})

test('stage6 long Unicode file reads keep every checkpoint and model message inside protocol bounds', async t => {
  const readTurns = Array.from({ length: 20 }, (_, index) => ({ toolCalls: [{ tool: 'workspace.read_text', arguments: { path: `input-${index}.txt` } }] }))
  const value = await runAgent(t, {
    stage6: true, maxIterations: 24, responses: [...readTurns, { toolCalls: [], answer: 'Read all files.' }],
    onWorkspaceTool: message => message.payload.tool === 'workspace.project_context'
      ? { path: '.', fingerprint: 'stable-root', instructions: [{ path: 'AGENTS.md', checksum: 'a'.repeat(64), text: '文'.repeat(2000) }], documents: [], entries: [], truncated: false }
      : { path: message.payload.arguments.path, text: '文'.repeat(7900), checksum: 'b'.repeat(64), bytes: 23700 },
    onLlmRequest: message => {
      assert.ok(message.payload.arguments.messages.every(row => row.text.length <= 16000), 'every model message must fit the schema')
    },
    onCheckpoint: message => assert.ok(Buffer.byteLength(JSON.stringify(message)) < 256 * 1024, 'every checkpoint must fit the NDJSON line bound'),
  })
  assert.equal(value.seen.llmCalls, 21)
  assert.equal(value.finished.payload.outcome, 'succeeded')
})

test('codex plan mode filters out mutating calls, emits bounded commentary, and admits list_board/list_models', async t => {
  const seenProgress = []
  let rejectedSecondCall = false
  const value = await runAgent(t, {
    stage6: true,
    maxIterations: 4,
    input: { assistantMode: 'plan', effort: 'high' },
    responses: [
      {
        commentary: 'Reviewing canvas cards and available studio models.',
        plan: { steps: [{ id: 'step-1', title: 'Inspect board and models', status: 'in_progress' }] },
        toolCalls: [
          { tool: 'workspace.list_board', arguments: { limit: 10 } },
          { tool: 'workspace.list_models', arguments: { kind: 'image' } },
          { tool: 'workspace.write_text', arguments: { path: 'should-not-run.txt', text: 'nope' } },
        ],
        answer: '',
      },
      {
        toolCalls: [{ tool: 'workspace.write_text', arguments: { path: 'still-blocked.txt', text: 'nope' } }],
        answer: 'Execution plan ready.',
        actions: [{ kind: 'reply', title: 'Run this plan', text: 'Execute the approved plan above.', mode: 'send' }],
      },
    ],
    onMessage: message => {
      if (message.type === 'task.progress' && message.payload?.stageId?.startsWith('workspace-commentary-')) {
        seenProgress.push(message.payload)
      }
    },
    onWorkspaceTool: message => {
      if (message.payload.tool === 'workspace.project_context') {
        return { path: '.', fingerprint: 'plan-root', instructions: [], documents: [], entries: [], truncated: false }
      }
      if (message.payload.tool === 'workspace.list_board') {
        return { revision: 1, totalCount: 1, matchedCount: 1, selectedCount: 0, counts: { image: 1 }, items: [{ id: 'i1', kind: 'image', title: 'Hero' }], truncated: false }
      }
      if (message.payload.tool === 'workspace.list_models') {
        return { totalCount: 1, truncated: false, defaults: { image: 'chatgpt-image-2' }, models: [{ id: 'chatgpt-image-2', name: 'ChatGPT Image', kind: 'image' }] }
      }
      if (message.payload.tool === 'workspace.write_text') {
        rejectedSecondCall = true
        throw new Error('Write must not run in plan mode')
      }
      return {}
    },
  })
  assert.equal(rejectedSecondCall, false)
  assert.equal(seenProgress.length, 1)
  assert.equal(seenProgress[0].status, 'running')
  assert.ok(seenProgress[0].label.length <= 200)
  assert.equal(value.finished.payload.outcome, 'succeeded')
  assert.equal(value.finished.payload.output.reply, 'Execution plan ready.')
})

