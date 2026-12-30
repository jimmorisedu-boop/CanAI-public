---
name: canai-studio-mcp
description: Operate CanAI infinite-canvas boards over MCP — read local folders, briefs (PDF/PPTX/DOCX/video), import verified originals, build multi-shot storyboards, organize layouts, run free local FFmpeg operations, and trigger saved workflow macros with live SSE sync to Desktop and iPad.
---

# CanAI Studio Playbook (External AI over MCP)

Use this playbook whenever you connect to CanAI over MCP to handle local project folders, briefs, multi-shot production, visual curation, or batch board edits. You can also load focused sections via `canvas_get_guide({ topic })` (`core`, `briefs-media`, `storyboard-seedance`, `layout-visual-qc`, `ffmpeg-macros`, `motion-external-engines`, `sequence-export`, `full`) or resource `canai://guide/{topic}`.

## 1. Session Bootstrap & Spending Safety

1. Always call `canvas_status` first to check `mockMode`, `falConfigured`, `mcpEnabled`, `mcpAllowGeneration`, and `openBoards`. (`mcpAllowGeneration` defaults to `false` until enabled in `Settings → MCP`.)
2. Call `canvas_list_boards` and `canvas_get_board` to inspect existing boards, cards, current UI selection (`selectedIds`), and current UI viewport (`viewportBounds`).
   - `boardId` accepts either a raw board ID or a CanAI board URL (`?project=<boardId>`). If `boardId` is omitted in board tools, CanAI targets the single open board (or single existing board). Pass an explicit `boardId` when multiple boards exist.
   - Board tools return `boardUrl` — share it as a clickable link when presenting a created or updated board.
   - Whenever the user refers to **"this" / "these" / "selected" / «выделенное»**, call `canvas_get_board(selectedOnly=true)` (and optionally `canvas_render_preview(selectedOnly=true)`) to target the exact items selected on Desktop or iPad; fall back to `mark` group numbers or pinned `assets` if `selectedIds` is empty.
   - Whenever the user refers to **"what's on screen" / "this view" / «то, что на экране»**, pass `viewportOnly=true` to `canvas_get_board` or `canvas_render_preview`.
3. **Never start paid AI generations (`canvas_generate`) or paid macros (`canvas_run_macro`) without explicit user confirmation** unless `mockMode` is `true`.
4. Before any `canvas_generate` call, inspect `canvas_list_models` for exact `id`, parameter schema (`params`), `englishPromptOnly`, and reference limits (`maxImageRefs`, `maxVideoRefs`, `maxAudioRefs`, `maxTotalRefs`).

## 2. Visual Perception Honesty & Screenshot Discipline

- Metadata fields (`name`, `prompt`, `text`, filenames, dimensions) are **not** visual perception.
- Call `canvas_get_item(itemId=..., includeImage=true)` to inspect individual images in detail before critiquing or editing them (or `includeAudio=true` / `transcribe=true` for audio and voice notes).
- Call `canvas_get_notes` to inspect all voice notes and hand-drawn ink annotations resolved to their target items (`byTargetItem` + `unattachedVoiceNotes` + `freehandInkGroups`), extract audio `localPath`s or native audio blocks (`includeAudio=true`), run on-demand speech recognition (`transcribeMissing=true` or `canvas_transcribe_audio`), or render a cropped annotated preview (`includeAnnotatedPreview=true`).
- Call `canvas_render_preview` to inspect board composition, spacing, overlaps, and visual hierarchy as a composite overview image (supports `format="webp"` or `"jpeg"` for lighter token usage on photo-heavy boards, and `region` crops for fine detail).
- **Milestone screenshot discipline**: inspect at the first meaningful composition milestone and at the final result — do not take redundant full-board screenshots after every repetitive card addition. Confirm clear visual hierarchy, no clipping, no unintended overlaps, and no missing/truncated images before reporting completion.
- Never claim to have seen an image, video frame, or slide layout unless you actually inspected it via MCP or your own multimodal tools.

## 3. Local Project Folders, Briefs & Originals

CanAI delegates local filesystem exploration, document parsing, and multi-step production pipelines to external AI clients over MCP.

1. Read the user's local folder, briefs, PDFs, PPTX presentations, DOCX files, spreadsheets, or reference videos using your own agent filesystem/CLI/multimodal tools.
2. Distill requirements, constraints, target formats, and shot lists into structured text cards on the board with `canvas_add_text` (`name`, clear section titles, readable `fontSize`).
3. **Preserve verified brand originals**:
   - Import logos, packshots, reference photos, video clips, or audio directly from disk using `canvas_add_media(filePath=...)`.
   - Never ask a generation model to redraw an existing logo or packaging original from scratch when the file is on disk.
   - Use `canvas_manage_pins(action="pin", slot=0..7, itemId=...)` to place key reusable assets onto the board's Assets shelf.
4. For web links (`http`/`https`), use `canvas_add_link` (optionally `resolvePreview=true`) or inspect/fetch with your own tools before importing verified media via `canvas_add_media`.

## 4. Multi-Shot Storyboards & Reference Discipline

1. Build the written production plan and shot cards first (`canvas_add_text`), confirm scope/cost with the user, and only then launch paid generation.
2. **Character consistency workflow**:
   - Generate or import one clean single casting portrait first (`canvas_generate` with `count=1`, `wait=true`, `includeImage=true`) — never a multi-panel collage or triptych unless requested.
   - Visually inspect the portrait and get confirmation before generating dependent shots.
   - Pass exact `referenceItemIds` in `canvas_generate` and cite them in `prompt` using `@1`, `@2` matching the exact order of `referenceItemIds`. Keep confirmed product/packshot references in the shots that need them.
3. Place and group generated frames cleanly with `canvas_arrange_items` (`mode="row"` or `"grid"`, `gap=32..48`) and verify the final board with `canvas_render_preview`.

## 5. Board Organization, Atomic Batches, Coordinates & Versions

- World coordinates `(x, y, w, h)` use world units where `+x` goes right and `+y` goes down.
- Always call `canvas_get_board` to inspect existing `items`, `pending` placeholders, `bounds`, `freeRegions` (`rightOfBoard`, `belowBoard`), and `viewportBounds` before choosing explicit coordinates (or pass `viewportOnly=true` to inspect the active screen).
- Prefer **`canvas_batch`** whenever adding or editing multiple cards, media items, arrangements, and pins together: all operations run inside a single atomic board transaction with `$ref` cross-references (`ref: "hero"`, `nearItemId: "$hero"`), optional `focusViewport` + `includePreview`, and full rollback + disk cleanup on failure.
- Omit `x` and `y` (or pass `nearItemId`) in `canvas_add_text`, `canvas_add_media`, `canvas_add_link`, and `canvas_generate` to let CanAI pick an overlap-free spot automatically.
- All placement, generation, arrangement, duplication, archive-restore, and move tools (`canvas_add_*`, `canvas_batch`, `canvas_generate`, `canvas_arrange_items`, `canvas_duplicate_items`, `canvas_restore_archived`, `canvas_update_items`) prevent overlapping occupied items and pending placeholders by default, returning `adjustedPosition`, `adjustedOffset`, or `adjustedItems` if coordinates were shifted. Pass `allowOverlap=true` only when intentional stacking/layering is desired.
- Use `canvas_update_items` for atomic batch moves, resizes, rotations, text edits, `fontSize`, `name`, `mark` (export group numbers `1..999`), or `muted`.
- Use `canvas_arrange_items` for clean `grid`, `row`, `column`, or edge/center alignment, and `canvas_reorder_items` for z-order (`front`, `back`, `forward`, `backward`).
- Prefer `canvas_delete_items(mode="archive")` over permanent deletion so items remain recoverable in CanAI's Archive (or restore them via `canvas_restore_archived`).
- For whole-board checkpoints or rollback after major edits, use `canvas_list_versions` and `canvas_restore_version` (creates a restored board copy without overwriting the active board).
- Every mutation syncs live to open Desktop and LAN iPad canvases via SSE. Finish major layout changes with `canvas_focus_viewport(mode="fit" | "reveal")` and `canvas_render_preview` so the user immediately sees the result.

## 6. Free Local FFmpeg Media Tools & Macros

- `canvas_media_op` runs locally for free (even when `mcpAllowGeneration` is `false`):
  - `probe_video`: inspect resolution, fps, duration, and audio tracks.
  - `detect_shots`: find cut timestamps in a video clip.
  - `extract_audio`: extract an audio track item onto the board.
  - `cut_video`: trim segments `[{ start, end }]` into new video cards.
  - `mux_audio`: combine a video card with an audio/video item's audio track.
- `canvas_list_macros` and `canvas_run_macro` discover and execute saved CanAI node workflows on a board with optional `referenceItemIds` (macro runs that trigger fal.ai nodes respect `mcpAllowGeneration`).

## 7. Seedance Shotlist, 3×3 Nine-Grid & Continuity Lock on Canvas

1. **Seedance Shotlist Directing**:
   - Keep a shared style prefix across shots and state explicit focal lengths (`24mm`, `35mm`, `50mm`), camera movement physics, weight, and contact shadows rather than generic adjectives.
   - Bind each reference by `@1`, `@2` matching `referenceItemIds` order and keep each clip focused on a 4–15 second beat.
2. **3×3 Nine-Grid Storyboard Mode** (for 3–15s Seedance 2.0/2.5 or MiniMax H3 clips when requested):
   - Generate one 3×3 keyframe sheet (`canvas_generate` image) representing the clip's visual DNA and beat progression.
   - Animate it with an explicit frame-1 anchor to cell 1 (top-left) rather than a raw identity portrait, and forbid grid borders, panel numbers, or comic-page panning.
3. **Continuity Lock**:
   - Store a verbatim `Continuity Lock` text card on the board (`canvas_add_text(name="Continuity Lock")`) with fixed character, wardrobe, prop, and location wording, and paste those exact descriptions unchanged into every dependent shot prompt.

## 8. External Code-Video, Motion Design, VFX & 3D Engines ↔ CanAI Canvas (`Motion.md` Live Loop)

CanAI serves as the visual hub for external code-video, procedural VFX, motion graphics, and 3D engines — including **HyperFrames**, **OpenMotion** (`Motion.md`), **vfx-shot-animation** (2.5D stills/panoramas, seamless loops, true-alpha FX overlays, GLSL/WGSL/Blender), **hand-drawn-canvas-animation**, **procedural-film**, **video-shotcraft**, **brag** (`/brag-slim`), **Tesseract**, **Raea**, **OpenMontage**, and **Sculta (Forma)** — without needing to bundle Chromium or GPL/AGPL engines inside CanAI:

1. **Read board assets via `localPath`**: call `canvas_get_item` to retrieve read-only disk paths (`localPath`) for images, video, or audio on the board. Treat `localPath` strictly as read-only — copy or read it into your agent workspace, never write inside CanAI's internal data directory.
2. **Maintain an editable `Motion.md` card on the board**: place the shot order, beat map, timings, transitions, copy, and sound cues in a named text card via `canvas_add_text(name="Motion.md")`. When the user edits `Motion.md` on Desktop or iPad and asks for revisions, re-read it with `canvas_get_item` and re-render only the changed scenes.
3. **Blend AI assets with `$0` deterministic renders**: generate missing hero stills, B-roll, TTS voiceover, or music via `canvas_generate` (after user confirmation), then render motion graphics, kinetic typography, Canvas 2D ink/pencil doodles (`hand-drawn-canvas-animation`), procedural JS + Web Audio (`procedural-film`), 2.5D/seamless-loop/true-alpha VFX (`vfx-shot-animation` verified via `check_loop.py` / `check_alpha.py` / `check_delivery.py`), or 3D studio views (`sculta` / Forma) locally in your agent workspace.
4. **Sculta (Forma) 3D → CanAI AI Restyle**: render clean orthographic/isometric PNG views in `sculta`, import them onto the board via `canvas_add_media(filePath=...)`, and pass them as `referenceItemIds` into `canvas_generate` (Nano Banana, Seedream, or Seedance) for geometry-consistent renders.
5. **Sync results live**: import finished MP4s, contact sheets, or 3D renders back onto the canvas with `canvas_add_media(filePath=..., nearItemId=...)`, arrange with `canvas_arrange_items`, and finish with `canvas_focus_viewport` + `canvas_render_preview`.

## 9. Sequence Assembly, Editing Craft & NLE Export (`canvas_export_sequence`)

- Pair with **`montage-craft`** when designing multi-shot cut progression (`180°`/`30°`, framing steps, `Cut on Action`, `Match Cut`, `J/L-cut` sound bridges), pacing by genre, or diagnosing why an edit does not cut together before running `canvas_export_sequence`.
- `canvas_export_sequence` runs locally for free (even when `mcpAllowGeneration` is `false`):
  - `format="mp4"` (default): trims and concatenates ordered board `clips` plus optional `audioTracks` (`cut` or `crossfade`) via FFmpeg and places the finished MP4 directly onto the open board (`placeResult=true`).
  - `format="premiere_xml"` or `format="edl"`: returns Premiere Pro FCP7 XML or CMX 3600 EDL timeline text together with a `mediaFiles` manifest mapping each board item to its `localPath` on disk.
