import { describe, expect, it } from 'vitest';
import { forksNamed, type TurnEntry } from '../src/hooks/turn-forks.js';

const chatTool = (name: string) => `mcp__plugin_chat-explorer_chat-explorer__${name}`;
const call = (id: string, name: string, input: Record<string, unknown>): TurnEntry => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const result = (id: string, content: string): TurnEntry => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
});
const bash = (id: string, command: string) => call(id, 'Bash', { command });
const noLookup = () => null;

const forkA = 'fork_aaaaaaaaaa';
const forkB = 'fork_bbbbbbbbbb';

describe('the forks a turn named', () => {
  it("finds a fork by a chat-explorer tool's forkId, with or without its prefix", () => {
    const turn = [
      call('t1', chatTool('read_fork'), { forkId: forkA }),
      call('t2', chatTool('draft_comment'), { forkId: 'bbbbbbbbbb' }),
    ];

    expect(forksNamed(turn, noLookup)).toEqual([forkA, forkB]);
  });

  it('finds a fork by its branch in a push and in what the push printed', () => {
    const turn = [
      bash('t1', `git push -u origin fork/${forkA}/stop-hook`),
      result('t1', `* [new branch] fork/${forkB}/other -> fork/${forkB}/other`),
    ];

    expect(forksNamed(turn, noLookup)).toEqual([forkA, forkB]);
  });

  it("finds a pull request's fork by its branch in the turn's own results, without a lookup", () => {
    const lookups: number[] = [];
    const turn = [
      bash('t1', 'gh pr checks 141'),
      bash('t2', 'gh pr view 141 --json headRefName'),
      result('t2', `{"headRefName":"fork/${forkA}/terminal-parts"}`),
    ];

    const found = forksNamed(turn, (number) => (lookups.push(number), null));

    expect([found, lookups]).toEqual([[forkA], []]);
  });

  it('finds the fork of a pull request a create printed, by the branch the command named', () => {
    const turn = [
      bash('t1', `gh pr create --head fork/${forkA}/topic --title "Topic"`),
      result('t1', 'https://github.com/owner/repo/pull/142'),
    ];
    const lookups: number[] = [];

    const found = forksNamed(turn, (number) => (lookups.push(number), null));

    expect([found, lookups]).toEqual([[forkA], []]);
  });

  it("looks up the branch of a pull request the turn didn't show", () => {
    const turn = [bash('t1', 'gh pr merge 140 --auto')];

    expect(forksNamed(turn, (number) => (number === 140 ? `fork/${forkB}/tasks` : null))).toEqual([
      forkB,
    ]);
  });

  it('passes over a pull request whose branch it cannot find', () => {
    expect(forksNamed([bash('t1', 'gh pr view 99')], noLookup)).toEqual([]);
  });

  it('finds nothing in shapes that name no fork', () => {
    const turn = [
      call('t1', 'Read', { file_path: '/repo/forkId.ts' }),
      call('t2', 'Edit', { forkId: forkA }),
      bash('t3', 'git checkout fork/not-an-id/topic'),
      result('t3', 'fixes #12'),
    ];

    // Even a lookup that knows every pull request finds none: only what `gh` printed names one.
    expect(forksNamed(turn, () => `fork/${forkB}/any`)).toEqual([]);
  });

  it.each([
    [
      'the history `git log` showed',
      'git log --oneline -5',
      `a1b2c3d Merge pull request #140 from owner/fork/${forkA}/tasks\nd4e5f6a Merge pull request #139 from owner/fork/${forkB}/hook`,
    ],
    [
      'the pull requests `gh pr list` listed',
      'gh pr list',
      `141\tTerminal parts\tfork/${forkA}/parts\tOPEN\n140\tBackground tasks\tfork/${forkB}/tasks\tMERGED`,
    ],
    [
      'the branches `git branch -a` listed',
      'git branch -a',
      `  fork/${forkA}/parts\n  fork/${forkB}/tasks`,
    ],
  ])('names no fork from %s', (_output, command, output) => {
    const turn = [bash('t1', command), result('t1', output)];

    expect(forksNamed(turn, () => `fork/${forkA}/any`)).toEqual([]);
  });

  it("looks a pull request up, once, when the output shows several forks' branches with it", () => {
    const lookups: number[] = [];
    const turn = [
      bash('t1', 'gh pr merge 141 --auto'),
      result('t1', `Merged #141 (fork/${forkA}/parts), see also fork/${forkB}/tasks`),
    ];

    forksNamed(turn, (number) => (lookups.push(number), null));

    expect(lookups).toEqual([141]);
  });

  it('names each fork once, in the order of its first mention, five at most', () => {
    const ids = [
      'cccccccccc',
      'dddddddddd',
      'eeeeeeeeee',
      'ffffffffff',
      'gggggggggg',
      'hhhhhhhhhh',
    ];
    const turn = [
      call('t0', chatTool('read_fork'), { forkId: forkA }),
      bash('t1', `git push origin fork/${forkA}/again`),
      ...ids.map((id, index) => call(`t${index + 2}`, chatTool('read_fork'), { forkId: id })),
    ];

    expect(forksNamed(turn, noLookup)).toEqual([
      forkA,
      'fork_cccccccccc',
      'fork_dddddddddd',
      'fork_eeeeeeeeee',
      'fork_ffffffffff',
    ]);
  });
});
