import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

test('local media review persists child jobs, single-flights duplicate execution and resumes completed analysis', async t => {
  const parent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'media-runner-'))
  process.env.CANAI_DATA_DIR = root
  process.env.CANAI_ENV_FILE = path.join(root, 'missing.env')
  process.env.CANAI_MOCK = '1'
  const [{ jobs }, runner, { createProject }, { promptChatRepository: repo }, { planMediaReview }, { CATALOG }] = await Promise.all([
    import('./jobs.js'), import('./runner.js'), import('./projects.js'), import('./promptChatDelivery.js'),
    import('../../packages/project-context/media.js'), import('./catalog.js'),
  ])
  t.after(async () => { for (const job of jobs.all()) jobs.remove(job.id); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const board = await createProject('Media review test')
  const meta = await repo.createOrReuseEmpty(board.id, 'chatgpt')
  await repo.appendMessages(board.id, meta.id, [
    { id: 'user01', role: 'user', text: 'Compare project files', createdAt: 1 },
    { id: 'assistant01', role: 'assistant', text: '', status: 'queued', createdAt: 2 },
  ])
  const { snapshotFolderMedia } = await import('./privateFolderMedia.js')
  const { createHash } = await import('node:crypto')
  const documentText = 'PRIVATE BRIEF ' + 'x'.repeat(32000) + ' TAIL_BLUE_BACKGROUND'
  const documentBytes = Buffer.from(documentText)
  const documentRef = await snapshotFolderMedia(documentBytes, 'text/plain')
  const review = planMediaReview([
    { path: 'brief.txt', kind: 'text', checksum: createHash('sha256').update(documentBytes).digest('hex'), bytes: documentBytes.length, textLength: documentText.length, ref: documentRef },
    ...Array.from({ length: 65 }, (_, i) => ({ path: `image-${i}.png`, kind: 'image' as const, checksum: 'a'.repeat(64), bytes: 10, ref: `private-folder-media:${'b'.repeat(64)}` })),
    { path: 'clip.mp4', kind: 'video', checksum: 'c'.repeat(64), bytes: 20, ref: `private-folder-media:${'d'.repeat(64)}` },
  ], 'chatgpt', CATALOG)!
  const job = jobs.create('text', 'Compare project files', [], 'chatgpt', {}, { kind: 'prompt-chat', projectId: board.id,
    conversationId: meta.id, requestMessageId: 'user01', responseMessageId: 'assistant01', requestId: 'request01', boardMemoryEnabled: false,
    preparation: { version: 1, prompt: 'Compare project files', refs: [], modelId: 'chatgpt', estimatedInputTokens: 10, sources: [], contextHash: 'test', mediaReview: review } })
  job.generationRoute = 'mock'
  const first = runner.runJob(job)
  assert.equal(runner.runJob(job), first)
  await first
  assert.equal(job.status, 'done', job.error)
  assert.equal(job.mediaReviewJobs?.length, review.batches.length)
  const children = job.mediaReviewJobs!.map(id => jobs.get(id)!)
  assert.deepEqual(children.map(child => [child.model, child.internal, child.status]), review.batches.map(batch => [batch.modelId, true, 'done']))
  assert.match(children[2]!.prompt, /TAIL_BLUE_BACKGROUND/)
  assert.deepEqual(children[0]!.refs, [])
  assert.doesNotMatch(children[1]!.prompt, /previousDigest/, 'a file report must not depend on its neighbours, or it could not be reused alone')
  assert.match(children[1]!.prompt, /FILE <attachment number>/)
  const count = jobs.all().length
  job.status = 'queued'; job.result = undefined // restart before final answer; preserve already paid reports
  await runner.runJob(job)
  assert.equal(job.status, 'done', job.error)
  assert.equal(jobs.all().length, count, 'completed analysis must be reused')
  const disk = JSON.parse(await fs.readFile(path.join(root, 'jobs.json'), 'utf8')) as { jobs: Array<{ id: string; mediaReviewJobs?: string[] }> }
  assert.deepEqual(disk.jobs.find(item => item.id === job.id)?.mediaReviewJobs, job.mediaReviewJobs)
})


test('local media review continues past a content-blocked clip when other batches succeed, and rejects when only one blocked batch exists', async t => {
  const parent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
  await fs.mkdir(parent, { recursive: true })
  const root = await fs.mkdtemp(path.join(parent, 'media-runner-blocked-'))
  process.env.CANAI_DATA_DIR = root
  process.env.CANAI_ENV_FILE = path.join(root, 'missing.env')
  process.env.CANAI_MOCK = '1'
  const [{ jobs }, runner, { createProject }, { promptChatRepository: repo }, { planMediaReview }, { CATALOG }] = await Promise.all([
    import('./jobs.js'), import('./runner.js'), import('./projects.js'), import('./promptChatDelivery.js'),
    import('../../packages/project-context/media.js'), import('./catalog.js'),
  ])
  t.after(async () => { for (const job of jobs.all()) jobs.remove(job.id); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })
  const board = await createProject('Media review blocked test')
  const meta = await repo.createOrReuseEmpty(board.id, 'chatgpt')
  await repo.appendMessages(board.id, meta.id, [
    { id: 'user02', role: 'user', text: 'Compare', createdAt: 1 },
    { id: 'assistant02', role: 'assistant', text: '', status: 'queued', createdAt: 2 },
  ])
  const review = planMediaReview([
    { path: 'image-0.png', kind: 'image', checksum: 'a'.repeat(64), bytes: 10, ref: `private-folder-media:${'b'.repeat(64)}` },
    { path: 'blocked.mp4', kind: 'video', checksum: 'c'.repeat(64), bytes: 20, ref: `private-folder-media:${'d'.repeat(64)}` },
  ], 'chatgpt', CATALOG)!
  const job = jobs.create('text', 'Compare', [], 'chatgpt', {}, { kind: 'prompt-chat', projectId: board.id,
    conversationId: meta.id, requestMessageId: 'user02', responseMessageId: 'assistant02', requestId: 'request02', boardMemoryEnabled: false,
    preparation: {
      version: 1, prompt: 'Compare', refs: [], modelId: 'chatgpt', estimatedInputTokens: 10,
      sources: [
        { scope: 'folder', materialId: 'f1', title: 'image-0.png', checksum: 'a'.repeat(64), revision: 1, start: 0, end: 10, excerpt: 'Native image file prepared for separate analysis (10 bytes).' },
        { scope: 'folder', materialId: 'f2', title: 'blocked.mp4', checksum: 'c'.repeat(64), revision: 1, start: 0, end: 10, excerpt: 'Native video file prepared for separate analysis (20 bytes).' },
      ],
      contextHash: 'test', mediaReview: review,
    } })
  const blockedChild = jobs.create('text', 'blocked batch', [{ kind: 'video', src: `private-folder-media:${'d'.repeat(64)}` }], 'gemini', {}, undefined, true)
  blockedChild.status = 'error'
  blockedChild.error = 'Blocked by Google'
  blockedChild.mediaReviewParent = job.id
  const okChild = jobs.create('text', 'ok batch', [{ kind: 'image', src: `private-folder-media:${'b'.repeat(64)}` }], 'chatgpt', {}, undefined, true)
  okChild.status = 'done'
  okChild.result = { text: 'FILE 1\nOK_IMAGE' }
  okChild.mediaReviewParent = job.id
  job.mediaReviewJobs = [okChild.id, blockedChild.id]
  job.generationRoute = 'mock'
  await runner.runJob(job)
  assert.equal(job.status, 'done', job.error)
  const finalSources = (job.target?.kind === 'prompt-chat' ? job.target.preparation?.sources : undefined) ?? []
  assert.match(finalSources.find(s => s.title === 'image-0.png')?.excerpt ?? '', /^File report: chatgpt\nOK_IMAGE/)
  assert.equal(finalSources.find(s => s.title === 'blocked.mp4')?.excerpt, 'Not analyzed: provider blocked this file (Blocked by Google).')

  const singleReview = planMediaReview([
    { path: 'only-blocked.mp4', kind: 'video', checksum: 'e'.repeat(64), bytes: 20, ref: `private-folder-media:${'f'.repeat(64)}` },
  ], 'gemini', CATALOG)!
  const singleJob = jobs.create('text', 'Single', [], 'gemini', {}, { kind: 'prompt-chat', projectId: board.id,
    conversationId: meta.id, requestMessageId: 'user02', responseMessageId: 'assistant02', requestId: 'request03', boardMemoryEnabled: false,
    preparation: { version: 1, prompt: 'Single', refs: [], modelId: 'gemini', estimatedInputTokens: 10, sources: [], contextHash: 'test2', mediaReview: singleReview } })
  const onlyChild = jobs.create('text', 'only blocked', [{ kind: 'video', src: `private-folder-media:${'f'.repeat(64)}` }], 'gemini', {}, undefined, true)
  onlyChild.status = 'error'
  onlyChild.error = 'Blocked by Google'
  onlyChild.mediaReviewParent = singleJob.id
  singleJob.mediaReviewJobs = [onlyChild.id]
  singleJob.generationRoute = 'mock'
  await runner.runJob(singleJob)
  assert.equal(singleJob.status, 'error')
  assert.equal(singleJob.error, 'Blocked by Google')
})
