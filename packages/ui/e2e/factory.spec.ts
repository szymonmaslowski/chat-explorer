import { expect, type Page } from '@playwright/test';
import { doneRun, factoryFork, failedRun, runningRun } from './factory-helpers';
import { test } from './helpers';

// A run's box, named by when it started and its state, as a screen reader hears it.
const runItem = (page: Page, name: RegExp) =>
  page.getByRole('region', { name: 'Factory runs' }).getByRole('button', { name });

const distanceFromEnd = (page: Page) =>
  page
    .locator('[data-scroll-area]')
    .evaluate((area) => area.scrollHeight - area.scrollTop - area.clientHeight);

const stateHeaders = (page: Page) => page.locator('.state-header h3');

test('opens the factory runs from the header, and the conversation button goes back', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  await doneRun(await startRun('Add a save button'));
  await page.setViewportSize({ width: 1600, height: 800 });
  await page.goto(`/e/${explorationId}/f/${forkId}`);

  await page.getByRole('button', { name: 'Factory runs' }).click();

  await expect(page).toHaveURL(/view=factory/);
  await expect(runItem(page, /Done/)).toBeVisible();
  await page.getByRole('button', { name: 'Show the Thread' }).click();
  await expect(page).not.toHaveURL(/view=factory/);
  await expect(page.getByText('I started the factory.')).toBeVisible();
});

test('puts the factory runs in the fork actions menu on a narrow screen', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  await doneRun(await startRun('Add a save button'));
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`/e/${explorationId}/f/${forkId}`);

  await page.getByRole('button', { name: 'Fork actions' }).click();
  await page.getByRole('menuitem', { name: 'Factory runs' }).click();

  await expect(runItem(page, /Done/)).toBeVisible();
});

test('marks a failed run and a running run in the list, oldest first', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  await doneRun(await startRun('Add a save button'));
  await failedRun(await startRun('Add a cancel button'));
  await runningRun(await startRun('Add a reset button'));

  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory`);

  const states = page.getByRole('region', { name: 'Factory runs' }).locator('.run .state');
  await expect(states).toHaveText([
    'Done · 2 review rounds',
    'Stopped · A phase failed',
    'Building',
  ]);
  await expect(runItem(page, /A phase failed/)).toHaveClass(/failed/);
  await expect(runItem(page, /Building/)).toHaveClass(/active/);
  await expect(runItem(page, /Building/).locator('.pulse')).toBeVisible();
  await expect(runItem(page, /Done/)).not.toHaveClass(/failed|active/);
});

test('opens the list of runs at the newest, and stays there when a run starts live', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  for (let run = 0; run < 8; run += 1) await failedRun(await startRun('Add a cancel button'));
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory`);
  const boxes = page.getByRole('region', { name: 'Factory runs' }).locator('.run');
  await expect(boxes).toHaveCount(8);
  await expect.poll(() => distanceFromEnd(page)).toBeLessThan(2);

  await startRun('Add a reset button');

  await expect(boxes).toHaveCount(9);
  await expect(boxes.last()).toHaveClass(/active/);
  await expect.poll(() => distanceFromEnd(page)).toBeLessThan(2);
});

test("shows a run's states in order with their times, and opens at the newest", async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  await doneRun(await startRun('Add a save button'));
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory`);

  await runItem(page, /Done/).click();

  await expect(stateHeaders(page)).toHaveText([
    'Building',
    'Reviewing round 1',
    'Fixing round 1',
    'Reviewing round 2',
    'Done',
  ]);
  await expect(page.locator('.state-header .times').first()).toContainText(' to ');
  await expect.poll(() => distanceFromEnd(page)).toBeLessThan(2);
});

for (const [screen, viewport] of [
  ['narrow', { width: 390, height: 640 }],
  ['wide', { width: 1440, height: 640 }],
] as const) {
  test(`keeps the way back and the state in sight while a run scrolls, on a ${screen} screen`, async ({
    page,
    request,
  }) => {
    const { explorationId, forkId, startRun } = await factoryFork(request);
    const driver = await startRun('Add a save button');
    await doneRun(driver);
    await page.setViewportSize(viewport);
    await page.goto(`/e/${explorationId}/f/${forkId}?view=factory&run=${driver.runId}`);
    const scroller = page.locator('[data-scroll-area]');
    const box = (selector: string) =>
      page.locator(selector).evaluate((element) => element.getBoundingClientRect());
    await page.locator('.factory-phase').first().getByText('Message it received').click();

    // Into the first state's details, well past where the way back was.
    await scroller.evaluate((area) => (area.scrollTop = 0));
    await scroller.evaluate((area) => (area.scrollTop = 300));

    await expect(page.getByRole('button', { name: 'All runs' })).toBeInViewport();
    const area = await scroller.evaluate((element) => element.getBoundingClientRect());
    const bar = await box('.run-bar');
    const header = await box('[data-state="Building"] .state-header');
    expect(await scroller.evaluate((element) => element.scrollTop)).toBe(300);
    expect(Math.abs(bar.top - area.top)).toBeLessThan(2);
    expect(Math.abs(header.top - bar.bottom)).toBeLessThan(2);
  });
}

test("opens a phase's message, its findings and its transcript, down to a step's result", async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  const driver = await startRun('Add a save button');
  await doneRun(driver);
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory&run=${driver.runId}`);
  const building = page.locator('[data-state="Building"]');
  const firstReview = page.locator('[data-state="Reviewing round 1"]');

  await building.getByText('Message it received').click();
  await firstReview.getByText('f1').first().click();
  // Its transcript reads as a conversation turn's steps: how long it worked and how many.
  await building.getByRole('button', { name: /^Worked( for \S+)? · 2 steps$/ }).click();
  await building.getByRole('button', { name: 'Running pnpm test' }).click();

  await expect(building.locator('.message-text strong')).toHaveText('save');
  await expect(building.getByText('Summary: Built the save button')).toBeVisible();
  await expect(firstReview.locator('.verdict')).toHaveText('Changes requested');
  await expect(firstReview.getByText('The button has no label.')).toBeVisible();
  await expect(firstReview.getByText('resolved in round 2')).toBeVisible();
  await expect(building.locator('.result .left-out')).toHaveText('[… 5000 characters left out …]');
  await expect(page.locator('[data-state="Reviewing round 2"] .verdict')).toHaveText('Approved');
});

test('takes new steps and phases of a running run as they come, without a reload', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  const driver = await startRun('Add a reset button');
  const build = await runningRun(driver);
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory&run=${driver.runId}`);
  await expect(page.getByRole('button', { name: 'Reading toolbar.ts' })).toBeVisible();

  await driver.transcript(build, [
    { kind: 'tool', toolName: 'Bash', stepId: 'r2', text: 'Running pnpm build', truncated: false },
  ]);
  // A step with no result yet has nothing to open: a line, not a button.
  await expect(page.locator('.steps li', { hasText: 'Running pnpm build' })).toBeVisible();
  await driver.endPhase(build, {
    outcome: 'answered',
    report: { summary: 'Added it', checks: 'ok', answers: [] },
  });
  await driver.built('Added it', '3'.repeat(40));
  await driver.startPhase(
    'reviewer',
    '# Review, round 1 of 5\n\nReview the reset button.',
    '3'.repeat(40),
  );

  await expect(stateHeaders(page)).toHaveText(['Building', 'Reviewing round 1']);
});

test('shows a fork building while its factory runs, in its header and on its card', async ({
  page,
  request,
}) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  await runningRun(await startRun('Add a reset button'));

  await page.goto(`/e/${explorationId}/f/${forkId}`);
  await expect(page.locator('.controls .status .label')).toHaveText('building · Builder');
  await page.goto(`/e/${explorationId}/map`);

  await expect(page.locator('.fork-box .fork-status')).toHaveAttribute(
    'aria-label',
    'Status: building · Builder',
  );
});

test('goes back from a run to the list of runs', async ({ page, request }) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  const driver = await startRun('Add a save button');
  await doneRun(driver);
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory&run=${driver.runId}`);

  await page.getByRole('button', { name: 'All runs' }).click();

  await expect(page).not.toHaveURL(/run=/);
  await expect(runItem(page, /Done/)).toBeVisible();
});

test('lets a running run be stopped, but not while offline', async ({ page, request, context }) => {
  const { explorationId, forkId, startRun } = await factoryFork(request);
  const driver = await startRun('Add a reset button');
  await runningRun(driver);
  await page.goto(`/e/${explorationId}/f/${forkId}?view=factory&run=${driver.runId}`);
  const stop = page.getByRole('button', { name: 'Stop' });
  await expect(stop).toBeEnabled();

  await context.setOffline(true);

  await expect(stop).toBeDisabled();
  await context.setOffline(false);
});
