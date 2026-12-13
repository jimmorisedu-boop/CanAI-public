import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import express from 'express'
import { isValidMediaSrc } from './canvasSnapshot.js'
import { buildAssembleFfmpegArgs, parseAssembleRequest, type AssemblePlan } from './sequenceAssemble.js'

const exec = promisify(execFile)

test('parseAssembleRequest validates clip bounds, media src, fit, audioMode, and transition', () => {
  assert.equal(parseAssembleRequest(null, isValidMediaSrc), null)
  assert.equal(parseAssembleRequest({ clips: [] }, isValidMediaSrc), null)
  assert.equal(parseAssembleRequest({ clips: [{ src: 'https://evil.test/x.mp4' }] }, isValidMediaSrc), null)
  assert.equal(
    parseAssembleRequest({ clips: Array.from({ length: 33 }, () => ({ src: '/media/a.mp4' })) }, isValidMediaSrc),
    null,
  )
  assert.equal(parseAssembleRequest({ clips: [{ src: '/media/a.mp4', start: 3, end: 1 }] }, isValidMediaSrc), null)
  assert.equal(parseAssembleRequest({ clips: [{ src: '/media/a.mp4' }], fit: 'stretch' }, isValidMediaSrc), null)
  assert.equal(parseAssembleRequest({ clips: [{ src: '/media/a.mp4' }], width: 321 }, isValidMediaSrc), null)

  const parsed = parseAssembleRequest({
    clips: [{ src: '/media/a.mp4', start: 0.2, end: 2.5, muted: false, volume: 0.9 }],
    audioTracks: [{ src: '/media/b.mp3', start: 0, end: 2, offset: 0.5, volume: 0.7 }],
    width: 1280,
    height: 720,
    fps: 24,
    fit: 'cover',
    audioMode: 'mix',
    transition: 'crossfade',
    transitionDuration: 0.5,
  }, isValidMediaSrc)

  assert.deepEqual(parsed, {
    clips: [{ src: '/media/a.mp4', start: 0.2, end: 2.5, muted: false, volume: 0.9 }],
    audioTracks: [{ src: '/media/b.mp3', start: 0, end: 2, offset: 0.5, volume: 0.7 }],
    width: 1280,
    height: 720,
    fps: 24,
    fit: 'cover',
    audioMode: 'mix',
    transition: 'crossfade',
    transitionDuration: 0.5,
  })
})

test('buildAssembleFfmpegArgs handles silent+audio clips with anullsrc, xfade timebases, adelay, and -an', () => {
  const crossfadeMix: AssemblePlan = {
    clips: [
      { file: '/tmp/v1.mp4', start: 0, duration: 2, hasAudio: true, muted: false, volume: 1 },
      { file: '/tmp/v2.mp4', start: 0.5, duration: 2, hasAudio: false, muted: false, volume: 1 },
    ],
    audioTracks: [
      { file: '/tmp/a1.mp3', start: 0, duration: 3, offset: 0.25, volume: 0.6 },
    ],
    width: 1280,
    height: 720,
    fps: 30,
    fit: 'contain',
    audioMode: 'mix',
    transition: 'crossfade',
    transitionDuration: 0.4,
    totalDuration: 3.6,
  }
  const mixArgs = buildAssembleFfmpegArgs(crossfadeMix, 'libopenh264', '/tmp/out.mp4')
  const filterIdx = mixArgs.indexOf('-filter_complex')
  assert.ok(filterIdx >= 0)
  const graph = mixArgs[filterIdx + 1]!
  assert.match(graph, /settb=1\/30,setsar=1,format=yuv420p/)
  assert.match(graph, /anullsrc=channel_layout=stereo:sample_rate=48000/)
  assert.match(graph, /xfade=transition=fade:duration=0\.400:offset=1\.600\[vout\]/)
  assert.match(graph, /acrossfade=d=0\.400:c1=tri:c2=tri\[aclips\]/)
  assert.match(graph, /adelay=250\|250/)
  assert.match(graph, /amix=inputs=2:duration=first:dropout_transition=0:normalize=0/)
  assert.match(graph, /alimiter=limit=0\.95\[aout\]/)
  assert.ok(mixArgs.includes('[aout]'))
  assert.ok(!mixArgs.includes('-an'))

  const silentOnly: AssemblePlan = {
    clips: [{ file: '/tmp/v1.mp4', start: 0, duration: 1.5, hasAudio: false, muted: false, volume: 1 }],
    audioTracks: [],
    width: 640,
    height: 360,
    fps: 25,
    fit: 'cover',
    audioMode: 'keep',
    transition: 'cut',
    transitionDuration: 0,
    totalDuration: 1.5,
  }
  const silentArgs = buildAssembleFfmpegArgs(silentOnly, 'libopenh264', '/tmp/silent.mp4')
  assert.ok(silentArgs.includes('-an'))
  assert.match(silentArgs[silentArgs.indexOf('-filter_complex') + 1]!, /force_original_aspect_ratio=increase,crop=640:360/)
})

test('real ffmpeg assemble-video joins mixed resolutions + silent clip + audio track and crossfades accurately', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'canai-assemble-integration-'))
  const previous = Object.fromEntries(['CANAI_DATA_DIR', 'CANAI_ENV_FILE', 'CANAI_MOCK'].map((key) => [key, process.env[key]]))
  const emptyEnv = path.join(directory, 'empty.env')
  await fs.writeFile(emptyEnv, '')
  process.env.CANAI_DATA_DIR = directory
  process.env.CANAI_ENV_FILE = emptyEnv
  process.env.CANAI_MOCK = '1'
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(directory, { recursive: true, force: true })
  })

  const { ffmpegBinary } = await import('./ffmpegTools.js')
  const tools = await ffmpegBinary.locate()
  if (!tools) return t.skip('FFmpeg/ffprobe unavailable; integration test skipped')
  const { createMediaToolsRouter } = await import('./mediaToolsRoutes.js')
  const { mediaWritePath } = await import('./mediaLayout.js')
  const { mediaFilePath } = await import('./storage.js')
  const { parseEncoders, pickEncoder } = await import('./videoEncoder.js')
  const { stdout } = await exec(tools.ffmpeg, ['-hide_banner', '-encoders'], { windowsHide: true })
  const available = parseEncoders(stdout)
  const h264 = available.has('libopenh264') ? 'libopenh264' : pickEncoder(available)
  assert.ok(h264)

  const app = express()
  app.use(express.json())
  app.use('/api', createMediaToolsRouter(ffmpegBinary))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseUrl = `http://127.0.0.1:${address.port}`

  const clip1Out = await mediaWritePath('clip1.mp4')
  await exec(tools.ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=1.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
    '-c:v', h264, '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip1Out,
  ], { windowsHide: true })

  const clip2Out = await mediaWritePath('clip2.mp4')
  await exec(tools.ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=30:d=1.5',
    '-an', '-c:v', h264, '-pix_fmt', 'yuv420p', clip2Out,
  ], { windowsHide: true })

  const audioOut = await mediaWritePath('track.wav')
  await exec(tools.ffmpeg, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=660:duration=2.0',
    '-c:a', 'pcm_s16le', audioOut,
  ], { windowsHide: true })

  const inspect = async (url: string) => {
    const file = mediaFilePath(url)
    await exec(tools.ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { windowsHide: true })
    const { stdout: probeOut } = await exec(tools.ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { windowsHide: true })
    return JSON.parse(probeOut) as { streams: Array<{ codec_type: string; codec_name: string; width?: number; height?: number }>; format: { duration: string } }
  }

  const cutRes = await fetch(`${baseUrl}/api/media/assemble-video`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clips: [
        { src: '/media/clip1.mp4', start: 0, end: 1.5 },
        { src: '/media/clip2.mp4', start: 0, end: 1.5 },
      ],
      audioTracks: [
        { src: '/media/track.wav', start: 0, end: 2.0, offset: 0.25, volume: 0.7 },
      ],
      width: 320,
      height: 240,
      fps: 24,
      fit: 'contain',
      audioMode: 'mix',
      transition: 'cut',
    }),
  })
  assert.equal(cutRes.status, 200)
  const cutBody = await cutRes.json() as { url: string; width: number; height: number; duration: number; fps: number }
  assert.equal(cutBody.width, 320)
  assert.equal(cutBody.height, 240)
  assert.ok(Math.abs(cutBody.duration - 3.0) < 0.25, `expected ~3s, got ${cutBody.duration}`)
  const cutFacts = await inspect(cutBody.url)
  assert.equal(cutFacts.streams.find(s => s.codec_type === 'video')?.codec_name, 'h264')
  assert.equal(cutFacts.streams.find(s => s.codec_type === 'audio')?.codec_name, 'aac')

  const fadeRes = await fetch(`${baseUrl}/api/media/assemble-video`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clips: [
        { src: '/media/clip1.mp4', start: 0, end: 1.5 },
        { src: '/media/clip2.mp4', start: 0, end: 1.5 },
      ],
      width: 320,
      height: 240,
      fps: 30,
      fit: 'cover',
      audioMode: 'keep',
      transition: 'crossfade',
      transitionDuration: 0.4,
    }),
  })
  assert.equal(fadeRes.status, 200)
  const fadeBody = await fadeRes.json() as { url: string; duration: number }
  assert.ok(Math.abs(fadeBody.duration - 2.6) < 0.2, `expected ~2.6s crossfade, got ${fadeBody.duration}`)
  await inspect(fadeBody.url)
})
