import { shallowMount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import type { MessageHead } from '@shared/types';
import RequestCard from '../src/components/RequestCard.vue';
import RequestList from '../src/components/RequestList.vue';
import { openRequestGroups } from '../src/stores/open-request-groups';
import type { ActionRequest, RequestItem } from '@shared/requests';
import { deciderSummary, kindsSummary, problemCounts, requestSegments } from '../src/lib/requests';

const item = (outcome: RequestItem['outcome'], id = 'i1'): RequestItem => ({
  id,
  original: { kind: 'note_group_change', noteId: 'note_a', groupId: 'grp_a' },
  final: null,
  outcome,
  detail: null,
  resultId: null,
});

const card = (id: string, overrides: Partial<ActionRequest> = {}): ActionRequest => ({
  id,
  explorationId: 'chat_x',
  forkId: 'fork_main',
  afterMessageId: 'm1',
  requestedBy: 'fork',
  items: [item('done')],
  status: 'approved',
  decidedBy: 'autonomous',
  decidedAt: new Date(2026, 11, 17, 18, 13).getTime(),
  reason: null,
  allowedAreas: [],
  deferred: false,
  draft: null,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
});

describe('requestSegments', () => {
  it('folds handled cards next to each other, and a waiting or kept card splits them', () => {
    const waiting = card('r3', { status: 'waiting', items: [item(null)] });
    const segments = requestSegments(
      [card('r1'), card('r2'), waiting, card('r4'), card('r5'), card('r6')],
      new Set(['r5']),
    );
    expect(
      segments.map((segment) =>
        segment.kind === 'card'
          ? segment.request.id
          : segment.requests.map((request) => request.id),
      ),
    ).toEqual([['r1', 'r2'], 'r3', ['r4'], 'r5', ['r6']]);
  });
});

describe('a card that waits for the asking turn to end', () => {
  it('stays open until it has run, and folds after', () => {
    const held = card('r2', { decidedBy: 'user', deferred: true, items: [item(null)] });
    const ids = (requests: ActionRequest[]) =>
      requestSegments(requests, new Set()).map((segment) =>
        segment.kind === 'card' ? segment.request.id : segment.requests.map(({ id }) => id),
      );
    expect(ids([card('r1'), held, card('r3')])).toEqual([['r1'], 'r2', ['r3']]);
    const ran = { ...held, deferred: false, items: [item('done')] };
    expect(ids([card('r1'), ran, card('r3')])).toEqual([['r1', 'r2', 'r3']]);
  });
});

describe('the folded row', () => {
  it('counts what the cards asked for by kind, notes one by one', () => {
    const notes = card('r2', {
      items: [
        {
          ...item('done'),
          original: { kind: 'notes', groupId: 'grp_a', notes: [{}, {}], sourceMessageId: null },
        },
      ],
    });
    expect(kindsSummary([card('r1'), notes, card('r3')])).toBe('2 note moves, 2 new notes');
    expect(kindsSummary([card('r1')])).toBe('1 note move');
  });

  it('says who decided, and spans the minutes when they differ', () => {
    const later = new Date(2026, 11, 17, 18, 20).getTime();
    expect(deciderSummary([card('r1'), card('r2')])).toMatch(/^By Autonomous · [^–]+$/);
    expect(
      deciderSummary([card('r1'), card('r2', { decidedBy: 'user', decidedAt: later })]),
    ).toMatch(/^By you and Autonomous · .+–.+$/);
  });

  it('dates a range across days at both ends', () => {
    const day = (date: number) =>
      new Date(2026, 11, date).toLocaleDateString([], { day: 'numeric', month: 'short' });
    const across = deciderSummary([
      card('r1', { decidedAt: new Date(2026, 11, 3, 23, 40).getTime() }),
      card('r2', { decidedAt: new Date(2026, 11, 4, 9, 5).getTime() }),
    ]);
    expect(across).toContain(`${day(3)} `);
    expect(across).toContain(`–${day(4)} `);
    const sameDay = deciderSummary([
      card('r1', { decidedAt: new Date(2026, 11, 3, 9, 5).getTime() }),
      card('r2', { decidedAt: new Date(2026, 11, 3, 9, 50).getTime() }),
    ]);
    expect(sameDay.split(day(3)).length).toBe(2);
  });

  it('names failed, rejected and not run requests, and nothing when all are done', () => {
    const mixed = card('r1', {
      items: [item('done'), item('failed', 'i2'), item('skipped', 'i3'), item('skipped', 'i4')],
    });
    const rejected = card('r2', { status: 'rejected', items: [item('rejected')] });
    expect(problemCounts([mixed, rejected])).toEqual([
      { outcome: 'failed', label: 'failed', count: 1 },
      { outcome: 'rejected', label: 'rejected', count: 1 },
      { outcome: 'skipped', label: 'not run', count: 2 },
    ]);
    expect(problemCounts([card('r3')])).toEqual([]);
  });
});

describe('RequestList', () => {
  afterEach(() => openRequestGroups.clear());

  it('gives every card the messages and their texts, in full and in an open group', () => {
    const messages = new Map([['m1', { id: 'm1' } as MessageHead]]);
    const bodies = new Map([['m1', 'The first message']]);
    openRequestGroups.add('r1');
    const list = shallowMount(RequestList, {
      props: {
        requests: [card('r1'), card('r2', { status: 'waiting', items: [item(null)] })],
        keptOpen: new Set<string>(),
        explorationId: 'chat_x',
        forks: new Map(),
        noteGroups: new Map(),
        notes: new Map(),
        credentialNames: [],
        messages,
        bodies,
      },
    });
    const cards = list.findAllComponents(RequestCard);
    expect(cards).toHaveLength(2);
    for (const each of cards) {
      expect([...(each.props('messages')?.keys() ?? [])]).toEqual(['m1']);
      expect([...(each.props('bodies')?.values() ?? [])]).toEqual(['The first message']);
    }
  });

  it('keeps a group open when a card folds in front of it', () => {
    openRequestGroups.add('r2');
    const list = shallowMount(RequestList, {
      props: {
        requests: [card('r1'), card('r2')],
        keptOpen: new Set<string>(),
        explorationId: 'chat_x',
        forks: new Map(),
        noteGroups: new Map(),
        notes: new Map(),
        credentialNames: [],
        messages: new Map(),
        bodies: new Map(),
      },
    });
    expect(list.find('.row').attributes('aria-expanded')).toBe('true');
  });
});
