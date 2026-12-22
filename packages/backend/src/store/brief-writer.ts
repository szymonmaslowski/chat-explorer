import { briefForm, briefMaxLength, briefRules, takeBrief } from '@chat-explorer/shared/brief.js';
import type { CompletionModel } from '@chat-explorer/shared/models.js';
import type { BriefToWrite } from '@chat-explorer/shared/protocol.js';
import type { ChatStore } from './store.js';

// The writer's model. A cheaper one with hidden thinking made its cost swing tenfold in tests.
export const briefWriterModel: CompletionModel = 'sonnet';
// What the writer reads: the newest messages up to the point, each cut to a length, as many as fit
// in a total, but at least the last exchange. Tuned later from the log of new sessions.
export const writerMessageLength = 6_000;
export const writerTotalLength = 30_000;
export const writerMaxMessages = 20;
const writerMinMessages = 2;

// The chat's rules for the Brief of a fork. One place, so rules of a fork's own can join them.
export function briefRulesOf(store: ChatStore, forkId: string) {
  return store.briefInstructions(store.forkExplorationId(forkId));
}

// What the writer is asked: a Brief of the fork as of the point, from the messages up to there.
// It never gets the fork's current Brief, which may describe conversation after the point.
export function briefToWrite(store: ChatStore, forkId: string, pointId: string): BriefToWrite {
  const path = store.readFork(forkId).messages;
  const point = path.findIndex((message) => message.id === pointId);
  const newest = path
    .slice(Math.max(0, point + 1 - writerMaxMessages), point + 1)
    .map((message) => ({
      ...message,
      text:
        message.text.length > writerMessageLength
          ? `${message.text.slice(0, writerMessageLength)}…`
          : message.text,
    }));
  let total = newest.reduce((sum, message) => sum + message.text.length, 0);
  while (newest.length > writerMinMessages && total > writerTotalLength) {
    total -= newest.shift()!.text.length;
  }
  const rules = briefRules(briefRulesOf(store, forkId));
  const prompt = [
    `Below are the newest messages of one fork of a conversation in Chat Explorer, a chat app where conversations branch into forks, up to the message a new fork starts from. Write the fork's Brief as of the last message below, for an agent that continues from there without reading the messages: ${briefForm}. Reply with only the Brief.`,
    ...(rules ? [rules] : []),
    ...newest.map(
      (message) =>
        `<message id="${message.id}" role="${message.role}">\n${message.text}\n</message>`,
    ),
  ].join('\n\n');
  return { pointId, prompt, model: briefWriterModel };
}

// The writer's reply as a Brief, or null when it's empty or too long to keep.
export function writtenBriefText(reply: string) {
  const { content, update } = takeBrief(reply);
  const text = (update?.kind === 'new' ? update.text : content).trim();
  return text !== '' && text.length <= briefMaxLength ? text : null;
}
