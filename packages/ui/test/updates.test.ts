import type { MessageHead } from '@shared/types';
import { describe, expect, it } from 'vitest';
import { collapsedUpdateGroups } from '../src/lib/updates';

// u: an unread update, r: a read update, a: a reply of the agent's, q: a user message.
function messages(shape: string) {
  return [...shape].map(
    (letter, index) =>
      ({
        id: `${letter}${index}`,
        role: letter === 'q' ? 'user' : 'assistant',
        kind: letter === 'u' || letter === 'r' ? 'update' : 'reply',
        readAt: letter === 'u' || letter === 'a' ? null : 1,
      }) as MessageHead,
  );
}
const groupIds = (shape: string) =>
  collapsedUpdateGroups(messages(shape)).map((group) => group.map((message) => message.id));

describe('collapsing updates', () => {
  it.each([
    ['folds directly consecutive unread updates into one group', 'quuu', [['u1', 'u2', 'u3']]],
    ['leaves a single unread update on its own', 'qau', []],
    [
      'splits a run at a read update, which stays out',
      'uuruu',
      [
        ['u0', 'u1'],
        ['u3', 'u4'],
      ],
    ],
    [
      'splits a run at a reply',
      'uuauu',
      [
        ['u0', 'u1'],
        ['u3', 'u4'],
      ],
    ],
    ['splits a run at a user message', 'uuqu', [['u0', 'u1']]],
    ['folds no read updates', 'rrr', []],
  ])('%s', (_rule, shape, expected) => {
    expect(groupIds(shape)).toEqual(expected);
  });
});
