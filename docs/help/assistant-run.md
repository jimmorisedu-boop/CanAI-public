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

### 3. Confirm or stop the action

An explicit media request can start generation; a prompt-only request does not. Stop requests cancellation. Retry stays disabled while Stopping… is shown. A result that has already completed is kept.

![Retry is disabled while a response is stopping and becomes available after cancellation is confirmed](../../client/public/help/assistant-stop-retry.svg)

### 4. Read the failure reason

Assistant shows the available failure reason, including after reopening the chat. Review the references or select another compatible model above the conversation, then use Retry.

![Assistant shows a content-filter refusal, with a model selector and Retry for continuing with the same references](../../client/public/help/assistant-run-error.svg)

## Notes

- Provider connections and paid calls are explicit. A model reply alone never grants a generation request.
- Retry uses the current Assistant model and sends the original message and attachments. Review any new cost confirmation. Another model may also reject the request; no automatic model switch or paid retry occurs.
- System labels follow the selected interface language; Assistant prompts, profile instructions, and chat messages remain in their original language.
- For reading local folders or multi-step automated production pipelines, connect an external AI client via Settings → MCP.

## Related topics

- [Use Assistant actions](./assistant-basics.md)
- [Review variants and cost](./variants-cost.md)
- [Configure providers and models](./settings-provider.md)
- [Control CanAI from external AI (MCP)](./mcp-server.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
