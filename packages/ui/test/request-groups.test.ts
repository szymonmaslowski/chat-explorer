import { describe, expect, it } from 'vitest';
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
