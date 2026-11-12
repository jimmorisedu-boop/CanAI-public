# Choose board memory

Board memory keeps prompt, model, and text context; it does not see every photo automatically.

**Category:** [Assistant](./README.md#assistant)

## Steps

### 1. Open memory

Say “Vertical video, 15 seconds, blue background.” With Board memory on, each requirement can be saved. Open Project materials → Project memory to check the list and Source quotes. Start a new chat and ask it to recall the requirements.

![Three short requirements saved separately: vertical format, 15 seconds, blue background](../../client/public/help/assistant-memory-1.svg)

### 2. Toggle context

Network facts are shared; chats stay personal. Turning Board memory off also prevents saving an in-flight reply.

![Choose board memory: Toggle context](../../client/public/help/assistant-memory-2.svg)

### 3. Attach only when needed

Add a photo to the chat only when you want Assistant to receive that image.

![Choose board memory: Attach only when needed](../../client/public/help/assistant-memory-3.svg)

### 4. Restore chat memory

If chat memory is out of date, choose a working Chat model and click Retry. Confirm the price when asked. Updating chat memory stays visible until completion. Restart resumes the saved request; completed answers are reused without another paid call.

![Chat memory recovery with the selected model, a confirmed price and one saved request across restart](../../client/public/help/chat-memory-recovery.svg)

## Notes

- Board memory is text and generation context. It is not automatic visual access to all images on the board.
- System labels follow the selected interface language; Assistant prompts, profile instructions, and chat messages remain in their original language.
- Automatic project memory contains concise facts with the author and original phrase, not entire chats or assistant suggestions. It is copied to Memory/project-memory.md in the selected folder. Manual edits pause automatic changes; archived memory is not recreated. Review versions in Project materials. A failed save is shown under the reply.
- If an older message lost a requirement, send the complete requirements again in a new message. Old private conversations are not automatically reprocessed.
- Chat memory summarizes this conversation and is separate from Board memory. Provider privacy restrictions stay enabled. A failed memory update shows its reason and preserves your chat history.

## Related topics

- [Attach Canvas references to Assistant](./assistant-photos.md)
- [Use Canvas references](./references.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
