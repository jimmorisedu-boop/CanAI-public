import { createHash } from 'node:crypto'
import { readPrivateFolderMedia } from './privateFolderMedia.js'
import { documentTextRange, type MediaBatch } from '../../packages/project-context/media.js'

export async function readFolderDocumentBatch(batch: MediaBatch): Promise<string> {
  const file = batch.files[0]!
  const value = await readPrivateFolderMedia(file.ref)
  if (value.mime !== 'text/plain' || value.data.length !== file.bytes || createHash('sha256').update(value.data).digest('hex') !== file.checksum)
    throw new Error('Prepared project document changed. Prepare the review again.')
  return documentTextRange(batch, new TextDecoder('utf-8', { fatal: true }).decode(value.data))
}
