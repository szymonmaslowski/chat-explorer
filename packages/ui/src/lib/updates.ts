import type { MessageHead } from '@shared/types';
import { isUnread } from './read-state';

// How an update, an answer no user message asked for, is labelled in place of who answered, and
// how a collapsed run of them is.
export const updateLabel = 'Update';
export const updateGroupLabel = (count: number) => `${count} updates`;

type GroupedMessage = Pick<MessageHead, 'id' | 'role' | 'kind' | 'readAt'>;

// Which updates collapse into one line, given the fork's messages in order: every run of at least
// two directly consecutive updates that are all unread. A read update, a reply or a user message
// between them ends the run.
export function collapsedUpdateGroups<Message extends GroupedMessage>(messages: Message[]) {
  const groups: Message[][] = [];
  let run: Message[] = [];
  const endRun = () => {
    if (run.length >= 2) groups.push(run);
    run = [];
  };
  for (const message of messages) {
    if (message.kind === 'update' && isUnread(message)) run.push(message);
    else endRun();
  }
  endRun();
  return groups;
}
