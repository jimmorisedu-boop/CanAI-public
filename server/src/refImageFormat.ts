import sharp from 'sharp'

/**
 * GIF is a board animation, not a documented image input for our model
 * contracts. Send its first frame as PNG so providers never receive a raw GIF
 * under image_url(s). A model that needs motion must use a video reference.
 */
export async function imageRefForModel(
  data: Buffer,
  mime: string,
  options?: { maxPixels?: number },
): Promise<{ data: Buffer; mime: string }> {
  const gifSignature = data.subarray(0, 6).toString('ascii')
  const isGif = mime.toLowerCase() === 'image/gif' || gifSignature === 'GIF87a' || gifSignature === 'GIF89a'
  let currentData = data
  let currentMime = mime
  if (isGif) {
    currentData = await sharp(data, { animated: false, page: 0, failOn: 'error' }).png().toBuffer()
    currentMime = 'image/png'
  }

  const maxPixels = options?.maxPixels
  if (maxPixels && maxPixels > 0) {
    const meta = await sharp(currentData, { failOn: 'error' }).metadata()
    const rawW = meta.width ?? 0
    const rawH = meta.height ?? 0
    const swapped = (meta.orientation ?? 1) >= 5
    const orientedW = swapped ? rawH : rawW
    const orientedH = swapped ? rawW : rawH
    if (orientedW > 0 && orientedH > 0 && orientedW * orientedH > maxPixels) {
      const scale = Math.sqrt(maxPixels / (orientedW * orientedH))
      const targetW = Math.max(64, Math.floor(orientedW * scale))
      const targetH = Math.max(64, Math.floor(orientedH * scale))
      const pipeline = sharp(currentData, { failOn: 'error' })
        .rotate()
        .resize(targetW, targetH, { fit: 'inside', withoutEnlargement: true })
      if (meta.hasAlpha) {
        return { data: await pipeline.png().toBuffer(), mime: 'image/png' }
      }
      return { data: await pipeline.jpeg({ quality: 92 }).toBuffer(), mime: 'image/jpeg' }
    }
  }

  return { data: currentData, mime: currentMime }
}
