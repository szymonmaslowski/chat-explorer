import { expect, type APIRequestContext } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

// A coordinator whose approved forks are Alpha and Coordinator, with no column, and "Answering in
// parts" in the column System. It then asks to move Coordinator after "Answering in parts", and to
// delete a note.
async function chatWithBoardCard(request: APIRequestContext) {
  const { explorationId, mainForkId } = await newChat(request, 'Plan the work');
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  for (const title of ['Alpha', 'Coordinator', 'Answering in parts']) {
    await runner.tool(lease.toolsToken, 'request_fork', { title, brief: `Work on ${title}.` });
  }
  await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'Asked.',
  });
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const [forks] = snapshot.requests;
  await request.post(`/api/requests/${forks.id}/decide`, { data: { decision: 'approve' } });
  const [, coordinator, parts] = forks.items.map(
    (item: { original: { forkId: string } }) => item.original.forkId,
  );
  await request.post(`/api/explorations/${explorationId}/board-columns`, {
    data: { name: 'System' },
  });
  const columns = (await (await request.get(`/api/explorations/${explorationId}`)).json())
    .exploration.boardColumns;
  await request.post(`/api/forks/${parts}/move`, {
    data: { columnId: columns[0].id, afterForkId: null },
  });
  const group = await (
    await request.post(`/api/explorations/${explorationId}/note-groups`, {
      data: { name: 'Ideas' },
    })
  ).json();
  const note = await (
    await request.post(`/api/explorations/${explorationId}/notes`, {
      data: { groupId: group.id, topic: 'Old idea', description: 'Cache the answers\nfor a day' },
    })
  ).json();
  await runner.tool(lease.toolsToken, 'arrange_board', {
    action: 'move_fork',
    forkId: coordinator,
    column: 'System',
    afterForkId: parts,
  });
  await runner.tool(lease.toolsToken, 'request_note_deletion', { noteId: note.id });
  return { explorationId, mainForkId };
}

for (const [width, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 844 }],
] as const) {
  test.describe(`at ${width} width`, () => {
    test.use({ viewport });

    test('a board card shows where the fork was and where it goes, and a deletion the note that goes', async ({
      page,
      request,
    }) => {
      const { explorationId, mainForkId } = await chatWithBoardCard(request);
      await page.goto(`/e/${explorationId}/f/${mainForkId}`);
      const card = page.locator('.request-card.waiting');
      const [move, deletion] = [card.locator('.item').nth(0), card.locator('.item').nth(1)];

      await expect(move.locator('.what')).toHaveText(
        /^Move\s*\S+\s*Coordinator\s*to System, after\s*\S+\s*Answering in parts$/,
      );
      await move.getByRole('button', { name: 'Show the details' }).click();
      await expect(move.locator('.change')).toHaveText(/Ungrouped, 2nd\s*→\s*System, 2nd/);
      await deletion.getByRole('button', { name: 'Show the details' }).click();
      await expect(deletion.locator('.note-title')).toHaveText('Old idea');
      await expect(deletion.locator('.note')).toContainText('in Ideas');
      await expect(deletion.locator('.excerpt')).toHaveText('Cache the answers\nfor a day');
      await expect(card).not.toContainText('Nothing to change here.');
      await expect(card.locator('.change')).toHaveCount(2);

      // Once approved, the board item keeps where the fork was, and names its target as asked.
      await card.getByRole('button', { name: 'Approve 2' }).click();
      await card.getByRole('button', { name: 'Sure?' }).click();
      const decided = page.locator('.request-card', { hasText: 'Approved 2 of 2' });
      await expect(decided.locator('.change')).toHaveText(
        /^Ungrouped, 2nd\s*→\s*System, after\s*\S+\s*Answering in parts$/,
      );
    });
  });
}
