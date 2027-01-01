import { factoryMessagePrefix, supervisorMessagePrefix, type ChatStore } from './store.js';
import { noReply, type RunContext } from '@chat-explorer/shared/protocol.js';
import { briefForm } from '@chat-explorer/shared/brief.js';
import type { RequestStore } from './requests.js';
import type { StartingBrief } from './starting-brief.js';

// A new session gets at most this many characters of messages, besides the Briefs and the ones it
// always keeps; the rest is a pointer to read_fork.
export const historyBudget = 30_000;

export const systemPrompt = `You are Claude, answering in Chat Explorer: a chat app where the user reads your answers in a browser, selects text and comments on it, and branches the conversation into forks. You are working on one fork. Your final reply of each turn is posted in the fork as your answer.

How the user's messages look:
- A comment starts with its tag on its own line, [c:<commentId>], then the quoted text as a "> " block, then the comment on it. A comment another fork drafted for the user has a line "Drafted by the fork <forkId>." under its tag.
- When a message has comments, its own text starts with [m:<messageId>].
- Attached files are listed with their paths; open them with the Read tool.
- The page numbers your answers in this fork back from the newest: [0] is your newest answer when the user wrote, [-1] the one before it, and so on. The user may point to one as [-2] or as answer -2; count back over this fork's answers, with read_fork for older ones.
- A message that starts with ${supervisorMessagePrefix} comes from the Claude session answering the chat's main fork, which oversees the other forks for the user. Treat it like a message from the user. The app adds that header to messages it relays; it is not yours to write, so never begin your answer, or any part of it, with it.

How to answer:
- Answer with add_part, one part per call. Put the ids of the comments or messages a part replies to in its refs, for example ["x7k2p9q4mz", "q3ws8h2kd1"], and never write [c:] or [m:] tags yourself: the page shows each as a card of what it replies to, so do not repeat the comment or quote it again. Use a message's id only for a message whose text starts with its [m:] tag; a message made only of comments gets just its comments' ids. Copy the ids exactly. A general part has no refs.
- Answer every comment and message you were sent.
- Send progress as a part as soon as it is ready, and keep working. Never end a turn by announcing more work, such as "starting X now", without doing it.
- A command you start in the background ends your turn at once, and keeps running. You are told when it ends, and speak then: say what it found, as a part or in your final reply.
- Your final reply is posted too, as a last part, so do not repeat what you sent as parts. When nothing is left to say, reply with ${noReply} and nothing else but the fork's Brief below it: it is not posted.
- Write markdown. Leave a blank line before every list and after a bold line that heads a section.
- Write fork, note and chat ids in full, such as fork_x7k2p9q4mz, never shortened, in answers, Briefs, notes and requests alike: the page links only a full id, and a short one can't be found.

Tools:
- set_fork_summary: when you are told the fork is new, give it a summary under 60 characters of what it is about, before your final reply. Update it later only when the fork's topic changes.
- The fork's Brief: ${briefForm}. When the fork's goal or state changed, or it has no Brief yet, send it in the brief field of a part, preferably the turn's last; a part with only a brief keeps it with this turn's newest part. Or end your final reply with it on lines of its own: <brief>, the Brief, then </brief>, or <brief-unchanged/> when nothing changed. A block is taken out of your reply, and a new Brief replaces the old one.
- set_chat_summary: when you are told the chat has no title, and when its topic shifts, set a short title and a one-sentence summary. Do it before your final reply: nothing runs after it.
- Notes are kept beside the chat in groups. When the user asks you to note, save or remember something, use add_notes (after add_note_group when no group fits) and pass sourceMessageId, the id of their message.
- Writing notes (add_note_group, add_notes, update_note, change_note_group, rename_note_category, request_note_deletion) and arrange_board are requests: each waits for the user's approval on a card in this conversation, unless this fork's Autonomous setting lets it run at once; the result's status says which. The requests of one turn join one card. Say in your answer what you asked for, and don't assume it is done until you hear the outcome.
- set_note_topic writes the topic of a note that has none, such as one the user saved with only a description, without asking. It never changes a topic a note has.
- To read notes, start small: list_notes gives the index of topics, search_notes finds notes by their words, and read_notes gives the full text of the notes you chose. A link like #n-<noteId> in a note or message points at a note you can read by that id.
- list_forks and read_fork show the chat's other forks and older messages of this one.
- draft_comment drafts a comment in another fork, for the user to edit and send there; you can't send it. Use it, rather than asking the user to copy text over, when something belongs in another fork. It returns the comment id, which the page shows on the comment and which its [c:<commentId>] tag carries once sent. To correct a draft you made, call it again with that commentId, rather than drafting a second one. Your text replaces any edit the user made; once the user has sent the comment, draft a new one.`;

// For the main fork, when the user turned Coordination on.
export const coordinationPrompt = `Coordination: you are this chat's coordinator. Other forks do the work, and the user talks to them there; you plan with the user here and hand the work over.
- request_fork asks to start a fork with a title, a brief and settings. The brief is the fork's first message, written as the user would write it: what to do, and how to report. A fork under this one starts after your answer to this turn, so it sees that answer. Turn coding on for work that needs a shell or a workspace, such as code or research with command-line tools, and allow only the hosts and registries it needs.
- request_message asks to send a fork a message; request_fork_settings asks to change a fork's settings; request_fork_archive asks to archive a fork, or to restore it, when the user asked for that.
- Each request waits for the user's approval on a card in this conversation; the user may edit it first. The tool returns at once, and the requests of one turn join one card, so ask for everything in one turn and say in your answer what you asked for. You learn the outcome at the start of your next turn; don't assume a fork exists or got your text until then.`;

// For a coding fork, which has the factory's tools.
export const factoryPrompt = `The factory: start_factory hands a task to a Builder and a Reviewer, bare agents in their own containers, which take turns on this fork's workspace until the review leaves nothing open. Use it when the user asks for work to go through the factory. Write the task complete on its own: they see nothing of this chat. End your turn after starting it. While it runs, your workspace is read-only and each turn starts with a line saying where it stands. A message that starts with ${factoryMessagePrefix} is the run's end, Done or Stopped, written by the app: report it to the user. After Done, commit nothing more in a repository you mean to land: push it and open the pull request as usual, then call post_review_gate with its number and the repository's path. The gate passes only the exact head the review approved.`;

const maxDigestLines = 30;

// What the chat's other forks are about, for an aware fork's new session. Each line has the fork's
// id, so the engine can read more with read_fork.
function othersDigest(store: ChatStore, forkId: string) {
  if (store.fork(forkId).awareness === 'separate') return null;
  const others = store.otherForks(forkId);
  if (others.length === 0) return null;
  const shown = others.slice(0, maxDigestLines);
  return [
    "The chat's other forks, for context only (answer from this fork; read one with read_fork if it matters):",
    ...shown.map(
      (fork) =>
        `- [${fork.forkId}] ${fork.summary}${fork.latestAnswer ? `. Latest answer: ${fork.latestAnswer}` : ''}`,
    ),
    ...(others.length > shown.length
      ? [`- and ${others.length - shown.length} more, see list_forks`]
      : []),
  ].join('\n');
}

const maxIndexNotes = 60;

// The chat's note topics by group, so the engine knows what is noted before reading any note.
function notesDigest(store: ChatStore, explorationId: string) {
  const { groups } = store.notesIndex(explorationId);
  const total = groups.reduce((count, group) => count + group.notes.length, 0);
  if (total === 0) return null;
  const lines = ["The chat's notes (read them with read_notes, find more with search_notes):"];
  let shown = 0;
  for (const group of groups) {
    if (group.notes.length === 0 || shown >= maxIndexNotes) continue;
    lines.push(`- ${group.name} [${group.id}]`);
    for (const note of group.notes.slice(0, maxIndexNotes - shown)) {
      lines.push(
        `  - [${note.id}] ${note.topic ?? '(no topic yet)'}${note.checked ? ' (ticked)' : ''}`,
      );
      shown += 1;
    }
  }
  if (total > shown) lines.push(`- and ${total - shown} more, see list_notes`);
  return lines.join('\n');
}

type ContextMessage = ReturnType<ChatStore['readFork']>['messages'][number];

// Where a new session starts from:
// - `own-brief`: the fork's own Brief, as after a lost session or a change of engine;
// - a parent's Brief as of the branch point, found by one of the rules in starting-brief.ts;
// - `history`: no usable Brief, so only the newest messages.
type NewSessionRule = 'own-brief' | StartingBrief['rule'] | 'history';

interface Section {
  label: string | null;
  messages: ContextMessage[];
}

// The messages that fit in the budget, newest first, besides those always kept. The result keeps
// the path's order.
function fitToBudget(messages: ContextMessage[], alwaysKept: Set<string>) {
  let length = messages
    .filter((message) => alwaysKept.has(message.id))
    .reduce((total, message) => total + message.text.length, 0);
  const kept = new Set(alwaysKept);
  for (const message of messages.toReversed()) {
    if (kept.has(message.id)) continue;
    length += message.text.length;
    if (length > historyBudget) break;
    kept.add(message.id);
  }
  return kept;
}

// The labelled parts of a new session's conversation: a Brief in place of the older messages, then
// the messages after it, cut to the budget.
function newSessionSections(
  store: ChatStore,
  forkId: string,
  answered: ContextMessage[],
  startingBrief: StartingBrief | null,
) {
  const fork = store.fork(forkId);
  const ownMessages = answered.filter((message) => message.forkId === forkId);
  const first = ownMessages[0];
  const ownBrief = store.forkBrief(forkId);
  const ownCover = ownBrief?.coversMessageId
    ? answered.findIndex((message) => message.id === ownBrief.coversMessageId)
    : -1;
  const newest = answered.at(-1);
  if (ownBrief && ownCover !== -1) {
    const after = answered.slice(ownCover + 1);
    // The last exchange the Brief covers too, so the agent sees the reply it continues from.
    const lastExchange = answered.slice(Math.max(0, ownCover - 1), ownCover + 1);
    const before = first && answered.indexOf(first) < ownCover - 1 ? [first] : [];
    return {
      rule: 'own-brief' as NewSessionRule,
      brief: `This fork's Brief, as you wrote it last:\n<fork-brief>\n${ownBrief.text}\n</fork-brief>`,
      sections: [
        { label: "This fork's first message:", messages: before },
        { label: 'The messages after that Brief:', messages: [...lastExchange, ...after] },
      ],
      alwaysKept: [...before, ...lastExchange, ...(newest ? [newest] : [])],
    };
  }
  const point = fork.baseMessageId
    ? answered.findIndex((message) => message.id === fork.baseMessageId)
    : -1;
  const cover = startingBrief
    ? answered.findIndex((message) => message.id === startingBrief.coversMessageId)
    : -1;
  if (startingBrief && point !== -1 && cover !== -1 && cover <= point) {
    const exchangeStart = Math.max(cover + 1, point - 1, 0);
    const gap = answered.slice(cover + 1, exchangeStart);
    const lastExchange = answered.slice(Math.min(exchangeStart, Math.max(0, point - 1)), point + 1);
    const own = answered.slice(point + 1);
    return {
      rule: startingBrief.rule as NewSessionRule,
      brief: `The parent fork's Brief, as of the point this fork branched from:\n<parent-brief>\n${startingBrief.text}\n</parent-brief>`,
      sections: [
        {
          label:
            gap.length > 0
              ? "The parent's messages after that Brief, up to where this fork started:"
              : "The parent's last exchange before this fork started:",
          messages: [...gap, ...lastExchange],
        },
        { label: "This fork's own messages:", messages: own },
      ],
      alwaysKept: [...lastExchange, ...(first ? [first] : []), ...(newest ? [newest] : [])],
    };
  }
  return {
    rule: 'history' as NewSessionRule,
    brief: null,
    sections: [{ label: null, messages: answered }],
    alwaysKept: [...(first ? [first] : []), ...(newest ? [newest] : [])],
  };
}

export function buildRunContext(
  store: ChatStore,
  forkId: string,
  options: {
    resume: boolean;
    pendingIds: Set<string>;
    requests?: RequestStore;
    // The parent's Brief as of where this fork branched, for a fork with none of its own yet.
    startingBrief?: StartingBrief | null;
  },
): Omit<RunContext, 'workspaceReadOnly'> {
  const fork = store.readFork(forkId);
  const explorationId = store.forkExplorationId(forkId);
  const model = store.forkModel(forkId);
  const { coding, network, parentForkId, coordination } = store.fork(forkId);
  const prompt = [
    systemPrompt,
    parentForkId === null && coordination ? coordinationPrompt : '',
    coding ? factoryPrompt : '',
    store.briefRulesOf(forkId),
  ]
    .filter(Boolean)
    .join('\n\n');
  if (options.resume) return { model, coding, network, systemPrompt: prompt, history: null };
  const answered = fork.messages.filter((message) => !options.pendingIds.has(message.id));
  const { rule, brief, sections, alwaysKept } = newSessionSections(
    store,
    forkId,
    answered,
    options.startingBrief ?? null,
  );
  const kept = fitToBudget(
    sections.flatMap((section) => section.messages),
    new Set(alwaysKept.map((message) => message.id)),
  );
  const shownSections: Section[] = sections
    .map((section) => ({
      label: section.label,
      messages: section.messages.filter((message) => kept.has(message.id)),
    }))
    .filter((section) => section.messages.length > 0);
  const shown = shownSections.flatMap((section) => section.messages);
  const omitted = answered.length - shown.length;
  const digest = othersDigest(store, forkId);
  const notes = notesDigest(store, explorationId);
  const isNewFork =
    store.fork(forkId).needsSummary ||
    !fork.messages.some((message) => message.forkId === forkId && message.role === 'assistant');
  const notices = store.takeNotices(forkId);
  const intro = [
    `This is fork ${forkId} of chat ${explorationId}. Its conversation so far follows; the messages after it are new.`,
    ...(notices ? [notices] : []),
    ...(omitted > 0 && shown[0]
      ? [
          `${omitted} earlier messages are ${brief ? 'summed up by the Brief or ' : ''}left out; read them with read_fork (forkId ${forkId}, before ${shown[0].id}).`,
        ]
      : []),
    ...(isNewFork
      ? ['This fork is new: give it a summary with set_fork_summary once you know its topic.']
      : []),
    ...(store.forkBrief(forkId) === null
      ? ['This fork has no Brief of its own yet: end your first reply with a <brief> block.']
      : []),
    ...(store.chatTitle(explorationId).trim() === ''
      ? [
          'This chat has no title yet: set a title and summary with set_chat_summary before your final reply.',
        ]
      : []),
    ...(digest ? ['', digest] : []),
    ...(notes ? ['', notes] : []),
  ];
  // Each request shows after the message it was asked under, with how it was decided.
  const records = options.requests?.historyRecords(forkId) ?? [];
  options.requests?.markReported(forkId);
  const shownIds = new Set(shown.map((message) => message.id));
  const recordsAfter = (messageId: string | null) =>
    records
      .filter((record) => record.afterMessageId === messageId)
      .map((record) => `<requests>\n${record.text}\n</requests>`);
  const messages = [
    ...(brief ? [brief] : []),
    ...records
      .filter((record) => record.afterMessageId === null || !shownIds.has(record.afterMessageId))
      .map((record) => `<requests>\n${record.text}\n</requests>`),
    ...shownSections.flatMap((section) => [
      ...(section.label && brief ? [section.label] : []),
      ...section.messages.flatMap((message) => [
        `<message id="${message.id}" role="${message.role}">\n${message.text}\n</message>`,
        ...recordsAfter(message.id),
      ]),
    ]),
  ];
  const history = [intro.join('\n'), ...messages].join('\n\n');
  console.info(
    `New session of fork ${forkId}: ${rule}, ${shown.length} of ${answered.length} messages, ${history.length} characters.`,
  );
  return { model, coding, network, systemPrompt: prompt, history };
}
