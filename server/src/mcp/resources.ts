import { boardViewport, listBoardHolders } from '../boardPresence.js'
import { applyRuntimeCatalogOverlay, catalogLibrary } from '../catalogLibrary.js'
import { config } from '../config.js'
import { isSafeProjectId, listProjects, loadProjectSnapshot } from '../projects.js'
import { editionCatalogDefaults, syncEditionModelVisibility } from '../routesEditionAdapter.js'
import { loadSettings } from '../settings.js'
import { workflowStore } from '../workflows.js'
import { activeBoardIdSet, computeBounds, computeFreeRegions, normalizeSnapshot, readBoardSelection } from './boardHelpers.js'
import { GUIDE_TOPICS, isGuideTopic, mcpSkillFilePath, readGuideTopic } from './guides.js'
import { loadImageAsMcpBlock } from './previewRenderer.js'
import type { McpPrompt, McpResource, McpResourceTemplate } from './types.js'

export { mcpSkillFilePath }

export const MCP_RESOURCES: McpResource[] = [
  {
    uri: 'canai://status',
    name: 'CanAI Studio Status',
    description: 'Server mode, fal.ai readiness, MCP permissions, and open boards.',
    mimeType: 'application/json',
  },
  {
    uri: 'canai://boards',
    name: 'CanAI Boards Index',
    description: 'All local CanAI canvas boards with IDs, names, revisions, and open status.',
    mimeType: 'application/json',
  },
  {
    uri: 'canai://models',
    name: 'CanAI Model Catalog',
    description: 'Curated fal.ai generation models and default slots.',
    mimeType: 'application/json',
  },
  {
    uri: 'canai://macros',
    name: 'CanAI Workflow Macros',
    description: 'Saved node workflow macros.',
    mimeType: 'application/json',
  },
  {
    uri: 'canai://guide',
    name: 'CanAI Studio Playbook (Agent Skill)',
    description: 'Workflow guide for external AI agents: briefs, Seedance shotlists, 3x3 nine-grid, Motion.md code-video & 3D engines, sequence export, layout, and FFmpeg tools.',
    mimeType: 'text/markdown',
  },
]

export const MCP_RESOURCE_TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: 'canai://guide/{topic}',
    name: 'CanAI Studio Topic Guide',
    description: `Focused section of the CanAI Studio playbook by topic (${GUIDE_TOPICS.join(', ')}).`,
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'canai://boards/{boardId}',
    name: 'CanAI Board Snapshot',
    description: 'Full canvas items, pending jobs, pins, camera, and bounds for a board.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'canai://boards/{boardId}/items/{itemId}',
    name: 'CanAI Board Item',
    description: 'Metadata (or image bytes for images) of a single item on a board.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'canai://boards/{boardId}/items/{itemId}/preview',
    name: 'CanAI Board Item Preview',
    description: 'Rendered WebP preview image of a single image item on a board.',
    mimeType: 'image/webp',
  },
]

export async function readMcpResource(uri: string): Promise<{
  contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }>
}> {
  if (uri === 'canai://status') {
    const [settings, projects] = await Promise.all([loadSettings(), listProjects()])
    const existingBoardIds = new Set(projects.map((p) => p.id))
    const holderById = new Map(listBoardHolders().map((h) => [h.projectId, h.holder]))
    const openIds = [...activeBoardIdSet()].filter((id) => existingBoardIds.has(id))
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({
          mockMode: config.mockMode,
          falConfigured: Boolean(config.falKey),
          mcpEnabled: settings.mcpEnabled !== false,
          mcpAllowGeneration: settings.mcpAllowGeneration === true,
          openBoards: openIds.map((projectId) => ({
            projectId,
            holder: holderById.get(projectId) ?? null,
          })),
        }, null, 2),
      }],
    }
  }
  if (uri === 'canai://boards') {
    const projects = await listProjects()
    const openIds = activeBoardIdSet()
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(projects.map((p) => ({
          boardId: p.id,
          name: p.name,
          revision: p.revision,
          pinned: p.pinned,
          updatedAt: p.updatedAt,
          isOpen: openIds.has(p.id),
        })), null, 2),
      }],
    }
  }
  if (uri === 'canai://models') {
    await syncEditionModelVisibility()
    const view = catalogLibrary.view()
    const effectiveModels = applyRuntimeCatalogOverlay(view.models)
    const defaults = editionCatalogDefaults(view.defaults, effectiveModels)
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({
          defaults,
          models: effectiveModels.filter((m) => m.lifecycle !== 'disabled').map((m) => ({
            id: m.id,
            name: m.name,
            kind: m.kind,
            refs: Boolean(m.refs),
            videoRefs: Boolean(m.videoRefs),
          })),
        }, null, 2),
      }],
    }
  }
  if (uri === 'canai://macros') {
    const macros = await workflowStore.listMacros()
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(macros.map((m) => ({ id: m.id, name: m.name, slot: m.slot, scope: m.scope })), null, 2),
      }],
    }
  }
  if (uri === 'canai://guide') {
    const { markdown } = await readGuideTopic('full')
    return {
      contents: [{
        uri,
        mimeType: 'text/markdown',
        text: markdown,
      }],
    }
  }

  const guideTopicMatch = /^canai:\/\/guide\/([^/]+)$/u.exec(uri)
  if (guideTopicMatch) {
    const rawTopic = decodeURIComponent(guideTopicMatch[1]!)
    if (!isGuideTopic(rawTopic)) {
      throw new Error(`Unknown guide topic "${rawTopic}". Available: ${GUIDE_TOPICS.join(', ')}`)
    }
    const guide = await readGuideTopic(rawTopic)
    return {
      contents: [{
        uri,
        mimeType: 'text/markdown',
        text: guide.markdown,
      }],
    }
  }

  const itemPreviewMatch = /^canai:\/\/boards\/([^/]+)\/items\/([^/]+)\/preview$/u.exec(uri)
  if (itemPreviewMatch) {
    const boardId = decodeURIComponent(itemPreviewMatch[1]!)
    const itemId = decodeURIComponent(itemPreviewMatch[2]!)
    if (!isSafeProjectId(boardId)) throw new Error('Invalid boardId')
    const loaded = await loadProjectSnapshot(boardId)
    if (!loaded) throw new Error('Board not found')
    const snap = normalizeSnapshot(loaded.snapshot)
    const item = snap.items.find((entry) => entry.id === itemId) ?? snap.archive.find((entry) => entry.id === itemId)
    if (!item || item.kind !== 'image' || typeof item.src !== 'string') {
      throw new Error('Image preview unavailable for this item')
    }
    const img = await loadImageAsMcpBlock(item.src, 1024)
    if (!img) throw new Error('Could not render image preview')
    return {
      contents: [{ uri, mimeType: img.mimeType, blob: img.data }],
    }
  }

  const itemMatch = /^canai:\/\/boards\/([^/]+)\/items\/([^/]+)$/u.exec(uri)
  if (itemMatch) {
    const boardId = decodeURIComponent(itemMatch[1]!)
    const itemId = decodeURIComponent(itemMatch[2]!)
    if (!isSafeProjectId(boardId)) throw new Error('Invalid boardId')
    const loaded = await loadProjectSnapshot(boardId)
    if (!loaded) throw new Error('Board not found')
    const snap = normalizeSnapshot(loaded.snapshot)
    const item = snap.items.find((entry) => entry.id === itemId) ?? snap.archive.find((entry) => entry.id === itemId)
    if (!item) throw new Error('Item not found')
    const contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> = [{
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(item, null, 2),
    }]
    if (item.kind === 'image' && typeof item.src === 'string') {
      const img = await loadImageAsMcpBlock(item.src, 1024)
      if (img) contents.push({ uri: `${uri}/preview`, mimeType: img.mimeType, blob: img.data })
    }
    return { contents }
  }

  const boardMatch = /^canai:\/\/boards\/([^/]+)$/u.exec(uri)
  if (boardMatch) {
    const boardId = decodeURIComponent(boardMatch[1]!)
    if (!isSafeProjectId(boardId)) throw new Error('Invalid boardId')
    const loaded = await loadProjectSnapshot(boardId)
    if (!loaded) throw new Error('Board not found')
    const snap = normalizeSnapshot(loaded.snapshot)
    const selection = await readBoardSelection(boardId, snap)
    const liveViewport = boardViewport(boardId)
    const bounds = computeBounds([...snap.items, ...snap.pending])
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({
          boardId,
          revision: loaded.revision,
          selectedIds: selection.selectedIds,
          viewportBounds: liveViewport?.bounds ?? null,
          bounds,
          freeRegions: computeFreeRegions(bounds),
          ...snap,
        }, null, 2),
      }],
    }
  }

  throw new Error(`Unknown MCP resource URI: ${uri}`)
}

export const MCP_PROMPTS: McpPrompt[] = [
  {
    name: 'organize_board',
    title: 'Organize Canvas Board',
    description: 'Inspect a CanAI board visually and arrange items into clean semantic groups with labels.',
    arguments: [{ name: 'boardId', description: 'Optional target board ID.', required: false }],
  },
  {
    name: 'create_storyboard',
    title: 'Build Visual Storyboard',
    description: 'Plan shot cards and generate visual frames arranged cleanly across the canvas.',
    arguments: [
      { name: 'topic', description: 'Concept or script for the storyboard.', required: true },
      { name: 'boardId', description: 'Optional target board ID.', required: false },
    ],
  },
  {
    name: 'critique_canvas',
    title: 'Visual Layout Critique',
    description: 'Render the board preview, inspect items, and suggest concrete visual/layout improvements.',
    arguments: [{ name: 'boardId', description: 'Optional target board ID.', required: false }],
  },
  {
    name: 'brief_to_production',
    title: 'Turn Local Brief Into Board Plan',
    description: 'Read a local project brief or folder with your own tools, place structured brief/shot cards and originals onto a board, and prepare generation.',
    arguments: [
      { name: 'briefSource', description: 'Local folder path or brief file path to analyze.', required: true },
      { name: 'boardId', description: 'Optional target board ID.', required: false },
    ],
  },
  {
    name: 'import_folder_to_board',
    title: 'Import Local Folder Assets',
    description: 'Inspect a local directory with your own tools, import selected originals via canvas_add_media, label sections, and arrange cleanly.',
    arguments: [
      { name: 'folderPath', description: 'Local directory path containing source images, videos, or audio.', required: true },
      { name: 'boardId', description: 'Optional target board ID.', required: false },
    ],
  },
  {
    name: 'motion_video_to_canvas',
    title: 'Render Code-Video or 3D Scene Onto Canvas',
    description: 'Read board assets via localPath, author an editable Motion.md plan card, render with HyperFrames/OpenMotion/hand-drawn/procedural-film/Tesseract/Sculta, and import the result live onto the board.',
    arguments: [
      { name: 'brief', description: 'Goal, format, duration, and visual direction for the video or 3D scene.', required: true },
      { name: 'engine', description: 'Optional preferred engine (e.g. hyperframes, openmotion, hand-drawn, procedural-film, tesseract, sculta).', required: false },
      { name: 'boardId', description: 'Optional target board ID.', required: false },
    ],
  },
  {
    name: 'export_board_sequence',
    title: 'Assemble or Export Board Video Sequence',
    description: 'Inspect video and audio clips on a board and run canvas_export_sequence to assemble an MP4 on the canvas or export Premiere XML / EDL.',
    arguments: [
      { name: 'format', description: 'Optional output format: mp4, premiere_xml, or edl.', required: false },
      { name: 'boardId', description: 'Optional target board ID.', required: false },
    ],
  },
]

export function getMcpPrompt(name: string, args: Record<string, string> = {}): {
  description: string
  messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>
} {
  const boardHint = args.boardId ? ` on board "${args.boardId}"` : ''
  if (name === 'organize_board') {
    return {
      description: 'Inspect and organize a CanAI canvas board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Inspect the CanAI canvas${boardHint} using canvas_get_board and canvas_render_preview. Group related items cleanly with canvas_arrange_items, add concise section headers with canvas_add_text if helpful, and finish with canvas_focus_viewport(mode="fit") and canvas_render_preview to verify the final layout.`,
        },
      }],
    }
  }
  if (name === 'create_storyboard') {
    const topic = args.topic?.trim()
    if (!topic) {
      throw new Error('Argument "topic" is required for prompt "create_storyboard"')
    }
    return {
      description: 'Create a visual storyboard on a CanAI board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Create a 4-shot storyboard${boardHint} about: ${topic}. First inspect available models with canvas_list_models, create scene description cards via canvas_add_text, generate key frames via canvas_generate (or place notes if generation is disabled), arrange shots cleanly in a row/grid, and preview the final board with canvas_render_preview.`,
        },
      }],
    }
  }
  if (name === 'critique_canvas') {
    return {
      description: 'Critique visual layout and content on a CanAI board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Call canvas_render_preview and canvas_get_board${boardHint}. Review spacing, alignment, visual hierarchy, and image/text balance, then report specific actionable improvements (referencing exact itemIds).`,
        },
      }],
    }
  }
  if (name === 'brief_to_production') {
    const briefSource = args.briefSource?.trim()
    if (!briefSource) {
      throw new Error('Argument "briefSource" is required for prompt "brief_to_production"')
    }
    return {
      description: 'Read a local brief/folder and set up a CanAI production board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Read the local brief or folder at "${briefSource}" using your own file/document tools. Call canvas_status and canvas_list_models, summarize key brief constraints and the shot list onto the CanAI board${boardHint} with canvas_add_text, import verified logo/product/reference originals from disk using canvas_add_media(filePath=...), confirm paid generation scope/cost with the user before calling canvas_generate, and verify the board with canvas_render_preview.`,
        },
      }],
    }
  }
  if (name === 'import_folder_to_board') {
    const folderPath = args.folderPath?.trim()
    if (!folderPath) {
      throw new Error('Argument "folderPath" is required for prompt "import_folder_to_board"')
    }
    return {
      description: 'Import media assets from a local folder onto a CanAI board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Inspect the files in "${folderPath}" using your own filesystem tools. Import selected images, videos, or audio onto the CanAI board${boardHint} via canvas_add_media(filePath=...), add concise section headers with canvas_add_text, organize items with canvas_arrange_items, and verify with canvas_focus_viewport(mode="fit") and canvas_render_preview.`,
        },
      }],
    }
  }
  if (name === 'motion_video_to_canvas') {
    const brief = args.brief?.trim()
    if (!brief) {
      throw new Error('Argument "brief" is required for prompt "motion_video_to_canvas"')
    }
    const engineHint = args.engine?.trim() ? ` using ${args.engine.trim()}` : ''
    return {
      description: 'Author Motion.md and render a code-video or 3D asset onto a CanAI board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Read canai://guide, then inspect the CanAI board${boardHint} with canvas_get_board and canvas_get_item (using read-only localPath for existing media). Create or update an editable "Motion.md" text card on the board for: ${brief}. Render the motion video or 3D views locally${engineHint} in your working directory (confirming with the user first if any paid canvas_generate assets are needed), import the output back onto the board with canvas_add_media(filePath=...), arrange cleanly with canvas_arrange_items, and verify with canvas_focus_viewport(mode="fit") and canvas_render_preview.`,
        },
      }],
    }
  }
  if (name === 'export_board_sequence') {
    const formatHint = args.format?.trim() || 'mp4'
    return {
      description: 'Assemble clips or export an NLE sequence from a CanAI board',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `Inspect the video and audio items on the CanAI board${boardHint} with canvas_get_board and canvas_render_preview, confirm clip ordering and trims, and run canvas_export_sequence with format="${formatHint}" (placing the assembled MP4 onto the board or returning the Premiere XML / EDL and mediaFiles manifest).`,
        },
      }],
    }
  }
  throw new Error(`Unknown prompt: ${name}`)
}
