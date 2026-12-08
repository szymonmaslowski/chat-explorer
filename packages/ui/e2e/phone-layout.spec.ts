import { expect } from '@playwright/test';
import type { Snapshot } from '@shared/types';
import { attachFakeSession, deliverAndAnswer, detachFakeSession, test } from './helpers';

test.use({ viewport: { width: 360, height: 780 }, hasTouch: true });

test('fits the reply box to the screen with a long file name and drafts above it', async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Look at my files' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(request, explorationId, 'Alpha paragraph here.\n\nBravo paragraph here.');
  await detachFakeSession(request);
  const snapshot = (await (
    await request.get(`/api/explorations/${explorationId}`)
  ).json()) as Snapshot;
  const message = snapshot.messages.at(-1)!;
  for (const [quote, startOffset] of [
    ['Alpha', 0],
    ['Bravo', 21],
  ] as const) {
    await request.post(`/api/explorations/${explorationId}/comments`, {
      data: {
        messageId: message.id,
        viewForkId: message.forkId,
        quote,
        startOffset,
        endOffset: startOffset + quote.length,
        body: `About ${quote}`,
      },
    });
  }
  await page.goto(`/e/${explorationId}`);
  const replyBar = page.locator('.reply-bar');
  await expect(replyBar.locator('.summary')).toHaveText('2 comments');

  await replyBar.locator('input[type=file]').setInputFiles([
    {
      name: 'Screenshot_20261208_203805_Chrome_with_a_very_long_name.jpg',
      mimeType: 'text/plain',
      buffer: Buffer.from('not really a picture'),
    },
  ]);
  await expect(replyBar.locator('.summary')).toHaveText('2 comments, 1 file');

  const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(pageWidth).toBeLessThanOrEqual(360);
  for (const part of [
    replyBar.locator('.file-drafts li'),
    replyBar.locator('.summary'),
    replyBar.getByRole('button', { name: 'Drafts' }),
    replyBar.locator('textarea'),
    replyBar.getByRole('button', { name: 'Submit' }),
  ]) {
    const box = (await part.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
  }
});
