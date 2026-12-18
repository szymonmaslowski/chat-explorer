import { expect } from '@playwright/test';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

async function openChat(request: Parameters<typeof attachFakeSession>[0]) {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Start' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'An answer.');
  await detachFakeSession(request);
  return explorationId as string;
}

test.describe('on a wide screen', () => {
  test.use({ viewport: { width: 1100, height: 700 } });

  test('keeps the chat settings button in the fork title row', async ({ page, request }) => {
    const explorationId = await openChat(request);
    await page.goto(`/e/${explorationId}`);
    const header = page.locator('.exploration-header');
    const button = header.locator('.title-row').getByRole('button', { name: 'Chat settings' });
    await expect(button).toBeVisible();
    await expect(header.locator('.bar').getByRole('button', { name: 'Chat settings' })).toHaveCount(
      0,
    );
    await expect(button).toHaveAttribute('aria-pressed', 'false');

    await button.click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('region', { name: 'Chat settings' })).toBeVisible();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await button.click();
    await expect(page).toHaveURL(`/e/${explorationId}`);
  });

  test('leaves it in the top bar on a page with no fork', async ({ page, request }) => {
    const explorationId = await openChat(request);
    await page.goto(`/e/${explorationId}/notes`);
    const header = page.locator('.exploration-header');
    await expect(
      header.locator('.bar').getByRole('button', { name: 'Chat settings' }),
    ).toBeVisible();
    await page.goto(`/e/${explorationId}/map`);
    await expect(
      header.locator('.bar').getByRole('button', { name: 'Chat settings' }),
    ).toBeVisible();
  });
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

  test('moves it into the fork actions menu', async ({ page, request }) => {
    const explorationId = await openChat(request);
    await page.goto(`/e/${explorationId}`);
    const header = page.locator('.exploration-header');
    await expect(header.getByRole('button', { name: 'Chat settings' })).toHaveCount(0);

    await header.getByRole('button', { name: 'Fork actions' }).click();
    const item = page
      .getByRole('menu', { name: 'Fork actions' })
      .getByRole('menuitem', { name: 'Chat settings' });
    await item.click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByRole('region', { name: 'Chat settings' })).toBeVisible();

    // The same item goes back, and is marked as pressed while the settings are open.
    await header.getByRole('button', { name: 'Fork actions' }).click();
    const again = page.getByRole('menuitem', { name: 'Chat settings' });
    await expect(again).toHaveAttribute('aria-pressed', 'true');
    await again.click();
    await expect(page).toHaveURL(`/e/${explorationId}`);
  });
});
