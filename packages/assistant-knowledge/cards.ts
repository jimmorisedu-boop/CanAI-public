/** Reviewed general advice adapted from six curated PromptBase pages; no model limits or private data. */
export const PROMPTBASE_KNOWLEDGE_REVISION = '2026-12-10.1'
export const PROMPTBASE_CARDS = [
  {
    "id": "localized-image-edit",
    "topic": "image-edit",
    "title": "Keep image edits focused",
    "guidance": [
      "State the requested localized change separately from the important elements to preserve, and describe a plausible fill if removing something.",
      "Treat preservation as an aim, not a guarantee of pixel-identical output."
    ],
    "sourcePath": "techniques/surgical-image-edit.md",
    "sourceTitle": "Точечная правка изображения — одно изменение и сохранение остального",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "nano-banana",
      "flux"
    ],
    "sourceSha256": "7778aae6e97a7558c2b817c09ff38a2d124bc6e351f8e80559d37ca014dc9bc2"
  },
  {
    "id": "avoid-restating-reference-content",
    "topic": "image-edit",
    "title": "Describe the change to a reference",
    "guidance": [
      "When a reference is actually attached, describe the requested change or its relationship to other submitted references instead of narrating existing content back into the prompt.",
      "If no reference was submitted, describe the desired scene directly."
    ],
    "sourcePath": "techniques/dont-redescribe-the-reference.md",
    "sourceTitle": "Не переописывать то, что уже есть в референсе",
    "sourceConfidence": "probable",
    "sourceAuthority": "canon",
    "sourceVerifiedOn": "kling @ 2026-08-22",
    "sourceModels": [
      "kling",
      "nano-banana",
      "higgsfield"
    ],
    "sourceSha256": "306c2ad99ce186d752191282d6ca4c1ebcc2ca2d25de7d4b268f7cde33dadb50"
  },
  {
    "id": "scope-references-to-shot",
    "topic": "reference-roles",
    "title": "Scope references to the current shot",
    "guidance": [
      "For multi-shot requests, describe only the relevant roles of submitted references in each shot's prompt.",
      "Omitting a role does not remove a file from the app's attachments; never claim that a reference was detached."
    ],
    "sourcePath": "techniques/current-shot-reference-scope.md",
    "sourceTitle": "Активные референсы только текущего кадра",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "higgsfield",
      "veo-3"
    ],
    "sourceSha256": "16bc17feba6fb6ec78a9155490e26ca670df732cb75f11c06b6864a4f2c91cd5"
  },
  {
    "id": "describe-observable-details",
    "topic": "preflight",
    "title": "Prefer observable details",
    "guidance": [
      "Replace vague mood or quality words with observable action, position, material, or sensory cues when those details matter to the brief.",
      "Keep details tied to the requested result instead of adding descriptions for their own sake."
    ],
    "sourcePath": "techniques/write-the-visible.md",
    "sourceTitle": "Писать видимое, а не подразумеваемое",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "higgsfield"
    ],
    "sourceSha256": "1950bd5317be0a960af3377011497e11be2c7784e7603f66be1ecec3f0a131e1"
  },
  {
    "id": "assign-reference-roles",
    "topic": "reference-roles",
    "title": "Give each reference a distinct role",
    "guidance": [
      "For each actually submitted reference, state the intended contribution, such as appearance, clothing, setting, or camera movement, and keep roles distinct.",
      "Do not infer an asset's contents from its filename or imply inspection when its content is unavailable."
    ],
    "sourcePath": "antipatterns/vague-reference-role.md",
    "sourceTitle": "Размытое назначение роли референса",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "kling",
      "wan",
      "veo-3",
      "nano-banana",
      "happywan"
    ],
    "sourceSha256": "fc8f1e8794318e4bf28294ede8add9399c68f27959302d7761ccb00f0264e963"
  },
  {
    "id": "preflight-prompt-review",
    "topic": "preflight",
    "title": "Review prompt consistency",
    "guidance": [
      "Before returning a generation prompt, check that the requested change is clear, reference roles do not conflict, actions are physically plausible, and camera, lighting, contact, and timing instructions agree.",
      "Apply platform-specific constraints only when known for the selected model and mode."
    ],
    "sourcePath": "techniques/pre-flight-prompt-audit.md",
    "sourceTitle": "Предполетный аудит и линтинг промпта (Pre-Flight Prompt Audit / Filmcheck)",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "kling",
      "wan",
      "veo-3"
    ],
    "sourceSha256": "9ae4ce0d323f589e02e79a6a51e13bb7da66dbcc2d413a3e0fff176a6a328603"
  }
] as const

export const STUDIO_SKILL_CARDS = [
  {
    "id": "seedance-shotlist-directing",
    "topic": "video-directing",
    "title": "Structure Seedance multi-shot prompts",
    "guidance": [
      "For multi-shot Seedance video prompts, keep a shared style prefix across shots and specify explicit focal lengths (such as 24mm, 35mm, or 50mm), camera movement physics, object weight, and contact shadows instead of generic cinematic adjectives.",
      "Bind each submitted reference to a distinct role using @1/@2 tokens in attachment order, and scope each clip to a focused 4–15 second beat to limit identity and physics drift."
    ],
    "sourcePath": "techniques/seedance-shotlist-directing.md",
    "sourceTitle": "Режиссёрский шотлист Seedance — единый стиль, оптика, физика и роли @1/@2",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5"
    ],
    "sourceSha256": "0b0019b60491b3668d6660161b9c8a990a560a664e6b5c9e1e7ea06658117647"
  },
  {
    "id": "nine-grid-storyboard-sheet",
    "topic": "storyboard",
    "title": "Anchor 3x3 nine-grid storyboards to cell 1",
    "guidance": [
      "When the user explicitly asks for a 3x3 nine-grid storyboard clip (3–15s), design one 3x3 keyframe sheet as visual DNA plus one animation prompt that anchors frame 1 to cell 1 (top-left) rather than a raw identity portrait, and forbids grid borders, panel numbers, or comic-page panning.",
      "For Seedance or MiniMax H3 image-to-video, pair the 3x3 beat timing with clear soundscape, dialogue/lip-sync, and music cues within the selected model's actual duration and reference limits."
    ],
    "sourcePath": "techniques/nine-grid-storyboard-sheet.md",
    "sourceTitle": "Раскадровка 3×3 (Nine-Grid) — один лист ключевых кадров и якорь первого кадра",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "minimax-h3",
      "nano-banana"
    ],
    "sourceSha256": "3954373a020e007a23a73754845ca550568f650881d15d161e4ce1369faa9d95"
  },
  {
    "id": "continuity-lock-passport",
    "topic": "continuity",
    "title": "Keep a verbatim continuity lock across shots",
    "guidance": [
      "For multi-shot stories, series, or episodes, define a verbatim continuity-lock passport line for each recurring character, wardrobe, prop, and location, and paste that exact wording unchanged into every dependent shot prompt.",
      "Verify recurring character, wardrobe, and location locks across the full shot list before proposing generation cards so later shots do not drift."
    ],
    "sourcePath": "techniques/continuity-lock-passport.md",
    "sourceTitle": "Continuity Lock — дословная паспортная строка персонажа, одежды и локации",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "nano-banana",
      "veo-3"
    ],
    "sourceSha256": "6206580018fbe24d7c6ad1ee413ae4c2759422c17d0e947d0510bb40b0224490"
  },
  {
    "id": "montage-shot-progression",
    "topic": "editing",
    "title": "Plan cut-ready shot progression and screen direction",
    "guidance": [
      "When planning multi-shot scenes or storyboards, vary adjacent shots by a clear framing step and camera angle shift (at least 30 degrees) while keeping the 180-degree axis and eye-line consistent so consecutive cuts read smoothly instead of feeling like accidental jump cuts.",
      "Design clean cut points (cut on action, match cuts, or intentional framing contrast) and leave brief motion handles at clip boundaries when shots will be trimmed or assembled into a sequence."
    ],
    "sourcePath": "techniques/montage-shot-progression.md",
    "sourceTitle": "Монтажная грамотность шотлиста — шаг крупности, правило 30° и ось 180°",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "kling",
      "veo-3",
      "minimax-h3"
    ],
    "sourceSha256": "145498b108b73aa70ed5c4b88b42e4993d6cd5fd91820ca02fa23d8da3124ff6"
  },
  {
    "id": "montage-pacing-and-sound-bridges",
    "topic": "editing",
    "title": "Match cut rhythm and audio bridges to the genre",
    "guidance": [
      "Pace shot durations to story beats — hold establishing or emotional beats longer, tighten cuts during escalation, open vertical 9:16 edits with a clear visual hook in the first 1–2 seconds, and plan J-cut or L-cut sound bridges where dialogue, ambience, or music leads across edits.",
      "Separate accidental continuity errors from deliberate stylistic choices: breaking an editing rule works only when motivated by emotion or tension and held long enough for the viewer to read it."
    ],
    "sourcePath": "techniques/montage-pacing-and-sound-bridges.md",
    "sourceTitle": "Ритм монтажа, J/L-cut и жанровая динамика (трейлер, клип, вертикалка 9:16)",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "kling",
      "veo-3",
      "minimax-h3"
    ],
    "sourceSha256": "474f0a790a73709034a775d3b2b487849d1c4d1392521c199b305e342fa4fbb3"
  },
  {
    "id": "vfx-shot-animation-pipeline",
    "topic": "vfx-animation",
    "title": "Separate AI generation from deterministic 2.5D, loop, and alpha VFX",
    "guidance": [
      "For still-image/panorama 2.5D animation (parallax layers, water, clouds, fog, smoke), seamless looping backgrounds, or FX overlays requiring true alpha transparency (A=0) or camera tracking, distinguish what AI video generation can approximate on Canvas from deterministic shader/compositing workflows (OpenGL/GLSL, Tesseract WGSL, Blender) run via an external MCP client.",
      "When preparing source plates for animated VFX or seamless loops, keep clean lighting and uncluttered edges, check the N-1 to 0 loop seam explicitly, and never treat a black background or additive blend as a true alpha matte."
    ],
    "sourcePath": "techniques/vfx-shot-animation-pipeline.md",
    "sourceTitle": "2.5D и процедурная VFX-анимация — чистая альфа, бесшовные петли и трекинг",
    "sourceConfidence": "probable",
    "sourceAuthority": "supporting",
    "sourceVerifiedOn": "",
    "sourceModels": [
      "seedance-2",
      "seedance-2-5",
      "kling",
      "nano-banana"
    ],
    "sourceSha256": "ad0ad4e2d6b00baef9ef3a324769dd1444550ce4d3d8037c06f13c7c602cf59b"
  }
] as const

export const ALL_ASSISTANT_KNOWLEDGE_CARDS = [...PROMPTBASE_CARDS, ...STUDIO_SKILL_CARDS] as const
