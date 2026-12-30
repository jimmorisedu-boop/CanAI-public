import { useCallback, useEffect, useRef, useState } from 'react'
import type { CanvasStore } from './canvasStore'
import { runWithBoardLease } from './boardLeaseActions'
import type { DrawToolMode } from './InkControls'
import {
  appendInkSample,
  buildPenOutlinePoints,
  finalizeInkItem,
  normalizeSamplePressure,
  type InkSample,
} from './inkEngine'
import { segmentHitsInkItem } from './inkHitTest'
import {
  INK_HIGHLIGHTER_OPACITY,
  inkSizesForTool,
  readInkPrefs,
  worldStrokeSize,
  writeInkPrefs,
  type InkPrefs,
} from './inkPalette'
import type { InkColor, InkTool } from './types'

export interface LiveInkStroke {
  tool: InkTool
  color: InkColor
  size: number
  opacity: number
  samples: InkSample[]
  penOutline: number[] | null
}

export function useCanvasInkSession({
  store,
  projectId,
  blocked,
  cameraRef,
  clientToWorld,
}: {
  store: CanvasStore
  projectId: string
  blocked: boolean
  cameraRef: React.MutableRefObject<{ scale: number; x: number; y: number }>
  clientToWorld: (clientX: number, clientY: number) => { x: number; y: number }
}) {
  const [drawMode, setDrawModeState] = useState<DrawToolMode>('select')
  const [inkVisible, setInkVisible] = useState(true)
  const [prefs, setPrefs] = useState<InkPrefs>(readInkPrefs)
  const [liveStroke, setLiveStroke] = useState<LiveInkStroke | null>(null)
  const [erasingIds, setErasingIds] = useState<ReadonlySet<string>>(new Set())

  const activePointerRef = useRef<number | null>(null)
  const activeSamplesRef = useRef<InkSample[]>([])
  const activeStyleRef = useRef<{ tool: InkTool; color: InkColor; size: number; opacity: number } | null>(null)
  const prevErasingPointRef = useRef<{ x: number; y: number } | null>(null)
  const erasingSetRef = useRef<Set<string>>(new Set())
  const rafRef = useRef<number | null>(null)

  const activeTool: InkTool = drawMode === 'highlighter' ? 'highlighter' : 'pen'
  const currentPref = prefs[activeTool]

  const setDrawMode = useCallback((next: DrawToolMode) => {
    setDrawModeState(next)
    if (next !== 'select') {
      setInkVisible(true)
      store.clearSelection()
    }
  }, [store])

  const setActiveColor = useCallback((color: InkColor) => {
    setPrefs((prev) => {
      const next: InkPrefs = {
        ...prev,
        [activeTool]: { ...prev[activeTool], color },
      }
      writeInkPrefs(next)
      return next
    })
  }, [activeTool])

  const setActiveSizeIndex = useCallback((sizeIndex: number) => {
    setPrefs((prev) => {
      const next: InkPrefs = {
        ...prev,
        [activeTool]: { ...prev[activeTool], sizeIndex },
      }
      writeInkPrefs(next)
      return next
    })
  }, [activeTool])

  const toggleInkVisible = useCallback(() => {
    setInkVisible((prev) => !prev)
  }, [])

  const showInk = useCallback(() => {
    setInkVisible(true)
  }, [])

  const cancelActivePointer = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    activePointerRef.current = null
    activeSamplesRef.current = []
    activeStyleRef.current = null
    prevErasingPointRef.current = null
    if (erasingSetRef.current.size > 0) {
      erasingSetRef.current = new Set()
      setErasingIds(new Set())
    }
    setLiveStroke(null)
  }, [])

  useEffect(() => {
    cancelActivePointer()
    setDrawModeState('select')
    setInkVisible(true)
  }, [projectId, cancelActivePointer])

  useEffect(() => {
    if (!blocked) return
    cancelActivePointer()
    setDrawModeState('select')
  }, [blocked, cancelActivePointer])

  const schedulePreview = useCallback(() => {
    if (rafRef.current !== null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const style = activeStyleRef.current
      const samples = activeSamplesRef.current
      if (!style || samples.length === 0) {
        setLiveStroke(null)
        return
      }
      setLiveStroke({
        ...style,
        samples: [...samples],
        penOutline: style.tool === 'pen' ? buildPenOutlinePoints(samples, style.size) : null,
      })
    })
  }, [])

  const markErasedAlong = useCallback((from: { x: number; y: number }, to: { x: number; y: number }) => {
    const radius = 10 / Math.max(0.05, cameraRef.current.scale)
    let added = false
    for (const item of store.getItems()) {
      if (item.kind !== 'ink' || erasingSetRef.current.has(item.id)) continue
      if (segmentHitsInkItem(item, from, to, radius)) {
        erasingSetRef.current.add(item.id)
        added = true
      }
    }
    if (added) {
      setErasingIds(new Set(erasingSetRef.current))
    }
  }, [cameraRef, store])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLElement>, spaceHeld: boolean): boolean => {
    if (drawMode === 'select' || blocked || spaceHeld) return false
    if (event.button !== 0) return false
    const world = clientToWorld(event.clientX, event.clientY)
    activePointerRef.current = event.pointerId
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Optional pointer capture
    }

    if (drawMode === 'eraser') {
      prevErasingPointRef.current = world
      erasingSetRef.current = new Set()
      setErasingIds(new Set())
      markErasedAlong(world, world)
      return true
    }

    const tool: InkTool = drawMode
    const toolPref = prefs[tool]
    const screenSize = inkSizesForTool(tool)[toolPref.sizeIndex] ?? inkSizesForTool(tool)[1]!
    const worldSize = worldStrokeSize(screenSize, cameraRef.current.scale)
    const opacity = tool === 'highlighter' ? INK_HIGHLIGHTER_OPACITY : 1
    const pressure = normalizeSamplePressure(event.pressure, event.pointerType, undefined, {
      x: world.x,
      y: world.y,
      t: event.timeStamp,
    })
    const initial: InkSample = { x: world.x, y: world.y, pressure, t: event.timeStamp }
    activeSamplesRef.current = [initial]
    activeStyleRef.current = { tool, color: toolPref.color, size: worldSize, opacity }
    setLiveStroke({
      tool,
      color: toolPref.color,
      size: worldSize,
      opacity,
      samples: [initial],
      penOutline: tool === 'pen' ? buildPenOutlinePoints([initial], worldSize) : null,
    })
    return true
  }, [blocked, cameraRef, clientToWorld, drawMode, markErasedAlong, prefs])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (activePointerRef.current !== event.pointerId) return
    const world = clientToWorld(event.clientX, event.clientY)

    if (drawMode === 'eraser') {
      const prev = prevErasingPointRef.current ?? world
      prevErasingPointRef.current = world
      markErasedAlong(prev, world)
      return
    }

    const style = activeStyleRef.current
    if (!style) return
    const prevSamples = activeSamplesRef.current
    const prev = prevSamples[prevSamples.length - 1]
    const pressure = normalizeSamplePressure(event.pressure, event.pointerType, prev, {
      x: world.x,
      y: world.y,
      t: event.timeStamp,
    })
    const minDist = 1.5 / Math.max(0.05, cameraRef.current.scale)
    const nextSamples = appendInkSample(
      prevSamples,
      { x: world.x, y: world.y, pressure, t: event.timeStamp },
      minDist,
      event.shiftKey,
    )
    if (nextSamples !== prevSamples) {
      activeSamplesRef.current = nextSamples
      schedulePreview()
    }
  }, [cameraRef, clientToWorld, drawMode, markErasedAlong, schedulePreview])

  const finishPointer = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (activePointerRef.current !== event.pointerId) return
    activePointerRef.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Optional pointer capture
    }

    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }

    if (drawMode === 'eraser') {
      const doomed = [...erasingSetRef.current]
      erasingSetRef.current = new Set()
      prevErasingPointRef.current = null
      setErasingIds(new Set())
      if (doomed.length > 0) {
        runWithBoardLease(store, doomed, () => store.removeItems(doomed))
      }
      return
    }

    const style = activeStyleRef.current
    const samples = activeSamplesRef.current
    activeStyleRef.current = null
    activeSamplesRef.current = []
    setLiveStroke(null)

    if (!style || samples.length === 0) return
    const finalized = finalizeInkItem(samples, style)
    if (finalized) {
      store.addInkItem(finalized)
    }
  }, [drawMode, store])

  useEffect(() => {
    const onBlur = () => cancelActivePointer()
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('blur', onBlur)
      cancelActivePointer()
    }
  }, [cancelActivePointer])

  return {
    drawMode,
    setDrawMode,
    inkVisible,
    toggleInkVisible,
    showInk,
    color: currentPref.color,
    sizeIndex: currentPref.sizeIndex,
    setColor: setActiveColor,
    setSizeIndex: setActiveSizeIndex,
    liveStroke,
    erasingIds,
    handlePointerDown,
    handlePointerMove,
    finishPointer,
    cancelActivePointer,
  }
}
