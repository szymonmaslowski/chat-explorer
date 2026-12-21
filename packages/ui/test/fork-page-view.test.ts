import { beforeEach, expect, it } from 'vitest';
import {
  forkPageView,
  pointsIntoThread,
  rememberedView,
  rememberView,
} from '../src/lib/fork-page-view';

beforeEach(() => localStorage.clear());

it("opens a fork's page on its Brief the first time, unless ?view= names a part", () => {
  expect(forkPageView({}, false, null)).toBe('brief');
  expect(forkPageView({ view: 'thread' }, false, 'brief')).toBe('thread');
  expect(forkPageView({ view: 'brief' }, true, 'thread')).toBe('brief');
  expect(forkPageView({ view: 'other' }, false, null)).toBe('brief');
});

it('opens the Thread for a page opened by a link into it', () => {
  expect(forkPageView({}, true, 'brief')).toBe('thread');
  for (const hash of ['#m-msg_1', '#c-c1', '#b-b1']) expect(pointsIntoThread(hash)).toBe(true);
  for (const hash of ['', '#n-note_1', '#r-req_1']) expect(pointsIntoThread(hash)).toBe(false);
});

it('opens a page on the part it showed last, remembered per page on this device', () => {
  expect(rememberedView('/e/chat_a')).toBeNull();
  rememberView('/e/chat_a', 'thread');
  rememberView('/e/chat_a/f/fork_b', 'brief');
  expect(rememberedView('/e/chat_a')).toBe('thread');
  expect(rememberedView('/e/chat_a/f/fork_b')).toBe('brief');
  expect(forkPageView({}, false, rememberedView('/e/chat_a'))).toBe('thread');
  localStorage.setItem('fork-view:/e/chat_c', 'nonsense');
  expect(rememberedView('/e/chat_c')).toBeNull();
});
