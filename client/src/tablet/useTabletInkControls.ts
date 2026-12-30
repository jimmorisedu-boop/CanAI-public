import { useCallback, useEffect, useState } from 'react'
import type { CanvasStore } from '../spaces/canvas/konva/canvasStore'
import type { DrawToolMode } from '../spaces/canvas/konva/InkControls'
import {
  inkSizesForTool,
  readInkPrefs,
  writeInkPrefs,
  type InkPrefs,
} from '../spaces/canvas/konva/inkPalette'
import type { InkColor, InkTool } from '../spaces/canvas/konva/types'

export function useTabletInkControls(
  store: CanvasStore,
  setMultiSelect: (next: boolean) => void,
) {
  const [drawTool, setDrawTool] = useState<DrawToolMode>('select')
  const [inkVisible, setInkVisible] = useState(true)
  const [inkPrefs, setInkPrefs] = useState<InkPrefs>(readInkPrefs)
  const [fingerDraw, setFingerDraw] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem('canai:tablet-pencil-mode') !== 'pencil-only'
    } catch {
      return true
    }
  })

  const activeInkTool: InkTool = drawTool === 'highlighter' ? 'highlighter' : 'pen'
  const activeInkPref = inkPrefs[activeInkTool]
  const activeInkSizeScreen = inkSizesForTool(activeInkTool)[activeInkPref.sizeIndex] ?? inkSizesForTool(activeInkTool)[1]!

  const toggleDraw = useCallback(() => {
    setDrawTool((prev) => {
      if (prev === 'select') {
        setMultiSelect(false)
        setInkVisible(true)
        store.clearSelection()
        return 'pen'
      }
      return 'select'
    })
  }, [store, setMultiSelect])

  const handlePencilDetected = useCallback(() => {
    setFingerDraw(false)
    try {
      window.sessionStorage.setItem('canai:tablet-pencil-mode', 'pencil-only')
    } catch {
      // Ignore restricted sessionStorage
    }
  }, [])

  const toggleFingerDraw = useCallback(() => {
    setFingerDraw((prev) => {
      const next = !prev
      try {
        window.sessionStorage.setItem('canai:tablet-pencil-mode', next ? 'finger' : 'pencil-only')
      } catch {
        // Ignore restricted sessionStorage
      }
      return next
    })
  }, [])

  const setInkColor = useCallback((color: InkColor) => {
    setInkPrefs((prev) => {
      const next: InkPrefs = { ...prev, [activeInkTool]: { ...prev[activeInkTool], color } }
      writeInkPrefs(next)
      return next
    })
  }, [activeInkTool])

  const setInkSizeIndex = useCallback((sizeIndex: number) => {
    setInkPrefs((prev) => {
      const next: InkPrefs = { ...prev, [activeInkTool]: { ...prev[activeInkTool], sizeIndex } }
      writeInkPrefs(next)
      return next
    })
  }, [activeInkTool])

  useEffect(() => {
    if (inkVisible) return
    const nonInk = [...store.getSelectedIds()].filter((id) => store.getItem(id)?.kind !== 'ink')
    if (nonInk.length !== store.getSelectedIds().size) {
      store.setSelection(nonInk)
    }
  }, [inkVisible, store])

  return {
    drawTool,
    setDrawTool,
    inkVisible,
    setInkVisible,
    fingerDraw,
    activeInkPref,
    activeInkSizeScreen,
    toggleDraw,
    handlePencilDetected,
    toggleFingerDraw,
    setInkColor,
    setInkSizeIndex,
  }
}
