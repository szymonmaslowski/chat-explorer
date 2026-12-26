import { expect } from '@playwright/test';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test('folds a Brief over the limit below the answer, not as part of it, nor of its copy', async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  const brief = `**Goal:** explain caching. ${'More of the Brief. '.repeat(180)}`.trim();
  await deliverAndAnswer(
    request,
    explorationId,
    `Caching keeps a copy nearby.\n\n<brief>\n${brief}\n</brief>`,
  );
  await detachFakeSession(request);

  await page.goto(`/e/${explorationId}`);
  const answer = page.locator('.message.assistant');
  await expect(answer.locator('.content')).toHaveText('Caching keeps a copy nearby.');
  const folded = answer.locator('.brief-too-long');
  await expect(folded.locator('summary')).toHaveText(
    `Brief too long, not saved (${brief.length.toLocaleString('en-GB')} of 3,000 characters)`,
  );
  await expect(folded.locator('.brief-too-long-text')).toBeHidden();
  await folded.locator('summary').click();
  await expect(folded.locator('.brief-too-long-text')).toContainText('Goal: explain caching.');

  // Copying the answer copies the answer alone.
  await answer.getByRole('button', { name: 'Copy the answer' }).click();
  await expect(answer.getByRole('button', { name: 'Copied' })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('Caching keeps a copy nearby.');
});
