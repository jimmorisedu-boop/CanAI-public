# Run an Assistant request

Assistant explains a request, quotes it, and follows your confirmation settings.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Ask clearly

Describe whether you want a prompt, a text card, or new media on the Canvas.

![Run an Assistant request: Ask clearly](../../client/public/help/assistant-run-1.svg)

### 2. Review the quote

Send shows the estimated cost and required confirmations follow your settings.

![Run an Assistant request: Review the quote](../../client/public/help/assistant-run-2.svg)

### 3. Confirm the action

An explicit request to create or edit media can start generation; a prompt-only request does not.

![Run an Assistant request: Confirm the action](../../client/public/help/assistant-run-3.svg)

### 4. Read the failure reason

Assistant shows the available failure reason, including after reopening the chat. A content-filter refusal does not disconnect the folder. Review the references or select another compatible model above the conversation, then use Retry.

![Assistant shows a content-filter refusal, with a model selector and Retry for continuing with the same references](../../client/public/help/assistant-run-error.svg)

## Notes

- Provider connections and paid calls are explicit. A model reply alone never grants a generation request.
- Retry uses the current Assistant model and sends the original message and attachments. Review any new cost confirmation. Files in the connected project folder stay in place. Another model may also reject the request; no automatic model switch or paid retry occurs.
- System labels follow the selected interface language; Assistant prompts, profile instructions, and chat messages remain in their original language.
- File tasks use the local connected folder and do not run terminal commands. Existing text is replaced only after reading its current version. Stop ends the task; already saved files remain listed in File activity. Images and videos keep their separate generation approvals.

## Related topics

- [Use Assistant actions](./assistant-basics.md)
- [Review variants and cost](./variants-cost.md)
- [Configure providers and models](./settings-provider.md)
- [Work with project files](./assistant-files.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
