import React from 'react'
import type { GraphDiagnostic } from './graphDiagnostics'
import { metaFor } from './ports'
import type { CanaiNode } from './types'
import { useT } from '../../i18n/context.js'


interface Props {
  diagnostics: GraphDiagnostic[]
  nodes?: CanaiNode[]
  onFocus: (diagnostic: GraphDiagnostic) => void
}

export function GraphDiagnosticsPanel({ diagnostics, nodes, onFocus }: Props) {
  const t = useT()
  if (diagnostics.length === 0) return null
  const nodeById = new Map((nodes ?? []).map((node) => [node.id, node]))
  return (
    <aside
      id="graph-diagnostics-panel"
      className="graph-diagnostics-panel"
      aria-label={t('Graph issues')}
    >
      <div className="graph-diagnostics-title">{t('Graph issues')}</div>
      {diagnostics.map((diagnostic, index) => {
        const node = diagnostic.nodeId ? nodeById.get(diagnostic.nodeId) : undefined
        const kindLabel = node ? metaFor(node.data.kind).title : undefined
        const content = (
          <>
            <span>
              {diagnostic.severity === 'error' ? t('Error') : t('Warning')}
              {kindLabel ? ` · ${t(kindLabel)}` : ''}
            </span>
            <b>{t(diagnostic.message)}</b>
          </>
        )
        const key = `${diagnostic.code}:${diagnostic.nodeId ?? 'graph'}:${index}`
        return diagnostic.nodeId ? (
          <button
            key={key}
            type="button"
            className={`graph-diagnostic ${diagnostic.severity}`}
            onClick={() => onFocus(diagnostic)}
          >
            {content}
          </button>
        ) : (
          <div
            key={key}
            className={`graph-diagnostic ${diagnostic.severity}`}
            role="status"
          >
            {content}
          </div>
        )
      })}
    </aside>
  )
}
