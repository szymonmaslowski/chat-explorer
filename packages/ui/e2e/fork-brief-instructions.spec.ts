import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { answeredChat, test, unsentChanges } from './helpers';

const mainForkOf = async (request: APIRequestContext, explorationId: string) => {
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  return snapshot.forks.find((fork: { parentForkId: string | null }) => !fork.parentForkId) as {
    id: string;
    briefInstructions: string;
  };
};
const savedRules = async (request: APIRequestContext, explorationId: string) =>
  (await mainForkOf(request, explorationId)).briefInstructions;
const field = (page: Page) => page.getByLabel("Rules for this fork's Brief");
const save = (page: Page) =>
  page.locator('.fork-rules').getByRole('button', { name: 'Save', exact: true });

test("saves a fork's own Brief instructions from its Brief view, offline too", async ({
  page,
  context,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=brief`);
  // Folded while the fork has none.
  await expect(field(page)).toBeHidden();
  await page.getByText('Brief instructions for this fork', { exact: true }).click();
  await expect(field(page)).toHaveValue('');
  await expect(save(page)).toBeDisabled();

  await field(page).fill('List the PRs you review.');
  await save(page).click();
  await expect.poll(() => savedRules(request, explorationId)).toBe('List the PRs you review.');
  // Open on its own once the fork has some, after a reload too.
  await page.reload();
  await expect(field(page)).toHaveValue('List the PRs you review.');

  await context.setOffline(true);
  await field(page).fill('Name every open PR.');
  await save(page).click();
  const unsent = page.locator('.fork-rules').getByText('Not sent yet');
  await expect(unsent).toBeVisible();
  await context.setOffline(false);
  await expect.poll(() => savedRules(request, explorationId)).toBe('Name every open PR.');
  await expect(unsent).toHaveCount(0);
});

test.describe('with the service worker', () => {
  // The page opens with no network only through its service worker.
  test.use({ serviceWorkers: 'allow' });

  test("keeps a fork's Brief instructions saved offline across a reload", async ({
    page,
    context,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    await page.goto('/');
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await page.reload();
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await page.goto(`/e/${explorationId}?view=brief`);
    await page.getByText('Brief instructions for this fork', { exact: true }).click();
    await expect(field(page)).toHaveValue('');
    // The device saves its copy of the chat a moment after it loads.
    await page.waitForTimeout(1_500);

    await context.setOffline(true);
    await field(page).fill('Written on the train.');
    await save(page).click();
    await page.reload();
    await expect(field(page)).toHaveValue('Written on the train.');
    expect(await unsentChanges(page)).toEqual(['fork.brief-instructions']);

    await context.setOffline(false);
    await expect
      .poll(() => savedRules(request, explorationId), { timeout: 15_000 })
      .toBe('Written on the train.');
  });
});

test("shows a fork's Brief instructions saved elsewhere, but not over a field being edited", async ({
  page,
  context,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const forkId = (await mainForkOf(request, explorationId)).id;
  await request.patch(`/api/forks/${forkId}/brief-instructions`, {
    data: { briefInstructions: 'First rules.' },
  });
  const path = `/e/${explorationId}?view=brief`;
  await page.goto(path);
  const second = await context.newPage();
  await second.goto(path);
  await expect(field(second)).toHaveValue('First rules.');

  // Saved on one page, the change reaches the other open page.
  await field(page).fill('Start with the goal.');
  await save(page).click();
  await expect(field(second)).toHaveValue('Start with the goal.');

  // Another device changes them while the second page edits the field: the edit stays there, and
  // the unedited first page follows.
  await field(second).fill('Typed here, not saved yet.');
  const response = await request.patch(`/api/forks/${forkId}/brief-instructions`, {
    data: { briefInstructions: 'Changed on the laptop.' },
  });
  expect(response.ok()).toBe(true);
  await expect(field(page)).toHaveValue('Changed on the laptop.');
  await expect(field(second)).toHaveValue('Typed here, not saved yet.');
});

test("sets a fork's Brief instructions from a card, with the user's edit", async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Plan the work');
  await request.patch(`/api/forks/${mainForkId}/coordination`, { data: { coordination: true } });
  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.tool(lease.toolsToken, 'request_fork_settings', {
    forkId: mainForkId,
    briefInstructions: 'List open PRs.',
  });
  await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'Asked.',
  });
  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  await card.getByRole('button', { name: 'Show and edit the details' }).click();
  const rules = card.getByLabel(/Brief instructions for this fork/);
  await expect(rules).toHaveValue('List open PRs.');
  await rules.fill('List open PRs, with their state.');
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();
  await expect
    .poll(async () => (await mainForkOf(request, explorationId)).briefInstructions)
    .toBe('List open PRs, with their state.');
});
