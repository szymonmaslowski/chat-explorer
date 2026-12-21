import { expect, it } from 'vitest';
import { forkPageView } from '../src/lib/fork-page-view';

it("shows a fork's Thread, and its Brief only when ?view=brief asks for it", () => {
  expect(forkPageView({})).toBe('thread');
  expect(forkPageView({ view: 'thread' })).toBe('thread');
  expect(forkPageView({ view: 'other' })).toBe('thread');
  expect(forkPageView({ view: 'brief' })).toBe('brief');
});
