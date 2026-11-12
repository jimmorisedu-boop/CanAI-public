# Recover after a restart

Resume saved work after a normal restart, or review a restored backup without repeating an uncertain paid request.

**Category:** [Recovery](./README.md#recovery)

## Steps

### 1. Reopen the app

Start CanAI again and open Tasks or the board that contained the pending card.

![Recover after a restart: Reopen the app](../../client/public/help/recovery-1.svg)

### 2. Wait for restore

Normal restarts resume queued work and saved provider requests. After a backup restore, jobs without a verified request ID are held for review and media cleanup is paused.

![Recover after a restart: Wait for restore](../../client/public/help/recovery-2.svg)

### 3. Use Retry deliberately

Choose Retry only after reading the task status; it starts a new provider call.

![Recover after a restart: Use Retry deliberately](../../client/public/help/recovery-3.svg)

### 4. Review a recovered backup

Seeing Recovered data needs review? Keep a copy of the whole app folder. Compare boards and Tasks before retrying; repair missing work before resuming cleanup.

![Recovered data warning with known requests resumed and uncertain requests held for review](../../client/public/help/recovery-4.svg)

## Notes

- A cancelled job does not resume. Keep the app folder intact so saved boards and tasks remain available.
- If both the main state file and its backup are unreadable, CanAI stops with a recovery message instead of replacing your data with an empty state.
- Desktop and tablet errors use English. Your board names, prompts, and content keep their original language. An unfamiliar server error points to Diagnostics.
- System labels follow the selected interface language; saved results and task state remain unchanged.
- Image series retain each completed preview and its provider job across pause and restart. Continue the same task to finish the remaining materials. Material Undo and task Undo reuse saved versions; a changed file or card blocks overwriting your manual work.
- A one-material revision retains its approved request and preview after restart. Continue the same task; Undo and Redo restore saved versions without new image generation.

## Related topics

- [Track pending jobs](./pending-jobs.md)
- [Retry a failed job](./tasks-retry.md)
- [Import a .canai board](./project-files.md)
- [Edit an image series](./assistant-image-series.md)
- [Revise one series material](./assistant-material-revision.md)
- [Prepare a content package](./assistant-content-package.md)
- [Revise a content package](./assistant-package-revision.md)
- [Revise several package materials](./assistant-package-batch-revision.md)
- [Choose package materials to apply](./assistant-package-selection.md)
- [Refine one draft material](./assistant-package-refinement.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
