import { mount, RouterLinkStub } from '@vue/test-utils';
import { routerKey } from 'vue-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionRequest, RequestAction, RequestItem } from '@shared/requests';
import type { Fork, MessageHead } from '@shared/types';
import RequestCard from '../src/components/RequestCard.vue';
import { outbox } from '../src/stores/outbox';
import {
  branchPointLabel,
  decisionSummary,
  forksWithWaitingRequests,
  requestPlacement,
  waitingItemCount,
  waitingRequests,
} from '../src/lib/requests';

// The one fork the page knows, for the chips: the card's other forks do not exist (yet).
const knownFork = 'fork_kmnpqrstvw';
vi.mock('../src/lib/reference-lookup', () => ({
  referenceLookup: () => (reference: { id: string }) =>
    reference.id === 'fork_kmnpqrstvw'
      ? { title: 'The known fork', href: '/e/chat_x/f/fork_kmnpqrstvw' }
      : null,
}));

const decideRequest = vi.fn();
const saveRequestDraft = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock('../src/api', () => ({
  ApiError: class ApiError extends Error {
    status = 400;
    code = 'invalid';
  },
  api: {
    decideRequest: (...args: unknown[]) => decideRequest(...args),
    saveRequestDraft: (...args: unknown[]) => saveRequestDraft(...args),
  },
}));

const forkAction: RequestAction = {
  kind: 'fork',
  forkId: 'fork_new0000000',
  title: 'Settings page',
  brief: 'Build the settings page.',
  awareness: 'aware',
  coding: true,
  model: null,
  hosts: [],
  registries: [],
  credentials: [],
};

const request = (overrides: Partial<ActionRequest> = {}): ActionRequest => ({
  id: 'req_0000000001',
  explorationId: 'chat_x',
  forkId: 'fork_main',
  afterMessageId: 'm2',
  requestedBy: 'fork',
  items: [
    { id: 'i1', original: forkAction, final: null, outcome: null, detail: null, resultId: null },
    {
      id: 'i2',
      original: { kind: 'message', forkId: 'fork_new0000000', text: 'And tests.' },
      final: null,
      outcome: null,
      detail: null,
      resultId: null,
    },
  ],
  status: 'waiting',
  decidedBy: null,
  decidedAt: null,
  reason: null,
  allowedAreas: [],
  deferred: false,
  draft: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

const card = (value: ActionRequest) =>
  mount(RequestCard, {
    props: {
      request: value,
      explorationId: 'chat_x',
      forks: new Map(),
      noteGroups: new Map(),
      notes: new Map(),
      credentialNames: ['gh'],
    },
    global: { stubs: { RouterLink: RouterLinkStub }, provide: { [routerKey as symbol]: {} } },
  });

// Lets the outbox send the card's draft ahead of a decision.
const settle = async () => {
  for (let round = 0; round < 50; round += 1) await Promise.resolve();
};

const button = (wrapper: ReturnType<typeof card>, text: string) =>
  wrapper.findAll('button').find((each) => each.text().startsWith(text))!;

describe('request card', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    decideRequest.mockReset();
    outbox.clear();
    decideRequest.mockImplementation(async (_id, decision) => ({
      ...request(),
      status: decision.decision === 'approve' ? 'approved' : 'rejected',
    }));
  });
  afterEach(() => vi.useRealTimers());

  it('approves on the second click, with the ticks and the edits', async () => {
    const wrapper = card(request());
    await wrapper.findAll('input[type="checkbox"]')[1]!.setValue(false);
    expect(button(wrapper, 'Approve').text()).toBe('Approve 1');
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    await wrapper.find('textarea').setValue('Build it smaller.');
    expect(wrapper.find('.edited').exists()).toBe(true);
    await button(wrapper, 'Approve').trigger('click');
    expect(decideRequest).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('Sure?');
    await wrapper
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(decideRequest).toHaveBeenCalledWith('req_0000000001', {
      decision: 'approve',
      items: [{ id: 'i1', selected: true, action: { ...forkAction, brief: 'Build it smaller.' } }],
    });
  });

  it('shows a partly decided card with boxes and counts for the waiting items only', () => {
    const [first, second] = request().items;
    const wrapper = card(
      request({
        decidedAt: 5,
        decidedBy: 'user',
        items: [
          { ...first!, outcome: 'rejected', decidedAt: 5, decidedBy: 'user', reason: 'Too big' },
          second!,
        ],
      }),
    );

    expect(wrapper.findAll('.item input[type="checkbox"]')).toHaveLength(1);
    expect(wrapper.find('.item.rejected .outcome').text()).toBe('Rejected');
    expect(wrapper.find('.reason').text()).toBe('Reason: Too big');
    expect([button(wrapper, 'Reject').text(), button(wrapper, 'Approve').text()]).toEqual([
      'Reject 1',
      'Approve 1',
    ]);
    expect(wrapper.find('.summary').text()).toBe('1 of 2 decided · 1 waiting');
  });

  it('ticks the item that creates a fork along with an item on that fork, and says why', async () => {
    const wrapper = card(request());
    const [forkBox, messageBox] = wrapper.findAll('input[type="checkbox"]');
    await forkBox!.setValue(false);
    await messageBox!.setValue(false);

    await messageBox!.setValue(true);

    expect((forkBox!.element as HTMLInputElement).checked).toBe(true);
    expect(wrapper.find('.note').text()).toContain('Also ticked "Start a new fork "Settings page"');
  });

  it('shows where a new fork branches, and lets the user choose another fork and message', async () => {
    const fork = (id: string, tipMessageId: string, parentForkId: string | null) =>
      ({
        id,
        explorationId: 'chat_x',
        parentForkId,
        baseMessageId: null,
        tipMessageId,
        summary: id === 'fork_main' ? 'Main' : 'Side work',
        archivedAt: null,
      }) as unknown as Fork;
    const message = (id: string, parentId: string | null, role: 'user' | 'assistant') =>
      ({
        id,
        parentId,
        role,
        forkId: 'fork_side',
        createdAt: 0,
        answers: [],
      }) as unknown as MessageHead;
    const messages = new Map([
      ['m1', message('m1', null, 'user')],
      ['m2', message('m2', 'm1', 'assistant')],
      ['s1', message('s1', 'm2', 'user')],
      ['s2', message('s2', 's1', 'assistant')],
    ]);
    const wrapper = mount(RequestCard, {
      props: {
        request: request({
          items: [
            {
              ...request().items[0]!,
              original: { ...forkAction, parentForkId: 'fork_main', baseMessageId: null },
            },
          ],
        }),
        explorationId: 'chat_x',
        forks: new Map([
          ['fork_main', fork('fork_main', 'm2', null)],
          ['fork_side', fork('fork_side', 's2', 'fork_main')],
        ]),
        noteGroups: new Map(),
        notes: new Map(),
        credentialNames: [],
        messages,
        bodies: new Map([['s1', 'Plan the schema']]),
      },
      global: { stubs: { RouterLink: RouterLinkStub }, provide: { [routerKey as symbol]: {} } },
    });
    expect(wrapper.find('.branch-point').text()).toContain('the answer to this request');
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    const [forkSelect] = wrapper.findAll('select');
    expect(forkSelect!.findAll('option').map((option) => option.text())).toEqual([
      'Main (this fork)',
      'Side work',
    ]);
    await forkSelect!.setValue('fork_side');
    const choices = wrapper.findAll('select')[1]!.findAll('option');
    // Newest first, after the default.
    expect(choices.map((option) => option.element.value)).toEqual(['', 's2', 's1', 'm2', 'm1']);
    expect(choices[2]!.text()).toContain('Your message');
    expect(choices[2]!.text()).toContain('Plan the schema');
    await wrapper.findAll('select')[1]!.setValue('s1');
    expect(wrapper.find('.branch-point').text()).toContain('Plan the schema');
    await button(wrapper, 'Approve').trigger('click');
    await wrapper
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(decideRequest.mock.calls[0]![1].items[0].action).toMatchObject({
      parentForkId: 'fork_side',
      baseMessageId: 's1',
    });
  });

  it('names the base message of a fork the card made', () => {
    const made = {
      id: 'fork_new0000000',
      explorationId: 'chat_x',
      parentForkId: 'fork_main',
      baseMessageId: 'a1',
      tipMessageId: 'b1',
      summary: 'Settings page',
      archivedAt: null,
    } as unknown as Fork;
    const answer = {
      id: 'a1',
      parentId: null,
      role: 'assistant',
      forkId: 'fork_main',
      createdAt: Date.now(),
      answers: [],
    } as unknown as MessageHead;
    const wrapper = mount(RequestCard, {
      props: {
        request: request({
          status: 'approved',
          decidedBy: 'user',
          decidedAt: 1,
          items: [
            {
              ...request().items[0]!,
              original: { ...forkAction, parentForkId: 'fork_main', baseMessageId: null },
              outcome: 'done',
              resultId: 'fork_new0000000',
            },
          ],
        }),
        explorationId: 'chat_x',
        forks: new Map([['fork_new0000000', made]]),
        noteGroups: new Map(),
        notes: new Map(),
        credentialNames: [],
        messages: new Map([['a1', answer]]),
        bodies: new Map([['a1', 'Here is the plan']]),
      },
      global: { stubs: { RouterLink: RouterLinkStub }, provide: { [routerKey as symbol]: {} } },
    });
    const text = wrapper.find('.branch-point').text();
    expect(text).toContain("Claude's answer");
    expect(text).toContain('Here is the plan');
  });

  it('asks "Sure?" for Reject too, and lets the arming lapse', async () => {
    const wrapper = card(request());
    await button(wrapper, 'Reject').trigger('click');
    expect(wrapper.text()).toContain('Sure?');
    vi.advanceTimersByTime(3_100);
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).not.toContain('Sure?');
    await button(wrapper, 'Reject').trigger('click');
    await wrapper.find('.reason-input').setValue('Not now');
    await wrapper
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(decideRequest).toHaveBeenCalledWith('req_0000000001', {
      decision: 'reject',
      items: request().items.map((item) => ({
        id: item.id,
        selected: true,
        action: item.original,
      })),
      reason: 'Not now',
    });
  });

  it('warns about a credential', async () => {
    const wrapper = card(
      request({
        items: [
          {
            id: 'i1',
            original: { ...forkAction, credentials: ['gh'] },
            final: null,
            outcome: null,
            detail: null,
            resultId: null,
          },
        ],
      }),
    );
    expect(wrapper.find('.warning').text()).toContain('the fork can read it');
  });

  it('names a fork that exists with a chip, and one that is not made yet as plain text', () => {
    const wrapper = card(
      request({
        items: [
          {
            id: 'i1',
            original: forkAction,
            final: null,
            outcome: null,
            detail: null,
            resultId: null,
          },
          {
            id: 'i2',
            original: { kind: 'message', forkId: knownFork, text: 'Hello.' },
            final: null,
            outcome: null,
            detail: null,
            resultId: null,
          },
        ],
      }),
    );
    const [start, message] = wrapper.findAll('.what');
    // The new fork is made once the card is approved: its id is text, and nothing links to it.
    expect(start!.text()).toContain('(fork_new0000000)');
    expect(start!.find('a.ref-chip').exists()).toBe(false);
    // The known fork is a chip, with its id and title.
    const chip = message!.find('a.ref-chip');
    expect(chip.attributes('href')).toBe('/e/chat_x/f/fork_kmnpqrstvw');
    expect(chip.find('.ref-id').text()).toBe(knownFork);
    expect(chip.find('.ref-title').text()).toBe('The known fork');
  });

  it('shows a decided card read-only, with outcomes and the original of edited fields', () => {
    const wrapper = card(
      request({
        status: 'approved',
        decidedBy: 'user',
        decidedAt: 1,
        items: [
          {
            id: 'i1',
            original: forkAction,
            final: { ...forkAction, brief: 'Smaller.' },
            outcome: 'done',
            detail: null,
            resultId: 'fork_new0000000',
          },
          {
            id: 'i2',
            original: { kind: 'message', forkId: 'fork_x000000000', text: 'Hi' },
            final: { kind: 'message', forkId: 'fork_x000000000', text: 'Hi' },
            outcome: 'skipped',
            detail: "Not run: its fork wasn't created.",
            resultId: null,
          },
        ],
      }),
    );
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
    expect(wrapper.findAll('button')).toHaveLength(0);
    expect(wrapper.text()).toContain('Approved 1 of 2');
    expect(wrapper.text()).toContain('Edited brief. Claude asked for:');
    expect(wrapper.text()).toContain('Build the settings page.');
    expect(wrapper.text()).toContain("Not run: its fork wasn't created.");
    expect(wrapper.findComponent(RouterLinkStub).props('to')).toBe('/e/chat_x/f/fork_new0000000');
  });
});

describe('request placement', () => {
  const head = (id: string, role: 'user' | 'assistant'): MessageHead => ({
    id,
    explorationId: 'chat_x',
    forkId: 'fork_main',
    parentId: null,
    role,
    sender: role === 'user' ? 'user' : null,
    source: 'live',
    kind: 'reply',
    createdAt: 0,
    readAt: null,
    answers: [],
  });
  const path = [
    head('m1', 'user'),
    head('m2', 'user'),
    head('m3', 'assistant'),
    head('m4', 'user'),
  ];

  it("shows a card after the turn's answers, and one off the path at the end", () => {
    const placed = requestPlacement(
      [
        request(),
        request({ id: 'req_2', afterMessageId: 'gone' }),
        request({ id: 'req_3', afterMessageId: 'm4' }),
      ],
      path,
    );
    expect(placed.get('m3')?.map((each) => each.id)).toEqual(['req_0000000001']);
    expect(placed.get('m4')?.map((each) => each.id)).toEqual(['req_3']);
    expect(placed.get('end')?.map((each) => each.id)).toEqual(['req_2']);
  });

  it('lists the waiting cards oldest first, and sums up a decision', () => {
    const waiting = waitingRequests(
      [
        request({ id: 'b', createdAt: 2 }),
        request({ id: 'a', createdAt: 1 }),
        request({ id: 'c', status: 'rejected' }),
      ],
      'fork_main',
    );
    expect(waiting.map((each) => each.id)).toEqual(['a', 'b']);
    expect(decisionSummary(request())).toBe('2 requests · waiting for you');
    expect(decisionSummary(request({ status: 'rejected', decidedAt: null }))).toBe('Rejected');
  });

  it('keeps a partly decided card waiting, counting only its waiting items', () => {
    const [first, second] = request().items;
    const partly = request({
      items: [{ ...first!, outcome: 'done', decidedAt: 5, decidedBy: 'user' }, second!, second!],
    });

    expect({
      summary: decisionSummary(partly),
      waiting: waitingRequests([partly], 'fork_main').map((each) => each.id),
      forks: [...forksWithWaitingRequests([partly])],
      count: waitingItemCount([partly, request({ id: 'req_2' })]),
    }).toEqual({
      summary: '1 of 3 decided · 2 waiting',
      waiting: [partly.id],
      forks: ['fork_main'],
      count: 4,
    });
  });

  it('dates a branch point that is not from today', () => {
    const message = (createdAt: number) =>
      ({ id: 'm', parentId: null, role: 'user', createdAt }) as unknown as MessageHead;
    expect(branchPointLabel(message(Date.now()), new Map())).not.toMatch(/\d{1,2} \w{3} /);
    const lastYear = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    lastYear.setHours(9, 30);
    const label = branchPointLabel(message(lastYear.getTime()), new Map());
    expect(label).toContain(lastYear.toLocaleDateString([], { day: 'numeric', month: 'short' }));
  });

  it('says an approved card whose fork waits for the turn runs when Claude finishes', () => {
    const waitingForTurn = request({
      status: 'approved',
      decidedBy: 'user',
      decidedAt: null,
      deferred: true,
      items: [{ ...request().items[0]!, final: forkAction }],
    });
    expect(decisionSummary(waitingForTurn)).toBe('Approved · runs when Claude finishes answering');
    expect(decisionSummary({ ...waitingForTurn, decidedBy: 'autonomous' })).toBe(
      'Allowed by the autonomous setting · runs when Claude finishes answering',
    );
    expect(card(waitingForTurn).find('.outcome').text()).toContain(
      'Runs when Claude finishes answering',
    );
    // Not waiting for the user: the bar leaves it out.
    expect(waitingRequests([waitingForTurn], 'fork_main')).toEqual([]);
  });

  it("never sums up an autonomous run as approved, and names its item's outcome", () => {
    const run = (outcome: RequestItem['outcome']) =>
      decisionSummary(
        request({
          status: 'approved',
          decidedBy: 'autonomous',
          items: [{ ...request().items[1]!, outcome }],
        }),
      );
    expect(run('done')).toBe('Done by the autonomous setting');
    expect(run('failed')).toBe('Failed by the autonomous setting');
    expect(run('skipped')).toBe('Not run by the autonomous setting');
  });
});

describe('request bar', () => {
  it('counts the waiting requests, jumps to the oldest card and lists every card', async () => {
    const { default: RequestBar } = await import('../src/components/RequestBar.vue');
    const first = request();
    const second = request({ id: 'req_2', createdAt: 2 });
    document.body.innerHTML = `<section id="r-${first.id}"></section><section id="r-req_2"></section>`;
    // jsdom does not scroll: the page's scroller is an element, the document's own without a
    // scroll area.
    Element.prototype.scrollTo = (() => {}) as typeof Element.prototype.scrollTo;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const wrapper = mount(RequestBar, { props: { requests: [first, second] } });
    expect(wrapper.find('.jump').text()).toBe('4 requests waiting');
    await wrapper.find('.jump').trigger('click');
    expect(document.getElementById(`r-${first.id}`)!.classList).toContain('flash');
    await wrapper.find('.toggle').trigger('click');
    const lines = wrapper.findAll('.line');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.text()).toContain('Start a new fork "Settings page"');
    expect(lines[0]!.text()).toContain('and 1 more');
    await wrapper.setProps({ requests: [] });
    expect(wrapper.find('.request-bar').exists()).toBe(false);
  });
});

describe('attention', () => {
  it('puts a waiting request above an unseen answer', async () => {
    const { forkAttention, strongestAttention } = await import('../src/lib/read-state');
    const attention = forkAttention({
      forks: new Map(),
      forkRuns: new Map(),
      messages: new Map([
        [
          'm1',
          {
            id: 'm1',
            explorationId: 'chat_x',
            forkId: 'fork_main',
            parentId: null,
            role: 'assistant',
            sender: null,
            source: 'live',
            kind: 'reply',
            createdAt: 0,
            readAt: null,
            answers: [],
          },
        ],
      ]),
      requests: new Map([
        ['a', request()],
        ['b', request({ id: 'b', forkId: 'fork_done', status: 'approved' })],
      ]),
    });
    expect(attention.get('fork_main')).toBe('request');
    expect(attention.has('fork_done')).toBe(false);
    expect(strongestAttention(['unread', 'request'])).toBe('request');
    expect(strongestAttention([undefined, 'unread'])).toBe('unread');
  });
});

describe("the card's allow checkboxes", () => {
  const notesItem = {
    id: 'n1',
    original: {
      kind: 'notes',
      groupId: 'g1',
      notes: [{ topic: 'A' }],
      sourceMessageId: null,
    } as RequestAction,
    final: null,
    outcome: null,
    detail: null,
    resultId: null,
  };
  const mixed = () => request({ items: [request().items[0]!, request().items[1]!, notesItem] });

  beforeEach(() => {
    vi.useFakeTimers();
    decideRequest.mockReset();
    outbox.clear();
    decideRequest.mockImplementation(async () => request({ status: 'approved' }));
  });
  afterEach(() => vi.useRealTimers());

  const labels = (wrapper: ReturnType<typeof card>) =>
    wrapper.findAll('.allow label').map((label) => label.text());

  it('offers one per area the setting can cover, none for a coding fork', () => {
    // The fork item has coding on, so "new forks" is not offered.
    const wrapper = card(mixed());
    expect(labels(wrapper)).toEqual([
      'Allow notes actions without asking in this fork',
      'Allow messages to forks without asking in this fork',
    ]);
    const plain = card(
      request({
        items: [
          {
            ...request().items[0]!,
            original: { ...forkAction, coding: false },
          },
        ],
      }),
    );
    expect(labels(plain)[0]).toContain(
      'Allow fork creation and archiving without asking in this fork',
    );
    const withModel = card(
      request({
        items: [
          { ...request().items[0]!, original: { ...forkAction, coding: false, model: 'opus' } },
        ],
      }),
    );
    expect(labels(withModel)).toEqual([]);
  });

  it('shows archiving and restoring a fork, under the forks area', () => {
    const item = (id: string, archived: boolean) => ({
      id,
      original: { kind: 'fork_archive' as const, forkId: knownFork, archived },
      final: null,
      outcome: null,
      detail: null,
      resultId: null,
    });
    const wrapper = card(request({ items: [item('i1', true), item('i2', false)] }));
    const [archive, restore] = wrapper.findAll('.what');
    expect(archive!.text()).toMatch(/^Archive fork/);
    expect(archive!.find('.ref-title').text()).toBe('The known fork');
    expect(restore!.text()).toMatch(/^Restore fork/);
    // Nothing to edit, so no details toggle.
    expect(wrapper.find('[aria-label="Show and edit the details"]').exists()).toBe(false);
    expect(labels(wrapper)).toEqual([
      "Allow fork creation and archiving without asking in this fork  (new forks up to the runner's limit per hour)",
    ]);
  });

  it('sends the ticked areas with Approve only, and only for ticked items', async () => {
    const wrapper = card(mixed());
    const boxes = wrapper.findAll('.allow input');
    await boxes[0]!.setValue(true);
    await boxes[1]!.setValue(true);
    expect(wrapper.find('.allow .warning').exists()).toBe(true);
    // Unticking the message item leaves its area disabled and out of the approval.
    await wrapper.findAll('.item input[type="checkbox"]')[1]!.setValue(false);
    expect((wrapper.findAll('.allow input')[1]!.element as HTMLInputElement).disabled).toBe(true);
    await button(wrapper, 'Approve').trigger('click');
    await wrapper
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(decideRequest.mock.calls[0]![1]).toMatchObject({ allowAreas: ['notes'] });

    const rejecting = card(mixed());
    await rejecting.findAll('.allow input')[0]!.setValue(true);
    await button(rejecting, 'Reject').trigger('click');
    await rejecting
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(decideRequest.mock.calls[1]![1]).not.toHaveProperty('allowAreas');
  });
});

describe('saved card edits', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    decideRequest.mockReset();
    outbox.clear();
    decideRequest.mockImplementation(async () => request({ status: 'approved' }));
    saveRequestDraft.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  const draft = {
    items: [
      { id: 'i1', selected: true, action: { ...forkAction, brief: 'Saved brief.' } },
      {
        id: 'i2',
        selected: false,
        action: { kind: 'message', forkId: 'fork_new0000000', text: 'And tests.' } as RequestAction,
      },
    ],
    reason: 'Saved reason',
    allowAreas: [],
    savedAt: 5,
  };

  it('opens with the saved edits, as after a reload or on another device', async () => {
    const wrapper = card(request({ draft }));
    const ticks = wrapper.findAll('.line input[type="checkbox"]');
    expect((ticks[0]!.element as HTMLInputElement).checked).toBe(true);
    expect((ticks[1]!.element as HTMLInputElement).checked).toBe(false);
    expect(wrapper.find('.edited').exists()).toBe(true);
    expect((wrapper.find('.reason-input').element as HTMLInputElement).value).toBe('Saved reason');
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('Saved brief.');
  });

  it('saves the whole card through the outbox a moment after a change', async () => {
    const wrapper = card(request());
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    await wrapper.find('textarea').setValue('Typed brief.');
    await wrapper.find('.reason-input').setValue('Because');
    expect(saveRequestDraft).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    expect(saveRequestDraft).toHaveBeenCalledTimes(1);
    expect(saveRequestDraft.mock.calls[0]).toEqual([
      'req_0000000001',
      {
        items: [
          { id: 'i1', selected: true, action: { ...forkAction, brief: 'Typed brief.' } },
          { id: 'i2', selected: true, action: request().items[1]!.original },
        ],
        reason: 'Because',
        allowAreas: [],
      },
      false,
    ]);
  });

  it('keeps a draft the daemon could not take in the outbox, and holds the decisions', async () => {
    saveRequestDraft.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    });
    const wrapper = card(request());
    await wrapper.find('.reason-input').setValue('Offline reason');
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    expect(outbox.isPending('req_0000000001')).toBe(true);
    expect(outbox.changes.value).toMatchObject([
      { type: 'request.draft', requestId: 'req_0000000001', draft: { reason: 'Offline reason' } },
    ]);
    expect(wrapper.find('.offline-note').text()).toContain('Approve and Reject wait');
    expect((button(wrapper, 'Approve').element as HTMLButtonElement).disabled).toBe(true);
    expect((button(wrapper, 'Reject').element as HTMLButtonElement).disabled).toBe(true);
    // Back online, the outbox sends it and the decisions come back.
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    expect(outbox.isPending('req_0000000001')).toBe(false);
    expect((button(wrapper, 'Approve').element as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows another device's save, but not over a change made here and not saved yet", async () => {
    const wrapper = card(request());
    await wrapper.findAll('.line input[type="checkbox"]')[1]!.setValue(false);
    await wrapper.setProps({ request: request({ draft }) });
    // The fork item takes the other device's brief; the message keeps this device's untick.
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('Saved brief.');
    expect(
      (wrapper.findAll('.line input[type="checkbox"]')[1]!.element as HTMLInputElement).checked,
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    await settle();
    await wrapper.setProps({
      request: request({
        draft: { ...draft, items: [draft.items[0]!, { ...draft.items[1]!, selected: true }] },
      }),
    });
    expect(
      (wrapper.findAll('.line input[type="checkbox"]')[1]!.element as HTMLInputElement).checked,
    ).toBe(true);
  });

  it('sends the latest edits through the outbox ahead of the decision', async () => {
    const wrapper = card(request());
    await wrapper.find('[aria-label="Show and edit the details"]').trigger('click');
    await wrapper.find('textarea').setValue('Last keystroke.');
    await button(wrapper, 'Approve').trigger('click');
    await wrapper
      .findAll('button')
      .find((each) => each.text() === 'Sure?')!
      .trigger('click');
    await settle();
    expect(saveRequestDraft).toHaveBeenCalledTimes(1);
    expect(saveRequestDraft.mock.calls[0]![1]).toMatchObject({
      items: [{ id: 'i1', action: { brief: 'Last keystroke.' } }, { id: 'i2' }],
    });
    expect(saveRequestDraft.mock.invocationCallOrder[0]).toBeLessThan(
      decideRequest.mock.invocationCallOrder[0]!,
    );
    expect(decideRequest.mock.calls[0]![1]).toMatchObject({
      items: [{ id: 'i1', action: { brief: 'Last keystroke.' } }, { id: 'i2' }],
    });
  });
});
