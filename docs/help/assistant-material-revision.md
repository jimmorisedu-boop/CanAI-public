# Revise one series material

Improve one applied series image and its caption with one new preview price, comparison and shared Apply.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Ask for one material

In the same Assistant chat, enable Files and ask to change only the second image and its caption. CanAI resolves it from the most recently applied series. You can also attach one current series image; its linked caption is included.

![Three applied materials with only the second image and caption selected for revision](../../client/public/help/assistant-material-revision.svg)

### 2. Approve one preview

The estimate names the target image file and caption. Review material revision shows its current source, exact new prompt, caption and one-preview price. Generate revision preview approves only that material; Reject revision stops before image generation.

![Review material revision with one image source, caption and a single preview price](../../client/public/help/assistant-material-revision.svg)

### 3. Compare and apply

Review draft compares the current applied image with its new preview and shows the caption diff. Apply draft updates only those two existing cards and linked files. Other materials and manual edits remain untouched.

![Current and revised second-image previews with a caption diff and Apply draft](../../client/public/help/assistant-material-revision.svg)

### 4. Resume or restore saved work

Pause task and restart keep the same paid request and saved preview. Continue the same task rather than sending a duplicate request. After Apply, Review task changes offers Undo task and Redo task for this revision using saved versions.

![Saved one-material revision surviving restart without a duplicate paid request](../../client/public/help/assistant-material-revision.svg)

## Notes

- A revision is a new bounded task linked to the earlier series. Its current source and caption are frozen at admission; a changed card or linked file blocks generation or Apply until reviewed.
- Only the displayed image and its linked caption paths are admitted. A request to change another file, image or caption is rejected by the Host. Other series materials are never regenerated.

## Related topics

- [Edit an image series](./assistant-image-series.md)
- [Edit a linked image](./assistant-image-files.md)
- [Work with project files](./assistant-files.md)
- [Recover after a restart](./recovery.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
