/** Public, filesystem-free contract for the local project-context tool. */

export interface WorkspaceContextFile {
  /** Project-relative POSIX path. */
  path: string
  /** Bounded UTF-8 text.  The checksum covers the complete file bytes. */
  text: string
  /** SHA-256 of the complete file bytes, including any UTF-8 BOM. */
  checksum: string
}

export interface WorkspaceContextEntry {
  /** Project-relative POSIX path. */
  path: string
  type: 'file' | 'directory'
}

export type WorkspaceProjectContextFile = WorkspaceContextFile
export type WorkspaceProjectContextEntry = WorkspaceContextEntry

export interface WorkspaceProjectContextResult {
  /** Requested project-relative directory (normalised to POSIX separators). */
  path: string
  /** Effective instruction files, ordered from the project root to the target. */
  instructions: WorkspaceContextFile[]
  /** Small, selected source/metadata documents; this is not a full project dump. */
  documents: WorkspaceContextFile[]
  /** Bounded visible inventory for the requested directory. */
  entries: WorkspaceContextEntry[]
  /** Number of filesystem entries examined before filtering/capping. */
  scannedEntries: number
  /** True when a depth, entry, byte, output or time bound stopped discovery. */
  truncated: boolean
  /** SHA-256 fingerprint of the selected metadata and full-file checksums. */
  fingerprint: string
  /** Timestamp (milliseconds since epoch) at which this fresh snapshot was made. */
  refreshedAt: number
  /** Present when an operation id is supplied; compares this fresh snapshot to its prior call. */
  changed?: boolean
}

export type WorkspaceProjectContextResponse = WorkspaceProjectContextResult

