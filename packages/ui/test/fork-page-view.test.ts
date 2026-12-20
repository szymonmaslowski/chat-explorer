import { expect, it } from 'vitest';
import { forkPageView, pointsIntoThread } from '../src/lib/fork-page-view';

it("opens a fork's page on its Brief, unless ?view= names a part", () => {
  expect(forkPageView({}, false)).toBe('brief');
  expect(forkPageView({ view: 'thread' }, false)).toBe('thread');
  expect(forkPageView({ view: 'brief' }, true)).toBe('brief');
  expect(forkPageView({ view: 'other' }, false)).toBe('brief');
});

it('opens the Thread for a page opened by a link into it', () => {
  expect(forkPageView({}, true)).toBe('thread');
  for (const hash of ['#m-msg_1', '#c-c1', '#b-b1']) expect(pointsIntoThread(hash)).toBe(true);
  for (const hash of ['', '#n-note_1', '#r-req_1']) expect(pointsIntoThread(hash)).toBe(false);
});
