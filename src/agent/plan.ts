/** Reading the current plan back out of history. Drawing it is up to the front end. */
import type { MessageWithParts } from "../session/schema.ts"
import { parseTodos, type TodoItem } from "../tool/todo.ts"
import { liveHistory } from "./to-model-messages.ts"

/**
 * The plan the model currently holds: the latest completed `todo` call **in the history
 * it is sent** (liveHistory), not in the whole store.
 *
 * ★ Same cut as what the model sees. After compaction folds the last todo call away, the
 *   model no longer has that list; pinning it anyway would show progress on a plan nobody
 *   is following. When the call sits in the verbatim tail compaction keeps, it survives, and
 *   an unfinished plan that was folded is written behind the summary (CompactPart.todos).
 */
export function latestPlan(history: MessageWithParts[]): TodoItem[] {
  const { messages } = liveHistory(history)
  for (let i = messages.length - 1; i >= 0; i--) {
    const parts = messages[i]!.parts
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j]!
      if (part.type === "compact") return parseTodos(part.todos)
      if (part.type !== "tool" || part.tool !== "todo" || part.state.status !== "completed") continue
      // A dropped plan is "no plan now" — scanning on would resurface the list before it
      if (part.state.metadata["cleared"] === true) return []
      const items = parseTodos(part.state.metadata["todos"])
      if (items.length > 0) return items
    }
  }
  return []
}
