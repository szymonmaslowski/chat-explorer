import { expect, it } from 'vitest';
import { forkPageView } from '../src/lib/fork-page-view';

it("shows a fork's Thread, and its Brief or factory runs only when ?view asks for them", () => {
  expect(forkPageView({})).toBe('thread');
  expect(forkPageView({ view: 'thread' })).toBe('thread');
  expect(forkPageView({ view: 'other' })).toBe('thread');
  expect(forkPageView({ view: 'brief' })).toBe('brief');
  expect(forkPageView({ view: 'factory' })).toBe('factory');
});
