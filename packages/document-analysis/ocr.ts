import fs from 'node:fs/promises'
import path from 'node:path'
import type { createRequire } from 'node:module'

type Require = ReturnType<typeof createRequire>
interface OcrWorker {
  recognize(image: Buffer): Promise<{ data: { text: string; confidence: number } }>
  terminate(): Promise<unknown>
}
interface SharpImage {
  rotate(): SharpImage
  resize(options: Record<string, unknown>): SharpImage
  flatten(options: Record<string, unknown>): SharpImage
  grayscale(): SharpImage
  normalize(): SharpImage
  png(): SharpImage
  toBuffer(): Promise<Buffer>
}

/** Installed language data is copied into an application-owned runtime directory.
 * No model CDN, cloud OCR, provider credentials, or paid call is used. */
export async function localOcr(require: Require, runtime: string) {
  const langPath = path.join(runtime, 'tessdata')
  await fs.mkdir(langPath, { recursive: true })
  for (const code of ['eng', 'rus']) {
    const bundled = require(`@tesseract.js-data/${code}`) as { langPath: string }
    const source = path.join(bundled.langPath, `${code}.traineddata.gz`)
    const target = path.join(langPath, `${code}.traineddata.gz`)
    // The directory is private application data, never the selected project folder.
    await fs.copyFile(source, target)
  }
  const { createWorker } = require('tesseract.js') as { createWorker(...args: unknown[]): Promise<OcrWorker> }
  const worker = await createWorker(['rus', 'eng'], 1, { langPath, cacheMethod: 'none', gzip: true })
  const sharp = require('sharp') as (bytes: Buffer, options: Record<string, unknown>) => SharpImage
  return {
    async read(bytes: Buffer) {
      const image = await sharp(bytes, { limitInputPixels: 32_000_000 }).rotate()
        .resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#fff' }).grayscale().normalize().png().toBuffer()
      const { data } = await worker.recognize(image)
      return { text: data.text.trim(), confidence: data.confidence }
    },
    close: () => worker.terminate(),
  }
}
