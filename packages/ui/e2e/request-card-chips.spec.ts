import { expect, type APIRequestContext } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

// A coordinator asks for a new fork, and for a change to the settings of its own fork, which
// exists.
async function chatWithCard(
  request: APIRequestContext,
  brief: (forkId: string) => string = () => 'Look it up.',
) {
  const { explorationId, mainForkId } = await newChat(request, 'Plan the work');
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.tool(lease.toolsToken, 'request_fork', {
    title: 'Research',
    brief: brief(mainForkId),
  });
  await runner.tool(lease.toolsToken, 'request_fork_settings', {
    forkId: mainForkId,
    coding: true,
  });
  // The turn ends, so an approved fork starts at once, after its answer.
  await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'Asked.',
  });
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const [card] = snapshot.requests;
  const newForkId: string = card.items.find(
    (item: { original: { kind: string } }) => item.original.kind === 'fork',
  ).original.forkId;
  return { explorationId, mainForkId, newForkId, requestId: card.id as string };
}

test('a waiting card shows the forks that exist as chips, and one that does not yet as plain text', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId, newForkId } = await chatWithCard(request);
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  const [start, message] = [card.locator('.what').nth(0), card.locator('.what').nth(1)];

  // The new fork is not made until the card is approved: its id stays text, no chip leads to it.
  await expect(start).toContainText(`(${newForkId})`);
  await expect(start.locator('a.ref-chip')).toHaveCount(0);

  // The fork whose settings change exists, so the card names it with a chip.
  const chip = message.locator('a.ref-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip.locator('.ref-id')).toHaveText(mainForkId);
  await expect(chip).toHaveAttribute('href', `/e/${explorationId}`);
});

test('an approved card shows the new fork as a chip, and keeps its link to it', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId, newForkId, requestId } = await chatWithCard(request);
  await request.post(`/api/requests/${requestId}/decide`, { data: { decision: 'approve' } });
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  // A handled card shows folded into a row until opened.
  await page.locator('.request-group .row').click();
  const card = page.locator('.request-card:not(.waiting)');
  const start = card.locator('.what').first();
  const chip = start.locator('a.ref-chip');
  await expect(chip).toHaveCount(1);
  await expect(chip.locator('.ref-id')).toHaveText(newForkId);
  await expect(chip.locator('.ref-title')).toHaveText('Research');
  await expect(card.getByRole('link', { name: 'Open the fork' }).first()).toHaveAttribute(
    'href',
    `/e/${explorationId}/f/${newForkId}`,
  );
});

test('a rejected card never makes a chip for a fork that was not made', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId, newForkId, requestId } = await chatWithCard(request);
  await request.post(`/api/requests/${requestId}/decide`, {
    data: { decision: 'reject', reason: `Not ${newForkId}, thanks` },
  });
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  // A handled card shows folded into a row until opened.
  await page.locator('.request-group .row').click();
  const card = page.locator('.request-card:not(.waiting)');
  const start = card.locator('.what').first();
  await expect(start).toContainText(newForkId);
  await expect(start.locator('a.ref-chip')).toHaveCount(0);
  await expect(card.locator('.reason')).toContainText(`Not ${newForkId}, thanks`);
  await expect(card.locator('.reason a.ref-chip')).toHaveCount(0);
  // The fork it named does not exist, so nothing on the card links to it.
  await expect(card.locator(`a[href*="${newForkId}"]`)).toHaveCount(0);
});

test('what Claude asked for, shown beside an edit, names the forks it mentions with chips', async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId, requestId } = await chatWithCard(
    request,
    (forkId) => `Report to ${forkId} when done.`,
  );
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const [item, settings] = snapshot.requests[0].items;
  // An approval lists every item of the card, or the daemon refuses it as made on an old copy.
  const approved = await request.post(`/api/requests/${requestId}/decide`, {
    data: {
      decision: 'approve',
      items: [
        { id: item.id, selected: true, action: { ...item.original, brief: 'Report back.' } },
        { id: settings.id, selected: false },
      ],
    },
  });
  expect(approved.ok()).toBe(true);
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  await page.locator('.request-group .row').click();
  const asked = page.locator('.request-card:not(.waiting) .edits q');
  await expect(asked.locator('a.ref-chip .ref-id')).toHaveText(mainForkId);
});
