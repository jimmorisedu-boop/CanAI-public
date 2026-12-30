import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import type { McpStatusInfo } from '../apiTypes'
import { useT } from '../i18n/context.js'
import { copyText } from '../ui/ids'
import { InlineNotice } from '../ui/InlineNotice'
import { systemErrorMessage } from '../ui/systemMessage'

type ConfigMode = 'http' | 'antigravity-http' | 'antigravity-stdio' | 'stdio'

export function buildHttpMcpConfig(endpointUrl: string, authToken?: string | null): string {
  const token = typeof authToken === 'string' && authToken.trim() ? authToken.trim() : null
  return JSON.stringify(
    {
      mcpServers: {
        canai: {
          url: endpointUrl,
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        },
      },
    },
    null,
    2,
  )
}

export function buildAntigravityHttpMcpConfig(endpointUrl: string, authToken?: string | null): string {
  const token = typeof authToken === 'string' && authToken.trim() ? authToken.trim() : null
  return JSON.stringify(
    {
      mcpServers: {
        canai: {
          serverUrl: endpointUrl,
          ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        },
      },
    },
    null,
    2,
  )
}

export function buildAntigravityMcpConfig(
  nodeExecutable: string,
  stdioScriptPath: string,
  dataDir?: string | null,
): string {
  return buildStdioMcpConfig(nodeExecutable, stdioScriptPath, dataDir)
}

export function buildStdioMcpConfig(
  nodeExecutable: string,
  stdioScriptPath: string,
  dataDir?: string | null,
): string {
  const trimmedDataDir = typeof dataDir === 'string' && dataDir.trim() ? dataDir.trim() : null
  return JSON.stringify(
    {
      mcpServers: {
        canai: {
          command: nodeExecutable,
          args: [stdioScriptPath],
          ...(trimmedDataDir ? { env: { CANAI_DATA_DIR: trimmedDataDir } } : {}),
        },
      },
    },
    null,
    2,
  )
}

export function formatConnectedClients(sessions: McpStatusInfo['activeSessions']): string {
  const counts = new Map<string, number>()
  for (const s of sessions) {
    const name = s.clientName || 'External MCP client'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} (${count})` : name))
    .join(', ')
}

export function McpSettingsSection({ initialInfo = null }: { initialInfo?: McpStatusInfo | null } = {}) {
  const t = useT()
  const [info, setInfo] = useState<McpStatusInfo | null>(initialInfo)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ kind: 'load' | 'save'; message: string } | null>(null)
  const [mode, setMode] = useState<ConfigMode>('http')
  const [copiedTarget, setCopiedTarget] = useState<'url' | 'config' | 'skill' | null>(null)

  const load = useCallback(() => {
    setError(null)
    void api.mcpStatus()
      .then(setInfo)
      .catch((cause) => setError({
        kind: 'load',
        message: cause instanceof Error ? cause.message : t('Could not load MCP status'),
      }))
  }, [t])

  useEffect(() => {
    load()
  }, [load])

  const update = async (patch: { enabled?: boolean; allowGeneration?: boolean }) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      setInfo(await api.updateMcpSettings(patch))
    } catch (cause) {
      setError({
        kind: 'save',
        message: cause instanceof Error ? cause.message : t('Could not save MCP settings'),
      })
    } finally {
      setBusy(false)
    }
  }

  const clearSessions = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      setInfo(await api.clearMcpSessions())
    } catch (cause) {
      setError({
        kind: 'save',
        message: cause instanceof Error ? cause.message : t('Could not clear MCP sessions'),
      })
    } finally {
      setBusy(false)
    }
  }

  const copy = (target: 'url' | 'config' | 'skill', value: string) => {
    void copyText(value).then((ok) => {
      if (!ok) return
      setCopiedTarget(target)
      window.setTimeout(() => setCopiedTarget((current) => (current === target ? null : current)), 2000)
    })
  }

  const configSnippet = info
    ? (mode === 'http'
        ? buildHttpMcpConfig(info.endpointUrl, info.authToken)
        : mode === 'antigravity-http'
          ? buildAntigravityHttpMcpConfig(info.endpointUrl, info.authToken)
          : mode === 'antigravity-stdio'
            ? buildAntigravityMcpConfig(info.nodeExecutable, info.stdioScriptPath, info.dataDir)
            : buildStdioMcpConfig(info.nodeExecutable, info.stdioScriptPath, info.dataDir))
    : ''

  return (
    <section className="settings-section" aria-labelledby="mcp-settings-title">
      <div className="settings-section-heading">
        <div>
          <h3 id="mcp-settings-title">{t('External AI (MCP)')}</h3>
          <p>{t('Let another AI client (Claude Desktop, Cursor, Antigravity) read, organize, and edit CanAI boards live via Model Context Protocol.')}</p>
        </div>
        <span
          className="settings-connection"
          data-tone={info?.enabled ? 'ok' : 'idle'}
          role="status"
        >
          {info?.enabled ? t('on') : t('off')}
        </span>
      </div>

      {error && (
        <InlineNotice
          tone="error"
          title={systemErrorMessage(
            error.message,
            error.kind === 'save' ? 'Could not save MCP settings' : 'Could not load MCP status',
          )}
          action={error.kind === 'load' ? { label: t('Retry'), onClick: load } : undefined}
        />
      )}

      {info && (
        <>
          <div className="settings-option-list">
            <label className="settings-checkbox">
              <input
                type="checkbox"
                checked={info.enabled}
                disabled={busy}
                onChange={(event) => void update({ enabled: event.target.checked })}
              />
              <span>
                <b>{t('Enable local MCP server')}</b>
                <small>{t('Accepts connections strictly on loopback 127.0.0.1 — never exposed to LAN or the internet.')}</small>
              </span>
            </label>
            <label className="settings-checkbox">
              <input
                type="checkbox"
                checked={info.allowGeneration}
                disabled={busy || !info.enabled}
                onChange={(event) => void update({ allowGeneration: event.target.checked })}
              />
              <span>
                <b>{t('Allow external AI to start paid fal.ai generations')}</b>
                <small>{t('When off, external models can still view, arrange, add text/media, and run free local FFmpeg tools.')}</small>
              </span>
            </label>
          </div>

          <div className="mcp-meta-row">
            <span>{t('Tools available: {0}', { 0: info.toolCount })}</span>
            <span>{t('Active sessions: {0}', { 0: info.activeSessions.length })}</span>
            <div className="mcp-meta-actions">
              {info.activeSessions.length > 0 && (
                <button type="button" className="ui-btn quiet" disabled={busy} onClick={() => void clearSessions()}>
                  {t('Disconnect all')}
                </button>
              )}
              <button type="button" className="ui-btn quiet" disabled={busy} onClick={load}>
                {t('Refresh')}
              </button>
            </div>
          </div>

          {info.activeSessions.length > 0 && (
            <p className="settings-note">
              {t('Connected clients')}: {formatConnectedClients(info.activeSessions)}
            </p>
          )}

          <div className="settings-segmented" role="radiogroup" aria-label={t('MCP connection format')}>
            <label>
              <input
                type="radio"
                name="mcp-config-mode"
                checked={mode === 'http'}
                onChange={() => setMode('http')}
              />
              <span>{t('Cursor / HTTP')}</span>
            </label>
            <label>
              <input
                type="radio"
                name="mcp-config-mode"
                checked={mode === 'antigravity-http'}
                onChange={() => setMode('antigravity-http')}
              />
              <span>{t('Antigravity (HTTP)')}</span>
            </label>
            <label>
              <input
                type="radio"
                name="mcp-config-mode"
                checked={mode === 'antigravity-stdio'}
                onChange={() => setMode('antigravity-stdio')}
              />
              <span>{t('Antigravity (stdio)')}</span>
            </label>
            <label>
              <input
                type="radio"
                name="mcp-config-mode"
                checked={mode === 'stdio'}
                onChange={() => setMode('stdio')}
              />
              <span>{t('Claude Desktop (stdio)')}</span>
            </label>
          </div>

          {(mode === 'http' || mode === 'antigravity-http') && (
            <div className="mcp-config-block">
              <div className="mcp-endpoint-row">
                <code className="settings-firewall-cmd">{info.endpointUrl}</code>
                <button
                  type="button"
                  className="ui-btn quiet"
                  onClick={() => copy('url', info.endpointUrl)}
                >
                  {copiedTarget === 'url' ? t('Copied') : t('Copy URL')}
                </button>
              </div>
              <p className="settings-note">
                {t('Streamable HTTP MCP endpoint for local clients while CanAI is running.')}
              </p>
              {info.port !== 8787 && (
                <p className="settings-note">
                  {t('CanAI is running on fallback port {0} because port 8787 is busy. HTTP configs pin one port — use Antigravity (stdio) or Claude Desktop (stdio) for automatic port discovery.', { 0: info.port })}
                </p>
              )}
            </div>
          )}

          <div className="mcp-config-block">
            <pre className="settings-firewall-cmd mcp-code-pre"><code>{configSnippet}</code></pre>
            <div className="mcp-config-actions">
              <button
                type="button"
                className="ui-btn quiet"
                onClick={() => copy('config', configSnippet)}
              >
                {copiedTarget === 'config' ? t('Copied') : t('Copy JSON config')}
              </button>
            </div>
            <p className="settings-note">
              {mode === 'stdio'
                ? t('Paste into Claude Desktop configuration (claude_desktop_config.json). Requires CanAI to be running.')
                : mode === 'antigravity-http'
                  ? t('Paste into Antigravity mcp_config.json for direct Streamable HTTP on port {0}. Switch to Antigravity (stdio) if another app sometimes uses port 8787.', { 0: info.port })
                  : mode === 'antigravity-stdio'
                    ? t("Paste into Antigravity mcp_config.json. Automatically follows CanAI's active port (including fallback ports like 8788) and reconnects after restarts.")
                    : t('Paste into your AI client MCP configuration file. Pins port {0}; switch to stdio if another app sometimes uses port 8787.', { 0: info.port })}
            </p>
          </div>

          {info.skillPath && (
            <div className="mcp-config-block">
              <strong className="settings-note">{t('Agent playbook (SKILL.md)')}</strong>
              <div className="mcp-endpoint-row">
                <code className="settings-firewall-cmd">{info.skillPath}</code>
                <button
                  type="button"
                  className="ui-btn quiet"
                  onClick={() => copy('skill', info.skillPath!)}
                >
                  {copiedTarget === 'skill' ? t('Copied') : t('Copy path')}
                </button>
              </div>
              <p className="settings-note">
                {t('External AI clients read canai://guide over MCP automatically, or you can point your agent to this local SKILL.md for folder briefs, storyboards, and batch board workflows.')}
              </p>
            </div>
          )}
        </>
      )}
    </section>
  )
}
