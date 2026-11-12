# Pick Auto or a model

Auto chooses a compatible catalog model; manual selection stays exactly as chosen.

**Category:** [Generate](./README.md#generate)

## Steps

### 1. Open or recover the model menu

Choose Auto to let CanAI resolve a model from the media type, references, and limits. If the list is empty, transient failures get a limited automatic retry; choose Retry models to start another load. The button is disabled while loading.

![Empty model list with Retry models, a disabled loading state, and the restored model selector](../../client/public/help/models-1.svg)

### 2. Choose manually

Select a model, then choose Format, Size and Quality. GPT Image 2.6 Flare/Sunburst edits 1–16 references and has a separate Reasoning control. Krea 3 uses Quality / speed and Reasoning.

![GPT Image 2.6 reference editing with separate Quality and Reasoning controls](../../client/public/help/models-2.svg)

### 3. Check support

Confirm the model supports your image, video, audio, or text request before running it.

![Pick Auto or a model: Check support](../../client/public/help/models-3.svg)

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

## Related topics

- [Understand reference types](./reference-kinds.md)
- [Review variants and cost](./variants-cost.md)
- [Configure providers and models](./settings-provider.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
