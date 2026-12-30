import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LanguageProvider } from '../i18n/context.js'
import { createLanguageStore } from '../i18n/language.js'
import { buildAntigravityHttpMcpConfig, buildAntigravityMcpConfig, buildHttpMcpConfig, buildStdioMcpConfig, formatConnectedClients, McpSettingsSection } from './McpSettingsSection.js'

test('buildHttpMcpConfig and buildStdioMcpConfig produce valid MCP client snippets', () => {
  const httpJson = JSON.parse(buildHttpMcpConfig('http://127.0.0.1:8787/mcp')) as {
    mcpServers: { canai: { url: string } }
  }
  assert.equal(httpJson.mcpServers.canai.url, 'http://127.0.0.1:8787/mcp')

  const antigravityHttpJson = JSON.parse(buildAntigravityHttpMcpConfig('http://127.0.0.1:8787/mcp')) as {
    mcpServers: { canai: { serverUrl: string } }
  }
  assert.equal(antigravityHttpJson.mcpServers.canai.serverUrl, 'http://127.0.0.1:8787/mcp')

  const antigravityJson = JSON.parse(buildAntigravityMcpConfig('C:\\Program Files\\nodejs\\node.exe', 'F:\\CanAI\\server\\bin\\canai-mcp.mjs')) as {
    mcpServers: { canai: { command: string; args: string[]; env?: Record<string, string> } }
  }
  assert.equal(antigravityJson.mcpServers.canai.command, 'C:\\Program Files\\nodejs\\node.exe')
  assert.deepEqual(antigravityJson.mcpServers.canai.args, ['F:\\CanAI\\server\\bin\\canai-mcp.mjs'])
  assert.equal(antigravityJson.mcpServers.canai.env, undefined)

  const antigravityWithDataJson = JSON.parse(buildAntigravityMcpConfig('C:\\Program Files\\nodejs\\node.exe', 'F:\\CanAI\\server\\bin\\canai-mcp.mjs', 'F:\\CustomData')) as {
    mcpServers: { canai: { command: string; args: string[]; env?: Record<string, string> } }
  }
  assert.deepEqual(antigravityWithDataJson.mcpServers.canai.env, { CANAI_DATA_DIR: 'F:\\CustomData' })

  const stdioJson = JSON.parse(buildStdioMcpConfig('C:\\Program Files\\nodejs\\node.exe', 'F:\\CanAI\\server\\bin\\canai-mcp.mjs')) as {
    mcpServers: { canai: { command: string; args: string[]; env?: Record<string, string> } }
  }
  assert.equal(stdioJson.mcpServers.canai.command, 'C:\\Program Files\\nodejs\\node.exe')
  assert.deepEqual(stdioJson.mcpServers.canai.args, ['F:\\CanAI\\server\\bin\\canai-mcp.mjs'])
  assert.equal(stdioJson.mcpServers.canai.env, undefined)

  const stdioWithDataJson = JSON.parse(buildStdioMcpConfig('C:\\Program Files\\nodejs\\node.exe', 'F:\\CanAI\\server\\bin\\canai-mcp.mjs', 'F:\\CustomData')) as {
    mcpServers: { canai: { command: string; args: string[]; env?: Record<string, string> } }
  }
  assert.deepEqual(stdioWithDataJson.mcpServers.canai.env, { CANAI_DATA_DIR: 'F:\\CustomData' })
})

test('McpSettingsSection renders English and Russian localization cleanly in SSR', () => {
  const enHtml = renderToStaticMarkup(
    <LanguageProvider store={createLanguageStore(null)}>
      <McpSettingsSection />
    </LanguageProvider>,
  )
  assert.match(enHtml, /External AI \(MCP\)/u)
  assert.match(enHtml, /Model Context Protocol/u)
  assert.match(enHtml, /Antigravity/u)

  const loadedHtml = renderToStaticMarkup(
    <LanguageProvider store={createLanguageStore(null)}>
      <McpSettingsSection
        initialInfo={{
          enabled: true,
          allowGeneration: true,
          endpointUrl: 'http://127.0.0.1:8787/mcp',
          port: 8787,
          stdioScriptPath: 'F:\\CanAI\\server\\bin\\canai-mcp.mjs',
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
          skillPath: 'F:\\CanAI\\packages\\mcp-skill\\SKILL.md',
          dataDir: 'F:\\CustomData',
          toolCount: 27,
          activeSessions: [
            { id: 's1', clientName: 'Cursor', createdAt: 1, lastSeen: 2 },
            { id: 's2', clientName: 'Cursor', createdAt: 2, lastSeen: 3 },
            { id: 's3', clientName: 'Antigravity', createdAt: 3, lastSeen: 4 },
          ],
        }}
      />
    </LanguageProvider>,
  )
  assert.match(loadedHtml, /Cursor \/ HTTP/u)
  assert.match(loadedHtml, /Antigravity \(HTTP\)/u)
  assert.match(loadedHtml, /Antigravity \(stdio\)/u)
  assert.match(loadedHtml, /Claude Desktop \(stdio\)/u)
  assert.match(loadedHtml, /Connected clients.*Cursor \(2\), Antigravity/u)
  assert.match(loadedHtml, /Disconnect all/u)
  assert.equal(formatConnectedClients([{ id: 's1', clientName: 'Cursor', createdAt: 1, lastSeen: 2 }]), 'Cursor')
  assert.match(loadedHtml, /Agent playbook \(SKILL\.md\)/u)
  assert.match(loadedHtml, /SKILL\.md/u)

  const ruStore = createLanguageStore({
    getItem: () => 'ru',
    setItem: () => {},
  })
  const ruHtml = renderToStaticMarkup(
    <LanguageProvider store={ruStore}>
      <McpSettingsSection
        initialInfo={{
          enabled: true,
          allowGeneration: true,
          endpointUrl: 'http://127.0.0.1:8787/mcp',
          port: 8787,
          stdioScriptPath: 'F:\\CanAI\\server\\bin\\canai-mcp.mjs',
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
          skillPath: 'F:\\CanAI\\packages\\mcp-skill\\SKILL.md',
          dataDir: null,
          toolCount: 27,
          activeSessions: [],
        }}
      />
    </LanguageProvider>,
  )
  assert.match(ruHtml, /Внешний ИИ \(MCP\)/u)
  assert.match(ruHtml, /Позволяет внешнему ИИ-клиенту/u)
  assert.match(ruHtml, /Инструкция для агента \(SKILL\.md\)/u)
  assert.match(ruHtml, /Скопировать путь/u)
  assert.doesNotMatch(ruHtml, /Отключить все/u)

  const ruWithSessionsHtml = renderToStaticMarkup(
    <LanguageProvider store={ruStore}>
      <McpSettingsSection
        initialInfo={{
          enabled: true,
          allowGeneration: true,
          endpointUrl: 'http://127.0.0.1:8787/mcp',
          port: 8787,
          stdioScriptPath: 'F:\\CanAI\\server\\bin\\canai-mcp.mjs',
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
          skillPath: 'F:\\CanAI\\packages\\mcp-skill\\SKILL.md',
          dataDir: null,
          toolCount: 27,
          activeSessions: [{ id: 's1', clientName: 'Cursor', createdAt: 1, lastSeen: 2 }],
        }}
      />
    </LanguageProvider>,
  )
  assert.match(ruWithSessionsHtml, /Отключить все/u)

  const fallbackEnHtml = renderToStaticMarkup(
    <LanguageProvider store={createLanguageStore(null)}>
      <McpSettingsSection
        initialInfo={{
          enabled: true,
          allowGeneration: false,
          endpointUrl: 'http://127.0.0.1:8788/mcp',
          port: 8788,
          stdioScriptPath: 'F:\\CanAI\\server\\bin\\canai-mcp.mjs',
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
          skillPath: 'F:\\CanAI\\packages\\mcp-skill\\SKILL.md',
          dataDir: null,
          toolCount: 27,
          activeSessions: [],
        }}
      />
    </LanguageProvider>,
  )
  assert.match(fallbackEnHtml, /fallback port 8788/u)

  const fallbackRuHtml = renderToStaticMarkup(
    <LanguageProvider store={ruStore}>
      <McpSettingsSection
        initialInfo={{
          enabled: true,
          allowGeneration: false,
          endpointUrl: 'http://127.0.0.1:8788/mcp',
          port: 8788,
          stdioScriptPath: 'F:\\CanAI\\server\\bin\\canai-mcp.mjs',
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
          skillPath: 'F:\\CanAI\\packages\\mcp-skill\\SKILL.md',
          dataDir: null,
          toolCount: 27,
          activeSessions: [],
        }}
      />
    </LanguageProvider>,
  )
  assert.match(fallbackRuHtml, /резервном порту 8788/u)
})
