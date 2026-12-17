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

// What a reply says about the fork's Brief: a new one, or that the current one still holds.
export type BriefUpdate = { kind: 'new'; text: string } | { kind: 'unchanged' };

export const briefUnchangedMarker = '<brief-unchanged/>';

const openTag = '<brief>';
const closingAtEnd = /<\/brief>\s*$/;
const unchangedAtEnd = /(?:^|\n)<brief-unchanged\/>\s*$/;

// Splits a reply into the text to show and what it says about the Brief. Only a block or marker that
// ends the reply, starting on a line of its own, counts, so a reply that merely mentions one keeps its
// text. One that is empty, over the limit or the whole reply stays in the text too, so nothing is lost
// silently.
export function takeBrief(content: string): { content: string; update: BriefUpdate | null } {
  const unchanged = unchangedAtEnd.exec(content);
  if (unchanged) {
    const rest = content.slice(0, unchanged.index).trimEnd();
    if (rest.trim() === '') return { content, update: null };
    return { content: rest, update: { kind: 'unchanged' } };
  }
  const closing = closingAtEnd.exec(content);
  if (!closing) return { content, update: null };
  const lineStart = content.lastIndexOf(`\n${openTag}`, closing.index);
  const start = lineStart === -1 ? (content.startsWith(openTag) ? 0 : -1) : lineStart + 1;
  if (start === -1) return { content, update: null };
  const text = content.slice(start + openTag.length, closing.index).trim();
  const rest = content.slice(0, start).trimEnd();
  if (text === '' || text.length > briefMaxLength || rest.trim() === '') {
    return { content, update: null };
  }
  return { content: rest, update: { kind: 'new', text } };
}
