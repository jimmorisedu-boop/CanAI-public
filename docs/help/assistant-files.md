# Work with project files

Prepare a private draft with file edits, moves and deletions; review folder and canvas changes together.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Connect folder and review the estimate

Connect the project folder in Materials and enable Files in Assistant. Attach canvas objects with Use selection. Review the estimated cost, call limit and programs. New tasks use a private copy; checks run there in Windows AppContainer without network.

![Connected project folder and the Files switch in Assistant](../../client/public/help/assistant-files.svg)

### 2. Read File activity

File activity keeps the plan, file actions and command logs. File reports never offer media generation. Pause and Continue retain progress. Review task changes shows common Undo/Redo; independent canvas edits remain.

![File task report without media generation, with shared Undo and Redo preserving unrelated manual canvas objects](../../client/public/help/assistant-safe-history.svg)

### 3. Edit a card and its linked file

Attach a text card with Use selection. Ask to revise it and save to brief.md. Review draft shows the original and revised text plus the linked file. Apply draft updates the same card and file. Undo task and Redo task restore both versions.

![One existing text card and brief.md with Before, After and shared Apply, Undo and Redo](../../client/public/help/assistant-linked-text.svg)

### 4. Review files, paths and canvas

Open Review draft in File activity. Review edits, moved paths, deletions, folders and canvas results. Keep original paths cancels a whole move or deletion. Apply draft publishes the remainder; Review task changes offers common Undo and Redo.

![Draft review showing a folder move, deletion, empty directories, Keep original paths and common Apply](../../client/public/help/assistant-path-operations.svg)

## Notes

- A draft is limited to 7000 copied files and 512 MB. Apply covers at most 64 file paths and 64 folder paths. New tasks support renaming, moving and deleting visible files and folders, including empty folders. Legacy tasks retain their original capabilities.
- Grouped actions protect the saved files and this task’s canvas objects. Editing, moving, deleting, archiving or reordering a result across surviving saved layers stops the action before writes. Unrelated objects can be edited, added or removed without blocking the task history.
- A file task and an ordinary reply use the same chat. A request never grants access outside the connected project folder.
- Continue resumes the original task and retains completed operations and provider requests. An exhausted budget stays paused until a new continuation estimate is approved. Cancel is terminal.
- Root and scoped AGENTS instructions apply within the connected folder and the task permissions. Relevant context is refreshed when work continues. Ignored files, secrets, dependencies and build output are excluded from project context.
- Check output is bounded. A timeout or interruption is shown and is never restarted automatically; a transport error stays separate from a check failure.
- After Apply, common task history covers the published folder versions and canvas results. Unpublished private files remain outside this history. Legacy tasks keep their earlier direct-write behavior.
- Completed commands retain the same operation and log after restart. A pending combined change keeps its saved progress: reopen Review task changes to resume it with version checks and no new model request. If a manual edit conflicts with recovery, it is preserved and the pending action remains visible. An interrupted command is never restarted automatically.
- New task checks run in the private draft. Required checks must pass for its current source version before application. A change after verification invalidates that result. Older tasks retain the permissions shown in their original quote.
- Application records file progress before changing the canvas. After a restart, reopen Review draft to resume the same saved application without repeating completed writes or paid model requests. A manual edit stops recovery and stays intact. Partial application cannot be discarded. Private files and the journal are retained for audit when a draft is closed.
- If you edit an original file while Assistant works, application stops before publishing. Keep my version copies your current file into the private draft and removes its proposed edit. Run draft checks again, review the remaining changes, then apply. These actions use no new model request.
- Exclude file removes an unwanted new file from the private draft. Keep original file rejects a proposed edit to an existing file. Both leave originals untouched and invalidate earlier checks.
- Folder operations require a complete visible inventory. Ignored files, protected content and links block the whole folder operation. Existing targets cannot be overwritten. On Windows, use a distinct name instead of changing only letter case.
- Manual file edits or new contents inside a moved or removed folder stop Apply and common Undo before any write. Keep original paths cancels all connected moves or deletions in the private draft, preserves your current originals and requires fresh checks. No model request is made.
- Recovery reuses completed path operations. If a crash left an unconfirmed creation that is now absent, recovery stops instead of recreating a possibly manually removed file. Restore the intended saved version before resuming.
- New tasks save layer anchors before the canvas write. Redo restores results around surviving anchors without moving unrelated objects. Conflicting anchor order stops restoration. Older receipts keep stricter checks until a successful Undo records anchors.
- File task reports are shown as reports, including saved older messages. They do not expose Generate all, Use prompt or paid media action cards. To generate media, send a separate explicit request.
- For a linked text edit, card identity, placement and style stay intact. An existing file must match its original text. Manual edits to the card or file stop the whole action. Keep original file excludes its card proposal too. The saved link and history survive restart.
- For linked image editing, approve the exact preview price in File activity, compare the two images, then apply the same card and file together. See Edit a linked image. The original versions and common task history survive restart.
- For 2 to 6 images, use one image series task: approve all prompts and the total preview price, compare the draft, and undo one material or the whole task. Attached captions and their files follow their image. See Edit an image series.
- An applied image series can be revised one material at a time from the same chat. The estimate names the one admitted image file and caption; Apply changes only that pair.

## Related topics

- [Run an Assistant request](./assistant-run.md)
- [Keep project materials with a board](./project-materials.md)
- [Edit a linked image](./assistant-image-files.md)
- [Edit an image series](./assistant-image-series.md)
- [Revise one series material](./assistant-material-revision.md)
- [Prepare a content package](./assistant-content-package.md)
- [Revise a content package](./assistant-package-revision.md)
- [Revise several package materials](./assistant-package-batch-revision.md)
- [Choose package materials to apply](./assistant-package-selection.md)
- [Refine one draft material](./assistant-package-refinement.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
