import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";

/** Text of the last assistant message in a child session, or an empty string. */
export function lastAssistantText(session: Session): string {
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type !== "assistant/message") continue;
    return textFromBlocks(event.data.message.content);
  }
  return "";
}

/** Concatenate the text blocks of a terminal result. */
export function textFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}
