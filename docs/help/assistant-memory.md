# Choose board memory

Board memory keeps prompt, model, and text context; it does not see every photo automatically.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Open memory

Say “Vertical video, 15 seconds, blue background.” With Board memory on, each requirement can be saved automatically. Start a new chat and ask Assistant to recall the requirements.

![Three short requirements saved separately: vertical format, 15 seconds, blue background](../../client/public/help/assistant-memory-1.svg)

### 2. Toggle context and monitor capacity

Hover over the brain icon to check Board context. Watch the context capacity ring beside it and click Compact memory or run /compact when a thread grows long.

![Assistant context controls showing Compact memory and Board context toggle](../../client/public/help/assistant-memory-2.svg)

### 3. Attach only when needed

Add a photo to the chat only when you want Assistant to receive that image.

![Choose board memory: Attach only when needed](../../client/public/help/assistant-memory-3.svg)

### 4. Restore chat memory

If chat memory is out of date, choose a working Chat model and click Retry. Confirm the price when asked. Updating chat memory stays visible until completion. Restart resumes the saved request; completed answers are reused without another paid call.

![Chat memory recovery with the selected model, a confirmed price and one saved request across restart](../../client/public/help/chat-memory-recovery.svg)

## Notes

- Board memory is text and generation context. It is not automatic visual access to all images on the board.
- When Board memory is off, automatic board memory and saved project context are excluded. Explicit attachments and the current chat history remain available to the Assistant.
- System labels follow the selected interface language; Assistant prompts, profile instructions, and chat messages remain in their original language.
- Automatic project memory contains concise facts with the author and original phrase, not entire chats or assistant suggestions. To update a saved requirement, state the new decision in chat.
- If an older message lost a requirement, send the complete requirements again in a new message. Old private conversations are not automatically reprocessed.
- Chat memory summarizes this conversation and is separate from Board memory. Provider privacy restrictions stay enabled. A failed memory update shows its reason and preserves your chat history.
- Demo mode saves a fixed test checkpoint when chat memory is updated. It does not summarize your conversation with AI.
- If delivery of an assistant result hits a transient error, CanAI can retry delivery of the saved result without resubmitting its provider request.
- Audio generations follow the same local and local runner recovery boundaries without altering board memory.

## Related topics

- [Attach Canvas references to Assistant](./assistant-photos.md)
- [Use Canvas references](./references.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
