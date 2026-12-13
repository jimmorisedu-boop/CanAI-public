import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test, { after } from 'node:test'
import express from 'express'
import type { AddressInfo } from 'node:net'
import { attachFolderActionRoutes } from './folderActionRoutes.js'
import {
  downloadExternalLinksToFolder,
  parseContentDispositionFilename,
  parseEmbeddedGoogleDriveFolderEntries,
  sanitizeDownloadFilename,
} from './folderExternalLinks.js'
import type { ResolvedExternalLink } from './projectFolderPresentation.js'
import { ProjectWorkspaceRepository } from './projectWorkspace.js'
import type { SafeRemoteResponse } from './safeRemote.js'
import { WorkspaceFolderService } from './workspaceFolder.js'

const tempParent = path.resolve(import.meta.dirname, '../../artifacts/.tmp')
await fs.mkdir(tempParent, { recursive: true })
const tempRoot = await fs.mkdtemp(path.join(tempParent, 'external-links-'))
after(() => fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5 }))

function binaryResponse(bytes: Uint8Array | string, headers: Record<string, string>, status = 200): Response {
  return new Response(typeof bytes === 'string' ? bytes : Buffer.from(bytes), { status, headers })
}

test('filename parser recovers RFC 5987 UTF-8 and Google Drive latin1-encoded Cyrillic filenames', () => {
  assert.equal(
    parseContentDispositionFilename("attachment; filename=\"Q4'25 10\u00d0\u00b3 \u00d0\u00b1\u00d0\u00b5\u00d0\u00bb\u00d0\u00ba\u00d0\u00b0_15sec.mov\""),
    "Q4'25 10г белка_15sec.mov",
  )
  assert.equal(
    parseContentDispositionFilename("attachment; filename=\"fallback.pptx\"; filename*=UTF-8''%D0%9F%D1%8D%D0%BA%D1%88%D0%BE%D1%82%D1%8B.pptx"),
    'Пэкшоты.pptx',
  )
})

test('sanitizeDownloadFilename rejects executables, HTML pages, and unsafe path chars', () => {
  assert.equal(sanitizeDownloadFilename('hero/shot?.png', 'fallback', 'image/png'), 'hero shot.png')
  assert.throws(() => sanitizeDownloadFilename('payload.exe', 'fallback', 'application/octet-stream'), /unsafe/)
  assert.throws(() => sanitizeDownloadFilename('script.ps1', 'fallback', 'text/plain'), /unsafe/)
  assert.throws(() => sanitizeDownloadFilename('photo.jpg', 'fallback', 'text/html; charset=utf-8'), /web page/)
})

test('parseEmbeddedGoogleDriveFolderEntries extracts file IDs and titles cleanly', () => {
  const html = `
    <a href="https://drive.google.com/file/d/1mLh8UVR76FHBoqxdBiFZrY8AVkl1i0hY/view?usp=sharing">
      <div class="flip-entry-title">Демо_Капсулы.png</div>
    </a>
    <a href="https://drive.google.com/file/d/1o5r0m0tjVHPCYHomXqWRVuOHqYufXhDP/view?usp=sharing">
      <div class="flip-entry-title">Кухня &amp; стол.jpg</div>
    </a>`
  assert.deepEqual(parseEmbeddedGoogleDriveFolderEntries(html), [
    { id: '1mLh8UVR76FHBoqxdBiFZrY8AVkl1i0hY', name: 'Демо_Капсулы.png' },
    { id: '1o5r0m0tjVHPCYHomXqWRVuOHqYufXhDP', name: 'Кухня & стол.jpg' },
  ])
})

test('downloadExternalLinksToFolder supports Google Drive file confirm form, folder listing, Yandex Disk, deduplication, and rejects auth/symlinks', async () => {
  const folder = path.join(tempRoot, 'board-folder')
  await fs.mkdir(folder, { recursive: true })

  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const movBytes = Buffer.from('000000186674797071742020', 'hex')
  const pptxBytes = Buffer.from('504b0304testpptx', 'utf8')

  const links: ResolvedExternalLink[] = [
    {
      id: 'link_1111111111111111',
      url: 'http://drive.google.com/file/d/1FILECONFIRM123456/view',
      label: 'Hero_clip.mov',
      host: 'drive.google.com',
      sourcePath: 'Brief.pptx',
      slide: 3,
    },
    {
      id: 'link_2222222222222222',
      url: 'https://drive.google.com/drive/folders/1FOLDERID123456789?usp=sharing',
      label: 'Картинки отдельно',
      host: 'drive.google.com',
      sourcePath: 'Brief.pptx',
      slide: 2,
    },
    {
      id: 'link_3333333333333333',
      url: 'https://docs.yandex.ru/docs/view?url=ya-disk-public%3A%2F%2FabcKey123%3A%2FPackshots.pptx&name=Packshots.pptx',
      label: 'Пэкшоты от клиента',
      host: 'docs.yandex.ru',
      sourcePath: 'Brief.pptx',
      slide: 2,
    },
    {
      id: 'link_4444444444444444',
      url: 'https://drive.google.com/file/d/1PRIVATEAUTH123456/view',
      label: 'Secret.mp4',
      host: 'drive.google.com',
      sourcePath: 'Brief.pptx',
      slide: 4,
    },
  ]

  let movContent = movBytes
  const openRemote = async (raw: string | URL): Promise<SafeRemoteResponse> => {
    const url = String(raw)
    if (url === 'https://drive.usercontent.google.com/download?id=1FILECONFIRM123456&export=download&confirm=t') {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(
          '<form id="download-form" action="https://drive.usercontent.google.com/download"><input type="hidden" name="id" value="1FILECONFIRM123456"><input type="hidden" name="confirm" value="ok"><input type="hidden" name="uuid" value="u1"></form>',
          { 'content-type': 'text/html; charset=utf-8' },
        ),
      }
    }
    if (url.startsWith('https://drive.usercontent.google.com/download?') && url.includes('confirm=ok')) {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(movContent, {
          'content-type': 'application/octet-stream',
          'content-disposition': "attachment; filename=\"Q4'25 10\u00d0\u00b3 \u00d0\u00b1\u00d0\u00b5\u00d0\u00bb\u00d0\u00ba\u00d0\u00b0_15sec.mov\"",
        }),
      }
    }
    if (url === 'https://drive.google.com/embeddedfolderview?id=1FOLDERID123456789#list') {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(
          '<a href="https://drive.google.com/file/d/1IMGONE1234567890/view"><div class="flip-entry-title">Сцена 1.png</div></a>',
          { 'content-type': 'text/html; charset=utf-8' },
        ),
      }
    }
    if (url.includes('id=1IMGONE1234567890')) {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(pngBytes, { 'content-type': 'image/png', 'content-disposition': "attachment; filename=\"scene-1.png\"; filename*=UTF-8''%D0%A1%D1%86%D0%B5%D0%BD%D0%B0%201.png" }),
      }
    }
    if (url.startsWith('https://cloud-api.yandex.net/v1/disk/public/resources/download')) {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(JSON.stringify({ href: 'https://downloader.disk.yandex.ru/file/Packshots.pptx' }), { 'content-type': 'application/json' }),
      }
    }
    if (url === 'https://downloader.disk.yandex.ru/file/Packshots.pptx') {
      return {
        finalUrl: new URL(url),
        response: binaryResponse(pptxBytes, {
          'content-type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          'content-disposition': 'attachment; filename="Packshots.pptx"',
        }),
      }
    }
    if (url.includes('id=1PRIVATEAUTH123456')) {
      return {
        finalUrl: new URL('https://accounts.google.com/ServiceLogin'),
        response: binaryResponse('<html>Sign in</html>', { 'content-type': 'text/html; charset=utf-8' }),
      }
    }
    throw new Error(`Unexpected URL ${url}`)
  }

  const first = await downloadExternalLinksToFolder({ folderRoot: folder, links, deps: { openRemote } })
  assert.equal(first[0]!.status, 'downloaded')
  assert.deepEqual(first[0]!.savedFiles, ["CanAI/External/Q4'25 10г белка_15sec.mov"])
  assert.equal(first[1]!.status, 'downloaded')
  assert.deepEqual(first[1]!.savedFiles, ['CanAI/External/Картинки отдельно/Сцена 1.png'])
  assert.equal(first[2]!.status, 'downloaded')
  assert.deepEqual(first[2]!.savedFiles, ['CanAI/External/Packshots.pptx'])
  assert.equal(first[3]!.status, 'error')
  assert.match(first[3]!.error!, /requires sign-in/)

  // Identical second download skips existing identical file; changed content writes (2).
  movContent = Buffer.from('0000001866747970-changed', 'utf8')
  const second = await downloadExternalLinksToFolder({ folderRoot: folder, links: [links[0]!, links[2]!], deps: { openRemote } })
  assert.equal(second[0]!.status, 'downloaded')
  assert.deepEqual(second[0]!.savedFiles, ["CanAI/External/Q4'25 10г белка_15sec (2).mov"])
  assert.equal(second[1]!.status, 'skipped')
  assert.deepEqual(second[1]!.skippedFiles, ['CanAI/External/Packshots.pptx'])
})

test('downloadExternalLinksToFolder rejects symlinked CanAI or External directory', async () => {
  const folder = path.join(tempRoot, 'symlink-folder')
  const outside = path.join(tempRoot, 'outside-target')
  await fs.mkdir(path.join(folder, 'CanAI'), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  try {
    await fs.symlink(outside, path.join(folder, 'CanAI', 'External'), 'junction')
  } catch {
    return
  }
  await assert.rejects(
    downloadExternalLinksToFolder({
      folderRoot: folder,
      links: [{ id: 'link_9999999999999999', url: 'https://example.com/a.png', label: 'a.png', host: 'example.com', sourcePath: 'a.md' }],
    }),
    /Symlinks are not allowed/,
  )
  const rootSymlinkFolder = path.join(tempRoot, 'symlink-canai-folder')
  await fs.mkdir(rootSymlinkFolder, { recursive: true })
  await fs.symlink(outside, path.join(rootSymlinkFolder, 'CanAI'), 'junction')
  await assert.rejects(
    downloadExternalLinksToFolder({
      folderRoot: rootSymlinkFolder,
      links: [{ id: 'link_9999999999999999', url: 'https://example.com/a.png', label: 'a.png', host: 'example.com', sourcePath: 'a.md' }],
    }),
    /Symlinks are not allowed/,
  )
})

test('folderActionRoutes validates linkIds and forwards valid requests to downloadExternalLinks', async t => {
  const app = express()
  app.use(express.json())
  let receivedIds: string[] = []
  const fakeService = {
    async downloadExternalLinks(_id: string, linkIds: readonly string[]) {
      receivedIds = [...linkIds]
      return { ok: true, savedDir: 'CanAI/External', results: [] }
    },
  } as unknown as WorkspaceFolderService
  const router = express.Router()
  attachFolderActionRoutes(router, {
    desktop: (req, res) => {
      if (req.headers['x-tablet'] === '1') { res.status(403).json({ error: 'Desktop only' }); return false }
      return true
    },
    run: (req, work) => work(fakeService, req.params.projectId!),
    fail: (res, err) => { res.status(500).json({ error: String(err) }) },
  })
  app.use('/api', router)

  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/prj1/workspace/folder/external-links/download`

  const bad = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ linkIds: ['not-a-link-id'] }) })
  assert.equal(bad.status, 400)

  const tablet = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tablet': '1' }, body: JSON.stringify({ linkIds: ['link_aaaaaaaaaaaaaaaa'] }) })
  assert.equal(tablet.status, 403)

  const ok = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ linkIds: ['link_aaaaaaaaaaaaaaaa', 'link_aaaaaaaaaaaaaaaa'] }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(receivedIds, ['link_aaaaaaaaaaaaaaaa'])
})

test('WorkspaceFolderService allows explicit downloadExternalLinks into CanAI/External/ when readOnly is true (Cloud board mode) and enforces binding', async () => {
  const caseDir = await fs.mkdtemp(path.join(tempRoot, 'readonly-cloud-'))
  const dataRoot = path.join(caseDir, 'data')
  const boardFolder = path.join(caseDir, 'board-folder')
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.mkdir(boardFolder, { recursive: true })
  await fs.writeFile(path.join(boardFolder, 'brief.md'), 'Assets: https://cdn.example.com/assets/pack.png\n', 'utf8')

  const repository = new ProjectWorkspaceRepository({ dataRoot, actorId: 'cloud-user', id: () => 'seed1234567890' })
  const service = new WorkspaceFolderService({
    dataRoot,
    repository,
    readOnly: true,
    discoverExternalFiles: false,
    picker: async () => boardFolder,
    id: () => 'sel_ro_cloud_1',
  })

  await assert.rejects(
    () => service.downloadExternalLinks('cloud_proj_1', ['link_aaaaaaaaaaaaaaaa']),
    /No project folder is bound/u,
  )

  const selection = await service.browse('cloud_proj_1')
  assert.ok(!selection.cancelled)
  if (selection.cancelled) throw new Error('unexpected cancel')
  await service.bind('cloud_proj_1', selection.selectionId)

  const ctx = await service.readContext('cloud_proj_1', 'download links')
  assert.ok(ctx)
  assert.equal(ctx.externalLinks?.length, 1)
  const linkId = ctx.externalLinks![0]!.id
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Y2sAAAAASUVORK5CYII=', 'base64')

  const result = await service.downloadExternalLinks('cloud_proj_1', [linkId], input => downloadExternalLinksToFolder({
    ...input,
    deps: {
      openRemote: async url => ({
        response: binaryResponse(pngBytes, { 'content-type': 'image/png', 'content-length': String(pngBytes.length) }),
        finalUrl: new URL(url.toString()),
      }),
    },
  }))

  assert.equal(result.ok, true)
  assert.equal(result.savedDir, 'CanAI/External')
  assert.equal(result.results[0]?.status, 'downloaded')
  assert.deepEqual(result.results[0]?.savedFiles, ['CanAI/External/pack.png'])
  const written = await fs.readFile(path.join(boardFolder, 'CanAI', 'External', 'pack.png'))
  assert.deepEqual(written, pngBytes)
  service.dispose()
})
