import { expect, type APIRequestContext } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

// A chat whose main fork may start forks with a card and add note groups without one, in a turn
// the test plays as the runner.
async function chatInTurn(request: APIRequestContext) {
  const { explorationId, mainForkId } = await newChat(request, 'Sort the shopping list');
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  await request.patch(`/api/forks/${mainForkId}/autonomous`, { data: { areas: ['notes'] } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  const tool = (name: string, args: object) => runner.tool(lease.toolsToken, name, args);
  const addGroups = async (count: number) => {
    for (let index = 1; index <= count; index++) {
      await tool('add_note_group', { name: `Group ${index}` });
    }
  };
  const askForFork = async () => {
    const asked = await tool('request_fork', { title: 'Research', brief: 'Look it up.' });
    return JSON.parse(asked.result.content[0].text).requestId as string;
  };
  // Claude answers and the turn ends, so an approved fork starts at once.
  const endTurn = () =>
    answerAndEndTurn(request, runner, {
      explorationId,
      forkId: mainForkId,
      leaseId: lease.leaseId,
      content: 'Asked.',
    });
  return { path: `/e/${explorationId}/f/${mainForkId}`, tool, addGroups, askForFork, endTurn };
}

test('folds handled requests next to each other into one row', async ({ page, request }) => {
  const chat = await chatInTurn(request);
  await chat.addGroups(3);
  await page.goto(chat.path);

  const row = page.locator('.request-group .row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('3 new note groups');
  await expect(row).toContainText('By Autonomous');
  await expect(page.locator('.request-card')).toHaveCount(0);

  await row.click();
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.request-card')).toHaveCount(3);
  await expect(page.locator('.request-card').first()).toContainText('Done');
  await row.click();
  await expect(page.locator('.request-card')).toHaveCount(0);

  // Opened groups last while the page stays loaded, not across a reload.
  await row.click();
  await page.reload();
  await expect(page.locator('.request-group .row')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.request-card')).toHaveCount(0);
});

test('opens and closes a group from the keyboard', async ({ page, request }) => {
  const chat = await chatInTurn(request);
  await chat.addGroups(2);
  await page.goto(chat.path);

  const row = page.locator('.request-group .row');
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toHaveAttribute('aria-controls', /^rg-/);
  await expect(page.locator('.request-card')).toHaveCount(2);
  await page.keyboard.press('Space');
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await expect(row).toBeFocused();
});

test('a waiting card stays in full and splits the handled ones around it', async ({
  page,
  request,
}) => {
  const chat = await chatInTurn(request);
  await chat.addGroups(1);
  await chat.askForFork();
  await chat.tool('add_note_group', { name: 'Later group' });
  await page.goto(chat.path);

  await expect(page.locator('.request-group .row')).toHaveCount(2);
  await expect(page.locator('.request-card.waiting')).toBeVisible();
  await expect(page.locator('.request-card')).toHaveCount(1);
});

test('a card decided on the page stays in full until the fork opens again', async ({
  page,
  request,
}) => {
  const chat = await chatInTurn(request);
  await chat.askForFork();
  await chat.endTurn();
  await page.goto(chat.path);

  const card = page.locator('.request-card');
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();
  await expect(card).toContainText('Approved 1 of 1');
  await expect(page.locator('.request-group')).toHaveCount(0);

  await page.reload();
  await expect(page.locator('.request-group .row')).toContainText('1 new fork');
  await expect(page.locator('.request-card')).toHaveCount(0);
});

test('shows rejected requests on the folded row', async ({ page, request }) => {
  const chat = await chatInTurn(request);
  await chat.addGroups(1);
  const requestId = await chat.askForFork();
  await request.post(`/api/requests/${requestId}/decide`, { data: { decision: 'reject' } });
  await page.goto(chat.path);

  const row = page.locator('.request-group .row');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.problem.rejected')).toHaveText('1 rejected');
  await expect(row).toContainText('By you and Autonomous');
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('folds many requests approved by Autonomous into one short row', async ({
    page,
    request,
  }) => {
    const chat = await chatInTurn(request);
    await chat.addGroups(12);
    await page.goto(chat.path);

    const row = page.locator('.request-group .row');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('12 new note groups');
    await expect(page.locator('.request-card')).toHaveCount(0);
    // At most two lines, with the first message and the reply box on screen with it.
    expect((await row.boundingBox())!.height).toBeLessThanOrEqual(64);
    await expect(row).toBeInViewport();
    await expect(page.locator('article').first()).toBeInViewport();
    await expect(page.locator('[data-dock] .reply-bar')).toBeInViewport();
  });
});
