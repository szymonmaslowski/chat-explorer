// A fork's Brief: a short paragraph on what the fork handles, its current goal and where it stands.
// The agent returns it at the end of a reply; the daemon keeps one per fork, replaced each time.
export const briefMaxLength = 2_000;

// A fork this many of its own messages past its newest Brief is asked for a new one.
export const briefStaleAfter = 6;

export interface ForkBrief {
  text: string;
  updatedAt: number;
  // The reply the Brief came with; it describes the fork up to there. Null only for a Brief written
  // with the old tool on a fork that had no message yet.
  coversMessageId: string | null;
}

const openTag = '<brief>';
const closingAtEnd = /<\/brief>\s*$/;

// Splits a reply into the text to show and its Brief. Only a block that ends the reply, starting on
// a line of its own, counts, so a reply that merely mentions the tag keeps its text. A block that is
// empty, over the limit or the whole reply stays in the text too, so nothing is lost silently.
export function takeBrief(content: string): { content: string; brief: string | null } {
  const closing = closingAtEnd.exec(content);
  if (!closing) return { content, brief: null };
  const lineStart = content.lastIndexOf(`\n${openTag}`, closing.index);
  const start = lineStart === -1 ? (content.startsWith(openTag) ? 0 : -1) : lineStart + 1;
  if (start === -1) return { content, brief: null };
  const brief = content.slice(start + openTag.length, closing.index).trim();
  const rest = content.slice(0, start).trimEnd();
  if (brief === '' || brief.length > briefMaxLength || rest.trim() === '') {
    return { content, brief: null };
  }
  return { content: rest, brief };
}
