export const CATALOG_REVISION = '2026-11-05.1'
export const EXECUTOR_VERSION = 3
export const ADAPTER_VERSION = 3

export function executorCompatibilityError(model: { minExecutorVersion?: number } | null | undefined): string | null {
  return model && (model.minExecutorVersion ?? 1) > EXECUTOR_VERSION ? 'Update CanAI to use this model' : null
}
