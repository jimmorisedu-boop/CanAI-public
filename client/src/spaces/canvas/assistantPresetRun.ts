import { useEffect, useRef, useState } from 'react'

export const ASSISTANT_PRESET_TASK = 'Execute the task described in the selected assistant instructions. Use the connected project folder when relevant, and ask about missing information.'

export function assistantPresetRequest(draft: string, fallback: string): string {
  return draft.trim() || fallback
}

/** Selection must be acknowledged before pricing/sending, and a rapid second
 * click must never create another paid request. */
export function createAssistantPresetRunner() {
  let busy = false
  return {
    get busy() { return busy },
    async run(activate: () => Promise<boolean>, send: () => Promise<void>, isCurrent = () => true): Promise<boolean> {
      if (busy || !isCurrent()) return false
      busy = true
      try {
        if (!await activate() || !isCurrent()) return false
        await send()
        return true
      } finally { busy = false }
    },
  }
}

export function useAssistantPresetRunner(scope?: string) {
  const runner = useRef(createAssistantPresetRunner())
  const mounted = useRef(true)
  const currentScope = useRef(scope)
  currentScope.current = scope
  const [busy, setBusy] = useState(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  return {
    busy,
    async run(activate: () => Promise<boolean>, send: () => Promise<void>) {
      if (runner.current.busy) return false
      const owner = currentScope.current
      setBusy(true)
      try { return await runner.current.run(activate, send, () => mounted.current && currentScope.current === owner) }
      finally { if (mounted.current) setBusy(false) }
    },
  }
}
