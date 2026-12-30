import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-mcp-notes-'))
const prevDataDir = process.env.CANAI_DATA_DIR
const prevEnvFile = process.env.CANAI_ENV_FILE
const prevMock = process.env.CANAI_MOCK
process.env.CANAI_DATA_DIR = dataDir
process.env.CANAI_ENV_FILE = path.join(dataDir, 'missing.env')
process.env.CANAI_MOCK = '1'

const [
  { jobs },
  { mediaWritePath },
  { ensureProjects, loadProjectSnapshot, saveProjectSnapshot },
  { saveSessionDraft },
  { createCanaiMcpServer },
] = await Promise.all([
  import('../jobs.js'),
  import('../mediaLayout.js'),
  import('../projects.js'),
  import('../sessionDraft.js'),
  import('./server.js'),
])

await ensureProjects()

let transcribeCalls: Array<{ bytes: number; mime: string }> = []
const mcp = createCanaiMcpServer({
  isShuttingDown: () => false,
  voiceNoteService: {
    getStatus: () => ({ engine: 'gigaam-v3-onnx', state: 'ready', percent: 100, fallbackAvailable: false }),
    locate: async () => true,
    transcribe: async (buffer, mime = 'audio/webm') => {
      transcribeCalls.push({ bytes: buffer.byteLength, mime })
      return {
        text: 'Убрать засвет справа и сделать тени глубже',
        engine: 'gigaam-v3-onnx',
        duration: 3.4,
        modelState: { engine: 'gigaam-v3-onnx', state: 'ready', percent: 100, fallbackAvailable: false },
      }
    },
  },
})

async function rpc(
  method: string,
  params?: unknown,
  id: string | number = 1,
  protocolVersion?: string,
) {
  const response = await mcp.handleRpcMessage(
    {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    },
    protocolVersion ? { protocolVersion } : undefined,
  )
  assert.ok(response, `Expected RPC response for ${method}`)
  return response
}

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
  protocolVersion?: string,
) {
  const res = await rpc('tools/call', { name, arguments: args }, 1, protocolVersion)
  assert.equal(res.error, undefined, `Unexpected RPC error for ${name}: ${res.error?.message}`)
  return res.result as {
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    isError?: boolean
    structuredContent?: Record<string, unknown>
  }
}

test('MCP notes tools: voice notes, ink grouping, audio extraction, transcription, preview, and CRUD', async (t) => {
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

  // Prepare board and media assets on disk
  const created = await callTool('canvas_create_board', { name: 'Notes Test Board' })
  const { boardId, revision } = created.structuredContent as { boardId: string; revision: number }

  const heroPng = await sharp({
    create: { width: 200, height: 150, channels: 4, background: { r: 64, g: 120, b: 180, alpha: 1 } },
  }).png().toBuffer()
  const heroDisk = await mediaWritePath('/media/notes-hero.png')
  await fs.mkdir(path.dirname(heroDisk), { recursive: true })
  await fs.writeFile(heroDisk, heroPng)

  const voiceBytesA = Buffer.from('FAKE-WEBM-AUDIO-DATA-A')
  const voiceDiskA = await mediaWritePath('/media/voice-a.webm')
  await fs.writeFile(voiceDiskA, voiceBytesA)

  const voiceBytesB = Buffer.from('FAKE-WEBM-AUDIO-DATA-B')
  const voiceDiskB = await mediaWritePath('/media/voice-b.webm')
  await fs.writeFile(voiceDiskB, voiceBytesB)

  const regAudioBytes = Buffer.from('FAKE-MP3-MUSIC-DATA')
  const regAudioDisk = await mediaWritePath('/media/music-track.mp3')
  await fs.writeFile(regAudioDisk, regAudioBytes)

  const savedSnap = await saveProjectSnapshot(boardId, {
    version: 1,
    camera: { x: 0, y: 0, scale: 1 },
    assets: [],
    archive: [],
    pending: [],
    items: [
      {
        id: 'img_hero',
        kind: 'image',
        x: 100,
        y: 100,
        w: 400,
        h: 300,
        src: '/media/notes-hero.png',
        mime: 'image/png',
        name: 'Hero Shot',
        mark: 1,
      },
      {
        id: 'text_card',
        kind: 'text',
        x: 100,
        y: 520,
        w: 280,
        h: 100,
        text: 'Диалог у окна',
        fontSize: 16,
        name: 'Сцена 2',
      },
      {
        id: 'voice_attached',
        kind: 'audio',
        x: 528,
        y: 100,
        w: 340,
        h: 132,
        src: '/media/voice-a.webm',
        mime: 'audio/webm',
        name: 'Voice note',
        duration: 4.2,
        isVoiceNote: true,
        voiceTranscript: 'Сделать свет мягче у окна',
        targetItemId: 'img_hero',
      },
      {
        id: 'voice_nearby',
        kind: 'audio',
        x: 420,
        y: 520,
        w: 340,
        h: 92,
        src: '/media/voice-b.webm',
        mime: 'audio/webm',
        name: 'Voice note',
        duration: 2.1,
        isVoiceNote: true,
      },
      {
        id: 'voice_free',
        kind: 'audio',
        x: 1600,
        y: 1400,
        w: 340,
        h: 92,
        src: '/media/voice-b.webm',
        mime: 'audio/webm',
        name: 'Voice note',
        isVoiceNote: true,
        voiceTranscript: 'Отдельная мысль по монтажу',
      },
      {
        id: 'voice_dangling',
        kind: 'audio',
        x: 2200,
        y: 1400,
        w: 340,
        h: 92,
        src: '/media/voice-a.webm',
        mime: 'audio/webm',
        name: 'Voice note',
        isVoiceNote: true,
        targetItemId: 'deleted_target_xyz',
      },
      {
        id: 'music_plain',
        kind: 'audio',
        x: 100,
        y: 800,
        w: 320,
        h: 96,
        src: '/media/music-track.mp3',
        mime: 'audio/mpeg',
        name: 'BGM Track',
        duration: 18,
      },
      {
        id: 'ink_hero_1',
        kind: 'ink',
        x: 360,
        y: 120,
        w: 110,
        h: 90,
        ink: {
          tool: 'pen',
          color: '#e5484d',
          size: 4,
          opacity: 1,
          points: [0, 0, 1, 0.5, 0.8, 1, 1, 1, 1],
        },
      },
      {
        id: 'ink_free_1',
        kind: 'ink',
        x: 1200,
        y: 200,
        w: 80,
        h: 40,
        ink: {
          tool: 'highlighter',
          color: '#f5a623',
          size: 12,
          opacity: 0.4,
          points: [0, 0.5, 1, 1, 0.5, 1],
        },
      },
    ],
  }, revision)
  assert.equal(savedSnap.status, 'saved')

  await t.test('canvas_get_notes resolves attached, nearby, dangling, ink regions, audio blocks, transcription, and preview', async () => {
    transcribeCalls = []
    const res = await callTool('canvas_get_notes', {
      boardId,
      includeAudio: true,
      transcribeMissing: true,
      includeAnnotatedPreview: true,
    })
    assert.equal(res.isError, undefined)

    const payload = JSON.parse(res.content[0]!.text!) as {
      summary: {
        voiceNoteCount: number
        attachedVoiceCount: number
        inkStrokeCount: number
        inkGroupCount: number
        annotatedItemCount: number
      }
      byTargetItem: Array<{
        targetItem: { id: string; localPath?: string }
        voiceNotes: Array<{ itemId: string; relation: string }>
        inkAnnotation?: { targetItemId: string; normalizedRegion?: { areaLabel: string } }
      }>
      voiceNotes: Array<{
        itemId: string
        relation: string
        targetItemId?: string
        inferredTargetItemId?: string
        transcript: string | null
        transcribedOnDemand?: boolean
        localPath?: string
        audioIncluded?: boolean
      }>
      inkGroups: Array<{ targetItemId: string; normalizedRegion?: { areaLabel: string }; strokeCount: number }>
      freehandInkGroups: Array<{ relation: string; strokeCount: number }>
      unattachedVoiceNotes: Array<{ itemId: string; relation: string }>
    }

    assert.equal(payload.summary.voiceNoteCount, 4)
    assert.equal(payload.summary.attachedVoiceCount, 1)
    assert.equal(payload.summary.inkStrokeCount, 2)
    assert.equal(payload.summary.inkGroupCount, 2)
    assert.equal(payload.summary.annotatedItemCount, 2)

    const attached = payload.voiceNotes.find((v) => v.itemId === 'voice_attached')!
    assert.equal(attached.relation, 'attached')
    assert.equal(attached.targetItemId, 'img_hero')
    assert.equal(attached.transcript, 'Сделать свет мягче у окна')
    assert.equal(attached.localPath, voiceDiskA)
    assert.equal(attached.audioIncluded, true)

    const nearby = payload.voiceNotes.find((v) => v.itemId === 'voice_nearby')!
    assert.equal(nearby.relation, 'nearby')
    assert.equal(nearby.inferredTargetItemId, 'text_card')
    assert.equal(nearby.transcript, 'Убрать засвет справа и сделать тени глубже')
    assert.equal(nearby.transcribedOnDemand, true)

    const free = payload.voiceNotes.find((v) => v.itemId === 'voice_free')!
    assert.equal(free.relation, 'unattached')

    const dangling = payload.voiceNotes.find((v) => v.itemId === 'voice_dangling')!
    assert.equal(dangling.relation, 'dangling_target')

    // On-demand transcription ran only for voice notes missing transcripts (voice_nearby & voice_dangling)
    assert.equal(transcribeCalls.length, 2)

    // Verify target reverse-lookup + normalized top-right ink region on img_hero
    const heroBundle = payload.byTargetItem.find((b) => b.targetItem.id === 'img_hero')!
    assert.equal(heroBundle.targetItem.localPath, heroDisk)
    assert.equal(heroBundle.voiceNotes.length, 1)
    assert.equal(heroBundle.inkAnnotation?.normalizedRegion?.areaLabel, 'top-right')
    assert.equal(payload.freehandInkGroups.length, 1)
    assert.equal(payload.unattachedVoiceNotes.length, 2)

    // Audio blocks + composite image preview block should all be attached
    const audioBlocks = res.content.filter((c) => c.type === 'audio')
    const imageBlocks = res.content.filter((c) => c.type === 'image')
    assert.equal(audioBlocks.length, 4)
    assert.equal(audioBlocks[0]?.mimeType, 'audio/webm')
    assert.equal(imageBlocks.length, 1)

    // Legacy 2024-11-05 clients must have native audio blocks stripped gracefully
    const legacy = await callTool('canvas_get_notes', {
      boardId,
      itemIds: ['img_hero'],
      includeAudio: true,
    }, '2024-11-05')
    assert.equal(legacy.content.some((c) => c.type === 'audio'), false)
    assert.equal(legacy.structuredContent, undefined)
  })

  await t.test('canvas_get_notes selectedOnly filters by selected item notes', async () => {
    await saveSessionDraft(
      boardId,
      { prompt: '', kind: 'image', selection: ['img_hero'] },
      'Windows',
    )
    const res = await callTool('canvas_get_notes', {
      boardId,
      selectedOnly: true,
    })
    const payload = JSON.parse(res.content[0]!.text!) as {
      voiceNotes: Array<{ itemId: string }>
      inkGroups: Array<{ targetItemId: string }>
      freehandInkGroups: Array<unknown>
    }
    assert.deepEqual(payload.voiceNotes.map((v) => v.itemId), ['voice_attached'])
    assert.deepEqual(payload.inkGroups.map((g) => g.targetItemId), ['img_hero'])
    assert.equal(payload.freehandInkGroups.length, 0)
  })

  await t.test('canvas_transcribe_audio persists voice note transcript and respects saveToItem=false', async () => {
    const resVoice = await callTool('canvas_transcribe_audio', {
      boardId,
      itemId: 'voice_nearby',
    })
    const voicePayload = JSON.parse(resVoice.content[0]!.text!) as {
      saved: boolean
      text: string
      isVoiceNote: boolean
      localPath: string
    }
    assert.equal(voicePayload.saved, true)
    assert.equal(voicePayload.isVoiceNote, true)
    assert.equal(voicePayload.localPath, voiceDiskB)
    assert.equal(voicePayload.text, 'Убрать засвет справа и сделать тени глубже')

    const snapAfter = await loadProjectSnapshot(boardId)
    const updatedNearby = (snapAfter!.snapshot as { items: Array<Record<string, unknown>> }).items
      .find((it) => it.id === 'voice_nearby')!
    assert.equal(updatedNearby.voiceTranscript, 'Убрать засвет справа и сделать тени глубже')

    const resPlain = await callTool('canvas_transcribe_audio', {
      boardId,
      itemId: 'music_plain',
    })
    const plainPayload = JSON.parse(resPlain.content[0]!.text!) as { saved: boolean; isVoiceNote: boolean }
    assert.equal(plainPayload.isVoiceNote, false)
    assert.equal(plainPayload.saved, false)
  })

  await t.test('canvas_get_board and canvas_get_item surface transcript, audio blocks, and note relationships', async () => {
    const searchRes = await callTool('canvas_get_board', {
      boardId,
      search: 'мягче у окна',
    })
    const searchItems = (searchRes.structuredContent as { items: Array<{ id: string }> }).items
    assert.deepEqual(searchItems.map((i) => i.id), ['voice_attached'])

    const voiceOnlyRes = await callTool('canvas_get_board', {
      boardId,
      voiceNotesOnly: true,
      targetItemId: 'img_hero',
    })
    const voiceOnlyItems = (voiceOnlyRes.structuredContent as { items: Array<{ id: string }> }).items
    assert.deepEqual(voiceOnlyItems.map((i) => i.id), ['voice_attached'])

    const itemRes = await callTool('canvas_get_item', {
      boardId,
      itemId: 'img_hero',
      includeImage: false,
    })
    const itemPayload = itemRes.structuredContent as {
      attachedVoiceNotes?: Array<{ itemId: string; localPath?: string }>
      overlappingInk?: { targetItemId: string; normalizedRegion?: { areaLabel: string } }
    }
    assert.equal(itemPayload.attachedVoiceNotes?.length, 1)
    assert.equal(itemPayload.attachedVoiceNotes?.[0]?.itemId, 'voice_attached')
    assert.equal(itemPayload.attachedVoiceNotes?.[0]?.localPath, voiceDiskA)
    assert.equal(itemPayload.overlappingInk?.normalizedRegion?.areaLabel, 'top-right')

    const voiceItemRes = await callTool('canvas_get_item', {
      boardId,
      itemId: 'voice_attached',
      includeAudio: true,
      transcribe: true,
    })
    assert.equal(voiceItemRes.content.some((c) => c.type === 'audio'), true)
    const voiceItemPayload = voiceItemRes.structuredContent as {
      relation?: string
      transcript?: string
      targetItem?: { id: string; localPath?: string }
      transcription?: { text: string }
    }
    assert.equal(voiceItemPayload.relation, 'attached')
    assert.equal(voiceItemPayload.transcript, 'Сделать свет мягче у окна')
    assert.equal(voiceItemPayload.targetItem?.id, 'img_hero')
    assert.equal(voiceItemPayload.targetItem?.localPath, heroDisk)
    assert.equal(voiceItemPayload.transcription?.text, 'Убрать засвет справа и сделать тени глубже')
  })

  await t.test('canvas_add_media, canvas_batch ($ref), canvas_update_items, and canvas_delete_items handle voice notes', async () => {
    const batchRes = await callTool('canvas_batch', {
      boardId,
      operations: [
        { op: 'add_media', ref: 'shot', mediaSrc: '/media/notes-hero.png', name: 'Batch Shot' },
        {
          op: 'add_media',
          ref: 'note',
          mediaSrc: '/media/voice-a.webm',
          isVoiceNote: true,
          voiceTranscript: 'Первая заметка батчем',
          targetItemId: '$shot',
          nearItemId: '$shot',
        },
        {
          op: 'update_items',
          updates: [
            { itemId: '$note', voiceTranscript: 'Обновлённая расшифровка батчем' },
          ],
        },
      ],
    })
    assert.equal(batchRes.isError, undefined)
    const batchPayload = batchRes.structuredContent as {
      createdIds: string[]
      operations: Array<{ item?: Record<string, unknown> }>
    }
    const batchShotId = batchPayload.createdIds[0]!
    const batchNoteId = batchPayload.createdIds[1]!

    const checkSnap = await loadProjectSnapshot(boardId)
    const batchNote = (checkSnap!.snapshot as { items: Array<Record<string, unknown>> }).items
      .find((it) => it.id === batchNoteId)!
    assert.equal(batchNote.isVoiceNote, true)
    assert.equal(batchNote.targetItemId, batchShotId)
    assert.equal(batchNote.voiceTranscript, 'Обновлённая расшифровка батчем')

    // Deleting voice note in default archive mode deletes permanently instead of archiving
    const delRes = await callTool('canvas_delete_items', {
      boardId,
      itemIds: [batchNoteId],
      mode: 'archive',
    })
    const delPayload = delRes.structuredContent as {
      removedIds: string[]
      nonArchivableDeletedIds?: string[]
    }
    assert.deepEqual(delPayload.removedIds, [batchNoteId])
    assert.deepEqual(delPayload.nonArchivableDeletedIds, [batchNoteId])

    const afterDel = await loadProjectSnapshot(boardId)
    const snap = afterDel!.snapshot as { items: Array<{ id: string }>; archive: Array<{ id: string }> }
    assert.equal(snap.items.some((it) => it.id === batchNoteId), false)
    assert.equal(snap.archive.some((it) => it.id === batchNoteId), false)
  })
})
