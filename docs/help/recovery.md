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

### 4. Review a recovery warning

A restored-backup warning asks you to compare boards and Tasks. If the task queue cannot be safely read, new generations stay blocked. Keep a copy of the whole app folder and ask for help before retrying.

![Recovery status explains whether a backup was restored or new generations are blocked](../../client/public/help/recovery-4.svg)

## Notes

- A cancelled job does not resume. Keep the app folder intact so saved boards and tasks remain available.
- If both the main state file and its backup are unreadable, CanAI keeps the app available and blocks new generations instead of replacing your data with an empty state.
- Board names, prompts, and content keep their original language. An unfamiliar server error points to Diagnostics.
- System labels follow the selected interface language; saved results and task state remain unchanged.
- Cached team settings and advisory prompt guides reload automatically after restart and clear cleanly on sign-out.
- Team-server item links hand off directly to your open desktop tab over loopback when CanAI is running, and fall back cleanly when the app is closed.
- Optional-prompt media jobs (such as video-to-SFX) restore with their reference parameters intact.

## Related topics

- [Track pending jobs](./pending-jobs.md)
- [Retry a failed job](./tasks-retry.md)
- [Import a .canai board](./project-files.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
