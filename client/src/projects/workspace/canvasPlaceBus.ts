export type CanvasFilePlacer = (file: File) => Promise<void>

let activePlacer: CanvasFilePlacer | null = null
const listeners = new Set<() => void>()

export function registerCanvasFilePlacer(placer: CanvasFilePlacer): () => void {
  activePlacer = placer
  for (const listener of listeners) listener()
  return () => {
    if (activePlacer === placer) {
      activePlacer = null
      for (const listener of listeners) listener()
    }
  }
}

export function subscribeCanvasFilePlacer(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function hasCanvasFilePlacer(): boolean {
  return activePlacer !== null
}

export async function placeFileOnCanvas(file: File): Promise<void> {
  if (!activePlacer) throw new Error('Canvas is not ready')
  await activePlacer(file)
}
