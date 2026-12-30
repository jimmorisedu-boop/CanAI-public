# Changelog

## 0.1.8

- Hardened the local MCP server and stdio bridge: fixed `HTTP 404` on
  `initialize`, added automatic active-port tracking in
  `server/bin/canai-mcp.mjs`, restored `Antigravity (HTTP)` and
  `Antigravity (stdio)` connection modes in `Settings → MCP`, protected loopback
  `/mcp` with a persistent local Bearer token (`server/data/mcp-token`,
  auto-loaded by the stdio bridge from `runtime-control.json`), and added
  voice/handwritten board notes support over MCP.
- Added canvas voice notes (hold `S` to record, card attachment connectors,
  transcription, and Undo-safe deletion).
- Expanded the fal.ai model catalog: FLUX.2 4MP (with automatic reference
  downscaling), FLUX 3.1, Muse 2, ElevenLabs v4 TTS, Seed Audio 1.5, Mirelo
  SFX 2.1, Google Lyria 3.5, `system_prompt` for Nano Banana 3,
  reference-aware model list filtering, and stronger duplicate-submit /
  paid-result recovery protection.
- Hardened local server security and validation: fail-closed LAN tablet daily
  limits and pre-parse auth checks, Ajv2020 object-body validation on active
  write routes, outgoing fetch timeouts, explicit `CANAI_ENABLE_AGENTS=1` gate
  (disabled by default), Cyrillic/space media path handling, and single-Undo
  batch media imports.
- Improved UX and accessibility: quiet daily update check in the top bar,
  unified modal focus engine and `Escape` handling, placement of new results
  above the Prompt bar, timeline focus and F2 editor improvements, and
  refreshed RU localization and Help docs.
- Verified local-edition source export, Gitleaks secret scan, Windows x64
  package build, launcher smoke tests, and automated test suites on Node.js
  22.23.1.

## 0.1.7

- Upgraded local MCP server with atomic `canvas_batch` (with `$ref` linking,
  rollback, disk cleanup, and `destructiveHint: true`), topic-routed playbook
  guides (`canvas_get_guide` / `canai://guide/{topic}`), live UI `viewportOnly`
  filtering/previews, `webp`/`jpeg` preview output, video poster & link
  thumbnail previews, and board version backup/restore (`canvas_list_versions`,
  `canvas_restore_version`).
- Hardened MCP reliability and live sync: unified overlap-safe placement for
  async MCP generation delivery, terminal error/cancel placeholder cleanup, safe
  `ink` archival/pinning guards, strict `duplicate_items` `$ref` validation,
  `boardUrl` support in `canvas_cancel_job` and `canvas_rename_board`, expanded
  structured `McpErrorCode` coverage, deferred live `fit` viewport sync after
  updates, and instant container-size viewport notifications.
- Verified local-edition source export, packaging checks, and automated test
  suites on Node.js 22.23.1.

## 0.1.6

- Removed the redundant "Ask Assistant" dropdown button from both the
  multi-selection toolbar and the single-item toolbar on the Canvas to keep
  floating toolbars shorter and cleaner.
- Fixed the top bar (`< CanAI` back button and top-bar controls) being blocked
  by `inert` while the comparison viewer (`CompareViewer` / `FacePickOverlay`)
  is open, and ensured leaving a board cleanly closes an active comparison
  session.
- Verified local-edition source export, packaging checks, and test suites on
  Node.js 22.23.1.

## 0.1.5

- Added a local MCP server (`Settings → MCP`) with a stdio bridge, live SSE
  board synchronization without locking open views, an opt-in generation gate,
  and a built-in agent playbook.
- Added multi-clip video sequence assembly via FFmpeg with Adobe Premiere XML
  and EDL export.
- Added a freehand drawing and handwritten notes tool directly on the Canvas.
- Expanded the fal.ai model catalog and updated parameter/pricing handling for
  ByteDance Seedance 2.5 (text, first/last frame, and up to 50 multimodal
  references), Happy Wan & Happy Wan Reference, FLUX 3 Max, H3 Max Reference
  to Video, Nano Banana 2.1, Nano Banana 3, Seedream 5.5, Krea V3 Edit, GPT
  Image 2.6, Claude Opus 5.5, and GPT-5.6 Sol.
- Upgraded the built-in Assistant with streaming responses and live step
  progress, automatic board memory, bundled PromptBase knowledge for local
  users, compact reference thumbnail cards, and clearer error reporting (while
  removing the heavy project-folder file agent and Agents panel in favor of
  MCP).
- Refreshed the UI with a studio light theme with red accents, unified
  desktop/tablet icons, and a temporary seasonal New Year WebGPU theme
  (fairy-light garland and fine snowfall) with a top-bar On/Off toggle.
- Added seamless same-browser board tab handoff ("Work here"), fullscreen video
  timeline and comparison refinements, refreshed Help topics, Windows
  launcher retry hardening on file locks, and security/stability audit fixes.
- Verified local-edition source export, packaging checks, and test suites on
  Node.js 22.23.1.

## 0.1.4

- Redesigned the desktop video timeline around a clean preview, centered
  transport controls, and a two-level track with a dedicated top scrubbing
  ruler, filmstrip, and speech waveform.
- Added live montage playback that automatically skips removed segments without
  mutating the source video until Apply edits is confirmed.
- Updated video editing shortcuts: **C** splits at the playhead, **X** removes
  or restores the current segment, **Q** / **W** ripple-trim the segment start
  or end, **F** toggles cropping, **S** captures a frame, **← / →** step by 1
  frame (**Shift** for 10), **↑ / ↓** jump between cuts, and **Alt + scroll**
  zooms the timeline in time with magnetic snap.
- Moved saved frames into a floating popover over the preview so opening or
  closing the shelf never shifts the transport bar, and removed the filename
  overlay from the video preview.

## 0.1.3

- Check for desktop updates in Settings → General → App updates.
- Save board edits and settings before installing, with guarded restart and
  rollback when an updated application cannot start.
- Local desktop updates use verified official release packages and preserve
  personal boards, media, keys, and portable tools.
- Saved video frames use a compact panel below the preview and retain the
  decoded image after seeking. Capturing frames alone no longer adds a video copy.
- Timeline edits persist when applied, and leaving with unapplied edits prompts
  for a decision.
- Updated the server query parser to its compatible security patch.

## 0.1.2

- Added Russian interface language alongside the default English interface.
- Switch instantly in Settings → General → Language, or Settings → Language on
  a tablet. Each device remembers its choice without changing board content,
  prompts, model identifiers, or other participants' preferences.
- Failed board imports retry temporary Windows file locks during rollback.
- Updated the Vite 6 build tool to its compatible security patch.

## 0.1.1 — release candidate

This release candidate refreshes the local edition release guidance for the
Windows package and aligns the Assistant documentation with its resizable panel
UI.

## 0.1.0 — release candidate

This release candidate collects the local CanAI studio, including:

- an infinite Canvas for image, video, audio, and text work;
- asynchronous Tasks with recovery after restart;
- Assistant conversations with references and prompt actions;
- Workflow/Macro editing and macro runs from Canvas;
- external image editing through the configured F2 editor;
- tablet access on the local network;
- portable Windows x64 and macOS Apple Silicon launchers.

The release candidate has no claimed release date. Platform verification and
distribution artifacts are recorded by the release workflow when a maintainer
runs it for a specific commit.

Release hardening includes:

- public source exports omit the private developer updater;
- tablet sign-out revokes its session, and turning access off revokes all devices;
- validated backup recovery preserves damaged files, protects media, and holds uncertain paid jobs for review;
- desktop and LAN tablet galleries show when recovered data needs review;
- release preparation can recover from finalization failures without replacing sealed archives;
- completed audio tasks return after reopening a board, including archived results.
