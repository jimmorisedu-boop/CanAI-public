type Segment = { start: number; end: number }

// The local server and network-asset cache both accept at most 64 clips per
// request. Find cuts can produce 64 cuts (65 clips), plus any manual cuts.
const CLIPS_PER_REQUEST = 64

export async function cutVideoInBatches<Piece>(
  segments: readonly Segment[],
  cut: (batch: Segment[]) => Promise<{ pieces: Piece[] }>,
): Promise<{ pieces: Piece[] }> {
  const pieces: Piece[] = []
  for (let offset = 0; offset < segments.length; offset += CLIPS_PER_REQUEST) {
    const batch = segments.slice(offset, offset + CLIPS_PER_REQUEST)
    // Sequential requests keep encoder load bounded. Do not expose a partial
    // montage: callers place results on the board only after every batch succeeds.
    const result = await cut(batch)
    if (!Array.isArray(result.pieces) || result.pieces.length !== batch.length) {
      throw new Error('Failed to get segments; edits were saved, try again')
    }
    pieces.push(...result.pieces)
  }
  return { pieces }
}
