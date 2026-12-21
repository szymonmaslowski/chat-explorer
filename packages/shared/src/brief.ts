// A fork's Brief, in markdown: a one-sentence goal, a description of a few paragraphs, then what
// happened recently; lists are welcome.
// The agent returns it at the end of a reply; the daemon keeps one per fork, replaced each time.
export const briefMaxLength = 3_000;
// What a Brief holds, for whoever writes one: the agent in its replies, the terminal, and the
// writer that makes one from a fork's messages. The user's rules (briefRules) win over it.
export const briefForm = `a markdown Brief in three parts: the fork's goal, in one sentence; a description of what the fork handles and where it stands, in one or a few short paragraphs; then what happened recently. Use bullet points wherever a list reads easier than a paragraph, as for what happened recently. Keep it as short as that allows, ${briefMaxLength.toLocaleString('en-GB')} characters at most`;
// The user's rules for how a chat's forks write their Brief.
export const briefInstructionsMaxLength = 4_000;

export interface ForkBrief {
  forkId: string;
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
// text. A block that is empty or over the limit stays in the text too, so nothing is lost silently.
// A reply may be only a block or the marker, as the answer to the ask is: its text is then empty.
export function takeBrief(content: string): { content: string; update: BriefUpdate | null } {
  const unchanged = unchangedAtEnd.exec(content);
  if (unchanged) {
    return { content: content.slice(0, unchanged.index).trimEnd(), update: { kind: 'unchanged' } };
  }
  const closing = closingAtEnd.exec(content);
  if (!closing) return { content, update: null };
  const lineStart = content.lastIndexOf(`\n${openTag}`, closing.index);
  const start = lineStart === -1 ? (content.startsWith(openTag) ? 0 : -1) : lineStart + 1;
  if (start === -1) return { content, update: null };
  const text = content.slice(start + openTag.length, closing.index).trim();
  const rest = content.slice(0, start).trimEnd();
  if (text === '' || text.length > briefMaxLength) return { content, update: null };
  return { content: rest, update: { kind: 'new', text } };
}

// The user's rules, as the agent reads them wherever it is asked for a Brief; empty when none.
export function briefRules(instructions: string) {
  return instructions.trim() === ''
    ? ''
    : `Write the Brief following the user's rules for this chat, which win where they differ from the usual form:\n<brief-rules>\n${instructions.trim()}\n</brief-rules>`;
}

// Sent to an agent that already works under other rules, once, when the user changes or removes them.
export function briefRulesChange(instructions: string) {
  return instructions.trim() === ''
    ? "The user removed this chat's rules for the Brief: write it in the usual form."
    : `The user changed this chat's rules for the Brief. ${briefRules(instructions)}`;
}

// Sent to the agent right after a turn that left the fork's Brief out of date, or when the reader
// asks for a fresh one, on the same session. It carries the current Brief, which a long session may
// no longer hold, and the user's rules. A fork with no Brief yet can only write one.
export function briefAsk(current: string | null, instructions: string) {
  const ask =
    current === null
      ? "Reply with only this fork's Brief in a <brief> block: it has none yet."
      : `Reply with only this fork's Brief in a <brief> block, or ${briefUnchangedMarker} if it hasn't changed. Its current Brief:\n<current-brief>\n${current}\n</current-brief>`;
  return [ask, briefRules(instructions)].filter(Boolean).join('\n\n');
}
