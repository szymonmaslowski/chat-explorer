import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { scrollPageTo, test } from './helpers';

// A card of three note groups, asked in a turn that then ended, after a message taller than the
// screen, so the card can be scrolled out of view.
async function cardOfThree(request: APIRequestContext) {
  const paragraphs = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}.`);
  const { explorationId, mainForkId } = await newChat(request, paragraphs.join('\n\n'));
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  for (const name of ['Fruit', 'Dairy', 'Bakery']) {
    await runner.tool(lease.toolsToken, 'add_note_group', { name });
  }
  await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'Asked for three groups.',
  });
  return `/e/${explorationId}/f/${mainForkId}`;
}

async function approveOneThenRejectTheRest(page: Page, request: APIRequestContext) {
  await page.goto(await cardOfThree(request));
  // The long message opens folded, so it takes room only once shown.
  await page.getByRole('button', { name: 'Show the message' }).click();
  await expect(page.getByText('Paragraph 60.')).toBeAttached();
  const card = page.locator('.request-card');
  const boxes = card.locator('.item input[type="checkbox"]');
  await boxes.nth(1).uncheck();
  await boxes.nth(2).uncheck();
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();

  await expect(card).toContainText('1 of 3 decided · 2 waiting');
  await expect(card.locator('.item').first()).toContainText('Done');
  await expect(boxes).toHaveCount(2);
  for (const box of await boxes.all()) await expect(box).toBeChecked();
  await expect(card).toHaveClass(/waiting/);
  await scrollPageTo(page, 0);
  await expect(page.locator('.request-bar .jump')).toHaveText('2 requests waiting');

  await card.getByLabel('Reason for rejecting').fill('Not these two');
  await card.getByRole('button', { name: 'Reject 2' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();

  await expect(card).toContainText('Approved 1 of 3');
  await expect(card.locator('.item.rejected')).toHaveCount(2);
  await expect(card).toContainText('Reason: Not these two');
  await expect(page.locator('.request-bar')).toHaveCount(0);
  // Seen waiting on this visit, the card stays in full; on the next, it folds.
  await expect(page.locator('.request-group')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.request-group .row')).toContainText('3 new note groups');
  await expect(page.locator('.request-card')).toHaveCount(0);
}

test('approves one request of three, then rejects the other two with a reason', async ({
  page,
  request,
}) => {
  await approveOneThenRejectTheRest(page, request);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('approves one request of three, then rejects the other two with a reason', async ({
    page,
    request,
  }) => {
    await approveOneThenRejectTheRest(page, request);
  });
});
