import { expect } from '@playwright/test';
import {
  answeredChat,
  attachFakeSession,
  deliverAndAnswer,
  detachFakeSession,
  test,
} from './helpers';

const header = '.exploration-header';

test("switches a fork's page between its Brief and its thread", async ({ page, request }) => {
  const explorationId = await answeredChat(request);
  await page.goto(`/e/${explorationId}?view=brief`);
  const switcher = page.getByRole('navigation', { name: 'Fork view' });
  await expect(switcher.getByRole('link', { name: 'Brief' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByRole('region', { name: 'Brief' })).toContainText('No brief yet.');
  // The thread's parts, and the fork's own actions, belong to the Thread.
  await expect(page.getByPlaceholder('Reply to Claude')).toHaveCount(0);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toHaveCount(0);
  await expect(page.locator(header).getByTitle('Mark this fork unread')).toHaveCount(0);
  await expect(page.locator(`${header} .fork-id code`)).toBeVisible();

  await switcher.getByRole('link', { name: 'Thread' }).click();
  await expect(page).toHaveURL(/[?&]view=thread/);
  await expect(page.getByText('Caching keeps a copy of a response nearby.')).toBeVisible();
  await expect(page.getByPlaceholder('Reply to Claude')).toBeVisible();
  await expect(page.locator(header).getByTitle('Mark this fork unread')).toBeVisible();

  await switcher.getByRole('link', { name: 'Brief' }).click();
  await expect(page).toHaveURL(/[?&]view=brief/);
  await expect(page.getByRole('region', { name: 'Brief' })).toBeVisible();
});

test("shows the Brief from the agent's reply, and the next one as it arrives", async ({
  page,
  request,
}) => {
  const { explorationId } = await (
    await request.post('/api/explorations', { data: { message: 'Explain caching' } })
  ).json();
  await attachFakeSession(request, explorationId);
  await deliverAndAnswer(
    request,
    explorationId,
    'A copy kept nearby.\n\n<brief>\nExplains caching to a beginner.\n</brief>',
  );
  await page.goto(`/e/${explorationId}?view=brief`);
  const brief = page.getByRole('region', { name: 'Brief' });
  await expect(brief).toContainText('Explains caching to a beginner.');

  await request.post(`/api/explorations/${explorationId}/submit`, {
    data: { forkId: (await mainForkId(request, explorationId))!, globalMessage: 'And Redis?' },
  });
  await deliverAndAnswer(
    request,
    explorationId,
    'Redis is one.\n\n<brief>\nExplains caching, now with Redis.\n</brief>',
  );
  await expect(brief).toContainText('Explains caching, now with Redis.');
  await detachFakeSession(request);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('keeps the switch beside the name, and the ID with the actions under it', async ({
    page,
    request,
  }) => {
    const explorationId = await answeredChat(request);
    await page.goto(`/e/${explorationId}?view=thread`);
    const title = page.locator(`${header} .title`);
    const switcher = page.getByRole('navigation', { name: 'Fork view' });
    const id = page.locator(`${header} .fork-id`);
    const actions = page.locator(header).getByRole('button', { name: 'Fork actions' });
    const box = async (item: typeof title) => (await item.boundingBox())!;
    const titleBox = await box(title);
    const switchBox = await box(switcher);
    const idBox = await box(id);
    const actionsBox = await box(actions);
    expect(switchBox.x).toBeGreaterThan(titleBox.x);
    expect(switchBox.x + switchBox.width).toBeLessThanOrEqual(390);
    expect(
      Math.abs(switchBox.y + switchBox.height / 2 - (titleBox.y + titleBox.height / 2)),
    ).toBeLessThan(titleBox.height);
    expect(idBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
    expect(
      Math.abs(actionsBox.y + actionsBox.height / 2 - (idBox.y + idBox.height / 2)),
    ).toBeLessThan(actionsBox.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
  });
});

async function mainForkId(request: Parameters<typeof answeredChat>[0], explorationId: string) {
  const snapshot = await (await request.get(`/api/explorations/${explorationId}`)).json();
  return snapshot.forks.find((fork: { parentForkId: string | null }) => !fork.parentForkId)?.id as
    string | undefined;
}
