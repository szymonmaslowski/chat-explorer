// A fork's Brief, in markdown: a one-sentence goal, a description of a few paragraphs, then what
// happened recently; lists are welcome.
// The agent returns it at the end of a reply; the daemon keeps one per fork, replaced each time.
export const briefMaxLength = 3_000;
// What a Brief holds, for whoever writes one: the agent in its replies, the terminal, and the
// writer that makes one from a fork's messages. The user's rules (briefRules) win over it.
export const briefForm = `a markdown Brief in three parts: the fork's goal, in one sentence; a description of what the fork handles and where it stands, in one or a few short paragraphs; then what happened recently. Use bullet points wherever a list reads easier than a paragraph, as for what happened recently. Keep it as short as that allows, ${briefMaxLength.toLocaleString('en-GB')} characters at most`;
// How much of a Brief over the limit the page gets, when the reply that held it was never posted.
export const tooLongBriefShownLength = 4 * briefMaxLength;
// The user's rules for how a chat's forks write their Brief.
export const briefInstructionsMaxLength = 4_000;

export interface ForkBrief {
  forkId: string;
  text: string;
  // When the Brief was last written anew, or kept by a reply that says it still holds: the Brief
  // view's "Last confirmed unchanged", once that came after the writing. It keeps the shared
  // timestamp name.
  updatedAt: number;
  // The reply the Brief came with; it describes the fork up to there. Null only for a Brief written
  // with the old tool on a fork that had no message yet. A reply that says the Brief still holds
  // moves it, and `updatedAt`, without a new text.
  coversMessageId: string | null;
  // When the text was written, by a <brief> block or the Brief ask, and the message it was written
  // with, which it covered then. A Brief from before these existed has its confirmation's.
  writtenAt: number;
  writtenMessageId: string | null;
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
  const block = blockAtEnd(content);
  if (!block || block.text === '' || block.text.length > briefMaxLength) {
    return { content, update: null };
  }
  return { content: block.rest, update: { kind: 'new', text: block.text } };
}

// A Brief block that ends the reply but is over the limit, so it was not kept: the text before it,
// and the block's own text, for the agent to be told and the page to fold away. Null otherwise.
export function tooLongBrief(content: string) {
  const block = blockAtEnd(content);
  return block && block.text.length > briefMaxLength ? block : null;
}

function blockAtEnd(content: string) {
  const closing = closingAtEnd.exec(content);
  if (!closing) return null;
  const lineStart = content.lastIndexOf(`\n${openTag}`, closing.index);
  const start = lineStart === -1 ? (content.startsWith(openTag) ? 0 : -1) : lineStart + 1;
  if (start === -1) return null;
  return {
    rest: content.slice(0, start).trimEnd(),
    text: content.slice(start + openTag.length, closing.index).trim(),
  };
}

const briefLimit = briefMaxLength.toLocaleString('en-GB');

// Why a Brief was not kept, for the agent to write a shorter one.
export function briefTooLongNote(length: number) {
  return `Your Brief was ${length.toLocaleString('en-GB')} characters, over the ${briefLimit} limit: write a shorter one.`;
}

// The user's rules, as the agent reads them wherever it is asked for a Brief: the chat's, then the
// fork's own, which win over the chat's where they differ. Empty when there are none.
export function briefRules(chatInstructions: string, forkInstructions = '') {
  const chat =
    chatInstructions.trim() === ''
      ? ''
      : `Write the Brief following the user's rules for this chat, which win where they differ from the usual form:\n<brief-rules>\n${chatInstructions.trim()}\n</brief-rules>`;
  return [chat, forkBriefRules(forkInstructions)].filter(Boolean).join('\n\n');
}

// The fork's own rules alone, as the terminal gets them with each fork it answers.
export function forkBriefRules(instructions: string) {
  return instructions.trim() === ''
    ? ''
    : `Write this fork's Brief following the user's rules for this fork too, which win where they differ from the chat's rules and from the usual form:\n<fork-brief-rules>\n${instructions.trim()}\n</fork-brief-rules>`;
}

// Sent once to an agent that already works under other rules, when the user changes or removes them.
// For a fork's engine: the rules it follows now, the chat's and the fork's together.
export function briefRulesChange(rules: string) {
  return rules === ''
    ? "The user removed the rules for this fork's Brief: write it in the usual form."
    : `The user changed the rules for this fork's Brief. ${rules}`;
}

// For the terminal, which answers many forks: the chat's rules changed, for every fork.
export function chatBriefRulesChange(instructions: string) {
  return instructions.trim() === ''
    ? "The user removed this chat's rules for the Brief: write it in the usual form."
    : `The user changed this chat's rules for the Brief. ${briefRules(instructions)}`;
}

// For the terminal: one fork's own rules changed.
export function forkBriefRulesChange(instructions: string) {
  return instructions.trim() === ''
    ? "The user removed this fork's own rules for its Brief: follow the chat's rules, if any, and the usual form."
    : `The user changed this fork's own rules for its Brief. ${forkBriefRules(instructions)}`;
}

// Sent to the agent right after a turn that left the fork's Brief out of date, or when the reader
// asks for a fresh one, on the same session. It carries the current Brief, which a long session may
// no longer hold, and the user's rules (briefRules). A fork with no Brief yet can only write one.
export function briefAsk(current: string | null, rules: string) {
  const ask =
    current === null
      ? `Reply with only this fork's Brief in a <brief> block, at most ${briefLimit} characters: it has none yet.`
      : `Reply with only this fork's Brief in a <brief> block, at most ${briefLimit} characters, or ${briefUnchangedMarker} if it hasn't changed. Its current Brief:\n<current-brief>\n${current}\n</current-brief>`;
  return [ask, rules].filter(Boolean).join('\n\n');
}
