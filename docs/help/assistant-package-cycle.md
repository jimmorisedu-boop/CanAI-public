# Run a complete package cycle

Prepare, review and refine a content package within one agreed allowance, then review the result before Apply.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Ask for an automatic cycle

Request a new content package or a revision in Assistant with Files enabled. Include “Automatically check quality and fix findings” and a limit of zero to three repairs.

![One chat request for a package cycle with a bounded repair count](../../client/public/help/assistant-package-cycle.svg)

### 2. Confirm the complete allowance

Review preparation calls, visual checks, repair limit, model and total allowance. Confirmation also permits sending original and proposed images for review. Formatting and repairs are local; no new image generation is included.

![A complete estimate covering preparation, visual checks and material repairs](../../client/public/help/assistant-package-cycle.svg)

### 3. Let the cycle prepare and check

The saved cycle prepares the private package, runs local and visual checks, then refines only materials with findings. Changed inputs are checked again; unchanged reports are reused. Originals stay unchanged until Apply.

![A crop finding leads to a private repair of material two and a selective recheck](../../client/public/help/assistant-package-cycle.svg)

### 4. Pause, review and Apply

Pause and resume the same cycle after restart. When ready, review files, images, captions and ZIP, then Apply draft manually. Existing publication revisions support material Undo/Redo; new packages support task Undo/Redo.

![A saved cycle restored after restart and reviewed before manual Apply](../../client/public/help/assistant-package-cycle.svg)

## Notes

- Package cycle journal shows the saved stages and reserved allowance. Reserved allowance is a request budget, not a provider invoice.
- A stopped cycle keeps its private results for manual review. It never applies files or canvas cards automatically.
- A saved visual report is reused across upgrades when its actual image, caption, brief and model are unchanged.

## Related topics

- [Check package quality](./assistant-package-quality.md)
- [Choose package materials to apply](./assistant-package-selection.md)
- [Refine one draft material](./assistant-package-refinement.md)
- [Prepare a content package](./assistant-content-package.md)
- [Recover after a restart](./recovery.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
