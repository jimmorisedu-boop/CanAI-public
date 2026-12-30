# Track pending jobs

Pending cards and Tasks keep image, video, audio, and text jobs visible.

**Category:** [Tasks](./README.md#tasks)

## Steps

### 1. Watch the card

A pending card shows the model and elapsed time while the job runs.

![Track pending jobs: Watch the card](../../client/public/help/pending-jobs-1.svg)

### 2. Cancel safely

Choose the card’s close button to cancel a queued or running job.

![Track pending jobs: Cancel safely](../../client/public/help/pending-jobs-2.svg)

### 3. Open Tasks

Open More → Tasks, or reopen the board, to restore completed image, video, audio, and text jobs, including archived results. Choose Show to reveal them on the Canvas; restoring the list does not start another generation.

![Opaque Tasks panel with a grouped prompt, model and price, four Done variants, and Show results](../../client/public/help/pending-jobs-3.svg)

## Notes

- Pending cards keep the selected model and references attached to the job until completion or cancellation.
- System labels follow the selected interface language; saved results and task state remain unchanged.
- Cached team settings and advisory prompt guides reload automatically after restart and clear cleanly on sign-out.
- Team-server item links hand off directly to your open desktop tab over loopback when CanAI is running, and fall back cleanly when the app is closed.
- Task cards can be matched by their local or server job identifier, so a result can replace its existing pending card after reconnect.

## Related topics

- [Retry a failed job](./tasks-retry.md)
- [Review variants and cost](./variants-cost.md)
- [Restore a generation setup](./restore-generation.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
