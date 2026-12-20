import { expect } from '@playwright/test';
import { answeredChat, attachFakeSession, detachFakeSession, shimId, test } from './helpers';

test("starts an empty fork after one of Claude's answers and replies there", async ({
  page,
  request,
}) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=thread`);
  const answer = page.locator('.message.assistant').last();
  await answer.getByRole('button', { name: 'Fork from here' }).click();

  // The new fork opens on its Thread, where the reply box is.
  await expect(page).toHaveURL(new RegExp(`/e/${explorationId}/f/fork_[a-z0-9]+\\?view=thread$`));
  const forkId = new URL(page.url()).pathname.split('/').at(-1)!;
  await expect(page.locator('.message').last()).toContainText(
    'Caching keeps a copy of a response nearby.',
  );
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Caching keeps a copy of a response nearby.',
  );

  await page.getByPlaceholder('Reply to Claude').fill('Where should the copy live?');
  await page.getByRole('button', { name: 'Submit' }).click();
  await attachFakeSession(request, explorationId);
  const feedback = await (
    await request.post(`/api/internal/explorations/${explorationId}/feedback`, {
      data: { shimId, waitMs: 1_000 },
    })
  ).json();
  await detachFakeSession(request);
  const [fork] = feedback.forks;
  expect(fork.forkId).toBe(forkId);
  expect(fork.isNewFork).toBe(true);
  expect(fork.userMessages[0].text).toBe('Where should the copy live?');

  await page.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page.locator('.fork-box')).toHaveCount(2);
  const box = page.locator(`.fork-box[data-fork-id="${forkId}"]`);
  await expect(box.locator('.fork-id')).toHaveText(forkId);
  await expect(box).toHaveClass(/awaiting-box/);
  await expect(page.locator('.fork-box.awaiting-box')).toHaveCount(1);
  // The open fork's box is selected too: its border and inset shadow, which mark the selection,
  // stay as they are while it pulses.
  await expect(box).toHaveClass(/current/);
  const selection = new Set<string>();
  for (let sample = 0; sample < 6; sample++) {
    selection.add(
      await box.evaluate((element) => {
        const style = getComputedStyle(element);
        return `${style.borderTopColor} ${style.boxShadow}`;
      }),
    );
    await page.waitForTimeout(250);
  }
  expect(selection.size).toBe(1);
});
