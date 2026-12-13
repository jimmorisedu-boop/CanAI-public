import type { AssistantDoc } from '../../api'
import { newId } from '../../ui/ids'

/** Knowledge edits belong to the editor until the user saves it. */
export class AssistantKnowledgeDraft {
  private entries: Array<AssistantDoc & { text?: string }>
  private removed = new Set<string>()

  constructor(docs: AssistantDoc[]) { this.entries = docs.map(doc => ({ ...doc })) }

  get documents(): AssistantDoc[] {
    return this.entries.map(({ id, name, chars }) => ({ id, name, chars }))
  }

  attach(name: string, text: string): void {
    this.entries.push({ id: newId(), name, chars: Array.from(text).length, text })
  }

  detach(id: string): void {
    const entry = this.entries.find(doc => doc.id === id)
    if (entry && entry.text === undefined) this.removed.add(id)
    this.entries = this.entries.filter(doc => doc.id !== id)
  }

  async commit(presetId: string, transport: {
    add(id: string, name: string, text: string): Promise<{ doc: AssistantDoc }>
    remove(id: string, docId: string): Promise<unknown>
  }): Promise<AssistantDoc[]> {
    for (let index = 0; index < this.entries.length; index++) {
      const entry = this.entries[index]!
      if (entry.text !== undefined) {
        const { doc } = await transport.add(presetId, entry.name, entry.text)
        // Keep successful receipts so retrying a later failure never duplicates them.
        this.entries[index] = { ...doc }
      }
    }
    for (const id of this.removed) {
      await transport.remove(presetId, id)
      this.removed.delete(id)
    }
    return this.documents
  }
}
