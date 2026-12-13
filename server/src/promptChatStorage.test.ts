import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PromptChatRepository } from './promptChatStorage.js'
import type { PromptChatMessageV2 } from './promptChatTypes.js'
import { containsInlineData } from './promptChatValidation.js'
import type { OriginalAsset } from '../../packages/project-context/originals.js'
import type { PrepareGenerationAction } from '../../packages/prompt-chat/actions.js'

test('opening a saved batch removes a spurious inferred package reference while keeping the explicit product shot', async t => {
  const tmp = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
  await fs.mkdir(tmp, { recursive: true })
  const rootDir = await fs.mkdtemp(path.join(tmp, 'chat-original-read-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: Date.now, id: () => 'chat01' })
  const chat = await repo.createOrReuseEmpty('board01', 'assistant')
  const asset: OriginalAsset = { path: 'Products.pptx/slides-2/image12.png', kind: 'image', bytes: 42, checksum: 'a'.repeat(64), label: 'Cup',
    source: { presentationPath: 'Products.pptx', presentationChecksum: 'b'.repeat(64), sourcePath: 'Products.pptx', sourceChecksum: 'b'.repeat(64), archiveEntry: 'ppt/media/image12.png', slideNumbers: [2] } }
  const original = { status: 'selected' as const, asset }
  const base: PrepareGenerationAction = { kind: 'prepare-generation', mediaKind: 'image', title: 'Casting portrait', prompt: 'A young woman for a yogurt brand commercial. No packaging or lettering.',
    references: [{ kind: 'image', path: asset.path, role: 'verified product original' }], original }
  await repo.appendMessages('board01', chat.id, [{ id: 'm1', role: 'assistant', status: 'done', text: '', createdAt: 1,
    originalSelection: { version: 1, status: 'selected', selected: asset, candidates: [asset], query: 'original' },
    actions: [base, { ...base, title: 'Final packshot', prompt: 'Center the original yogurt cup.', references: [{ kind: 'image', path: asset.path, role: 'Yogurt tub' }] }] }])
  const [message] = await repo.loadAll('board01', chat.id)
  const [casting, product] = message!.actions! as PrepareGenerationAction[]
  assert.deepEqual(casting?.references, [])
  assert.equal(casting?.original, undefined)
  assert.equal(product?.original?.status, 'selected')
  assert.equal(product?.references[0]?.role, 'Yogurt tub')
})

function makeMessages(count: number): PromptChatMessageV2[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m${index + 1}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text: `Сообщение ${index + 1}`,
    createdAt: index + 1,
    status: index % 2 === 0 ? undefined : 'done',
  }))
}

function messageWithSrc(src: string): PromptChatMessageV2 {
  return {
    id: 'unsafe',
    role: 'user',
    text: 'Референс',
    createdAt: 200,
    attachments: [{
      shapeId: 'shape-1',
      kind: 'image',
      label: 'Картинка',
      src,
    }],
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function removeTempDir(rootDir: string): Promise<void> {
  // Windows may briefly keep a freshly renamed JSON file open. maxRetries is
  // only honored for recursive rm and avoids a test-only ENOTEMPTY race.
  return fs.rm(rootDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 20,
  }).catch(() => {})
}

test('inline guard permits shared source objects but rejects an actual cycle', () => {
  const shared = { src: '/media/reference.png' }
  assert.equal(containsInlineData({ first: shared, second: shared }), false)
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  assert.equal(containsInlineData(cycle), true)
})

test('rejects malformed summary rows before list or empty-chat reuse', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-index-summary-'))
  t.after(() => removeTempDir(rootDir))
  const indexFile = path.join(rootDir, 'p1', 'index.json')
  await fs.mkdir(path.dirname(indexFile), { recursive: true })
  const raw = JSON.stringify({
    version: 2,
    revision: 1,
    activeConversationId: null,
    conversations: [{ id: 'c1', title: 42, createdAt: 'bad', updatedAt: null, preview: '', attention: '???' }],
    hasTrash: false,
  })
  await fs.writeFile(indexFile, raw)
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'new-chat' })
  await assert.rejects(() => repo.list('p1'), /corrupted index\.json/u)
  await assert.rejects(() => repo.createOrReuseEmpty('p1', 'gemini'), /corrupted index\.json/u)
  assert.equal(await fs.readFile(indexFile, 'utf8'), raw, 'коррумпированный индекс не переписывается')
})

test('создаёт один пустой диалог и разбивает неограниченную историю на чанки', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-'))
  t.after(() => removeTempDir(rootDir))
  const idQueue = ['c1', 'c2']
  const repo = new PromptChatRepository({
    rootDir,
    now: () => 100,
    id: () => idQueue.shift() ?? 'generated',
  })

  const first = await repo.createOrReuseEmpty('p1', 'gemini')
  const second = await repo.createOrReuseEmpty('p1', 'gemini')
  assert.equal(second.id, first.id)
  await repo.patchMeta('p1', first.id, {
    draft: {
      text: 'Не потерять этот черновик',
      attachments: [],
      selectionStart: 24,
      selectionEnd: 24,
    },
  })
  const third = await repo.createOrReuseEmpty('p1', 'gemini')
  assert.equal(third.id, 'c2')
  assert.equal((await repo.loadMeta('p1', first.id)).draft.text, 'Не потерять этот черновик')

  await repo.appendMessages('p1', first.id, makeMessages(125))
  const newest = await repo.loadPage('p1', first.id, { limit: 50 })
  assert.equal(newest.messages.length, 50)
  assert.deepEqual(newest.messages.map((message) => message.id), makeMessages(125).slice(75).map((message) => message.id))
  assert.ok(newest.before)

  const older = await repo.loadPage('p1', first.id, { limit: 50, before: newest.before! })
  assert.deepEqual(older.messages.map((message) => message.id), makeMessages(125).slice(25, 75).map((message) => message.id))

  const files = await fs.readdir(path.join(rootDir, 'p1', 'conversations', first.id, 'messages'))
  assert.deepEqual(files.filter((file) => !file.endsWith('.bak')), ['000001.json', '000002.json', '000003.json'])
})

test('отклоняет inline-data до записи и не повреждает индекс', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-safe-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')

  await assert.rejects(
    () => repo.appendMessages('p1', conversation.id, [messageWithSrc('data:image/png;base64,AAAA')]),
    /base64/,
  )
  assert.deepEqual((await repo.list('p1')).conversations.map((item) => item.id), [conversation.id])
  assert.deepEqual(await repo.loadAll('p1', conversation.id), [])
})

test('сохраняет литералы data и ;base64 в тексте, но отклоняет inline source fields', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-text-markers-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  await repo.appendMessages('p1', conversation.id, [{
    id: 'literal', role: 'user', text: 'Explain the literal data: and ;base64, tokens.', createdAt: 100,
  }])
  assert.equal((await repo.loadAll('p1', conversation.id))[0]?.text, 'Explain the literal data: and ;base64, tokens.')

  await assert.rejects(
    () => repo.appendMessages('p1', conversation.id, [{
      id: 'unsafe-source',
      role: 'user',
      text: 'Source reference',
      createdAt: 101,
      contextSources: [{
        scope: 'folder', materialId: 'file_1', title: 'brief.txt', revision: 1, checksum: 'a'.repeat(64),
        start: 0, end: 10, src: 'data:text/plain;base64,AAAA',
      } as never],
    }]),
    /base64|data:/u,
  )
})

test('сохраняет переключатель памяти доски отдельно от истории и переживает перезагрузку', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-board-memory-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  await repo.appendMessages('p1', conversation.id, [{
    id: 'm1', role: 'user', text: 'История остаётся', createdAt: 101,
  }])

  const before = await repo.list('p1')
  assert.equal(before.boardMemoryEnabled, true)
  const disabled = await repo.setBoardMemoryEnabled('p1', false)
  assert.equal(disabled.boardMemoryEnabled, false)
  assert.equal(disabled.revision, before.revision + 1)
  const repeated = await repo.setBoardMemoryEnabled('p1', false)
  assert.equal(repeated.revision, disabled.revision, 'повтор того же значения идемпотентен')

  const reloaded = new PromptChatRepository({ rootDir, now: () => 200, id: () => 'c2' })
  assert.equal((await reloaded.list('p1')).boardMemoryEnabled, false)
  assert.equal((await reloaded.loadAll('p1', conversation.id)).length, 1)
  const enabled = await reloaded.setBoardMemoryEnabled('p1', true)
  assert.equal(enabled.boardMemoryEnabled, true)

  const indexFile = path.join(rootDir, 'p1', 'index.json')
  const legacyIndex = JSON.parse(await fs.readFile(indexFile, 'utf8')) as Record<string, unknown>
  delete legacyIndex.boardMemoryEnabled
  await fs.writeFile(indexFile, JSON.stringify(legacyIndex))
  const legacyReload = new PromptChatRepository({ rootDir, now: () => 300, id: () => 'c3' })
  assert.equal((await legacyReload.list('p1')).boardMemoryEnabled, true, 'старый index означает включённое состояние')
})

test('обновляет метаданные и заменяет только нужное сообщение', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-meta-'))
  t.after(() => removeTempDir(rootDir))
  let now = 100
  const repo = new PromptChatRepository({ rootDir, now: () => now, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  await repo.appendMessages('p1', conversation.id, makeMessages(3))

  now = 200
  const patched = await repo.patchMeta('p1', conversation.id, {
    title: 'Кампания',
    selectedModelId: 'claude',
  })
  assert.equal(patched.title, 'Кампания')
  assert.equal(patched.selectedModelId, 'claude')
  assert.equal(patched.updatedAt, 200)

  await repo.replaceMessage('p1', conversation.id, {
    ...makeMessages(3)[2],
    role: 'assistant',
    status: 'done',
    text: 'Готовый ответ',
    reply: 'Готовый ответ',
  })
  assert.equal((await repo.loadAll('p1', conversation.id))[2].reply, 'Готовый ответ')
  assert.equal((await repo.list('p1')).conversations[0].preview, 'Готовый ответ')
  assert.equal((await repo.list('p1')).conversations[0].attention, 'unread')

  const activated = await repo.activate('p1', conversation.id)
  assert.equal(activated.lastReadAssistantMessageId, 'm3')
  assert.equal((await repo.list('p1')).activeConversationId, conversation.id)
  assert.equal((await repo.list('p1')).conversations[0].attention, 'idle')
})

test('перемещает диалог в корзину, восстанавливает и удаляет окончательно', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-trash-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')

  await repo.moveToTrash('p1', conversation.id)
  assert.deepEqual((await repo.list('p1')).conversations, [])
  assert.equal(await exists(path.join(rootDir, 'p1', 'trash', conversation.id, 'meta.json')), true)

  await repo.restore('p1', conversation.id)
  assert.equal((await repo.list('p1')).conversations[0].id, conversation.id)

  await repo.moveToTrash('p1', conversation.id)
  await repo.permanentDelete('p1', conversation.id)
  assert.equal(await exists(path.join(rootDir, 'p1', 'trash', conversation.id)), false)
})

test('keeps a conversation active when moving it to trash cannot commit its index', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-trash-rollback-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  const realRename = fs.rename
  const renameMock = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    const [source, destination] = args
    const indexFile = path.join(rootDir, 'p1', 'index.json')
    if (
      typeof source === 'string'
      && typeof destination === 'string'
      && destination === indexFile
      && source.startsWith(`${indexFile}.`)
      && source.endsWith('.tmp')
    ) {
      throw new Error('simulated chat index write failure')
    }
    return realRename(...args)
  })

  await assert.rejects(
    () => repo.moveToTrash('p1', conversation.id),
    /simulated chat index write failure/,
  )
  renameMock.mock.restore()
  assert.equal(await exists(path.join(rootDir, 'p1', 'conversations', conversation.id, 'meta.json')), true)
  assert.equal(await exists(path.join(rootDir, 'p1', 'trash', conversation.id)), false)
})

test('keeps a conversation in trash when restoring it cannot commit its index', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-v2-restore-rollback-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')
  await repo.moveToTrash('p1', conversation.id)
  const realRename = fs.rename
  const renameMock = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    const [source, destination] = args
    const indexFile = path.join(rootDir, 'p1', 'index.json')
    if (
      typeof source === 'string'
      && typeof destination === 'string'
      && destination === indexFile
      && source.startsWith(`${indexFile}.`)
      && source.endsWith('.tmp')
    ) {
      throw new Error('simulated chat restore index write failure')
    }
    return realRename(...args)
  })

  await assert.rejects(
    () => repo.restore('p1', conversation.id),
    /simulated chat restore index write failure/,
  )
  renameMock.mock.restore()
  assert.equal(await exists(path.join(rootDir, 'p1', 'trash', conversation.id, 'meta.json')), true)
  assert.equal(await exists(path.join(rootDir, 'p1', 'conversations', conversation.id)), false)
})

test('ассет с полки сохраняется в черновике: shapeId вида «asset:3» валиден', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-asset-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')

  // раньше двоеточие не проходило ID_RE и любой ассет ронял сохранение
  // черновика ошибкой «prompt-chat: неверный черновик»
  await repo.patchMeta('p1', conversation.id, {
    draft: {
      text: 'по этому ассету',
      attachments: [
        { shapeId: 'asset:3', kind: 'image', label: 'лого.png', src: '/media/logo.png' },
      ],
      selectionStart: 0,
      selectionEnd: 0,
    },
  })

  const meta = await repo.loadMeta('p1', conversation.id)
  assert.equal(meta.draft.attachments.length, 1)
  assert.equal(meta.draft.attachments[0].shapeId, 'asset:3')
})

test('черновик по-прежнему отвергает мусорный shapeId и не-media src', async (t) => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-chat-asset-bad-'))
  t.after(() => removeTempDir(rootDir))
  const repo = new PromptChatRepository({ rootDir, now: () => 100, id: () => 'c1' })
  const conversation = await repo.createOrReuseEmpty('p1', 'gemini')

  const draft = (attachment: unknown) => ({
    text: '', attachments: [attachment], selectionStart: 0, selectionEnd: 0,
  })

  await assert.rejects(
    () => repo.patchMeta('p1', conversation.id, {
      draft: draft({ shapeId: '../../etc', kind: 'image', label: 'x' }),
    } as never),
    /invalid draft/,
  )
  await assert.rejects(
    () => repo.patchMeta('p1', conversation.id, {
      draft: draft({ shapeId: 'asset:1', kind: 'image', label: 'x', src: 'https://чужой/файл.png' }),
    } as never),
    /invalid draft/,
  )
})



test('native import normalizes Cloud draft media and repairs only this legacy shape without losing active jobs',async t=>{
  const {fileURLToPath}=await import('node:url')
  const owner=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../artifacts/.tmp');await fs.mkdir(owner,{recursive:true})
  const rootDir=await fs.mkdtemp(path.join(owner,'native-import-'))
  t.after(async()=>{assert.ok(path.resolve(rootDir).startsWith(owner+path.sep));await removeTempDir(rootDir)})
  const repo=new PromptChatRepository({rootDir,id:()=>crypto.randomUUID(),now:Date.now})
  const meta={version:2 as const,revision:1,id:'chat01',projectId:'board01',title:'Native',selectedModelId:'gemini',createdAt:1,updatedAt:1,draft:{text:'Edit',attachments:[{shapeId:'shape01',assetId:'ast_01',kind:'image' as const,label:'Image',src:'/api/cloud-assets/assets/ast_01'}],selectionStart:0,selectionEnd:0},activeJobIds:[]}
  await repo.seedConversation(meta,[])
  assert.equal((await repo.loadMeta('board01','chat01')).draft.attachments[0]!.src,undefined)
  const file=path.join(rootDir,'board01/conversations/chat01/meta.json')
  const legacy={...meta,activeJobIds:['paid-request-one']};await fs.writeFile(file,JSON.stringify(legacy))
  await repo.seedConversation(meta,[])
  const repaired=await repo.loadMeta('board01','chat01');assert.deepEqual(repaired.activeJobIds,legacy.activeJobIds);assert.equal(repaired.draft.text,'Edit');assert.equal(repaired.draft.attachments[0]!.assetId,'ast_01')
  const unsafe={...legacy,draft:{...legacy.draft,attachments:[{...legacy.draft.attachments[0]!,src:'https://untrusted.invalid/image.png'}]}}
  const raw=JSON.stringify(unsafe);await fs.writeFile(file,raw)
  await assert.rejects(repo.seedConversation(meta,[]),/corrupted meta/);assert.equal(await fs.readFile(file,'utf8'),raw)
})
