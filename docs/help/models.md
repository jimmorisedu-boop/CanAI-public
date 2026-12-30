# Pick Auto or a model

Auto chooses a compatible catalog model; manual selection stays exactly as chosen.

**Category:** [Generate](./README.md#generate)

## Steps

### 1. Open or recover the model menu

Choose Auto to let CanAI resolve a model from the media type, references, and limits. If the list is empty, transient failures get a limited automatic retry; choose Retry models to start another load. The button is disabled while loading.

![Empty model list with Retry models, a disabled loading state, and the restored model selector](../../client/public/help/models-1.svg)

### 2. Choose manually

Choose a model and set its controls. GPT Image 2.6 Flare and Sunburst generate from text or edit 1–16 images. Add or remove references to switch modes. Reasoning: Low, Medium, High. Seedance 2.5: 4–30 seconds, 480p–1080p, up to 50 references.

![GPT Image 2.6 Flare and Sunburst: text-only generation or editing with 1–16 image references](../../client/public/help/models-2.svg)

### 3. Check support

Confirm the model supports your request. On desktop, the board saves the format with your prompt. When you reopen the board, the generator restores that format if the model supports it.

![The reopened board shows the saved video settings: 16:9, 5 seconds and audio off.](../../client/public/help/models-3.svg)

## Notes

- Unsupported references are reported instead of silently removed. GIF references use their first frame when a model accepts images.
- Local boards load this computer's CanAI catalog. Team-server boards load the catalog supplied by that server.
- Generation waits for a ready catalog; your prompt and selected references stay in place while it loads.
- When loading succeeds, the selector returns without a board reload, and no generation starts automatically.
- local submissions enter the queue without waiting for earlier image results. If the team queue is full, CanAI waits for a free slot and checks the price again before launch. If a price estimate expires before launch, CanAI refreshes it only when the approved price and contract still match. An increased or changed price requires a fresh user review.
- Failed generation cards are not relaunched automatically. Review the updated price and choose Generate again.
- Open More for Negative prompt. It starts as one line, grows as you type, and has Expand for longer text. Auto and 1K/2K modes keep their model-specific meaning; exact output dimensions may depend on the reference and model.
- System labels follow the selected interface language; model IDs, API values, and prompt text are preserved.
- GPT Image 2.6 shows fal’s historical average per request as an estimate. The actual charge depends on token usage, image size, quality, reasoning, prompt and references.
- GPT Image 2.6 Flare and Sunburst each appear once in the model menu. Without image references they generate from text; with images they use the matching edit mode. Local and team-server boards use the same model families.
- Bundled local and team catalogs include Seedream 5.5, Nano Banana 3, Happy Wan (first/last frame), Happy Wan Reference (image, video, and audio references), and FLUX 3 Max.
- Nano Banana 3 includes an optional System prompt field. An empty field is omitted from the provider request, and text you enter is preserved.
- In the Audio tab, available models adapt to the selected references: text/image shows Seed Audio 1.5 and Lyria 3.5 (music from text or an optional single image reference); audio adds SAM Audio track extraction; a selected video shows Mirelo SFX 2.1 (stereo SFX, prompt optional) and Seed Audio 1.5 video dubbing (video plus optional voice references).

## Related topics

- [Understand reference types](./reference-kinds.md)
- [Review variants and cost](./variants-cost.md)
- [Configure providers and models](./settings-provider.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
