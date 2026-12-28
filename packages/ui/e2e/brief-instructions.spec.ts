import { expect } from '@playwright/test';
import { answeredChat, test, unsentChanges } from './helpers';

const chatOf = async (request: Parameters<typeof answeredChat>[0], explorationId: string) =>
  (await (await request.get(`/api/explorations/${explorationId}`)).json()).exploration;

test("saves the chat's Brief instructions, offline too", async ({ page, context, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}/settings`);
  const field = page.getByLabel('Brief instructions');
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await expect(field).toHaveValue('');
  await expect(save).toBeDisabled();

  await field.fill('Start with the goal.');
  await save.click();
  await expect
    .poll(async () => (await chatOf(request, explorationId)).briefInstructions)
    .toBe('Start with the goal.');
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(page.getByLabel('Brief instructions')).toHaveValue('Start with the goal.');

  // Offline, the change waits in the outbox and goes once the device is back online.
  await context.setOffline(true);
  await page.getByLabel('Brief instructions').fill('Name every open PR.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const unsent = page.locator('.brief-instructions-actions').getByText('Not sent yet');
  await expect(unsent).toBeVisible();
  await context.setOffline(false);
  await expect
    .poll(async () => (await chatOf(request, explorationId)).briefInstructions)
    .toBe('Name every open PR.');
  await expect(unsent).toHaveCount(0);
});

test.describe('with the service worker', () => {
  // The page opens with no network only through its service worker.
  test.use({ serviceWorkers: 'allow' });

  test('keeps Brief instructions saved offline across a reload', async ({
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
    await page.goto(`/e/${explorationId}/settings`);
    await expect(page.getByLabel('Brief instructions')).toHaveValue('');
    // The device saves its copy of the chat a moment after it loads.
    await page.waitForTimeout(1_500);

    await context.setOffline(true);
    await page.getByLabel('Brief instructions').fill('Written on the train.');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.reload();
    await expect(page.getByLabel('Brief instructions')).toHaveValue('Written on the train.');
    expect(await unsentChanges(page)).toEqual(['exploration.brief-instructions']);

    await context.setOffline(false);
    await expect
      .poll(async () => (await chatOf(request, explorationId)).briefInstructions, {
        timeout: 15_000,
      })
      .toBe('Written on the train.');
  });
});

test('shows Brief instructions saved elsewhere, but not over a field being edited', async ({
  page,
  context,
  request,
}) => {
  const explorationId = await answeredChat(request);
  const settings = `/e/${explorationId}/settings`;
  await page.goto(settings);
  const second = await context.newPage();
  await second.goto(settings);
  const field = page.getByLabel('Brief instructions');
  const secondField = second.getByLabel('Brief instructions');
  await expect(secondField).toHaveValue('');

  // Saved on one page, the change reaches the other open page.
  await field.fill('Start with the goal.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(secondField).toHaveValue('Start with the goal.');

  // Another device changes them while the second page edits the field: the edit stays there,
  // and the unedited first page follows.
  await secondField.fill('Typed here, not saved yet.');
  const response = await request.patch(`/api/explorations/${explorationId}`, {
    data: { briefInstructions: 'Changed on the laptop.' },
  });
  expect(response.ok()).toBe(true);
  await expect(field).toHaveValue('Changed on the laptop.');
  await expect(secondField).toHaveValue('Typed here, not saved yet.');
});
