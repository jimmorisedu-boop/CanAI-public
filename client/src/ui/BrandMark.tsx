import React from 'react'

export const BRAND_MARK_FRAME_PATH =
  'M22 10 H50 A2 2 0 0 1 52 12 V18 A2 2 0 0 1 50 20 H26 A4 4 0 0 0 22 24 V40 A4 4 0 0 0 26 44 H50 A2 2 0 0 1 52 46 V52 A2 2 0 0 1 50 54 H22 A10 10 0 0 1 12 44 V20 A10 10 0 0 1 22 10 Z'

export function BrandMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={className ? `brand-mark ${className}` : 'brand-mark'}
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
    >
      <path d={BRAND_MARK_FRAME_PATH} fill="currentColor" />
      <rect x="40" y="26" width="12" height="12" rx="3" fill="var(--accent, #d33f21)" />
    </svg>
  )
}
