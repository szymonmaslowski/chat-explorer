import { expect } from '@playwright/test';
import { answerAndEndTurn, fakeRunner, newChat } from './coordinator-helpers';
import { test } from './helpers';

test("approves a fork the coordinator requested, with the user's edit", async ({
  page,
  request,
}) => {
  const { explorationId, mainForkId } = await newChat(request, 'Plan the settings page');

  // Coordination is the user's setting, on the main fork's settings page.
  await page.goto(`/e/${explorationId}/f/${mainForkId}/settings`);
  const requestSettings = page.getByRole('region', { name: 'Requests' });
  const coordination = requestSettings.getByRole('checkbox', { name: 'Coordination' });
  await coordination.check();
  await expect(coordination).toBeChecked();
  // The setting goes out through the outbox, and the runner reads it when it claims the turn.
  await expect
    .poll(async () => {
      const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
      return snapshot.forks.find((fork: { id: string }) => fork.id === mainForkId).coordination;
    })
    .toBe(true);

  const runner = fakeRunner(request);
  const { lease } = await runner.call('claim', {
    runnerId: 'e2e-runner',
    explorationId,
    waitMs: 5_000,
  });
  expect(lease.forkId).toBe(mainForkId);
  await runner.call(`forks/${mainForkId}/input`, { leaseId: lease.leaseId });
  await runner.call(`forks/${mainForkId}/turn/start`, { leaseId: lease.leaseId });
  const asked = await runner.tool(lease.toolsToken, 'request_fork', {
    title: 'Settings page',
    brief: 'Build the settings page.',
    coding: true,
    registries: ['npm'],
  });
  expect(asked.result.isError).toBeFalsy();
  const { forkId } = JSON.parse(asked.result.content[0].text);
  // The turn ends, so the approved fork starts at once, after its answer.
  await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'I asked for a fork.',
  });

  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  await expect(card).toContainText('Start a new fork "Settings page"');
  const bar = page.locator('.request-bar');
  // The card is on screen, so the bar that leads to it stays away.
  await expect(card).toBeInViewport();
  await expect(bar).toHaveCount(0);

  await card.getByRole('button', { name: 'Show and edit the details' }).click();
  await card.getByLabel("Brief: the fork's first message").fill('Build a smaller settings page.');
  await expect(card.locator('.edited')).toBeVisible();

  const approve = card.getByRole('button', { name: 'Approve 1' });
  await approve.click();
  await expect(card.getByRole('button', { name: 'Sure?' })).toBeVisible();
  await card.getByRole('button', { name: 'Sure?' }).click();

  const record = page.locator(`#r-${asked.result.content[0].text.match(/req_\w+/)[0]}`);
  await expect(record).toContainText('Approved 1 of 1');
  await expect(record).toContainText('Edited brief. Claude asked for:');
  await expect(bar).toHaveCount(0);

  await record.getByRole('link', { name: 'Open the fork' }).click();
  await expect(page).toHaveURL(new RegExp(`/f/${forkId}`));
  await expect(page.locator('.conversation')).toContainText('Build a smaller settings page.');
});

test('shows a dot on the chats list and the map while a request waits', async ({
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
  await runner.tool(lease.toolsToken, 'request_fork', { title: 'Research', brief: 'Look it up.' });

  await page.goto('/');
  const row = page
    .locator('.exploration')
    .filter({ has: page.locator(`code:text("${explorationId}")`) });
  await expect(row.locator('.attention-dot.request')).toBeVisible();
  await page.goto(`/e/${explorationId}/map`);
  await expect(page.locator('.attention-dot.request').first()).toBeVisible();
});

test('keeps edits on a card across a reload and shows them on another device', async ({
  page,
  request,
  browser,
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
  await runner.tool(lease.toolsToken, 'request_fork', { title: 'Research', brief: 'Look it up.' });

  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  await card.getByRole('button', { name: 'Show and edit the details' }).click();
  const brief = card.getByLabel("Brief: the fork's first message");
  const saved = page.waitForResponse(
    (response) => response.url().includes('/draft') && response.request().method() === 'PUT',
  );
  await brief.fill('Look it up, with sources.');
  expect((await saved).status()).toBe(200);

  await page.reload();
  const reloaded = page.locator('.request-card.waiting');
  await expect(reloaded.locator('.edited')).toBeVisible();
  await reloaded.getByRole('button', { name: 'Show and edit the details' }).click();
  await expect(reloaded.getByLabel("Brief: the fork's first message")).toHaveValue(
    'Look it up, with sources.',
  );

  const other = await (await browser.newContext()).newPage();
  await other.goto(`/e/${explorationId}/f/${mainForkId}`);
  const elsewhere = other.locator('.request-card.waiting');
  await elsewhere.getByRole('button', { name: 'Show and edit the details' }).click();
  await expect(elsewhere.getByLabel("Brief: the fork's first message")).toHaveValue(
    'Look it up, with sources.',
  );
  // A change on the first device arrives on the second while its field isn't in use.
  await brief.page().bringToFront();
  await reloaded.getByLabel('Reason for rejecting').fill('Not yet');
  await expect(elsewhere.getByLabel('Reason for rejecting')).toHaveValue('Not yet');
  await other.close();
});

test('starts a fork approved mid-turn once the turn answers, after that answer', async ({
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
  await runner.call(`forks/${mainForkId}/turn/start`, { leaseId: lease.leaseId });
  const asked = await runner.tool(lease.toolsToken, 'request_fork', {
    title: 'Research',
    brief: 'Look it up.',
  });
  const { forkId } = JSON.parse(asked.result.content[0].text);

  await page.goto(`/e/${explorationId}/f/${mainForkId}`);
  const card = page.locator('.request-card.waiting');
  await card.getByRole('button', { name: 'Approve 1' }).click();
  await card.getByRole('button', { name: 'Sure?' }).click();
  const record = page.locator('.request-card:not(.waiting)');
  await expect(record).toContainText('runs when Claude finishes answering');
  await expect(record.getByRole('link', { name: 'Open the fork' })).toHaveCount(0);
  // Opened again, the approved card that hasn't run yet still shows in full, not folded.
  await page.reload();
  await expect(record).toContainText('runs when Claude finishes answering');
  await expect(page.locator('.request-group')).toHaveCount(0);

  const answer = await answerAndEndTurn(request, runner, {
    explorationId,
    forkId: mainForkId,
    leaseId: lease.leaseId,
    content: 'Here is the plan.',
  });
  await expect(record).toContainText('Approved 1 of 1');
  await record.getByRole('link', { name: 'Open the fork' }).click();
  await expect(page).toHaveURL(new RegExp(`/f/${forkId}`));
  // The fork starts after the turn's answer. The page folds what a fork inherits, so the daemon
  // says it.
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  const fork = snapshot.forks.find((each: { id: string }) => each.id === forkId);
  expect(answer.id).toBeTruthy();
  expect(fork.baseMessageId).toBe(answer.id);
});
