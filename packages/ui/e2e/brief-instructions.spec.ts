import { expect } from '@playwright/test';
import { answeredChat, test } from './helpers';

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
