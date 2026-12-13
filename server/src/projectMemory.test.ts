import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { serverRootDir } from './config.js'
import { ProjectWorkspaceRepository, projectWorkspace } from './projectWorkspace.js'
import { estimatePromptChatTurn, finalizePromptChatJob } from './promptChatDelivery.js'
import { CHAT_PREPARATION } from './promptChatPreparation.js'
import type { PromptChatRepository } from './promptChatStorage.js'
import type { Job } from './jobs.js'
import { rememberProjectTurn } from './projectMemory.js'
import { buildProjectContext } from '../../packages/project-context/retrieval.js'
import { memoryUpdates, mergeProjectMemory, projectMemoryExcerpt, PROJECT_MEMORY_SEED } from '../../packages/project-memory/contract.js'
import { FolderProjectExporter } from './workspaceFolderSources.js'

const quote = 'Ролик должен быть вертикальным 9:16'
const update = { kind: 'requirement' as const, key: 'video.aspect', text: 'Вертикальный ролик 9:16', quote }
const response = JSON.stringify({ reply: 'Учту.', prompts: [], memoryUpdates: [update] })
const provenance = { id: (index: number) => `fact_${'a'.repeat(23)}${index}`, author: 'Member', at: 1, source: 'turn1', allowedReplacements: new Set<string>() }

const shortRequirements = [
  { kind: 'requirement' as const, key: 'video.aspect', text: 'Ролик вертикальный.', quote: 'Ролик вертикальный' },
  { kind: 'requirement' as const, key: 'video.duration', text: '15 секунд.', quote: '15 секунд' },
  { kind: 'requirement' as const, key: 'visual.background', text: 'Фон синий.', quote: 'фон синий' },
]
const shortMessage = 'Ролик вертикальный, 15 секунд, фон синий'
const shortResponse = JSON.stringify({ reply: 'Учту все три требования.', memoryUpdates: shortRequirements })

test('all short requirements from one message survive memory validation', () => {
  assert.deepEqual(memoryUpdates(shortResponse, shortMessage), shortRequirements)
  const resolution = { kind: 'requirement', key: 'video.resolution', text: '4K', quote: '4K' }
  assert.deepEqual(memoryUpdates(JSON.stringify({ memoryUpdates: [resolution] }), 'Разрешение 4K'), [resolution])
})

test('short requirements persist, export to the folder and reach an empty new chat', async t => {
  const parent = path.resolve(serverRootDir, '../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'short-project-memory-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }))
  const repository = new ProjectWorkspaceRepository({ dataRoot: root })
  await rememberProjectTurn({ projectId: 'board01', conversationId: 'chat01', requestMessageId: 'msg01', userText: shortMessage, response: shortResponse, at: 1, sources: [] }, repository)
  const manifest = await repository.get('board01')
  const material = manifest.materials[0]
  assert.equal(material.revision, 2)
  for (const item of shortRequirements) assert.ok(material.text.includes(item.text), item.key)
  const newChat = {
    loadAll: async (_projectId: string, conversationId: string) => { assert.equal(conversationId, 'brand-new-chat'); return [] },
    loadContext: async () => null,
  } as unknown as PromptChatRepository
  const estimate = await estimatePromptChatTurn(newChat, 'board01', 'brand-new-chat', 'gemini', 'Напомни требования к ролику', [], true, async () => null, {
    enabled: true, projectMemoryEnabled: true, profileLoader: async () => null,
    projectLoader: async () => buildProjectContext(await repository.get('board01'), 'Напомни требования к ролику'),
  })
  for (const item of shortRequirements) assert.ok(estimate[CHAT_PREPARATION]!.prompt.includes(item.text), item.key)
  assert.equal(estimate.contextSources?.[0].materialId, material.id)
  const folder = path.join(root, 'folder'); await fs.mkdir(folder)
  const exporter = new FolderProjectExporter({ loadBoard: async () => null, loadChats: async () => [], resolveMedia: async () => '', mediaRoot: root, projectMemory: async () => material.text })
  await exporter.sync('board01', folder)
  assert.equal(await fs.readFile(path.join(folder, 'CanAI/Memory/project-memory.md'), 'utf8'), material.text)
})

test('completion requires frozen opt-in and current board preference; saving failure is visible while the paid reply stays done', async t => {
  let writes=0,enabled=true
  t.mock.method(projectWorkspace,'create',async()=>{writes++;throw new Error('simulated disk failure')})
  const saved:Array<{status:string;projectMemoryFailed?:boolean}>=[]
  const repository={
    findMessage:async (_p:string,_c:string,id:string)=>id==='user'?{id,role:'user',text:quote,createdAt:1}:{id,role:'assistant',text:'',createdAt:2},
    loadMeta:async()=>({title:'Test',activeJobIds:[]}),
    getBoardMemoryEnabled:async()=>enabled,
    replaceMessage:async (_p:string,_c:string,message:{status:string;projectMemoryFailed?:boolean})=>{saved.push(structuredClone(message))},
  } as unknown as PromptChatRepository
  const job={id:'job01',model:'gemini',status:'done',result:{text:response},target:{kind:'prompt-chat',projectId:'board01',conversationId:'chat01',requestMessageId:'user',responseMessageId:'assistant',boardMemoryEnabled:true,preparation:{version:1,prompt:'prepared',refs:[],modelId:'gemini',estimatedInputTokens:1,sources:[],contextHash:'hash'}}} as unknown as Job
  await finalizePromptChatJob(repository,job);assert.equal(writes,0)
  if(job.target?.kind!=='prompt-chat'||!job.target.preparation)throw Error('fixture')
  job.target.preparation.projectMemoryEnabled=true
  enabled=false;await finalizePromptChatJob(repository,job);assert.equal(writes,0)
  enabled=true;await finalizePromptChatJob(repository,job);assert.equal(writes,1)
  assert.equal(saved.at(-1)?.status,'done');assert.equal(saved.at(-1)?.projectMemoryFailed,true)
})

test('memory proposals require strict JSON and exact evidence from the current direct human message', () => {
  assert.deepEqual(memoryUpdates(response, quote), [update])
  for (const text of ['Давай обсудим.', `> ${quote}`, `\`\`\`\n${quote}\n\`\`\``, `Обычный вопрос\n\nText references:\n${quote}`, `Не запоминай: ${quote}`, `Don't share this: ${quote}`]) assert.deepEqual(memoryUpdates(response, text), [])
  assert.deepEqual(memoryUpdates('Here is JSON: '+response, quote), [])
  assert.deepEqual(memoryUpdates(JSON.stringify({ memoryUpdates: [{...update, text: 'password: confidential-secret'}] }), quote), [])
  assert.deepEqual(memoryUpdates(JSON.stringify({ memoryUpdates: [{...update, kind: 'execute'}] }), quote), [])
  for (const shortQuote of ['', '   ', 'Да.', 'OK', 'Спасибо!']) {
    assert.deepEqual(memoryUpdates(JSON.stringify({ memoryUpdates: [{ ...update, quote: shortQuote }] }), shortQuote), [])
  }
  assert.deepEqual(memoryUpdates(JSON.stringify({ memoryUpdates: [{ ...update, text: '   ' }] }), quote), [])
  assert.deepEqual(memoryUpdates(shortResponse, `Не запоминай: ${shortMessage}`), [])
  assert.deepEqual(memoryUpdates(shortResponse, `> ${shortMessage}`), [])
  assert.deepEqual(memoryUpdates(shortResponse, `Вопрос\n\nText references:\n${shortMessage}`), [])
  assert.deepEqual(memoryUpdates(shortResponse, 'Ролик вертикальный'), [shortRequirements[0]])
})

test('curated memory is concise, deduplicates and permits only source-visible corrections without resurrecting an old turn', () => {
  const first = mergeProjectMemory(PROJECT_MEMORY_SEED, [update], provenance)
  assert.match(first, /## Requirements/)
  assert.equal(mergeProjectMemory(first, [update], provenance), first)
  const correction = { ...update, text: 'Горизонтальный ролик 16:9', quote: 'Теперь ролик горизонтальный 16:9', replaces: provenance.id(0) }
  const secondProvenance = { ...provenance, id: (index: number) => `fact_${'b'.repeat(23)}${index}`, source: 'turn2' }
  assert.match(projectMemoryExcerpt(mergeProjectMemory(first, [correction], secondProvenance)), /Вертикальный/)
  const second = mergeProjectMemory(first, [correction], { ...secondProvenance, allowedReplacements: new Set([provenance.id(0)]) })
  assert.doesNotMatch(projectMemoryExcerpt(second), /Вертикальный/)
  assert.match(second, /Горизонтальный/)
  assert.equal(mergeProjectMemory(second, [update], provenance), second)
  assert.throws(() => mergeProjectMemory(first.replace('Вертикальный', 'My manual edit'), [update], secondProvenance), /edited manually/)
})

test('local memory persists versioned project facts, includes them in retrieval, exports to the folder and preserves edits', async t => {
  const parent = path.resolve(serverRootDir, '../artifacts/.tmp')
  await fs.mkdir(parent, {recursive:true})
  const root = await fs.mkdtemp(path.join(parent, 'curated-memory-'))
  t.after(() => fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:25}))
  const repository = new ProjectWorkspaceRepository({dataRoot:root})
  const input = { projectId:'board01', conversationId:'chat01', requestMessageId:'msg01', userText:quote, response, at:1, sources:[] }
  await Promise.all([rememberProjectTurn(input,repository), rememberProjectTurn(input,repository)])
  const manifest = await repository.get('board01')
  assert.equal(manifest.materials.length,1)
  const material = manifest.materials[0]
  assert.equal(material.revision,2)
  assert.equal((await repository.versions('board01',material.id)).length,2)
  assert.equal((await repository.get('board02')).materials.length,0)
  const context = buildProjectContext(manifest,'Какой формат?')
  assert.equal(context.sources[0].materialId,material.id)
  assert.match(context.text,/Вертикальный/)
  assert.doesNotMatch(context.text,/CANAI_PROJECT_MEMORY_STATE/)
  for (const source of context.sources) assert.ok(material.text.slice(source.start,source.end).length > 0)
  const folder = path.join(root,'folder'); await fs.mkdir(folder)
  const exporter = new FolderProjectExporter({loadBoard:async()=>null,loadChats:async()=>[],resolveMedia:async()=>'',mediaRoot:root,projectMemory:async()=>material.text})
  await exporter.sync('board01',folder)
  assert.equal(await fs.readFile(path.join(folder,'CanAI/Memory/project-memory.md'),'utf8'),material.text)
  await fs.writeFile(path.join(folder,'CanAI/Memory/project-memory.md'),'My manual notes')
  await exporter.sync('board01',folder)
  assert.equal(await fs.readFile(path.join(folder,'CanAI/Memory/project-memory.md'),'utf8'),'My manual notes')
  await repository.patch('board01',material.id,{requestId:'archive01',expectedRevision:2,patch:{state:'archived'}})
  await rememberProjectTurn({...input,requestMessageId:'msg02'},repository)
  assert.equal((await repository.get('board01')).materials[0].revision,3)
})
