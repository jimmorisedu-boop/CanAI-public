# Revise a content package

Change one existing publication variant and its caption, then update its manifest and ZIP together.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Choose one material and format

In the same Assistant chat with Files enabled, name one material and one format of an applied content package, or attach its current image variant. Ask for the final caption and framing change.

![An applied package with only the second portrait variant and its caption selected](../../client/public/help/assistant-package-revision.svg)

### 2. Review the revision plan

The estimate includes text preparation and zero image generations. Review the current image, final caption, format, contain or cover mode, crop position and existing paths. Prepare package creates a private revision.

![A revision plan with the current variant, caption and four existing output paths](../../client/public/help/assistant-package-revision.svg)

### 3. Compare and Apply

Review draft compares the existing image and caption with their proposed versions. Apply draft updates those same cards, their files, manifest.json and ZIP together. Other variants and original materials keep their saved versions.

![Before and after previews with one Apply for image, caption, manifest and ZIP](../../client/public/help/assistant-package-revision.svg)

### 4. Resume or restore the revision

Restart and Continue retain the same model response and saved outputs. After Apply, Review task changes offers Undo task and Redo task for the whole revision. Manual changes to package files or cards block conflicting actions.

![Shared revision history with Undo, Redo and saved progress after restart](../../client/public/help/assistant-package-revision.svg)

## Notes

- Framing is processed locally from the package’s frozen original image. Cover crops to fill the format; contain keeps the full original with padding. It does not generate new image content.
- A revision is limited to one material and one format. An unchanged caption or image is retained. The manifest and ZIP are rebuilt from the exact saved package files.
- Only complete saved package versions are accepted. A manually changed, missing or undone file or card needs review first; it is never silently overwritten.

## Related topics

- [Prepare a content package](./assistant-content-package.md)
- [Work with project files](./assistant-files.md)
- [Revise one series material](./assistant-material-revision.md)
- [Recover after a restart](./recovery.md)
- [Revise several package materials](./assistant-package-batch-revision.md)
- [Choose package materials to apply](./assistant-package-selection.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
