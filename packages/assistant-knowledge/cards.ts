/** Reviewed general advice adapted from six curated PromptBase pages; no model limits or private data. */
export const PROMPTBASE_KNOWLEDGE_REVISION = '2026-10-30.1'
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
    "sourceSha256": "a1e9d669c732b51707ffda9eebec745f4fd1a176053cbda8c87f484b2768b22a"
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
      "nano-banana"
    ],
    "sourceSha256": "43389c13ddc120b13d32a58b535b7a029940ea3f8a0417bde5757d77d3bc187a"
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
