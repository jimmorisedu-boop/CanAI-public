import fs from 'node:fs/promises'
import path from 'node:path'
import { requireFfmpeg } from './ffmpegTools.js'
import { runTool } from './ffmpegRun.js'
import { selectEncoder } from './mediaOps.js'
import { encoderArgs } from './videoEncoder.js'

/** One complete GIF cycle, converted locally; no network protocols or Office. */
export async function presentationAnimation(data: Buffer, cacheRoot: string, signal?: AbortSignal): Promise<Buffer> {
  const { ffmpeg, ffprobe } = await requireFfmpeg()
  await fs.mkdir(cacheRoot, { recursive: true })
  const directory = await fs.mkdtemp(path.join(cacheRoot, 'animation-'))
  const input = path.join(directory, 'input.gif'), output = path.join(directory, 'output.mp4')
  try {
    await fs.writeFile(input, data, { flag: 'wx', mode: 0o600 })
    const probe = await runTool(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', 'gif', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', input], { timeoutMs: 15_000, maxStdoutBytes: 16_000, signal })
    const facts = JSON.parse(probe.stdout.toString()) as { format?: { duration?: string }; streams?: Array<{ width?: number; height?: number }> }
    const duration = Number(facts.format?.duration), stream = facts.streams?.[0]
    if (!(duration > 0 && duration <= 300) || !stream?.width || !stream.height || stream.width * stream.height > 40_000_000) throw new Error('Presentation animation exceeds the processing limit')
    const encoder = await selectEncoder(true)
    if (!encoder) throw new Error('No compatible video encoder for presentation animation')
    await runTool(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file,pipe', '-f', 'gif', '-ignore_loop', '1', '-i', input,
      '-map', '0:v:0', '-an', '-vf', 'fps=15,scale=1600:1600:force_original_aspect_ratio=decrease:force_divisible_by=2', '-t', '301', '-c:v', encoder, ...encoderArgs(encoder),
      '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-fs', String(128 * 1024 * 1024), output], { timeoutMs: 90_000, maxStdoutBytes: 16_000, signal })
    const info = await fs.stat(output)
    if (!info.size || info.size >= 128 * 1024 * 1024) throw new Error('Converted presentation animation is too large')
    const checked = await runTool(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries', 'format=duration', '-of', 'json', output], { timeoutMs: 15_000, maxStdoutBytes: 16_000, signal })
    const outputDuration = Number((JSON.parse(checked.stdout.toString()) as { format?: { duration?: string } }).format?.duration)
    if (!Number.isFinite(outputDuration) || Math.abs(outputDuration - duration) > 0.25) throw new Error('Converted presentation animation is incomplete')
    return await fs.readFile(output)
  } finally { await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}
