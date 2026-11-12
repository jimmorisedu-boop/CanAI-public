# Edit a linked image

Revise one existing image card and its project file with price approval, comparison and common Undo.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Attach one image

Enable Files in Assistant. Select one image and click Use selection. Ask for a visual edit and a PNG, JPEG or WebP path in the connected folder. For an already linked image, its saved file path is reused.

![A selected image card linked to hero.png in the project folder](../../client/public/help/assistant-linked-image.svg)

### 2. Approve the exact preview price

Review the task estimate first. In File activity, inspect Review image edit: the source, editing prompt, model, file and exact preview price. Generate preview approves one paid image edit. Reject preview stops before generation.

![Image editing prompt and a Generate preview button displaying the exact price](../../client/public/help/assistant-linked-image.svg)

### 3. Compare and apply

Review draft shows the original and proposed image side by side with the changed file. Apply draft updates the same card and file together. The original stays available; card position, size, rotation, name and export mark are retained.

![Before and After image previews above one common Apply draft action](../../client/public/help/assistant-linked-image.svg)

### 4. Undo or continue after restart

Review task changes provides common Undo task and Redo task. A saved price review survives restart. Paid work reuses its saved job ID. If staging is interrupted, Continue resumes the same paused task without another image payment.

![Shared task history, protected original image and continuation using the saved paid job](../../client/public/help/assistant-linked-image.svg)

## Notes

- One attached image and one paid preview are allowed per task. Video editing is not included. The image model and parameters are pinned in the quote; changing its price or model requires a fresh estimate.
- An existing file must exactly match the attached image. A changed original card or file blocks new generation. Apply and common Undo/Redo also stop when either version has manual edits, preserving your work.
- Original files and cards remain unchanged while the preview is generated. The displayed preview and saved file use the same encoded image bytes. A new link can create a requested subfolder in the private draft.
- Keep original file excludes the linked card proposal as well. Unrelated manual objects remain. The paid image and durable receipts stay in the task record; preview approval does not apply the result.
- The new image keeps card geometry; natural pixel dimensions and generation provenance update. Old crop metadata belongs to the original and is restored by common Undo.
- For 2 to 6 images, use one image series task: approve all prompts and the total preview price, compare the draft, and undo one material or the whole task. Attached captions and their files follow their image. See Edit an image series.
- To improve one member of an applied series, ask in that chat for only the second image and its caption, or attach one current series image. Review material revision quotes one preview and compares it with the current version.

## Related topics

- [Work with project files](./assistant-files.md)
- [Edit Prompt and Assistant references](./assistant-refs.md)
- [Compare versions and results](./compare.md)
- [Edit an image series](./assistant-image-series.md)
- [Revise one series material](./assistant-material-revision.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
