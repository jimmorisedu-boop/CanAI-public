# Prepare a content package

Turn existing canvas images into publication formats, captions, a project folder and a ZIP without new image generation.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Choose existing materials

In Assistant with Files enabled, attach 1 to 6 images or use the most recently applied series in the same chat. Ask to prepare a content package with 1:1 and 9:16 images, short captions and a ZIP.

![Three original canvas images selected for a content package](../../client/public/help/assistant-content-package.svg)

### 2. Review the complete plan

The estimate shows the text-model budget and zero image generations. Review sources, captions, formats, padding or crop, background and destination. Prepare package starts local formatting; Reject package stops it.

![Content package plan with formats, padding, captions and destination paths](../../client/public/help/assistant-content-package.svg)

### 3. Preview and Apply together

Review draft shows image previews, caption diffs and all files. Apply draft creates the folder, manifest.json, ZIP and new canvas copies together. Original images and captions stay unchanged.

![Package previews with a shared Apply for the folder, ZIP and new canvas cards](../../client/public/help/assistant-content-package.svg)

### 4. Continue saved work safely

Pause and restart keep the plan, paid model response and completed files. Continue the same task. A changed source or occupied destination blocks Apply and preserves manual content. After Apply, Review task changes offers Undo task and Redo task.

![Saved package progress restored after restart without repeating completed requests](../../client/public/help/assistant-content-package.svg)

## Notes

- Contain preserves the full image and adds padding. Cover crops centrally. These are local layout variants, not generated extensions of the image.
- A package uses a new unused folder and a ZIP beside it. The whole package is applied together to keep its manifest and archive consistent; individual Keep or Exclude actions are unavailable.
- The current limit is 6 images, the displayed 1:1 and/or 9:16 formats, short UTF-8 captions and a ZIP up to 48 MB. A new task can incur a new text-model charge; resuming this task reuses its saved paid response.
- For a prepared batch revision, refine one material from Review draft or the canvas selection. Compare its saved proposals, accept the chosen revision into the source draft, then Apply the selected package versions.

## Related topics

- [Edit an image series](./assistant-image-series.md)
- [Revise one series material](./assistant-material-revision.md)
- [Work with project files](./assistant-files.md)
- [Recover after a restart](./recovery.md)
- [Revise a content package](./assistant-package-revision.md)
- [Revise several package materials](./assistant-package-batch-revision.md)
- [Choose package materials to apply](./assistant-package-selection.md)
- [Refine one draft material](./assistant-package-refinement.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
