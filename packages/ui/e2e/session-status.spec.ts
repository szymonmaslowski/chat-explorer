import { expect } from '@playwright/test';
import { answeredChat, attachFakeSession, detachFakeSession, shimId, test } from './helpers';

test('asks to wake Claude in its terminal when it stopped listening with messages queued', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await attachFakeSession(request, explorationId);
  await page.goto(`/e/${explorationId}?view=thread`);
  const status = page.locator('.status .label');
  await expect(status).toHaveText('paused');

  await page.getByPlaceholder('Reply to Claude').fill('Are you there?');
  await page.getByRole('button', { name: 'Submit' }).click();

  const notice = page.locator('.terminal-paused');
  await expect(notice).toHaveText('Messages wait: tell Claude in its terminal to continue.');
  await expect(status).toHaveText('paused');
  await detachFakeSession(request);
  await expect(notice).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

  test('shows the paused terminal in a box above the reply box, in full', async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    await attachFakeSession(request, explorationId);
    await page.goto(`/e/${explorationId}?view=thread`);
    const status = page.locator('.status .label');
    await expect(status).toHaveText('paused');

    await page.getByPlaceholder('Reply to Claude').fill('Are you there?');
    await page.getByRole('button', { name: 'Submit' }).click();

    const notice = page.locator('.terminal-paused');
    await expect(notice).toBeVisible();
    await expect(status).toHaveText('paused');
    const clipped = (element: Element) => element.scrollWidth > element.clientWidth;
    expect(await status.evaluate(clipped)).toBe(false);
    expect(await notice.evaluate(clipped)).toBe(false);
    const box = (await notice.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    const replyTop = (await page.locator('.reply-bar').boundingBox())!.y;
    expect(box.y + box.height).toBeLessThanOrEqual(replyTop);
    await detachFakeSession(request);
  });
});

test('shows a working terminal with the pulsing dot of a working fork', async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await attachFakeSession(request, explorationId);
  await page.goto(`/e/${explorationId}?view=thread`);
  await page.getByPlaceholder('Reply to Claude').fill('Go on');
  await page.getByRole('button', { name: 'Submit' }).click();
  await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
    data: { shimId, waitMs: 1_000 },
  });

  const status = page.locator('.status');
  await expect(status.locator('.label')).toHaveText('working');
  const warning = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.background = 'var(--warning)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  const dot = status.locator('.dot');
  await expect(dot).toHaveCSS('background-color', warning);
  await expect(dot).toHaveCSS('animation-name', /pulse/);
  await detachFakeSession(request);
});
