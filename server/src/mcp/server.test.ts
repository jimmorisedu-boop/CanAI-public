import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'

const exec = promisify(execFile)

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-server-'))
const prevDataDir = process.env.CANAI_DATA_DIR
const prevEnvFile = process.env.CANAI_ENV_FILE
const prevMock = process.env.CANAI_MOCK
process.env.CANAI_DATA_DIR = dataDir
process.env.CANAI_ENV_FILE = path.join(dataDir, 'missing.env')
process.env.CANAI_MOCK = '1'

const [
  { CATALOG },
  { config },
  { catalogLibrary },
  { ffmpegBinary },
  { jobs },
  { mediaWritePath },
  { ensureProjects, loadProjectSnapshot, mutateProjectSnapshot, saveProjectSnapshot },
  { loadSettings, saveSettings },
  { heartbeatBoard, resetBoardPresence, updateBoardViewport },
  { resetMacroRuns },
  { parseEncoders, pickEncoder },
  { deleteSessionDraft, saveSessionDraft },
  { subscribeBoardEvents },
  { workflowStore },
  { createCanaiMcpServer },
] = await Promise.all([
  import('../catalog.js'),
  import('../config.js'),
  import('../catalogLibrary.js'),
  import('../ffmpegTools.js'),
  import('../jobs.js'),
  import('../mediaLayout.js'),
  import('../projects.js'),
  import('../settings.js'),
  import('../boardPresence.js'),
  import('../macroRuns.js'),
  import('../videoEncoder.js'),
  import('../sessionDraft.js'),
  import('../projectEvents.js'),
  import('../workflows.js'),
  import('./server.js'),
])

await ensureProjects()

const mcp = createCanaiMcpServer({
  isShuttingDown: () => false,
})

async function rpc(method: string, params?: unknown, id: string | number = 1) {
  const response = await mcp.handleRpcMessage({
    jsonrpc: '2.0',
    id,
    method,
    ...(params !== undefined ? { params } : {}),
  })
  assert.ok(response, `Expected JSON-RPC response for ${method}`)
  return response
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const res = await rpc('tools/call', { name, arguments: args })
  assert.equal(res.error, undefined, `Unexpected RPC error for ${name}: ${res.error?.message}`)
  return res.result as {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
    structuredContent?: Record<string, unknown>
  }
}

test('MCP protocol, board CRUD, canvas items, preview render, and mock generation', async (t) => {
  t.after(async () => {
    for (const job of jobs.all()) jobs.remove(job.id)
    await jobs.persistNow().catch(() => undefined)
    if (prevDataDir === undefined) delete process.env.CANAI_DATA_DIR
    else process.env.CANAI_DATA_DIR = prevDataDir
    if (prevEnvFile === undefined) delete process.env.CANAI_ENV_FILE
    else process.env.CANAI_ENV_FILE = prevEnvFile
    if (prevMock === undefined) delete process.env.CANAI_MOCK
    else process.env.CANAI_MOCK = prevMock
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
  })

  await t.test('handshake, notifications, ping, tools, resources, and prompts', async () => {
    const names: string[] = []
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'unit-test-client', version: '1.0.0' },
    })
    assert.ok(init.result)

    const init2 = await mcp.handleRpcMessage(
      {
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'Cursor' } },
      },
      { setClientName: (name) => names.push(name) },
    )
    assert.equal(init2?.id, 'init-1')
    assert.equal((init2?.result as { protocolVersion: string }).protocolVersion, '2025-03-26')
    assert.deepEqual(names, ['Cursor'])

    const initFuture = await rpc('initialize', {
      protocolVersion: '2026-01-01',
      clientInfo: { name: 'Future Client' },
    })
    assert.equal((initFuture.result as { protocolVersion: string }).protocolVersion, '2025-06-18')

    // structuredContent is included for 2025-06-18 and omitted for legacy 2024-11-05 / 2025-03-26 sessions
    const legacyCall = await mcp.handleRpcMessage(
      { jsonrpc: '2.0', id: 'legacy-1', method: 'tools/call', params: { name: 'canvas_status', arguments: {} } },
      { protocolVersion: '2024-11-05' },
    )
    const legacyResult = legacyCall?.result as { content: Array<{ text?: string }>; structuredContent?: unknown }
    assert.equal(legacyResult.structuredContent, undefined)
    assert.equal(typeof JSON.parse(legacyResult.content[0]!.text!).boardCount, 'number')

    const modernCall = await mcp.handleRpcMessage(
      { jsonrpc: '2.0', id: 'modern-1', method: 'tools/call', params: { name: 'canvas_status', arguments: {} } },
      { protocolVersion: '2025-06-18' },
    )
    assert.ok((modernCall?.result as { structuredContent?: unknown })?.structuredContent)

    const notif = await mcp.handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(notif, null)

    const ping = await rpc('ping')
    assert.deepEqual(ping.result, {})

    const listTools = await rpc('tools/list')
    const tools = (listTools.result as { tools: Array<{ name: string }> }).tools
    assert.ok(tools.length >= 27)
    for (const expected of [
      'canvas_get_guide', 'canvas_status', 'canvas_list_boards', 'canvas_create_board', 'canvas_get_board',
      'canvas_get_item', 'canvas_render_preview', 'canvas_focus_viewport',
      'canvas_list_versions', 'canvas_restore_version',
      'canvas_add_text', 'canvas_add_media', 'canvas_batch', 'canvas_update_items', 'canvas_arrange_items',
      'canvas_reorder_items', 'canvas_duplicate_items', 'canvas_delete_items',
      'canvas_restore_archived', 'canvas_manage_pins', 'canvas_generate', 'canvas_export_sequence',
      'canvas_get_macro_run', 'canvas_cancel_macro_run',
    ]) {
      assert.ok(tools.some((tool) => tool.name === expected), `Missing tool ${expected}`)
    }

    const resList = await rpc('resources/list')
    const resources = (resList.result as { resources: Array<{ uri: string }> }).resources
    assert.ok(resources.length >= 5)
    assert.ok(resources.some((r) => r.uri === 'canai://guide'), 'Missing canai://guide resource')

    const guideRes = await rpc('resources/read', { uri: 'canai://guide' })
    const guideContents = (guideRes.result as { contents: Array<{ mimeType?: string; text: string }> }).contents
    assert.equal(guideContents[0]?.mimeType, 'text/markdown')
    assert.match(guideContents[0]!.text, /canai-studio-mcp/u)
    assert.match(guideContents[0]!.text, /canvas_render_preview/u)
    assert.match(guideContents[0]!.text, /Motion\.md/u)
    assert.match(guideContents[0]!.text, /HyperFrames/u)
    assert.match(guideContents[0]!.text, /Sculta/u)
    assert.match(guideContents[0]!.text, /canvas_export_sequence/u)
    assert.match(guideContents[0]!.text, /nine-grid/iu)

    const tplList = await rpc('resources/templates/list')
    const resourceTemplates = (tplList.result as { resourceTemplates: Array<{ uriTemplate: string }> }).resourceTemplates
    assert.ok(resourceTemplates.length >= 4)
    assert.ok(resourceTemplates.some((tpl) => tpl.uriTemplate === 'canai://guide/{topic}'))
    assert.ok(resourceTemplates.some((tpl) => tpl.uriTemplate === 'canai://boards/{boardId}/items/{itemId}/preview'))

    const statusRes = await rpc('resources/read', { uri: 'canai://status' })
    const contents = (statusRes.result as { contents: Array<{ text: string }> }).contents
    assert.match(contents[0]!.text, /"mockMode": true/u)

    const promptsList = await rpc('prompts/list')
    assert.ok((promptsList.result as { prompts: unknown[] }).prompts.length >= 7)

    const promptRes = await rpc('prompts/get', {
      name: 'create_storyboard',
      arguments: { topic: 'neon night cafe' },
    })
    const promptMsg = (promptRes.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    assert.match(promptMsg, /neon night cafe/u)

    const briefPromptRes = await rpc('prompts/get', {
      name: 'brief_to_production',
      arguments: { briefSource: 'C:\\Projects\\Campaign' },
    })
    const briefPromptMsg = (briefPromptRes.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    assert.match(briefPromptMsg, /Campaign/u)
    assert.match(briefPromptMsg, /canvas_add_media/u)

    const folderPromptRes = await rpc('prompts/get', {
      name: 'import_folder_to_board',
      arguments: { folderPath: 'C:\\Assets\\Shots' },
    })
    const folderPromptMsg = (folderPromptRes.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    assert.match(folderPromptMsg, /Shots/u)
    assert.match(folderPromptMsg, /canvas_arrange_items/u)
  })

  let boardId = ''
  let textId = ''
  let imageId = ''
  let dupId = ''

  await t.test('board lifecycle, text/media ingestion, SVG rejection, and item manipulation', async () => {
    const created = await callTool('canvas_create_board', { name: 'MCP Test Board' })
    assert.equal(created.isError, undefined)
    boardId = String(created.structuredContent?.boardId)
    assert.ok(boardId)

    const listRes = await callTool('canvas_list_boards')
    const boards = listRes.structuredContent?.boards as Array<{ boardId: string; name: string }>
    assert.ok(boards.some((b) => b.boardId === boardId && b.name === 'MCP Test Board'))

    const boardUri = await rpc('resources/read', { uri: `canai://boards/${boardId}` })
    assert.match((boardUri.result as { contents: Array<{ text: string }> }).contents[0]!.text, /"boardId":/u)

    const textRes = await callTool('canvas_add_text', {
      boardId,
      text: 'Hero establishing frame',
      x: 100,
      y: 120,
      mark: 1,
    })
    assert.equal(textRes.isError, undefined)
    const textItem = textRes.structuredContent?.item as { id: string; x: number; y: number }
    textId = textItem.id

    const pngBuf = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 211, g: 63, b: 33, alpha: 1 } },
    }).png().toBuffer()

    const mediaRes = await callTool('canvas_add_media', {
      boardId,
      base64: `data:image/png;base64,${pngBuf.toString('base64')}`,
      name: 'vermilion-sample',
      nearItemId: textId,
      mark: 2,
    })
    assert.equal(mediaRes.isError, undefined)
    const imgItem = mediaRes.structuredContent?.item as { id: string; src: string; naturalWidth: number; naturalHeight: number }
    imageId = imgItem.id
    assert.match(imgItem.src, /^\/media\//u)
    assert.equal(imgItem.naturalWidth, 32)
    assert.equal(imgItem.naturalHeight, 24)

    // Never allow base64 in persisted project.json
    const snapOnDisk = await loadProjectSnapshot(boardId)
    assert.doesNotMatch(JSON.stringify(snapOnDisk?.snapshot), /data:image/u)

    const svgErr = await callTool('canvas_add_media', {
      boardId,
      base64: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64')}`,
    })
    assert.equal(svgErr.isError, true)
    assert.match(svgErr.content[0]!.text ?? '', /SVG/u)

    // Duplicate + update + arrange + reorder
    const dupRes = await callTool('canvas_duplicate_items', {
      boardId,
      itemIds: [textId],
      offsetX: 60,
      offsetY: 80,
    })
    dupId = ((dupRes.structuredContent?.created as Array<{ id: string }>)[0]!).id

    const updateRes = await callTool('canvas_update_items', {
      boardId,
      updates: [{ itemId: dupId, text: 'Updated copy frame', fontSize: 18 }],
    })
    assert.deepEqual(updateRes.structuredContent?.updatedIds, [dupId])

    const alignRes = await callTool('canvas_arrange_items', {
      boardId,
      itemIds: [textId, imageId, dupId],
      mode: 'grid',
      columns: 2,
      gap: 24,
    })
    assert.equal((alignRes.structuredContent?.arranged as unknown[]).length, 3)

    const reorderRes = await callTool('canvas_reorder_items', {
      boardId,
      itemIds: [textId],
      position: 'front',
    })
    const order = reorderRes.structuredContent?.itemOrder as string[]
    assert.equal(order[order.length - 1], textId)

    // Archive and restore
    const archiveRes = await callTool('canvas_delete_items', {
      boardId,
      itemIds: [dupId],
      mode: 'archive',
    })
    assert.deepEqual(archiveRes.structuredContent?.removedIds, [dupId])

    const restoreRes = await callTool('canvas_restore_archived', {
      boardId,
      itemIds: [dupId],
    })
    assert.deepEqual(restoreRes.structuredContent?.restoredIds, [dupId])

    // Pin & unpin shelf asset
    const pinRes = await callTool('canvas_manage_pins', {
      boardId,
      action: 'pin',
      slot: 0,
      itemId: imageId,
    })
    assert.equal((pinRes.structuredContent?.assets as Array<{ slot: number }>)[0]?.slot, 0)
  })

  await t.test('visual inspection: canvas_get_item image block, localPath & canvas_render_preview PNG', async () => {
    const itemRes = await callTool('canvas_get_item', {
      boardId,
      itemId: imageId,
      includeImage: true,
    })
    const imgBlock = itemRes.content.find((c) => c.type === 'image')
    assert.ok(imgBlock && imgBlock.mimeType === 'image/webp' && (imgBlock.data?.length ?? 0) > 10)
    const imageLocalPath = itemRes.structuredContent?.localPath as string | undefined
    assert.ok(imageLocalPath, 'expected read-only localPath for local media item')
    assert.equal((await fs.stat(imageLocalPath)).isFile(), true)

    const textGetRes = await callTool('canvas_get_item', { boardId, itemId: textId })
    assert.equal(textGetRes.structuredContent?.localPath, undefined)

    const preview = await callTool('canvas_render_preview', {
      boardId,
      maxSize: 640,
      showIds: true,
    })
    const pngBlock = preview.content.find((c) => c.type === 'image')
    assert.ok(pngBlock && pngBlock.mimeType === 'image/png' && pngBlock.data)
    const decoded = Buffer.from(pngBlock.data, 'base64')
    assert.deepEqual(decoded.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    assert.ok((preview.structuredContent?.renderedItems as number) >= 3)
  })

  await t.test('canvas_generate in CANAI_MOCK=1 & mcpAllowGeneration=false enforcement', async () => {
    const genRes = await callTool('canvas_generate', {
      boardId,
      kind: 'image',
      prompt: 'Quiet architectural studio sketch',
      referenceItemIds: [imageId],
      wait: true,
      waitTimeoutSec: 30,
    })
    assert.equal(genRes.isError, undefined, genRes.content[0]?.text)
    const jobRow = (genRes.structuredContent?.jobs as Array<{
      jobId: string
      job: { status: string; result?: { url?: string } }
      placedItem: { id: string; src: string } | null
    }>)[0]!
    assert.equal(jobRow.job.status, 'done')
    assert.ok(jobRow.placedItem)
    assert.match(jobRow.placedItem.src, /^\/media\//u)

    // Default mcpAllowGeneration=false blocks non-mock generation; enabling true allows admission checks to run
    const current = await loadSettings()
    await saveSettings({ ...current, mcpAllowGeneration: false })
    const prevMockMode = config.mockMode
    config.mockMode = false
    try {
      const blocked = await callTool('canvas_generate', {
        boardId,
        kind: 'image',
        prompt: 'Should be blocked when permission is off',
      })
      assert.equal(blocked.isError, true)
      assert.match(blocked.content[0]!.text ?? '', /disabled/u)

      // Disabled catalog model must be rejected even when generation is enabled
      await saveSettings({ ...current, mcpAllowGeneration: true })
      const catalogTarget = CATALOG.find((m) => m.kind === 'image')!
      const lib = catalogLibrary.view()
      await catalogLibrary.setLifecycle(catalogTarget.id, 'disabled', lib.revision)
      try {
        const disabledModelRes = await callTool('canvas_generate', {
          boardId,
          kind: 'image',
          model: catalogTarget.id,
          prompt: 'Should be blocked when model is disabled',
        })
        assert.equal(disabledModelRes.isError, true)
        assert.match(disabledModelRes.content[0]!.text ?? '', /disabled/u)
      } finally {
        const afterDisable = catalogLibrary.view()
        await catalogLibrary.setLifecycle(catalogTarget.id, 'active', afterDisable.revision)
      }
    } finally {
      config.mockMode = prevMockMode
      await saveSettings({ ...current, mcpAllowGeneration: false })
    }
  })

  await t.test('canvas_get_job hides prompt-chat jobs and system_prompt params', async () => {
    const chatJob = jobs.create(
      'text',
      'User prompt question',
      [],
      'gemini',
      { max_tokens: 4096, system_prompt: 'TOP-SECRET-ASSISTANT-DOC' },
      {
        kind: 'prompt-chat',
        projectId: boardId,
        conversationId: 'c1',
        requestMessageId: 'u1',
        responseMessageId: 'a1',
        requestId: 'r1',
      },
      false,
    )
    const res = await callTool('canvas_get_job', { jobId: chatJob.id })
    assert.equal(res.isError, undefined)
    assert.deepEqual(res.structuredContent?.jobs, [{ id: chatJob.id, missing: true }])
    assert.doesNotMatch(JSON.stringify(res), /TOP-SECRET-ASSISTANT-DOC/u)
    jobs.remove(chatJob.id)
    await jobs.persistNow()
  })

  await t.test('media ingestion security, EXIF orientation, schema/delete/cancel guards', async () => {
    const extDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-ext-'))
    try {
      const validPng = await sharp({
        create: { width: 24, height: 16, channels: 4, background: { r: 30, g: 140, b: 220, alpha: 1 } },
      }).png().toBuffer()

      // Reject dot-file and dot-directory
      const dotFile = path.join(extDir, '.hidden.png')
      await fs.writeFile(dotFile, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: dotFile })).isError, true)

      const dotDir = path.join(extDir, '.secret')
      await fs.mkdir(dotDir, { recursive: true })
      const inDotDir = path.join(dotDir, 'pic.png')
      await fs.writeFile(inDotDir, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: inDotDir })).isError, true)

      // Reject non-media .json, corrupt .png, and <svg> disguised as .png
      const jsonFile = path.join(extDir, 'config.json')
      await fs.writeFile(jsonFile, '{"secret":true}')
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: jsonFile })).isError, true)

      const corruptPng = path.join(extDir, 'corrupt.png')
      await fs.writeFile(corruptPng, 'not-a-png-file')
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: corruptPng })).isError, true)

      const disguisedSvg = path.join(extDir, 'vector.png')
      await fs.writeFile(disguisedSvg, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: disguisedSvg })).isError, true)

      // Reject valid PNG placed inside CANAI dataDir
      const inDataDir = path.join(dataDir, 'leak.png')
      await fs.writeFile(inDataDir, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: inDataDir })).isError, true)

      // Reject UNC paths, Windows device paths, and relative paths before fs resolution
      for (const badPath of [
        '\\\\attacker.example\\share\\leak.png',
        '//attacker.example/share/leak.png',
        '\\\\?\\C:\\Windows\\win.ini',
        '\\\\.\\pipe\\test',
        './relative.png',
        '../outside.png',
      ]) {
        assert.equal((await callTool('canvas_add_media', { boardId, filePath: badPath })).isError, true, badPath)
      }

      // Reject directory junction (symlink) if OS allows creating one
      const realSubDir = path.join(extDir, 'real-sub')
      const junctionDir = path.join(extDir, 'link-sub')
      await fs.mkdir(realSubDir, { recursive: true })
      await fs.writeFile(path.join(realSubDir, 'linked.png'), validPng)
      let junctionCreated = true
      try {
        await fs.symlink(realSubDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') junctionCreated = false
        else throw err
      }
      if (junctionCreated) {
        assert.equal(
          (await callTool('canvas_add_media', { boardId, filePath: path.join(junctionDir, 'linked.png') })).isError,
          true,
        )
      }

      // Allow valid PNG outside dataDir
      const okPng = path.join(extDir, 'allowed.png')
      await fs.writeFile(okPng, validPng)
      const okRes = await callTool('canvas_add_media', { boardId, filePath: okPng })
      assert.equal(okRes.isError, undefined)

      // EXIF orientation 6 swaps naturalWidth & naturalHeight (40x20 -> 20x40)
      const rotatedJpeg = await sharp({
        create: { width: 40, height: 20, channels: 3, background: { r: 10, g: 20, b: 30 } },
      }).jpeg().withMetadata({ orientation: 6 }).toBuffer()
      const exifRes = await callTool('canvas_add_media', {
        boardId,
        base64: rotatedJpeg.toString('base64'),
        mimeType: 'image/jpeg',
      })
      assert.equal(exifRes.isError, undefined)
      const exifItem = exifRes.structuredContent?.item as { naturalWidth: number; naturalHeight: number }
      assert.equal(exifItem.naturalWidth, 20)
      assert.equal(exifItem.naturalHeight, 40)

      // Reject corrupt base64 image bytes and >3 MB base64 payloads
      const corruptB64 = await callTool('canvas_add_media', {
        boardId,
        base64: Buffer.from('not-real-image-bytes').toString('base64'),
        mimeType: 'image/png',
      })
      assert.equal(corruptB64.isError, true)

      const overLimitB64 = await callTool('canvas_add_media', {
        boardId,
        base64: Buffer.alloc(Math.floor(2.8 * 1024 * 1024) + 64, 1).toString('base64'),
        mimeType: 'image/png',
      })
      assert.equal(overLimitB64.isError, true)
      assert.match(overLimitB64.content[0]?.text ?? '', /2\.8 MB/u)

      // Accept real AVIF via both filePath and base64
      const avifBuf = await sharp({
        create: { width: 28, height: 18, channels: 3, background: { r: 90, g: 180, b: 60 } },
      }).avif().toBuffer()
      const avifPath = path.join(extDir, 'sample.avif')
      await fs.writeFile(avifPath, avifBuf)
      const avifFileRes = await callTool('canvas_add_media', { boardId, filePath: avifPath })
      assert.equal(avifFileRes.isError, undefined, avifFileRes.content[0]?.text)
      assert.equal((avifFileRes.structuredContent?.item as { naturalWidth: number; naturalHeight: number }).naturalWidth, 28)
      assert.equal((avifFileRes.structuredContent?.item as { naturalWidth: number; naturalHeight: number }).naturalHeight, 18)

      const avifB64Res = await callTool('canvas_add_media', {
        boardId,
        base64: avifBuf.toString('base64'),
        mimeType: 'image/avif',
      })
      assert.equal(avifB64Res.isError, undefined, avifB64Res.content[0]?.text)
      assert.equal((avifB64Res.structuredContent?.item as { naturalWidth: number }).naturalWidth, 28)

      // Allow safe AI-agent / renderer dot-directories (.gemini, .remotion) while blocking hidden leaf files and sensitive dot-directories
      const agentArtDir = path.join(extDir, '.gemini', 'artifacts')
      await fs.mkdir(agentArtDir, { recursive: true })
      const agentPng = path.join(agentArtDir, 'shot.png')
      await fs.writeFile(agentPng, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: agentPng })).isError, undefined)

      const remotionDir = path.join(extDir, '.remotion', 'out')
      await fs.mkdir(remotionDir, { recursive: true })
      const remotionPng = path.join(remotionDir, 'frame.png')
      await fs.writeFile(remotionPng, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: remotionPng })).isError, undefined)

      const hiddenInAgentDir = path.join(agentArtDir, '.hidden.png')
      await fs.writeFile(hiddenInAgentDir, validPng)
      assert.equal((await callTool('canvas_add_media', { boardId, filePath: hiddenInAgentDir })).isError, true)

      for (const badDirName of ['.ssh', '.git', '.env.local']) {
        const badDir = path.join(extDir, badDirName)
        await fs.mkdir(badDir, { recursive: true })
        const badImg = path.join(badDir, 'pic.png')
        await fs.writeFile(badImg, validPng)
        assert.equal((await callTool('canvas_add_media', { boardId, filePath: badImg })).isError, true, badDirName)
      }

      // Schema rejects unknown field board_id; delete_board rejects empty boardId safely
      const unknownField = await callTool('canvas_get_board', { board_id: boardId })
      assert.equal(unknownField.isError, true)
      assert.match(unknownField.content[0]?.text ?? '', /Unknown field/u)

      const emptyDel = await callTool('canvas_delete_board', { boardId: '' })
      assert.equal(emptyDel.isError, true)
      assert.equal((await callTool('canvas_get_board', { boardId })).isError, undefined)

      // canvas_cancel_job refuses internal jobs and prompt-chat jobs
      const internalJob = jobs.create(
        'text',
        'internal compaction',
        [],
        undefined,
        undefined,
        {
          kind: 'prompt-chat-compaction',
          projectId: boardId,
          conversationId: 'c1',
          fromMessageId: null,
          throughMessageId: 'm1',
          contextRevision: 1,
        },
        true,
      )
      const chatJob = jobs.create(
        'text',
        'chat turn',
        [],
        undefined,
        undefined,
        {
          kind: 'prompt-chat',
          projectId: boardId,
          conversationId: 'c1',
          requestMessageId: 'm1',
          responseMessageId: 'm2',
          requestId: 'r1',
        },
        false,
      )
      const cloudJob = jobs.create(
        'image',
        'cloud board job',
        [],
        undefined,
        undefined,
        {
          kind: 'canvas',
          projectId: boardId,
          placeholderId: 'cloud-ph-1',
          source: 'cloud' as unknown as 'local',
        },
        false,
      )
      try {
        assert.equal((await callTool('canvas_cancel_job', { jobId: internalJob.id })).isError, true)
        assert.equal((await callTool('canvas_cancel_job', { jobId: chatJob.id })).isError, true)
        assert.equal((await callTool('canvas_cancel_job', { jobId: cloudJob.id })).isError, true)
        const getCloudRes = await callTool('canvas_get_job', { jobId: cloudJob.id })
        assert.equal((getCloudRes.structuredContent?.jobs as Array<{ missing?: boolean }>)[0]?.missing, true)
      } finally {
        jobs.remove(internalJob.id)
        jobs.remove(chatJob.id)
        jobs.remove(cloudJob.id)
      }
    } finally {
      await fs.rm(extDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 })
    }
  })

  await t.test('preview Z-order/crop/region, arrange order, duplicate strip, attached resolveBoard, macro live delivery, resources & prompts', async () => {
    const zBoardRes = await callTool('canvas_create_board', { name: 'Z-Order & Macro Board' })
    const zBoardId = String(zBoardRes.structuredContent?.boardId)
    assert.ok(zBoardId)

    // 1. Text under solid red image -> pixel is red -> reorder image back -> pixel is white text card fill
    const whiteCardRes = await callTool('canvas_add_text', {
      boardId: zBoardId,
      text: 'Alpha\nBeta',
      x: 0,
      y: 0,
      w: 440,
      h: 440,
    })
    assert.equal(whiteCardRes.isError, undefined)
    const whiteCardId = String((whiteCardRes.structuredContent?.item as { id: string }).id)

    const redPng = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 220, g: 20, b: 20, alpha: 1 } },
    }).png().toBuffer()
    const redImgRes = await callTool('canvas_add_media', {
      boardId: zBoardId,
      base64: redPng.toString('base64'),
      mimeType: 'image/png',
      x: 0,
      y: 0,
      w: 440,
      h: 440,
      allowOverlap: true,
    })
    assert.equal(redImgRes.isError, undefined)
    const redImgId = String((redImgRes.structuredContent?.item as { id: string }).id)

    const renderTop = await callTool('canvas_render_preview', {
      boardId: zBoardId,
      maxSize: 440,
      showIds: false,
    })
    const topBuf = Buffer.from(renderTop.content.find((c) => c.type === 'image')!.data!, 'base64')
    const topRaw = await sharp(topBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const sampleOffset = (pixelX: number, pixelY: number, width: number) => (pixelY * width + pixelX) * 4
    const p1 = sampleOffset(Math.floor(topRaw.info.width / 2), Math.floor(topRaw.info.height * 0.75), topRaw.info.width)
    assert.ok(topRaw.data[p1]! > 180 && topRaw.data[p1 + 1]! < 70 && topRaw.data[p1 + 2]! < 70, 'red image should sit on top initially')

    await callTool('canvas_reorder_items', { boardId: zBoardId, itemIds: [redImgId], position: 'back' })
    const renderBack = await callTool('canvas_render_preview', {
      boardId: zBoardId,
      maxSize: 440,
      showIds: false,
    })
    const backBuf = Buffer.from(renderBack.content.find((c) => c.type === 'image')!.data!, 'base64')
    const backRaw = await sharp(backBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const p2 = sampleOffset(Math.floor(backRaw.info.width / 2), Math.floor(backRaw.info.height * 0.75), backRaw.info.width)
    assert.ok(backRaw.data[p2]! > 235 && backRaw.data[p2 + 1]! > 235 && backRaw.data[p2 + 2]! > 235, 'white card should sit on top after moving image back')

    // Tiny region over 440x440 image + cropped image preview
    const tinyRegion = await callTool('canvas_render_preview', {
      boardId: zBoardId,
      region: { x: 10, y: 10, w: 0.01, h: 0.01 },
      showIds: false,
    })
    assert.equal(tinyRegion.isError, undefined)

    await mutateProjectSnapshot(zBoardId, (raw) => {
      const snap = raw as { items: Array<Record<string, unknown>> }
      const target = snap.items.find((item) => item.id === redImgId)
      if (target && typeof target.src === 'string') {
        target.crop = {
          sourceSrc: target.src,
          sourceNaturalWidth: 64,
          sourceNaturalHeight: 64,
          rect: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
        }
      }
      const textTarget = snap.items.find((item) => item.id === whiteCardId)
      if (textTarget) {
        textTarget.sourceJobId = 'secret-job-id'
        textTarget.portraitApproval = { status: 'approved' }
      }
      return snap
    }, 'mcp')

    const croppedPreview = await callTool('canvas_render_preview', {
      boardId: zBoardId,
      itemIds: [redImgId],
    })
    assert.equal(croppedPreview.isError, undefined)

    // Arrange respects requested [itemB, itemA] order
    const itemARes = await callTool('canvas_add_text', { boardId: zBoardId, text: 'Card A', x: 600, y: 0, w: 100, h: 60 })
    assert.equal(itemARes.isError, undefined, itemARes.content[0]?.text)
    const itemA = String((itemARes.structuredContent!.item as { id: string }).id)
    const itemBRes = await callTool('canvas_add_text', { boardId: zBoardId, text: 'Card B', x: 800, y: 0, w: 100, h: 60 })
    assert.equal(itemBRes.isError, undefined, itemBRes.content[0]?.text)
    const itemB = String((itemBRes.structuredContent!.item as { id: string }).id)
    await callTool('canvas_arrange_items', {
      boardId: zBoardId,
      mode: 'row',
      itemIds: [itemB, itemA],
      gap: 20,
      anchorX: 0,
      anchorY: 600,
    })
    const arrangedItems = ((await callTool('canvas_get_board', { boardId: zBoardId })).structuredContent!.items as Array<{ id: string; x: number }>)
    assert.ok(
      arrangedItems.find((i) => i.id === itemB)!.x < arrangedItems.find((i) => i.id === itemA)!.x,
      'row order must follow requested itemIds order [itemB, itemA]',
    )

    // Duplicate strips sourceJobId & portraitApproval
    const dupRes = await callTool('canvas_duplicate_items', { boardId: zBoardId, itemIds: [whiteCardId] })
    const dupCopy = (dupRes.structuredContent?.created as Array<Record<string, unknown>>)[0]!
    assert.equal(dupCopy.sourceJobId, undefined)
    assert.equal(dupCopy.portraitApproval, undefined)

    // Attached (background) board resolution + live macro delivery + resources/prompts edge cases
    try {
      resetBoardPresence()
      heartbeatBoard(zBoardId, 'tab-attached', 'Desktop', Date.now(), false)
      const autoBoard = await callTool('canvas_get_board', {})
      assert.equal(autoBoard.structuredContent?.boardId, zBoardId)

      const macro = await workflowStore.saveMacro('Test Macro', {
        nodes: [
          { id: 'note', data: { kind: 'note', prompt: 'Hello from macro' } },
          { id: 'out', data: { kind: 'output' } },
        ],
        edges: [{ id: 'e1', source: 'note', target: 'out', sourceHandle: 'text' }],
      })
      heartbeatBoard(zBoardId, 'tab-held', 'Desktop', Date.now(), true)
      const macroRunRes = await callTool('canvas_run_macro', { macroId: macro.id, boardId: zBoardId })
      assert.equal(macroRunRes.isError, undefined, macroRunRes.content[0]?.text)

      const deadline = Date.now() + 3000
      let macroDelivered = false
      while (Date.now() < deadline) {
        const snap = (await loadProjectSnapshot(zBoardId))?.snapshot as {
          items?: Array<{ text?: string }>
          pending?: unknown[]
        } | undefined
        if (snap?.items?.some((i) => i.text === 'Hello from macro') && (snap.pending?.length ?? 0) === 0) {
          macroDelivered = true
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(macroDelivered, true, 'canvas_run_macro should deliver output live and clear pending')

      // Modern generative macro with `input` node + open/busy board delivers directly with writer=mcp
      const inputTextRes = await callTool('canvas_add_text', { boardId: zBoardId, text: 'Clockwork owl' })
      assert.equal(inputTextRes.isError, undefined)
      const inputTextId = String((inputTextRes.structuredContent?.item as { id: string }).id)
      const pinImgBuf = await sharp({
        create: { width: 20, height: 20, channels: 3, background: { r: 40, g: 120, b: 220 } },
      }).png().toBuffer()
      const pinImgRes = await callTool('canvas_add_media', {
        boardId: zBoardId,
        base64: pinImgBuf.toString('base64'),
        mimeType: 'image/png',
        name: 'Pinned Ref',
      })
      assert.equal(pinImgRes.isError, undefined)
      const pinImgId = String((pinImgRes.structuredContent?.item as { id: string }).id)
      await callTool('canvas_manage_pins', { boardId: zBoardId, action: 'pin', slot: 0, itemId: pinImgId })

      const models = await callTool('canvas_list_models', {})
      const imgModel = String((models.structuredContent?.defaults as { image?: string } | undefined)?.image ?? 'nano-banana-pro')
      const modernGenMacro = await workflowStore.saveMacro('Modern Input Gen Macro', {
        nodes: [
          { id: 'in', data: { kind: 'input' }, position: { x: 0, y: 0 } },
          { id: 'cmb', data: { kind: 'combine', prompt: ' + ' } },
          { id: 'note', data: { kind: 'note', prompt: 'in brass' } },
          { id: 'img', data: { kind: 'image', prompt: 'studio photo', model: imgModel } },
          { id: 'out', data: { kind: 'output' } },
        ],
        edges: [
          { id: 'e-in', source: 'in', target: 'cmb', sourceHandle: 'text', targetHandle: 'ctx' },
          { id: 'e-note', source: 'note', target: 'cmb', sourceHandle: 'out', targetHandle: 'ctx' },
          { id: 'e-cmb', source: 'cmb', target: 'img', sourceHandle: 'out', targetHandle: 'prompt' },
          { id: 'e-out', source: 'img', target: 'out', sourceHandle: 'image' },
        ],
      })
      const mediaSlotMacro = await workflowStore.saveMacro('Media AssetSlot Macro', {
        nodes: [
          { id: 'mediaPin', data: { kind: 'media', assetSlot: 0 } },
          { id: 'out', data: { kind: 'output' } },
        ],
        edges: [{ id: 'e-m', source: 'mediaPin', target: 'out', sourceHandle: 'image' }],
      })

      heartbeatBoard(zBoardId, 'tab-held', 'Desktop', Date.now(), true)
      const revBeforeModern = (await loadProjectSnapshot(zBoardId))!.revision
      const modernRunRes = await callTool('canvas_run_macro', {
        macroId: modernGenMacro.id,
        boardId: zBoardId,
        referenceItemIds: [inputTextId],
      })
      assert.equal(modernRunRes.isError, undefined, modernRunRes.content[0]?.text)
      const modernRunId = String((modernRunRes.structuredContent?.run as { id: string }).id)
      const modernDeadline = Date.now() + 4000
      let modernDone: Record<string, unknown> | null = null
      while (Date.now() < modernDeadline) {
        const poll = await callTool('canvas_get_macro_run', { runId: modernRunId })
        const runState = poll.structuredContent?.run as { status?: string; nodes?: Record<string, { jobId?: string; status?: string }> }
        if (runState.status && runState.status !== 'running') {
          modernDone = runState
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal((modernDone as { status?: string } | null)?.status, 'done')
      const genJobId = (modernDone as { nodes?: Record<string, { jobId?: string }> })?.nodes?.img?.jobId
      assert.ok(genJobId)
      const genJob = jobs.get(genJobId!)
      assert.match(genJob?.prompt ?? '', /Clockwork owl \+ in brass/u)
      assert.equal((genJob?.target as { origin?: string } | undefined)?.origin, 'mcp')

      const afterModernSnap = (await loadProjectSnapshot(zBoardId))!
      const modernSnapBody = afterModernSnap.snapshot as { items?: Array<{ sourceJobId?: string }>; pending?: unknown[] }
      assert.ok(modernSnapBody.items?.some((item) => item.sourceJobId === genJobId), 'Generative macro result must land on open board')
      assert.equal(modernSnapBody.pending?.length ?? 0, 0)
      const staleSave = await saveProjectSnapshot(zBoardId, afterModernSnap.snapshot, revBeforeModern, '11111111-1111-4111-8111-111111111111')
      assert.equal(staleSave.status, 'rebase-required', 'MCP generative macro delivery must record writer=mcp')

      const slotRunRes = await callTool('canvas_run_macro', { macroId: mediaSlotMacro.id, boardId: zBoardId })
      assert.equal(slotRunRes.isError, undefined, slotRunRes.content[0]?.text)
      const slotRunId = String((slotRunRes.structuredContent?.run as { id: string }).id)
      let slotStatus = ''
      const slotDeadline = Date.now() + 3000
      while (Date.now() < slotDeadline) {
        const poll = await callTool('canvas_get_macro_run', { runId: slotRunId })
        slotStatus = String((poll.structuredContent?.run as { status?: string }).status ?? '')
        if (slotStatus && slotStatus !== 'running') break
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(slotStatus, 'done')
      const pinSnap = (await loadProjectSnapshot(zBoardId))?.snapshot as { items?: Array<{ src?: string; sourceJobId?: string }> }
      assert.ok(pinSnap.items?.some((item) => item.sourceJobId && item.src?.startsWith('/media/')), 'Pinned assetSlot macro must deliver image')
    } finally {
      resetBoardPresence()
      resetMacroRuns()
    }

    const previewResource = await rpc('resources/read', { uri: `canai://boards/${boardId}/items/${imageId}/preview` })
    const previewContents = (previewResource.result as { contents: Array<{ mimeType?: string; blob?: string }> }).contents
    assert.equal(previewContents[0]?.mimeType, 'image/webp')
    assert.ok((previewContents[0]?.blob?.length ?? 0) > 10)

    const missingTopicPrompt = await rpc('prompts/get', { name: 'create_storyboard', arguments: {} })
    assert.equal(missingTopicPrompt.error?.code, -32602)
  })

  await t.test('canvas_export_sequence (Premiere XML, EDL, validation, and free MP4 assembly) + motion prompts', async () => {
    const motionPrompt = await rpc('prompts/get', {
      name: 'motion_video_to_canvas',
      arguments: { brief: '15s launch film', engine: 'hyperframes' },
    })
    const motionMsg = (motionPrompt.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    assert.match(motionMsg, /Motion\.md/u)
    assert.match(motionMsg, /localPath/u)
    assert.match(motionMsg, /hyperframes/u)

    const missingBrief = await rpc('prompts/get', { name: 'motion_video_to_canvas', arguments: {} })
    assert.equal(missingBrief.error?.code, -32602)

    const exportPrompt = await rpc('prompts/get', {
      name: 'export_board_sequence',
      arguments: { format: 'premiere_xml' },
    })
    const exportMsg = (exportPrompt.result as { messages: Array<{ content: { text: string } }> }).messages[0]!.content.text
    assert.match(exportMsg, /canvas_export_sequence/u)
    assert.match(exportMsg, /premiere_xml/u)

    const seqBoardRes = await callTool('canvas_create_board', { name: 'Sequence Export Test Board' })
    const seqBoardId = String(seqBoardRes.structuredContent?.boardId)
    assert.ok(seqBoardId)

    const noteRes = await callTool('canvas_add_text', { boardId: seqBoardId, text: 'Not a video' })
    const noteId = String((noteRes.structuredContent?.item as { id: string }).id)

    const ffTools = await ffmpegBinary.locate()
    const clip1File = await mediaWritePath('mcp-seq-clip1.mp4')
    const clip2File = await mediaWritePath('mcp-seq-clip2.mp4')
    const audioFile = await mediaWritePath('mcp-seq-audio.wav')

    if (ffTools) {
      const { stdout } = await exec(ffTools.ffmpeg, ['-hide_banner', '-encoders'], { windowsHide: true })
      const available = parseEncoders(stdout)
      const h264 = available.has('libopenh264') ? 'libopenh264' : pickEncoder(available)
      assert.ok(h264)
      await exec(ffTools.ffmpeg, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
        '-c:v', h264, '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1File,
      ], { windowsHide: true })
      await exec(ffTools.ffmpeg, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=1.2',
        '-an', '-c:v', h264, '-pix_fmt', 'yuv420p', clip2File,
      ], { windowsHide: true })
      await exec(ffTools.ffmpeg, [
        '-v', 'error', '-y',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1.8',
        '-c:a', 'pcm_s16le', audioFile,
      ], { windowsHide: true })
    } else {
      await fs.writeFile(clip1File, 'placeholder-mp4-1')
      await fs.writeFile(clip2File, 'placeholder-mp4-2')
      await fs.writeFile(audioFile, 'placeholder-wav')
    }

    const v1Id = 'seq-v1'
    const v2Id = 'seq-v2'
    const a1Id = 'seq-a1'
    await mutateProjectSnapshot(seqBoardId, (raw) => {
      const snap = raw as { items: Array<Record<string, unknown>> }
      snap.items.push(
        {
          id: v1Id,
          kind: 'video',
          x: 0,
          y: 0,
          w: 320,
          h: 240,
          src: '/media/mcp-seq-clip1.mp4',
          mime: 'video/mp4',
          duration: 1.2,
          naturalWidth: 320,
          naturalHeight: 240,
          name: 'Intro Shot',
        },
        {
          id: v2Id,
          kind: 'video',
          x: 360,
          y: 0,
          w: 180,
          h: 320,
          src: '/media/mcp-seq-clip2.mp4',
          mime: 'video/mp4',
          duration: 1.2,
          naturalWidth: 180,
          naturalHeight: 320,
          name: 'Hero Shot',
        },
        {
          id: a1Id,
          kind: 'audio',
          x: 0,
          y: 360,
          w: 320,
          h: 96,
          src: '/media/mcp-seq-audio.wav',
          mime: 'audio/wav',
          duration: 1.8,
          name: 'Score Track',
        },
      )
      return snap
    }, 'mcp')

    // Validation guards
    assert.equal((await callTool('canvas_export_sequence', { boardId: seqBoardId, clips: [] })).isError, true)
    assert.equal((await callTool('canvas_export_sequence', { boardId: seqBoardId, clips: [{ itemId: noteId }] })).isError, true)
    assert.equal((await callTool('canvas_export_sequence', { boardId: seqBoardId, clips: [{ itemId: v1Id, start: 1, end: 0.5 }] })).isError, true)
    assert.equal((await callTool('canvas_export_sequence', { boardId: seqBoardId, clips: [{ itemId: v1Id }], width: 321 })).isError, true)

    // Premiere Pro XML export
    const xmlRes = await callTool('canvas_export_sequence', {
      boardId: seqBoardId,
      format: 'premiere_xml',
      name: 'Launch Edit',
      clips: [{ itemId: v1Id, start: 0, end: 1.0 }],
      audioTracks: [{ itemId: a1Id, start: 0, end: 1.5, offset: 0.1, volume: 0.7 }],
      fps: 24,
    })
    assert.equal(xmlRes.isError, undefined, xmlRes.content[0]?.text)
    const xmlData = xmlRes.structuredContent as {
      format: string
      content: string
      layout: { clipCount: number; audioTrackCount: number; fps: number }
      mediaFiles: Array<{ itemId: string; fileName: string; localPath: string }>
    }
    assert.equal(xmlData.format, 'premiere_xml')
    assert.match(xmlData.content, /<xmeml/u)
    assert.match(xmlData.content, /<sequence/u)
    assert.match(xmlData.content, /01-Intro Shot\.mp4/u)
    assert.match(xmlData.content, /02-Score Track\.wav/u)
    assert.equal(xmlData.layout.clipCount, 1)
    assert.equal(xmlData.layout.audioTrackCount, 1)
    assert.equal(xmlData.layout.fps, 24)
    assert.equal(xmlData.mediaFiles.length, 2)
    for (const mf of xmlData.mediaFiles) {
      assert.equal((await fs.stat(mf.localPath)).isFile(), true)
    }

    // Reusing the same board video clip twice in Premiere XML deduplicates mediaFiles and shares fileName
    const reusedXmlRes = await callTool('canvas_export_sequence', {
      boardId: seqBoardId,
      format: 'premiere_xml',
      name: 'Reused Clip Edit',
      clips: [
        { itemId: v1Id, start: 0, end: 0.5 },
        { itemId: v1Id, start: 0.5, end: 1.0 },
      ],
      fps: 24,
    })
    assert.equal(reusedXmlRes.isError, undefined, reusedXmlRes.content[0]?.text)
    const reusedXml = reusedXmlRes.structuredContent as {
      content: string
      layout: { clipCount: number }
      mediaFiles: Array<{ itemId: string; fileName: string }>
    }
    assert.equal(reusedXml.mediaFiles.length, 1)
    assert.equal(reusedXml.layout.clipCount, 2)
    assert.equal((reusedXml.content.match(/<pathurl>/gu) ?? []).length, 1)

    // CMX 3600 EDL export
    const edlRes = await callTool('canvas_export_sequence', {
      boardId: seqBoardId,
      format: 'edl',
      name: 'Launch Cut',
      clips: [{ itemId: v1Id, start: 0, end: 1.0 }],
    })
    assert.equal(edlRes.isError, undefined, edlRes.content[0]?.text)
    const edlContent = String(edlRes.structuredContent?.content)
    assert.match(edlContent, /^TITLE: Launch Cut/mu)
    assert.match(edlContent, /FCM: NON-DROP FRAME/u)
    assert.match(edlContent, /FROM CLIP NAME: 01-Intro Shot\.mp4/u)

    // Free local MP4 assembly even when mcpAllowGeneration=false & mockMode=false
    if (ffTools) {
      const current = await loadSettings()
      await saveSettings({ ...current, mcpAllowGeneration: false })
      const prevMockMode = config.mockMode
      config.mockMode = false
      try {
        const mp4Res = await callTool('canvas_export_sequence', {
          boardId: seqBoardId,
          format: 'mp4',
          name: 'Assembled Reel',
          clips: [
            { itemId: v1Id, start: 0, end: 1.0 },
            { itemId: v2Id, start: 0, end: 1.0 },
          ],
          audioTracks: [{ itemId: a1Id, start: 0, end: 1.5, offset: 0.1, volume: 0.6 }],
          width: 320,
          height: 240,
          fps: 24,
          fit: 'contain',
          audioMode: 'mix',
          transition: 'crossfade',
          transitionDuration: 0.3,
          placeResult: true,
        })
        assert.equal(mp4Res.isError, undefined, mp4Res.content[0]?.text)
        const seq = mp4Res.structuredContent?.sequence as { url: string; localPath: string; width: number; height: number }
        const placed = mp4Res.structuredContent?.placedItem as { id: string; src: string; kind: string } | null
        assert.match(seq.url, /^\/media\/assemble-.*\.mp4$/u)
        assert.equal(seq.width, 320)
        assert.equal(seq.height, 240)
        assert.equal((await fs.stat(seq.localPath)).isFile(), true)
        assert.ok(placed)
        assert.equal(placed.kind, 'video')
        assert.equal(placed.src, seq.url)
        const updatedBoard = await loadProjectSnapshot(seqBoardId)
        const updatedItems = (updatedBoard?.snapshot as { items: Array<{ id: string }> }).items
        assert.ok(updatedItems.some((item) => item.id === placed.id))

        // 200-char source video name does not fail canvas_media_op snapshot validation
        const longName = 'V'.repeat(200)
        await callTool('canvas_update_items', {
          boardId: seqBoardId,
          updates: [{ itemId: v1Id, name: longName }],
        })
        const extAudioRes = await callTool('canvas_media_op', {
          boardId: seqBoardId,
          action: 'extract_audio',
          itemId: v1Id,
          placeResult: true,
        })
        assert.equal(extAudioRes.isError, undefined, extAudioRes.content[0]?.text)
        const placedAudio = (extAudioRes.structuredContent?.placedItems as Array<{ name: string }>)[0]!
        assert.ok(placedAudio.name.length <= 200 && placedAudio.name.endsWith(' audio'))
      } finally {
        config.mockMode = prevMockMode
        await saveSettings({ ...current, mcpAllowGeneration: true })
      }
    }
  })

  await t.test('live UI selection support in canvas_get_board, canvas_render_preview, and board resource', async () => {
    await saveSessionDraft(
      boardId,
      { prompt: '', kind: 'image', selection: [imageId, 'missing-stale-id', imageId] },
      'Windows',
    )
    try {
      const boardRes = await callTool('canvas_get_board', { boardId })
      assert.deepEqual(boardRes.structuredContent?.selectedIds, [imageId])
      assert.equal(boardRes.structuredContent?.selectionDevice, 'Windows')

      const selectedRes = await callTool('canvas_get_board', { boardId, selectedOnly: true })
      const selectedItems = selectedRes.structuredContent?.items as Array<{ id: string }>
      assert.deepEqual(selectedItems.map((item) => item.id), [imageId])

      const selectedPreview = await callTool('canvas_render_preview', { boardId, selectedOnly: true })
      assert.equal(selectedPreview.isError, undefined)
      assert.equal(selectedPreview.structuredContent?.renderedItems, 1)
      assert.deepEqual(selectedPreview.structuredContent?.selectedIds, [imageId])

      const boardResource = await rpc('resources/read', { uri: `canai://boards/${boardId}` })
      const boardJson = JSON.parse(
        (boardResource.result as { contents: Array<{ text: string }> }).contents[0]!.text,
      ) as { selectedIds: string[] }
      assert.deepEqual(boardJson.selectedIds, [imageId])
    } finally {
      await deleteSessionDraft(boardId)
    }

    const clearedBoard = await callTool('canvas_get_board', { boardId })
    assert.deepEqual(clearedBoard.structuredContent?.selectedIds, [])

    const clearedSelected = await callTool('canvas_get_board', { boardId, selectedOnly: true })
    assert.deepEqual(clearedSelected.structuredContent?.items, [])

    const emptyPreview = await callTool('canvas_render_preview', { boardId, selectedOnly: true })
    assert.equal(emptyPreview.isError, true)
  })

  await t.test('Block 3 edge cases: canvas_add_link syntax guard, reorder/unpin no-ops, includeImage cap at 8', async () => {
    const noopBoardRes = await callTool('canvas_create_board', { name: 'Block 3 Board' })
    const noopBoardId = noopBoardRes.structuredContent?.boardId as string
    const t1 = ((await callTool('canvas_add_text', { boardId: noopBoardId, text: 'First card', x: 0, y: 0 })).structuredContent?.item as { id: string }).id
    const t2 = ((await callTool('canvas_add_text', { boardId: noopBoardId, text: 'Second card', x: 320, y: 0 })).structuredContent?.item as { id: string }).id

    const beforeNoopRev = (await loadProjectSnapshot(noopBoardId))!.revision
    const noopReorder = await callTool('canvas_reorder_items', { boardId: noopBoardId, itemIds: [t2], position: 'front' })
    assert.equal(noopReorder.isError, undefined)
    assert.equal((await loadProjectSnapshot(noopBoardId))!.revision, beforeNoopRev)

    const noopUnpin = await callTool('canvas_manage_pins', { boardId: noopBoardId, action: 'unpin', slot: 3 })
    assert.equal(noopUnpin.isError, undefined)
    assert.equal((await loadProjectSnapshot(noopBoardId))!.revision, beforeNoopRev)

    for (const badUrl of ['http://127.0.0.1/secret', 'http://[::1]/secret']) {
      const badLink = await callTool('canvas_add_link', { boardId: noopBoardId, url: badUrl, resolvePreview: false })
      assert.equal(badLink.isError, true, `expected ${badUrl} to be blocked`)
    }
    const okLink = await callTool('canvas_add_link', { boardId: noopBoardId, url: 'https://example.com', resolvePreview: false })
    assert.equal(okLink.isError, undefined)

    // includeImage=true caps at 8 images and reports truncatedImages
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 20, g: 120, b: 200, alpha: 1 } },
    }).png().toBuffer()
    const capDiskPath = await mediaWritePath('mcp-cap-test.png')
    await fs.mkdir(path.dirname(capDiskPath), { recursive: true })
    await fs.writeFile(capDiskPath, pngBuf)
    const capJobs = Array.from({ length: 10 }, (_, idx) => {
      const job = jobs.create('image', `Cap job ${idx}`, [], 'flux', {}, { kind: 'canvas', projectId: noopBoardId, placeholderId: `ph-${idx}` }, false)
      job.status = 'done'
      job.result = { url: '/media/mcp-cap-test.png', mime: 'image/png', width: 16, height: 16 }
      return job.id
    })
    try {
      const getJobsRes = await callTool('canvas_get_job', { jobIds: capJobs, includeImage: true })
      assert.equal(getJobsRes.isError, undefined)
      assert.equal(getJobsRes.structuredContent?.truncatedImages, true)
      assert.equal(getJobsRes.structuredContent?.includedImages, 8)
      assert.equal(getJobsRes.content.filter((c) => c.type === 'image').length, 8)
    } finally {
      for (const jid of capJobs) jobs.remove(jid)
      await jobs.persistNow()
      await fs.rm(capDiskPath, { force: true })
    }
  })

  await t.test('Step 8 hardening: nearItemId collision fallback, update validation/no-op, and macro run tools', async () => {
    const hBoardRes = await callTool('canvas_create_board', { name: 'Hardening Board' })
    const hBoardId = hBoardRes.structuredContent?.boardId as string
    assert.ok(hBoardId)

    const anchorItem = (await callTool('canvas_add_text', {
      boardId: hBoardId,
      text: 'Anchor card',
      x: 0,
      y: 0,
      w: 300,
      h: 180,
    })).structuredContent?.item as { id: string; x: number; y: number; w: number; h: number }

    // Occupy the exact default right-of-anchor candidate (box.x + box.w + 40)
    const blockerItem = (await callTool('canvas_add_text', {
      boardId: hBoardId,
      text: 'Blocker card',
      x: Math.round(anchorItem.x + anchorItem.w + 40),
      y: anchorItem.y,
      w: 300,
      h: 180,
    })).structuredContent?.item as { id: string; x: number; y: number; w: number; h: number }

    const placedNear = (await callTool('canvas_add_text', {
      boardId: hBoardId,
      text: 'Near fallback card',
      nearItemId: anchorItem.id,
      w: 300,
      h: 180,
    })).structuredContent?.item as { id: string; x: number; y: number; w: number; h: number }

    const overlaps = (a: typeof anchorItem, b: typeof anchorItem) => !(
      a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y
    )
    assert.equal(overlaps(placedNear, anchorItem), false)
    assert.equal(overlaps(placedNear, blockerItem), false)

    // Sub-1px dimensions are rejected; inapplicable text update on an image does not bump revision or report updatedIds
    assert.equal((await callTool('canvas_update_items', {
      boardId: hBoardId,
      updates: [{ itemId: anchorItem.id, w: 0.5 }],
    })).isError, true)
    assert.equal((await callTool('canvas_update_items', {
      boardId: hBoardId,
      updates: [{ itemId: anchorItem.id, h: 0.5 }],
    })).isError, true)

    const imgBuf = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
    }).png().toBuffer()
    const imgMediaRes = await callTool('canvas_add_media', {
      boardId: hBoardId,
      base64: imgBuf.toString('base64'),
      mimeType: 'image/png',
    })
    assert.equal(imgMediaRes.isError, undefined, imgMediaRes.content[0]?.text)
    const imgItemId = (imgMediaRes.structuredContent?.item as { id: string }).id

    const revBeforeNoop = (await loadProjectSnapshot(hBoardId))!.revision
    const noopUpdate = await callTool('canvas_update_items', {
      boardId: hBoardId,
      updates: [{ itemId: imgItemId, text: 'ignored on image' }],
    })
    assert.equal(noopUpdate.isError, undefined)
    assert.deepEqual(noopUpdate.structuredContent?.updatedIds, [])
    assert.deepEqual(noopUpdate.structuredContent?.missingIds, [])
    assert.deepEqual(noopUpdate.structuredContent?.ignoredFields, [{ itemId: imgItemId, fields: ['text'] }])
    assert.equal((await loadProjectSnapshot(hBoardId))!.revision, revBeforeNoop)

    const sameValueUpdate = await callTool('canvas_update_items', {
      boardId: hBoardId,
      updates: [{ itemId: anchorItem.id, x: anchorItem.x, y: anchorItem.y }],
    })
    assert.equal(sameValueUpdate.isError, undefined)
    assert.deepEqual(sameValueUpdate.structuredContent?.updatedIds, [])
    assert.equal((await loadProjectSnapshot(hBoardId))!.revision, revBeforeNoop)

    // Duplicate deduplicates repeated itemIds, camera focus reports client fields, >300-char model rejected
    const dupOnce = await callTool('canvas_duplicate_items', {
      boardId: hBoardId,
      itemIds: [anchorItem.id, anchorItem.id],
    })
    assert.equal((dupOnce.structuredContent?.created as unknown[]).length, 1)

    const camRes = await callTool('canvas_focus_viewport', {
      boardId: hBoardId,
      mode: 'camera',
      camera: { x: 10, y: 20, scale: 1.5 },
    })
    assert.equal(camRes.structuredContent?.deliveredToOpenClients, false)
    assert.equal(camRes.structuredContent?.openClientCount, 0)

    const longModelErr = await callTool('canvas_generate', {
      boardId: hBoardId,
      kind: 'image',
      prompt: 'test',
      model: `fal-ai/${'m'.repeat(300)}`,
    })
    assert.equal(longModelErr.isError, true)
    assert.match(longModelErr.content[0]?.text ?? '', /300 characters/u)

    // Trashed board disappears from openBoards in canvas_status and canai://status
    const trashPresenceBoard = await callTool('canvas_create_board', { name: 'Trash Presence Board' })
    const trashPresenceId = String(trashPresenceBoard.structuredContent?.boardId)
    heartbeatBoard(trashPresenceId, 'tab-trash', 'Desktop', Date.now(), true)
    assert.equal((await callTool('canvas_delete_board', { boardId: trashPresenceId })).isError, undefined)
    const statusAfterTrash = await callTool('canvas_status', {})
    const openAfterTrash = statusAfterTrash.structuredContent?.openBoards as Array<{ boardId: string }>
    assert.equal(openAfterTrash.some((entry) => entry.boardId === trashPresenceId), false)
    const resStatus = await rpc('resources/read', { uri: 'canai://status' })
    const resStatusJson = JSON.parse((resStatus.result as { contents: Array<{ text: string }> }).contents[0]!.text) as {
      openBoards: Array<{ projectId: string }>
    }
    assert.equal(resStatusJson.openBoards.some((entry) => entry.projectId === trashPresenceId), false)

    // Direct MCP canvas_generate(wait=true) delivers onto an open/held board with matching item.id === placeholderId
    try {
      heartbeatBoard(hBoardId, 'tab-held-gen', 'Desktop', Date.now(), true)
      const busyGen = await callTool('canvas_generate', {
        boardId: hBoardId,
        kind: 'image',
        prompt: 'Direct MCP busy board test',
        wait: true,
        waitTimeoutSec: 5,
      })
      assert.equal(busyGen.isError, undefined, busyGen.content[0]?.text)
      const genRow = (busyGen.structuredContent?.jobs as Array<{
        jobId: string
        placeholderId: string
        placedItem: { id?: string; sourceJobId?: string } | null
      }>)[0]!
      assert.ok(genRow.placedItem, 'placedItem must be present even while board is open')
      assert.equal(genRow.placedItem!.id, genRow.placeholderId)
      assert.equal(genRow.placedItem!.sourceJobId, genRow.jobId)
      const postBusySnap = (await loadProjectSnapshot(hBoardId))!.snapshot as {
        items?: Array<{ id?: string }>
        pending?: Array<{ id?: string }>
      }
      assert.ok(postBusySnap.items?.some((i) => i.id === genRow.placeholderId))
      assert.equal(postBusySnap.pending?.some((p) => p.id === genRow.placeholderId), false)
    } finally {
      resetBoardPresence()
    }

    // Non-generative macro runs even when mockMode=false and mcpAllowGeneration=false; generative macro is still gated
    const modelsRes = await callTool('canvas_list_models', {})
    const defaultImageModel = String((modelsRes.structuredContent?.defaults as { image?: string } | undefined)?.image ?? 'nano-banana-pro')
    const noteMacro = await workflowStore.saveMacro('Non-Generative Macro', {
      nodes: [
        { id: 'note', data: { kind: 'note', prompt: 'Free note output' } },
        { id: 'out', data: { kind: 'output' } },
      ],
      edges: [{ id: 'e1', source: 'note', target: 'out', sourceHandle: 'text' }],
    })
    const genMacro = await workflowStore.saveMacro('Generative Macro', {
      nodes: [
        { id: 'img', data: { kind: 'image', prompt: 'Draw tree', model: defaultImageModel } },
        { id: 'out', data: { kind: 'output' } },
      ],
      edges: [{ id: 'e1', source: 'img', target: 'out', sourceHandle: 'image' }],
    })

    const currentSettings = await loadSettings()
    const prevMockMode = config.mockMode
    try {
      config.mockMode = false
      await saveSettings({ ...currentSettings, mcpAllowGeneration: false })

      const blockedGen = await callTool('canvas_run_macro', { macroId: genMacro.id, boardId: hBoardId })
      assert.equal(blockedGen.isError, true)

      const allowedFree = await callTool('canvas_run_macro', { macroId: noteMacro.id, boardId: hBoardId })
      assert.equal(allowedFree.isError, undefined, allowedFree.content[0]?.text)
      const freeRunId = String((allowedFree.structuredContent?.run as { id: string }).id)

      const deadline = Date.now() + 3000
      let finishedStatus = ''
      while (Date.now() < deadline) {
        const poll = await callTool('canvas_get_macro_run', { runId: freeRunId })
        finishedStatus = String((poll.structuredContent?.run as { status?: string }).status ?? '')
        if (finishedStatus && finishedStatus !== 'running') break
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(finishedStatus, 'done')

      const listRuns = await callTool('canvas_get_macro_run', { boardId: hBoardId })
      assert.ok((listRuns.structuredContent?.runs as Array<{ id: string }>).some((r) => r.id === freeRunId))

      const unknownCancel = await callTool('canvas_cancel_macro_run', { runId: 'missing-run-id' })
      assert.equal(unknownCancel.structuredContent?.cancelled, false)

      // Active generative macro in mockMode can be polled and cancelled via MCP tools
      config.mockMode = true
      const startedGen = await callTool('canvas_run_macro', { macroId: genMacro.id, boardId: hBoardId })
      assert.equal(startedGen.isError, undefined, startedGen.content[0]?.text)
      const genRunId = String((startedGen.structuredContent?.run as { id: string }).id)
      const cancelledRes = await callTool('canvas_cancel_macro_run', { runId: genRunId })
      assert.equal(cancelledRes.structuredContent?.cancelled, true)
      const cancelDeadline = Date.now() + 3000
      let cancelledStatus = ''
      while (Date.now() < cancelDeadline) {
        const poll = await callTool('canvas_get_macro_run', { runId: genRunId })
        cancelledStatus = String((poll.structuredContent?.run as { status?: string }).status ?? '')
        if (cancelledStatus && cancelledStatus !== 'running') break
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(cancelledStatus, 'cancelled')
    } finally {
      config.mockMode = prevMockMode
      await saveSettings(currentSettings)
      resetMacroRuns()
    }
  })

  await t.test('overlap protection: explicit x/y, parallel calls, pending, arrange, duplicate, restore, update, generate, and allowOverlap opt-in', async () => {
    const oBoardRes = await callTool('canvas_create_board', { name: 'Overlap Guard Board' })
    const oBoardId = String(oBoardRes.structuredContent?.boardId)
    assert.ok(oBoardId)

    type BoxItem = { id: string; x: number; y: number; w: number; h: number; rotation?: number }
    const boxOf = (item: BoxItem) => {
      const rot = item.rotation ?? 0
      if (rot === 0) return { x: item.x, y: item.y, w: item.w, h: item.h }
      const angle = (rot * Math.PI) / 180
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const pts = [
        [0, 0],
        [item.w, 0],
        [item.w, item.h],
        [0, item.h],
      ].map(([dx, dy]) => ({ x: item.x + dx * cos - dy * sin, y: item.y + dx * sin + dy * cos }))
      const minX = Math.min(...pts.map((p) => p.x))
      const minY = Math.min(...pts.map((p) => p.y))
      const maxX = Math.max(...pts.map((p) => p.x))
      const maxY = Math.max(...pts.map((p) => p.y))
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
    }
    const overlaps = (a: BoxItem, b: BoxItem) => {
      const ba = boxOf(a)
      const bb = boxOf(b)
      return !(ba.x + ba.w <= bb.x || bb.x + bb.w <= ba.x || ba.y + ba.h <= bb.y || bb.y + bb.h <= ba.y)
    }
    const assertPairwiseDisjoint = (list: BoxItem[], label: string) => {
      for (let i = 0; i < list.length; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          assert.equal(overlaps(list[i]!, list[j]!), false, `${label}: ${list[i]!.id} overlaps ${list[j]!.id}`)
        }
      }
    }

    // 1. Add text, media, and link onto occupied (0, 0) -> auto-shifted with adjustedPosition
    const baseText = (await callTool('canvas_add_text', {
      boardId: oBoardId,
      text: 'Base Card',
      x: 0,
      y: 0,
      w: 300,
      h: 200,
    })).structuredContent?.item as BoxItem

    const shiftedTextRes = await callTool('canvas_add_text', {
      boardId: oBoardId,
      text: 'Second Card',
      x: 0,
      y: 0,
      w: 300,
      h: 200,
    })
    assert.equal(shiftedTextRes.isError, undefined)
    const shiftedText = shiftedTextRes.structuredContent?.item as BoxItem
    assert.equal(overlaps(baseText, shiftedText), false)
    const textAdj = shiftedTextRes.structuredContent?.adjustedPosition as {
      requested: { x: number; y: number }
      placed: { x: number; y: number }
      reason: string
      overlappedIds: string[]
    }
    assert.deepEqual(textAdj.requested, { x: 0, y: 0 })
    assert.deepEqual(textAdj.placed, { x: shiftedText.x, y: shiftedText.y })
    assert.equal(textAdj.reason, 'avoided_overlap')
    assert.ok(textAdj.overlappedIds.includes(baseText.id))

    const samplePng = await sharp({
      create: { width: 32, height: 24, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
    }).png().toBuffer()
    const shiftedMediaRes = await callTool('canvas_add_media', {
      boardId: oBoardId,
      base64: samplePng.toString('base64'),
      mimeType: 'image/png',
      x: 10,
      y: 10,
      w: 200,
      h: 150,
    })
    const shiftedMedia = shiftedMediaRes.structuredContent?.item as BoxItem
    assert.equal(overlaps(baseText, shiftedMedia), false)
    assert.equal(overlaps(shiftedText, shiftedMedia), false)
    assert.ok(shiftedMediaRes.structuredContent?.adjustedPosition)

    const shiftedLinkRes = await callTool('canvas_add_link', {
      boardId: oBoardId,
      url: 'https://example.com/overlap-check',
      resolvePreview: false,
      x: 0,
      y: 0,
    })
    const shiftedLink = shiftedLinkRes.structuredContent?.item as BoxItem
    assert.equal(overlaps(baseText, shiftedLink), false)
    assert.ok(shiftedLinkRes.structuredContent?.adjustedPosition)

    // 2. allowOverlap: true places at exact requested coords and omits adjustedPosition
    const stackedRes = await callTool('canvas_add_text', {
      boardId: oBoardId,
      text: 'Intentional Overlay',
      x: 0,
      y: 0,
      w: 180,
      h: 90,
      allowOverlap: true,
    })
    const stackedItem = stackedRes.structuredContent?.item as BoxItem
    assert.equal(stackedItem.x, 0)
    assert.equal(stackedItem.y, 0)
    assert.equal(stackedRes.structuredContent?.adjustedPosition, undefined)

    // 3. Parallel calls all targeting (0, 0) -> zero pairwise overlaps
    const parallelBoardId = String((await callTool('canvas_create_board', { name: 'Parallel Overlap Board' })).structuredContent?.boardId)
    const parallelResults = await Promise.all(
      Array.from({ length: 4 }, (_, idx) => callTool('canvas_add_text', {
        boardId: parallelBoardId,
        text: `Parallel #${idx}`,
        x: 0,
        y: 0,
        w: 220,
        h: 120,
      })),
    )
    const parallelItems = parallelResults.map((res) => res.structuredContent?.item as BoxItem)
    assertPairwiseDisjoint(parallelItems, 'parallel batch')

    // 4. nearItemId when both right and below anchor are blocked -> still zero overlap
    const nearBoardId = String((await callTool('canvas_create_board', { name: 'Near Blocked Board' })).structuredContent?.boardId)
    const anchor = (await callTool('canvas_add_text', {
      boardId: nearBoardId,
      text: 'Anchor',
      x: 0,
      y: 0,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    const rightBlocker = (await callTool('canvas_add_text', {
      boardId: nearBoardId,
      text: 'Right Blocker',
      x: 280,
      y: 0,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    const belowBlocker = (await callTool('canvas_add_text', {
      boardId: nearBoardId,
      text: 'Below Blocker',
      x: 0,
      y: 180,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    const nearBothBlocked = (await callTool('canvas_add_text', {
      boardId: nearBoardId,
      text: 'Near Fallback',
      nearItemId: anchor.id,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    assertPairwiseDisjoint([anchor, rightBlocker, belowBlocker, nearBothBlocked], 'nearItemId double-blocked')

    // 5. canvas_generate explicit x/y over occupied spot + count: 2 + pending placeholder avoidance + freeRegions
    const genBoardId = String((await callTool('canvas_create_board', { name: 'Generate Overlap Board' })).structuredContent?.boardId)
    const genSeed = (await callTool('canvas_add_text', {
      boardId: genBoardId,
      text: 'Seed Item',
      x: 0,
      y: 0,
      w: 300,
      h: 200,
    })).structuredContent?.item as BoxItem
    const genQueuedRes = await callTool('canvas_generate', {
      boardId: genBoardId,
      kind: 'image',
      prompt: 'Quiet architectural study',
      count: 2,
      x: 0,
      y: 0,
      wait: false,
    })
    assert.equal(genQueuedRes.isError, undefined, genQueuedRes.content[0]?.text)
    assert.ok(genQueuedRes.structuredContent?.adjustedPosition)

    const boardWithPending = await callTool('canvas_get_board', { boardId: genBoardId })
    const pendingList = boardWithPending.structuredContent?.pending as BoxItem[]
    assert.equal(pendingList.length, 2)
    assertPairwiseDisjoint([genSeed, ...pendingList], 'generate pending strip')

    const genBounds = boardWithPending.structuredContent?.bounds as { x: number; y: number; w: number; h: number }
    const freeRegions = boardWithPending.structuredContent?.freeRegions as {
      rightOfBoard: { x: number; y: number }
      belowBoard: { x: number; y: number }
    }
    const maxPendingRight = Math.max(...pendingList.map((p) => p.x + p.w))
    assert.ok(genBounds.x + genBounds.w >= maxPendingRight)
    assert.ok(freeRegions.rightOfBoard.x >= genBounds.x + genBounds.w + 60)
    assert.ok(freeRegions.belowBoard.y >= genBounds.y + genBounds.h + 60)

    const avoidPendingText = (await callTool('canvas_add_text', {
      boardId: genBoardId,
      text: 'Avoid Pending',
      x: pendingList[0]!.x,
      y: pendingList[0]!.y,
      w: 220,
      h: 120,
    })).structuredContent?.item as BoxItem
    assertPairwiseDisjoint([genSeed, ...pendingList, avoidPendingText], 'text avoids pending')

    // Wait for queued generation jobs to settle so test teardown finds clean state
    const qJobs = (genQueuedRes.structuredContent?.jobs as Array<{ jobId: string }>).map((j) => j.jobId)
    await callTool('canvas_get_job', { jobIds: qJobs, waitSec: 10 })

    // 6. canvas_arrange_items shifts away from unrelated items (both with anchorX/Y and expanding in place)
    const arrBoardId = String((await callTool('canvas_create_board', { name: 'Arrange Overlap Board' })).structuredContent?.boardId)
    const unrelated = (await callTool('canvas_add_text', {
      boardId: arrBoardId,
      text: 'Unrelated Obstacle',
      x: 500,
      y: 0,
      w: 300,
      h: 240,
    })).structuredContent?.item as BoxItem
    const g1 = (await callTool('canvas_add_text', { boardId: arrBoardId, text: 'G1', x: 0, y: 0, w: 180, h: 100 })).structuredContent?.item as BoxItem
    const g2 = (await callTool('canvas_add_text', { boardId: arrBoardId, text: 'G2', x: 220, y: 0, w: 180, h: 100 })).structuredContent?.item as BoxItem
    const g3 = (await callTool('canvas_add_text', { boardId: arrBoardId, text: 'G3', x: 0, y: 140, w: 180, h: 100 })).structuredContent?.item as BoxItem
    const arrAnchorRes = await callTool('canvas_arrange_items', {
      boardId: arrBoardId,
      itemIds: [g1.id, g2.id, g3.id],
      mode: 'row',
      gap: 32,
      anchorX: 500,
      anchorY: 0,
    })
    assert.ok(arrAnchorRes.structuredContent?.adjustedOffset)
    let arrItems = (await callTool('canvas_get_board', { boardId: arrBoardId })).structuredContent?.items as BoxItem[]
    assert.equal(arrItems.length, 4)
    assertPairwiseDisjoint(arrItems, 'arranged row with anchor onto obstacle')

    // Arrange without anchorX/anchorY when expanding into an unrelated item
    const arrInPlaceBoardId = String((await callTool('canvas_create_board', { name: 'Arrange InPlace Overlap Board' })).structuredContent?.boardId)
    await callTool('canvas_add_text', { boardId: arrInPlaceBoardId, text: 'Blocker', x: 180, y: 0, w: 200, h: 200 })
    const ip1 = (await callTool('canvas_add_text', { boardId: arrInPlaceBoardId, text: 'IP1', x: 0, y: 0, w: 140, h: 100 })).structuredContent?.item as BoxItem
    const ip2 = (await callTool('canvas_add_text', { boardId: arrInPlaceBoardId, text: 'IP2', x: 0, y: 140, w: 140, h: 100 })).structuredContent?.item as BoxItem
    const ipRes = await callTool('canvas_arrange_items', {
      boardId: arrInPlaceBoardId,
      itemIds: [ip1.id, ip2.id],
      mode: 'row',
      gap: 32,
    })
    assert.ok(ipRes.structuredContent?.adjustedOffset)
    arrItems = (await callTool('canvas_get_board', { boardId: arrInPlaceBoardId })).structuredContent?.items as BoxItem[]
    assertPairwiseDisjoint(arrItems, 'arranged row in-place expanding into obstacle')

    // 7. canvas_duplicate_items default side-by-side placement and overlapping offset protection
    const dupBoardId = String((await callTool('canvas_create_board', { name: 'Duplicate Overlap Board' })).structuredContent?.boardId)
    const dupSrc = (await callTool('canvas_add_text', {
      boardId: dupBoardId,
      text: 'Original',
      x: 0,
      y: 0,
      w: 280,
      h: 160,
    })).structuredContent?.item as BoxItem
    const dupDefault = ((await callTool('canvas_duplicate_items', {
      boardId: dupBoardId,
      itemIds: [dupSrc.id],
    })).structuredContent?.created as BoxItem[])[0]!
    assert.equal(overlaps(dupSrc, dupDefault), false)

    const dupExplicitRes = await callTool('canvas_duplicate_items', {
      boardId: dupBoardId,
      itemIds: [dupSrc.id],
      offsetX: 10,
      offsetY: 10,
    })
    const dupShifted = (dupExplicitRes.structuredContent?.created as BoxItem[])[0]!
    assert.ok(dupExplicitRes.structuredContent?.adjustedOffset)
    assertPairwiseDisjoint([dupSrc, dupDefault, dupShifted], 'duplicate avoids originals')

    const dupAllowedRes = await callTool('canvas_duplicate_items', {
      boardId: dupBoardId,
      itemIds: [dupSrc.id],
      offsetX: 10,
      offsetY: 10,
      allowOverlap: true,
    })
    const dupAllowed = (dupAllowedRes.structuredContent?.created as BoxItem[])[0]!
    assert.equal(dupAllowed.x, 10)
    assert.equal(dupAllowed.y, 10)
    assert.equal(dupAllowedRes.structuredContent?.adjustedOffset, undefined)

    // 8. canvas_restore_archived avoids item placed into archived spot
    const resBoardId = String((await callTool('canvas_create_board', { name: 'Restore Overlap Board' })).structuredContent?.boardId)
    const toArchive = (await callTool('canvas_add_text', {
      boardId: resBoardId,
      text: 'Archive Me',
      x: 0,
      y: 0,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    await callTool('canvas_delete_items', { boardId: resBoardId, itemIds: [toArchive.id], mode: 'archive' })
    const occupier = (await callTool('canvas_add_text', {
      boardId: resBoardId,
      text: 'New Occupier',
      x: 0,
      y: 0,
      w: 240,
      h: 140,
    })).structuredContent?.item as BoxItem
    const restoreOverlapRes = await callTool('canvas_restore_archived', {
      boardId: resBoardId,
      itemIds: [toArchive.id],
    })
    assert.ok(Array.isArray(restoreOverlapRes.structuredContent?.adjustedItems))
    const restoredBoardItems = (await callTool('canvas_get_board', { boardId: resBoardId })).structuredContent?.items as BoxItem[]
    const restoredItem = restoredBoardItems.find((i) => i.id === toArchive.id)!
    assert.equal(overlaps(occupier, restoredItem), false)

    // 9. canvas_update_items: move overlap, atomic swap, same-spot batch, metadata edit on stacked item, resize into neighbor
    const updBoardId = String((await callTool('canvas_create_board', { name: 'Update Overlap Board' })).structuredContent?.boardId)
    const uA = (await callTool('canvas_add_text', { boardId: updBoardId, text: 'UA', x: 0, y: 0, w: 200, h: 120 })).structuredContent?.item as BoxItem
    const uB = (await callTool('canvas_add_text', { boardId: updBoardId, text: 'UB', x: 400, y: 0, w: 200, h: 120 })).structuredContent?.item as BoxItem

    // Atomic swap uA <-> uB stays exact with zero adjustment
    const swapRes = await callTool('canvas_update_items', {
      boardId: updBoardId,
      updates: [
        { itemId: uA.id, x: 400, y: 0 },
        { itemId: uB.id, x: 0, y: 0 },
      ],
    })
    assert.equal(swapRes.structuredContent?.adjustedItems, undefined)
    let updItems = (await callTool('canvas_get_board', { boardId: updBoardId })).structuredContent?.items as BoxItem[]
    assert.equal(updItems.find((i) => i.id === uA.id)!.x, 400)
    assert.equal(updItems.find((i) => i.id === uB.id)!.x, 0)

    // Metadata-only edit on already-overlapping uStacked keeps its position
    const uStacked = (await callTool('canvas_add_text', {
      boardId: updBoardId,
      text: 'Stacked',
      x: 0,
      y: 0,
      w: 150,
      h: 80,
      allowOverlap: true,
    })).structuredContent?.item as BoxItem
    const metaEditRes = await callTool('canvas_update_items', {
      boardId: updBoardId,
      updates: [{ itemId: uStacked.id, name: 'Renamed Stack', mark: 7 }],
    })
    assert.equal(metaEditRes.structuredContent?.adjustedItems, undefined)
    updItems = (await callTool('canvas_get_board', { boardId: updBoardId })).structuredContent?.items as BoxItem[]
    assert.equal(updItems.find((i) => i.id === uStacked.id)!.x, 0)
    assert.equal(updItems.find((i) => i.id === uStacked.id)!.y, 0)

    // Move two items onto the same free spot (0, 500) -> separated cleanly
    const sameSpotRes = await callTool('canvas_update_items', {
      boardId: updBoardId,
      updates: [
        { itemId: uA.id, x: 0, y: 500 },
        { itemId: uB.id, x: 0, y: 500 },
      ],
    })
    assert.ok(Array.isArray(sameSpotRes.structuredContent?.adjustedItems))
    updItems = (await callTool('canvas_get_board', { boardId: updBoardId })).structuredContent?.items as BoxItem[]
    const postUA = updItems.find((i) => i.id === uA.id)!
    const postUB = updItems.find((i) => i.id === uB.id)!
    assert.equal(overlaps(postUA, postUB), false)

    // Resize uC so it grows into uD -> shifts cleanly
    const uC = (await callTool('canvas_add_text', { boardId: updBoardId, text: 'Grow', x: 0, y: 900, w: 120, h: 100 })).structuredContent?.item as BoxItem
    const uD = (await callTool('canvas_add_text', { boardId: updBoardId, text: 'Neighbor', x: 200, y: 900, w: 120, h: 100 })).structuredContent?.item as BoxItem
    const resizeHitRes = await callTool('canvas_update_items', {
      boardId: updBoardId,
      updates: [{ itemId: uC.id, w: 300 }],
    })
    assert.ok(Array.isArray(resizeHitRes.structuredContent?.adjustedItems))
    updItems = (await callTool('canvas_get_board', { boardId: updBoardId })).structuredContent?.items as BoxItem[]
    assert.equal(overlaps(updItems.find((i) => i.id === uC.id)!, updItems.find((i) => i.id === uD.id)!), false)

    // Move uD onto uE -> shifts cleanly and reports adjustedItems
    const uE = (await callTool('canvas_add_text', { boardId: updBoardId, text: 'Target Spot', x: 800, y: 900, w: 160, h: 100 })).structuredContent?.item as BoxItem
    const moveHitRes = await callTool('canvas_update_items', {
      boardId: updBoardId,
      updates: [{ itemId: uD.id, x: 800, y: 900 }],
    })
    const moveAdj = moveHitRes.structuredContent?.adjustedItems as Array<{ itemId: string; overlappedIds: string[] }> | undefined
    assert.ok(Array.isArray(moveAdj) && moveAdj.some((entry) => entry.itemId === uD.id && entry.overlappedIds.includes(uE.id)))
    updItems = (await callTool('canvas_get_board', { boardId: updBoardId })).structuredContent?.items as BoxItem[]
    assert.equal(overlaps(updItems.find((i) => i.id === uD.id)!, updItems.find((i) => i.id === uE.id)!), false)

    // 10. Rotated existing item is respected as an AABB obstacle
    const rotBoardId = String((await callTool('canvas_create_board', { name: 'Rotated Obstacle Board' })).structuredContent?.boardId)
    const rotCard = (await callTool('canvas_add_text', {
      boardId: rotBoardId,
      text: 'Rotated Base',
      x: 200,
      y: 0,
      w: 200,
      h: 100,
    })).structuredContent?.item as BoxItem
    await callTool('canvas_update_items', {
      boardId: rotBoardId,
      updates: [{ itemId: rotCard.id, rotation: 90 }],
    })
    // After 90 deg rotation around (200, 0), AABB spans x: 100..200, y: 0..200.
    const rotUpdated = ((await callTool('canvas_get_board', { boardId: rotBoardId })).structuredContent?.items as BoxItem[])[0]!
    const avoidRot = (await callTool('canvas_add_text', {
      boardId: rotBoardId,
      text: 'Near Rotated',
      x: 110,
      y: 10,
      w: 120,
      h: 80,
    })).structuredContent?.item as BoxItem
    assert.equal(overlaps(rotUpdated, avoidRot), false)
  })

  await t.test('routed guides, boardUrl/URL parsing, structured error codes, and ink filter', async () => {
    const coreGuide = await callTool('canvas_get_guide')
    assert.equal(coreGuide.isError, undefined)
    assert.equal(coreGuide.structuredContent?.topic, 'core')
    assert.equal(coreGuide.structuredContent?.uri, 'canai://guide/core')
    assert.match(String(coreGuide.structuredContent?.markdown), /Session Bootstrap/u)

    const seqGuide = await callTool('canvas_get_guide', { topic: 'sequence-export' })
    assert.match(String(seqGuide.structuredContent?.markdown), /canvas_export_sequence/u)
    assert.doesNotMatch(String(seqGuide.structuredContent?.markdown), /3×3 Nine-Grid/u)

    const motionGuide = await callTool('canvas_get_guide', { topic: 'motion-external-engines' })
    assert.match(String(motionGuide.structuredContent?.markdown), /Motion\.md/u)

    const fullGuide = await callTool('canvas_get_guide', { topic: 'full' })
    assert.match(String(fullGuide.structuredContent?.markdown), /canai-studio-mcp/u)

    const badTopic = await callTool('canvas_get_guide', { topic: 'nope' })
    assert.equal(badTopic.isError, true)
    assert.equal(badTopic.structuredContent?.code, 'INVALID_ARGS')

    const topicRes = await rpc('resources/read', { uri: 'canai://guide/layout-visual-qc' })
    const topicText = (topicRes.result as { contents: Array<{ text: string }> }).contents[0]!.text
    assert.match(topicText, /canvas_batch/u)

    // boardUrl on create/list/get/status and passing ?project=<id> URL into boardId
    const created = await callTool('canvas_create_board', { name: 'URL & Ink Board' })
    const urlBoardId = String(created.structuredContent?.boardId)
    const boardUrl = String(created.structuredContent?.boardUrl)
    assert.ok(boardUrl.includes(`?project=${encodeURIComponent(urlBoardId)}`))

    const listed = await callTool('canvas_list_boards')
    const boards = listed.structuredContent?.boards as Array<{ boardId: string; boardUrl?: string }>
    assert.ok(boards.some((b) => b.boardId === urlBoardId && b.boardUrl === boardUrl))

    // Add an ink stroke directly and query with CanAI URL + kind="ink"
    await mutateProjectSnapshot(urlBoardId, (raw) => {
      const snap = (raw ?? { version: 1, items: [], camera: { x: 0, y: 0, scale: 1 } }) as { items: Array<Record<string, unknown>> }
      snap.items.push({
        id: 'ink-stroke-1',
        kind: 'ink',
        x: 10,
        y: 20,
        w: 120,
        h: 60,
        ink: { tool: 'pen', color: '#1c1d22', size: 3, opacity: 1, points: [0, 0, 0.5, 1, 1, 0.5] },
      })
      return snap
    })
    const viaUrl = await callTool('canvas_get_board', { boardId: boardUrl, kind: 'ink' })
    assert.equal(viaUrl.isError, undefined)
    assert.equal(viaUrl.structuredContent?.boardId, urlBoardId)
    assert.equal(viaUrl.structuredContent?.boardUrl, boardUrl)
    assert.equal((viaUrl.structuredContent?.items as Array<{ id: string }>).length, 1)
    assert.equal((viaUrl.structuredContent?.items as Array<{ id: string }>)[0]!.id, 'ink-stroke-1')

    // status openBoards include boardUrl
    heartbeatBoard(urlBoardId, 'win-url-test~tab1', 'Windows')
    const statusRes = await callTool('canvas_status')
    const openBoards = statusRes.structuredContent?.openBoards as Array<{ boardId: string; boardUrl?: string }>
    assert.ok(openBoards.some((b) => b.boardId === urlBoardId && b.boardUrl === boardUrl))
    resetBoardPresence()

    // Error codes (2025-06-18) vs legacy (2024-11-05)
    const badUrlErr = await callTool('canvas_get_board', { boardId: 'http://127.0.0.1:8787/' })
    assert.equal(badUrlErr.isError, true)
    assert.equal(badUrlErr.structuredContent?.code, 'INVALID_ARGS')

    const missingBoardErr = await callTool('canvas_get_board', { boardId: 'missing-board-id-xyz' })
    assert.equal(missingBoardErr.isError, true)
    assert.equal(missingBoardErr.structuredContent?.code, 'BOARD_NOT_FOUND')

    const noActiveErr = await callTool('canvas_get_board')
    assert.equal(noActiveErr.isError, true)
    assert.equal(noActiveErr.structuredContent?.code, 'NO_ACTIVE_BOARD')

    const legacyErrCall = await mcp.handleRpcMessage(
      { jsonrpc: '2.0', id: 'legacy-err-1', method: 'tools/call', params: { name: 'canvas_get_board', arguments: { boardId: 'missing-board-id-xyz' } } },
      { protocolVersion: '2024-11-05' },
    )
    const legacyErrRes = legacyErrCall?.result as { isError?: boolean; structuredContent?: unknown }
    assert.equal(legacyErrRes.isError, true)
    assert.equal(legacyErrRes.structuredContent, undefined)
  })

  await t.test('canvas_batch atomic commits, $ref linking, rollback + disk cleanup, and preflight checks', async () => {
    const batchBoardId = String((await callTool('canvas_create_board', { name: 'Batch Atomic Board' })).structuredContent?.boardId)
    const pngBuf = await sharp({
      create: { width: 48, height: 32, channels: 4, background: { r: 24, g: 130, b: 196, alpha: 1 } },
    }).png().toBuffer()
    const pngDataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`

    const okBatch = await callTool('canvas_batch', {
      boardId: batchBoardId,
      operations: [
        { op: 'add_text', ref: 't1', text: 'Scene 1: Opening', name: 'Shot 1', x: 0, y: 0 },
        { op: 'add_text', ref: 't2', text: 'Scene 2: Reveal', name: 'Shot 2', nearItemId: '$t1' },
        { op: 'add_media', ref: 'img1', base64: pngDataUrl, name: 'Keyframe 1', nearItemId: '$t2' },
        { op: 'arrange_items', itemIds: ['$t1', '$t2', '$img1'], mode: 'row', gap: 32 },
        { op: 'manage_pins', action: 'pin', slot: 0, itemId: '$img1' },
      ],
      focusViewport: { mode: 'reveal', itemIds: ['$t1'] },
      includePreview: true,
      previewFormat: 'webp',
    })
    assert.equal(okBatch.isError, undefined)
    const refs = okBatch.structuredContent?.refs as Record<string, string>
    assert.ok(refs.t1 && refs.t2 && refs.img1)
    assert.equal((okBatch.structuredContent?.createdIds as string[]).length, 3)
    assert.ok(String(okBatch.structuredContent?.boardUrl).includes(batchBoardId))
    const previewImg = okBatch.content.find((c) => c.type === 'image')
    assert.ok(previewImg && previewImg.mimeType === 'image/webp' && previewImg.data)

    const boardAfterOk = await callTool('canvas_get_board', { boardId: batchBoardId })
    assert.equal((boardAfterOk.structuredContent?.items as unknown[]).length, 3)
    assert.equal((boardAfterOk.structuredContent?.assets as Array<{ slot: number }>).some((a) => a.slot === 0), true)

    // Rollback + disk cleanup when a later op in the batch fails
    const mediaDir = path.dirname(await mediaWritePath('probe-check.txt'))
    const filesBeforeRollback = new Set(await fs.readdir(mediaDir))

    const failBatch = await callTool('canvas_batch', {
      boardId: batchBoardId,
      operations: [
        { op: 'add_text', ref: 'orphan', text: 'Should be rolled back' },
        { op: 'add_media', ref: 'orphanImg', base64: pngDataUrl, name: 'Should be unlinked' },
        { op: 'delete_items', itemIds: ['nonexistent-id-for-rollback'] },
      ],
    })
    assert.equal(failBatch.isError, true)
    assert.equal(failBatch.structuredContent?.code, 'ITEM_NOT_FOUND')

    const filesAfterRollback = await fs.readdir(mediaDir)
    const leaked = filesAfterRollback.filter((f) => !filesBeforeRollback.has(f))
    assert.deepEqual(leaked, [], 'Rolled-back batch must unlink pre-ingested media files from disk')

    const boardAfterFail = await callTool('canvas_get_board', { boardId: batchBoardId })
    assert.equal((boardAfterFail.structuredContent?.items as unknown[]).length, 3)

    // Preflight errors for unknown $ref, duplicate ref, and unknown field inside update_items
    const unknownRefErr = await callTool('canvas_batch', {
      boardId: batchBoardId,
      operations: [{ op: 'add_text', text: 'Bad ref', nearItemId: '$missing_ref' }],
    })
    assert.equal(unknownRefErr.isError, true)
    assert.equal(unknownRefErr.structuredContent?.code, 'INVALID_ARGS')

    const dupRefErr = await callTool('canvas_batch', {
      boardId: batchBoardId,
      operations: [
        { op: 'add_text', ref: 'dup', text: 'One' },
        { op: 'add_text', ref: 'dup', text: 'Two' },
      ],
    })
    assert.equal(dupRefErr.isError, true)
    assert.equal(dupRefErr.structuredContent?.code, 'INVALID_ARGS')

    const badUpdateKeyErr = await callTool('canvas_batch', {
      boardId: batchBoardId,
      operations: [{ op: 'update_items', updates: [{ itemId: refs.t1, unknownProp: 123 }] }],
    })
    assert.equal(badUpdateKeyErr.isError, true)
    assert.equal(badUpdateKeyErr.structuredContent?.code, 'INVALID_ARGS')
  })

  await t.test('live UI viewportOnly filtering, preview formats (webp/jpeg), link/video thumbnails, and versions', async () => {
    const vpBoardId = String((await callTool('canvas_create_board', { name: 'Viewport & Media Preview Board' })).structuredContent?.boardId)
    const insideCard = (await callTool('canvas_add_text', {
      boardId: vpBoardId,
      text: 'Inside viewport',
      x: 40,
      y: 40,
      w: 180,
      h: 90,
    })).structuredContent?.item as { id: string }
    const outsideCard = (await callTool('canvas_add_text', {
      boardId: vpBoardId,
      text: 'Far outside viewport',
      x: 2000,
      y: 2000,
      w: 180,
      h: 90,
    })).structuredContent?.item as { id: string }

    // Without viewport -> NO_VIEWPORT
    const noVpBoard = await callTool('canvas_get_board', { boardId: vpBoardId, viewportOnly: true })
    assert.equal(noVpBoard.isError, true)
    assert.equal(noVpBoard.structuredContent?.code, 'NO_VIEWPORT')

    const noVpPreview = await callTool('canvas_render_preview', { boardId: vpBoardId, viewportOnly: true })
    assert.equal(noVpPreview.isError, true)
    assert.equal(noVpPreview.structuredContent?.code, 'NO_VIEWPORT')

    // Register active UI viewport covering 0..300 x 0..300
    updateBoardViewport(vpBoardId, 'win-vp~tab1', 'Windows', { x: 0, y: 0, w: 300, h: 300 })

    const vpBoard = await callTool('canvas_get_board', { boardId: vpBoardId, viewportOnly: true })
    assert.equal(vpBoard.isError, undefined)
    assert.deepEqual(vpBoard.structuredContent?.viewportBounds, { x: 0, y: 0, w: 300, h: 300 })
    const vpItems = vpBoard.structuredContent?.items as Array<{ id: string }>
    assert.deepEqual(vpItems.map((i) => i.id), [insideCard.id])
    assert.ok(outsideCard.id)

    const vpPreview = await callTool('canvas_render_preview', {
      boardId: vpBoardId,
      viewportOnly: true,
      format: 'webp',
      quality: 80,
    })
    assert.equal(vpPreview.isError, undefined)
    assert.equal(vpPreview.structuredContent?.renderedItems, 1)
    assert.deepEqual(vpPreview.structuredContent?.worldBounds, { x: 0, y: 0, w: 300, h: 300 })
    const webpBlock = vpPreview.content.find((c) => c.type === 'image')
    assert.equal(webpBlock?.mimeType, 'image/webp')
    const webpMeta = await sharp(Buffer.from(webpBlock!.data!, 'base64')).metadata()
    assert.equal(webpMeta.format, 'webp')

    const jpegPreview = await callTool('canvas_render_preview', {
      boardId: vpBoardId,
      format: 'jpeg',
      quality: 75,
    })
    const jpegBlock = jpegPreview.content.find((c) => c.type === 'image')
    assert.equal(jpegBlock?.mimeType, 'image/jpeg')
    const jpegMeta = await sharp(Buffer.from(jpegBlock!.data!, 'base64')).metadata()
    assert.equal(jpegMeta.format, 'jpeg')

    // Link card with previewSrc renders thumbnail pixels inside the preview
    const linkThumbPath = await mediaWritePath('mcp-link-thumb.png')
    await sharp({
      create: { width: 120, height: 80, channels: 4, background: { r: 220, g: 40, b: 40, alpha: 1 } },
    }).png().toFile(linkThumbPath)
    await mutateProjectSnapshot(vpBoardId, (raw) => {
      const snap = raw as { items: Array<Record<string, unknown>> }
      snap.items.push({
        id: 'link-with-thumb',
        kind: 'link',
        x: 500,
        y: 0,
        w: 320,
        h: 240,
        link: {
          url: 'https://example.com/demo',
          normalizedUrl: 'https://example.com/demo',
          provider: 'direct',
          sourceLabel: 'example.com',
          title: 'Red Thumb Link',
          state: 'ready',
          previewSrc: '/media/mcp-link-thumb.png',
          entries: [],
        },
      })
      return snap
    })
    const linkPreview = await callTool('canvas_render_preview', {
      boardId: vpBoardId,
      itemIds: ['link-with-thumb'],
      showIds: false,
      maxSize: 320,
    })
    const linkImg = linkPreview.content.find((c) => c.type === 'image')!
    const { data: linkPx, info: linkInfo } = await sharp(Buffer.from(linkImg.data!, 'base64'))
      .raw()
      .toBuffer({ resolveWithObject: true })
    const sampleY = Math.floor(linkInfo.height * 0.35)
    const sampleX = Math.floor(linkInfo.width * 0.5)
    const offset = (sampleY * linkInfo.width + sampleX) * linkInfo.channels
    assert.ok(linkPx[offset]! > 180 && linkPx[offset + 1]! < 80, 'Expected red thumbnail pixel inside link preview region')

    // Video poster rendering via ffmpeg when installed
    const ffTools = await ffmpegBinary.locate()
    if (ffTools) {
      const { stdout } = await exec(ffTools.ffmpeg, ['-hide_banner', '-encoders'], { windowsHide: true })
      const available = parseEncoders(stdout)
      const h264 = available.has('libopenh264') ? 'libopenh264' : pickEncoder(available)
      if (h264) {
        const greenClipPath = await mediaWritePath('mcp-green-poster.mp4')
        await exec(ffTools.ffmpeg, [
          '-v', 'error', '-y',
          '-f', 'lavfi', '-i', 'color=c=0x22cc44:s=160x120:r=24:d=0.5',
          '-an', '-c:v', h264, '-pix_fmt', 'yuv420p', greenClipPath,
        ], { windowsHide: true })
        await mutateProjectSnapshot(vpBoardId, (raw) => {
          const snap = raw as { items: Array<Record<string, unknown>> }
          snap.items.push({
            id: 'video-poster-1',
            kind: 'video',
            x: 1000,
            y: 0,
            w: 320,
            h: 240,
            src: '/media/mcp-green-poster.mp4',
            mime: 'video/mp4',
            name: 'Green Clip',
            duration: 0.5,
          })
          return snap
        })
        const vidPreview = await callTool('canvas_render_preview', {
          boardId: vpBoardId,
          itemIds: ['video-poster-1'],
          showIds: false,
          maxSize: 320,
        })
        const vidImg = vidPreview.content.find((c) => c.type === 'image')!
        const { data: vidPx, info: vidInfo } = await sharp(Buffer.from(vidImg.data!, 'base64'))
          .raw()
          .toBuffer({ resolveWithObject: true })
        const vY = Math.floor(vidInfo.height * 0.4)
        const vX = Math.floor(vidInfo.width * 0.5)
        const vOff = (vY * vidInfo.width + vX) * vidInfo.channels
        assert.ok(vidPx[vOff + 1]! > 150 && vidPx[vOff]! < 80, 'Expected green video poster frame in preview')
      }
    }

    // Version listing and non-destructive restore
    const backupDir = path.join(dataDir, 'projects', vpBoardId, 'backups')
    await fs.mkdir(backupDir, { recursive: true })
    const versionFile = 'project-2026-08-01T12-00-00-000Z.json'
    await fs.writeFile(
      path.join(backupDir, versionFile),
      JSON.stringify({
        version: 1,
        items: [{ id: 'v-card-1', kind: 'text', x: 0, y: 0, w: 200, h: 100, text: 'From backup' }],
        camera: { x: 0, y: 0, scale: 1 },
      }),
    )

    const versionsRes = await callTool('canvas_list_versions', { boardId: vpBoardId })
    assert.equal(versionsRes.isError, undefined)
    const versions = versionsRes.structuredContent?.versions as Array<{ id: string }>
    assert.ok(versions.some((v) => v.id === versionFile))

    const restoreRes = await callTool('canvas_restore_version', { boardId: vpBoardId, versionId: versionFile })
    assert.equal(restoreRes.isError, undefined)
    const restoredBoardId = String(restoreRes.structuredContent?.restoredBoardId)
    assert.notEqual(restoredBoardId, vpBoardId)
    assert.ok(String(restoreRes.structuredContent?.boardUrl).includes(restoredBoardId))

    const restoredBoard = await callTool('canvas_get_board', { boardId: restoredBoardId })
    const restoredItems = restoredBoard.structuredContent?.items as Array<{ id: string }>
    assert.deepEqual(restoredItems.map((i) => i.id), ['v-card-1'])

    const badVerRes = await callTool('canvas_restore_version', { boardId: vpBoardId, versionId: 'project-missing.json' })
    assert.equal(badVerRes.isError, true)
    assert.equal(badVerRes.structuredContent?.code, 'VERSION_NOT_FOUND')

    resetBoardPresence()
  })

  await t.test('audit regressions: ink archive/pin, batch hints/refs/no-op/camera SSE, cancel URL/default, error codes, rename boardUrl', async () => {
    // 1. canvas_batch advertises destructiveHint: true
    const toolsListRes = await rpc('tools/list')
    const listedTools = (toolsListRes.result as { tools: Array<{ name: string; annotations?: { destructiveHint?: boolean } }> }).tools
    const batchDef = listedTools.find((tool) => tool.name === 'canvas_batch')
    assert.equal(batchDef?.annotations?.destructiveHint, true)

    // 2. Archiving ink removes it cleanly with nonArchivableDeletedIds; pinning ink returns INVALID_ARGS
    const inkBoardId = String((await callTool('canvas_create_board', { name: 'Audit Ink Board' })).structuredContent?.boardId)
    await mutateProjectSnapshot(inkBoardId, (raw) => {
      const base = (raw as { items?: Array<Record<string, unknown>> } | null) ?? {}
      const items = Array.isArray(base.items) ? [...base.items] : []
      items.push({
        id: 'ink-audit-1',
        kind: 'ink',
        x: 10,
        y: 20,
        w: 120,
        h: 80,
        ink: { tool: 'pen', color: '#1c1d22', size: 3, opacity: 1, points: [0, 0, 0.5, 1, 1, 0.5] },
      })
      return { version: 1, camera: { x: 0, y: 0, scale: 1 }, ...base, items }
    })
    const pinInkRes = await callTool('canvas_manage_pins', { boardId: inkBoardId, action: 'pin', slot: 0, itemId: 'ink-audit-1' })
    assert.equal(pinInkRes.isError, true)
    assert.equal(pinInkRes.structuredContent?.code, 'INVALID_ARGS')

    const delInkRes = await callTool('canvas_delete_items', { boardId: inkBoardId, itemIds: ['ink-audit-1'], mode: 'archive' })
    assert.equal(delInkRes.isError, undefined)
    assert.deepEqual(delInkRes.structuredContent?.removedIds, ['ink-audit-1'])
    assert.deepEqual(delInkRes.structuredContent?.nonArchivableDeletedIds, ['ink-audit-1'])
    const boardAfterInk = await callTool('canvas_get_board', { boardId: inkBoardId, includeArchive: true })
    assert.equal((boardAfterInk.structuredContent?.items as unknown[]).length, 0)
    assert.equal((boardAfterInk.structuredContent?.archive as unknown[]).length, 0)

    // 3. canvas_restore_archived missing item returns ITEM_NOT_FOUND
    const restoreMissRes = await callTool('canvas_restore_archived', { boardId: inkBoardId, itemIds: ['does-not-exist'] })
    assert.equal(restoreMissRes.isError, true)
    assert.equal(restoreMissRes.structuredContent?.code, 'ITEM_NOT_FOUND')

    // 4. Invalid SVG media payload returns MEDIA_ERROR
    const svgErrRes = await callTool('canvas_add_media', {
      boardId: inkBoardId,
      base64: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    })
    assert.equal(svgErrRes.isError, true)
    assert.equal(svgErrRes.structuredContent?.code, 'MEDIA_ERROR')

    // 5. canvas_rename_board returns boardUrl
    const renameRes = await callTool('canvas_rename_board', { boardId: inkBoardId, name: 'Renamed Audit Board' })
    assert.equal(renameRes.isError, undefined)
    assert.equal(renameRes.structuredContent?.name, 'Renamed Audit Board')
    assert.ok(String(renameRes.structuredContent?.boardUrl).includes(inkBoardId))

    // 6. canvas_batch duplicate_items with refs fails atomically on missing or duplicate itemIds
    const text1 = (await callTool('canvas_add_text', { boardId: inkBoardId, text: 'Source One', x: 0, y: 0, w: 200, h: 80 })).structuredContent?.item as { id: string }
    const revBeforeBatch = (await loadProjectSnapshot(inkBoardId))!.revision

    const dupMissingRef = await callTool('canvas_batch', {
      boardId: inkBoardId,
      operations: [
        { op: 'add_text', ref: 'temp', text: 'Rollback me' },
        { op: 'duplicate_items', itemIds: ['missing-id', text1.id], refs: ['c1', 'c2'] },
      ],
    })
    assert.equal(dupMissingRef.isError, true)
    assert.equal(dupMissingRef.structuredContent?.code, 'ITEM_NOT_FOUND')
    assert.equal((await loadProjectSnapshot(inkBoardId))!.revision, revBeforeBatch)

    const dupDupRef = await callTool('canvas_batch', {
      boardId: inkBoardId,
      operations: [{ op: 'duplicate_items', itemIds: [text1.id, text1.id], refs: ['c1', 'c2'] }],
    })
    assert.equal(dupDupRef.isError, true)
    assert.equal(dupDupRef.structuredContent?.code, 'INVALID_ARGS')

    // 7. canvas_batch no-op arrange_items does not bump revision; camera-only focusViewport suppresses board.updated
    const events: string[] = []
    const unsubEvents = subscribeBoardEvents(inkBoardId, (ev) => { events.push(ev.type) })
    try {
      const revBeforeNoop = (await loadProjectSnapshot(inkBoardId))!.revision
      const noopBatch = await callTool('canvas_batch', {
        boardId: inkBoardId,
        operations: [{ op: 'arrange_items', itemIds: [text1.id], mode: 'row' }],
      })
      assert.equal(noopBatch.isError, undefined)
      assert.equal((await loadProjectSnapshot(inkBoardId))!.revision, revBeforeNoop)

      const camBatch = await callTool('canvas_batch', {
        boardId: inkBoardId,
        operations: [{ op: 'arrange_items', itemIds: [text1.id], mode: 'row' }],
        focusViewport: { mode: 'camera', camera: { x: 123, y: 45, scale: 1.5 } },
      })
      assert.equal(camBatch.isError, undefined)
      assert.equal((await loadProjectSnapshot(inkBoardId))!.revision, revBeforeNoop + 1)
      assert.deepEqual(events, ['board.viewport'])
    } finally {
      unsubEvents()
    }

    // 8. canvas_cancel_job accepts board URL and removes placeholder by default
    const genBoardId = String((await callTool('canvas_create_board', { name: 'Cancel URL Board' })).structuredContent?.boardId)
    const fakeJob = jobs.create('image', 'Cancel test', [], undefined, undefined, {
      kind: 'canvas',
      projectId: genBoardId,
      placeholderId: 'cancel-slot-1',
      source: 'local',
      origin: 'mcp',
    })
    await mutateProjectSnapshot(genBoardId, (raw) => {
      const base = (raw as Record<string, unknown> | null) ?? {}
      return {
        version: 1,
        items: [],
        camera: { x: 0, y: 0, scale: 1 },
        ...base,
        pending: [{ id: 'cancel-slot-1', jobId: fakeJob.id, kind: 'image', x: 0, y: 0, w: 300, h: 300, status: 'loading' }],
      }
    })
    try {
      const cancelUrlRes = await callTool('canvas_cancel_job', {
        jobId: fakeJob.id,
        boardId: `http://127.0.0.1:8787/?project=${genBoardId}`,
      })
      assert.equal(cancelUrlRes.isError, undefined)
      assert.equal(cancelUrlRes.structuredContent?.cancelled, true)
      const afterCancel = await callTool('canvas_get_board', { boardId: genBoardId })
      assert.equal((afterCancel.structuredContent?.pending as unknown[]).length, 0)
    } finally {
      jobs.remove(fakeJob.id)
    }
  })
})
