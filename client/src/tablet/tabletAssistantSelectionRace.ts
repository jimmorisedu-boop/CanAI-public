export interface AssistantSelectionAttempt {
  isCurrent(): boolean
}

export interface AssistantSelectionRaceGuard {
  begin(): AssistantSelectionAttempt
}

const mutationChains = new Map<string, Promise<void>>()
const mutationVersions = new Map<string, number>()

function enqueueSelectionOperation<T>(
  scope: string,
  request: () => Promise<T>,
  mutation: boolean,
): Promise<T> {
  if (mutation) mutationVersions.set(scope, (mutationVersions.get(scope) ?? 0) + 1)
  const previous = mutationChains.get(scope) ?? Promise.resolve()
  const next = previous.then(request, request)
  const settled = next.then(() => undefined, () => undefined)
  mutationChains.set(scope, settled)
  void settled.then(() => {
    if (mutationChains.get(scope) === settled) mutationChains.delete(scope)
  })
  return next
}

function enqueueSelectionMutation<T>(scope: string, request: () => Promise<T>): Promise<T> {
  return enqueueSelectionOperation(scope, request, true)
}

/**
 * Read the assistant list after all writes that were queued before or during
 * the request.  A list request may already be on the wire when a selection is
 * queued; in that case its response is stale and the read is retried behind
 * the write so another consumer cannot remount with the old active profile.
 */
export async function readLatestAssistantSelection<T>(
  scope: string,
  request: () => Promise<T>,
): Promise<T> {
  let observedVersion = mutationVersions.get(scope) ?? 0
  for (;;) {
    const value = await enqueueSelectionOperation(scope, request, false)
    const currentVersion = mutationVersions.get(scope) ?? 0
    if (currentVersion === observedVersion) return value
    observedVersion = currentVersion
  }
}

/**
 * Selection requests may overlap because the tablet keeps neighbouring profile
 * buttons available while a request is in flight.  Each request gets a
 * monotonic attempt token; only the latest attempt may commit UI state.
 */
export function createAssistantSelectionRaceGuard(): AssistantSelectionRaceGuard {
  let latest = 0
  return {
    begin() {
      const token = ++latest
      return { isCurrent: () => token === latest }
    },
  }
}

export async function runLatestAssistantSelection<T>(
  guard: AssistantSelectionRaceGuard,
  request: () => Promise<T>,
  onSuccess: (value: T) => void,
  onError: (cause: unknown) => void,
  onSettled: () => void,
  scope = 'default',
  onPersisted?: (value: T) => void,
): Promise<void> {
  const attempt = guard.begin()
  try {
    const value = await enqueueSelectionMutation(scope, request)
    onPersisted?.(value)
    if (attempt.isCurrent()) onSuccess(value)
  } catch (cause) {
    if (attempt.isCurrent()) onError(cause)
  } finally {
    if (attempt.isCurrent()) onSettled()
  }
}
