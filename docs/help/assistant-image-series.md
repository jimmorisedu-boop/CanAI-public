# Edit an image series

Prepare several images and their captions as one task with a total preview price, shared Apply and material Undo.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Attach the series

Enable Files. Select 2 to 6 images and optional text caption cards, then click Use selection. Describe the shared visual edit and image files. Existing links reuse their saved paths.

![Three selected image cards with linked image and caption files](../../client/public/help/assistant-image-series.svg)

### 2. Approve the complete plan

Review the task estimate, then inspect every source, prompt, model, file and caption in Review image series. Generate series previews approves the combined price and one image per material. Reject series stops before image generation.

![One review with three image prompts and a combined preview price](../../client/public/help/assistant-image-series.svg)

### 3. Compare and apply together

Review draft shows all image versions, captions and files. Apply draft updates the same cards and linked files together. Originals stay unchanged until Apply. Pause task and Continue retain saved work across restart.

![Three Before and After comparisons above the common Apply draft action](../../client/public/help/assistant-image-series.svg)

### 4. Undo one material or the task

Review task changes offers Undo material for an image, caption and their files, or Undo task for all remaining changes. Redo uses saved versions. Manual edits block affected actions; unchanged materials can be undone separately.

![Material Undo and common task Undo with manual-edit protection](../../client/public/help/assistant-image-series.svg)

## Notes

- Only explicitly attached images and caption cards are edited. Each caption must have its own text file; image paths and caption paths are distinct.
- The approved image model, parameters, sources and per-image prompts stay fixed. A changed original card or linked file blocks new generation; uncertain paid work pauses instead of resubmitting.
- Pause task keeps completed previews and the plan. After restarting CanAI, Continue resumes the same task using saved provider requests and paid images. Completed file operations are reused. Sending a new chat task starts separate work.
- After Apply, ask in the same chat to revise only one image and its caption. CanAI offers one new preview with its own price and comparison; other series materials stay unchanged.

## Related topics

- [Edit a linked image](./assistant-image-files.md)
- [Work with project files](./assistant-files.md)
- [Edit Prompt and Assistant references](./assistant-refs.md)
- [Revise one series material](./assistant-material-revision.md)
- [Prepare a content package](./assistant-content-package.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
