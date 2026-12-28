import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { createMemoryHistory, createRouter } from 'vue-router';
import type { Fork, MessageHead } from '@shared/types';
import ForkBriefView from '../src/components/ForkBriefView.vue';

const askForBrief = vi.fn(async (_forkId: string) => ({ ok: true }));
vi.mock('../src/api', () => ({
  ApiError: class extends Error {},
  api: { askForBrief: (forkId: string) => askForBrief(forkId) },
}));

const fork = {
  id: 'fork_one',
  explorationId: 'chat_one',
  coding: false,
  archivedAt: null,
  briefInstructions: '',
} as Fork;

// A fork that has answered and has no Brief yet, so the view offers to ask for one.
async function mountView() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: {} }],
  });
  await router.push('/');
  const props = {
    fork,
    brief: null,
    path: [{ id: 'm1', forkId: 'fork_one', role: 'assistant', createdAt: 1 } as MessageHead],
    working: false,
    tooLongBrief: null as string | null,
  };
  return mount(ForkBriefView, { props, global: { plugins: [router] } });
}

it('offers to ask again once a reply to the ask was too long, though no turn was seen', async () => {
  const view = await mountView();
  await view.get('button').trigger('click');
  await flushPromises();
  expect(view.text()).toContain('Asked the fork for a fresh Brief.');

  // The ask started and ended between two updates of the page: only its too-long reply arrives.
  await view.setProps({ tooLongBrief: 'x'.repeat(3_100) });
  expect(view.text()).not.toContain('Asked the fork for a fresh Brief.');
  expect(view.get('.out-of-date button').text()).toBe('Write a Brief');
  expect(view.text()).toContain('Brief too long, not saved (3,100 of 3,000 characters)');
});

it("isn't left asked when the reply comes before the ask's request returns", async () => {
  let respond = () => {};
  askForBrief.mockImplementationOnce(
    () => new Promise((resolve) => (respond = () => resolve({ ok: true }))),
  );
  const view = await mountView();
  await view.get('button').trigger('click');
  await view.setProps({ tooLongBrief: 'x'.repeat(3_100) });
  respond();
  await flushPromises();
  expect(view.text()).not.toContain('Asked the fork for a fresh Brief.');
  expect(view.get('.out-of-date button').text()).toBe('Write a Brief');
});
